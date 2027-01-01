/**
 * The end of a Chat Completions stream. The end marks are a `finish_reason` and
 * `data: [DONE]`.
 *
 * @module llm/openai-chat-end
 */

import {
  type StopDetails,
  type StopReason,
  type StreamErrorEvent,
  TOOL_CALLS_NOT_RUN,
} from "./canonical-events.ts"
import type { SseJsonBody } from "../utils/sse-parser.ts"
import type { OpenAIChatChunk } from "./openai-chat.ts"

/** What a reply with no end mark had: text, only other content, JSON and no stream, or nothing. */
export type ClosedReplyContent = "text" | "no_answer" | "not_stream" | "nothing"

/** The message of a reply with nothing in it. */
const EMPTY_REPLY = "The server sent an empty reply"
/** The message of a JSON body in place of a stream. */
const NOT_STREAM = "The server did not send a stream"

/**
 * The error of a Chat reply that ended with no end mark, or of an Anthropic
 * reply that ended with no `message_stop`.
 *
 * - `text`: core keeps the text and continues the turn one time.
 * - `no_answer`: the server answered, for example with only reasoning. The same
 *   request can give the same reply again, and each try can be billed. So the
 *   error has a provider code, and core limits the retries.
 * - `not_stream`: the body was a JSON answer ({@link isJsonAnswer}). The same
 *   limit, with a text that says so.
 * - `nothing`: no content came. It looks the same as a proxy that restarts, so
 *   it is a connection fault: core sends the request again with no limit, and
 *   the wait grows from 2 s. `retryDetail` makes the retry status name the cause.
 *
 * @param message - What the stream did not send.
 * @param content - What the reply had.
 */
export function closedChatStreamError(
  message: string,
  content: ClosedReplyContent,
): StreamErrorEvent {
  const fixed = { nothing: EMPTY_REPLY, not_stream: NOT_STREAM, no_answer: message, text: message }
  const cause = new Error(fixed[content])
  if (content === "nothing") {
    const hint = `${EMPTY_REPLY}. If this continues, check the URL and the server.`
    Object.assign(cause, { hint, retryDetail: "empty_reply" })
  } else if (content !== "text") {
    const hint =
      content === "not_stream"
        ? `${NOT_STREAM}: the reply is one JSON body. Check the URL, and that the server supports streams.`
        : "The server closed the stream with no answer. Try again, or change the prompt."
    const code = "no_answer"
    Object.assign(cause, { code, unknownProviderCode: code, hint })
  }
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause,
  }
}

/**
 * True when this chunk, as the last one, shows that the server ended the reply:
 * it has token counts and no content. Some servers send a running count in each
 * chunk. So after an earlier count (`usageSeen`), only a chunk with no choice,
 * the usage chunk of the OpenAI format, is a sign of the end.
 */
export function isFinalUsage(chunk: OpenAIChatChunk, usageSeen: boolean): boolean {
  if (!Object.values(chunk.usage ?? {}).some((n) => typeof n === "number" && n > 0)) return false
  if (!chunk.choices?.length) return true
  const delta = chunk.choices[0]?.delta
  const hasContent =
    delta?.content || delta?.reasoning_content || delta?.refusal || delta?.tool_calls?.length
  return !usageSeen && !hasContent
}

/**
 * False for no `error` field, and for one with only empty values (null, "", 0
 * or false): some servers send it on each chunk.
 */
export function hasError(error: unknown): boolean {
  return typeof error === "object" && error !== null
    ? Object.values(error).some(Boolean)
    : Boolean(error)
}

/** Words of letters in one case, as `rate_limit_exceeded` or `RESOURCE_EXHAUSTED`. */
const CODE_FORM = /^(?=.{1,64}$)(?:[a-z]{1,20}(?:[_.-][a-z]{1,20})*|[A-Z]{1,20}(?:_[A-Z]{1,20})*)$/
/** The start of an API key or a token. */
const KEY_PREFIX =
  /^(?:[sp]k[_-]|sk\.|rk_|key-|aiza|a[ks]ia|gh[a-z]_|glpat-|hf_|xox|xai-|gsk_|nvapi-|pplx-|tgp_|bearer)/i

/**
 * The name of a provider code that is safe to show, if any. A code can hold a
 * secret, also one with a class. A `401` in an error message starts an auth
 * refresh, so it has no name.
 */
export function codeName(code: unknown): string | undefined {
  const text = `${code}`
  if (/^\d{1,6}$/.test(text)) return text === "401" ? undefined : `code_${text}`
  return CODE_FORM.test(text) && !KEY_PREFIX.test(text) ? text : undefined
}

/** The stop details of a chunk that reports refused tool calls, or `null`. */
export function toolCallsNotRun(chunk: OpenAIChatChunk): StopDetails | null {
  const { tool_calls_dropped: count, tool_calls_dropped_reason: reason } = chunk.mtplx_stats ?? {}
  if (typeof count !== "number" || count <= 0) return null
  return {
    type: TOOL_CALLS_NOT_RUN,
    ...(typeof reason === "string" ? { message: reason } : {}),
  }
}

/**
 * False for null, "", 0, false, and for a list or an object with only such values.
 * It does not read below `depth` levels.
 */
function hasValue(value: unknown, depth = 8): boolean {
  if (typeof value !== "object" || value === null) return Boolean(value)
  return depth > 0 && Object.values(value).some((v) => hasValue(v, depth - 1))
}

/**
 * True when a chunk has a part of an answer: `completion_tokens` or
 * `reasoning_tokens` above 0, or a value in the `delta`, the `message` or the `text`
 * of a choice, also in a field that core does not know. The role and an empty
 * content, as in a keepalive, do not count. No other place counts, for example
 * `usage.output_tokens` or a `content` directly in the choice: such a reply is
 * then "nothing", with no limit for the retries.
 */
export function chatChunkHasAnswer(chunk: OpenAIChatChunk): boolean {
  const { completion_tokens: output, completion_tokens_details: details } = chunk.usage ?? {}
  if ((output ?? 0) > 0 || (details?.reasoning_tokens ?? 0) > 0) return true
  const choices: unknown = chunk.choices
  return (Array.isArray(choices) ? choices : []).some((choice) => {
    const { delta, message, text } = (choice ?? {}) as Record<string, unknown>
    return [delta, message, { text }].some((part) => hasValue({ ...(part as object), role: null }))
  })
}

/**
 * True for a JSON body that is clearly a Chat answer. Any other JSON can be a rate
 * limit or an overload in a shape that core does not know, so it gets no limit.
 */
export function isJsonAnswer(body: SseJsonBody | undefined): boolean {
  const choices = (body?.jsonBody as { choices?: unknown } | null | undefined)?.choices
  return Array.isArray(choices) && choices.length > 0
}

/** The canonical stop reason of a `finish_reason`. One that core does not know is `error`. */
export function mapFinishReason(reason: string): StopReason {
  switch (reason) {
    case "stop":
      return "end_turn"
    case "length":
      return "max_tokens"
    case "tool_calls":
    case "function_call":
      return "tool_use"
    case "content_filter":
      return "refusal"
    default:
      return "error"
  }
}
