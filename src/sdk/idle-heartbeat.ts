/**
 * The idle beat of a run (OP-14).
 *
 * A watcher of the event stream sees no line while the model thinks with no
 * delta, while the first token is slow, or while one tool runs for minutes.
 * The sub-agent supervisor stops a child after 300 s with no stream line, so
 * it stopped a live worker. While a run is active, this beat emits
 * `{ type: "status", phase, heartbeat: true }` when no event went out for
 * {@link STATUS_HEARTBEAT_MS}. The beat is 30 s: well below the 300 s stall
 * limit of the supervisor, and the same step as the beat of a long wait
 * (`llm/transport/status-heartbeat.ts`).
 *
 * Split of jobs: the beat only shows that the PROCESS is alive. It does not
 * say that the wire is alive. The transport watchdog finds a stalled wire and
 * recovers from it. So the beat does not look at the wire.
 *
 * The phase is the current activity: `running_tool` (with `toolName`) while
 * a tool runs, `receiving` after the first response byte, else `sending`.
 * The run gives the phase from its own events and from the status port of
 * each model request ({@link IdleHeartbeat.tapStatusPort}). A wait (retry or
 * quota) has its own beat, and each wait beat is an event, so the two never
 * beat together. In a wait, this beat is quiet until the wait ends.
 *
 * @module sdk/idle-heartbeat
 */

import {
  type LiveStatus,
  NOOP_STATUS_PORT,
  type StatusFields,
  type StatusPort,
} from "../bus/status-port.ts"
import { type RetryClock, SYSTEM_CLOCK } from "../llm/transport/retry-policy.ts"
import {
  type IntervalFn,
  STATUS_HEARTBEAT_MS,
  systemInterval,
} from "../llm/transport/status-heartbeat.ts"

import type { AgentEvent, StatusEvent } from "./events.ts"

/** What {@link startIdleHeartbeat} needs. */
export interface IdleHeartbeatDeps {
  /** Wall clock, epoch ms (the retry clock of the core). */
  now: () => number
  /** The repeating timer. Default {@link systemInterval}. Tests give a fake one. */
  interval?: IntervalFn
  /** Sends one beat (the core emit path). */
  emit: (event: StatusEvent) => void
  /** Time with no event before a beat, in ms. Default {@link STATUS_HEARTBEAT_MS}. */
  everyMs?: number
}

/** The idle beat of one run. */
export interface IdleHeartbeat {
  /** Record one event that went out. Call it for each emitted event. */
  noteEvent(event: AgentEvent): void
  /** Wrap the status port of one model request, to read its phase. */
  tapStatusPort(port: StatusPort | undefined): StatusPort
  /** Stop the timer. No beat comes after this call. Safe to call again. */
  stop(): void
}

type ActivePhase = "sending" | "receiving" | "running_tool"

/**
 * Start the idle beat of one run. The run calls `stop` when it ends (also on
 * an error, an abort or a pause). A `run_finished` event also stops it.
 *
 * @param deps - The clock, the timer and the emit path.
 */
export function startIdleHeartbeat(deps: IdleHeartbeatDeps): IdleHeartbeat {
  const every = Math.max(1, deps.everyMs ?? STATUS_HEARTBEAT_MS)
  let lastEmitAt = deps.now()
  let phase: ActivePhase = "sending"
  let toolName: string | undefined
  // The tools that run now (a wave runs more than one).
  let toolsRunning = 0
  // The end of an open wait (epoch ms). The wait has its own beat.
  let waitUntil = 0
  let stopped = false

  const setPhase = (fields: StatusFields): void => {
    const p = fields.phase
    if (p === "running_tool" && fields.heartbeat !== true) toolsRunning++
    if (p === "sending" || p === "receiving" || p === "running_tool") {
      phase = p
      toolName = p === "running_tool" ? fields.toolName : undefined
      waitUntil = 0
    } else if (p === "retrying" || p === "waiting_for_quota") {
      // A new request starts after the wait.
      phase = "sending"
      toolName = undefined
      waitUntil = deps.now() + Math.max(0, fields.nextDelayMs ?? 0)
    }
  }

  const tick = (): void => {
    if (stopped) return
    const now = deps.now()
    if (now <= waitUntil || now - lastEmitAt < every) return
    try {
      deps.emit({
        type: "status",
        phase,
        ...(phase === "running_tool" && toolName !== undefined ? { toolName } : {}),
        heartbeat: true,
      })
    } catch {
      // A beat is best effort: a broken sink must not break the timer.
    }
  }

  const cancel = (deps.interval ?? systemInterval)(every, tick)

  const stop = (): void => {
    if (stopped) return
    stopped = true
    cancel()
  }

  const tapLive = (live: LiveStatus): LiveStatus => ({
    update: (fields) => {
      setPhase(fields)
      live.update(fields)
    },
    updateActivity: (activity) => live.updateActivity(activity),
    clear: () => live.clear(),
  })

  return {
    noteEvent(event) {
      lastEmitAt = deps.now()
      if (event.type === "run_finished") stop()
      else if (event.type === "status") setPhase(event)
      else if (event.type === "tool_result") {
        // A skipped call has a result and no start, so the count stops at 0.
        toolsRunning = Math.max(0, toolsRunning - 1)
        // The last tool ended: the next step is a new request.
        if (toolsRunning === 0 && phase === "running_tool") {
          phase = "sending"
          toolName = undefined
        }
      }
    },
    tapStatusPort(port) {
      const inner = port ?? NOOP_STATUS_PORT
      return {
        open: (fields) => {
          setPhase(fields)
          return tapLive(inner.open(fields))
        },
      }
    },
    stop,
  }
}

/**
 * The idle beat of one run of the core, or `undefined` when the event sink
 * takes no `status` event (then a beat goes nowhere). It uses the retry
 * clock of the core: its `now`, and its `interval` when a test gives one.
 *
 * @param takesStatus - True when the sink of the core takes `status` events.
 * @param clock - The retry clock of the core. Default the system clock.
 * @param emit - The emit path of the core.
 */
export function startRunHeartbeat(
  takesStatus: boolean,
  clock: RetryClock | undefined,
  emit: (event: StatusEvent) => void,
): IdleHeartbeat | undefined {
  if (!takesStatus) return undefined
  const c = clock ?? SYSTEM_CLOCK
  return startIdleHeartbeat({
    now: () => c.now(),
    emit,
    ...(c.interval ? { interval: c.interval } : {}),
  })
}
