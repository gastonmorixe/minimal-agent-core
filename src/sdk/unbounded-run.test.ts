/**
 * The unbounded run policy (spec v2 section 2.2) through `AgentCore.run`
 * with a fake transport and a fake clock, so no test really waits.
 *
 * - Transient errors retry forever with backoff; each wait emits one
 *   `status` event. Nothing names a cap.
 * - `Retry-After` wins over backoff.
 * - A recoverable error runs its recovery, then retries.
 * - A permanent error pauses the run (`waiting`); the next run resumes it.
 *
 * @module sdk/unbounded-run.test
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import {
  MAX_UNKNOWN_PROVIDER_CODE_RETRIES,
  type RetryClock,
  SYSTEM_CLOCK,
} from "../llm/transport/retry-policy.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { AgentCoreConfig } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

/** A clock that records every sleep and never waits. */
function fakeClock(): RetryClock & { sleeps: number[] } {
  let now = 1_000_000
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
  }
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

const ok: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

/** A transport that throws `fail(n)` for the first `failures` calls, then answers. */
function flaky(
  failures: number,
  fail: (n: number) => Error,
): TransportFn & { calls: () => number } {
  let calls = 0
  const fn = async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
    calls++
    if (calls <= failures) throw fail(calls)
    yield "done"
    return ok
  }
  return Object.assign(fn, { calls: () => calls })
}

const capWord = /\bcap(ped)?\b|limit|budget|exhaust/i

