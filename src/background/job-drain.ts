/**
 * The job-result drain planner (background promotion design 7.5 "Many
 * pending results", rules 1 to 5).
 *
 * Given the queued results in delivery order, a token budget and an
 * estimator, the planner picks the results that go into the next user
 * message:
 *
 * 1. Strict FIFO. It takes results in order while the sum of their
 *    estimated tokens fits the budget. It always takes the first result.
 * 2. When results stay in the queue, the plan has a count line ("12 more
 *    job results wait. ..."). It does not replace a result.
 * 3. When the first result alone does not fit, the plan has only that
 *    result, FITTED to the budget: the head and the tail of the body, a
 *    `[N bytes clipped]` marker, and the `JobOutput` pointer. The plan
 *    reports the kept body bytes (`fittedBytes`).
 * 4. When even a fitted body of {@link FITTED_RESULT_FLOOR_BYTES} does not
 *    fit, the plan is an error. The caller stops the run and keeps the
 *    result at the head of the queue. Nothing loops and nothing is dropped.
 *
 * Pure: no I/O. Bodies load lazily through `load`, so a queue of 10_000
 * results reads only the bodies that it sends.
 *
 * @module background/job-drain
 */

import { utf8ByteLength } from "../llm/context-budget.ts"
import { FITTED_RESULT_FLOOR_BYTES } from "./background-limits.ts"
import type { JobResultBlockInput } from "./job-result-block.ts"

/** A token estimator: text → tokens. */
export type DrainEstimator = (text: string) => number

/** The inputs of {@link jobDrainBudget}. */
export interface JobDrainBudgetInput {
  /** The context window of the model, in tokens. Undefined: unknown. */
  readonly contextWindow: number | undefined
  /** The estimated input tokens of the next request. */
  readonly inputTokens: number
  /** `completionContextShare` (resolved). */
  readonly completionContextShare: number
  /** `maxCompletionBytesPerMessage` (resolved). */
  readonly maxCompletionBytesPerMessage: number
  /** The entry estimator. Default: the UTF-8 byte count (an upper bound). */
  readonly estimate?: DrainEstimator
}

/**
 * The token budget of one drain: `min(estimate(maxCompletionBytesPerMessage
 * bytes), completionContextShare × free context)`. The free context is the
 * window minus the input. With no known window, only the byte budget counts.
 *
 * @returns The budget in tokens (zero or more).
 */
export function jobDrainBudget(input: JobDrainBudgetInput): number {
  const estimate = input.estimate ?? utf8ByteLength
  const byBytes = estimate("a".repeat(Math.max(0, input.maxCompletionBytesPerMessage)))
  if (input.contextWindow === undefined || !Number.isFinite(input.contextWindow)) return byBytes
  const free = Math.max(0, input.contextWindow - input.inputTokens)
  return Math.max(0, Math.min(byBytes, Math.floor(free * input.completionContextShare)))
}

/** The count line of a carrier when more results wait. */
export function moreResultsLine(count: number): string {
  return count === 1
    ? "1 more job result waits. It comes in the next message."
    : `${count} more job results wait. They come in the next messages.`
}

/** One result in a plan. */
export interface PlannedJobResult<C> {
  readonly candidate: C
  /** The block input to render (the body is fitted when `fittedBytes` is set). */
  readonly input: JobResultBlockInput
  /** The kept UTF-8 bytes of a fitted body. Absent when the body is whole. */
  readonly fittedBytes?: number
}

/** A plan: the results to send now, and the count line. */
export interface JobDrainPlan<C> {
  readonly ok: true
  /** One or more, in delivery order. */
  readonly items: readonly PlannedJobResult<C>[]
  /** The count of results that stay in the queue. */
  readonly more: number
  /** The count line, when `more > 0`. */
  readonly countLine?: string
}

/** The first result does not fit even when fitted to the floor. */
export interface JobDrainError<C> {
  readonly ok: false
  readonly candidate: C
  readonly jobId: string
  /** The user-facing error text. */
  readonly error: string
}

