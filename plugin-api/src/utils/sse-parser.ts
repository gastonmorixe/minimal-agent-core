/**
 * Generic SSE parser shared across providers.
 *
 * The Anthropic streaming API uses standard SSE:
 *
 * ```text
 * event: <type>\n
 * data: <json>\n\n
 * ```
 *
 * OpenAI Chat / Responses use the same with `data: [DONE]` as the
 * conventional terminator. The parser yields the raw parsed JSON
 * objects from each `data:` line; adapters map to their canonical
 * event stream.
 *
 * Line-buffered: accumulates bytes until newlines, then processes
 * complete lines. Handles partial chunks (one SSE event arriving
 * across multiple TCP segments) cleanly.
 *
 * ## Encoding contract
 *
 * The parser needs **uncompressed UTF-8**. Not every transport delivers that:
 * `Bun fetch` transparently decompresses gzip/br/zstd, while `node:http2`
 * sends no `accept-encoding` and hands over whatever the server returned,
 * including raw compressed bytes with no decompression anywhere. Fed raw gzip,
 * a plain `TextDecoder` produces zero events and no error, which reads as a
 * silent hang.
 *
 * Callers therefore pass the response `content-encoding` and the parser
 * enforces the contract:
 *
 * - absent / `identity` / `gzip` are accepted,
 * - anything else (`br`, `zstd`, `deflate`, …) throws an actionable error,
 * - `gzip` is sniffed on the gzip magic bytes (`1f 8b`): still-compressed
 *   bytes are inflated with `DecompressionStream`, and bytes a transport
 *   already inflated pass straight through.
 *
 * Only gzip is supported by design. It is the one encoding that both streams
 * incrementally under `Bun fetch` and is actually served by the OpenCode edge.
 * Bun's brotli/zstd decoders buffer the entire body, so accepting them would
 * trade a silent hang for a silent stall on every token.
 *
 * @module llm/streaming/sse-parser
 */

/** Gzip magic bytes. The only compression this parser inflates. */
const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b

/** Encodings that need no work: the bytes are already plaintext UTF-8. */
const PLAINTEXT_ENCODINGS: ReadonlySet<string> = new Set(["", "identity"])

/** Encodings the parser can turn into plaintext UTF-8. */
const SUPPORTED_ENCODINGS: ReadonlySet<string> = new Set(["", "identity", "gzip"])

/**
 * Throw when `contentEncoding` is a compression this parser cannot decode.
 *
 * Accepts absent, `identity` and `gzip`, case-insensitively and for comma
 * separated lists (`"identity, gzip"`). Everything else is rejected: brotli
 * and zstd buffered the whole body in measurement, and feeding their bytes to
 * `TextDecoder` yields nothing, silently.
 *
 * @param contentEncoding - Value of the response `content-encoding` header, or
 *   `null`/`undefined` when the header is absent.
 * @throws Error naming the offending encoding plus what the caller should do.
 */
export function assertDecodableEncoding(contentEncoding: string | null | undefined): void {
  if (contentEncoding === null || contentEncoding === undefined) return
  const tokens = contentEncoding
    .toLowerCase()
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token !== "")
  const unsupported = tokens.filter((token) => !SUPPORTED_ENCODINGS.has(token))
  if (unsupported.length === 0) return
  const offenders = unsupported.join(", ")
  throw new Error(
    `sse_unsupported_content_encoding: response content-encoding is "${offenders}" ` +
      `(header value: "${contentEncoding}"), but parseSse only decodes identity or gzip. ` +
      `Fix: retry the request with "accept-encoding: gzip" (gzip decompresses incrementally, ` +
      `br/zstd buffer the entire body), or decompress the body before calling parseSse. ` +
      `Raw compressed bytes would make the parser yield no events and no error.`,
  )
}

/**
 * True when `chunk` starts with the gzip magic bytes.
 *
 * @param chunk - Candidate first chunk of a response body.
 * @returns `true` when the body still looks gzip-compressed.
 */
