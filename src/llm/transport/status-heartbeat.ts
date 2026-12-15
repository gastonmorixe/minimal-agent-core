/**
 * The liveness beat of a long wait (spec SPEC-FLEET-8, OP-14).
 *
 * A retry wait or a quota wait can last hours or days. The core reports the
 * wait one time when it starts. A watcher that sees no output for some time
 * (the sub-agent supervisor stops a child after 300 s with no stream line)
 * then thinks that the process is frozen, and it stops a process that only
 * waits. So a long wait sleeps in steps of {@link STATUS_HEARTBEAT_MS} and
 * reports the time that is left after each step.
 *
 * The beat uses the injected clock, so a test moves a fake clock and no test
 * really waits. A short wait (at most one step) keeps one sleep.
 *
 * @module llm/transport/status-heartbeat
 */

/** Time between two beats of a long wait, in ms. */
export const STATUS_HEARTBEAT_MS = 30_000

/** What {@link sleepWithHeartbeat} needs: a clock, and optional step size. */
export interface HeartbeatSleepDeps {
  /** Wall clock, epoch ms. */
  now: () => number
  /** One timer. Rejects when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Time between two beats, in ms. Default {@link STATUS_HEARTBEAT_MS}. */
  everyMs?: number
}

/**
 * Sleep `ms`. While time is left, call `beat` with the time that is left
 * after each step of `everyMs`. The end is fixed on the wall clock at the
 * start. Rejects with the abort reason when `signal` aborts. Then no more
 * beat comes. A clock that does not move (a stub) still ends: each step then
 * counts as the time it asked for.
 *
 * @param ms - The full wait, in ms.
 * @param signal - Aborts the wait.
 * @param beat - Gets the time that is left, in ms (always more than 0).
 * @param deps - The clock and the step size.
 */
export async function sleepWithHeartbeat(
  ms: number,
  signal: AbortSignal | undefined,
  beat: (leftMs: number) => void,
  deps: HeartbeatSleepDeps,
): Promise<void> {
  const every = Math.max(1, deps.everyMs ?? STATUS_HEARTBEAT_MS)
  let left = Math.max(0, ms)
  if (left <= every) {
    await deps.sleep(left, signal)
    return
  }
  const endsAt = deps.now() + left
  while (true) {
    const before = deps.now()
    const step = Math.min(every, left)
    await deps.sleep(step, signal)
    const after = deps.now()
    left = after === before ? left - step : endsAt - after
    if (left <= 0) return
    try {
      beat(left)
    } catch {
      // A beat is best effort: a broken sink must not end the wait.
    }
  }
}
