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
  MAX_UNKNOWN_PROVIDER_CODE_RETRIES,
  MIN_SERVER_WAIT_MS,
  OUTPUT_RUNAWAY_TAG,
  retryDelayMs,
  sliceSleep,
  TOOL_ARGS_RUNAWAY_TAG,
  unknownProviderCodeStopMessage,
} from "./retry-policy.ts"

describe("the wait after a reply that closed with no answer", () => {
  /** The three waits of an error with these fields, at one jitter value. */
  const waits = (fields: object, jitter: number, ceilingMs?: number) => {
    const c = classifyError(Object.assign(new Error("x"), fields))
    if (!c) throw new Error("no class")
    const opts = { random: () => jitter, ...(ceilingMs ? { ceilingMs } : {}) }
    return [1, 2, 3].map((attempt) => retryDelayMs(c, attempt, opts).delayMs)
  }
  const closed = (unknownProviderCode?: string, sawReasoning = false) => ({
    streamErrorType: "stream_closed_without_terminal",
    attemptProgress: { sawReasoning, sawText: false, completedToolCalls: 0 },
    ...(unknownProviderCode ? { code: unknownProviderCode, unknownProviderCode } : {}),
  })
  const MIN = MIN_SERVER_WAIT_MS

  for (const code of ["no_answer", "unfinished_tool_call"]) {
    it(`${code}: 2, 4 and 8 s, also in thinking and with each jitter`, () => {
      for (const jitter of [0, 0.5, 0.999]) {
        expect(waits(closed(code), jitter)).toEqual([MIN, 2 * MIN, 4 * MIN])
        expect(waits(closed(code, true), jitter)).toEqual([MIN, 2 * MIN, 4 * MIN])
      }
    })
  }

  it("a low ceiling stops the growth, and does not lower the minimum", () => {
    expect(waits(closed("no_answer"), 0.5, 3000)).toEqual([2000, 3000, 3000])
    expect(waits(closed("no_answer"), 0.5, 100)).toEqual([2000, 2000, 2000])
  })

  it("a longer Retry-After wins", () => {
    expect(waits({ ...closed("no_answer"), retryAfterMs: 30_000 }, 0.5)).toEqual([
      30_000, 30_000, 30_000,
    ])
  })

  for (const [name, fields, expected] of [
    ["a cut with no code", closed(), [100, 225, 425]],
    ["a cut in thinking with no code", closed(undefined, true), [1500, 2500, 4500]],
    ["an unknown code of a server", closed("content_policy_violation", true), [1500, 2500, 4500]],
    ["a reset", { streamErrorType: "network_error" }, [100, 200, 400]],
    ["a stall", { streamErrorType: "stream_idle" }, [100, 200, 400]],
    ["a timeout", { streamErrorType: "attempt_too_long" }, [100, 200, 400]],
    ["a server error", { streamErrorType: "api_error" }, [100, 200, 400]],
    ["an overload", { streamErrorType: "overloaded_error" }, [100, 200, 400]],
    ["a rate limit", { streamErrorType: "rate_limit_error" }, [15_000, 30_000, 30_000]],
  ] as const) {
    it(`${name} keeps its waits`, () => {
      expect(waits(fields, 0.5)).toEqual([...expected])
    })
  }
})

describe("unknownProviderCodeStopMessage", () => {
  const stopped = `Stopped after ${MAX_UNKNOWN_PROVIDER_CODE_RETRIES} retries: `

  it("says how the reply closed, for a code that no server sent", () => {
    expect(unknownProviderCodeStopMessage("no_answer")).toBe(
      `${stopped}the server closed the stream with no answer.`,
    )
    expect(unknownProviderCodeStopMessage("unfinished_tool_call")).toBe(
      `${stopped}the reply ended before a tool call was complete.`,
    )
  })

  it("names any other code", () => {
    expect(unknownProviderCodeStopMessage("new_code")).toBe(
      `${stopped}the provider error code "new_code" is not a known transient fault.`,
    )
  })
})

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

  it("raises a Retry-After below 2 s to the 2 s minimum, on each attempt", () => {
    for (const retryAfterMs of [0, 1, 500]) {
      for (const attempt of [1, 50]) {
        expect(retryDelayMs(transient("rate_limit_error", { retryAfterMs }), attempt)).toEqual({
          delayMs: 2_000,
          curve: "retry-after",
        })
      }
    }
  })

  it("keeps a Retry-After of 2 s or more exact", () => {
    for (const retryAfterMs of [2_000, 4_321, 120_000]) {
      for (const attempt of [1, 50]) {
        const c = transient("rate_limit_error", { retryAfterMs })
        expect(retryDelayMs(c, attempt).delayMs).toBe(retryAfterMs)
      }
    }
  })

  it("a ceiling below 2 s never lowers the 2 s minimum and never shortens Retry-After", () => {
    for (const ceilingMs of [5, 300]) {
      const delay = (retryAfterMs: number) =>
        retryDelayMs(transient("rate_limit_error", { retryAfterMs }), 1, { ceilingMs }).delayMs
      expect(delay(0)).toBe(2_000)
      expect(delay(1_000)).toBe(2_000)
      expect(delay(7_000)).toBe(7_000)
    }
  })

  it("a ceiling below 2 s never lowers the pre-stream floor", () => {
    const pre = transient("stream_idle", { stallPhase: "pre-stream" })
    for (const ceilingMs of [5, 300]) {
      for (const random of [() => 0, () => 0.999999]) {
        const { delayMs, curve } = retryDelayMs(pre, 1, { random, ceilingMs })
        expect(curve).toBe("pre-stream")
        expect(delayMs).toBeGreaterThanOrEqual(2_000)
      }
    }
  })

  for (const ceilingMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`ignores the invalid ceiling ${ceilingMs} and uses the default`, () => {
      const errors = [
        transient("overloaded_error"),
        transient("rate_limit_error"),
        transient("stream_idle", { stallPhase: "pre-stream" }),
        transient("stream_closed_without_terminal"),
        transient("stream_closed_without_terminal", {
          progress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
        }),
      ]
      const random = () => 0.5
      for (const c of errors) {
        for (const attempt of [1, 50]) {
          expect(retryDelayMs(c, attempt, { random, ceilingMs })).toEqual(
            retryDelayMs(c, attempt, { random }),
          )
        }
      }
    })
  }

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
