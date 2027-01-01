/**
 * The `schema_enforcement_failed` stop reason (Claude 5.6+). The model ended
 * the response because its structured output or a strict tool call did not
 * match the schema. Anthropic says: discard the response, do not run its tool
 * calls, keep it out of history, and send the same request again. When it
 * fails again, the prompt and the schema can disagree, so do not loop
 * forever.
 *
 * The send seam calls {@link schemaEnforcementError} on each response. A
 * failed response becomes a `transient` error with the tag
 * {@link SCHEMA_ENFORCEMENT_FAILED_TAG}. Thus the response never reaches
 * history, persistence or tool dispatch, and the usual retry path runs. The
 * stop table bounds the retries (`MAX_SCHEMA_ENFORCEMENT_RETRIES`).
 *
 * @module sdk/schema-enforcement
 */

import { SCHEMA_ENFORCEMENT_FAILED_TAG, TERMINAL_LESS_TAG } from "../llm/transport/retry-policy.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import { MAX_SCHEMA_ENFORCEMENT_RETRIES } from "./stop-policy.ts"

/**
 * The user hint of a paused turn. The turn pauses only after the bounded
 * retries, thus the hint gives the number of tries.
 */
export const SCHEMA_ENFORCEMENT_HINT =
  `The model output did not agree with its schema after ${MAX_SCHEMA_ENFORCEMENT_RETRIES + 1} tries. ` +
  "The prompt or the schema can need a change."

/** The error that replaces a discarded `schema_enforcement_failed` response. */
export class SchemaEnforcementFailedError extends Error {
  readonly streamErrorType = SCHEMA_ENFORCEMENT_FAILED_TAG
  readonly errorClass = "transient" as const
  /** The one-line user hint. The pause `error` event shows it. */
  readonly hint = SCHEMA_ENFORCEMENT_HINT
  /** Number of `tool_use` blocks in the discarded response. They did not run. */
  readonly discardedToolCalls: number

  constructor(discardedToolCalls: number) {
    super(
      `${SCHEMA_ENFORCEMENT_FAILED_TAG}: the response did not match its schema and was discarded`,
    )
    this.name = "SchemaEnforcementFailedError"
    this.discardedToolCalls = discardedToolCalls
  }
}

/**
 * True when a stop reason (the canonical value or the raw provider string)
 * is `schema_enforcement_failed`.
 *
 * @param stopReason - The stop reason of a response.
 * @param detailType - The `stopDetails.type` of the response, when it has one.
 * @returns True for a schema enforcement failure.
 */
export function isSchemaEnforcementFailed(
  stopReason: string | null | undefined,
  detailType?: string | null,
): boolean {
  return (
    stopReason === SCHEMA_ENFORCEMENT_FAILED_TAG || detailType === SCHEMA_ENFORCEMENT_FAILED_TAG
  )
}

/** The error text of a side call whose stream was cut. It has no provider text. */
export const CUT_STREAM_TEXT = "the stream was cut before its end"

/**
 * True when the stream of a response closed before its end. The assembler
 * keeps the partial text and the complete calls for the agent loop, which
 * continues the turn. A side call has no next round, so it must not use them.
 *
 * @param response - The response of one send.
 * @returns True for a response of a cut stream.
 */
export function isCutStream(response: Pick<StreamedResponse, "stopDetails">): boolean {
  return response.stopDetails?.type === TERMINAL_LESS_TAG
}

/**
 * The `partialText` field of a side call whose stream was cut, or failed after its text.
 * `partialTextFor` of the provider decides. Without it, the text of a cut stream is usable,
 * but not after a complete tool call, and the text before an error is not.
 *
 * @param source - The response of a cut stream, or the error of the send.
 * @param text - The text before the cut or the error.
 * @param caller - The side call that asks.
 * @returns The field, or nothing when there is no text or it is not usable.
 */
export function partialTextOf(
  source: unknown,
  text: string,
  caller: "request" | "fork" = "request",
): { partialText?: string } {
  const { noPartialText, partialTextFor, stopReason } = Object(source) as StreamedResponse
  const use =
    partialTextFor ?? (stopReason === undefined || stopReason === "tool_use" ? "" : "both")
  const usable = !noPartialText && (use === "both" || use === caller)
  return usable && text.trim() !== "" ? { partialText: text } : {}
}

/**
 * The tagged error for a `schema_enforcement_failed` response, or `undefined`
 * for any other response.
 *
 * @param response - The response of one send.
 * @returns The error to use in place of the response, or `undefined`.
 */
export function schemaEnforcementError(
  response: StreamedResponse,
): SchemaEnforcementFailedError | undefined {
  if (!isSchemaEnforcementFailed(response.stopReason, response.stopDetails?.type)) return undefined
  const tools = response.blocks.filter((b) => b.type === "tool_use").length
  return new SchemaEnforcementFailedError(tools)
}
