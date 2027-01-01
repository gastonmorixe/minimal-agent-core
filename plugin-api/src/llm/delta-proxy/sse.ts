/**
 * SSE reader and late-content helper for the delta-proxy stream.
 *
 * Reads until the trailing `delta.done` frame (sent after `data: [DONE]`), or
 * until one grace after the reply is complete. Uses `AbortSignal.timeout` so
 * core's timer inventory adds zero `setTimeout` sites.
 *
 * @module llm/delta-proxy/sse
 */

import type { CanonicalEvent } from "../canonical-events.ts"
import { type OpenAIChatChunk, translateOpenAIChatStream } from "../openai-chat.ts"
import { type ClosedReplyContent, closedChatStreamError, codeName, hasError } from "../openai-chat-end.ts"
import {
  assertDecodableEncoding,
  isCutDataLine,
  JsonBodyDetector,
  type SseJsonBody,
} from "../../utils/sse-parser.ts"

import type { DeltaDone, StreamedToolCall } from "./envelope.ts"
import { deltaFrameError } from "./errors.ts"

/** Maximum buffered bytes for one SSE line before aborting with a stream error. */
export const MAX_SSE_BUFFER_LENGTH = 5 * 1024 * 1024

const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b
const PLAINTEXT_ENCODINGS: ReadonlySet<string> = new Set(["", "identity"])

function looksGzipped(chunk: Uint8Array): boolean {
  return chunk.length >= 2 && chunk[0] === GZIP_MAGIC_0 && chunk[1] === GZIP_MAGIC_1
}

/**
 * Cancel a reader without awaiting settlement so a hung cancel never blocks a
 * complete reply. Releases the reader lock once cancellation settles.
 */
export function cancelAndRelease(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): void {
  const release = () => reader.releaseLock()
  void reader.cancel(reason).then(release, release)
}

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
      cancelAndRelease(rest, reason)
    },
  })
}

function inflateGzip(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decompressor = new DecompressionStream("gzip") as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >
  return stream.pipeThrough(decompressor)
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/**
 * Open a plaintext UTF-8 byte reader for a delta-proxy response body.
 *
 * Accepts absent, `identity`, or `gzip` `contentEncoding` (rejecting
 * unsupported encodings such as `br` or `zstd`). Sniffs the `0x1f 0x8b` gzip
 * magic prefix so already-inflated bodies pass straight through without double
 * decompression. When `signal` aborts during the gzip magic sniff, the source
 * reader is canceled and released immediately.
 */
export async function openPlaintextDeltaReader(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  signal?: AbortSignal,
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  assertDecodableEncoding(contentEncoding)
  const abortError = (): unknown => signal?.reason ?? new DOMException("Aborted", "AbortError")
  if (signal?.aborted) {
    if (!body.locked) void body.cancel(signal.reason).catch(() => {})
    throw abortError()
  }
  const source = body.getReader()
  const encoding = (contentEncoding ?? "").trim().toLowerCase()
  if (PLAINTEXT_ENCODINGS.has(encoding)) return source

  let onAbort: (() => void) | undefined
  const abortWait = signal
    ? new Promise<"aborted">((resolve) => {
        if (signal.aborted) {
          resolve("aborted")
          return
        }
        onAbort = () => resolve("aborted")
        signal.addEventListener("abort", onAbort, { once: true })
      })
    : undefined

  let released = false
  const cancelSource = (reason: unknown): void => {
    if (released) return
    released = true
    cancelAndRelease(source, reason)
  }

  let head: Uint8Array | undefined
  try {
    while (true) {
      if (signal?.aborted) {
        cancelSource(signal.reason)
        throw abortError()
      }
      const readPromise = source.read()
      const step = abortWait ? await Promise.race([readPromise, abortWait]) : await readPromise
      if (step === "aborted") {
        void readPromise.catch(() => {})
        cancelSource(signal?.reason)
        throw abortError()
      }
      const { done, value } = step
      if (done) {
        released = true
        source.releaseLock()
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close()
          },
        }).getReader()
      }
      if (value === undefined || value.length === 0) continue
      head = head === undefined ? value : concatBytes(head, value)
      // A 1-byte first chunk may be the gzip magic prefix: wait for 2 bytes.
      if (head.length < 2) continue
      if (signal?.aborted) {
        cancelSource(signal.reason)
        throw abortError()
      }
      released = true
      if (looksGzipped(head)) {
        return inflateGzip(replayStream(head, source)).getReader()
      }
      return replayStream(head, source).getReader()
    }
  } catch (err) {
    cancelSource(err)
    throw err
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
  }
}

