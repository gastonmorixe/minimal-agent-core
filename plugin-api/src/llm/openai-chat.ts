/**
 * OpenAI Chat Completions SSE → CanonicalEvent translator.
 *
 * Wire shape per chunk (the SSE `data:` JSON):
 *
 * ```
 *   {
 *     id: "chatcmpl-…",
 *     object: "chat.completion.chunk",
 *     created: <unix>,
 *     model: "gpt-4o",
 *     choices: [{
 *       index: 0,
 *       delta: {
 *         role?: "assistant",            // first chunk only
 *         content?: "Hello",             // text delta
 *         refusal?: "...",               // refusal delta
 *         tool_calls?: [{                // tool call delta
 *           index: 0,
 *           id?: "call_abc",             // first chunk for this index
 *           type?: "function",
 *           function: { name?, arguments? }
 *         }]
 *       },
 *       finish_reason: null | "stop" | "length" | "tool_calls" | "content_filter" | "function_call"
 *     }],
 *     usage?: {                          // final chunk (with stream_options.include_usage)
 *       prompt_tokens, completion_tokens, total_tokens,
 *       prompt_tokens_details: { cached_tokens },
 *       completion_tokens_details: { reasoning_tokens }
 *     }
 *   }
 * ```
 *
 * Stream ends with `data: [DONE]` (handled by the generic SSE parser).
 *
 * Provider-neutral: the full canonical↔OpenAI-compatible-chat WIRE CONTRACT —
 * stream translation ({@link translateOpenAIChatStream}), request validation
 * ({@link validateOpenAIRequest}), body building ({@link buildOpenAIChatBody}),
 * and auth-header building ({@link buildOpenAIHeaders}). It lives in the leaf
 * package because every OpenAI-compatible gateway provider (openrouter,
 * opencode, huggingface, wafer) speaks this exact wire format, not just the
 * OpenAI adapter. Wave G relocated it here from the `plugins/llm-openai/*`
 * files (which now re-export it) so the gateways vendor ONE shared wire
 * contract instead of cross-importing the openai plugin.
 *
 * The 2 genuinely-OpenAI-specific values are PARAMETRIZED so no openai-only
 * constant leaks into the neutral contract: `buildOpenAIHeaders` takes an
 * optional `userAgent` (the openai plugin passes its own UA; a gateway passes
 * its own or none), and `buildOpenAIChatBody` takes an optional
 * `allowedServiceTiers` set (the openai plugin passes OpenAI's tier set; a
 * gateway that has no tier concept passes nothing and the field is omitted).
 * Endpoint URLs are NOT here — each provider defines its own at the fetch site.
 *
 * @module llm/openai-chat
 */

import {
  type CanonicalEvent,
  type CanonicalUsage,
  type StopDetails,
  type StopReason,
  type StreamErrorEvent,
  type ToolUseStopEvent,
} from "./canonical-events.ts"
import {
  type AudioBlock,
  type CanonicalBlock,
  type CanonicalMessage,
  type FileBlock,
  type ImageSource,
  stringifyWireBlock,
  type ToolResultBlock,
  type VideoBlock,
} from "./canonical-messages.ts"
import type { CanonicalToolDefinition, ToolChoice } from "./canonical-tools.ts"
import { KNOWN_CODES, providerFrameClass } from "./delta-proxy/errors.ts"
import { CapabilityViolation, tagUpstreamError } from "./errors.ts"
import {
  modalityViolations,
  stripUnsupportedModalities,
  unsupportedAttachmentText,
} from "./modality-check.ts"
import type { CanonicalRequest } from "./canonical-request.ts"
import {
  chatChunkHasAnswer,
  closedChatStreamError,
  codeName,
  hasError,
  isFinalUsage,
  isJsonAnswer,
  mapFinishReason,
  toolCallsNotRun,
} from "./openai-chat-end.ts"
import type { ProviderAuth } from "./provider-auth.ts"
import type { ProviderValidationResult } from "./provider-plugin.ts"
import { readToolArguments } from "./tool-arguments.ts"
import { hoistToolResultMedia } from "./tool-result-media.ts"
import type { ModelView } from "../types/host-capabilities.ts"
import { SSE_DONE, SSE_FRAME_LOST, type SseJsonBody } from "../utils/sse-parser.ts"

export { chatChunkHasAnswer, isJsonAnswer }

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

