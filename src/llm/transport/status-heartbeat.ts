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
 * A wait is not the only silent time. A model request with no delta, or a
 * long tool call, also writes no line. The idle beat of the run
 * (`sdk/idle-heartbeat.ts`) covers that time with the same step. Each wait
 * beat is an event, so the idle beat stays quiet during a wait.
 *
 * @module llm/transport/status-heartbeat
 */

/**
 * Time between two beats, in ms: of a long wait here, and of a silent run in
 * `sdk/idle-heartbeat.ts`. 30 s is well below the 300 s with no stream line
 * after which the sub-agent supervisor stops a child as frozen.
 */
export const STATUS_HEARTBEAT_MS = 30_000

/** Start a repeating timer. Returns the function that stops it. */
export type IntervalFn = (ms: number, tick: () => void) => () => void

/**
 * A real repeating timer: a chain of `AbortSignal.timeout` waits. Such a
 * wait does not keep the process alive (like an `unref` timer), and it adds
 * no timer call to the core timer inventory (spec S43). The stop function
 * ends the open wait, so no tick comes after it. It always uses real time,
 * also when a test injects a fake retry clock with no `interval`: a fake
 * sleep that resolves at once would make this chain spin.
 */
export const systemInterval: IntervalFn = (ms, tick) => {
  const stop = new AbortController()
  const next = (): void => {
    if (stop.signal.aborted) return
    const timeout = AbortSignal.timeout(ms)
    const onStop = (): void => timeout.removeEventListener("abort", onTime)
    const onTime = (): void => {
      stop.signal.removeEventListener("abort", onStop)
      next()
      try {
        tick()
      } catch {
        // A tick is best effort. A throw in an event listener would be an
        // uncaught error, and the chain goes on.
      }
    }
    timeout.addEventListener("abort", onTime, { once: true })
    stop.signal.addEventListener("abort", onStop, { once: true })
  }
  next()
  return () => stop.abort()
}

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
