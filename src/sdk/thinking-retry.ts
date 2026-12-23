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
import type { RetryClock } from "../llm/transport/retry-policy.ts"

import { type CacheSendState, markThinkingPolicyDirty } from "./cache-send-policy.ts"

/** Delays in ms of the automatic ladder retries, in order. */
export const LADDER_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const

/** Maximum number of automatic ladder retries before the turn pauses. */
export const LADDER_RETRY_LIMIT = 4

/** Suffix that makes the pause reason actionable once the retries are spent. */
const EXHAUSTED_NOTE = "; automatic retries exhausted"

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
 * Wait for the delay of one scheduled ladder retry.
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
  } catch {
    return false
  }
  return !signal?.aborted
}

/** Inputs for {@link awaitLadderAutoRetry}. */
export interface LadderAutoRetryHost {
  cacheSend: CacheSendState | undefined
  clock: RetryClock
  signal: AbortSignal | undefined
  onAbort: () => never
  onPolicyChange: () => void | Promise<void>
}

/**
 * Wait for the next scheduled ladder retry, clear it, and restart from `strip`.
 * Called from the attempt loop when an error would otherwise pause the turn.
 *
 * @param host - The cache state, retry clock, abort signal, abort callback and persistence hook.
 * @returns True when the caller should continue the attempt loop; false to pause.
 */
export async function awaitLadderAutoRetry(host: LadderAutoRetryHost): Promise<boolean> {
  const { cacheSend: state, clock, signal } = host
  const nextAt = state?.nextLadderRetryAt
  if (state === undefined || nextAt === undefined) return false
  const ok = await waitForLadderRetry(clock, nextAt - clock.now(), signal)
  if (!ok) host.onAbort()
  clearLadderAutoRetry(state)
  await host.onPolicyChange()
  return true
}

/**
 * Reset the automatic ladder retry budget after a successful response, so a
 * later failure episode starts again from the first delay.
 *
 * @param state - The cache-send state of the session.
 */
export function resetLadderRetryBudget(state: CacheSendState | undefined): void {
  if (!state) return
  if (
    state.ladderRetryCount === undefined &&
    state.ladderRetryLimitReached === undefined &&
    state.ladderRetryDelayMs === undefined
  ) {
    return
  }
  state.ladderRetryCount = undefined
  state.ladderRetryLimitReached = undefined
  state.ladderRetryDelayMs = undefined
  markThinkingPolicyDirty(state)
}