export interface OpenAIChatChunk {
  id: string
  object: "chat.completion.chunk"
  created: number
  model: string
  choices?: Array<{
    index: number
    delta: {
      role?: "assistant"
      content?: string | null
      refusal?: string | null
      /** DeepSeek-style chain-of-thought reasoning. */
      reasoning_content?: string | null
      tool_calls?: Array<{
        index: number
        id?: string
        type?: "function"
        function?: { name?: string; arguments?: string | null }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
    completion_tokens_details?: { reasoning_tokens?: number }
  }
  /**
   * Extra facts of an MTPLX server, next to the last `finish_reason`. Only the
   * two fields that {@link translateOpenAIChatStream} reads are here.
   */
  mtplx_stats?: {
    /** Number of tool calls in the reply that the server did not send as calls. */
    tool_calls_dropped?: number
    /** A fixed code for the cause, for example `undeclared_parameter`. */
    tool_calls_dropped_reason?: string
  } | null
  /** An error that the server sent in the stream. */
  error?: unknown
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

/** Options for {@link translateOpenAIChatStream}. */
export interface TranslateOpenAIChatOptions {
  /**
   * True for a server that is not known, which possibly never sends an end mark
   * (a `finish_reason` or `[DONE]`). A text with no mark is then a complete
   * reply. A reply with no text and no mark is still an error.
   */
  endMarkOptional?: boolean
}

/**
 * Yield canonical events from a stream of OpenAI Chat chunks.
 *
 * Maintains:
 * - Synthesized `message_start` on the first chunk (Chat doesn't send
 *   one explicitly; we mint a `msg_chatcmpl-…` id from the chunk id).
 * - Per-tool-call accumulation by `tool_calls[i].index`. First chunk
 *   for an index carries `id` + `function.name`; subsequent chunks
 *   stream `function.arguments` fragments.
 * - One text "block" for the content deltas up to the next tool call (Chat has
 *   no separate start/stop markers within the assistant message).
 * - finish_reason → canonical StopReason. The last one wins, but none replaces
 *   a `length` that closed a tool call.
 * - No finish_reason: the tool calls stop only when `chunks` returns
 *   {@link SSE_DONE} (the end mark, with no malformed frame before it) and each
 *   call is complete (see {@link completeToolBatch}).
 *   Without a stop, the consumer runs no call.
 * - No finish_reason, no {@link SSE_DONE}, no tool call and no refusal: the
 *   server cut the reply, so a {@link closedChatStreamError} replaces the
 *   `message_stop`. Text or reasoning with a {@link isFinalUsage} chunk at the
 *   end is not cut, and with `endMarkOptional` a text is not cut. Such a reply
 *   ends with the stop reason `null`, and the host shows a warning.
 * - A JSON body in place of a stream ({@link SseJsonBody}): an error in it is the
 *   same as an error frame. Else it is a {@link closedChatStreamError}.
 * - finish_reason `tool_calls` and no tool call: `lostToolData`.
 * - A malformed frame ({@link SSE_FRAME_LOST}) in a reply with a tool call:
 *   `lostToolData`, also after a finish_reason. The consumer runs no call.
 * - An error frame before a finish_reason, or after the finish_reason `error`
 *   or `network_error`: one `stream_error` with the class of its code, then
 *   the end (see {@link chatFrameError}). After any other finish_reason, also one that core
 *   does not know, the reply is complete, and the frame changes nothing.
 * - finish_reason `error` or `network_error` and no error frame: a
 *   `stream_error` in place of the `message_stop`, with a limit for the retries.
 * - Final usage chunk (`choices: []` + `usage`) → MessageDeltaEvent.
 * - Tool calls that the server refused (`mtplx_stats.tool_calls_dropped`) →
 *   `stopDetails` of type `TOOL_CALLS_NOT_RUN`, with the reason code as
 *   its message. The text of the reply is never read for this.
 *
 * @param chunks - The chunks of the reply. Its return value is the {@link SseEnd}.
 * @param opts - What the server is known to send.
 * @yields Canonical events translated from each Chat Completions chunk.
 */
export async function* translateOpenAIChatStream(
  chunks: AsyncIterable<OpenAIChatChunk>,
  opts: TranslateOpenAIChatOptions = {},
): AsyncIterable<CanonicalEvent> {
  let messageStartEmitted = false
  let textIndex: number | null = null
  let thinkingIndex: number | null = null
  // Index → block index for tool calls
  const toolBlockIndex = new Map<number, number>()
  const toolNames = new Map<number, string>()
  const toolJson = new Map<number, string>()
  // The first fragment of a call that is not text, and the calls with a `null`.
  const toolBad = new Map<number, unknown>()
  const toolNull = new Set<number>()
  // The id and the name that the provider sent on the first chunk of each call.
  const toolSent = new Map<number, SentToolCall>()
  let toolConflict = false
  let end: unknown
  let sawTool = false
  let sawText = false
  let sawThinking = false
  let refused = false
  let answered = false
  let usageSeen = false
  let finalUsage = false
  let nextBlockIndex = 0
  let stopReason: StopReason | null = null
  let failed = false
  let truncatedToolBatch = false
  let notRun: StopDetails | null = null
  let lastUsage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let modelId: string | undefined

  // `for await` drops the return value of `chunks`, so read it here.
  async function* source(): AsyncIterable<OpenAIChatChunk> {
    end = yield* chunks
  }

  /** The stop event of a call. */
  const toolStop = (tcIndex: number, index: number): ToolUseStopEvent => {
    const raw = toolJson.get(tcIndex) ?? ""
    const stop = { type: "tool_use_stop", index } as const
    // The server sent a value that is not text. With no usable value, the
    // consumer refuses the call.
    if (toolBad.has(tcIndex)) {
      const value = toolBad.get(tcIndex)
      const isObject = typeof value === "object" && !Array.isArray(value)
      return { ...stop, ...(isObject ? {} : { input: value }), inputSource: "final" }
    }
    if (raw.trim() === "") {
      return toolNull.has(tcIndex)
        ? { ...stop, input: null, inputSource: "final" }
        : { ...stop, input: {}, inputSource: "default" }
    }
    // Arguments that are not a JSON object give no input. The consumer has
    // the same text from the deltas, and does not run the call.
    const { input } = readToolArguments(raw)
    return { ...stop, ...(input ? { input } : {}) }
  }

  for await (const chunk of source()) {
    modelId ??= chunk.model
    if (hasError(chunk.error) && (stopReason === null || failed)) {
      // The rest of the body is not read, and the connection can break in it. So the text is
      // usable only with a failed finish, and only for a fork.
      failed ||= chunk.choices?.[0]?.finish_reason === "error"
      yield { ...chatFrameError(chunk.error), ...(failed ? { partialTextFor: "fork" } : {}) }
      return
    }
    if (!messageStartEmitted) {
      messageStartEmitted = true
      yield {
        type: "message_start",
        messageId: chunk.id,
        modelId: chunk.model,
        initialUsage: lastUsage,
      }
    }

    // Capture usage from any chunk that has it. Some OpenAI-compatible APIs
    // (OpenCode Go, DeepSeek) send usage in the same chunk as the final
    // finish_reason/choice rather than a separate usage-only chunk.
    finalUsage = isFinalUsage(chunk, usageSeen)
    if (chunk.usage) {
      usageSeen = true
      lastUsage = mapOpenAIChatUsage(chunk.usage)
    }
    notRun = toolCallsNotRun(chunk) ?? notRun
    answered ||= notRun !== null || chatChunkHasAnswer(chunk)

    // Tolerate chunks with no `choices` array. The OpenAI standard always
    // sends `choices` (empty only on the trailing usage-only chunk), but
    // real-world OpenAI-compatible servers (MLX, vLLM, LM Studio, some proxies)
    // emit keepalive/ping and usage chunks that omit `choices` entirely.
    // Treat a missing array as empty rather than dereferencing it (which threw
    // `undefined is not an object (evaluating 'chunk.choices.length')` and
    // stalled the stream until the idle watchdog fired).
    //
    // Emit a `ping` for these no-choice chunks instead of silently swallowing
    // them: they are valid SSE frames that prove the connection is alive and
    // the server is working (e.g. an MLX server sending keepalives every 10s
    // during a ~30s prefill of a long prompt). The stream watchdog resets its
    // idle timer on any yielded canonical event, so surfacing the keepalive as
    // a `ping` is what keeps it from firing `stream_idle` mid-prefill and
    // aborting a healthy request. The agent/bridge ignore `ping` (see the
    // `case "ping": break` in llm/codec/stream-assembler.ts), so this is a pure
    // liveness signal with no content effect.
    const choices = chunk.choices ?? []
    if (choices.length === 0) {
      yield { type: "ping" }
      continue
    }

    const choice = choices[0]
    if (!choice) {
      yield { type: "ping" }
      continue
    }

    const delta = choice.delta ?? {}

    // Track whether this chunk produced any actionable canonical event. A
    // keepalive chunk during prefill has a choice with an empty delta
    // (`{role:"assistant",content:""}`) and `finish_reason:null`, so it matches
    // none of the branches below. Left unhandled it would yield nothing and the
    // idle watchdog would count it as silence. We yield a `ping` at the end of
    // the iteration when nothing else was produced, so the keepalive still
    // resets the watchdog's idle timer.
    let producedEvent = false

    // Reasoning content (DeepSeek-style thinking). Streamed as thinking
    // blocks — `reasoning_content` is the model's internal chain-of-thought.
    // Handled BEFORE text so a transition chunk that carries both
    // `content:"Pre"` and `reasoning_content:null` closes thinking first.
    // Emitting text_delta before thinking_stop makes the REPL's
    // onThinkingStop insert blank-line separators mid-word (orphaned
    // "Pre" / "Plug" / "All" rows in scrollback). Same ordering as Ollama.
    if (delta.reasoning_content !== undefined) {
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        if (thinkingIndex === null) {
          thinkingIndex = nextBlockIndex++
          yield { type: "thinking_start", index: thinkingIndex }
        }
        yield { type: "thinking_delta", index: thinkingIndex, text: delta.reasoning_content }
        sawThinking = true
        producedEvent = true
      } else if (thinkingIndex !== null) {
        yield { type: "thinking_stop", index: thinkingIndex }
        thinkingIndex = null
        producedEvent = true
      }
    }

    // Text content. Close any open thinking block first — covers providers
    // that drop the reasoning_content field entirely once content starts
    // (no explicit null clear), not only the same-chunk null clear above.
    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (thinkingIndex !== null) {
        yield { type: "thinking_stop", index: thinkingIndex }
        thinkingIndex = null
      }
      if (textIndex === null) {
        textIndex = nextBlockIndex++
        yield { type: "text_start", index: textIndex }
      }
      yield { type: "text_delta", index: textIndex, text: delta.content }
      sawText ||= delta.content.trim() !== ""
      producedEvent = true
    }

    // Refusal content
    if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
      yield { type: "refusal_delta", text: delta.refusal }
      refused = true
      producedEvent = true
    }

    // Tool call deltas
    if (delta.tool_calls) {
      if (thinkingIndex !== null) {
        yield { type: "thinking_stop", index: thinkingIndex }
        thinkingIndex = null
      }
      producedEvent = true
      sawTool ||= delta.tool_calls.length > 0
      for (const tc of delta.tool_calls) {
        // First chunk for this tool-call index: open the block.
        const sent = toolSent.get(tc.index)
        if (!toolBlockIndex.has(tc.index)) {
          // The consumer closes the text here. Later text is a new block.
          if (textIndex !== null) {
            yield { type: "text_stop", index: textIndex }
            textIndex = null
          }
          toolSent.set(tc.index, { id: tc.id, name: tc.function?.name })
          const blockIdx = nextBlockIndex++
          toolBlockIndex.set(tc.index, blockIdx)
          toolJson.set(tc.index, "")
          const id = tc.id ?? `call_${tc.index}`
          const name = tc.function?.name ?? "unknown"
          toolNames.set(tc.index, name)
          yield { type: "tool_use_start", index: blockIdx, id, name }
        } else if (
          (tc.id && tc.id !== sent?.id) ||
          (tc.function?.name && tc.function.name !== sent?.name)
        ) {
          toolConflict = true
        }
        // Stream the function name if it lands late (rare).
        if (tc.function?.name && toolNames.get(tc.index) === "unknown") {
          toolNames.set(tc.index, tc.function.name)
        }
        // Stream the arguments JSON fragment. The wire can break its type.
        const args: unknown = tc.function?.arguments
        if (args === null) toolNull.add(tc.index)
        else if (typeof args === "string" && args !== "") {
          const blockIdx = toolBlockIndex.get(tc.index) ?? -1
          toolJson.set(tc.index, (toolJson.get(tc.index) ?? "") + args)
          yield { type: "tool_use_input_delta", index: blockIdx, partialJson: args }
        } else if (args !== undefined && args !== "" && !toolBad.has(tc.index)) {
          toolBad.set(tc.index, args)
        }
      }
    }

    // Finish reason → close any open blocks + record stop reason.
    if (choice.finish_reason) {
      producedEvent = true
      // A server can send a second reason. It must not hide that the output
      // limit closed a call: the arguments of that call can be incomplete.
      if (!truncatedToolBatch) {
        stopReason = mapFinishReason(choice.finish_reason)
        failed = choice.finish_reason === "error" || choice.finish_reason === "network_error"
      }
      if (thinkingIndex !== null) {
        yield { type: "thinking_stop", index: thinkingIndex }
        thinkingIndex = null
      }
      if (textIndex !== null) {
        yield { type: "text_stop", index: textIndex }
        textIndex = null
      }
      // Chat has no separate tool stop. Valid JSON does not prove completion.
      if (stopReason === "max_tokens" && toolBlockIndex.size > 0) truncatedToolBatch = true
      for (const [tcIndex, blockIdx] of toolBlockIndex) yield toolStop(tcIndex, blockIdx)
      toolBlockIndex.clear()
      toolJson.clear()
      toolNames.clear()
      toolSent.clear()
      toolBad.clear()
      toolNull.clear()
    }

    // Keepalive / no-op chunk: a choice was present but its delta carried no
    // actionable content (the classic prefill keepalive is
    // `delta:{role:"assistant",content:""}` with `finish_reason:null`). Surface
    // it as a `ping` so the stream watchdog's idle timer resets on the live
    // frame instead of counting it as silence and firing `stream_idle`.
    if (!producedEvent) {
      yield { type: "ping" }
    }
  }

