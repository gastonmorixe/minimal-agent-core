/**
 * Self-scheduled automatic retry of the thinking-history ladder. When the
 * ladder exhausts (`strip_all` still rejected), the send step schedules a
 * bounded automatic retry (30 s, 2 min, 10 min, 30 min) and restarts the
 * descent from `strip`. After the last retry the state carries an actionable
 * `reason` and `ladderRetryLimitReached`, and the turn pauses as `waiting`.
 *
 * Kept out of `agent-core.ts` and `cache-send-policy.ts` for the line budget.
 *
 * @module sdk/thinking-retry
 */

import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ClassifiedError, RetryClock } from "../llm/transport/retry-policy.ts"

import {
  type CacheSendState,
  isThinkingHistoryRejection,
  markThinkingPolicyDirty,
} from "./cache-send-policy.ts"

/** Delays in ms of the automatic ladder retries, in order. */
export const LADDER_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const

/** Maximum number of automatic ladder retries before the turn pauses. */
export const LADDER_RETRY_LIMIT = 4

/** Cause code of the `retrying` status event of a ladder wait. */
export const LADDER_RETRY_CAUSE = "thinking_ladder_retry"

/** Suffix added to the failure reason once the budget is spent. */
const EXHAUSTED_NOTE = "; automatic retries exhausted"

/** Suffix added to the pause error text once the retry budget is spent. */
const EXHAUSTED_PAUSE_NOTE = "; automatic retries are exhausted"

/**
 * Schedule the next automatic ladder retry, or record that the budget is spent.
 *
 * @param state - The cache-send state of the session.
 * @param model - The model id, for the diagnostics event.
 * @param diagnostics - The session diagnostics handle.
 * @param nowMs - The current time in epoch ms (the retry clock).
 * @returns True when a retry is scheduled; false when no retry is possible.
 */
export function scheduleLadderAutoRetry(
  state: CacheSendState,
  model: string,
  diagnostics: Diagnostics,
  nowMs: number,
): boolean {
  if (state.thinkingHistory !== "keep") return false
  const count = state.ladderRetryCount ?? 0
  if (count >= LADDER_RETRY_LIMIT) {
    const reason = state.lastFailureReason ?? ""
    if (!reason.includes(EXHAUSTED_NOTE)) state.lastFailureReason = `${reason}${EXHAUSTED_NOTE}`
    state.ladderRetryLimitReached = true
    state.nextLadderRetryAt = undefined
    state.ladderRetryDelayMs = undefined
    state.ladderWaitMs = undefined
    markThinkingPolicyDirty(state)
    return false
  }
  const delay = LADDER_RETRY_DELAYS_MS[Math.min(count, LADDER_RETRY_DELAYS_MS.length - 1)]
  state.ladderRetryCount = count + 1
  state.ladderRetryDelayMs = delay
  state.nextLadderRetryAt = nowMs + delay
  // Scheduled in this process: the wait is the full delay, not a wall-clock delta.
  state.ladderWaitMs = delay
  state.ladderRetryLimitReached = false
  markThinkingPolicyDirty(state)
  diagnostics.notice(
    "cache.thinking-ladder-retry",
    `thinking history ladder exhausted; automatic retry ${state.ladderRetryCount}/${LADDER_RETRY_LIMIT} in ${delay} ms`,
    {
      model,
      attempt: state.ladderRetryCount,
      delayMs: delay,
      nextAt: state.nextLadderRetryAt,
      reason: state.lastFailureReason ?? "unknown",
    },
  )
  return true
}

/**
 * Clear the scheduled retry and restart the descent from `strip` (not `keep`),
 * so the retry cycle never re-sends the rejected kept thinking.
 *
 * @param state - The cache-send state of the session.
 */
export function clearLadderAutoRetry(state: CacheSendState): void {
  state.nextLadderRetryAt = undefined
  state.ladderRetryDelayMs = undefined
  state.ladderWaitMs = undefined
  if (state.ladderStep !== "keep") state.ladderStep = "strip"
  markThinkingPolicyDirty(state)
}

/**
 * Cancel the scheduled retry after an abort: clear it and give back the
 * attempt it had counted, so the abort does not burn a retry.
 *
 * @param state - The cache-send state of the session.
 */
export function cancelLadderAutoRetry(state: CacheSendState): void {
  state.ladderRetryCount = Math.max(0, (state.ladderRetryCount ?? 0) - 1)
  clearLadderAutoRetry(state)
}

/**
 * The wait in ms of the scheduled retry. A retry scheduled in this process
 * waits the full `ladderRetryDelayMs`. One restored by a resume waits the
 * time left on the wall clock, clamped to `[0, ladderRetryDelayMs]`, so a
 * clock jump neither waits for days nor skips the delay.
 *
 * @param state - The cache-send state of the session.
 * @param clock - The retry clock.
 * @returns The wait in ms.
 */
export function ladderWaitMsOf(state: CacheSendState, clock: RetryClock): number {
  if (state.ladderWaitMs !== undefined) return Math.max(0, state.ladderWaitMs)
  const delay = Math.max(0, state.ladderRetryDelayMs ?? 0)
  if (state.nextLadderRetryAt === undefined) return delay
  return Math.min(Math.max(state.nextLadderRetryAt - clock.now(), 0), delay)
}

