/**
 * Decode a response body by its `content-encoding` header.
 *
 * Bun `fetch` decodes gzip, deflate, br and zstd for the caller and keeps the
 * header. node:http2 decodes nothing, so `Http2Transport` runs its body
 * through {@link decodeContentEncoding} to give callers the same plain bytes
 * on both transports. Without it, `NetworkResponse.text()` on a gzip error
 * body returned binary garbage (OpenCode Go 403, 2026-12-19).
 *
 * The decode is streaming (`DecompressionStream`), so an SSE body still
 * arrives chunk by chunk.
 *
 * @module network/content-decoding
 */

/** `content-encoding` token to `DecompressionStream` format. */
const FORMATS: Record<string, CompressionFormat> = {
  gzip: "gzip",
  "x-gzip": "gzip",
  deflate: "deflate",
  br: "brotli" as CompressionFormat,
  zstd: "zstd" as CompressionFormat,
}

const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b

/**
 * Parse a `content-encoding` value into the decode steps, last applied first.
 *
 * @param contentEncoding - Header value, or `null` when absent.
 * @returns The formats to decode in order, `[]` for identity, or `null` when
 *   one token is unknown (then the caller must keep the body as is).
 */
export function decodeSteps(
  contentEncoding: string | null | undefined,
): CompressionFormat[] | null {
  if (!contentEncoding) return []
  const tokens = contentEncoding
    .toLowerCase()
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token !== "" && token !== "identity")
  const steps: CompressionFormat[] = []
  for (const token of tokens.reverse()) {
    const format = FORMATS[token]
    if (!format) return null
    steps.push(format)
  }
  return steps
}

/**
 * Return `body` decoded by `contentEncoding`.
 *
 * Rules:
 * 1. Absent, identity, or an unknown token: return `body` unchanged.
 * 2. An empty body stays empty (`DecompressionStream` throws on zero bytes).
 * 3. A single gzip step decodes only when the first bytes are the gzip magic.
 *    A plain body that sends a wrong header (proxy error pages do) passes.
 *
 * @param body - Raw response body.
 * @param contentEncoding - Value of the `content-encoding` header.
 * @returns A stream of decoded bytes.
 */
export function decodeContentEncoding(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
): ReadableStream<Uint8Array> {
  const steps = decodeSteps(contentEncoding)
  if (!steps || steps.length === 0) return body

  const source = body.getReader()
  let decoded: ReadableStreamDefaultReader<Uint8Array> | undefined

  const open = async (): Promise<ReadableStreamDefaultReader<Uint8Array> | null> => {
    const head = await readHead(source)
    if (head === null) return null
    let stream = replay(head, source)
    if (steps.length === 1 && steps[0] === "gzip" && !looksGzipped(head)) {
      return stream.getReader()
    }
    for (const format of steps) stream = stream.pipeThrough(decompressor(format))
    return stream.getReader()
  }

  let opened: Promise<ReadableStreamDefaultReader<Uint8Array> | null> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      opened ??= open()
      const reader = await opened
      if (reader === null) {
        controller.close()
        return
      }
      decoded = reader
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    async cancel(reason) {
      if (decoded) await decoded.cancel(reason)
      else await source.cancel(reason)
    },
  })
}

/**
 * Read until the body has at least 2 bytes (enough for the gzip magic) or ends.
 *
 * @returns The bytes read so far, or `null` for an empty body.
 */
async function readHead(
  source: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Uint8Array | null> {
  let head = new Uint8Array(0)
  while (head.length < 2) {
    const { done, value } = await source.read()
    if (done) break
    if (!value || value.length === 0) continue
    const next = new Uint8Array(head.length + value.length)
    next.set(head)
    next.set(value, head.length)
    head = next
  }
  return head.length === 0 ? null : head
}

function looksGzipped(head: Uint8Array): boolean {
  return head[0] === GZIP_MAGIC_0 && head[1] === GZIP_MAGIC_1
}

/** A stream that yields `head`, then the rest of `source`. */
function replay(
  head: Uint8Array,
  source: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let sentHead = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true
        controller.enqueue(head)
        return
      }
      const { done, value } = await source.read()
      if (done) controller.close()
      else if (value) controller.enqueue(value)
    },
    async cancel(reason) {
      await source.cancel(reason)
    },
  })
}

/**
 * A `DecompressionStream` typed for `pipeThrough`.
 *
 * The cast only fixes lib typings: the writable side is declared as
 * `WritableStream<BufferSource>`.
 */
function decompressor(format: CompressionFormat): ReadableWritablePair<Uint8Array, Uint8Array> {
  return new DecompressionStream(format) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>
}
