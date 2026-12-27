/**
 * Tests for the pure retry policy: error classes and retry delays.
 *
 * @module llm/transport/retry-policy.test
 */

import { describe, expect, it } from "bun:test"

import {
  classifyError,
  DEFAULT_RETRY_CEILING_MS,
  LONG_RETRY_AFTER_MS,
  MAX_SLEEP_SLICE_MS,
  OUTPUT_RUNAWAY_TAG,
  retryDelayMs,
  sliceSleep,
  TOOL_ARGS_RUNAWAY_TAG,
} from "./retry-policy.ts"

describe("sliceSleep", () => {
  it("waits a long time as short timers, never one long timer", async () => {
    let now = 0
    const timers: number[] = []
    const sleep = async (ms: number) => {
      timers.push(ms)
      now += ms
    }
    await sliceSleep(475_774_000, undefined, { now: () => now, sleep })
    expect(now).toBe(475_774_000)
    expect(Math.max(...timers)).toBe(MAX_SLEEP_SLICE_MS)
  })

  it("keeps a short wait as one timer, and stops on an abort", async () => {
    const timers: number[] = []
    let now = 0
    await sliceSleep(30_000, undefined, {
      now: () => now,
      sleep: async (ms) => {
        timers.push(ms)
        now += ms
      },
    })
    expect(timers).toEqual([30_000])
    const ac = new AbortController()
    ac.abort()
    await expect(sliceSleep(475_774_000, ac.signal)).rejects.toBeDefined()
  })
})

describe("classifyError", () => {
  it("reads the class an adapter stamped on the error", () => {
    const err = Object.assign(new Error("x"), {
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: 123,
    })
    expect(classifyError(err)).toMatchObject({
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: 123,
      cause: "recoverable",
    })
  })

  it("lets the stamped class win over the older retry fields", () => {
    const err = Object.assign(new Error("x"), {
      errorClass: "permanent",
      streamErrorType: "overloaded_error",
    })
    expect(classifyError(err)?.errorClass).toBe("permanent")
  })

  it("derives the class from older tags when no class is stamped", () => {
    const tag = (streamErrorType: string) => Object.assign(new Error("x"), { streamErrorType })
    expect(classifyError(tag("rate_limit_error"))).toMatchObject({
      errorClass: "transient",
      cause: "rate_limit_error",
    })
    expect(classifyError(Object.assign(tag("api_error"), { retryable: false }))?.errorClass).toBe(
      "permanent",
    )
    expect(classifyError(new Error("HTTP/2 connect timeout"))?.cause).toBe("network_error")
    // A refusal-like truncation and an untagged bug have no class.
    expect(classifyError(tag("stream_truncated"))).toBeUndefined()
    expect(classifyError(new Error("genuine bug"))).toBeUndefined()
  })

  it("never resends after complete tool calls (terminal-less close is permanent)", () => {
    const err = Object.assign(new Error("closed"), {
      streamErrorType: "stream_closed_without_terminal",
      attemptProgress: { sawReasoning: false, sawText: false, completedToolCalls: 1 },
    })
    expect(classifyError(err)?.errorClass).toBe("permanent")
  })

  it("turns a rate limit with a long Retry-After into a quota wait", () => {
    const rateLimit = (retryAfterMs: number) =>
      Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
        retryAfterMs,
      })
    const now = 1_000_000
    // 475 774 s (5.5 days, session 704531a6): a visible quota wait, not a sleep.
    expect(classifyError(rateLimit(475_774_000), now)).toMatchObject({
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: now + 475_774_000,
      resetSource: "retry-after",
      cause: "rate_limit_error",
    })
    // At or under the cap: the fast path does not change.
    for (const ms of [30_000, LONG_RETRY_AFTER_MS]) {
      const c = classifyError(rateLimit(ms), now)
      expect(c).toMatchObject({ errorClass: "transient", retryAfterMs: ms })
      expect(c?.recovery).toBeUndefined()
      expect(c?.resetAt).toBeUndefined()
    }
  })

  it("m3: turns a 5xx with a long Retry-After into a quota wait too", () => {
    const overloaded = (retryAfterMs: number) =>
      Object.assign(new Error("503"), {
        errorClass: "transient",
        streamErrorType: "overloaded_error",
        retryAfterMs,
      })
    const now = 1_000_000
    // A multi-day 503 is a visible wait with a reset time, not a blind sleep.
    expect(classifyError(overloaded(475_774_000), now)).toMatchObject({
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: now + 475_774_000,
      resetSource: "retry-after",
      cause: "overloaded_error",
    })
    // A short one stays a plain retry.
    expect(classifyError(overloaded(LONG_RETRY_AFTER_MS), now)).toMatchObject({
      errorClass: "transient",
      retryAfterMs: LONG_RETRY_AFTER_MS,
    })
    // A permanent error with a long Retry-After is not promoted.
    const permanent = Object.assign(new Error("400"), {
      errorClass: "permanent",
      retryAfterMs: 475_774_000,
    })
    expect(classifyError(permanent, now)?.errorClass).toBe("permanent")
  })

  it("treats a recoverable error with no known action as transient", () => {
    const err = Object.assign(new Error("x"), { errorClass: "recoverable", recovery: "pray" })
    expect(classifyError(err)?.errorClass).toBe("transient")
  })

  it("returns undefined for a user abort", () => {
    expect(classifyError(Object.assign(new Error("a"), { name: "AbortError" }))).toBeUndefined()
  })
})

