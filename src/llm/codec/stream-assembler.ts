/**
 * Canonical event stream to {@link StreamedResponse}.
 *
 * The agent transport (`Agent.sendFn`) speaks one contract: yield text
 * deltas while the model streams, then return the assembled response
 * (content blocks, stop reason, usage). Every provider adapter emits
 * canonical events. This module turns those events into that contract.
 *
 * Concerns are split:
 *
 * 1. {@link ResponseBuilder} owns the response state: open blocks, closed
 *    blocks, full text, usage, and the recovery progress. One text or thinking
 *    block is open at a time. Tool calls can overlap: each open call has its
 *    own buffer, by block index.
 * 2. {@link assembleStreamedResponse} is the event loop. It routes each
 *    event to the builder, fires the hooks, and yields text.
 * 3. Terminal-less recovery (a stream that closes without a terminal event)
 *    is one function, {@link salvageTerminalLess}.
 * 4. Usage mapping lives in `./usage-record.ts`.
 *
 * @module llm/codec/stream-assembler
 */

import type { PluginEventsPort } from "../../bus/plugin-events-port.ts"
import type { CanonicalEvent, CanonicalUsage } from "../canonical-events.ts"
import type { ContentBlock } from "../messages.ts"
import type { TokenEstimator } from "../token-estimate.ts"
import {
  type AttemptProgress,
  attachAttemptProgress,
  ZERO_ATTEMPT_PROGRESS,
} from "../transport/attempt-progress.ts"
import {
  emitOutputEnd,
  getStreamDeltaAccumulator,
  resetStreamDeltaAccumulator,
} from "../transport/stream-delta.ts"
import type { StreamBlockEdge, StreamedResponse } from "../transport/types.ts"

import { OutputGuard, OutputRunawayError } from "./output-guard.ts"
import {
  DEFAULT_TOOL_ARG_GUARD,
  ToolArgGuard,
  type ToolArgLimits,
  ToolArgsRunawayError,
} from "./tool-arg-guard.ts"
import { type UsageRecord, usageRecordFromCanonical } from "./usage-record.ts"

/** Side-channel hooks. None of them changes what is yielded or returned. */
export interface StreamAssemblerHooks {
  /** Thinking text. Thinking never goes on the yield channel. */
  onThinkingDelta?: (text: string) => void | Promise<void>
  /** A `text` or `thinking` block started or stopped. A stop fires after the block is stored. */
  onBlockEdge?: (edge: StreamBlockEdge) => void | Promise<void>
  /**
   * Live-output telemetry port (spec S28). Streamed-output progress reports
   * here. This module never reads a global bus pointer.
   */
  pluginEvents?: PluginEventsPort
  /**
   * The (provider, model) token estimator for the live-output telemetry.
   * Absent: no `llm.outputDelta` is emitted (core has no chars ratio).
   */
  estimateTokens?: TokenEstimator
  /**
   * Per-tool limits of the tool-argument guard (`tool-arg-guard.ts`).
   * Absent, or a field absent: the default limits.
   */
  toolArgLimits?: (tool: string) => Partial<ToolArgLimits>
}

/** Largest text, thinking, or tool-input size one block can reach. */
const MAX_BLOCK_BYTES = 5 * 1024 * 1024

/** Tool ids and names the wire accepts. */
const TOOL_IDENT = /^[a-zA-Z0-9_-]{1,64}$/

/** Fallback `streamErrorType` per canonical error category. */
const STREAM_ERROR_TYPE_BY_CATEGORY: Record<string, string> = {
  overloaded: "overloaded_error",
  api: "api_error",
  timeout: "stream_idle",
  rate_limit: "rate_limit_error",
  // Not in a retryable set, and precise in the diagnostics line.
  billing: "insufficient_quota",
  auth: "authentication_error",
  canceled: "request_canceled",
  unknown: "unknown_error",
}

type StreamErrorEvent = Extract<CanonicalEvent, { type: "stream_error" }>

/** The open text or thinking block. */
type OpenBlock =
  | { kind: "text"; index: number; text: string }
  | { kind: "thinking"; thinking: string; signature: string }

