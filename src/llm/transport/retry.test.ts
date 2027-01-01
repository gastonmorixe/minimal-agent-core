/**
 * Tests for the provider-neutral retry coordinator.
 *
 * Mirrors the legacy `client.stream-watchdog.test.ts` retry coverage but
 * against a generic attempt factory: first-try success, retry-on-tagged-
 * error with recovery + visible stall marker + `api.retry*` diag, untagged
 * propagation, and signal-abort stopping the loop. `Math.random` is pinned
 * to 0 so the jittered backoff is instant.
 *
 * @module llm/transport/retry.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  getDiagnosticBus,
  type LogEvent,
  resetDiagnosticBus,
  Severity,
} from "../../bus/diagnostic-bus.ts"

import { withRetry } from "./retry.ts"
import { MAX_UNKNOWN_PROVIDER_CODE_RETRIES, type RetryClock } from "./retry-policy.ts"
import type { StreamedResponse } from "./types.ts"

/** A clock that records every sleep and never waits. */
const INSTANT_CLOCK: RetryClock = { now: () => 0, sleep: async () => {} }

function resp(text: string): StreamedResponse {
  return { blocks: [{ type: "text", text }], text, stopReason: "end_turn" }
}

function tagged(type: string): Error {
  return Object.assign(new Error(type), { streamErrorType: type })
}

function collectDiag(): { events: LogEvent[]; dispose: () => void } {
  const events: LogEvent[] = []
  const dispose = getDiagnosticBus().on("*", (e) => {
    events.push(e)
  })
  return { events, dispose }
}

async function drain(
  gen: AsyncGenerator<string, StreamedResponse, undefined>,
): Promise<{ yields: string[]; result: StreamedResponse }> {
  const yields: string[] = []
  let r: IteratorResult<string, StreamedResponse>
  // biome-ignore lint/suspicious/noAssignInExpressions: drain pattern
  while (!(r = await gen.next()).done) yields.push(r.value)
  return { yields, result: r.value }
}

