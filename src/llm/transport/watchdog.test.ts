/**
 * Tests for the provider-neutral stream watchdog.
 *
 * Mirrors the legacy `client.stream-watchdog.test.ts` coverage but at the
 * canonical-event layer: idle, hard-timeout, truncation, clean pass-through,
 * and upstream-cancel propagation. Timeouts use the real 1s tick, so the
 * timing tests take ~1s each (same as the legacy suite).
 *
 * @module llm/transport/watchdog.test
 */

import { getEventListeners } from "node:events"

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../canonical-events.ts"

import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  isPostStopClose,
  PostStopCloseError,
  type StallInfo,
  TimeLimitError,
  type WatchdogError,
  type WatchdogPhaseControl,
  withStreamWatchdog,
} from "./watchdog.ts"

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" })
}

/**
 * Build a canonical attempt factory. Emits `events`, then either closes
 * cleanly or (when `stall`) waits for the watchdog's abort and throws an
 * AbortError the way a real transport tears down on signal.
 */
function attempt(
  events: CanonicalEvent[],
  opts: { stall?: boolean } = {},
): (signal: AbortSignal) => AsyncIterable<CanonicalEvent> {
  return async function* (signal: AbortSignal) {
    for (const ev of events) yield ev
    if (opts.stall) {
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) return reject(abortError())
        signal.addEventListener("abort", () => reject(abortError()), { once: true })
      })
    }
  }
}

const START: CanonicalEvent = {
  type: "message_start",
  messageId: "m",
  modelId: "test-model-large",
  initialUsage: { inputTokens: 1, outputTokens: 0 },
}

async function collect(it: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = []
  for await (const ev of it) out.push(ev)
  return out
}