function looksGzipped(chunk: Uint8Array): boolean {
  return chunk.length >= 2 && chunk[0] === GZIP_MAGIC_0 && chunk[1] === GZIP_MAGIC_1
}

/**
 * Prefix `first` back onto `rest` so a sniffed first chunk is not lost.
 *
 * @param first - Chunk already consumed from the source reader.
 * @param rest - Reader positioned after `first`.
 * @returns A stream replaying `first` then the rest of `rest`.
 */
function replayStream(
  first: Uint8Array,
  rest: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let sentFirst = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true
        controller.enqueue(first)
        return
      }
      const { done, value } = await rest.read()
      if (done) {
        rest.releaseLock()
        controller.close()
        return
      }
      if (value !== undefined) controller.enqueue(value)
    },
    async cancel(reason) {
      // Cancel first, then release: `rest.cancel` needs the reader attached,
      // and the lock stays ours until the cancel settles.
      try {
        await rest.cancel(reason)
      } finally {
        rest.releaseLock()
      }
    },
  })
}

/**
 * Pipe `stream` through a gzip `DecompressionStream`.
 *
 * The cast is only about lib typings: `DecompressionStream`'s writable side is
 * declared as `WritableStream<BufferSource>` while `pipeThrough` wants
 * `ReadableWritablePair<Uint8Array, …>`. Runtime behaviour is the standard
 * pipe, and `DecompressionStream` is what Bun documents for gzip inflation.
 *
 * @param stream - Gzip-compressed byte stream.
 * @returns Plaintext byte stream.
 */
function inflateGzip(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decompressor = new DecompressionStream("gzip") as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >
  return stream.pipeThrough(decompressor)
}

/** Options for {@link parseSse}. */export interface ParseSseOptions<T = unknown> {
  /**
   * Value of the response `content-encoding` header.
   *
   * Pass it whenever it is available: it is what lets the parser reject an
   * encoding it cannot decode instead of silently yielding nothing.
   */
  contentEncoding?: string | null
  /**
   * True at a chunk that completes the reply (for OpenAI Chat, the chunk that
   * carries `finish_reason`). After it, the parser keeps reading for
   * {@link stopGraceMs} to pick up trailing frames (a usage chunk, `[DONE]`),
   * then stops and cancels the wire from our side. Without it, a provider that
   * keeps the socket open after the reply holds the turn until the stream
   * watchdog fires and the request is sent again (todo 005).
   */
  stopAfter?: (chunk: T) => boolean
  /**
   * How long to wait for trailing frames after {@link stopAfter} matched.
   * Default 0: stop at once. A value below the stream idle timeout.
   */
  stopGraceMs?: number
}

/**
 * How long a chat stream keeps reading after `finish_reason` for a trailing
 * usage chunk or `[DONE]`. A provider can leave the socket open after the
 * reply; waiting for EOF holds the turn until the stream watchdog fires and
 * the request is sent again (todo 005).
 */
export const CHAT_REPLY_GRACE_MS = 250

/**
 * Stop condition for {@link parseSse} on an OpenAI Chat Completions stream: the
 * chunk that carries `finish_reason` completes the reply (todo 005). Pass it
 * with `stopGraceMs: CHAT_REPLY_GRACE_MS`.
 */
export function chatReplyComplete(chunk: {
  choices?: ReadonlyArray<{ finish_reason?: string | null }>
}): boolean {
  return chunk.choices?.some((c) => c.finish_reason != null && c.finish_reason !== "") ?? false
}

/**
 * Yield each `data:` JSON object from a ReadableStream<Uint8Array>.
 * Stops when the upstream closes or sends `data: [DONE]`.
 *
 * @typeParam T - Shape of the parsed JSON objects. Adapter passes its
 *   own discriminated-union type.
 * @param body - Response body bytes: uncompressed UTF-8, or gzip when declared
 *   through `opts.contentEncoding` and still carrying the gzip magic.
 * @param opts - Optional encoding metadata, see {@link ParseSseOptions}.
 * @yields Each parsed JSON object decoded from a complete `data:` line.
 * @throws Error when `content-encoding` is an unsupported encoding, or when a
 *   buffered line exceeds the 5 MB limit.
 */