  const json = typeof end === "object" ? (end as SseJsonBody) : undefined
  const bodyError = (json?.jsonBody as { error?: unknown } | null | undefined)?.error
  if (hasError(bodyError)) {
    yield chatFrameError(bodyError, "in place of a stream")
    return
  }

  // The server ended the reply with no finish_reason. One decision
  // for the full batch: one bad call, and no call gets a stop.
  if (end === SSE_DONE && stopReason === null && !toolConflict && !toolBad.size) {
    const inputs = completeToolBatch(toolSent, toolJson)
    if (inputs) {
      stopReason = "tool_use"
      for (const [tcIndex, index] of toolBlockIndex) {
        yield { type: "tool_use_stop", index, input: inputs.get(tcIndex) }
      }
    }
  }

  // The lost frame can hold a call, or a part of one.
  const frameLost = end === SSE_FRAME_LOST && (sawTool || stopReason === "tool_use")
  // The server says that it called a tool, and no call arrived.
  const noCall = stopReason === "tool_use" && !sawTool && notRun === null
  const lost = frameLost || noCall
  // A refusal is not cut: the same request gets the same answer.
  const ended = stopReason !== null || end === SSE_DONE || sawTool || refused
  const accepted = finalUsage ? sawText || sawThinking : sawText && opts.endMarkOptional
  // Emit the terminal MessageDeltaEvent + MessageStopEvent.
  yield {
    type: "message_delta",
    stopReason,
    ...(truncatedToolBatch ? { truncatedToolBatch: true } : {}),
    ...(lost ? { lostToolData: true } : {}),
    ...(noCall && !frameLost ? { partialTextFor: "fork" as const } : {}),
    stopDetails: stopReason === "refusal" ? { type: "content_filter" } : notRun,
    usage: lastUsage,
  }
  // The provider said that the reply failed, and sent no error frame.
  if (failed) yield { ...chatFrameError({ code: "finish_reason_error" }), ...(sawTool ? {} : { partialTextFor: "fork" }) }
  else if (!ended && !accepted) {
    const other = isJsonAnswer(json) ? "not_stream" : answered ? "no_answer" : "nothing"
    const content = sawText ? "text" : other
    yield closedChatStreamError("Chat stream closed with no finish_reason and no [DONE]", content)
  } else yield { type: "message_stop" }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The `stream_error` of an error frame. {@link providerFrameClass} gives the
 * class of `code` and `type`, and a 402 is a billing error. A code with no
 * class is `transient` with `unknownProviderCode`, which limits its retries.
 *
 * The message shows only a {@link codeName}: the text of the provider can hold
 * a secret. An error that is a string is such a text, also when it has a class,
 * so it shows only one of the {@link KNOWN_CODES}. A number needs a class.
 */
function chatFrameError(error: unknown, where = "in the stream"): StreamErrorEvent {
  const isObject = typeof error === "object"
  const { code, type } = (isObject ? error : { code: error }) as { code?: unknown; type?: unknown }
  const fields = [code, type].filter((f) => typeof f === "string" || typeof f === "number")
  const [first, second] = fields.map((f) => (`${f}` === "402" ? "billing_error" : f))
  const c = providerFrameClass({ provider_code: first, type: second })
  const safe = isObject || (typeof error === "number" ? c !== undefined : KNOWN_CODES.has(error))
  const names = safe ? fields.map(codeName).filter((n) => n !== undefined) : []
  const name =
    names.find((n) => !n.startsWith("code_")) ??
    names[0] ??
    (c?.category === "auth" ? "authentication_error" : "unknown_error")
  const cause = new Error(`The provider sent an error ${where}: ${name}`)
  if (!c) Object.assign(cause, { unknownProviderCode: name })
  const cls = c ?? { errorClass: "transient" as const, streamErrorType: "api_error" }
  return {
    type: "stream_error",
    retryable: c?.retryable ?? true,
    category: c?.category ?? "api",
    upstreamType: cls.streamErrorType,
    cause: tagUpstreamError(cause, cls),
  }
}

/** What the provider sent to identify one tool call. */
interface SentToolCall {
  id?: string
  name?: string
}

/**
 * The input of each call, by `tool_calls[i].index`, when the full batch is
 * complete. Each call must have an index, a name, its own id, and arguments
 * that parse to a JSON object: a complete object cannot be the start of a
 * longer one. Else, or with no call, `undefined`.
 */
function completeToolBatch(
  calls: ReadonlyMap<number, SentToolCall>,
  json: ReadonlyMap<number, string>,
): Map<number, object> | undefined {
  const ids = new Set<string>()
  const inputs = new Map<number, object>()
  for (const [index, { id, name }] of calls) {
    if (!Number.isInteger(index) || !id?.trim() || !name?.trim() || ids.has(id)) return undefined
    ids.add(id)
    const raw = json.get(index) ?? ""
    const { input } = readToolArguments(raw)
    if (!input || raw.trim() === "") return undefined
    inputs.set(index, input)
  }
  return inputs.size > 0 ? inputs : undefined
}

/**
 * Map OpenAI Chat usage to {@link CanonicalUsage}. `prompt_tokens` includes
 * `prompt_tokens_details.cached_tokens`. Canonical `inputTokens` excludes
 * cached tokens, so subtract them. Without this, `used` and cost count the
 * cached tokens twice.
 */
function mapOpenAIChatUsage(usage: NonNullable<OpenAIChatChunk["usage"]>): CanonicalUsage {
  const prompt = usage.prompt_tokens ?? 0
  const cached = usage.prompt_tokens_details?.cached_tokens
  const out: CanonicalUsage = {
    inputTokens: Math.max(0, prompt - (cached ?? 0)),
    outputTokens: usage.completion_tokens ?? 0,
  }
  if (cached !== undefined) out.cacheReadTokens = cached
  if (usage.completion_tokens_details?.reasoning_tokens !== undefined) {
    out.reasoningTokens = usage.completion_tokens_details.reasoning_tokens
  }
  return out
}

// ===========================================================================
// Auth headers (buildOpenAIHeaders)
// ===========================================================================

/** Options for {@link buildOpenAIHeaders}. */
export interface OpenAIHeadersOpts {
  auth: ProviderAuth
  /** Optional explicit `OpenAI-Beta` header value. */
  beta?: string
  /**
   * Optional `user-agent` header. Provider-specific, so the neutral contract
   * takes it as a parameter: the OpenAI adapter passes its own UA
   * (`minimal-agent-openai/0.1`), a gateway passes its own or omits it. When
   * absent, no `user-agent` header is set.
   */
  userAgent?: string
}

/**
 * Build the auth + content headers for a Chat/Responses API request. The URL
 * is NOT built here (each provider defines its own endpoint); this only shapes
 * the OpenAI-compatible auth + content-type + optional beta/user-agent headers.
 */
export function buildOpenAIHeaders(opts: OpenAIHeadersOpts): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  }
  if (opts.userAgent) headers["user-agent"] = opts.userAgent

  switch (opts.auth.kind) {
    case "api-key":
      headers.authorization = `Bearer ${opts.auth.key}`
      if (opts.auth.organization) headers["openai-organization"] = opts.auth.organization
      if (opts.auth.project) headers["openai-project"] = opts.auth.project
      break
    case "oauth":
      headers.authorization = `Bearer ${opts.auth.token}`
      if (opts.auth.headers) Object.assign(headers, opts.auth.headers)
      break
    case "custom":
      Object.assign(headers, opts.auth.headers)
      break
  }

  if (opts.beta) headers["openai-beta"] = opts.beta
  return headers
}

