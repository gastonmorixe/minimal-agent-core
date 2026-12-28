/**
 * Decoupled SSE stream splitter for native Chat Completions providers routed
 * through `minimal-agent-delta-proxy`.
 *
 * Native adapters cancel their response stream as soon as they see
 * `data: [DONE]` or shortly after `finish_reason`, whereas `delta-proxy` emits
 * `delta.done` AFTER `[DONE]` and AFTER its disk commit. This splitter hands
 * the adapter a clean UTF-8 SSE stream that closes immediately at `[DONE]`
 * while a background pump keeps reading the proxy socket solely to capture
 * `delta.done` within the grace window.
 *
 * @module llm/delta-proxy/split-sse
 */

import type { OpenAIChatChunk } from "../openai-chat.ts"
import { assertDecodableEncoding } from "../../utils/sse-parser.ts"

import { addToolCallDelta, type DeltaDone, type StreamedToolCall } from "./envelope.ts"
import { deltaFrameError, type PrefixBlame } from "./errors.ts"
import {
  assertSseBufferLimit,
  cancelAndRelease,
  DELTA_DONE_GRACE_MS,
  type DeltaSseOptions,
  isDoneLine,
  isPostStopClose,
  isUserAbort,
  openPlaintextDeltaReader,
  SHORT_GRACE,
  whenAborted,
} from "./sse.ts"

/** Summary handed to {@link SplitDeltaSseInput.onComplete} when the proxy pump ends. */
export interface SplitDeltaSseResult {
  /** Trailing `delta.done` frame captured after the reply, if any. */
  readonly deltaDone: DeltaDone | undefined
  /** Concatenated assistant text observed across streamed chat chunks. */
  readonly streamedText: string
  /** Streamed tool calls assembled with the same rules as delta-proxy. */
  readonly streamedToolCalls: StreamedToolCall[]
  /** True when the post-completion grace timer ended the background pump. */
  readonly graceExpired: boolean
  /** True when `finish_reason` or `data: [DONE]` was observed before exit. */
  readonly replyComplete: boolean
  /** True when the caller's `signal` aborted due to a user cancel. */
  readonly abortedByUser: boolean
  /**
   * Can the stored prefix be the cause of the failure? `none` for a failure with
   * no SSE `error` frame. Undefined after a complete reply, a user abort, or an
   * early stop of the reader.
   */
  readonly blame: PrefixBlame | undefined
}

/** Input options for {@link splitDeltaSseStream}. */
export interface SplitDeltaSseInput {
  /** Raw response body returned by the proxy HTTP request. */
  readonly rawBody: ReadableStream<Uint8Array>
  /** Response `content-encoding` header value (or null when absent). */
  readonly contentEncoding: string | null
  /** True when the response carried the `x-delta-proxy` header. */
  readonly isProxyResponse: boolean
  /** Optional request abort signal used to distinguish user cancel from normal stop. */
  readonly signal?: AbortSignal
  /** Optional grace and timeout overrides (tests inject a fast timeout signal). */
  readonly graceOpts?: DeltaSseOptions
  /** Optional provider id stamped onto mid-stream SSE `error` frame exceptions. */
  readonly providerId?: string
  /** Fired once as soon as `finish_reason` or `data: [DONE]` completes the reply. */
  readonly onReplyComplete?: () => void
  /** Fired exactly once when the background proxy pump finishes. */
  readonly onComplete: (result: SplitDeltaSseResult) => void
}

/** Result of {@link splitDeltaSseStream}. */
export interface SplitDeltaSseOutput {
  /** Clean UTF-8 OpenAI SSE byte stream handed to the native provider adapter. */
  readonly downstreamBody: ReadableStream<Uint8Array>
  /** Resolves when the background proxy pump finishes (`delta.done`, EOF, grace, or abort). */
  readonly done: Promise<void>
}

/**
 * Split a delta-proxy SSE response into a clean UTF-8 downstream stream for
 * native provider adapters and a background pump that collects `delta.done`.
 *
 * Canceling `downstreamBody` after `replyComplete` (without a user abort) leaves
 * the upstream proxy socket open so `delta.done` is still captured. Canceling
 * before `replyComplete` or on a user abort cancels upstream immediately. A time
 * limit of the stream watchdog before `replyComplete` does the same.
 */
