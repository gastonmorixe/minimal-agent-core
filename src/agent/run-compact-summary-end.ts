/**
 * How a compaction summary ended. The summary replaces the history, so only
 * a complete reply can pass: the reason `end_turn` or `stop_sequence`, a
 * `message_stop`, no refusal text, and text that is not blank.
 *
 * Each other end is a `CompactSummaryStreamError` with the category
 * {@link INCOMPLETE_SUMMARY}. A request that failed gives the category
 * {@link SUMMARY_REQUEST_FAILED}. The caller keeps the history for both.
 *
 * @module agent/run-compact-summary-end
 */

import { CompactSummaryStreamError } from "../errors/compact.ts"
import type { CanonicalEvent, StopReason } from "../llm/canonical-events.ts"
import { classifyError } from "../llm/transport/retry-policy.ts"

/** The `category` of the error of a summary that is not complete. */
export const INCOMPLETE_SUMMARY = "incomplete_summary"

/** The `category` of the error of a summary request that failed. */
export const SUMMARY_REQUEST_FAILED = "request_failed"

/** The `upstreamType` when there is no text to summarize. No request goes out. */
export const EMPTY_SUMMARY_INPUT = "empty_input"

/** The error of a compaction that has nothing to summarize. */
export function emptySummaryInputError(): CompactSummaryStreamError {
  return new CompactSummaryStreamError({
    retryable: false,
    category: INCOMPLETE_SUMMARY,
    upstreamType: EMPTY_SUMMARY_INPUT,
  })
}

/** Retries of a summary with a bad end that a new request can fix. */
export const COMPACT_MAX_INCOMPLETE_RETRIES = 2

/** Ends that the same request gives again: no retry. */
const FINAL_ENDS: ReadonlySet<string> = new Set([
  "max_tokens",
  "refusal",
  "content_filter",
  "context_window_exceeded",
])

/** The end facts of one summary reply. */
export interface SummaryEnd {
  stopReason: StopReason | null
  stopped: boolean
  refused: boolean
}

/** The end facts before the first event. */
export function newSummaryEnd(): SummaryEnd {
  return { stopReason: null, stopped: false, refused: false }
}

/** Read the end facts of one event into `end`. */
export function readSummaryEnd(end: SummaryEnd, ev: CanonicalEvent): void {
  if (ev.type === "message_delta") end.stopReason = ev.stopReason
  else if (ev.type === "message_stop") end.stopped = true
  else if (ev.type === "refusal_delta") end.refused = true
}

/** The code of a bad end, or `undefined` for a complete summary. */
function badEnd({ stopReason, stopped, refused }: SummaryEnd, text: string): string | undefined {
  if (refused) return "refusal"
  // The reason says more than the absent `message_stop`.
  if (stopReason !== null && FINAL_ENDS.has(stopReason)) return stopReason
  if (!stopped) return "no_message_stop"
  if (stopReason === null) return "no_stop_reason"
  if (stopReason !== "end_turn" && stopReason !== "stop_sequence") return stopReason
  return text.trim() === "" ? "empty_summary" : undefined
}

/**
 * Throw when the reply is not a complete summary. `upstreamType` of the error
 * is the code of the bad end, and `retryable` is false when the same request
 * gives the same end.
 */
export function assertCompleteSummary(end: SummaryEnd, text: string): void {
  const code = badEnd(end, text)
  if (code === undefined) return
  throw new CompactSummaryStreamError({
    retryable: !FINAL_ENDS.has(code),
    category: INCOMPLETE_SUMMARY,
    upstreamType: code,
  })
}

/** True for the error of a reply that is not a complete summary. */
export function isIncompleteSummary(err: unknown): err is CompactSummaryStreamError {
  return err instanceof CompactSummaryStreamError && err.category === INCOMPLETE_SUMMARY
}

/**
 * The final error of a summary: `err` as it is for a bad end, else a
 * {@link SUMMARY_REQUEST_FAILED} error with the facts of `err`.
 */
export function finalSummaryError(err: unknown): CompactSummaryStreamError {
  if (isIncompleteSummary(err)) return err
  const e = err as { streamErrorType?: unknown; upstreamType?: unknown; detail?: unknown } | null
  const type = e?.upstreamType ?? e?.streamErrorType
  const message = err instanceof Error ? err.message : String(err)
  const detail = typeof e?.detail === "string" ? e.detail : message
  return new CompactSummaryStreamError(
    {
      retryable: classifyError(err)?.errorClass === "transient",
      category: SUMMARY_REQUEST_FAILED,
      ...(typeof type === "string" ? { upstreamType: type } : {}),
      ...(detail !== "" ? { detail } : {}),
    },
    { cause: err },
  )
}
