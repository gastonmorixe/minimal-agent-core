/**
 * Automatic self-scheduled retry after `strip_all` exhaustion (A24 MUST-FIX 1):
 * backoff 30s, 2m, 10m, 30m, starting each retry cycle from `strip`,
 * persisted across resume, abortable during the wait.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import type { RetryClock } from "../llm/transport/retry-policy.ts"
import type { SendOptions, TransportFn } from "../llm/transport/types.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { lastThinkingPolicy, loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"

import { createCacheSendState } from "./cache-send-policy.ts"
import type { SessionPersistence, ThinkingPolicyState } from "./ports.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"

const BAD_SIGNATURE_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"},"request_id":"req_011CiKLXGRbNfEiyw82gfs8H"}'
const AUTH: AuthResult = { type: "api-key", token: "test-token" }

function apiError(
  status: number,
  body: string,
): Error & { status: number; errorClass: "permanent"; retryable: boolean } {
  return Object.assign(new Error(`Provider API ${status}: ${body}`), {
    status,
    errorClass: "permanent" as const,
    retryable: false,
  })
}

function keepAllEntry(id: string): ModelEntry {
  const base = defaultCapabilities()
  return {
    id,
    providerId: "test-provider",
    surfaceId: "messages-shape",
    displayName: id,
    capabilities: {
      ...base,
      caching: { ...base.caching, explicit: true },
      priorThinking: "keep-all",
      thinkingHistoryKeep: true,
    },
    pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
  } as ModelEntry
}

const think = (label: string): ContentBlock => ({
  type: "thinking",
  thinking: `reason ${label}`,
  signature: `sig-${label}`,
})

const hasThinking = (m: { content: unknown }): boolean =>
  Array.isArray(m.content) &&
  m.content.some((b: { type?: string }) => b.type === "thinking" || b.type === "redacted_thinking")

function makeDeps(opts: {
  cacheSend: ReturnType<typeof createCacheSendState>
  sendFn: TransportFn
  events: LogEvent[]
}): SendAttemptDeps {
  return {
    runOutputSchema: undefined,
    outputSchema: undefined,
    strict: new RunOutputStrict(false),
    model: "keep-msg",
    providerId: "test-provider",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [think("t0"), { type: "text", text: "r1" }] },
      { role: "user", content: "go2" },
      { role: "assistant", content: [think("t1"), { type: "text", text: "r2" }] },
      { role: "user", content: "go3" },
    ],
    diagnostics: createDiagnostics({ emit: (e) => opts.events.push(e) }),
    credentialName: undefined,
    networkClient: undefined,
    effort: undefined,
    runTemp: emptyRunTemperature(),
    speed: "normal",
    serviceTier: undefined,
    thinkingDisplay: "summarized",
    defaultStatusPort: undefined,
    defaultPluginEvents: undefined,
    cacheTtl: "5m",
    cacheSend: opts.cacheSend,
    auth: AUTH,
    sendFn: opts.sendFn,
    emit: () => {},
  }
}

async function drain<T>(gen: AsyncGenerator<string, T>): Promise<T> {
  while (true) {
    const r = await gen.next()
    if (r.done) return r.value
  }
}

const tempDirs: string[] = []
function tempSessionsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-thinking-retry-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearModelRegistry()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function stepClock(): { clock: RetryClock; sleeps: number[] } {
  let now = 1_000_000
  const sleeps: number[] = []
  const clock: RetryClock = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
  }
  return { clock, sleeps }
}

function seedExhaustSession(sid: string, dir: string): void {
  const store = SessionStore.open({
    sid,
    model: "keep-msg",
    cwd: "/tmp/work",
    systemHash: "sys",
    toolsHash: "tools",
    agentVersion: "test",
    dir,
  })
  store.appendThinkingPolicy({ mode: "keep", ladderStep: "keep" })
  store.appendUser("turn 1")
  store.appendAssistant([think("t0"), { type: "text", text: "r1" }], "end_turn")
  store.appendUser("turn 2")
  store.appendAssistant([think("t1"), { type: "text", text: "r2" }], "end_turn")
}

describe("automatic ladder retry after strip_all exhaustion (A24 MUST-FIX 1)", () => {
  it("schedules automatic retries after strip_all exhaustion, backs off 30s -> 2m -> 10m -> 30m, and pauses waiting after limit with actionable reason", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedExhaustSession("sid-exhaust", dir)
    let calls = 0
    const sendFn: TransportFn = async function* () {
      calls++
      throw apiError(400, BAD_SIGNATURE_400_BODY)
    }
    const { clock, sleeps } = stepClock()
    const runtime = createRuntime()
    const session = runtime.resumeSession("sid-exhaust", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
      retry: { clock },
    })
    const notices: LogEvent[] = []
    const stopDiag = session.diagnostics.on("*", (e) => {
      if (e.source === "cache.thinking-ladder-retry") notices.push(e)
    })
    const run = session.run("turn 3")
    for await (const _entry of run) {
      // drain
    }
    const result = await run.result
    // Cycle 1: keep -> strip -> strip_all (3 sends). Each of the 4 automatic
    // retries starts at strip: strip -> strip_all (2 sends each). Total 11.
    expect(calls).toBe(11)
    // Each wait sleeps in heartbeat steps of 30 s, for its full delay.
    expect(notices.map((n) => n.structuredData?.delayMs)).toEqual([
      30_000, 120_000, 600_000, 1_800_000,
    ])
    expect(new Set(sleeps)).toEqual(new Set([30_000]))
    expect(sleeps.length).toBe((30_000 + 120_000 + 600_000 + 1_800_000) / 30_000)
    expect(result.outcome).toBe("waiting")
    const loaded = loadSession("sid-exhaust", dir)
    const policies = loaded.records.filter((r) => r.kind === "thinking_policy")
    expect(policies.map((p) => p.ladderStep).slice(0, 3)).toEqual(["keep", "strip", "strip_all"])
    const last = lastThinkingPolicy(loaded.records)
    expect(last).toMatchObject({
      mode: "strip",
      ladderStep: "strip_all",
      reason: "invalid thinking signature; automatic retries exhausted",
      ladderRetryCount: 4,
      ladderRetryLimitReached: true,
    })
    expect(last?.nextLadderRetryAt).toBeUndefined()
    stopDiag()
    runtime.close()
  })

  it("completes when an automatic retry (starting from strip, not keep) succeeds", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedExhaustSession("sid-retry-ok", dir)
    const seen: SendOptions[] = []
    let calls = 0
    const sendFn: TransportFn = async function* (opts) {
      seen.push(opts)
      calls++
      if (calls <= 3) throw apiError(400, BAD_SIGNATURE_400_BODY)
      return {
        blocks: [think("ok"), { type: "text", text: "ok" }],
        text: "ok",
        stopReason: "end_turn",
      }
    }
    const { clock, sleeps } = stepClock()
    const runtime = createRuntime()
    const session = runtime.resumeSession("sid-retry-ok", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
      retry: { clock },
    })
    for await (const _entry of session.run("turn 3")) {
      // drain
    }
    expect(calls).toBe(4)
    expect(sleeps).toEqual([30_000])
    // The automatic retry starts from strip (not keep): the 4th request has
    // the older t0 thinking stripped, and the newest t1 kept.
    expect(hasThinking(seen[3].messages[1])).toBe(false)
    expect(hasThinking(seen[3].messages[3])).toBe(true)
    const last = lastThinkingPolicy(loadSession("sid-retry-ok", dir).records)
    expect(last?.ladderStep).toBe("strip")
    runtime.close()
  })

  it("persists ladder retry backoff across resume so a restart does not reset the delay", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedExhaustSession("sid-retry-resume", dir)
    const { clock } = stepClock()
    const state = createCacheSendState({
      thinkingHistory: "keep",
      initialThinkingPolicy: { mode: "strip", ladderStep: "strip_all", reason: "bad" },
      initialMessages: [],
    })
    const saved: ThinkingPolicyState[] = []
    const persistence: SessionPersistence = {
      appendUser: () => "u",
      appendAssistant: () => {},
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
      appendThinkingPolicy: (p) => saved.push(p),
    }
    // First failure exhausts the ladder and schedules retry #1 (30 s).
    const sendFn: TransportFn = async function* () {
      throw apiError(400, BAD_SIGNATURE_400_BODY)
    }
    await drain(
      sendAttemptInto(makeDeps({ cacheSend: state, sendFn, events: [] }), { sendOpts: {} }, 1),
    )
    // Simulate manual persistence through the public sync helper.
    const { persistThinkingPolicyIfNeeded } = await import("./cache-send-policy.ts")
    state.ladderStep = "strip_all"
    state.lastFailureReason = "invalid thinking signature"
    const quiet = createDiagnostics({ emit: () => {} })
    persistThinkingPolicyIfNeeded(state, "keep-msg", "test-provider", persistence, quiet)
    const firstSchedule = { ...saved[saved.length - 1] }
    expect(firstSchedule.ladderRetryCount).toBeGreaterThanOrEqual(1)

    // Simulate writing that persisted record into the session store and resuming.
    const store = SessionStore.open({
      sid: "sid-retry-resume",
      model: "keep-msg",
      cwd: "/tmp/work",
      systemHash: "sys",
      toolsHash: "tools",
      agentVersion: "test",
      dir,
      existsOk: true,
    })
    store.appendThinkingPolicy({
      mode: "strip",
      ladderStep: "strip_all",
      reason: "invalid thinking signature",
      ladderRetryCount: 1,
      ladderRetryDelayMs: 30_000,
    })
    const restored = lastThinkingPolicy(loadSession("sid-retry-resume", dir).records)
    const resumedState = createCacheSendState({
      thinkingHistory: "keep",
      initialThinkingPolicy: restored,
      initialMessages: [],
    })
    expect(resumedState.ladderRetryCount).toBe(1)
    expect(resumedState.ladderRetryDelayMs).toBe(30_000)
    // Next scheduling uses 2m (index 1), not 30s again.
    const { scheduleLadderAutoRetry } = await import("./thinking-retry.ts")
    scheduleLadderAutoRetry(
      resumedState,
      "keep-msg",
      createDiagnostics({ emit: () => {} }),
      clock.now(),
    )
    expect(resumedState.ladderRetryDelayMs).toBe(120_000)
    expect(resumedState.ladderRetryCount).toBe(2)
  })

  it("aborts cleanly during a scheduled ladder wait without hanging", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedExhaustSession("sid-abort-wait", dir)
    const sendFn: TransportFn = async function* () {
      throw apiError(400, BAD_SIGNATURE_400_BODY)
    }
    let now = 1_000_000
    const clock: RetryClock = {
      now: () => now,
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted)
            return reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
          signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          )
        }),
    }
    const ac = new AbortController()
    const runtime = createRuntime()
    const session = runtime.resumeSession("sid-abort-wait", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
      retry: { clock },
    })
    const run = session.run("turn 3", { signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    await expect(
      (async () => {
        for await (const _ of run) {
          // drain
        }
      })(),
    ).rejects.toThrow()
    runtime.close()
  })
})