/** The inputs of {@link planJobDrain}. */
export interface PlanJobDrainInput<C> {
  /** The queued results, in delivery order. Not empty. */
  readonly candidates: readonly C[]
  /** Load the block input of one candidate (its full body). */
  readonly load: (candidate: C) => JobResultBlockInput
  /** Render a block input to the exact text that the model gets. */
  readonly render: (input: JobResultBlockInput) => string
  /** The token budget ({@link jobDrainBudget}). */
  readonly budgetTokens: number
  readonly estimate?: DrainEstimator
  /** The fitted floor in bytes. Default {@link FITTED_RESULT_FLOOR_BYTES}. */
  readonly floorBytes?: number
}

/** The error text of a result that does not fit the model context. */
export function doesNotFitError(jobId: string): string {
  return `job result ${jobId} does not fit the context of this model, see /jobs`
}

/**
 * Plan one drain. See the module doc.
 *
 * @returns The plan, or the floor error. Undefined when there are no candidates.
 */
export function planJobDrain<C>(
  input: PlanJobDrainInput<C>,
): JobDrainPlan<C> | JobDrainError<C> | undefined {
  const { candidates, budgetTokens } = input
  const estimate = input.estimate ?? utf8ByteLength
  const first = candidates[0]
  if (first === undefined) return undefined
  const items: PlannedJobResult<C>[] = []
  let used = 0
  for (const candidate of candidates) {
    const block = input.load(candidate)
    const tokens = estimate(input.render(block))
    if (items.length > 0 && used + tokens > budgetTokens) break
    if (items.length === 0 && tokens > budgetTokens) {
      const fitted = fitFirst(input, candidate, block, estimate)
      if (!fitted.ok) return fitted
      items.push(fitted.item)
      break
    }
    items.push({ candidate, input: block })
    used += tokens
  }
  const more = candidates.length - items.length
  return { ok: true, items, more, ...(more > 0 ? { countLine: moreResultsLine(more) } : {}) }
}

/** Fit the first result to the budget, or fail at the floor. */
function fitFirst<C>(
  input: PlanJobDrainInput<C>,
  candidate: C,
  block: JobResultBlockInput,
  estimate: DrainEstimator,
): { ok: true; item: PlannedJobResult<C> } | JobDrainError<C> {
  const floor = input.floorBytes ?? FITTED_RESULT_FLOOR_BYTES
  const total = utf8ByteLength(block.text)
  const fits = (keep: number): boolean =>
    estimate(input.render(fittedInput(block, keep, total))) <= input.budgetTokens
  // The largest kept byte count that fits (binary search, monotone).
  let lo = 0
  let hi = Math.max(0, total - 1)
  if (!fits(0)) lo = -1
  else {
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (fits(mid)) lo = mid
      else hi = mid - 1
    }
  }
  if (lo < Math.min(floor, total)) {
    return { ok: false, candidate, jobId: block.jobId, error: doesNotFitError(block.jobId) }
  }
  return {
    ok: true,
    item: { candidate, input: fittedInput(block, lo, total), fittedBytes: lo },
  }
}

/** The block input with a body cut to `keep` bytes (head and tail, a marker). */
function fittedInput(block: JobResultBlockInput, keep: number, total: number): JobResultBlockInput {
  return { ...block, text: fitText(block.text, keep, total), partial: true }
}

/**
 * Keep `keep` UTF-8 bytes of `text`: the head and the tail, with a
 * `[N bytes clipped]` marker between them. A cut never splits a character.
 *
 * @param text - The body.
 * @param keep - The bytes to keep.
 * @param total - The UTF-8 bytes of `text` (passed in, to count once).
 * @returns The fitted text.
 */
export function fitText(text: string, keep: number, total = utf8ByteLength(text)): string {
  if (keep >= total) return text
  const buf = Buffer.from(text, "utf8")
  const headBytes = Math.ceil(keep / 2)
  const head = safeDecode(buf.subarray(0, headBytes), "head")
  const tail = safeDecode(buf.subarray(total - (keep - headBytes)), "tail")
  const clipped = total - utf8ByteLength(head) - utf8ByteLength(tail)
  return `${head}\n[${clipped} bytes clipped]\n${tail}`
}

/** Decode a byte slice and drop a broken character at the cut edge. */
function safeDecode(bytes: Uint8Array, edge: "head" | "tail"): string {
  const text = Buffer.from(bytes).toString("utf8")
  if (edge === "head") return text.replace(/\uFFFD+$/u, "")
  return text.replace(/^\uFFFD+/u, "")
}