// ===========================================================================
// Request validation (validateOpenAIRequest)
// ===========================================================================

/**
 * Provider preflight validation: checks a canonical request against the
 * resolved model's declared capabilities and returns the violations found.
 * Pure: no network, no I/O. Safe to call before dispatch. Provider-neutral —
 * every OpenAI-compatible gateway shares these capability rules.
 */
export function validateOpenAIRequest(
  req: CanonicalRequest,
  model: ModelView,
): ProviderValidationResult {
  const errors: CapabilityViolation[] = []
  const caps = model.capabilities

  if (req.generation?.temperature !== undefined && !caps.acceptsTemperature) {
    errors.push(
      new CapabilityViolation("acceptsTemperature", `model ${model.id} rejects temperature`),
    )
  }
  if (req.generation?.topP !== undefined && !caps.acceptsTopP) {
    errors.push(new CapabilityViolation("acceptsTopP", `model ${model.id} rejects top_p`))
  }
  if (req.generation?.topK !== undefined && !caps.acceptsTopK) {
    errors.push(new CapabilityViolation("acceptsTopK", `model ${model.id} has no top_k`))
  }
  if (req.generation?.seed !== undefined && !caps.acceptsSeed) {
    errors.push(new CapabilityViolation("acceptsSeed", `model ${model.id} rejects seed`))
  }

  const thinking = req.thinking
  if (thinking) {
    if (thinking.mode === "adaptive" && !caps.thinking.adaptive) {
      errors.push(
        new CapabilityViolation(
          "thinking.adaptive",
          `model ${model.id} doesn't stream adaptive reasoning on this surface (use the Responses surface)`,
        ),
      )
    }
    if (thinking.mode === "extended" && !caps.thinking.extended) {
      errors.push(
        new CapabilityViolation(
          "thinking.extended",
          `model ${model.id} doesn't support extended thinking with budget_tokens (use effort)`,
        ),
      )
    }
    if (
      (thinking.mode === "adaptive" || thinking.mode === "extended") &&
      (thinking.display === "visible" || thinking.display === "summary") &&
      !caps.thinking.visible
    ) {
      errors.push(
        new CapabilityViolation(
          "thinking.visible",
          `model ${model.id} can't surface visible reasoning deltas on this surface`,
        ),
      )
    }
  }

  if (req.effort && !caps.effort.levels.includes(req.effort)) {
    errors.push(
      new CapabilityViolation(
        "effort",
        `model ${model.id} reasoning levels are [${caps.effort.levels.join(", ")}], not "${req.effort}"`,
      ),
    )
  }

  const hasMidConvSystem = req.messages.some((m) => m.role === "system")
  if (hasMidConvSystem && !caps.midConversationSystem) {
    errors.push(
      new CapabilityViolation(
        "midConversationSystem",
        `model ${model.id} rejects role:"system" inside messages[]`,
      ),
    )
  }

  if (req.speed === "fast" && !caps.speedFast) {
    errors.push(
      new CapabilityViolation("speedFast", `model ${model.id} doesn't support speed:"fast"`),
    )
  }

  if (req.outputFormat?.type === "json_schema" && !caps.structuredOutputs) {
    errors.push(
      new CapabilityViolation(
        "structuredOutputs",
        `model ${model.id} doesn't support structured outputs`,
      ),
    )
  }

  const last = req.messages[req.messages.length - 1]
  if (
    last?.role === "assistant" &&
    !caps.assistantPrefill &&
    last.content.some((b) => b.type === "text" && b.text.length > 0)
  ) {
    errors.push(
      new CapabilityViolation("assistantPrefill", `model ${model.id} rejects assistant prefill`),
    )
  }

  if (req.previousResponseId && !caps.serverSideHistory) {
    errors.push(
      new CapabilityViolation(
        "serverSideHistory",
        `model ${model.id} (Chat surface) doesn't accept previousResponseId; send full messages[]`,
      ),
    )
  }

  errors.push(...modalityViolations(req.messages, caps, model.id))

  if (errors.length === 0) return { ok: true, errors }

  const allModality = errors.every((e) => e.capability === "modalities")
  if (allModality) {
    const cleaned = stripUnsupportedModalities(req.messages, caps, model.id)
    return { ok: false, errors, degrade: { ...req, messages: cleaned } }
  }

  return { ok: false, errors }
}