describe("withRetry", () => {
  beforeEach(() => resetDiagnosticBus())
  afterEach(() => resetDiagnosticBus())

  it("returns the attempt result on first success with no retry diag", async () => {
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { yields, result } = await drain(
        withRetry(async function* () {
          calls++
          yield "hi"
          return resp("hi")
        }),
      )
      expect(yields).toEqual(["hi"])
      expect(result.text).toBe("hi")
    } finally {
      dispose()
    }
    expect(calls).toBe(1)
    expect(events.some((e) => e.source === "api.retry")).toBe(false)
    expect(events.some((e) => e.source === "api.retry-success")).toBe(false)
  })

  it("retries a tagged stream error, emits the retry diag (no marker text), and recovers", async () => {
    const origRandom = Math.random
    Math.random = () => 0 // backoff → 0ms
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { yields, result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            yield "partial"
            throw tagged("stream_idle")
          }
          yield "fresh"
          return resp("fresh")
        }),
      )
      const joined = yields.join("")
      expect(joined).toBe("partialfresh")
      expect(result.text).toBe("fresh")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("stream_idle")
    expect(retry?.structuredData?.attempt).toBe(2)
    expect(retry?.structuredData?.curve).toBe("fast")
    const success = events.find((e) => e.source === "api.retry-success")
    expect(success?.structuredData?.retries).toBe(1)
    // Recovery is a Notice so the TUI footer can clear the stall warn slot.
    expect(success?.severity).toBe(Severity.Notice)
  })

  it("uses the SLOW curve for rate_limit_error", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) throw tagged("rate_limit_error")
          yield "ok"
          return resp("ok")
        }),
      )
    } finally {
      Math.random = origRandom
      dispose()
    }
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("rate_limit_error")
    expect(retry?.structuredData?.curve).toBe("slow")
  })

  it("gives empty stream_closed_without_terminal exactly one short pre-effect retry (not slow curve)", async () => {
    const origRandom = Math.random
    Math.random = () => 0 // delay → 0ms
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            throw Object.assign(new Error("truncated"), {
              streamErrorType: "stream_closed_without_terminal",
              attemptProgress: { sawReasoning: false, sawText: false, completedToolCalls: 0 },
            })
          }
          yield "ok"
          return resp("ok")
        }),
      )
      expect(result.text).toBe("ok")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("stream_closed_without_terminal")
    expect(retry?.structuredData?.curve).toBe("terminal-less-empty")
    expect(retry?.structuredData?.curve).not.toBe("slow")
  })

  it("does not invoke makeAttempt again after terminal-less close with completed tools", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    let caught: Error | undefined
    try {
      await drain(
        withRetry(async function* () {
          calls++
          throw Object.assign(new Error("truncated after tools"), {
            streamErrorType: "stream_closed_without_terminal",
            attemptProgress: {
              sawReasoning: true,
              sawText: false,
              completedToolCalls: 1,
              lastEventType: "stream_error",
            },
          })
          // biome-ignore lint/correctness/useYield: throw-only attempt
          // oxlint-disable-next-line no-unreachable
          yield ""
        }),
      )
    } catch (e) {
      caught = e as Error
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(1)
    expect(caught?.message).toContain("truncated after tools")
    expect(events.some((e) => e.source === "api.retry")).toBe(false)
    expect(events.some((e) => e.source === "api.retry-terminal-less-stop")).toBe(true)
  })

  it("keeps retrying empty terminal-less forever until success (never-give-up)", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls < 5) {
            throw Object.assign(new Error(`termless empty ${calls}`), {
              streamErrorType: "stream_closed_without_terminal",
              attemptProgress: { sawReasoning: false, sawText: false, completedToolCalls: 0 },
            })
          }
          yield "ok"
          return resp("ok")
        }),
      )
      expect(result.text).toBe("ok")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(5)
    // 4 warn retries + 1 recovery Notice on the same source after success.
    expect(
      events.filter((e) => e.source === "api.retry" && e.severity === Severity.Warning).length,
    ).toBe(4)
    expect(events.some((e) => e.source === "api.retry-terminal-less-stop")).toBe(false)
    expect(events.some((e) => e.source === "api.retry-success")).toBe(true)
  })

  it("retries reasoning-only terminal-less on midstream curve until recovery (never failTurn)", async () => {
    // Regression for 37b74c04: saw-reasoning + 0 tools used to hard-fail after
    // one near-zero retry. Never-give-up + midstream floor must allow recovery.
    const origRandom = Math.random
    Math.random = () => 0 // still non-zero floor on midstream delay
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls <= 3) {
            throw Object.assign(new Error(`termless reasoning ${calls}`), {
              streamErrorType: "stream_closed_without_terminal",
              attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
            })
          }
          yield "recovered"
          return resp("recovered")
        }),
      )
      expect(result.text).toBe("recovered")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(4)
    const retries = events.filter(
      (e) => e.source === "api.retry" && e.severity === Severity.Warning,
    )
    expect(retries.length).toBe(3)
    for (const r of retries) {
      expect(r.structuredData?.curve).toBe("terminal-less-midstream")
      expect(r.structuredData?.curve).not.toBe("slow")
      expect(Number(r.structuredData?.["delay-ms"])).toBeGreaterThanOrEqual(1000)
    }
    expect(events.some((e) => e.source === "api.retry-success")).toBe(true)
    expect(events.some((e) => e.source === "api.retry-terminal-less-stop")).toBe(false)
  }, 15_000)

  it("does not treat text-only terminal-less close as rate-limit slow curve", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            yield "partial text"
            throw Object.assign(new Error("truncated after text"), {
              streamErrorType: "stream_closed_without_terminal",
              attemptProgress: { sawReasoning: false, sawText: true, completedToolCalls: 0 },
            })
          }
          yield " recovered"
          return resp("partial text recovered")
        }),
      )
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.curve).toBe("terminal-less-midstream")
    expect(retry?.structuredData?.curve).not.toBe("slow")
  })

  it("stops midstream terminal-less only on AbortSignal (never-give-up otherwise)", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const ac = new AbortController()
    let calls = 0
    let caught: Error | undefined
    const stopAfter = 3
    try {
      await drain(
        withRetry(
          async function* () {
            calls++
            if (calls >= stopAfter) ac.abort()
            throw Object.assign(new Error(`termless mid ${calls}`), {
              streamErrorType: "stream_closed_without_terminal",
              attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
            })
            // biome-ignore lint/correctness/useYield: throw-only attempt
            // oxlint-disable-next-line no-unreachable
            yield ""
          },
          { signal: ac.signal },
        ),
      )
    } catch (e) {
      caught = e as Error
    } finally {
      Math.random = origRandom
    }
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(calls).toBeLessThanOrEqual(stopAfter + 1)
    expect(caught).toBeDefined()
  }, 15_000)

  it("retries rate_limit_error on the SLOW curve and recovers (does not stop the agent)", async () => {
    const origRandom = Math.random
    Math.random = () => 0 // backoff → 0ms so the test runs instantly
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) throw tagged("rate_limit_error")
          yield "back"
          return resp("back")
        }),
      )
      expect(result.text).toBe("back")
    } finally {
      Math.random = origRandom
      dispose()
    }
    // It recovered rather than propagating the rate-limit error.
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("rate_limit_error")
    expect(retry?.structuredData?.curve).toBe("slow")
    expect(events.some((e) => e.source === "api.retry-success")).toBe(true)
  })

  it("propagates not_found_error without retrying", async () => {
    const { events, dispose } = collectDiag()
    let calls = 0
    let caught = ""
    try {
      await drain(
        withRetry(async function* () {
          calls++
          throw tagged("not_found_error")
          // biome-ignore lint/correctness/useYield: throw-only attempt
          // oxlint-disable-next-line no-unreachable -- yield satisfies the generator type
          yield ""
        }),
      )
    } catch (e) {
      caught = (e as Error).message
    } finally {
      dispose()
    }

    expect(caught).toContain("not_found_error")
    expect(calls).toBe(1)
    expect(events.some((e) => e.source === "api.retry")).toBe(false)
  })

  it("retries an UNTAGGED connection-level failure (the 2026-06-01 connect-timeout hard stop)", async () => {
    // Regression: a bare `HTTP/2 connect timeout` thrown out of the transport
    // carries no streamErrorType, so the loop used to treat it as a genuine
    // bug and stop the agent. It must now be tagged `network_error` and
    // retried on the fast curve.
    const origRandom = Math.random
    Math.random = () => 0 // backoff → 0ms
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            // No streamErrorType — exactly what http2-transport throws.
            throw new Error("HTTP/2 connect timeout for https://api.example.com")
          }
          yield "back"
          return resp("back")
        }),
      )
      expect(result.text).toBe("back")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("network_error")
    expect(retry?.structuredData?.curve).toBe("fast")
    expect(events.some((e) => e.source === "api.retry-success")).toBe(true)
  })

  it("retries an UNTAGGED HTTP/2 stream abort (peer RST_STREAM)", async () => {
    // Regression: node:http2 `aborted` used to throw a plain
    // "HTTP/2 stream aborted" with no streamErrorType. The retry loop
    // treated that as a genuine bug and stopped the agent (Cursor bidi).
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            throw new Error("HTTP/2 stream aborted")
          }
          yield "back"
          return resp("back")
        }),
      )
      expect(result.text).toBe("back")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.["error-type"]).toBe("network_error")
    expect(retry?.structuredData?.curve).toBe("fast")
  })

  it("retries an errno-coded connection failure carried under a cause chain", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })
            throw Object.assign(new TypeError("fetch failed"), { cause })
          }
          yield "ok"
          return resp("ok")
        }),
      )
      expect(result.text).toBe("ok")
    } finally {
      Math.random = origRandom
    }
    expect(calls).toBe(2)
  })

  it("propagates an untagged error without retrying", async () => {
    let calls = 0
    let caught = ""
    try {
      await drain(
        withRetry(async function* () {
          calls++
          throw new Error("genuine bug (no streamErrorType)")
        }),
      )
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("genuine bug")
    expect(calls).toBe(1)
  })

  it("propagates a retryable:false error WITHOUT retrying, even when its tag is in a retryable set", async () => {
    // Regression for 2026-05-30 session 98105c24: a terminal billing failure
    // (insufficient_quota) reached the retry loop and spun for an hour. The
    // provider's explicit retryable:false verdict must win over the tag-based
    // classifier — here the error even carries `api_error` (a retryable tag),
    // yet must propagate on the first attempt.
    let calls = 0
    let caught = ""
    try {
      await drain(
        withRetry(async function* () {
          calls++
          throw Object.assign(new Error("out of quota"), {
            streamErrorType: "api_error",
            retryable: false,
          })
          // biome-ignore lint/correctness/useYield: throw-only attempt
          // oxlint-disable-next-line no-unreachable -- yield satisfies the generator type
          yield ""
        }),
      )
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("out of quota")
    expect(calls).toBe(1)
  })

  it("propagates stream_truncated WITHOUT retrying (model refusal must never freeze the agent)", async () => {
    // Regression for session ebe61ea2 (2026-06-19): a model refusal
    // (output "Blocked") with no finish_reason caused the server to close
    // the SSE stream without message_stop. The watchdog threw
    // `stream_truncated`, which was classified as retryable, causing
    // the agent to retry FOREVER with no cap — the session froze for
    // 7+ minutes until killed externally.
    //
    // `stream_truncated` is NOT a transient network failure: the server
    // made an intentional decision (content filter, refusal, early stop)
    // and retrying with the same prompt will produce the same result.
    // The error must propagate so the agent surfaces whatever partial
    // text was produced and moves on.
    let calls = 0
    let caught: Error | undefined
    const yields: string[] = []
    try {
      const gen = withRetry(async function* () {
        calls++
        if (calls === 1) {
          yield "Block"
          yield "ed"
          throw tagged("stream_truncated")
        }
        // Should never reach here
        yield "should-not-exist"
        return resp("should-not-exist")
      })
      let r: IteratorResult<string, StreamedResponse>
      // biome-ignore lint/suspicious/noAssignInExpressions: drain pattern
      while (!(r = await gen.next()).done) yields.push(r.value)
    } catch (e) {
      caught = e as Error
    }

    // The error propagated rather than being retried forever.
    expect(caught).toBeDefined()
    expect(caught?.message).toContain("stream_truncated")
    expect(calls).toBe(1) // never retried

    // The partial text that was yielded BEFORE the truncation is preserved.
    expect(yields.join("")).toBe("Blocked")
  })

  it("respects signal: an abort during backoff stops the loop", async () => {
    const ac = new AbortController()
    let calls = 0
    let caught: Error | undefined
    try {
      await drain(
        withRetry(
          async function* () {
            calls++
            ac.abort() // abort before the catch's backoff sleep
            throw tagged("overloaded_error")
          },
          { signal: ac.signal },
        ),
      )
    } catch (e) {
      caught = e as Error
    }
    expect(caught).toBeDefined()
    expect(caught?.name).toBe("AbortError")
    expect(calls).toBe(1) // never spun up a second attempt
  }, 10_000)

  it("uses pre-stream curve (≥2s floor) when stream_idle carries stallPhase=pre-stream", async () => {
    // MA-882492: multi-MB upload stalls must not thrash on the fast 200ms curve.
    const origRandom = Math.random
    Math.random = () => 0 // ideal → 0; floor must still be ≥2000
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            throw Object.assign(new Error("pre-stream idle"), {
              streamErrorType: "stream_idle",
              stallPhase: "pre-stream",
              stallSubPhase: "pre-headers",
            })
          }
          yield "ok"
          return resp("ok")
        }),
      )
      expect(result.text).toBe("ok")
    } finally {
      Math.random = origRandom
      dispose()
    }
    expect(calls).toBe(2)
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.curve).toBe("pre-stream")
    expect(retry?.structuredData?.phase).toBe("pre-stream")
    expect(Number(retry?.structuredData?.["delay-ms"])).toBeGreaterThanOrEqual(2000)
  }, 15_000)

  it("keeps fast curve for mid-stream stream_idle (stallPhase=mid-stream)", async () => {
    const origRandom = Math.random
    Math.random = () => 0
    const { events, dispose } = collectDiag()
    let calls = 0
    try {
      await drain(
        withRetry(async function* () {
          calls++
          if (calls === 1) {
            throw Object.assign(new Error("mid idle"), {
              streamErrorType: "stream_idle",
              stallPhase: "mid-stream",
            })
          }
          yield "ok"
          return resp("ok")
        }),
      )
    } finally {
      Math.random = origRandom
      dispose()
    }
    const retry = events.find((e) => e.source === "api.retry")
    expect(retry?.structuredData?.curve).toBe("fast")
    expect(retry?.structuredData?.phase).toBe("mid-stream")
  })

  it("stops an unknown provider code at the limit, with a message that names the code (todo 004)", async () => {
    // A provider error after the provider ran, with a code core does not know
    // (for example content_policy_violation in a 200 stream). Each repeat can
    // be a billed call: the loop must stop, not send the same body forever.
    const { events, dispose } = collectDiag()
    let calls = 0
    let caught: (Error & { code?: string }) | undefined
    try {
      await drain(
        withRetry(
          async function* () {
            calls++
            throw Object.assign(new Error("Delta proxy stream error content_policy_violation"), {
              errorClass: "transient",
              streamErrorType: "stream_closed_without_terminal",
              unknownProviderCode: "content_policy_violation",
              attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 },
            })
            // biome-ignore lint/correctness/useYield: throw-only attempt
            // oxlint-disable-next-line no-unreachable -- yield satisfies the generator type
            yield ""
          },
          { clock: INSTANT_CLOCK },
        ),
      )
    } catch (e) {
      caught = e as Error & { code?: string }
    } finally {
      dispose()
    }
    // 1 first attempt + MAX_UNKNOWN_PROVIDER_CODE_RETRIES retries, then stop.
    expect(calls).toBe(MAX_UNKNOWN_PROVIDER_CODE_RETRIES + 1)
    expect(caught?.message).toContain("content_policy_violation")
    expect(caught?.message).toContain(`after ${MAX_UNKNOWN_PROVIDER_CODE_RETRIES} retries`)
    expect(caught?.code).toBe("content_policy_violation")
    expect(events.some((e) => e.source === "api.retry-unknown-code-stop")).toBe(true)
  })

  it("throws a stream guard error with no retry: a side call has no turn note", async () => {
    for (const tag of ["output_runaway", "tool_args_runaway"]) {
      let calls = 0
      const run = drain(
        withRetry(
          async function* () {
            calls++
            yield "again"
            throw tagged(tag)
          },
          { clock: INSTANT_CLOCK },
        ),
      )
      await expect(run).rejects.toThrow(tag)
      expect(calls).toBe(1)
    }
  })

  it("waits at least 2 s between 300 sends with Retry-After 0, with no count limit", async () => {
    let now = 0
    const clock: RetryClock = {
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    }
    const sentAt: number[] = []
    const { result } = await drain(
      withRetry(
        async function* () {
          sentAt.push(now)
          if (sentAt.length <= 300) {
            throw Object.assign(tagged("rate_limit_error"), { retryAfterMs: 0 })
          }
          yield "ok"
          return resp("ok")
        },
        { clock },
      ),
    )
    expect(result.text).toBe("ok")
    expect(sentAt).toHaveLength(301)
    const gaps = sentAt.slice(1).map((t, i) => t - (sentAt[i] ?? 0))
    expect(Math.min(...gaps)).toBe(2_000)
  })

  it("keeps the unlimited retry for a known transient fault (todo 004)", async () => {
    // Same shape, but the tag is a known transient: 40 failures still retry
    // and the 41st attempt succeeds. No limit applies.
    const origRandom = Math.random
    Math.random = () => 0
    let calls = 0
    try {
      const { result } = await drain(
        withRetry(async function* () {
          calls++
          if (calls <= 40) {
            throw Object.assign(new Error("overloaded"), {
              errorClass: "transient",
              streamErrorType: "overloaded_error",
            })
          }
          yield "ok"
          return resp("ok")
        }),
      )
      expect(result.text).toBe("ok")
    } finally {
      Math.random = origRandom
    }
    expect(calls).toBe(41)
  })
})