function parseDeltaSseLine(
  rawLine: string,
  onDeltaDone: (done: DeltaDone) => void,
  onMalformed?: () => void,
): OpenAIChatChunk | undefined {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
  if (!line.startsWith("data:")) return undefined
  const data = line.slice(5).trim()
  if (data.length === 0 || data === "[DONE]") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    onMalformed?.()
    return undefined
  }
  if (parsed !== null && typeof parsed === "object") {
    const frame = parsed as { type?: unknown; error?: unknown }
    if (frame.type === "delta.done") {
      onDeltaDone(parsed as DeltaDone)
      return undefined
    }
    if (frame.error) throw deltaFrameError(frame.error)
  }
  return parsed as OpenAIChatChunk
}

/**
 * The error of a JSON body: the class of the same error in a frame, but no text of
 * the server. It can hold a secret, so a code with no {@link codeName} is not shown.
 */
function jsonBodyError(error: unknown): Error {
  const fields = error as Record<string, unknown>
  const safe = ["code", "type", "provider_code", "provider_type"].map((key) => {
    const value = fields[key]
    return [key, codeName(value) || `${value}` === "401" ? value : "unknown_error"]
  })
  return deltaFrameError({ ...Object.fromEntries(safe), message: "JSON in place of a stream" })
}

/** True when `rawLine` is the SSE `[DONE]` sentinel line. */
export function isDoneLine(rawLine: string): boolean {
  const line = rawLine.trim()
  return line.startsWith("data:") && line.slice(5).trim() === "[DONE]"
}

/**
 * Longest wait in ms for `delta.done` after the reply is complete.
 *
 * The proxy commits the turn (up to its 3 s disk wait) before sending
 * `delta.done`. Stays below the 10 s post-stop grace of the core watchdog.
 */
export const DELTA_DONE_GRACE_MS = 4000

/**
 * Shorter grace waits for a server that sends no `delta.done`: at most 2 s for
 * usage or `[DONE]`, then 250 ms.
 */
export const SHORT_GRACE = { graceMs: 2000, doneGraceMs: 250 } as const

/** Wait in ms after `finish_reason` before marking the reply ended. */
const SETTLE_MS = 50

/**
 * Yielded once by {@link readDeltaSse}: the reply is complete, and only
 * `delta.done` or late chunks can follow.
 */
export const REPLY_END: unique symbol = Symbol("delta reply end")

/** Options of {@link readDeltaSse} and `splitDeltaSseStream`. */
export interface DeltaSseOptions {
  /** Total wait after the reply is complete. Default {@link DELTA_DONE_GRACE_MS}. */
  graceMs?: number
  /**
   * Wait that replaces the rest of `graceMs` at the first usage chunk and at
   * the first `[DONE]`. Default: `graceMs` does not change.
   */
  doneGraceMs?: number
  /** A signal factory that aborts after `ms`. Tests inject a fast one. */
  timeout?: (ms: number) => AbortSignal
  /**
   * The abort signal of the request, for {@link readDeltaSse} only. A body does
   * not always react to it. An abort before the reply is complete throws its
   * reason. After that, a user abort ends the stream, and an abort of the stream
   * watchdog does not: the reader still waits for `delta.done`.
   */
  signal?: AbortSignal
  /**
   * Called for each data line that is not valid JSON, for {@link readDeltaSse}
   * only. The reader skips the line. It can hold a part of a tool call.
   */
  onMalformed?: () => void
  /**
   * Called at the end of a body that was JSON and not a stream, for
   * {@link readDeltaSse} only. An error in it is thrown, as for an error frame.
   */
  onJsonBody?: (body: SseJsonBody) => void
}

