/**
 * SPEC-FLEET-8: a long wait reports the time left every 30 s, so a watcher
 * (the sub-agent supervisor) sees a live process. Fake clocks only: no test
 * really waits.
 *
 * @module llm/transport/status-heartbeat.test
 */

import { join } from "node:path"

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

/**
 * The warnings of quota waits that start at one fixed time, from a child
 * process with a fixed time zone. Bun keeps a change of `process.env.TZ` for
 * the test files that run later, so this process does not change it.
 */
function quotaWarnings(
  tz: string,
  waits: { delayMs: number; reset: boolean; resetAt?: number }[],
): string[] {
  const src = (p: string): string => JSON.stringify(join(import.meta.dir, p))
  const script = `
import { createDiagnostics } from ${src("../../diagnostics/hub.ts")}
import { waitBeforeRetry } from ${src("./retry.ts")}
for (const { delayMs, reset, resetAt } of ${JSON.stringify(waits)}) {
  const start = Date.UTC(2026, 11, 20, 4, 30)
  let now = start
  const clock = { now: () => now, sleep: async (ms) => { now += ms } }
  await waitBeforeRetry({
    error: {
      errorClass: "recoverable", recovery: "wait_for_quota", cause: "rate_limit_error",
      error: new Error("quota"), ...(reset ? { resetAt: resetAt ?? start + delayMs } : {}),
    },
    nextAttempt: 2, delayMs, curve: "quota", elapsedMs: 0, policy: { clock },
    diagnostics: createDiagnostics({ emit: (e) => console.log(e.message) }),
  })
}`
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, TZ: tz },
    stderr: "inherit",
  })
  return child.stdout.toString().trim().split("\n")
}

describe("waitBeforeRetry quota warning text (todo 029)", () => {
  const MINUTE = { delayMs: 60_000, reset: true }
  const FIVE_DAYS = { delayMs: 475_200_000, reset: true }
  const line = (after: string): string =>
    `rate_limit_error: waiting for quota reset, attempt 2 after ${after}, 0ms elapsed`

  it("gives the time of a reset today, and also the date of a later reset", () => {
    // 04:30 UTC is 23:30 of the day before in New York.
    expect(quotaWarnings("America/New_York", [MINUTE, FIVE_DAYS])).toEqual([
      line("1m 0s (reset at 23:31)"),
      line("5d 12h (reset at Fri 25 Dec 11:30)"),
    ])
  })

  it("gives the date of a short wait that ends after local midnight", () => {
    const hour = { delayMs: 3_600_000, reset: true }
    expect(quotaWarnings("America/New_York", [hour])).toEqual([
      line("1h 0m (reset at Sun 20 Dec 00:30)"),
    ])
    expect(quotaWarnings("UTC", [hour])).toEqual([line("1h 0m (reset at 05:30)")])
  })

  it("gives only the length of a wait with no reset time", () => {
    const waits = [
      { delayMs: 1_500, reset: false },
      { delayMs: 475_200_000, reset: false },
    ]
    expect(quotaWarnings("UTC", waits)).toEqual([line("1.5s"), line("5d 12h")])
  })

  it("gives only the length of the wait when the reset time is outside the Date range", () => {
    const bad = { delayMs: 60_000, reset: true, resetAt: 9e15 }
    expect(quotaWarnings("UTC", [bad])).toEqual([line("1m 0s")])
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