// ===========================================================================
// Request body (buildOpenAIChatBody)
// ===========================================================================

export interface OpenAIChatRequestBody {
  model: string
  messages: OpenAIChatMessage[]
  tools?: OpenAIChatTool[]
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } }
  parallel_tool_calls?: boolean
  response_format?: OpenAIChatResponseFormat
  max_tokens?: number
  max_completion_tokens?: number
  temperature?: number
  top_p?: number
  seed?: number
  stop?: string | string[]
  stream?: boolean
  stream_options?: { include_usage: boolean }
  reasoning_effort?: "low" | "medium" | "high" | "max"
  metadata?: Record<string, string>
  user?: string
  store?: boolean
  prediction?: { type: "content"; content: string }
  service_tier?: "auto" | "default" | "flex" | "scale" | "priority"
}

export interface OpenAIChatMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool"
  content?: string | OpenAIChatContentPart[] | null
  name?: string
  tool_call_id?: string
  tool_calls?: Array<{
    id: string
    type: "function"
    function: { name: string; arguments: string }
  }>
  refusal?: string
}

export type OpenAIChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "file"; file: { file_data?: string; file_id?: string; filename?: string } }
  | { type: "video_url"; video_url: { url: string } }

/**
 * Wire options for {@link buildOpenAIChatBody} that differ between the
 * OpenAI-compatible gateways. Each option is off by default; a block that an
 * option does not enable becomes a placeholder text block (no silent drop).
 */