/**
 * Wait for the delay of one scheduled ladder retry. Only an aborted signal
 * counts as an abort; any other sleep failure is thrown.
 *
 * @param clock - The retry clock (injected in tests, system clock otherwise).
 * @param delayMs - The delay to wait in ms.
 * @param signal - Optional abort signal that cancels the wait.
 * @returns True when the wait completed; false when the signal aborted first.
 */
export async function waitForLadderRetry(
  clock: RetryClock,
  delayMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false
  const ms = Math.max(0, delayMs)
  if (ms === 0) return true
  try {
    await clock.sleep(ms, signal)
  } catch (err) {
    if (signal?.aborted) return false
    throw err
  }
  return !signal?.aborted
}

/**
 * The pause error of a turn stopped on an exhausted retry budget: the
 * provider error with the "automatic retries are exhausted" note in its text.
 * The note applies only to a thinking-history rejection, never to another error.
 *
 * @param error - The classified error that stopped the attempt.
 * @param state - The cache-send state of the session.
 * @returns The error to pause on (the same error when the budget is not spent).
 */
export function ladderPauseError(
  error: ClassifiedError,
  state: CacheSendState | undefined,
): ClassifiedError {
  if (!state?.ladderRetryLimitReached || !isThinkingHistoryRejection(error.error)) return error
  const err = error.error
  if (!(err instanceof Error) || err.message.includes(EXHAUSTED_PAUSE_NOTE)) return error
  const noted = Object.create(Object.getPrototypeOf(err)) as Error
  Object.defineProperties(noted, Object.getOwnPropertyDescriptors(err))
  noted.message = `${err.message}${EXHAUSTED_PAUSE_NOTE}`
  return { ...error, error: noted }
}

/** Hooks {@link ladderRetryOrPause} calls on the host core (private members stay private). */
export interface LadderRetryHooks {
  /** Persist the policy now (the core's `syncThinkingPolicy`). */
  save(): void | Promise<void>
  /** Emit the host status event of the wait. */
  emitStatus(status: LadderWaitStatus): void
  /** Stop the turn as aborted. Always throws. */
  abort(): never
}

/** The fields of the `status` event of a ladder wait (the core adds `type`). */
export interface LadderWaitStatus {
  phase: "retrying"
  attempt: number
  nextDelayMs: number
  cause: string
}

/**
 * Wait for the next scheduled ladder retry, clear it, and restart from `strip`.
 * Called from the attempt loop when a stop decision would pause the turn. It
 * acts only when the error is a thinking-history rejection with a scheduled
 * retry; any other error pauses at once. On an abort during the wait it
 * cancels the schedule (the attempted retry is not burned), saves the policy,
 * and only then calls `abort`, which throws.
 *
 * @param state - The cache-send state of the session.
 * @param error - The classified error that would pause the turn.
 * @param clock - The retry clock.
 * @param signal - The turn signal.
 * @param hooks - Save, status-emit and abort hooks of the host core.
 * @returns `undefined` to resend from `strip`; the pause error to pause on.
 */
export async function ladderRetryOrPause(
  state: CacheSendState,
  error: ClassifiedError,
  clock: RetryClock,
  signal: AbortSignal | undefined,
  hooks: LadderRetryHooks,
): Promise<ClassifiedError | undefined> {
  if (!isThinkingHistoryRejection(error.error) || state.nextLadderRetryAt === undefined) {
    // A spent budget set on the last attempt is saved here, before the pause.
    const pause = ladderPauseError(error, state)
    await hooks.save()
    return pause
  }
  const waitMs = ladderWaitMsOf(state, clock)
  if (waitMs > 0) {
    hooks.emitStatus({
      phase: "retrying",
      attempt: state.ladderRetryCount ?? 0,
      nextDelayMs: waitMs,
      cause: LADDER_RETRY_CAUSE,
    })
  }
  if (!(await waitForLadderRetry(clock, waitMs, signal))) {
    cancelLadderAutoRetry(state)
    await hooks.save()
    hooks.abort()
  }
  clearLadderAutoRetry(state)
  await hooks.save()
  return undefined
}

/**
 * Reset the automatic ladder retry budget after a successful response, so a
 * later failure episode starts again from the first delay. Clears the
 * scheduled retry time too, so a stale retry never fires on a later error.
 *
 * @param state - The cache-send state of the session.
 */
export function resetLadderRetryBudget(state: CacheSendState | undefined): void {
  if (!state) return
  if (
    state.ladderRetryCount === undefined &&
    state.ladderRetryLimitReached === undefined &&
    state.ladderRetryDelayMs === undefined &&
    state.nextLadderRetryAt === undefined &&
    state.ladderWaitMs === undefined
  ) {
    return
  }
  state.ladderRetryCount = undefined
  state.ladderRetryLimitReached = undefined
  state.ladderRetryDelayMs = undefined
  state.nextLadderRetryAt = undefined
  state.ladderWaitMs = undefined
  markThinkingPolicyDirty(state)
}
