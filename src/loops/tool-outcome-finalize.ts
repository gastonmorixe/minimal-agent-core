/**
 * Finalize: the one place that makes the model text of a `ToolOutcome`
 * (SPEC v6.1 D6).
 *
 * The join rule (D6): start with `body.text`. For each annotation, in append
 * order, add `join + text`. When the text so far is empty and the annotation
 * has `joinWhenEmpty: false`, add `text` only (the mode stamp on empty
 * content, D5).
 *
 * {@link finalizeOutcome} also gives the body end and one span for each
 * annotation (D8 rules 1 and 2, T2). A span covers the annotation `text`
 * only, not its `join`. So `text.slice(start, end) === annotation.text`.
 *
 * Pure functions. No I/O, no clock, no config, no diagnostics. The join does
 * not read media: D6 puts the media blocks after this text. The caller builds the
 * media branch. Before M7, finalize reads no codec (D6).
 *
 * @module loops/tool-outcome-finalize
 */

import { isDeepStrictEqual } from "node:util"

import type { ToolAnnotation, ToolOutcome } from "../../plugin-api/src/types/tool-outcome.ts"
import { EMPTY_ERROR_RESULT_TEXT } from "../llm/error-result-text.ts"
import { type EditReason, isEditReason } from "../tools/edit-reason.ts"

/** Only Edit refusals have a core-owned reason field. */
function hasEditReason(data: unknown): data is { reason: EditReason } {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    "reason" in data &&
    isEditReason(data.reason)
  )
}

/** True for a non-null object that is not an array. */
function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data)
}

/** The outcome with other data, or with no data when `rest` is empty. */
function withData(after: ToolOutcome, rest: Record<string, unknown>): ToolOutcome {
  const { body } = after
  return {
    ...after,
    body: Object.keys(rest).length ? { ...body, data: rest } : { text: body.text },
  }
}

/**
 * A recovered Edit must not carry its original refusal into the view or
 * record, and a change that a stage made a failure must not carry its line data.
 */
export function afterPreOutcome(
  tool: string,
  before: ToolOutcome,
  after: ToolOutcome,
): ToolOutcome {
  if (before.isError === after.isError) return after
  if (!("data" in before.body) || !("data" in after.body)) return after
  const original = before.body.data
  const data = after.body.data
  if (after.isError) {
    if ((tool !== "Edit" && tool !== "Write") || !isRecord(original) || !isRecord(data))
      return after
    // A stage gets a clone, so compare by value.
    if (Object.keys(original).some((key) => !isDeepStrictEqual(data[key], original[key]))) {
      return after
    }
    return withData(
      after,
      Object.fromEntries(Object.entries(data).filter(([key]) => !Object.hasOwn(original, key))),
    )
  }
  if (tool !== "Edit") return after
  if (!hasEditReason(original) || !hasEditReason(data) || data.reason !== original.reason) {
    return after
  }
  const { reason: _reason, ...rest } = data
  return withData(after, rest)
}

/** Give the view and SDK event independent deep copies of Edit and Write data. */
export function observerData(tool: string, data: unknown): { data?: unknown } {
  if (data === undefined) return {}
  if (tool !== "Edit" && tool !== "Write") return { data }
  try {
    return { data: structuredClone(data) }
  } catch {
    // Plugin data with no clone form (for example a function). Core data always has one.
    return { data }
  }
}

/** Position of one annotation in the finalized text (SPEC D8 rule 2). */
export interface ToolOutcomeSpan {
  /** Kind of the annotation. */
  readonly kind: string
  /** Attributes of the annotation, when it has them. */
  readonly attrs?: ToolAnnotation["attrs"]
  /** UTF-16 offset of the first character of the annotation `text`. */
  readonly start: number
  /** UTF-16 offset after the last character of the annotation `text`. */
  readonly end: number
}

/** Result of {@link finalizeOutcome}. */
export interface FinalizedOutcome {
  /** The model text. Equals `joinOutcome(outcome)`. */
  readonly text: string
  /** UTF-16 offset where the body ends: `text.slice(0, bodyEnd) === body.text`. */
  readonly bodyEnd: number
  /** One span for each annotation, in append order. */
  readonly spans: readonly ToolOutcomeSpan[]
}

/** The input that the join reads. A full `ToolOutcome` is accepted. */
export type JoinableOutcome = Pick<ToolOutcome, "body" | "annotations">

/**
 * Join the body text and the annotations into the model text (SPEC D6).
 * Reads `body.text` only, also for a body with `data`.
 */
export function joinOutcome(outcome: JoinableOutcome): string {
  return finalizeOutcome(outcome).text
}

/**
 * Join the body text and the annotations (SPEC D6). Also give the body end
 * and the annotation spans (SPEC D8, T2).
 */
export function finalizeOutcome(outcome: JoinableOutcome): FinalizedOutcome {
  let out = outcome.body.text
  const bodyEnd = out.length
  const spans: ToolOutcomeSpan[] = []
  for (const a of outcome.annotations) {
    out += out.length === 0 && a.joinWhenEmpty === false ? "" : a.join
    const start = out.length
    out += a.text
    spans.push(
      a.attrs === undefined
        ? { kind: a.kind, start, end: out.length }
        : { kind: a.kind, attrs: a.attrs, start, end: out.length },
    )
  }
  return { text: out, bodyEnd, spans }
}

/**
 * Give a blank error outcome the fallback text. An outcome with text, with
 * annotation text, or with media does not change.
 */
export function errorWhenEmpty<O extends JoinableOutcome & { media?: readonly unknown[] }>(
  outcome: O,
): O {
  if (outcome.media?.length || joinOutcome(outcome).trim() !== "") return outcome
  return { ...outcome, body: { ...outcome.body, text: EMPTY_ERROR_RESULT_TEXT }, annotations: [] }
}
