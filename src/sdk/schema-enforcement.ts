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

import { SCHEMA_ENFORCEMENT_FAILED_TAG } from "../llm/transport/retry-policy.ts"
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
