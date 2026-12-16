/**
 * SPEC-FLEET-8: a long wait reports the time left every 30 s, so a watcher
 * (the sub-agent supervisor) sees a live process. Fake clocks only: no test
 * really waits.
 *
 * @module llm/transport/status-heartbeat.test
 */

import { describe, expect, it } from "bun:test"

import { waitForCompactQuota } from "../../agent/run-compact-quota-wait.ts"
import type { LiveStatus, StatusFields, StatusPort } from "../../bus/status-port.ts"
import { createDiagnostics } from "../../diagnostics/hub.ts"

import { waitBeforeRetry } from "./retry.ts"
import type { ClassifiedError, RetryClock } from "./retry-policy.ts"
import { STATUS_HEARTBEAT_MS, sleepWithHeartbeat, systemInterval } from "./status-heartbeat.ts"

function fakeClock(): RetryClock & { sleeps: number[] } {
  let now = 5_000_000
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted()
      sleeps.push(ms)
      now += ms
    },
  }
}

describe("sleepWithHeartbeat", () => {
  it("a 2 h wait beats every 30 s with the time left and ends at the end time", async () => {
    const clock = fakeClock()
    const endsAt = clock.now() + 7_200_000
    const beats: Array<{ at: number; left: number }> = []
    await sleepWithHeartbeat(
      7_200_000,
      undefined,
      (left) => beats.push({ at: clock.now(), left }),
      clock,
    )
    expect(STATUS_HEARTBEAT_MS).toBe(30_000)
    expect(beats).toHaveLength(239)
    expect(beats[0]?.left).toBe(7_170_000)
    expect(beats.at(-1)?.left).toBe(30_000)
    for (const b of beats) expect(b.at + b.left).toBe(endsAt)
    expect(clock.now()).toBe(endsAt)
  })

  it("a wait of one step or less keeps one sleep and no beat", async () => {
    const clock = fakeClock()
    const beats: number[] = []
    await sleepWithHeartbeat(30_000, undefined, (left) => beats.push(left), clock)
    await sleepWithHeartbeat(0, undefined, (left) => beats.push(left), clock)
    expect(beats).toEqual([])
    expect(clock.sleeps).toEqual([30_000, 0])
  })

  it("an abort rejects and stops the beats", async () => {
    const clock = fakeClock()
    const controller = new AbortController()
    const beats: number[] = []
    const wait = sleepWithHeartbeat(
      7_200_000,
      controller.signal,
      (left) => {
        beats.push(left)
        if (beats.length === 2) controller.abort()
      },
      clock,
    )
    await expect(wait).rejects.toBeDefined()
    expect(beats).toHaveLength(2)
  })

  it("a beat that throws does not end the wait", async () => {
    const clock = fakeClock()
    await sleepWithHeartbeat(
      120_000,
      undefined,
      () => {
        throw new Error("sink broke")
      },
      clock,
    )
    expect(clock.sleeps).toEqual([30_000, 30_000, 30_000, 30_000])
  })

  it("a clock that does not move still ends", async () => {
    const steps: number[] = []
    const beats: number[] = []
    await sleepWithHeartbeat(100_000, undefined, (left) => beats.push(left), {
      now: () => 0,
      sleep: async (ms) => {
        steps.push(ms)
      },
    })
    expect(steps).toEqual([30_000, 30_000, 30_000, 10_000])
    expect(beats).toEqual([70_000, 40_000, 10_000])
  })
})

describe("waitBeforeRetry heartbeat (status port)", () => {
  it("updates the open row with the time left and marks it as a heartbeat", async () => {
    const clock = fakeClock()
    const updates: StatusFields[] = []
    const opened: StatusFields[] = []
    let cleared = 0
    const port: StatusPort = {
      open(fields): LiveStatus {
        opened.push(fields)
        return {
          update: (f) => updates.push(f),
          updateActivity: () => {},
          clear: () => {
            cleared++
          },
        }
      },
    }
    const error: ClassifiedError = {
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      cause: "rate_limit_error",
      resetAt: clock.now() + 120_000,
      error: new Error("quota"),
    }
    const beats: StatusFields[] = []
    await waitBeforeRetry({
      error,
      nextAttempt: 2,
      delayMs: 120_000,
      curve: "quota",
      elapsedMs: 0,
      policy: { clock, statusPort: port },
      diagnostics: createDiagnostics({ emit: () => {} }),
      onHeartbeat: (f) => beats.push(f),
    })
    expect(opened).toHaveLength(1)
    expect(opened[0]).not.toHaveProperty("heartbeat")
    expect(updates.map((u) => u.nextDelayMs)).toEqual([90_000, 60_000, 30_000])
    expect(updates.every((u) => u.heartbeat === true && u.phase === "waiting_for_quota")).toBe(true)
    expect(beats).toEqual(updates)
    expect(cleared).toBe(1)
  })
})

describe("waitBeforeRetry message text (Q2c)", () => {
  it("shows a long wait as 5d 12h with the local reset time, not 475200.0s", async () => {
    const clock = fakeClock()
    const lines: string[] = []
    const error: ClassifiedError = {
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      cause: "rate_limit_error",
      resetAt: clock.now() + 475_200_000,
      error: new Error("quota"),
    }
    await waitBeforeRetry({
      error,
      nextAttempt: 2,
      delayMs: 475_200_000,
      curve: "quota",
      elapsedMs: 0,
      policy: { clock },
      diagnostics: createDiagnostics({
        emit: (e) => {
          lines.push(e.message)
        },
      }),
    })
    const line = lines.find((l) => l.includes("waiting for quota reset")) ?? ""
    expect(line).toContain("after 5d 12h")
    expect(line).not.toContain("475200.0s")
    expect(line).toMatch(/\(reset at \d{2}:\d{2}\)/)
  })
})

describe("waitForCompactQuota heartbeat", () => {
  it("reports the wait one time, then a heartbeat every 30 s, and ends at the reset", async () => {
    const clock = fakeClock()
    const resetAt = clock.now() + 7_200_000
    const statuses: StatusFields[] = []
    await waitForCompactQuota(resetAt, "rate_limit_error", {
      now: clock.now,
      sleep: clock.sleep,
      note: () => {},
      onStatus: (f) => statuses.push(f),
    })
    expect(statuses[0]).toEqual({
      phase: "waiting_for_quota",
      nextDelayMs: 7_200_000,
      resetAt,
      cause: "rate_limit_error",
    })
    expect(statuses.filter((s) => s.heartbeat === true)).toHaveLength(239)
    expect(clock.now()).toBe(resetAt)
  })

  it("with no status sink keeps the plain wait", async () => {
    const clock = fakeClock()
    const resetAt = clock.now() + 120_000
    await waitForCompactQuota(resetAt, "rate_limit_error", {
      now: clock.now,
      sleep: clock.sleep,
      note: () => {},
    })
    expect(clock.sleeps).toEqual([60_000, 60_000])
  })
})

describe("systemInterval (the real timer of the idle beat)", () => {
  it("ticks again and again, a throwing tick does not end it, and stop ends it", async () => {
    let ticks = 0
    const stop = systemInterval(5, () => {
      ticks++
      if (ticks === 1) throw new Error("tick is broken")
    })
    await new Promise((resolve) => AbortSignal.timeout(60).addEventListener("abort", resolve))
    stop()
    const atStop = ticks
    expect(atStop).toBeGreaterThanOrEqual(3)
    await new Promise((resolve) => AbortSignal.timeout(40).addEventListener("abort", resolve))
    expect(ticks).toBe(atStop)
    stop()
  })
})