export interface OpenAIChatEncodeOptions {
  /**
   * Send a video block as a `video_url` part (url or data URL). Enable it
   * only for a gateway that takes `video_url` (for example OpenRouter, Meta).
   */
  video?: boolean
  /**
   * Send a url file source as `file.file_data` (OpenRouter takes a URL
   * there). Off: a url file becomes a placeholder.
   */
  fileUrl?: boolean
}

export interface OpenAIChatTool {
  type: "function"
  function: {
    name: string
    description?: string
    parameters: object
    strict?: boolean
  }
}

export type OpenAIChatResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; json_schema: { name: string; schema: object; strict?: boolean } }

/**
 * Build the Chat Completions request body from a canonical request: maps
 * messages/tools/sampling knobs onto the chat-completions wire shape.
 *
 * `allowedServiceTiers` parametrizes the ONE openai-specific value: the OpenAI
 * adapter passes its tier set (`{auto,default,flex,scale,priority}`); a gateway
 * with no service-tier concept passes nothing and the `service_tier` field is
 * omitted from the body. This keeps the neutral contract free of any
 * openai-only constant.
 */
export function buildOpenAIChatBody(
  req: CanonicalRequest,
  model: ModelView,
  allowedServiceTiers?: ReadonlySet<string>,
  opts: OpenAIChatEncodeOptions = {},
): OpenAIChatRequestBody {
  const body: OpenAIChatRequestBody = {
    model: model.vendorIds?.firstParty ?? req.modelId,
    messages: buildChatMessages(req, { ...opts, modelId: model.id }),
  }

  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.filter((t) => !t.server).map(toChatTool)
  }
  if (req.toolChoice) body.tool_choice = toChatToolChoice(req.toolChoice)

  const isReasoningModel = model.capabilities.effort.levels.length > 0
  if (req.generation?.maxOutputTokens !== undefined) {
    const cap = Math.min(req.generation.maxOutputTokens, model.capabilities.maxOutputTokens)
    if (isReasoningModel) body.max_completion_tokens = cap
    else body.max_tokens = cap
  }

  if (req.generation?.temperature !== undefined && model.capabilities.acceptsTemperature) {
    body.temperature = req.generation.temperature
  }
  if (req.generation?.topP !== undefined && model.capabilities.acceptsTopP) {
    body.top_p = req.generation.topP
  }
  if (req.generation?.seed !== undefined && model.capabilities.acceptsSeed) {
    body.seed = req.generation.seed
  }
  if (req.generation?.stop && model.capabilities.acceptsStopSequences) {
    body.stop = req.generation.stop
  }

  if (req.effort && isReasoningModel && model.capabilities.effort.levels.includes(req.effort)) {
    body.reasoning_effort = req.effort as OpenAIChatRequestBody["reasoning_effort"]
  }

  if (req.outputFormat) {
    body.response_format = toChatResponseFormat(req.outputFormat, model)
  }

  body.stream = req.stream ?? true
  if (body.stream) {
    body.stream_options = { include_usage: true }
  }

  const vendor = req.vendor?.openai
  if (vendor?.parallelToolCalls !== undefined) body.parallel_tool_calls = vendor.parallelToolCalls
  if (vendor?.user) body.user = vendor.user
  if (vendor?.store !== undefined) body.store = vendor.store
  if (vendor?.prediction) body.prediction = vendor.prediction

  if (req.metadata?.custom) body.metadata = { ...req.metadata.custom }

  // Provider-neutral service tier → OpenAI `service_tier`, gated on the caller's
  // allowed set (openai passes its tier set; gateways without the concept omit).
  const tier = vendor?.serviceTier ?? req.serviceTier
  if (tier !== undefined && allowedServiceTiers?.has(tier)) {
    body.service_tier = tier as NonNullable<OpenAIChatRequestBody["service_tier"]>
  }

  return body
}

