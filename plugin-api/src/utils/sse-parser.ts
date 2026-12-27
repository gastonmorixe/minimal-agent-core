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
    cancel(reason) {
      // Call cancel now, while the reader is still attached: `rest.cancel`
      // throws "The reader is not attached to a stream" after releaseLock.
      // It starts at once (a source is cancelled before this returns); we do
      // not wait for it to settle, because a source whose cancel never
      // settles must not hold a complete reply (todo 005 review B). The lock
      // is released when it settles, and its rejection is swallowed; until
      // then nothing else reads this stream.
      let pending: Promise<void> | undefined
      try {
        pending = rest.cancel(reason)
      } catch {
        // A cancel that throws synchronously still lets the lock go.
        rest.releaseLock()
        return
      }
      void pending.catch(() => {}).then(() => {
        try {
          rest.releaseLock()
        } catch {
          // Already released.
        }
      })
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

/**
 * The return value of {@link parseSse} when the server sent `data: [DONE]` and
 * the parser skipped no malformed frame.
 */
export const SSE_DONE: unique symbol = Symbol("sse done")

/** Options for {@link parseSse}. */
export interface ParseSseOptions<T = unknown> {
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
   * The minimum (and the default) is a short wait for a clean end of the body,
   * so that the connection can be used again. The chunk that matched is
   * yielded before the wait. A value below the stream idle timeout.
   */
  stopGraceMs?: number
  /**
   * A longer wait, after {@link stopGraceMs}, while no trailing chunk has
   * carried the final usage count (`hasUsage`). Without that count the turn
   * cost shows as 0 (todo 005 review B). Default 0: the wait ends at
   * {@link stopGraceMs}. `[DONE]` still ends the stream at once. Use it only
   * for a provider that needs it: the watchdog limits are on in this wait.
   */
  usageGraceMs?: number
  /**
   * True when a chunk carries the final usage count (tokens). With it, the parser
   * stops waiting for usage after the first such chunk. Only the chunk that
   * completes the reply and later chunks count: a running count that came
   * before it is not the final one.
   */
  hasUsage?: (chunk: T) => boolean
  /**
   * True when a chunk after {@link stopAfter} still carries reply content. The
   * grace then starts again, for at most {@link continueLimitMs} from the
   * first match.
   */
  continuesReply?: (chunk: T) => boolean
  /** The total limit of the waits that {@link continuesReply} starts again. */
  continueLimitMs?: number
  /**
   * The abort signal of the request. After a complete reply, an abort of this
   * signal is thrown again, and every other read error ends the stream
   * normally. The error alone does not tell them apart: an abort can carry any
   * reason, and it can also show as a clean end. Without the signal, only an
   * error with the name `AbortError` is seen as an abort.
   */
  signal?: AbortSignal
  /**
   * Called once when a grace deadline ends the stream with the socket still
   * open (a reply that completed, then no more frames). The host writes it to
   * its debug log; engine code never writes to stdio (S25).
   */
  onGraceExpired?: (detail: { waitedMs: number; usageSeen: boolean }) => void
}

/**
 * How long a chat stream keeps reading after `finish_reason` for a trailing
 * usage chunk or `[DONE]`. A provider can leave the socket open after the
 * reply; waiting for EOF holds the turn until the stream watchdog fires and
 * the request is sent again (todo 005).
 */
export const CHAT_REPLY_GRACE_MS = 250

/**
 * How long a Gemini stream waits after `finishReason` for its final usage or
 * for more parts (todo 005 review B).
 */
export const GEMINI_USAGE_GRACE_MS = 2000

/**
 * The total limit of a Gemini reply after its first `finishReason`. A server
 * can send `STOP` on each frame, so this is long enough for a full reply. It
 * is below the hard attempt limit of the watchdog (30 min).
 */
export const GEMINI_CONTINUE_LIMIT_MS = 10 * 60_000

/**
 * The stream watchdog's minimum: a stream that is not finished must stay
 * below this idle time for the whole grace.
 */
export const STOP_GRACE_LIMIT_MS = 10_000

/**
 * How long one read may take after the grace deadline. It is only for bytes
 * that already arrived while the consumer was slow. It is not 0, because such
 * bytes pass through several streams (the network tap, gunzip) first.
 */
const LATE_READ_WAIT_MS = 10

/**
 * The shortest wait after the end event, for a clean end of the body. A cancel
 * closes an HTTP/1.1 connection, and the next request then opens a new one.
 */
const EOF_WAIT_MS = 50

/**
 * The most reads after the grace deadline. A server that sends without end
 * must not hold the turn.
 */
const MAX_LATE_READS = 64

/**
 * Stop condition for {@link parseSse} on an OpenAI Chat Completions stream: the
 * chunk that carries `finish_reason` completes the reply (todo 005). Only the
 * first choice counts, because the translator reads no other. Pass it with
 * `stopGraceMs: CHAT_REPLY_GRACE_MS`.
 */
export function chatReplyComplete(chunk: {
  choices?: ReadonlyArray<{ finish_reason?: string | null }>
}): boolean {
  const fr = chunk.choices?.[0]?.finish_reason
  return fr != null && fr !== ""
}

/**
 * Stop condition for {@link parseSse} on an OpenAI Responses stream: the event
 * that ends the reply (`response.completed`, `response.failed`,
 * `response.incomplete`, todo 005 review B). The Responses translators handle
 * those events themselves; the parser then stops after the grace instead of
 * waiting for a socket the provider can keep open.
 */
export function responsesReplyComplete(chunk: { type?: unknown }): boolean {
  return (
    chunk.type === "response.completed" ||
    chunk.type === "response.failed" ||
    chunk.type === "response.incomplete"
  )
}

/**
 * Stop condition for {@link parseSse} on an Anthropic Messages stream:
 * `message_stop` is the last event, and the usage came before it in
 * `message_delta`. Pass it with no `stopGraceMs` (todo 005 review B).
 */
export function anthropicReplyComplete(chunk: { type?: unknown }): boolean {
  return chunk.type === "message_stop"
}

/**
 * Stop condition for {@link parseSse} on a Gemini (antigravity) stream: the
 * frame whose candidate carries `finishReason` completes the reply (todo 005
 * review B). `FINISH_REASON_UNSPECIFIED` is the default value of the enum, not
 * an end. The translator maps the reason and emits `message_stop` at the end
 * of the loop. A server can send `STOP` on more than one frame, so pass it with
 * {@link geminiHasParts} as `continuesReply`.
 */
export function geminiReplyComplete(chunk: {
  response?: { candidates?: ReadonlyArray<{ finishReason?: string }> }
}): boolean {
  const fr = chunk.response?.candidates?.[0]?.finishReason
  return fr != null && fr !== "" && fr !== "FINISH_REASON_UNSPECIFIED"
}

/** The part of a Gemini (antigravity) frame that carries its content. */
interface GeminiContentFrame {
  response?: {
    candidates?: ReadonlyArray<{
      content?: { parts?: ReadonlyArray<{ text?: string; functionCall?: unknown }> }
    }>
    usageMetadata?: unknown
  }
}

/** True when a Gemini frame carries a part with content. An empty text has none. */
export function geminiHasParts(chunk: GeminiContentFrame): boolean {
  const parts = chunk.response?.candidates?.[0]?.content?.parts
  return parts?.some((p) => p.functionCall != null || !!p.text) ?? false
}

/**
 * The usage flag of a Gemini (antigravity) frame: true when it carries
 * `usageMetadata` and no content. A frame with content has only a running
 * count, and more frames can follow it.
 */
export function geminiHasUsage(chunk: GeminiContentFrame): boolean {
  return chunk.response?.usageMetadata != null && !geminiHasParts(chunk)
}

/**
 * True when the request was aborted, for a read that ended after a complete
 * reply. The signal decides when there is one. The post-stop close of the
 * stream watchdog is not an abort: it closes the wire of a complete message.
 */
function isRequestAbort(signal: AbortSignal | undefined, err?: unknown): boolean {
  if (signal) {
    const reason = signal.reason as { kind?: unknown } | null | undefined
    return signal.aborted && reason?.kind !== "post_stop_close"
  }
  return (err as { name?: unknown } | null | undefined)?.name === "AbortError"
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
 * @returns {@link SSE_DONE} when `data: [DONE]` ended the stream and each data
 *   line before it was valid JSON, else `undefined`: a skipped line can hold an
 *   error or a part of a tool call. A `for await` loop does not see this value.
 * @throws Error when `content-encoding` is an unsupported encoding, or when a
 *   buffered line exceeds the 5 MB limit.
 */
export async function* parseSse<T>(
  body: ReadableStream<Uint8Array>,
  opts?: ParseSseOptions<T>,
): AsyncGenerator<T, typeof SSE_DONE | undefined, undefined> {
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
  const stopGraceMs = Math.min(Math.max(opts?.stopGraceMs ?? 0, EOF_WAIT_MS), STOP_GRACE_LIMIT_MS)
  const usageGraceMs = Math.min(opts?.usageGraceMs ?? 0, STOP_GRACE_LIMIT_MS)
  const hasUsage = opts?.hasUsage
  // Set once the reply is complete: the start of the two deadlines, their
  // total limit, and whether a usage chunk arrived at that chunk or after it.
  let completedAt = 0
  let continueUntil = 0
  let usageSeen = false
  let lateReads = 0
  let skippedFrame = false

  /**
   * The next read, or `undefined` when the grace deadline passed. The deadline
   * is `usageGraceMs` while no usage arrived (with `hasUsage`), else
   * `stopGraceMs`. `continuesReply` moves it, up to `continueUntil`. After the
   * deadline, only reads that are ready are taken: a slow
   * consumer must not lose a usage chunk that is already here.
   */
  const readWithGrace = async (): Promise<{ done: boolean; value?: Uint8Array } | undefined> => {
    if (completedAt === 0) return reader.read()
    const waitingForUsage = usageGraceMs > stopGraceMs && hasUsage !== undefined && !usageSeen
    let deadline = completedAt + (waitingForUsage ? usageGraceMs : stopGraceMs)
    if (continueUntil > 0) deadline = Math.min(deadline, continueUntil)
    const left = deadline - Date.now()
    if (left <= 0 && ++lateReads > MAX_LATE_READS) return undefined
    // AbortSignal.timeout is not a raw timer (core timer inventory, S43).
    const timer = AbortSignal.timeout(Math.max(left, LATE_READ_WAIT_MS))
    const wait = new Promise<undefined>((resolve) => {
      timer.addEventListener("abort", () => resolve(undefined), { once: true })
    })
    return Promise.race([reader.read(), wait])
  }

  try {
    while (true) {
      let result: { done: boolean; value?: Uint8Array } | undefined
      try {
        result = await readWithGrace()
      } catch (err) {
        if (completedAt === 0 || isRequestAbort(opts?.signal, err)) throw err
        // The reply is complete, so a lost socket is only its end. An error
        // here would send (and bill) the request again.
        break
      }
      // An abort can also show as a clean end or as silence.
      if (completedAt > 0 && !result?.value && isRequestAbort(opts?.signal)) {
        throw opts?.signal?.reason
      }
      if (result === undefined) {
        // A grace deadline passed with the socket still open: stop here. eof
        // stays false, so the finally cancels the wire.
        try {
          const logged: unknown = opts?.onGraceExpired?.({
            waitedMs: Date.now() - completedAt,
            usageSeen,
          })
          // An async callback can reject later.
          void Promise.resolve(logged).catch(() => {})
        } catch {
          // A log line cannot fail a turn.
        }
        break
      }
      const { done, value } = result
      if (done) {
        eof = true
        break
      }

      buffer += decoder.decode(value, { stream: true })

      if (buffer.length > MAX_BUFFER_LENGTH) {
        if (completedAt > 0) break
        throw new Error(`stream_error: SSE line exceeded maximum length of ${MAX_BUFFER_LENGTH} bytes`)
      }

      let newlineIndex
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)

        // The space after the colon is optional in SSE.
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (data === "") continue
        if (data === "[DONE]") return skippedFrame ? undefined : SSE_DONE
        let chunk: T
        try {
          chunk = JSON.parse(data) as T
        } catch {
          // Skip a malformed event, but do not report a clean end after it.
          skippedFrame = true
          continue
        }
        yield chunk
        // The reply completed: start the grace (a trailing usage chunk or
        // [DONE]). The finally cancels the wire.
        if (completedAt === 0) {
          if (stopAfter?.(chunk)) completedAt = Date.now()
        } else if (opts?.continuesReply?.(chunk)) {
          // More content after the end mark: wait again, with one total limit.
          if (continueUntil === 0) continueUntil = completedAt + (opts.continueLimitMs ?? 0)
          completedAt = Date.now()
          usageSeen = false
        }
        if (completedAt > 0 && hasUsage?.(chunk)) usageSeen = true
      }
    }
  } finally {
    // The reply is complete (the consumer stopped reading). Cancel the wire
    // from our side: a provider that keeps the socket open must not stall the
    // turn until the stream watchdog fires and the request is sent again
    // (todo 005). Start the cancel and do not wait for it without a limit: a
    // source whose cancel never settles must not hold a complete reply.
    if (!eof) {
      const cancelled = reader.cancel().catch(() => {})
      void cancelled.then(() => {
        try {
          reader.releaseLock()
        } catch {
          // Already released.
        }
      })
    } else {
      reader.releaseLock()
    }
  }
  return undefined
}
