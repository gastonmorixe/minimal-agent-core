/**
 * The quota wait of a compaction summary request.
 *
 * A summary request can fail with `wait_for_quota` and a future `resetAt`
 * (a quota reset, or a long `Retry-After` that `classifyError` promoted).
 * The compaction then waits until the reset and sends again. It keeps the
 * history and never commits the stub checkpoint for a quota wait: the stub
 * drops the summary, and the agent loop must wait for the same reset anyway.
 *
 * @module agent/run-compact-quota-wait
 */

import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"

import type { StatusFields } from "../bus/status-port.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import {
  type ClassifiedError,
  MIN_SERVER_WAIT_MS,
  sliceSleep,
} from "../llm/transport/retry-policy.ts"
import { sleepWithHeartbeat } from "../llm/transport/status-heartbeat.ts"

/** What the quota wait needs from the compaction input. */
export interface CompactQuotaWaitDeps {
  /** Wall clock, epoch ms. */
  now: () => number
  /** One timer of the wait. Rejects when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** The compact job signal: a user abort ends the wait. */
  signal?: AbortSignal
  /** Session note sink (audit only, must not throw). */
  note: (text: string) => void
  diagnostics?: Diagnostics
  /**
   * Gets one `waiting_for_quota` status at the start, then one heartbeat
   * (`heartbeat: true`, the time left) every 30 s (SPEC-FLEET-8).
   */
  onStatus?: (fields: StatusFields) => void
}

/**
 * The reset time of a quota wait, or `undefined` when `failure` is not a
 * quota wait with a reset in the future.
 */
export function compactQuotaResetAt(
  failure: ClassifiedError | undefined,
  nowMs: number,
): number | undefined {
  if (failure?.recovery !== "wait_for_quota") return undefined
  const { resetAt } = failure
  return resetAt !== undefined && resetAt > nowMs ? resetAt : undefined
}

/**
 * Wait until `resetAt`, and at least `MIN_SERVER_WAIT_MS` (2 s), as a chain of
 * short timers (see `sliceSleep`). Writes
 * one note and one diagnostic first. With `deps.onStatus`, it also reports
 * the wait and a heartbeat every 30 s. Rejects when `deps.signal` aborts.
 *
 * @param resetAt - The quota reset time, epoch ms.
 * @param cause - The cause code of the failed request.
 */
export async function waitForCompactQuota(
  resetAt: number,
  cause: string,
  deps: CompactQuotaWaitDeps,
): Promise<void> {
  // These waits have no count limit: a reset that is always "now" must not spin.
  const waitMs = Math.max(MIN_SERVER_WAIT_MS, resetAt - deps.now())
  const at = new Date(resetAt).toISOString()
  deps.note(`compact: waiting for quota reset at ${at} (cause=${cause}, history kept)`)
  deps.diagnostics?.warn("compact.quota-wait", `compact: waiting for quota reset at ${at}`, {
    "reset-at": resetAt,
    "wait-ms": waitMs,
    cause,
  })
  const status: StatusFields = { phase: "waiting_for_quota", nextDelayMs: waitMs, resetAt, cause }
  const onStatus = deps.onStatus
  // Each step is itself a chain of short timers on the wall clock.
  const step = (ms: number, signal?: AbortSignal): Promise<void> =>
    sliceSleep(ms, signal, { now: deps.now, sleep: deps.sleep ?? abortableSleep })
  if (!onStatus) return step(waitMs, deps.signal)
  try {
    onStatus(status)
  } catch {
    // A status sink is best effort: it must not end the wait.
  }
  await sleepWithHeartbeat(
    waitMs,
    deps.signal,
    (leftMs) => onStatus({ ...status, nextDelayMs: leftMs, heartbeat: true }),
    { now: deps.now, sleep: step },
  )
}
