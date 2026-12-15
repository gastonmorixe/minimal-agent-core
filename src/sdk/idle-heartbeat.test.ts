/**
 * The idle beat of a run (OP-14) through `AgentCore.run`, with a fake clock
 * and a fake timer. The fake transport and the fake tool move the clock, so
 * no test really waits.
 *
 * - A model request that is silent for 10 min beats each 30 s: `sending`,
 *   then `receiving` after the first byte.
 * - A tool that runs for 10 min beats `running_tool` with the tool name.
 * - No beat while events flow, and no beat after `run_finished` or an abort.
 * - No beat during a wait: the wait has its own beat.
 *
 * @module sdk/idle-heartbeat.test
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { RetryClock } from "../llm/transport/retry-policy.ts"
import type { IntervalFn } from "../llm/transport/status-heartbeat.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import { type AgentEvent, LEGACY_EVENT_KINDS, type StatusEvent } from "./events.ts"
import { startIdleHeartbeat } from "./idle-heartbeat.ts"
import type { AgentCoreConfig } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const MIN = 60_000

interface Timer {
  every: number
  next: number
  tick: () => void
}

/** A fake clock with fake repeating timers. `advance` fires the due ticks. */
function fakeTime(): RetryClock & { advance: (ms: number) => void; timers: Set<Timer> } {
  let now = 1_000_000
  const timers = new Set<Timer>()
  const advance = (ms: number): void => {
    const end = now + ms
    while (true) {
      let due: Timer | undefined
      for (const t of timers) if (t.next <= end && (!due || t.next < due.next)) due = t
      if (!due) break
      now = due.next
      due.next += due.every
      due.tick()
    }
    now = end
  }
  const interval: IntervalFn = (every, tick) => {
    const t = { every, next: now + every, tick }
    timers.add(t)
    return () => timers.delete(t)
  }
  return {
    now: () => now,
    sleep: async (ms) => advance(ms),
    interval,
    advance,
    timers,
  }
}

const ok: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function core(sendFn: TransportFn, clock: RetryClock, over: Partial<AgentCoreConfig> = {}) {
  const events: AgentEvent[] = []
  const agent = new AgentCore({
    auth: AUTH,
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    eventSink: { emit: (e) => events.push(e) },
    sendFn,
    retry: { clock, random: () => 0.5 },
    ...over,
  })
  return { agent, events }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

const beatsOf = (events: readonly AgentEvent[]): StatusEvent[] =>
  events.filter((e): e is StatusEvent => e.type === "status" && e.heartbeat === true)

describe("idle beat of a run (OP-14)", () => {
  it("a request silent for 10 min beats each 30 s: sending, then receiving", async () => {
    const clock = fakeTime()
    const sendFn: TransportFn = async function* (opts) {
      const live = opts.statusPort?.open({ phase: "sending" })
      clock.advance(5 * MIN)
      live?.update({ phase: "receiving" })
      clock.advance(5 * MIN)
      live?.clear()
      yield "done"
      return ok
    }
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    const beats = beatsOf(events)
    expect(beats).toHaveLength(20)
    expect(beats.slice(0, 10).every((b) => b.phase === "sending")).toBe(true)
    expect(beats.slice(10).every((b) => b.phase === "receiving")).toBe(true)
    expect(beats[0]).toEqual({ type: "status", phase: "sending", heartbeat: true })
    // The run stopped its timer.
    expect(clock.timers.size).toBe(0)
  })

  it("the host status port still gets the phases of the request", async () => {
    const clock = fakeTime()
    const seen: string[] = []
    const statusPort = {
      open: (f: { phase: string }) => {
        seen.push(`open:${f.phase}`)
        return {
          update: (u: { phase: string }) => seen.push(`update:${u.phase}`),
          updateActivity: () => {},
          clear: () => seen.push("clear"),
        }
      },
    }
    const sendFn: TransportFn = async function* (opts) {
      const live = opts.statusPort?.open({ phase: "sending" })
      live?.update({ phase: "receiving" })
      live?.clear()
      yield "done"
      return ok
    }
    const { agent } = core(sendFn, clock, { statusPort })
    await drain(agent.run("go"))
    expect(seen).toEqual(["open:sending", "update:receiving", "clear"])
  })

  it("a tool that runs for 10 min beats running_tool with the tool name", async () => {
    const clock = fakeTime()
    let calls = 0
    const sendFn: TransportFn = async function* () {
      calls++
      if (calls === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }],
          text: "",
          stopReason: "tool_use",
        }
      }
      yield "done"
      return ok
    }
    const toolExecutor = {
      execute: async () => {
        clock.advance(10 * MIN)
        return { content: "built", isError: false }
      },
    }
    const { agent, events } = core(sendFn, clock, { toolExecutor })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    const beats = beatsOf(events)
    expect(beats).toHaveLength(20)
    for (const b of beats) {
      expect(b).toEqual({
        type: "status",
        phase: "running_tool",
        toolName: "Bash",
        heartbeat: true,
      })
    }
  })

  it("no beat while a text delta comes each 10 s for 10 min", async () => {
    const clock = fakeTime()
    const sendFn: TransportFn = async function* (opts) {
      const live = opts.statusPort?.open({ phase: "sending" })
      live?.update({ phase: "receiving" })
      for (let i = 0; i < 60; i++) {
        clock.advance(10_000)
        yield "x"
      }
      return ok
    }
    const { agent, events } = core(sendFn, clock)
    await drain(agent.run("go", { emitDeltas: true }))
    expect(events.filter((e) => e.type === "text_delta")).toHaveLength(60)
    expect(beatsOf(events)).toEqual([])
  })

  it("no beat after run_finished", async () => {
    const clock = fakeTime()
    const sendFn: TransportFn = async function* () {
      clock.advance(MIN)
      yield "done"
      return ok
    }
    const { agent, events } = core(sendFn, clock)
    await drain(agent.run("go"))
    expect(beatsOf(events)).toHaveLength(2)
    expect(events.at(-1)?.type).toBe("run_finished")
    const count = events.length
    clock.advance(60 * MIN)
    expect(events).toHaveLength(count)
    expect(clock.timers.size).toBe(0)
  })

  it("no beat after an abort", async () => {
    const clock = fakeTime()
    const ac = new AbortController()
    const sendFn: TransportFn = async function* () {
      clock.advance(MIN)
      ac.abort()
      throw Object.assign(new Error("aborted"), { name: "AbortError" })
    }
    const { agent, events } = core(sendFn, clock)
    await expect(drain(agent.run("go", { signal: ac.signal }))).rejects.toThrow("aborted")
    expect(beatsOf(events)).toHaveLength(2)
    expect(events.at(-1)).toEqual({ type: "run_finished", outcome: "aborted" })
    const count = events.length
    clock.advance(60 * MIN)
    expect(events).toHaveLength(count)
    expect(clock.timers.size).toBe(0)
  })

  it("no idle beat during a 10 min quota wait: only the wait beats", async () => {
    const clock = fakeTime()
    const resetAt = clock.now() + 10 * MIN
    let calls = 0
    const sendFn: TransportFn = async function* () {
      calls++
      if (calls === 1) {
        throw Object.assign(new Error("quota"), {
          errorClass: "recoverable",
          recovery: "wait_for_quota",
          resetAt,
          streamErrorType: "rate_limit_error",
        })
      }
      yield "done"
      return ok
    }
    const times: number[] = []
    const { agent, events } = core(sendFn, clock, {
      eventSink: {
        emit: (e) => {
          events.push(e)
          if (e.type === "status") times.push(clock.now())
        },
      },
    })
    await drain(agent.run("go"))
    const beats = beatsOf(events)
    expect(beats.length).toBeGreaterThan(0)
    expect(beats.every((b) => b.phase === "waiting_for_quota")).toBe(true)
    // One beat per 30 s, never two at the same time.
    expect(new Set(times).size).toBe(times.length)
  })

  it("a sink that takes no status event gets no beat and no timer", async () => {
    const clock = fakeTime()
    let timersDuringRun = -1
    const sendFn: TransportFn = async function* () {
      timersDuringRun = clock.timers.size
      clock.advance(10 * MIN)
      yield "done"
      return ok
    }
    const events: AgentEvent[] = []
    const { agent } = core(sendFn, clock, {
      eventSink: { kinds: LEGACY_EVENT_KINDS, emit: (e) => events.push(e) },
    })
    await drain(agent.run("go"))
    expect(timersDuringRun).toBe(0)
    expect(events.some((e) => e.type === "status")).toBe(false)
  })
})