describe("AgentCore.run unbounded retry (S16)", () => {
  it("survives 50 transient failures, then completes; nothing names a cap", async () => {
    const clock = fakeClock()
    const sendFn = flaky(50, (n) =>
      Object.assign(new Error(`overloaded ${n}`), { errorClass: "transient" }),
    )
    const { agent, events } = core(sendFn, clock)

    const result = await drain(agent.run("go"))

    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(51)
    // One status event per wait, with the next attempt and its delay.
    const waits = events.filter((e) => e.type === "status")
    expect(waits).toHaveLength(50)
    expect(waits[0]).toMatchObject({ phase: "retrying", attempt: 2, cause: "transient" })
    expect(waits[49]).toMatchObject({ phase: "retrying", attempt: 51 })
    expect(clock.sleeps).toHaveLength(50)
    // Backoff grows, then holds at the 60 s ceiling (full jitter, random 0.5).
    expect(Math.max(...clock.sleeps)).toBe(30_000)
    expect(events.some((e) => e.type === "error")).toBe(false)
    for (const e of events) expect(JSON.stringify(e)).not.toMatch(capWord)
    expect(result.outcome).not.toMatch(capWord)
  })

  it("never throws on a long transient outage of a tagged wire error", async () => {
    const clock = fakeClock()
    // An older vendored adapter: a retry tag and no class field.
    const sendFn = flaky(200, () =>
      Object.assign(new Error("429"), { streamErrorType: "rate_limit_error" }),
    )
    const { agent } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(201)
  })

  it("lets Retry-After win over backoff", async () => {
    const clock = fakeClock()
    const sendFn = flaky(2, () =>
      Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs: 7_000,
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    // Backoff for rate_limit_error with random 0.5 would be 15 s, then 30 s.
    expect(clock.sleeps).toEqual([7_000, 7_000])
    const waits = events.filter((e) => e.type === "status")
    expect(waits.map((e) => (e.type === "status" ? e.nextDelayMs : -1))).toEqual([7_000, 7_000])
  })

  it("waits at least 2 s between 300 attempts with Retry-After 0, with no count limit", async () => {
    const clock = fakeClock()
    const failedAt: number[] = []
    const sendFn = flaky(300, () => {
      failedAt.push(clock.now())
      return Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs: 0,
      })
    })
    const { agent } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(301)
    const gaps = failedAt.slice(1).map((t, i) => t - (failedAt[i] ?? 0))
    expect(Math.min(...gaps)).toBe(2_000)
  })

  for (const offsetMs of [1, 0, -60_000]) {
    it(`waits at least 2 s when each quota reset is ${offsetMs} ms from now`, async () => {
      const clock = fakeClock()
      const failedAt: number[] = []
      const sendFn = flaky(50, () => {
        failedAt.push(clock.now())
        return Object.assign(new Error("quota"), {
          errorClass: "recoverable",
          recovery: "wait_for_quota",
          resetAt: clock.now() + offsetMs,
        })
      })
      const { agent } = core(sendFn, clock)
      const result = await drain(agent.run("go"))
      expect(result.outcome).toBe("completed")
      expect(sendFn.calls()).toBe(51)
      const gaps = failedAt.slice(1).map((t, i) => t - (failedAt[i] ?? 0))
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2_000)
    })
  }

  it("an abort during the minimum wait stops at once (real clock)", async () => {
    const controller = new AbortController()
    const sendFn = flaky(Number.POSITIVE_INFINITY, () =>
      Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs: 0,
      }),
    )
    const { agent } = core(sendFn, SYSTEM_CLOCK)
    const startedAt = Date.now()
    setTimeout(() => controller.abort(), 50)
    await expect(drain(agent.run("go", { signal: controller.signal }))).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(sendFn.calls()).toBe(1)
  })

  it("waits for a known quota reset, then retries (waiting_for_quota)", async () => {
    const clock = fakeClock()
    const resetAt = clock.now() + 3_600_000
    const sendFn = flaky(1, () =>
      Object.assign(new Error("quota"), {
        errorClass: "recoverable",
        recovery: "wait_for_quota",
        resetAt,
        streamErrorType: "rate_limit_error",
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    // SPEC-FLEET-8: the 1 h wait sleeps in 30 s steps and ends at the reset.
    expect(clock.sleeps).toHaveLength(120)
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(3_600_000)
    expect(clock.now()).toBe(resetAt)
    const wait = events.find((e) => e.type === "status")
    expect(wait).toMatchObject({ phase: "waiting_for_quota", resetAt, nextDelayMs: 3_600_000 })
    expect(wait).not.toHaveProperty("heartbeat")
  })

  it("a 2 h quota wait emits a status heartbeat every 30 s and ends at the reset", async () => {
    const clock = fakeClock()
    const startedAt = clock.now()
    const resetAt = startedAt + 7_200_000
    const sendFn = flaky(1, () =>
      Object.assign(new Error("quota"), {
        errorClass: "recoverable",
        recovery: "wait_for_quota",
        resetAt,
        streamErrorType: "rate_limit_error",
      }),
    )
    const times: number[] = []
    const { agent, events } = core(sendFn, clock, {
      eventSink: {
        emit: (e) => {
          events.push(e)
          if (e.type === "status") times.push(clock.now())
        },
      },
    })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(2)
    const waits = events.filter((e) => e.type === "status")
    const beats = waits.filter((e) => e.type === "status" && e.heartbeat === true)
    // One start status, then one beat after each 30 s step but the last.
    expect(waits).toHaveLength(240)
    expect(beats).toHaveLength(239)
    expect(beats[0]).toMatchObject({
      phase: "waiting_for_quota",
      resetAt,
      nextDelayMs: 7_200_000 - 30_000,
      heartbeat: true,
    })
    expect(beats.at(-1)).toMatchObject({ nextDelayMs: 30_000 })
    // No gap between two status events is more than 30 s.
    const gaps = times.slice(1).map((t, i) => t - (times[i] ?? 0))
    expect(Math.max(...gaps)).toBe(30_000)
    expect(clock.now()).toBe(resetAt)
  })

  it("an abort during a long quota wait stops the heartbeats", async () => {
    const clock = fakeClock()
    const resetAt = clock.now() + 7_200_000
    const sendFn = flaky(1, () =>
      Object.assign(new Error("quota"), {
        errorClass: "recoverable",
        recovery: "wait_for_quota",
        resetAt,
        streamErrorType: "rate_limit_error",
      }),
    )
    const controller = new AbortController()
    let slept = 0
    const abortingClock: RetryClock = {
      now: () => clock.now(),
      sleep: async (ms, signal) => {
        slept++
        if (slept === 4) controller.abort()
        await clock.sleep(ms, signal)
        signal?.throwIfAborted()
      },
    }
    const { agent, events } = core(sendFn, abortingClock)
    const result = await drain(agent.run("go", { signal: controller.signal })).catch((e) => e)
    expect(result).toBeDefined()
    const beats = events.filter((e) => e.type === "status" && e.heartbeat === true)
    expect(beats).toHaveLength(3)
    expect(sendFn.calls()).toBe(1)
  })

  it("shows a 5.5-day Retry-After as a quota wait with a reset time", async () => {
    const clock = fakeClock()
    const retryAfterMs = 475_774_000
    const resetAt = clock.now() + retryAfterMs
    const sendFn = flaky(1, () =>
      Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs,
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    // Non-terminal: the wait ends at the reset and the run resumes by itself.
    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(2)
    const waits = events.filter((e) => e.type === "status" && e.heartbeat !== true)
    expect(waits).toHaveLength(1)
    expect(waits[0]).toMatchObject({
      phase: "waiting_for_quota",
      resetAt,
      nextDelayMs: retryAfterMs,
      cause: "rate_limit_error",
    })
  })

  it("keeps a short Retry-After on the plain retry path", async () => {
    const clock = fakeClock()
    const sendFn = flaky(1, () =>
      Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs: 30_000,
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(clock.sleeps).toEqual([30_000])
    const wait = events.find((e) => e.type === "status")
    expect(wait).toMatchObject({ phase: "retrying", nextDelayMs: 30_000 })
    expect(wait && "resetAt" in wait ? wait.resetAt : undefined).toBeUndefined()
  })

  it("pauses without a resend when overflow compaction leaves context unchanged", async () => {
    const clock = fakeClock()
    const sendFn = flaky(1, () =>
      Object.assign(new Error("prompt too long"), {
        errorClass: "recoverable",
        recovery: "compact",
      }),
    )
    const { agent } = core(sendFn, clock)
    agent.replaceMessages([{ role: "user", content: "go" }])
    const compact = agent.compact.bind(agent)
    agent.compact = (opts) => compact({ ...opts, mode: "tail", keepTail: 1 })
    await agent.compact({ reason: "manual" })
    const before = agent.history()
    const result = await drain(agent.run(""))
    expect(agent.history()).toEqual(before)
    expect(sendFn.calls()).toBe(1)
    expect(clock.sleeps).toEqual([])
    expect(result.outcome).toBe("waiting")
    expect(result.error).toMatchObject({ message: "prompt too long" })
  })

  it("compacts on a context overflow, then retries", async () => {
    const clock = fakeClock()
    const sendFn = flaky(1, () =>
      Object.assign(new Error("prompt too long"), {
        errorClass: "recoverable",
        recovery: "compact",
      }),
    )
    const { agent } = core(sendFn, clock)
    agent.replaceMessages([{ role: "assistant", content: "old history".repeat(500) }])
    const compact = agent.compact.bind(agent)
    let compacts = 0
    agent.compact = (opts) => {
      compacts++
      return compact({ ...opts, mode: "tail", keepTail: 1 })
    }
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(compacts).toBe(1)
    expect(sendFn.calls()).toBe(2)
  })

  it("pauses when a recovery did not help, and the next run resumes the session", async () => {
    const clock = fakeClock()
    // Two 401s: the refresh recovery runs once, the second 401 pauses the run.
    const sendFn = flaky(2, () =>
      Object.assign(new Error("401 unauthorized"), {
        errorClass: "recoverable",
        recovery: "refresh_credential",
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const paused = await drain(agent.run("go"))
    expect(paused.outcome).toBe("waiting")
    expect(sendFn.calls()).toBe(2)
    const tail = events.slice(-3)
    expect(tail[0]).toMatchObject({ type: "error", recoverable: false })
    expect(tail[1]).toMatchObject({ type: "status", phase: "waiting_for_host" })
    expect(tail[2]).toEqual({ type: "run_finished", outcome: "waiting" })

    // The host fixed the cause; the next run continues on the same history.
    const resumed = await drain(agent.run(""))
    expect(resumed.outcome).toBe("completed")
    expect(agent.history().at(-1)).toMatchObject({ role: "assistant" })
  })

  it("pauses on a permanent error without throwing (waiting_for_host)", async () => {
    const clock = fakeClock()
    const sendFn = flaky(1, () =>
      Object.assign(new Error("model not found"), { errorClass: "permanent", code: "x.nf" }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("waiting")
    expect((result.error as Error).message).toBe("model not found")
    expect(clock.sleeps).toEqual([])
    expect(events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "model not found", code: "x.nf", recoverable: false },
    ])
    expect(events.at(-2)).toEqual({ type: "status", phase: "waiting_for_host", cause: "permanent" })
    expect(events.at(-1)).toEqual({ type: "run_finished", outcome: "waiting" })
  })

  it("stops a retry wait on abort (row 1)", async () => {
    const ac = new AbortController()
    const clock: RetryClock = {
      now: () => 0,
      sleep: async () => {
        ac.abort()
        throw Object.assign(new Error("aborted"), { name: "AbortError" })
      },
    }
    const sendFn = flaky(5, () => Object.assign(new Error("blip"), { errorClass: "transient" }))
    const { agent, events } = core(sendFn, clock)
    await expect(drain(agent.run("go", { signal: ac.signal }))).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(sendFn.calls()).toBe(1)
    // Row 1: `error` "aborted", then `run_finished` (spec v2 2.1 row 1).
    expect(events.at(-2)).toEqual({ type: "error", message: "aborted" })
    expect(events.at(-1)).toEqual({ type: "run_finished", outcome: "aborted" })
  })

  it("stops an unknown provider code at the limit and names the code (todo 004)", async () => {
    // A provider error that came after the provider ran, with a code core does
    // not know (content_policy_violation in a 200 stream). Each try costs
    // money: the loop stops at the limit instead of sending the request forever.
    const clock = fakeClock()
    const sendFn = flaky(100, () =>
      Object.assign(new Error("Delta proxy stream error content_policy_violation"), {
        errorClass: "transient",
        streamErrorType: "stream_closed_without_terminal",
        unknownProviderCode: "content_policy_violation",
        attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
        code: "content_policy_violation",
      }),
    )
    const { agent, events } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("waiting")
    // 1 first attempt + 3 retries, then stop.
    expect(sendFn.calls()).toBe(MAX_UNKNOWN_PROVIDER_CODE_RETRIES + 1)
    const errorEvent = events.find((e) => e.type === "error")
    expect(errorEvent?.message).toContain("content_policy_violation")
    expect(errorEvent?.code).toBe("content_policy_violation")
  })

  it("keeps the unlimited retry for a known transient fault (todo 004)", async () => {
    // The same shape, but a known transient tag: 50 failures still retry.
    const clock = fakeClock()
    const sendFn = flaky(50, () =>
      Object.assign(new Error("overloaded"), {
        errorClass: "transient",
        streamErrorType: "overloaded_error",
      }),
    )
    const { agent } = core(sendFn, clock)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(sendFn.calls()).toBe(51)
  })
})