export function splitDeltaSseStream(input: SplitDeltaSseInput): SplitDeltaSseOutput {
  assertDecodableEncoding(input.contentEncoding)

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const graceMs =
    input.graceOpts?.graceMs ?? (input.isProxyResponse ? DELTA_DONE_GRACE_MS : SHORT_GRACE.graceMs)
  const doneGraceMs =
    input.graceOpts?.doneGraceMs ?? (input.isProxyResponse ? undefined : SHORT_GRACE.doneGraceMs)
  const timeout = input.graceOpts?.timeout ?? ((ms: number) => AbortSignal.timeout(ms))

  let downstreamController!: ReadableStreamDefaultController<Uint8Array>
  let downstreamClosed = false
  let replyComplete = false
  let replyNotified = false
  let abortedByUser = false
  let readerStopped = false
  let upstreamCancelled = false
  let cancelReason: unknown
  let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const upstreamAbort = new AbortController()

  let resolveCancelWake!: () => void
  const cancelWake = new Promise<"cancel">((resolve) => {
    resolveCancelWake = () => resolve("cancel")
  })

  const notifyReplyComplete = (): void => {
    if (replyNotified) return
    replyNotified = true
    input.onReplyComplete?.()
  }

  const closeDownstream = (): void => {
    if (downstreamClosed) return
    downstreamClosed = true
    try {
      downstreamController.close()
    } catch {
      // Stream already closed or errored.
    }
  }

  const errorDownstream = (err: unknown): void => {
    if (downstreamClosed) return
    downstreamClosed = true
    try {
      downstreamController.error(err)
    } catch {
      // Stream already closed or errored.
    }
  }

  const enqueueDownstream = (bytes: Uint8Array): void => {
    if (downstreamClosed) return
    try {
      downstreamController.enqueue(bytes)
    } catch {
      downstreamClosed = true
    }
  }

  const cancelUpstreamNow = (reason?: unknown): void => {
    if (upstreamCancelled) return
    upstreamCancelled = true
    cancelReason = reason
    if (upstreamReader) {
      cancelAndRelease(upstreamReader, reason)
      upstreamReader = undefined
    }
    upstreamAbort.abort(reason)
    resolveCancelWake()
  }

  const downstreamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      downstreamController = controller
    },
    cancel(reason) {
      downstreamClosed = true
      if (!replyComplete || isUserAbort(input.signal)) {
        if (isUserAbort(input.signal)) abortedByUser = true
        // With an aborted signal and no user abort, a time limit ended the turn.
        else if (!input.signal?.aborted) readerStopped = true
        cancelUpstreamNow(reason)
      }
    },
  })

  const done = (async (): Promise<void> => {
    let deltaDone: DeltaDone | undefined
    let streamedText = ""
    const streamedToolCalls = new Map<number, StreamedToolCall>()
    let graceExpired = false
    let blame: PrefixBlame | undefined
    let eof = false
    let stopLoop = false
    let usageSeen = false
    let doneSeen = false
    let buffer = ""
    let grace: Promise<"grace"> | undefined

    const startGrace = (ms: number): void => {
      grace = whenAborted(timeout(ms), "grace")
    }

    const onSignalAbort = (): void => {
      // The adapter has the complete message, and it ends the stream itself.
      if (isPostStopClose(input.signal)) return
      if (isUserAbort(input.signal)) abortedByUser = true
      // After a complete reply, the pump still waits for `delta.done`.
      else if (replyComplete) return
      errorDownstream(input.signal?.reason ?? new DOMException("Aborted", "AbortError"))
      cancelUpstreamNow(input.signal?.reason)
    }

    if (input.signal?.aborted) {
      onSignalAbort()
    } else {
      input.signal?.addEventListener("abort", onSignalAbort, { once: true })
    }

    // The last line of a body can have no newline. The reader downstream must see
    // that too, or a cut line looks complete.
    const processLine = (rawLine: string, eol = "\n"): void => {
      const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
      if (isDoneLine(cleanLine)) {
        replyComplete = true
        notifyReplyComplete()
        enqueueDownstream(encoder.encode("data: [DONE]\n\n"))
        closeDownstream()
        if (!grace || (!doneSeen && doneGraceMs !== undefined)) {
          startGrace(doneGraceMs ?? graceMs)
        }
        doneSeen = true
        return
      }
      if (!cleanLine.startsWith("data:")) {
        enqueueDownstream(encoder.encode(`${cleanLine}${eol}`))
        return
      }
      const data = cleanLine.slice(5).trim()
      if (data.length === 0) {
        enqueueDownstream(encoder.encode(`${cleanLine}${eol}`))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(data)
      } catch {
        enqueueDownstream(encoder.encode(`${cleanLine}${eol}`))
        return
      }
      if (parsed !== null && typeof parsed === "object") {
        const frame = parsed as { type?: unknown; error?: unknown }
        if (frame.type === "delta.done") {
          deltaDone = parsed as DeltaDone
          stopLoop = true
          return
        }
        if (frame.error) {
          if (!replyComplete) {
            const err = deltaFrameError(frame.error, input.providerId)
            blame = err.prefixBlame
            errorDownstream(err)
            cancelUpstreamNow(frame.error)
          }
          stopLoop = true
          return
        }
      }
      const chunk = parsed as OpenAIChatChunk
      const delta = chunk.choices?.[0]?.delta
      if (typeof delta?.content === "string") streamedText += delta.content
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          addToolCallDelta(streamedToolCalls, { ...tc, index: tc.index ?? 0 })
        }
      }
      enqueueDownstream(encoder.encode(`${cleanLine}${eol}`))
      if (chunk.choices?.[0]?.finish_reason) {
        replyComplete = true
        notifyReplyComplete()
        if (!grace) startGrace(graceMs)
      }
      if (grace && chunk.usage && !usageSeen && !doneSeen && doneGraceMs !== undefined) {
        usageSeen = true
        startGrace(doneGraceMs)
      }
    }

    try {
      if (upstreamCancelled) {
        if (!input.rawBody.locked) void input.rawBody.cancel(cancelReason).catch(() => {})
        return
      }
      const reader = await openPlaintextDeltaReader(
        input.rawBody,
        input.contentEncoding,
        upstreamAbort.signal,
      )
      if (upstreamCancelled) {
        cancelAndRelease(reader, cancelReason)
        return
      }
      upstreamReader = reader

      let pending: ReturnType<typeof reader.read> | undefined
      while (!stopLoop && !upstreamCancelled) {
        pending ??= reader.read()
        const out = await Promise.race([pending, cancelWake, ...(grace ? [grace] : [])])
        if (out === "cancel") {
          void pending.catch(() => {})
          break
        }
        if (out === "grace") {
          void pending.catch(() => {})
          graceExpired = true
          break
        }
        pending = undefined
        if (out.done) {
          eof = true
          break
        }
        buffer += decoder.decode(out.value, { stream: true })
        assertSseBufferLimit(buffer)
        let newlineIndex = buffer.indexOf("\n")
        while (newlineIndex >= 0 && !stopLoop && !upstreamCancelled) {
          const rawLine = buffer.slice(0, newlineIndex)
          buffer = buffer.slice(newlineIndex + 1)
          newlineIndex = buffer.indexOf("\n")
          processLine(rawLine)
        }
      }

      if (!stopLoop && !upstreamCancelled && eof) {
        buffer += decoder.decode()
        assertSseBufferLimit(buffer)
        if (buffer.length > 0) {
          processLine(buffer, buffer.endsWith("\r") ? "\n" : "")
        }
      }
    } catch (err) {
      if (!replyComplete && !upstreamCancelled) {
        errorDownstream(err)
      }
    } finally {
      input.signal?.removeEventListener("abort", onSignalAbort)
      closeDownstream()
      const reader = upstreamReader
      upstreamReader = undefined
      if (reader) {
        if (eof) reader.releaseLock()
        else cancelAndRelease(reader, cancelReason)
      }
      const stopped = abortedByUser || readerStopped || isPostStopClose(input.signal)
      if (!replyComplete && !stopped) blame ??= "none"
      const sortedToolCalls = [...streamedToolCalls.values()].sort((a, b) => a.index - b.index)
      input.onComplete({
        deltaDone,
        streamedText,
        streamedToolCalls: sortedToolCalls,
        graceExpired,
        replyComplete,
        abortedByUser,
        blame,
      })
    }
  })()

  return { downstreamBody, done }
}