/** One open tool call. `slot` is its place in the stored blocks. */
interface OpenToolCall {
  slot: number
  id: string
  name: string
  json: string
  guard: ToolArgGuard
}

/**
 * Stop reasons that say why the reply ended early. When the tool batch is
 * incomplete, all its calls are dropped and the reason stays, so the loop
 * handles it as usual. With any other reason an incomplete batch means that
 * the stream was cut.
 */
const EARLY_END_REASONS: ReadonlySet<string | null> = new Set([
  "refusal",
  "content_filter",
  "pause_turn",
  "context_window_exceeded",
  "schema_enforcement_failed",
])

/** Index used for the text block that collects refusal deltas. */
const REFUSAL_BLOCK_INDEX = -1

/** Parse an accumulated tool-input fragment. Empty, invalid or non-object JSON gives undefined. */
function parseToolJson(json: string): Record<string, unknown> | undefined {
  if (json.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The `tool_use_stop.input` value, when it is usable. Only a plain object
 * counts. A translator's `{ _raw }` marker means "could not parse", so it
 * does not count.
 */
function stopInput(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined
  const keys = Object.keys(input)
  if (keys.length === 1 && keys[0] === "_raw") return undefined
  return input as Record<string, unknown>
}

function assertWithinCap(current: number, added: number): void {
  if (current + added > MAX_BLOCK_BYTES) {
    throw new Error(`stream_error: Block accumulated size exceeded ${MAX_BLOCK_BYTES} bytes cap`)
  }
}

/**
 * Final usage of one response. The closing snapshot wins field by field. A
 * field it omits keeps the `message_start` value. Anthropic sends the cache
 * TTL split only on `message_start`, so a plain overwrite loses it.
 */
function finalUsage(start: CanonicalUsage | undefined, end: CanonicalUsage): CanonicalUsage {
  if (!start) return end
  const merged: CanonicalUsage = { ...start }
  for (const [key, value] of Object.entries(end)) {
    if (value !== undefined) Object.assign(merged, { [key]: value })
  }
  return merged
}

/** Mutable state of the response under assembly. */
class ResponseBuilder {
  text = ""
  stopReason: string | null = null
  forcedToolStop = false
  thinkingStripped = false
  stopDetails: { type: string; message?: string } | null = null
  responseId: string | undefined
  /** True once `message_stop` arrived: the response completed normally. */
  completed = false
  progress: AttemptProgress = { ...ZERO_ATTEMPT_PROGRESS }
  /** Stored blocks in start order. An open tool call holds its place with `null`. */
  private readonly slots: Array<ContentBlock | null> = []
  private open: OpenBlock | null = null
  /** Tool calls with no stop yet, by block index. */
  private readonly openTools = new Map<number, OpenToolCall>()
  /** Indexes of closed tool calls: a late event for one is a duplicate. */
  private readonly closedTools = new Set<number>()
  /** True after a tool event for an index that never started: a call is missing. */
  private orphanTool = false
  private startUsage: CanonicalUsage | undefined
  private usage: CanonicalUsage | undefined
  /** Text block indexes already stored, so a late `text_stop` cannot add one twice. */
  private readonly storedTextIndexes = new Set<number>()
  private readonly toolArgLimits: StreamAssemblerHooks["toolArgLimits"]
  /** The guards of the open text and thinking block. A new block gets a new guard. */
  private textGuard = new OutputGuard("text")
  private thinkingGuard = new OutputGuard("thinking")

  constructor(toolArgLimits?: StreamAssemblerHooks["toolArgLimits"]) {
    this.toolArgLimits = toolArgLimits
  }

  note(type: CanonicalEvent["type"]): void {
    this.progress = { ...this.progress, lastEventType: type }
  }

  start(ev: Extract<CanonicalEvent, { type: "message_start" }>): void {
    this.startUsage = ev.initialUsage
    this.usage = ev.initialUsage
    if (ev.thinkingStripped) this.thinkingStripped = true
    if (ev.messageId) {
      this.responseId = ev.messageId
      this.progress = { ...this.progress, responseId: ev.messageId }
    }
  }

  finish(ev: Extract<CanonicalEvent, { type: "message_delta" }>): void {
    this.stopReason = ev.stopReason
    this.stopDetails = ev.stopDetails ?? null
    if (ev.usage) this.usage = finalUsage(this.startUsage, ev.usage)
  }

  openText(index: number): void {
    this.close()
    this.textGuard = new OutputGuard("text")
    this.open = { kind: "text", index, text: "" }
  }

  openThinking(): void {
    this.close()
    this.progress = { ...this.progress, sawReasoning: true }
    this.thinkingGuard = new OutputGuard("thinking")
    this.open = { kind: "thinking", thinking: "", signature: "" }
  }

  /**
   * Open a tool call. It closes the open text or thinking block, but no other
   * tool call. A second start for an open index is an error: a later delta
   * for that index could belong to the two calls.
   */
  openToolUse(index: number, id: string, name: string): void {
    this.close()
    if (!TOOL_IDENT.test(id) || !TOOL_IDENT.test(name)) {
      throw new Error("stream_error: Invalid tool_use id or name")
    }
    if (this.openTools.has(index)) {
      throw new Error("stream_error: Two open tool_use blocks have the same index")
    }
    const limits = { ...DEFAULT_TOOL_ARG_GUARD, ...this.toolArgLimits?.(name) }
    const guard = new ToolArgGuard({ ...limits, tool: name })
    const slot = this.slots.push(null) - 1
    this.openTools.set(index, { slot, id, name, json: "", guard })
  }

  /**
   * Run a guard step. A trip carries the attempt progress, and the throw
   * ends the `for await`, which cancels the provider stream.
   */
  private guarded(step: () => void): void {
    try {
      step()
    } catch (err) {
      if (err instanceof ToolArgsRunawayError || err instanceof OutputRunawayError) {
        attachAttemptProgress(err, { ...this.progress })
      }
      throw err
    }
  }

  /** Append visible text. Text with no open text block still counts for `text`. */
  appendText(text: string): void {
    this.progress = { ...this.progress, sawText: true }
    assertWithinCap(this.text.length, text.length)
    this.guarded(() => this.textGuard.feed(text))
    if (this.open?.kind === "text") {
      assertWithinCap(this.open.text.length, text.length)
      this.open.text += text
    }
    this.text += text
  }

  /** Refusal text goes to its own text block so it is stored, not only shown. */
  appendRefusal(text: string): void {
    if (this.open?.kind !== "text" || this.open.index !== REFUSAL_BLOCK_INDEX) {
      this.openText(REFUSAL_BLOCK_INDEX)
    }
    this.appendText(text)
  }

  appendThinking(text: string): void {
    this.progress = { ...this.progress, sawReasoning: true }
    // The host shows each delta, also one with no open block.
    this.guarded(() => this.thinkingGuard.feed(text))
    if (this.open?.kind !== "thinking") return
    assertWithinCap(this.open.thinking.length, text.length)
    this.open.thinking += text
  }

  setSignature(signature: string): void {
    if (this.open?.kind === "thinking") this.open.signature = signature
  }

  /** The open call of this index. With none, note an orphan (see {@link orphanTool}). */
  private openTool(index: number): OpenToolCall | undefined {
    const call = this.openTools.get(index)
    if (!call && !this.closedTools.has(index)) this.orphanTool = true
    return call
  }

  /** Add arguments to the call of this index. An index that is not open changes no call. */
  appendToolInput(index: number, json: string): void {
    const call = this.openTool(index)
    if (!call) return
    assertWithinCap(call.json.length, json.length)
    this.guarded(() => call.guard.feed(json))
    call.json += json
  }

  /**
   * Close a text block. With no open text block this is the deferred-stop
   * pattern: a later block start already stored the text. Use `finalText`
   * only when that index was never stored (no deltas arrived for it).
   */
  closeText(ev: Extract<CanonicalEvent, { type: "text_stop" }>): void {
    if (this.open?.kind === "text") {
      this.close()
      return
    }
    if (this.storedTextIndexes.has(ev.index)) return
    const text = ev.finalText ?? ""
    if (text.trim().length === 0) return
    this.progress = { ...this.progress, sawText: true }
    this.guarded(() => new OutputGuard("text").feed(text))
    this.storeText(ev.index, text)
  }

  closeThinking(): void {
    if (this.open?.kind === "thinking") this.close()
  }

  /**
   * Close the tool call of this index. A stop for an index that is not open
   * never changes a different call.
   * Only a closed tool_use counts as completed.
   *
   * The streamed deltas win when they parse. When no delta arrived (or they do
   * not parse), use `reported`, the input on `tool_use_stop`. The OpenAI
   * Responses API can send the arguments only on
   * `function_call_arguments.done` / `output_item.done`, often for parallel
   * calls. Without this fallback the call runs with `{}`. The guard did not
   * read that input yet, so it scans it here.
   */
  closeToolUse(index: number, reported?: unknown): void {
    const call = this.openTool(index)
    if (!call) return
    let input = parseToolJson(call.json)
    if (!input) {
      const fallback = stopInput(reported)
      if (fallback) this.guarded(() => call.guard.check(JSON.stringify(fallback)))
      input = fallback ?? {}
    }
    this.openTools.delete(index)
    this.closedTools.add(index)
    this.storeToolUse(call, input)
    this.progress = {
      ...this.progress,
      completedToolCalls: this.progress.completedToolCalls + 1,
    }
  }

  /** True when a tool call has no stop, or a tool event had no call. */
  get incompleteToolBatch(): boolean {
    return this.openTools.size > 0 || this.orphanTool
  }

  /**
   * Drop the calls that must not run: each open call. After an orphan event
   * the closed calls are not safe too, so drop the full batch.
   */
  discardUnsafeToolUses(): void {
    this.openTools.clear()
    if (this.orphanTool) this.discardToolBatch()
  }

  /** Drop all tool calls, open and closed. None ran, so a new attempt is safe. */
  discardToolBatch(): void {
    this.openTools.clear()
    for (const [slot, block] of this.slots.entries()) {
      if (block?.type === "tool_use") this.slots[slot] = null
    }
    this.progress = { ...this.progress, completedToolCalls: 0 }
  }

  /**
   * Store the blocks that are open at `max_tokens`. The tool calls stay in
   * `openTools`, so {@link build} marks the batch as truncated and the loop
   * runs none of its calls.
   */
  closeTruncated(): void {
    this.close()
    for (const call of this.openTools.values()) {
      this.storeToolUse(call, parseToolJson(call.json) ?? {})
    }
  }

  /**
   * Store the open text or thinking block. Empty text is dropped: the
   * Anthropic API rejects it, and a stored one breaks resume. Thinking without
   * a signature is dropped: it cannot be sent back.
   */
  close(): void {
    const block = this.open
    this.open = null
    if (!block) return
    switch (block.kind) {
      case "text":
        if (block.text.trim().length > 0) this.storeText(block.index, block.text)
        break
      case "thinking":
        if (block.signature) {
          this.slots.push({
            type: "thinking",
            thinking: block.thinking,
            signature: block.signature,
          })
        }
        break
    }
  }

  usageRecord(): UsageRecord | undefined {
    return this.usage ? usageRecordFromCanonical(this.usage) : undefined
  }

  build(stop?: Pick<StreamedResponse, "stopReason" | "stopDetails">): StreamedResponse {
    return {
      blocks: this.slots.filter((block) => block !== null),
      text: this.text,
      stopReason: stop ? stop.stopReason : this.stopReason,
      ...(!stop &&
      this.stopReason === "max_tokens" &&
      (this.forcedToolStop || this.incompleteToolBatch)
        ? { truncatedToolBatch: true }
        : {}),
      ...(this.thinkingStripped ? { thinkingStripped: true } : {}),
      stopDetails: stop ? stop.stopDetails : this.stopDetails,
      usage: this.usageRecord(),
      responseId: this.responseId,
      // Only a response that reached `message_stop` gets a history id. A
      // salvaged or truncated stream keeps `responseId` for diagnostics only.
      ...(this.completed && this.responseId !== undefined
        ? { providerMessageId: this.responseId }
        : {}),
    }
  }

  private storeText(index: number, text: string): void {
    this.slots.push({ type: "text", text })
    this.storedTextIndexes.add(index)
  }

  private storeToolUse(call: OpenToolCall, input: Record<string, unknown>): void {
    this.slots[call.slot] = { type: "tool_use", id: call.id, name: call.name, input }
  }
}

/**
 * Re-shape a canonical stream error into the tagged `Error` the retry
 * classifier reads (`streamErrorType`, `retryable`), with the attempt
 * progress attached for terminal-less recovery.
 */
function taggedStreamError(ev: StreamErrorEvent, progress: AttemptProgress): Error {
  // The verbatim upstream type beats the lossy category map.
  const streamErrorType =
    ev.upstreamType ?? STREAM_ERROR_TYPE_BY_CATEGORY[ev.category ?? "unknown"] ?? "unknown_error"
  const err = (
    ev.cause instanceof Error
      ? ev.cause
      : new Error(`canonical stream error: ${ev.category ?? "unknown"}`)
  ) as Error & { streamErrorType?: string; retryable?: boolean }
  if (err.streamErrorType === undefined) err.streamErrorType = streamErrorType
  // The provider's explicit verdict wins over a category that maps to a
  // retryable tag (for example a billing error).
  if (ev.retryable === false) err.retryable = false
  return attachAttemptProgress(err, { ...progress })
}

/**
 * Recover a stream that closed without a terminal event (Responses-style
 * SSE that ends before `response.completed`), or that ended while a tool call
 * had no stop. Returns a response to use, or
 * `undefined` when the error must propagate to the retry layer.
 *
 * 1. Complete tool calls landed: return them as `tool_use`. The agent runs
 *    them once and does not replay the request.
 * 2. Text landed: return it as `end_turn`. The agent continues locally.
 * 3. Reasoning only, or nothing: throw, so the retry layer sends the request
 *    again. A cut stream has no retry limit. A reply that ended with
 *    `message_stop` has one (see {@link unfinishedToolCallError}).
 */
function salvageTerminalLess(b: ResponseBuilder): StreamedResponse | undefined {
  b.discardUnsafeToolUses()
  if (b.progress.completedToolCalls > 0) {
    b.close()
    return b.build({
      stopReason: "tool_use",
      stopDetails: {
        type: "stream_closed_without_terminal",
        message:
          "Provider closed the stream without a terminal event after complete tool call(s). Salvaged closed tools and continuing from local state",
      },
    })
  }
  if (b.progress.sawText || b.text.trim().length > 0) {
    b.close()
    return b.build({
      stopReason: "end_turn",
      stopDetails: {
        type: "stream_closed_without_terminal",
        message:
          "Provider closed the stream without a terminal event after partial output. Preserved text and discarding incomplete tool calls",
      },
    })
  }
  return undefined
}

/**
 * The response when the stop reason alone decides it, else `undefined`. This
 * comes before a salvage: a salvage would replace the reason with `tool_use`
 * and run calls of a reply that the provider ended early.
 *
 * - `max_tokens`: a call with no stop marks the batch as truncated.
 * - {@link EARLY_END_REASONS}: with an incomplete batch, or a `lost` stream,
 *   the reason stays and all the calls are dropped.
 */
function endByStopReason(b: ResponseBuilder, lost: boolean): StreamedResponse | undefined {
  if (b.stopReason === "max_tokens") {
    b.closeTruncated()
    return b.build()
  }
  if (!EARLY_END_REASONS.has(b.stopReason) || !(lost || b.incompleteToolBatch)) return undefined
  b.discardToolBatch()
  b.close()
  return b.build()
}

/** Provider code of a reply that ended with an incomplete tool batch. */
const UNFINISHED_TOOL_CALL = "unfinished_tool_call"

/**
 * The error of a stream that ended with an incomplete tool batch and no error
 * event. After `message_stop` (`ended`) the same request can give the same
 * reply again, so the error has a provider code: the agent loop and `withRetry`
 * limit the retries of such an error (`MAX_UNKNOWN_PROVIDER_CODE_RETRIES`).
 */
function unfinishedToolCallError(ended: boolean): StreamErrorEvent {
  const cause = new Error("The stream ended before a tool call was complete. No call was run.")
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause: ended
      ? Object.assign(cause, {
          code: UNFINISHED_TOOL_CALL,
          unknownProviderCode: UNFINISHED_TOOL_CALL,
        })
      : cause,
  }
}

/**
 * Consume a canonical event stream. Yield visible text deltas (text and
 * refusal), fire the hooks in stream order, and return the assembled
 * {@link StreamedResponse}.
 *
 * @yields visible text deltas as they arrive.
 */
export async function* assembleStreamedResponse(
  events: AsyncIterable<CanonicalEvent>,
  hooks: StreamAssemblerHooks = {},
): AsyncGenerator<string, StreamedResponse, undefined> {
  const b = new ResponseBuilder(hooks.toolArgLimits)
  const telemetry = getStreamDeltaAccumulator(hooks.estimateTokens)
  const countOutput = (text: string) => {
    telemetry.add(text)
    telemetry.maybeFlush(hooks.pluginEvents)
  }

  // Every exit path must drop the telemetry accumulator, or the next send
  // reuses stale pending tokens. Flush first so subscribers get the last window.
  try {
    for await (const ev of events) {
      b.note(ev.type)
      if (ev.type === "message_delta" && ev.truncatedToolBatch) b.forcedToolStop = true
      switch (ev.type) {
        case "message_start":
          b.start(ev)
          break
        case "text_start":
          b.openText(ev.index)
          await hooks.onBlockEdge?.({ block: "text", edge: "start" })
          break
        case "text_delta":
          b.appendText(ev.text)
          countOutput(ev.text)
          yield ev.text
          break
        case "text_stop":
          b.closeText(ev)
          await hooks.onBlockEdge?.({ block: "text", edge: "stop" })
          break
        case "thinking_start":
          b.openThinking()
          await hooks.onBlockEdge?.({ block: "thinking", edge: "start" })
          break
        case "thinking_delta":
          b.appendThinking(ev.text)
          countOutput(ev.text)
          await hooks.onThinkingDelta?.(ev.text)
          break
        case "thinking_signature":
          b.setSignature(ev.signature)
          break
        case "thinking_stop":
          b.closeThinking()
          await hooks.onBlockEdge?.({ block: "thinking", edge: "stop" })
          break
        case "tool_use_start":
          b.openToolUse(ev.index, ev.id, ev.name)
          break
        case "tool_use_input_delta":
          b.appendToolInput(ev.index, ev.partialJson)
          break
        case "tool_use_stop":
          b.closeToolUse(ev.index, ev.input)
          break
        case "refusal_delta":
          b.appendRefusal(ev.text)
          countOutput(ev.text)
          yield ev.text
          break
        case "message_delta":
          b.finish(ev)
          break
        case "message_stop":
          b.completed = true
          break
        case "ping":
          break
        case "stream_error": {
          if (ev.upstreamType === "stream_closed_without_terminal") {
            const response = endByStopReason(b, true) ?? salvageTerminalLess(b)
            if (response) return response
          }
          throw taggedStreamError(ev, b.progress)
        }
        default:
          throw new Error(`unhandled canonical event: ${JSON.stringify(ev satisfies never)}`)
      }
    }
  } finally {
    telemetry.flush(hooks.pluginEvents)
    emitOutputEnd("stream_end", hooks.pluginEvents)
    resetStreamDeltaAccumulator()
  }

  // A block left open means the stream stopped mid-block. At `max_tokens` a
  // truncated tool call still reaches the loop, which rejects the batch.
  const ended = endByStopReason(b, false)
  if (ended) return ended
  // A tool call with no stop never runs. The Chat Completions translator ends
  // like this when the stream closes with no `finish_reason`.
  if (b.incompleteToolBatch) {
    const cut = unfinishedToolCallError(b.completed)
    b.completed = false
    const salvaged = salvageTerminalLess(b)
    if (salvaged) return salvaged
    throw taggedStreamError(cut, b.progress)
  }
  b.close()
  return b.build()
}
