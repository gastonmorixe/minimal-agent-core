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

import type { Diagnostics } from "../diagnostics/hub.ts"
import { type ClassifiedError, sliceSleep } from "../llm/transport/retry-policy.ts"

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
 * Wait until `resetAt` as a chain of short timers (see `sliceSleep`). Writes
 * one note and one diagnostic first. Rejects when `deps.signal` aborts.
 *
 * @param resetAt - The quota reset time, epoch ms.
 * @param cause - The cause code of the failed request.
 */
export async function waitForCompactQuota(
  resetAt: number,
  cause: string,
  deps: CompactQuotaWaitDeps,
): Promise<void> {
  const waitMs = Math.max(0, resetAt - deps.now())
  const at = new Date(resetAt).toISOString()
  deps.note(`compact: waiting for quota reset at ${at} (cause=${cause}, history kept)`)
  deps.diagnostics?.warn("compact.quota-wait", `compact: waiting for quota reset at ${at}`, {
    "reset-at": resetAt,
    "wait-ms": waitMs,
    cause,
  })
  await sliceSleep(waitMs, deps.signal, { now: deps.now, sleep: deps.sleep ?? abortableSleep })
}