describe("retryDelayMs", () => {
  const transient = (cause: string, extra: object = {}) => ({
    errorClass: "transient" as const,
    cause,
    error: null,
    ...extra,
  })

  it("lets Retry-After win over backoff", () => {
    const c = transient("rate_limit_error", { retryAfterMs: 4_321 })
    expect(retryDelayMs(c, 1, { random: () => 0.9 })).toEqual({
      delayMs: 4_321,
      curve: "retry-after",
    })
    // Retry-After is the server's call: the backoff ceiling does not shorten it.
    expect(retryDelayMs(transient("x", { retryAfterMs: 120_000 }), 1).delayMs).toBe(120_000)
  })

  it("grows with full jitter and holds at the ceiling (default 60 s)", () => {
    const max = () => 0.999999
    expect(retryDelayMs(transient("overloaded_error"), 1, { random: max }).delayMs).toBe(199)
    expect(retryDelayMs(transient("overloaded_error"), 40, { random: max }).delayMs).toBe(
      DEFAULT_RETRY_CEILING_MS - 1,
    )
    expect(retryDelayMs(transient("overloaded_error"), 3, { random: () => 0 }).delayMs).toBe(0)
    expect(
      retryDelayMs(transient("rate_limit_error"), 9, { random: max, ceilingMs: 5_000 }).delayMs,
    ).toBe(4_999)
  })

  it("keeps the 2 s floor for pre-stream stalls and the terminal-less curves", () => {
    const pre = transient("stream_idle", { stallPhase: "pre-stream" })
    expect(retryDelayMs(pre, 1, { random: () => 0 })).toEqual({
      delayMs: 2_000,
      curve: "pre-stream",
    })
    const mid = transient("stream_closed_without_terminal", {
      progress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
    })
    const d = retryDelayMs(mid, 1, { random: () => 0 })
    expect(d.curve).toBe("terminal-less-midstream")
    expect(d.delayMs).toBeGreaterThanOrEqual(1_000)
  })
})

describe("output_runaway", () => {
  it("the tag alone is transient, with the tag as the cause", () => {
    const err = Object.assign(new Error("runaway"), { streamErrorType: OUTPUT_RUNAWAY_TAG })
    expect(classifyError(err)).toMatchObject({ errorClass: "transient", cause: "output_runaway" })
  })
})

describe("tool_args_runaway (SPEC phase 2, D4)", () => {
  it("exports the tag", () => {
    expect(TOOL_ARGS_RUNAWAY_TAG).toBe("tool_args_runaway")
  })

  it("the tag alone is transient, with the tag as the cause", () => {
    const err = Object.assign(new Error("runaway"), { streamErrorType: TOOL_ARGS_RUNAWAY_TAG })
    expect(classifyError(err)).toMatchObject({
      errorClass: "transient",
      cause: "tool_args_runaway",
    })
  })

  it("is never permanent by itself, also after complete tool calls", () => {
    const err = Object.assign(new Error("runaway"), {
      streamErrorType: TOOL_ARGS_RUNAWAY_TAG,
      errorClass: "transient",
      attemptProgress: { sawReasoning: false, sawText: false, completedToolCalls: 2 },
    })
    expect(classifyError(err)?.errorClass).toBe("transient")
  })
})