describe("withStreamWatchdog", () => {
  it("passes events through unchanged when message_stop arrives", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "hi" },
      { type: "text_stop", index: 0 },
      { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "message_stop" },
    ]
    const got = await collect(withStreamWatchdog(attempt(events)))
    expect(got).toEqual(events)
  })

  it("throws stream_idle when no event arrives within streamIdleTimeoutMs", async () => {
    let stall: { reason: string } | undefined
    const run = withStreamWatchdog(attempt([START], { stall: true }), {
      streamIdleTimeoutMs: 50,
      attemptHardTimeoutMs: 30_000,
      onStall: (i) => {
        stall = i
      },
    })
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(stall?.reason).toBe("stream_idle")
  }, 10_000)

  it("throws attempt_too_long when elapsed exceeds attemptHardTimeoutMs (idle high)", async () => {
    const run = withStreamWatchdog(attempt([START], { stall: true }), {
      streamIdleTimeoutMs: 30_000,
      attemptHardTimeoutMs: 50,
    })
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("attempt_too_long")
  }, 10_000)

  it("throws stream_truncated when the body closes without message_stop", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "partial" },
      // no text_stop, no message_delta, no message_stop
    ]
    let caught: WatchdogError | undefined
    try {
      await collect(withStreamWatchdog(attempt(events)))
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_truncated")
  })

  it("propagates an upstream cancel as AbortError (not a stall tag)", async () => {
    const ac = new AbortController()
    const run = withStreamWatchdog(attempt([START], { stall: true }), {
      signal: ac.signal,
      streamIdleTimeoutMs: 30_000,
      attemptHardTimeoutMs: 30_000,
    })
    queueMicrotask(() => ac.abort())
    let caught: Error | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as Error
    }
    expect(caught?.name).toBe("AbortError")
    expect((caught as WatchdogError).streamErrorType).toBeUndefined()
  }, 10_000)

  it("uses the longer thinking idle budget while a thinking block is open", async () => {
    // Open thinking + stall: ordinary idle=80ms must NOT fire; thinking idle=1500ms should.
    // Hard timeout high so only idle can trip.
    const thinkingOpen: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "thinking_delta", index: 0, text: "still working" },
    ]
    let stall: { reason: string; idleMs: number } | undefined
    const run = withStreamWatchdog(attempt(thinkingOpen, { stall: true }), {
      streamIdleTimeoutMs: 80,
      silentBlockIdleTimeoutMs: 1500,
      attemptHardTimeoutMs: 30_000,
      onStall: (i) => {
        stall = i
      },
    })
    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    const elapsed = Date.now() - t0
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(stall?.reason).toBe("stream_idle")
    // Must have waited past the ordinary 80ms budget (with 1s tick + margin).
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    // And not have used a multi-minute default — we set thinking idle to 1.5s.
    expect(elapsed).toBeLessThan(5000)
  }, 15_000)

  it("uses the longer silent-block budget while a tool_use input is open", async () => {
    // a8f44b2f attempt 78: a 133 KB Write input was silent 17.4s before its
    // JSON burst. Ordinary idle=80ms must NOT fire while the tool block is open.
    const toolOpen: CanonicalEvent[] = [
      START,
      { type: "tool_use_start", index: 0, id: "t1", name: "Write" },
      { type: "tool_use_input_delta", index: 0, partialJson: "{" },
    ]
    const run = withStreamWatchdog(attempt(toolOpen, { stall: true }), {
      streamIdleTimeoutMs: 80,
      silentBlockIdleTimeoutMs: 1500,
      attemptHardTimeoutMs: 30_000,
    })
    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    const elapsed = Date.now() - t0
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    expect(elapsed).toBeLessThan(5000)
  }, 15_000)

  it("reports block state and the idle budget in force after each event", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "ping" },
      { type: "thinking_stop", index: 0 },
      { type: "tool_use_start", index: 1, id: "t1", name: "Edit" },
      { type: "tool_use_stop", index: 1 },
      { type: "message_delta", stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "message_stop" },
    ]
    const seen: Array<{ phase?: string; tool?: string; budget: number; changed: boolean }> = []
    await collect(
      withStreamWatchdog(attempt(events), {
        streamIdleTimeoutMs: 100,
        silentBlockIdleTimeoutMs: 900,
        onBlockState: (s, changed) =>
          seen.push({ phase: s.phase, tool: s.toolName, budget: s.idleBudgetMs, changed }),
      }),
    )
    expect(seen).toEqual([
      { phase: "stream", tool: undefined, budget: 100, changed: true },
      { phase: "thinking", tool: undefined, budget: 900, changed: true },
      { phase: "thinking", tool: undefined, budget: 900, changed: false },
      { phase: "stream", tool: undefined, budget: 100, changed: true },
      { phase: "tool-input", tool: "Edit", budget: 900, changed: true },
      { phase: "stream", tool: undefined, budget: 100, changed: true },
      { phase: "stream", tool: undefined, budget: 100, changed: false },
      { phase: "stream", tool: undefined, budget: 100, changed: false },
    ])
  })

  it("uses the keepalive silent-block budget after a ping inside a silent block", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "ping" },
      { type: "thinking_stop", index: 0 },
      { type: "tool_use_start", index: 1, id: "t1", name: "Edit" },
      { type: "tool_use_stop", index: 1 },
      { type: "message_delta", stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "message_stop" },
    ]
    const budgets: Array<{ phase?: string; budget: number }> = []
    await collect(
      withStreamWatchdog(attempt(events), {
        streamIdleTimeoutMs: 100,
        silentBlockIdleTimeoutMs: 900,
        keepaliveSilentBlockIdleTimeoutMs: 300,
        onBlockState: (st) => budgets.push({ phase: st.phase, budget: st.idleBudgetMs }),
      }),
    )
    expect(budgets.slice(1, 5)).toEqual([
      // No ping yet: the long budget.
      { phase: "thinking", budget: 900 },
      // An in-block ping proved a keepalive: the shorter budget, for the rest of the attempt.
      { phase: "thinking", budget: 300 },
      { phase: "stream", budget: 100 },
      { phase: "tool-input", budget: 300 },
    ])
  })

  it("ignores a ping outside a silent block (role-only first chunk)", async () => {
    // The OpenAI-Chat codec maps a role-only first chunk to a ping. That
    // proves no periodic keepalive, so a later silent block keeps 300 s.
    const events: CanonicalEvent[] = [
      START,
      { type: "ping" },
      { type: "tool_use_start", index: 0, id: "t1", name: "Write" },
      { type: "ping" },
      { type: "tool_use_stop", index: 0 },
      { type: "message_delta", stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "message_stop" },
    ]
    const budgets: Array<{ phase?: string; budget: number }> = []
    await collect(
      withStreamWatchdog(attempt(events), {
        streamIdleTimeoutMs: 30_000,
        silentBlockIdleTimeoutMs: 300_000,
        keepaliveSilentBlockIdleTimeoutMs: 90_000,
        onBlockState: (st) => budgets.push({ phase: st.phase, budget: st.idleBudgetMs }),
      }),
    )
    expect(budgets.slice(0, 5)).toEqual([
      { phase: "stream", budget: 30_000 },
      // Role-only ping at stream start: no keepalive proven.
      { phase: "stream", budget: 30_000 },
      { phase: "tool-input", budget: 300_000 },
      // A ping inside the open silent block: keepalive proven.
      { phase: "tool-input", budget: 90_000 },
      { phase: "stream", budget: 30_000 },
    ])
  })

  it("trips a silent block at the keepalive budget once pings stop", async () => {
    const pinged: CanonicalEvent[] = [START, { type: "thinking_start", index: 0 }, { type: "ping" }]
    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(attempt(pinged, { stall: true }), {
          streamIdleTimeoutMs: 50,
          silentBlockIdleTimeoutMs: 60_000,
          keepaliveSilentBlockIdleTimeoutMs: 50,
          attemptHardTimeoutMs: 120_000,
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("mid-stream")
    expect(Date.now() - t0).toBeLessThan(5000)
  }, 15_000)

  it("uses the 300 s default no-block budget when the caller gives none", async () => {
    // A provider that sends a tool call whole in one frame: no block is open
    // while the model builds a large tool argument. 40 s of that silence must
    // not trip: the budget in force is 300 s, not 30 s.
    const events: CanonicalEvent[] = [START, { type: "message_stop" }]
    const budgets: number[] = []
    await collect(
      withStreamWatchdog(attempt(events), {
        onBlockState: (st) => budgets.push(st.idleBudgetMs),
      }),
    )
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBe(300_000)
    expect(budgets).toEqual([300_000, 300_000])
    expect(budgets[0]).toBeGreaterThan(40_000)
  })

  it("does not cut a no-block silence below the budget, then message_stop", async () => {
    // Scaled form of "40 s of silence, then message_stop" (budget 3 s, silence 1.5 s).
    const silentThenStop = async function* (): AsyncIterable<CanonicalEvent> {
      yield START
      await new Promise((r) => setTimeout(r, 1500))
      yield { type: "message_stop" }
    }
    let stall: StallInfo | undefined
    const got = await collect(
      withStreamWatchdog(silentThenStop, {
        streamIdleTimeoutMs: 3000,
        onStall: (i) => {
          stall = i
        },
      }),
    )
    expect(stall).toBeUndefined()
    expect(got.map((e) => e.type)).toEqual(["message_start", "message_stop"])
  }, 10_000)

  it("caps the no-block budget at the keepalive budget after an in-block ping", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "ping" },
      { type: "thinking_stop", index: 0 },
      { type: "message_stop" },
    ]
    const budgets: Array<{ phase?: string; budget: number }> = []
    await collect(
      withStreamWatchdog(attempt(events), {
        keepaliveSilentBlockIdleTimeoutMs: 90_000,
        onBlockState: (st) => budgets.push({ phase: st.phase, budget: st.idleBudgetMs }),
      }),
    )
    expect(budgets).toEqual([
      { phase: "stream", budget: 300_000 },
      { phase: "thinking", budget: 300_000 },
      { phase: "thinking", budget: 90_000 },
      // The wire sends pings: the no-block budget is not above the block budget.
      { phase: "stream", budget: 90_000 },
      { phase: "stream", budget: 90_000 },
    ])
  })

  it("closes a body that stays open after message_stop, with no error", async () => {
    const events: CanonicalEvent[] = [
      START,
      { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
      { type: "message_stop" },
    ]
    let stall: StallInfo | undefined
    const t0 = Date.now()
    const got = await collect(
      withStreamWatchdog(attempt(events, { stall: true }), {
        postStopGraceMs: 50,
        onStall: (i) => {
          stall = i
        },
      }),
    )
    expect(got).toEqual(events)
    expect(stall).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(5000)
  }, 10_000)

  it("a time limit has a typed reason that is else equal to the default one", async () => {
    let signal: AbortSignal | undefined
    const stopped = async (opts: Parameters<typeof withStreamWatchdog>[1]) => {
      const run = withStreamWatchdog((s) => {
        signal = s
        return attempt([START], { stall: true })(s)
      }, opts)
      const err = await collect(run).catch((e: unknown) => e as WatchdogError)
      return [signal?.reason, (err as WatchdogError).streamErrorType] as const
    }
    const plain = new AbortController()
    plain.abort()
    for (const [opts, code] of [
      [{ streamIdleTimeoutMs: 20 }, "stream_idle"],
      [{ attemptHardTimeoutMs: 20 }, "attempt_too_long"],
    ] as const) {
      const [reason, streamErrorType] = await stopped(opts)
      expect(streamErrorType).toBe(code)
      expect(reason).toBeInstanceOf(TimeLimitError)
      expect(reason).toBeInstanceOf(DOMException)
      const { name, message, code: number } = plain.signal.reason
      expect(reason).toMatchObject({ kind: "time_limit", name, message, code: number })
    }
    // A user stop keeps the default reason.
    const [reason, streamErrorType] = await stopped({ signal: AbortSignal.timeout(5) })
    expect(reason).toMatchObject({ name: "AbortError" })
    expect([reason.kind, streamErrorType]).toEqual([undefined, undefined])
  }, 10_000)

  it("m2: a post-stop close aborts the wire with a typed reason, not a user abort", async () => {
    const events: CanonicalEvent[] = [START, { type: "message_stop" }]
    let reason: unknown
    const makeStream = (signal: AbortSignal): AsyncIterable<CanonicalEvent> => {
      signal.addEventListener("abort", () => {
        reason = signal.reason
      })
      return attempt(events, { stall: true })(signal)
    }
    await collect(withStreamWatchdog(makeStream, { postStopGraceMs: 50 }))
    expect(reason).toBeInstanceOf(PostStopCloseError)
    expect(isPostStopClose(reason)).toBe(true)
    // A user abort (no reason, or another error) is not a post-stop close.
    expect(isPostStopClose(abortError())).toBe(false)
    expect(isPostStopClose(undefined)).toBe(false)
  }, 10_000)

  it("reverts to ordinary idle after thinking_stop", async () => {
    const afterThinking: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "thinking_delta", index: 0, text: "done thinking" },
      { type: "thinking_stop", index: 0 },
    ]
    const run = withStreamWatchdog(attempt(afterThinking, { stall: true }), {
      streamIdleTimeoutMs: 50,
      silentBlockIdleTimeoutMs: 30_000,
      attemptHardTimeoutMs: 30_000,
    })
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
  }, 10_000)

  it("pre-stream: hangs with no body activity until responseHeadersTimeoutMs (not mid-stream idle)", async () => {
    // MA-882492: attempt start with zero events must NOT use 30s mid-stream idle.
    let stall: { reason: string; stallPhase?: string; stallSubPhase?: string } | undefined
    const hang = (_signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        await new Promise<void>((_resolve, reject) => {
          if (_signal.aborted) return reject(abortError())
          _signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()

    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(hang, {
          responseHeadersTimeoutMs: 50,
          streamIdleTimeoutMs: 30_000,
          attemptHardTimeoutMs: 30_000,
          onStall: (i) => {
            stall = i
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    const elapsed = Date.now() - t0
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("pre-stream")
    expect(caught?.stallSubPhase).toBe("pre-headers")
    expect(stall?.stallPhase).toBe("pre-stream")
    expect(elapsed).toBeGreaterThanOrEqual(900)
    // Must not wait for multi-second mid-stream default.
    expect(elapsed).toBeLessThan(5000)
  }, 15_000)

  it("pre-stream: headers-wait-body sub-phase when markHeadersReceived without body bytes", async () => {
    let phaseCtl: { markHeadersReceived: () => void; markBodyActivity: () => void } | undefined
    const hang = (_signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        phaseCtl?.markHeadersReceived()
        await new Promise<void>((_resolve, reject) => {
          if (_signal.aborted) return reject(abortError())
          _signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()

    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(hang, {
          responseHeadersTimeoutMs: 50,
          streamIdleTimeoutMs: 30_000,
          attemptHardTimeoutMs: 30_000,
          onBindPhaseControl: (ctl) => {
            phaseCtl = ctl
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("pre-stream")
    expect(caught?.stallSubPhase).toBe("headers-wait-body")
  }, 15_000)

  it("markBodyActivity ends pre-stream and arms mid-stream idle (byte-level, no CanonicalEvent)", async () => {
    let phaseCtl: { markHeadersReceived: () => void; markBodyActivity: () => void } | undefined
    const makeStream = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        phaseCtl?.markHeadersReceived()
        // Simulate SSE comment/keepalive bytes with no translated CanonicalEvent.
        phaseCtl?.markBodyActivity()
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(abortError())
          signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()

    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(makeStream, {
          responseHeadersTimeoutMs: 30_000,
          streamIdleTimeoutMs: 50,
          attemptHardTimeoutMs: 30_000,
          onBindPhaseControl: (ctl) => {
            phaseCtl = ctl
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("mid-stream")
  }, 15_000)

  it("markBodyActivity refreshes mid-stream idle on subsequent raw chunks", async () => {
    let phaseCtl: { markHeadersReceived: () => void; markBodyActivity: () => void } | undefined
    const makeStream = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        phaseCtl?.markBodyActivity()
        // Keepalive bytes every 400ms — longer than a naive 50ms idle if not refreshed.
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 400))
          if (signal.aborted) throw abortError()
          phaseCtl?.markBodyActivity()
        }
        yield START
        yield { type: "message_stop" } satisfies CanonicalEvent
      })()

    const got = await collect(
      withStreamWatchdog(makeStream, {
        responseHeadersTimeoutMs: 30_000,
        streamIdleTimeoutMs: 500,
        attemptHardTimeoutMs: 30_000,
        onBindPhaseControl: (ctl) => {
          phaseCtl = ctl
        },
      }),
    )
    expect(got.some((e) => e.type === "message_stop")).toBe(true)
  }, 15_000)

  it("mid-stream idle still trips after CanonicalEvents when silence follows", async () => {
    let stall: { stallPhase?: string } | undefined
    const run = withStreamWatchdog(attempt([START], { stall: true }), {
      streamIdleTimeoutMs: 50,
      responseHeadersTimeoutMs: 30_000,
      attemptHardTimeoutMs: 30_000,
      onStall: (i) => {
        stall = i
      },
    })
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("mid-stream")
    expect(stall?.stallPhase).toBe("mid-stream")
  }, 10_000)

  it("fires onStall exactly once when try-path and catch-path both observe the abort", async () => {
    // Sergio/Benjamin: api.stream-stalled was logged twice because fail() ran
    // once for the in-loop reason check and again in the catch after abort.
    let stalls = 0
    const run = withStreamWatchdog(attempt([START], { stall: true }), {
      streamIdleTimeoutMs: 50,
      attemptHardTimeoutMs: 30_000,
      onStall: () => {
        stalls++
      },
    })
    let caught: WatchdogError | undefined
    try {
      await collect(run)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(stalls).toBe(1)
  }, 10_000)

  it("prefers stream_idle over a synthetic terminal-less drain after abort", async () => {
    // Reproduces 37b74c04: watchdog aborts → body drains quietly → adapter
    // would yield stream_closed_without_terminal. Watchdog must throw
    // stream_idle and not forward that synthetic error event.
    const thinkingOpen: CanonicalEvent[] = [
      START,
      { type: "thinking_start", index: 0 },
      { type: "thinking_delta", index: 0, text: "…" },
    ]
    const makeStream = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        for (const ev of thinkingOpen) yield ev
        // Stall until the watchdog aborts, then quiet-drain (resolve, don't
        // throw) and emit the synthetic terminal-less error the Responses
        // translator produces on clean EOF without response.completed.
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
        yield {
          type: "stream_error",
          retryable: true,
          category: "api",
          upstreamType: "stream_closed_without_terminal",
          cause: new Error("Responses stream closed without a terminal event (truncated)"),
        } satisfies CanonicalEvent
      })()

    let stall: { reason: string } | undefined
    const run = withStreamWatchdog(makeStream, {
      streamIdleTimeoutMs: 50,
      silentBlockIdleTimeoutMs: 80,
      attemptHardTimeoutMs: 30_000,
      onStall: (i) => {
        stall = i
      },
    })
    let caught: WatchdogError | undefined
    const yielded: CanonicalEvent[] = []
    try {
      for await (const ev of run) yielded.push(ev)
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(stall?.reason).toBe("stream_idle")
    // Must not have yielded the synthetic stream_error (would poison classification).
    expect(yielded.some((e) => e.type === "stream_error")).toBe(false)
  }, 15_000)

  it("setResponseHeadersTimeoutMs replaces the pre-stream deadline (URL-based budget)", async () => {
    let phaseCtl: WatchdogPhaseControl | undefined
    const hang = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        // The transport learns the request URL here and sets the budget.
        phaseCtl?.setResponseHeadersTimeoutMs(50)
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(abortError())
          signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()

    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(hang, {
          responseHeadersTimeoutMs: 60_000,
          attemptHardTimeoutMs: 120_000,
          onBindPhaseControl: (ctl) => {
            phaseCtl = ctl
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    expect(caught?.streamErrorType).toBe("stream_idle")
    expect(caught?.stallPhase).toBe("pre-stream")
    // One 1 s tick, not the 60 s start budget.
    expect(Date.now() - t0).toBeLessThan(5000)
  }, 15_000)

  it("extends the pre-stream deadline once the headers arrived", async () => {
    let phaseCtl: WatchdogPhaseControl | undefined
    let stall: StallInfo | undefined
    const hang = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        // The headers arrive at once; the body never comes.
        phaseCtl?.markHeadersReceived()
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(abortError())
          signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()

    const t0 = Date.now()
    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(hang, {
          // Pre-headers 50 ms would trip at the first tick; the headers
          // arrived, so the 2 s headers-wait-body budget applies.
          responseHeadersTimeoutMs: 50,
          headersWaitBodyTimeoutMs: 2000,
          attemptHardTimeoutMs: 120_000,
          onBindPhaseControl: (ctl) => {
            phaseCtl = ctl
          },
          onStall: (info) => {
            stall = info
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    const elapsed = Date.now() - t0
    expect(caught?.stallPhase).toBe("pre-stream")
    expect(caught?.stallSubPhase).toBe("headers-wait-body")
    expect(stall?.budgetMs).toBe(2000)
    expect(elapsed).toBeGreaterThanOrEqual(2000)
    expect(elapsed).toBeLessThan(6000)
  }, 15_000)

  it("setHeadersWaitBodyTimeoutMs sets the post-headers deadline; pre-headers keeps its own", async () => {
    let phaseCtl: WatchdogPhaseControl | undefined
    let stall: StallInfo | undefined
    const hang = (signal: AbortSignal): AsyncIterable<CanonicalEvent> =>
      (async function* () {
        phaseCtl?.setResponseHeadersTimeoutMs(50)
        phaseCtl?.setHeadersWaitBodyTimeoutMs(60_000)
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(abortError())
          signal.addEventListener("abort", () => reject(abortError()), { once: true })
        })
      })()
    let caught: WatchdogError | undefined
    try {
      await collect(
        withStreamWatchdog(hang, {
          attemptHardTimeoutMs: 120_000,
          onBindPhaseControl: (ctl) => {
            phaseCtl = ctl
          },
          onStall: (info) => {
            stall = info
          },
        }),
      )
    } catch (e) {
      caught = e as WatchdogError
    }
    // No headers: the 50 ms pre-headers budget trips.
    expect(caught?.stallSubPhase).toBe("pre-headers")
    expect(stall?.budgetMs).toBe(50)
  }, 15_000)
})

describe("withStreamWatchdog: an abort of the caller is never a cut", () => {
  const STOP: CanonicalEvent = { type: "message_stop" }
  const CUT: CanonicalEvent = {
    type: "stream_error",
    retryable: true,
    upstreamType: "stream_closed_without_terminal",
  }

  /** `first`, then an abort of the caller, then `rest`. An error in `rest` is thrown. */
  async function abortAfter(first: CanonicalEvent[], rest: Array<CanonicalEvent | Error>) {
    const ac = new AbortController()
    const seen: CanonicalEvent[] = []
    const makeStream = async function* () {
      yield* first
      ac.abort()
      for (const ev of rest) {
        if (ev instanceof Error) throw ev
        yield ev
      }
    }
    const onStall = () => expect.unreachable()
    const drain = async () => {
      for await (const ev of withStreamWatchdog(makeStream, { signal: ac.signal, onStall }))
        seen.push(ev)
    }
    const error: unknown = await drain().catch((err: unknown) => err)
    return { seen, error }
  }

  for (const [name, rest] of [
    ["a cut event", [CUT]],
    ["a clean end with no event", []],
    ["a synthetic message_stop", [STOP]],
    ["a reset", [new Error("reset")]],
  ] as const) {
    it(`${name} after the abort: an AbortError and no event`, async () => {
      const r = await abortAfter([START], [...rest])
      expect(r.error).toMatchObject({ name: "AbortError" })
      expect(r.seen).toEqual([START])
    })
  }

  it("an abort after message_stop does not change a complete message", async () => {
    expect(await abortAfter([START, STOP], [])).toEqual({ seen: [START, STOP], error: undefined })
  })
})

describe("withStreamWatchdog: the abort listener of the caller (todo 032)", () => {
  const STOP: CanonicalEvent = { type: "message_stop" }
  const listeners = (ac: AbortController): number => getEventListeners(ac.signal, "abort").length

  it("leaves no listener after many streams on one signal", async () => {
    const ac = new AbortController()
    let during = 0
    for (let i = 0; i < 50; i++) {
      for await (const _ of withStreamWatchdog(attempt([START, STOP]), { signal: ac.signal })) {
        during = Math.max(during, listeners(ac))
      }
    }
    expect(during).toBe(1)
    expect(listeners(ac)).toBe(0)
  })

  it("leaves no listener after an error, a truncation and an early stop", async () => {
    const ac = new AbortController()
    const opts = { signal: ac.signal }
    const broken = async function* (): AsyncIterable<CanonicalEvent> {
      yield START
      throw new Error("wire broke")
    }
    await expect(collect(withStreamWatchdog(broken, opts))).rejects.toThrow("wire broke")
    expect(listeners(ac)).toBe(0)

    await expect(collect(withStreamWatchdog(attempt([START]), opts))).rejects.toThrow(
      "without message_stop",
    )
    expect(listeners(ac)).toBe(0)

    for await (const _ of withStreamWatchdog(attempt([START, STOP]), opts)) break
    expect(listeners(ac)).toBe(0)
  })

  it("leaves no listener after a watchdog limit and a post-stop close", async () => {
    const ac = new AbortController()
    const stalled = withStreamWatchdog(attempt([START], { stall: true }), {
      signal: ac.signal,
      streamIdleTimeoutMs: 50,
    })
    await expect(collect(stalled)).rejects.toMatchObject({ streamErrorType: "stream_idle" })
    expect(listeners(ac)).toBe(0)

    const open = withStreamWatchdog(attempt([START, STOP], { stall: true }), {
      signal: ac.signal,
      postStopGraceMs: 50,
    })
    expect(await collect(open)).toEqual([START, STOP])
    expect(listeners(ac)).toBe(0)
  }, 15_000)

  it("a caller abort still stops the stream and leaves no listener", async () => {
    const ac = new AbortController()
    let inner: AbortSignal | undefined
    const stream = withStreamWatchdog(
      (signal) => {
        inner = signal
        return attempt([START], { stall: true })(signal)
      },
      { signal: ac.signal },
    )
    const done = collect(stream)
    await Bun.sleep(5)
    expect(listeners(ac)).toBe(1)
    ac.abort()
    await expect(done).rejects.toMatchObject({ name: "AbortError" })
    expect(inner?.aborted).toBe(true)
    expect(listeners(ac)).toBe(0)
  })
})