describe("startIdleHeartbeat", () => {
  it("a wait status holds the beat until the wait ends, then beats sending", () => {
    const clock = fakeTime()
    const out: StatusEvent[] = []
    const beat = startIdleHeartbeat({
      now: clock.now,
      interval: clock.interval as IntervalFn,
      emit: (e) => {
        out.push(e)
        beat.noteEvent(e)
      },
    })
    beat.noteEvent({ type: "status", phase: "retrying", nextDelayMs: 2 * MIN })
    clock.advance(2 * MIN)
    expect(out).toEqual([])
    clock.advance(MIN)
    expect(out.map((e) => e.phase)).toEqual(["sending", "sending"])
    beat.stop()
    beat.stop()
    clock.advance(10 * MIN)
    expect(out).toHaveLength(2)
  })

  it("after the last tool of a wave ends, the beat is sending again", () => {
    const clock = fakeTime()
    const out: StatusEvent[] = []
    const beat = startIdleHeartbeat({
      now: clock.now,
      interval: clock.interval as IntervalFn,
      emit: (e) => {
        out.push(e)
        beat.noteEvent(e)
      },
    })
    const result = { type: "tool_result", id: "t", name: "Bash", isError: false } as const
    beat.noteEvent({ type: "status", phase: "running_tool", toolName: "Bash" })
    beat.noteEvent({ type: "status", phase: "running_tool", toolName: "Read" })
    clock.advance(30_000)
    beat.noteEvent(result)
    clock.advance(30_000)
    beat.noteEvent(result)
    clock.advance(30_000)
    expect(out.map((e) => `${e.phase}:${e.toolName ?? ""}`)).toEqual([
      "running_tool:Read",
      "running_tool:Read",
      "sending:",
    ])
    beat.stop()
  })

  it("a throwing emit does not stop the timer", () => {
    const clock = fakeTime()
    let calls = 0
    startIdleHeartbeat({
      now: clock.now,
      interval: clock.interval as IntervalFn,
      emit: () => {
        calls++
        throw new Error("sink is broken")
      },
    })
    clock.advance(2 * MIN)
    expect(calls).toBe(4)
  })
})