/**
 * The `kind` of the abort reasons of the stream watchdog: the close after a
 * complete message, and a time limit.
 */
const WATCHDOG_KINDS: ReadonlySet<unknown> = new Set(["post_stop_close", "time_limit"])

/**
 * True when the host or user aborted the request (not the stream watchdog or a
 * `TimeoutError`).
 */
export function isUserAbort(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false
  const reason = signal.reason as { kind?: unknown; name?: unknown } | null | undefined
  return !WATCHDOG_KINDS.has(reason?.kind) && reason?.name !== "TimeoutError"
}

/** True when the stream watchdog closed the wire of a complete message. */
export function isPostStopClose(signal: AbortSignal | undefined): boolean {
  return (signal?.reason as { kind?: unknown } | null | undefined)?.kind === "post_stop_close"
}

/**
 * Build the `stream_error` canonical event for a terminal-less delta reply.
 *
 * @param content - What the reply had. It decides how core sends the request again.
 */
export function terminalLessError(content: ClosedReplyContent = "text"): CanonicalEvent {
  const message = "Delta proxy stream closed with no finish_reason and no delta.done"
  return closedChatStreamError(message, content)
}

/**
 * Build a single-element async iterable.
 *
 * @param value - The single item to yield.
 * @yields `value`.
 */
export async function* one<T>(value: T): AsyncIterable<T> {
  yield value
}

/** Resolve with `value` when `signal` aborts. */
export function whenAborted<T>(signal: AbortSignal, value: T): Promise<T> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(value)
    signal.addEventListener("abort", () => resolve(value), { once: true })
  })
}

/** Throw if an accumulated SSE line buffer exceeds {@link MAX_SSE_BUFFER_LENGTH}. */
export function assertSseBufferLimit(buffer: string): void {
  if (buffer.length <= MAX_SSE_BUFFER_LENGTH) return
  throw new Error(
    `stream_error: SSE line exceeded maximum length of ${MAX_SSE_BUFFER_LENGTH} bytes`,
  )
}

/**
 * Read a delta-proxy SSE stream. Yields chat chunks and {@link REPLY_END} at
 * `[DONE]` or shortly after `finish_reason`.
 *
 * The stream ends at `delta.done`, at EOF, when the grace expires, or on an
 * abort (see {@link DeltaSseOptions.signal}).
 *
 * @param body - Raw response body stream.
 * @param contentEncoding - Response `content-encoding` header value.
 * @param onDeltaDone - Callback invoked when the trailing `delta.done` frame arrives.
 * @param opts - Grace, timeout and abort options.
 * @yields Chat completion chunks and {@link REPLY_END}.
 * @returns True when the grace timer ended the stream.
 */