export async function* parseSse<T>(
  body: ReadableStream<Uint8Array>,
  opts?: ParseSseOptions<T>,
): AsyncIterable<T> {
  assertDecodableEncoding(opts?.contentEncoding)

  const source = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const MAX_BUFFER_LENGTH = 5 * 1024 * 1024 // 5MB limit to prevent OOM

  /** Resolve the reader that yields plaintext chunks. */
  async function openPlaintextReader(): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const encoding = (opts?.contentEncoding ?? "").trim().toLowerCase()
    if (PLAINTEXT_ENCODINGS.has(encoding)) return source
    // Formally only "gzip" reaches here (assertDecodableEncoding rejected the
    // rest). A transport may already have inflated the body and kept the
    // header (Bun fetch does), so sniff the magic bytes before inflating.
    while (true) {
      const { done, value } = await source.read()
      if (done) {
        source.releaseLock()
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close()
          },
        }).getReader()
      }
      if (value === undefined || value.length === 0) continue
      if (looksGzipped(value)) {
        return inflateGzip(replayStream(value, source)).getReader()
      }
      // Already plaintext: replay this chunk so it is parsed.
      return replayStream(value, source).getReader()
    }
  }

  const reader = await openPlaintextReader()
  let eof = false
  const stopAfter = opts?.stopAfter
  const stopGraceMs = opts?.stopGraceMs ?? 0
  // Set once the reply is complete: reads stop at this time (one deadline,
  // not a fresh grace on each trailing chunk).
  let deadline = 0

  try {
    while (true) {
      let result: { done: boolean; value?: Uint8Array }
      if (deadline > 0) {
        const left = deadline - Date.now()
        if (left <= 0) break
        // AbortSignal.timeout is not a raw timer (core timer inventory, S43).
        const timer = AbortSignal.timeout(left)
        const wait = new Promise<{ done: true; value?: undefined }>((resolve) => {
          const stop = () => resolve({ done: true })
          if (timer.aborted) return stop()
          timer.addEventListener("abort", stop, { once: true })
        })
        result = await Promise.race([reader.read(), wait])
        if (result.done && timer.aborted) {
          // The grace passed with the socket still open: stop here. eof stays
          // false, so the finally cancels the wire.
          break
        }
      } else {
        result = await reader.read()
      }
      const { done, value } = result
      if (done) {
        eof = true
        break
      }

      buffer += decoder.decode(value, { stream: true })

      if (buffer.length > MAX_BUFFER_LENGTH) {
        throw new Error(`stream_error: SSE line exceeded maximum length of ${MAX_BUFFER_LENGTH} bytes`)
      }

      let newlineIndex
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)

        if (!line.startsWith("data: ")) continue
        const data = line.slice(6).trim()
        if (data === "[DONE]") return
        let chunk: T
        try {
          chunk = JSON.parse(data) as T
        } catch {
          // skip malformed events : shouldn't happen but defensive
          continue
        }
        yield chunk
        // The reply completed. Read on only until the deadline (a trailing
        // usage chunk or `[DONE]`), then stop; the finally cancels the wire.
        if (stopAfter && deadline === 0 && stopAfter(chunk)) {
          if (stopGraceMs <= 0) return
          deadline = Date.now() + stopGraceMs
        }
      }
    }
  } finally {
    // The reply is complete (the consumer stopped reading). Cancel the wire
    // from our side: a provider that keeps the socket open must not stall the
    // turn until the stream watchdog fires and the request is sent again
    // (todo 005).
    if (!eof) {
      try {
        await reader.cancel()
      } catch {
        // The upstream is already gone.
      }
    }
    reader.releaseLock()
  }
}