/** Encode options plus the model id that a placeholder names. */
type ChatEncodeContext = OpenAIChatEncodeOptions & { modelId: string }

function buildChatMessages(req: CanonicalRequest, ctx: ChatEncodeContext): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = []
  if (req.system && req.system.length > 0) {
    const text = req.system
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n")
    if (text) out.push({ role: "system", content: text })
  }
  // A Chat tool message takes only text. Move tool result media to the user
  // message that the sibling path sends after the tool messages.
  for (const msg of hoistToolResultMedia(req.messages)) {
    const toolResultBlocks = msg.content.filter(
      (b): b is ToolResultBlock => b.type === "tool_result",
    )
    if (toolResultBlocks.length > 0) {
      for (const tr of toolResultBlocks) {
        const text = tr.content
          .map((c) => (c.type === "text" ? c.text : ""))
          .filter(Boolean)
          .join("\n")
        out.push({ role: "tool", tool_call_id: tr.toolUseId, content: text })
      }
      const nonResultBlocks = msg.content.filter((b) => b.type !== "tool_result")
      if (nonResultBlocks.length > 0) {
        out.push(canonicalMessageToChat({ ...msg, content: nonResultBlocks }, ctx))
      }
    } else {
      out.push(canonicalMessageToChat(msg, ctx))
    }
  }
  return out
}

function canonicalMessageToChat(msg: CanonicalMessage, ctx: ChatEncodeContext): OpenAIChatMessage {
  if (msg.role === "tool") {
    // The JSON copy drops the metadata keys `sideband` and `outcome` (SPEC v6.1 D9).
    const text = msg.content.map((b) => (b.type === "text" ? b.text : stringifyWireBlock(b))).join("\n")
    return { role: "tool", tool_call_id: msg.toolCallId, content: text }
  }
  if (msg.role === "system") {
    const text = msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
    return { role: "system", content: text }
  }
  const toolCalls: NonNullable<OpenAIChatMessage["tool_calls"]> = []
  const parts: OpenAIChatContentPart[] = []
  for (const block of msg.content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text })
    } else if (block.type === "image") {
      const part = imageToChatPart(block)
      parts.push(part ?? placeholderPart(block, ctx))
    } else if (block.type === "audio") {
      parts.push(audioToChatPart(block) ?? placeholderPart(block, ctx))
    } else if (block.type === "file") {
      parts.push(fileToChatPart(block, ctx) ?? placeholderPart(block, ctx))
    } else if (block.type === "video") {
      parts.push(videoToChatPart(block, ctx) ?? placeholderPart(block, ctx))
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input),
        },
      })
    }
  }

  const result: OpenAIChatMessage = {
    role: msg.role === "user" ? "user" : "assistant",
  }
  if (parts.length === 1 && parts[0]?.type === "text") {
    result.content = parts[0].text
  } else if (parts.length > 0) {
    result.content = parts
  } else if (toolCalls.length === 0) {
    result.content = ""
  }
  if (toolCalls.length > 0) result.tool_calls = toolCalls
  return result
}