export async function* readDeltaSse(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  onDeltaDone: (done: DeltaDone) => void,
  opts: DeltaSseOptions = {},
): AsyncGenerator<OpenAIChatChunk | typeof REPLY_END, boolean, undefined> {
  const reader = await openPlaintextDeltaReader(body, contentEncoding, opts.signal)
  const graceMs = opts.graceMs ?? DELTA_DONE_GRACE_MS
  const timeout = opts.timeout ?? ((ms: number) => AbortSignal.timeout(ms))
  const decoder = new TextDecoder()
  const json = new JsonBodyDetector()
  let buffer = ""
  let eof = false
  let last = false
  let endSent = false
  let expired = false
  let usageSeen = false
  let doneSeen = false
  let pending: ReturnType<typeof reader.read> | undefined
  let grace: Promise<"grace"> | undefined
  let settle: Promise<"settle"> | undefined
  const { signal } = opts
  let watchAbort = signal !== undefined
  // One listener for the reply, and one promise for each race. A promise that
  // lives as long as the signal would keep the result of each race, so each
  // chunk of the reply.
  let wakeAbort: (() => void) | undefined
  const onAbort = (): void => wakeAbort?.()
  const nextAbort = (): Promise<"aborted"> =>
    new Promise((resolve) => {
      wakeAbort = () => resolve("aborted")
      if (signal?.aborted) wakeAbort()
    })
  const startGrace = (ms: number) => {
    grace = whenAborted(timeout(ms), "grace")
  }
  const onDone = (done: DeltaDone) => {
    last = true
    onDeltaDone(done)
  }

  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    while (!last) {
      pending ??= reader.read()
      const out = await Promise.race([
        pending,
        ...(grace ? [grace] : []),
        ...(settle && !endSent ? [settle] : []),
        ...(watchAbort ? [nextAbort()] : []),
      ])
      if (out === "aborted") {
        if (!grace) throw signal?.reason
        if (isUserAbort(signal)) break
        watchAbort = false
        continue
      }
      if (out === "grace") {
        expired = true
        break
      }
      if (out === "settle") {
        endSent = true
        yield REPLY_END
        continue
      }
      pending = undefined
      if (out.done) {
        eof = true
        break
      }
      buffer += decoder.decode(out.value, { stream: true })
      assertSseBufferLimit(buffer)
      let newlineIndex = buffer.indexOf("\n")
      while (newlineIndex >= 0 && !last) {
        const rawLine = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf("\n")
        if (isDoneLine(rawLine)) {
          if (!grace || (!doneSeen && opts.doneGraceMs !== undefined)) {
            startGrace(opts.doneGraceMs ?? graceMs)
          }
          doneSeen = true
          if (!endSent) {
            endSent = true
            yield REPLY_END
          }
          continue
        }
        json.line(rawLine)
        const chunk = parseDeltaSseLine(rawLine, onDone, opts.onMalformed)
        if (chunk === undefined) continue
        yield chunk
        if (chunk.choices?.[0]?.finish_reason && !grace) {
          startGrace(graceMs)
          if (SETTLE_MS < graceMs) settle = whenAborted(timeout(SETTLE_MS), "settle")
        }
        if (grace && chunk.usage && !usageSeen && !doneSeen && opts.doneGraceMs !== undefined) {
          usageSeen = true
          startGrace(opts.doneGraceMs)
        }
      }
    }
    if (!last) {
      buffer += decoder.decode()
      assertSseBufferLimit(buffer)
      // Only the end of the body cuts a line. After a grace the reply is complete.
      const chunk = parseDeltaSseLine(buffer, onDone, eof ? opts.onMalformed : undefined)
      if (chunk !== undefined) yield chunk
      else if (eof && isCutDataLine(buffer)) opts.onMalformed?.()
      json.line(buffer)
      const body = json.end()
      const error = (body?.jsonBody as { error?: unknown } | null | undefined)?.error
      if (hasError(error)) throw jsonBodyError(error)
      if (body) opts.onJsonBody?.(body)
    }
  } catch (err) {
    if (!grace) throw err
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (eof) reader.releaseLock()
    else cancelAndRelease(reader)
  }
  return expired
}

/**
 * Yield only the chat chunks of {@link readDeltaSse}, omitting {@link REPLY_END}.
 *
 * @param body - Raw response body stream.
 * @param contentEncoding - Response `content-encoding` header value.
 * @param onDeltaDone - Callback invoked when `delta.done` arrives.
 * @param graceMs - Post-completion grace in ms.
 * @yields Chat completion chunks.
 */
export async function* parseDeltaSse(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  onDeltaDone: (done: DeltaDone) => void,
  graceMs: number = DELTA_DONE_GRACE_MS,
): AsyncIterable<OpenAIChatChunk> {
  for await (const frame of readDeltaSse(body, contentEncoding, onDeltaDone, { graceMs })) {
    if (frame !== REPLY_END) yield frame
  }
}

