/**
 * Self-scheduled automatic retry of the thinking-history ladder. When the
 * ladder exhausts (`strip_all` still rejected), the send step schedules a
 * bounded automatic retry (30 s, 2 min, 10 min, 30 min) and restarts the
 * descent from `strip`. After the last retry the state carries an actionable
 * `reason` and `ladderRetryLimitReached`, and the turn pauses as `waiting`.
 *
 * Only the turn that scheduled a retry waits for it. A new turn (also after a
 * resume) that finds a scheduled retry does it at once: a user who types must
 * not wait. The send step clears the schedule and starts from `strip`.
 *
 * Kept out of `agent-core.ts` and `cache-send-policy.ts` for the line budget.
 *
 * @module sdk/thinking-retry
 */

import type { Diagnostics } from "../diagnostics/hub.ts"
import { waitBeforeRetry } from "../llm/transport/retry.ts"
import type { ClassifiedError } from "../llm/transport/retry-policy.ts"

import {
  type CacheSendState,
  isThinkingHistoryRejection,
  LADDER_EXHAUSTED_NOTE,
  markThinkingPolicyDirty,
  syncThinkingPolicy,
} from "./cache-send-policy.ts"
import type { RecoveryHost, RetryStatus } from "./run-recovery.ts"
import type { TargetChange } from "./target-change.ts"

/** Delays in ms of the automatic ladder retries, in order. */
export const LADDER_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const

/** Maximum number of automatic ladder retries before the turn pauses. */
export const LADDER_RETRY_LIMIT = 4

/** Cause code of the `retrying` status event of a ladder wait. */
export const LADDER_RETRY_CAUSE = "thinking_ladder_retry"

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
    if (!reason.includes(LADDER_EXHAUSTED_NOTE)) {
      state.lastFailureReason = `${reason}${LADDER_EXHAUSTED_NOTE}`
    }
    state.ladderRetryLimitReached = true
    state.nextLadderRetryAt = undefined
    state.ladderRetryDelayMs = undefined
    markThinkingPolicyDirty(state)
    return false
  }
  const delay = LADDER_RETRY_DELAYS_MS[Math.min(count, LADDER_RETRY_DELAYS_MS.length - 1)]
  state.ladderRetryCount = count + 1
  state.ladderRetryDelayMs = delay
  state.nextLadderRetryAt = nowMs + delay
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
  if (state.ladderStep !== "keep") state.ladderStep = "strip"
  markThinkingPolicyDirty(state)
}

/**
 * Cancel the scheduled retry after an abort or a target change: clear it and
 * give back the attempt it had counted, so no retry is lost. With no
 * scheduled retry it does nothing.
 *
 * @param state - The cache-send state of the session.
 */
export function cancelLadderAutoRetry(state: CacheSendState): void {
  if (state.nextLadderRetryAt === undefined) return
  state.ladderRetryCount = Math.max(0, (state.ladderRetryCount ?? 0) - 1)
  clearLadderAutoRetry(state)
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

/** What {@link ladderRetryOrPause} needs from the host core. */
export interface LadderRetryHost {
  /** The core, to persist the policy. */
  readonly core: Parameters<typeof syncThinkingPolicy>[1]
  /** The cache-send state of the session. */
  readonly state: CacheSendState
  /** The status event, retry policy (clock, status port) and diagnostics of the core. */
  readonly recovery: Pick<RecoveryHost, "emitStatus" | "policy" | "diagnostics">
  /** Starts a wait that a target change also ends. */
  readonly target: Pick<TargetChange, "wait">
  /** Stop the turn as aborted. Always throws. */
  abort(): never
}

/**
 * Wait for the scheduled ladder retry, clear it, and restart from `strip`.
 * Called from the attempt loop when a stop decision would pause the turn. It
 * acts only when the error is a thinking-history rejection with a scheduled
 * retry; any other error pauses at once.
 *
 * The wait is a normal retry wait (`waitBeforeRetry`): one `status` event at
 * the start, a heartbeat with the time left every 30 s, and a status-port row.
 * An abort or a target change ends it, cancels the schedule and gives the
 * attempt back. After an abort it saves and calls `abort`, which throws. After
 * a target change the caller sends at once with the new target.
 *
 * @param host - The state and the hooks of the host core.
 * @param error - The classified error that would pause the turn.
 * @param elapsedMs - Time since the first attempt of the round, in ms.
 * @param signal - The turn signal.
 * @returns `undefined` to send again; the pause error to pause on.
 */
export async function ladderRetryOrPause(
  host: LadderRetryHost,
  error: ClassifiedError,
  elapsedMs: number,
  signal: AbortSignal | undefined,
): Promise<ClassifiedError | undefined> {
  const { state, recovery } = host
  if (!isThinkingHistoryRejection(error.error) || state.nextLadderRetryAt === undefined) {
    // A spent budget set on the last attempt is saved here, before the pause.
    const pause = ladderPauseError(error, state)
    syncThinkingPolicy(state, host.core)
    return pause
  }
  const status: RetryStatus = {
    phase: "retrying",
    // The attempt that starts after the wait: 2 for the first retry (`RetryWait`).
    attempt: (state.ladderRetryCount ?? 0) + 1,
    nextDelayMs: state.ladderRetryDelayMs ?? 0,
    cause: LADDER_RETRY_CAUSE,
  }
  const wait = host.target.wait(signal)
  try {
    recovery.emitStatus(status)
    await waitBeforeRetry({
      onHeartbeat: (beat) =>
        recovery.emitStatus({ ...status, nextDelayMs: beat.nextDelayMs ?? 0, heartbeat: true }),
      error: { ...error, cause: LADDER_RETRY_CAUSE },
      nextAttempt: status.attempt,
      delayMs: status.nextDelayMs,
      curve: "slow",
      elapsedMs,
      signal: wait.signal,
      policy: recovery.policy,
      diagnostics: recovery.diagnostics,
    })
  } catch (err) {
    // Only an abort or a target change ends the wait early. Any other failure is a bug.
    if (!wait.signal.aborted) throw err
  } finally {
    wait.done()
  }
  if (wait.signal.aborted) cancelLadderAutoRetry(state)
  else clearLadderAutoRetry(state)
  syncThinkingPolicy(state, host.core)
  if (signal?.aborted) host.abort()
  return undefined
}