/** The text part that replaces an attachment this encoder cannot send. */
function placeholderPart(
  block: Parameters<typeof unsupportedAttachmentText>[0],
  ctx: ChatEncodeContext,
): OpenAIChatContentPart {
  return { type: "text", text: unsupportedAttachmentText(block, ctx.modelId).text }
}

/** Audio MIME type to the Chat Completions `input_audio.format` value. */
const AUDIO_FORMAT_BY_MIME: Readonly<Record<string, string>> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mpeg3": "mp3",
  "audio/x-mpeg-3": "mp3",
}

/**
 * The `input_audio.format` for a base64 audio source: the MIME type mapped to
 * `wav` / `mp3` when it names one, else the source `format` as given.
 */
export function chatAudioFormat(source: { format: string; mediaType?: string }): string {
  const mime = source.mediaType?.split(";")[0]?.trim().toLowerCase()
  return (mime && AUDIO_FORMAT_BY_MIME[mime]) || source.format
}

function audioToChatPart(block: AudioBlock): OpenAIChatContentPart | null {
  const src = block.source
  if (src.kind !== "base64") return null
  return { type: "input_audio", input_audio: { data: src.data, format: chatAudioFormat(src) } }
}

/**
 * A file block as a Chat Completions `file` part. Chat Completions takes PDF
 * only: base64 PDF goes as a data URL in `file_data`, a `file_id` goes as
 * is, and a url PDF goes in `file_data` only when {@link
 * OpenAIChatEncodeOptions.fileUrl} is on. Every other case returns null.
 */
function fileToChatPart(block: FileBlock, ctx: ChatEncodeContext): OpenAIChatContentPart | null {
  const src = block.source
  if (src.kind === "file_id") return { type: "file", file: { file_id: src.fileId } }
  const mime = src.mediaType?.toLowerCase()
  if (src.kind === "base64") {
    if (mime !== "application/pdf") return null
    return {
      type: "file",
      file: {
        file_data: `data:${src.mediaType};base64,${src.data}`,
        filename: src.filename ?? "document.pdf",
      },
    }
  }
  if (!ctx.fileUrl) return null
  if (mime !== undefined && mime !== "application/pdf") return null
  return { type: "file", file: { file_data: src.url, filename: src.filename ?? "document.pdf" } }
}

/** A video block as a `video_url` part, only when the gateway enables video. */
function videoToChatPart(block: VideoBlock, ctx: ChatEncodeContext): OpenAIChatContentPart | null {
  if (!ctx.video) return null
  const src = block.source
  if (src.kind === "url") return { type: "video_url", video_url: { url: src.url } }
  if (src.kind === "base64") {
    return { type: "video_url", video_url: { url: `data:${src.mediaType};base64,${src.data}` } }
  }
  return null
}

function imageToChatPart(block: {
  source: ImageSource
  type: "image"
}): OpenAIChatContentPart | null {
  const src = block.source
  if (src.kind === "url")
    return { type: "image_url", image_url: { url: src.url, detail: src.detail } }
  if (src.kind === "base64") {
    return {
      type: "image_url",
      image_url: { url: `data:${src.mediaType};base64,${src.data}`, detail: src.detail },
    }
  }
  return null
}

function toChatTool(tool: CanonicalToolDefinition): OpenAIChatTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as object,
      strict: tool.strict,
    },
  }
}

function toChatToolChoice(choice: ToolChoice): OpenAIChatRequestBody["tool_choice"] {
  switch (choice.type) {
    case "auto":
      return "auto"
    case "none":
      return "none"
    case "any":
      return "required"
    case "tool":
      return { type: "function", function: { name: choice.name } }
    default: {
      throw new Error(`unhandled tool choice: ${String(choice satisfies never)}`)
    }
  }
}

const DEFAULT_SCHEMA_NAME = "output"

/**
 * OpenAI `json_schema.name` allows only `[a-zA-Z0-9_-]`, max 64 chars.
 * Replace other chars with "_", cut to 64, fall back to "output" when empty.
 * Same rule as the OpenAI plugin builder (SPEC-ONESHOT T4/T4b).
 */
export function sanitizeSchemaName(name: string | undefined): string {
  const clean = (name ?? "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
  return clean.length > 0 ? clean : DEFAULT_SCHEMA_NAME
}

/**
 * Strict gate (SPEC-ONESHOT D-4): send `strict: true` only when the request
 * asks for it AND the model capability `structuredOutputs` is true.
 * Otherwise omit the field, so a compat provider without strict support
 * does not reject the request.
 */
export function wantsStrictSchema(
  fmt: { strict?: boolean },
  model: Pick<ModelView, "capabilities">,
): boolean {
  return fmt.strict === true && model.capabilities.structuredOutputs === true
}

function toChatResponseFormat(
  fmt: NonNullable<CanonicalRequest["outputFormat"]>,
  model: ModelView,
): OpenAIChatResponseFormat {
  if (fmt.type === "json_schema") {
    const jsonSchema: { name: string; schema: object; strict?: boolean } = {
      name: sanitizeSchemaName(fmt.name),
      schema: fmt.schema,
    }
    if (wantsStrictSchema(fmt, model)) jsonSchema.strict = true
    return { type: "json_schema", json_schema: jsonSchema }
  }
  return fmt.type === "json_object" ? { type: "json_object" } : { type: "text" }
}

// Silence unused-import warning on CanonicalBlock (kept for parity with the
// source module's content modeling).
void (null as unknown as CanonicalBlock | undefined)