/** The canonical event carrying stop reason and usage. */
export type MessageDelta = Extract<CanonicalEvent, { type: "message_delta" }>

type Delta = NonNullable<OpenAIChatChunk["choices"]>[number]["delta"]

function isCompleteJson(text: string): boolean {
  if (text.trim() === "") return true
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * Tracks late content arriving after `finish_reason` or `[DONE]` so
 * `generic-endpoint`'s `translateDeltaStream` can close blocks accurately.
 */
export class LateContent {
  /** True after the first `finish_reason` or `[DONE]`. */
  complete = false
  /** True when a chunk after that point had content, a finish reason, or usage. */
  changed = false
  private last: OpenAIChatChunk | undefined
  private finish: string | null = null
  private usage: OpenAIChatChunk["usage"]
  private stats: OpenAIChatChunk["mtplx_stats"]
  private readonly lateTools = new Set<number>()
  /** A tool call came after the last finish reason. */
  private openTool = false
  /** The output limit closed a tool call: no later finish reason replaces it. */
  private cut = false

  /** Observe one chunk of the reply. */
  observe(chunk: OpenAIChatChunk): void {
    this.last = chunk
    const choice = chunk.choices?.[0]
    if (chunk.usage) this.usage = chunk.usage
    if (chunk.mtplx_stats) this.stats = chunk.mtplx_stats
    if (this.complete) {
      if (choice || chunk.usage) this.changed = true
      for (const tc of choice?.delta?.tool_calls ?? []) this.lateTools.add(tc.index ?? 0)
    }
    if (choice?.delta?.tool_calls?.length) this.openTool = true
    if (choice?.finish_reason) {
      if (!this.cut) this.finish = choice.finish_reason
      this.cut ||= this.openTool && choice.finish_reason === "length"
      this.openTool = false
      this.complete = true
    }
  }

  /** Build a synthetic chunk for this reply with zero or one choice. */
  chunk(delta?: Delta, finishReason: string | null = null): OpenAIChatChunk {
    return {
      id: this.last?.id ?? "",
      object: "chat.completion.chunk",
      created: this.last?.created ?? 0,
      model: this.last?.model ?? "",
      choices: delta ? [{ index: 0, delta, finish_reason: finishReason }] : [],
    }
  }

  /** Produce the `message_delta` of the reply up to now before the translator ends. */
  async messageDelta(calls: ReadonlyMap<number, StreamedToolCall>): Promise<MessageDelta> {
    const toolCalls = [...calls.values()].map(({ index, id }) => ({ index, id }))
    const finish = this.lateTools.size > 0 && this.finish === "stop" ? "tool_calls" : this.finish
    const chunk = {
      ...this.chunk({ tool_calls: toolCalls }, finish),
      usage: this.usage,
      mtplx_stats: this.stats,
    }
    for await (const event of translateOpenAIChatStream(one(chunk))) {
      // The stream is still open, so a call can come after the finish reason.
      if (event.type === "message_delta") return { ...event, lostToolData: undefined }
    }
    throw new Error("the chat translator gave no message_delta")
  }

  /**
   * Build the closing chunk for late blocks, or `undefined` when nothing late
   * arrived. With no `finish_reason` there is none: the translator decides at
   * the end mark if the tool calls are complete.
   */
  closingChunk(calls: ReadonlyMap<number, StreamedToolCall>): OpenAIChatChunk | undefined {
    if (!this.changed || this.finish === null) return undefined
    let reason = this.finish
    if (this.lateTools.size > 0 && (reason === "stop" || reason === "tool_calls")) {
      const whole = [...this.lateTools].every((i) => isCompleteJson(calls.get(i)?.arguments ?? ""))
      reason = whole ? "tool_calls" : "length"
    }
    return this.chunk({}, reason)
  }
}
