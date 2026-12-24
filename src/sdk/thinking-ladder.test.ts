/**
 * Self-healing thinking-history recovery ladder, post-compaction re-probe with
 * exponential backoff, history-replacement boundary reset (S1), and real HTTP
 * 400 fault-injection tests.
 *
 * Verbatim wire fixtures below were captured on `2026-12-23T21:05:08Z` against
 * `claude-opus-5-6`:
 * - `BAD_SIGNATURE_400_BODY`: `request_id` `req_011CiKLXGRbNfEiyw82gfs8H`
 * - `MISSING_SIGNATURE_400_BODY`: `request_id` `req_011CiKLXHY4kodPtoroXT1NH`
 * - `CORRUPT_REDACTED_400_BODY`: `request_id` `req_011CiKLXJXqwSeCQBUzTkuD5`
 * - `THINKING_DISABLED_400_BODY`: `request_id` `req_011CiKLYJSfeMy1FfUQeaSq2`
 *
 * Live probe notes from the same capture:
 * - Probe (a): modified summarized thinking text with the original valid
 *   signature returned HTTP 200 on 5.6.
 * - Probe (c): missing thinking block before `tool_use` returned HTTP 200 on
 *   5.5 and 5.6 (both adaptive and omitted `thinking` parameter).
 *
 * @module sdk/thinking-ladder.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { type LogEvent, Severity } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import type { SendOptions, TransportFn } from "../llm/transport/types.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { lastThinkingPolicy, loadSession } from "../session/session-restore.ts"
import { type SessionRecord, SessionStore } from "../session/session-store.ts"

import {
  advanceThinkingLadder,
  type CacheSendState,
  createCacheSendState,
  isThinkingHistoryRejection,
  MAX_REPROBE_AFTER_COMPACTIONS,
  noteCleanKeepResponse,
  onCompactionSucceeded,
  syncThinkingPolicy,
} from "./cache-send-policy.ts"
import type { SessionPersistence, ThinkingPolicyState } from "./ports.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"
import { scheduleLadderAutoRetry } from "./thinking-retry.ts"

// Verbatim HTTP 400 bodies captured 2026-12-23T21:05:08Z on claude-opus-5-6.
const BAD_SIGNATURE_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"},"request_id":"req_011CiKLXGRbNfEiyw82gfs8H"}'
const MISSING_SIGNATURE_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_011CiKLXHY4kodPtoroXT1NH"}'
const CORRUPT_REDACTED_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `data` in `redacted_thinking` block"},"request_id":"req_011CiKLXJXqwSeCQBUzTkuD5"}'
const THINKING_DISABLED_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"\\"thinking.type.disabled\\" is not supported for this model. Use \\"thinking.type.adaptive\\" and to minimize thinking, set \\"output_config.effort\\" to \\"low\\"."},"request_id":"req_011CiKLYJSfeMy1FfUQeaSq2"}'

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

const hasThinking = (m: Message): boolean =>
  typeof m.content !== "string" &&
  m.content.some((b) => b.type === "thinking" || (b.type as string) === "redacted_thinking")

function twoTurnHistory(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      content: [think("t0"), { type: "tool_use", id: "u0", name: "R", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "u0", content: "ok" }] },
    {
      role: "assistant",
      content: [think("t1"), { type: "tool_use", id: "u1", name: "R", input: {} }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] },
  ]
}

function makeDeps(opts: {
  cacheSend: CacheSendState
  sendFn: TransportFn
  events: LogEvent[]
  onPolicyChange?: () => void
  thinkingDisplay?: "summarized" | "omitted"
}): SendAttemptDeps {
  return {
    runOutputSchema: undefined,
    outputSchema: undefined,
    strict: new RunOutputStrict(false),
    model: "keep-msg",
    providerId: "test-provider",
    messages: twoTurnHistory(),
    diagnostics: createDiagnostics({ emit: (e) => opts.events.push(e) }),
    credentialName: undefined,
    networkClient: undefined,
    effort: undefined,
    runTemp: emptyRunTemperature(),
    speed: "normal",
    serviceTier: undefined,
    thinkingDisplay: opts.thinkingDisplay ?? "summarized",
    defaultStatusPort: undefined,
    defaultPluginEvents: undefined,
    cacheTtl: "5m",
    cacheSend: opts.cacheSend,
    ...(opts.onPolicyChange ? { onPolicyChange: opts.onPolicyChange } : {}),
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
  const dir = mkdtempSync(join(tmpdir(), "ma-thinking-ladder-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearModelRegistry()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("thinking-history HTTP 400 matcher with verbatim 5.6 error bodies", () => {
  it("matches all three verbatim thinking 400s and never matches thinking.type.disabled", () => {
    expect(isThinkingHistoryRejection(apiError(400, BAD_SIGNATURE_400_BODY))).toBe(true)
    expect(isThinkingHistoryRejection(apiError(400, MISSING_SIGNATURE_400_BODY))).toBe(true)
    expect(isThinkingHistoryRejection(apiError(400, CORRUPT_REDACTED_400_BODY))).toBe(true)
    // Explicitly excluded: request config error, not a thinking-history error.
    expect(isThinkingHistoryRejection(apiError(400, THINKING_DISABLED_400_BODY))).toBe(false)
  })

  it("matches all five rejection families across varied message and content indices", () => {
    const patterns = [
      "messages.7.content.2: Invalid `signature` in `thinking` block",
      "messages.19.content.0.thinking.signature: Field required",
      "messages.7.content.2: Invalid `data` in `redacted_thinking` block",
      "messages.19.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.",
      "messages.7.content.2: `redacted_thinking` block cannot be modified",
      "messages.19.content.0: Expected `thinking` or `redacted_thinking`, but found `tool_use`",
      "messages.7.content.2: Expected thinking block, found tool_use",
    ]
    for (const msg of patterns) {
      expect(isThinkingHistoryRejection(apiError(400, msg))).toBe(true)
      // Must require HTTP 400 status.
      expect(isThinkingHistoryRejection(apiError(500, msg))).toBe(false)
    }
    // Prefix-binding 400 stays excluded so the provider plugin handles drop_block first.
    expect(
      isThinkingHistoryRejection(
        apiError(
          400,
          "messages.7.content.2: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
        ),
      ),
    ).toBe(false)
  })
})

describe("bounded self-healing thinking ladder on one turn", () => {
  it("steps keep -> strip -> strip_all with at most 2 resends, preserves req.thinking, persists policies, and warns once per step", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const seen: SendOptions[] = []
    const events: LogEvent[] = []
    const saved: ThinkingPolicyState[] = []
    const errors = [
      apiError(400, BAD_SIGNATURE_400_BODY),
      apiError(400, MISSING_SIGNATURE_400_BODY),
      apiError(400, CORRUPT_REDACTED_400_BODY),
    ]
    const sendFn: TransportFn = async function* (opts) {
      seen.push(opts)
      throw errors[seen.length - 1]
    }
    const state = createCacheSendState({ thinkingHistory: "keep" })
    const host = {
      getModel: () => "keep-msg",
      getProviderId: () => "test-provider",
      diagnostics: createDiagnostics({ emit: () => {} }),
      sessionPersistence: {
        appendUser: () => "u",
        appendAssistant: () => {},
        appendToolResult: () => {},
        appendNote: () => {},
        appendRewind: () => {},
        appendThinkingPolicy: (p: ThinkingPolicyState) => void saved.push(p),
      },
    }
    const result = await drain(
      sendAttemptInto(
        {
          ...makeDeps({
            cacheSend: state,
            sendFn,
            events,
            onPolicyChange: () => syncThinkingPolicy(state, host),
          }),
          now: () => 1_000_000,
        },
        { sendOpts: {} },
        1,
      ),
    )

    // Exhausted all 3 ladder steps: 1 initial send + exactly 2 resends = 3 sends total.
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(3)
    // One record for each ladder step, then one for the scheduled retry. The
    // save at the exit finds no change and writes nothing.
    const latch = { mode: "strip", reprobeAfterCompactions: 1, compactionsSinceLatch: 0 } as const
    expect(saved).toEqual([
      { ...latch, ladderStep: "strip", reason: "invalid thinking signature" },
      { ...latch, ladderStep: "strip_all", reason: "missing thinking signature" },
      {
        ...latch,
        ladderStep: "strip_all",
        reason: "missing thinking signature",
        ladderRetryCount: 1,
        nextLadderRetryAt: 1_030_000,
        ladderRetryDelayMs: 30_000,
        ladderRetryLimitReached: false,
      },
    ])
    expect(state.nextLadderRetryAt).toBeDefined()
    expect(state.ladderRetryCount).toBe(1)
    expect(state.ladderRetryDelayMs).toBe(30_000)

    // Attempt 0 (keep): keeps both t0 and t1.
    expect(hasThinking(seen[0].messages[1])).toBe(true)
    expect(hasThinking(seen[0].messages[3])).toBe(true)
    // Attempt 1 (strip): strips older t0, keeps newest t1.
    expect(hasThinking(seen[1].messages[1])).toBe(false)
    expect(hasThinking(seen[1].messages[3])).toBe(true)
    // Attempt 2 (strip_all): strips BOTH t0 and t1.
    expect(hasThinking(seen[2].messages[1])).toBe(false)
    expect(hasThinking(seen[2].messages[3])).toBe(false)

    // req.thinking is NEVER altered on strip or strip_all retries.
    for (const req of seen) {
      expect(req.thinking).toEqual({ type: "adaptive", display: "summarized" })
    }

    // Exactly 1 warning per transition with structured fields.
    const warns = events.filter((e) => e.severity === Severity.Warning)
    expect(warns.length).toBe(2)
    expect(warns[0].source).toBe("cache.thinking-fallback")
    expect(warns[0].structuredData).toEqual({
      model: "keep-msg",
      from: "keep",
      to: "strip",
      reason: "invalid thinking signature",
      reprobeAfterCompactions: 1,
    })
    expect(warns[1].source).toBe("cache.thinking-fallback")
    expect(warns[1].structuredData).toEqual({
      model: "keep-msg",
      from: "strip",
      to: "strip_all",
      reason: "missing thinking signature",
      reprobeAfterCompactions: 1,
    })
  })

  it("recovers on attempt 3 (strip_all) when both keep and strip hit thinking 400s", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const seen: SendOptions[] = []
    const events: LogEvent[] = []
    const sendFn: TransportFn = async function* (opts) {
      seen.push(opts)
      if (seen.length === 1) throw apiError(400, BAD_SIGNATURE_400_BODY)
      if (seen.length === 2) throw apiError(400, CORRUPT_REDACTED_400_BODY)
      return { blocks: [{ type: "text", text: "healed" }], text: "healed", stopReason: "end_turn" }
    }
    const state = createCacheSendState({ thinkingHistory: "keep" })
    const result = await drain(
      sendAttemptInto(makeDeps({ cacheSend: state, sendFn, events }), { sendOpts: {} }, 1),
    )

    expect(result.kind).toBe("response")
    expect(seen.length).toBe(3)
    expect(state.ladderStep).toBe("strip_all")
    expect(seen[2].thinking).toEqual({ type: "adaptive", display: "summarized" })
  })

  it("never starts the ladder in strip mode or on thinking.type.disabled 400", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const seenStrip: SendOptions[] = []
    const eventsStrip: LogEvent[] = []
    const stripState = createCacheSendState({ thinkingHistory: "strip" })
    const resStrip = await drain(
      sendAttemptInto(
        makeDeps({
          cacheSend: stripState,
          events: eventsStrip,
          sendFn: async function* (opts) {
            seenStrip.push(opts)
            throw apiError(400, BAD_SIGNATURE_400_BODY)
          },
        }),
        { sendOpts: {} },
        1,
      ),
    )
    expect(resStrip.kind).toBe("error")
    expect(seenStrip.length).toBe(1)
    expect(eventsStrip.length).toBe(0)

    const seenDisabled: SendOptions[] = []
    const eventsDisabled: LogEvent[] = []
    const keepState = createCacheSendState({ thinkingHistory: "keep" })
    const resDisabled = await drain(
      sendAttemptInto(
        makeDeps({
          cacheSend: keepState,
          events: eventsDisabled,
          sendFn: async function* (opts) {
            seenDisabled.push(opts)
            throw apiError(400, THINKING_DISABLED_400_BODY)
          },
        }),
        { sendOpts: {} },
        1,
      ),
    )
    expect(resDisabled.kind).toBe("error")
    expect(seenDisabled.length).toBe(1)
    expect(keepState.ladderStep).toBe("keep")
    expect(eventsDisabled.length).toBe(0)
  })

  it("emits exactly one cache.thinking-ladder-retry notice per scheduled retry", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const events: LogEvent[] = []
    const state = createCacheSendState({ thinkingHistory: "keep" })
    const sendFn: TransportFn = async function* () {
      throw apiError(400, BAD_SIGNATURE_400_BODY)
    }
    await drain(
      sendAttemptInto(
        makeDeps({ cacheSend: state, sendFn, events, onPolicyChange: () => {} }),
        { sendOpts: {} },
        1,
      ),
    )
    const retryNotices = events.filter((e) => e.source === "cache.thinking-ladder-retry")
    expect(retryNotices.length).toBe(1)
    expect(retryNotices[0].severity).toBe(Severity.Notice)
    expect(retryNotices[0].structuredData).toMatchObject({
      model: "keep-msg",
      attempt: 1,
      delayMs: 30_000,
    })
  })
})

describe("post-compaction re-probe and exponential backoff", () => {
  it("backs off 1 -> 2 -> 4 compactions (capped at 64) on failed re-probes and resets to 1 after a clean keep response", () => {
    const events: LogEvent[] = []
    const diag = createDiagnostics({ emit: (e) => events.push(e) })
    const saved: ThinkingPolicyState[] = []
    const persistence: SessionPersistence = {
      appendUser: () => "u",
      appendAssistant: () => {},
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
      appendThinkingPolicy: (p) => saved.push(p),
    }

    const state = createCacheSendState({ thinkingHistory: "keep" })
    // Failure #1: keep -> strip, backoff stays 1.
    expect(
      advanceThinkingLadder(state, apiError(400, BAD_SIGNATURE_400_BODY), diag, "keep-msg"),
    ).toBe("strip")
    expect(state.reprobeAfterCompactions).toBe(1)

    // Compaction #1: triggers re-probe (1 >= 1).
    onCompactionSucceeded(state, persistence, diag, "keep-msg")
    expect(state.ladderStep).toBe("keep")
    expect(state.reprobeInFlight).toBe(true)
    expect(state.compactionsSinceLatch).toBe(0)
    expect(state.lastFailureReason).toBeUndefined()
    const notices1 = events.filter((e) => e.source === "cache.thinking-reprobe")
    expect(notices1.length).toBe(1)
    expect(notices1[0].severity).toBe(Severity.Notice)
    expect(notices1[0].structuredData).toEqual({ model: "keep-msg", reprobeAfterCompactions: 1 })

    // Re-probe #1 fails: backoff doubles 1 -> 2.
    expect(
      advanceThinkingLadder(state, apiError(400, MISSING_SIGNATURE_400_BODY), diag, "keep-msg"),
    ).toBe("strip")
    expect(state.reprobeAfterCompactions).toBe(2)
    expect(state.reprobeInFlight).toBeUndefined()

    // Compaction #2 (1 < 2): persists updated compactionsSinceLatch, no re-probe yet.
    onCompactionSucceeded(state, persistence, diag, "keep-msg")
    expect(state.ladderStep).toBe("strip")
    expect(state.compactionsSinceLatch).toBe(1)
    expect(saved[saved.length - 1]).toMatchObject({
      mode: "strip",
      ladderStep: "strip",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 1,
    })
    expect(events.filter((e) => e.source === "cache.thinking-reprobe").length).toBe(1)

    // Compaction #3 (2 >= 2): triggers re-probe #2.
    onCompactionSucceeded(state, persistence, diag, "keep-msg")
    expect(state.ladderStep).toBe("keep")
    expect(state.reprobeInFlight).toBe(true)
    expect(events.filter((e) => e.source === "cache.thinking-reprobe").length).toBe(2)

    // Re-probe #2 fails: backoff doubles 2 -> 4.
    expect(
      advanceThinkingLadder(state, apiError(400, CORRUPT_REDACTED_400_BODY), diag, "keep-msg"),
    ).toBe("strip")
    expect(state.reprobeAfterCompactions).toBe(4)

    // 3 intermediate compactions stay latched; 4th triggers re-probe #3.
    for (let i = 1; i <= 3; i++) {
      onCompactionSucceeded(state, persistence, diag, "keep-msg")
      expect(state.ladderStep).toBe("strip")
      expect(state.compactionsSinceLatch).toBe(i)
    }
    onCompactionSucceeded(state, persistence, diag, "keep-msg")
    expect(state.ladderStep).toBe("keep")
    expect(state.reprobeInFlight).toBe(true)

    // Clean keep response confirms re-probe and resets backoff back to 1.
    expect(noteCleanKeepResponse(state)).toBe(true)
    expect(state.reprobeInFlight).toBeUndefined()
    expect(state.reprobeAfterCompactions).toBe(1)
    // Idempotent once cleared.
    expect(noteCleanKeepResponse(state)).toBe(false)

    // Cap check: backoff never exceeds MAX_REPROBE_AFTER_COMPACTIONS (64).
    state.reprobeAfterCompactions = MAX_REPROBE_AFTER_COMPACTIONS
    state.reprobeInFlight = true
    advanceThinkingLadder(state, apiError(400, BAD_SIGNATURE_400_BODY), diag, "keep-msg")
    expect(state.reprobeAfterCompactions).toBe(MAX_REPROBE_AFTER_COMPACTIONS)
  })

  it("a re-probe resets a spent retry budget in memory, so memory and the record agree", () => {
    const diag = createDiagnostics({ emit: () => {} })
    const saved: ThinkingPolicyState[] = []
    const persistence: SessionPersistence = {
      appendUser: () => "u",
      appendAssistant: () => {},
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
      appendThinkingPolicy: (p) => saved.push(p),
    }
    const state = createCacheSendState({
      thinkingHistory: "keep",
      initialThinkingPolicy: {
        mode: "strip",
        ladderStep: "strip_all",
        reason: "invalid thinking signature; automatic retries exhausted",
        ladderRetryCount: 4,
        ladderRetryLimitReached: true,
      },
    })

    onCompactionSucceeded(state, persistence, diag, "keep-msg")

    expect(saved).toEqual([{ mode: "keep", ladderStep: "keep" }])
    expect(state.ladderRetryCount).toBeUndefined()
    expect(state.ladderRetryLimitReached).toBeUndefined()
    // The next failure episode starts at the first delay.
    expect(scheduleLadderAutoRetry(state, "keep-msg", diag, 0)).toBe(true)
    expect(state.ladderRetryDelayMs).toBe(30_000)
  })

  it("AgentCore.compact triggers re-probe and emits cache.thinking-reprobe notice", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const store = SessionStore.open({
      sid: "sid-compact-reprobe",
      model: "keep-msg",
      cwd: "/tmp/work",
      systemHash: "sys",
      toolsHash: "tools",
      agentVersion: "test",
      dir,
    })
    store.appendThinkingPolicy({ mode: "keep", ladderStep: "keep" })
    store.appendUser("u1")
    store.appendAssistant([think("t0"), { type: "text", text: "r1" }], "end_turn")
    store.appendUser("u2")
    store.appendAssistant([think("t1"), { type: "text", text: "r2" }], "end_turn")

    const seen: SendOptions[] = []
    let failFirst = true
    const sendFn: TransportFn = async function* (opts) {
      seen.push(opts)
      if (failFirst) {
        failFirst = false
        throw apiError(400, BAD_SIGNATURE_400_BODY)
      }
      const n = seen.length
      return {
        blocks: [think(`t-live-${n}`), { type: "text", text: `ok-${n}` }],
        text: `ok-${n}`,
        stopReason: "end_turn",
      }
    }

    const runtime = createRuntime()
    const notices: LogEvent[] = []
    const session = runtime.resumeSession("sid-compact-reprobe", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })
    const stopDiag = session.diagnostics.on("*", (e) => {
      if (e.source === "cache.thinking-reprobe") notices.push(e)
    })

    // Turn 3 fails once in keep, falls back to strip, succeeds.
    for await (const _ of session.run("u3")) {
      // drain
    }
    expect(lastThinkingPolicy(loadSession("sid-compact-reprobe", dir).records)).toMatchObject({
      mode: "strip",
      ladderStep: "strip",
    })

    // Compact history -> triggers re-probe back to keep.
    await session.agentCore().compact({ mode: "tail", keepTail: 2 })
    expect(notices.length).toBe(1)
    expect(notices[0].severity).toBe(Severity.Notice)
    expect(lastThinkingPolicy(loadSession("sid-compact-reprobe", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
    })

    // Next two turns run in keep mode again (older post-compaction thinking is preserved).
    for await (const _ of session.run("u4")) {
      // drain
    }
    for await (const _ of session.run("u5")) {
      // drain
    }
    const lastSend = seen[seen.length - 1]
    const assistantTurnsWithThinking = lastSend.messages.filter(
      (m) => m.role === "assistant" && hasThinking(m),
    )
    expect(assistantTurnsWithThinking.length).toBeGreaterThanOrEqual(2)
    stopDiag()
    runtime.close()
  })
})

describe("keepFromAssistantIndex reset after compaction, rewind, and history_edit (S1)", () => {
  it("legacy resume (10 turns -> keepFrom=9), then compaction leaving 1 assistant + 4 new turns, then resume never over-strips", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const store = SessionStore.open({
      sid: "sid-s1-compact",
      model: "keep-msg",
      cwd: "/tmp/work",
      systemHash: "sys",
      toolsHash: "tools",
      agentVersion: "test",
      dir,
    })
    // Seed 10 legacy assistant turns with no thinking_policy record.
    for (let i = 0; i < 10; i++) {
      store.appendUser(`legacy-u${i}`)
      store.appendAssistant([think(`legacy-t${i}`), { type: "text", text: `a${i}` }], "end_turn")
    }

    const makeSendFn = (): { seen: SendOptions[]; sendFn: TransportFn } => {
      const seen: SendOptions[] = []
      let n = 0
      const sendFn: TransportFn = async function* (opts) {
        seen.push(opts)
        n++
        return {
          blocks: [think(`post-${n}`), { type: "text", text: `reply-${n}` }],
          text: `reply-${n}`,
          stopReason: "end_turn",
        }
      }
      return { seen, sendFn }
    }

    const runtime = createRuntime()
    // Resume #1 under keep: keepFromAssistantIndex = 9.
    const r1 = makeSendFn()
    const s1 = runtime.resumeSession("sid-s1-compact", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: r1.sendFn,
    })
    for await (const _ of s1.run("u10")) {
      // drain
    }
    expect(lastThinkingPolicy(loadSession("sid-s1-compact", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 9,
    })

    // Compact with tail leaving 1 assistant message, then add 4 new turns.
    await s1.agentCore().compact({ mode: "tail", keepTail: 2 })
    expect(lastThinkingPolicy(loadSession("sid-s1-compact", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 0,
    })
    for (let i = 1; i <= 4; i++) {
      for await (const _ of s1.run(`post-u${i}`)) {
        // drain
      }
    }
    s1.close()

    // Resume #2 under keep: NONE of the post-compaction assistant turns are over-stripped!
    const r2 = makeSendFn()
    const s2 = runtime.resumeSession("sid-s1-compact", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: r2.sendFn,
    })
    const resumedAssistants = s2
      .agentCore()
      .history()
      .filter((m) => m.role === "assistant")
    expect(resumedAssistants.length).toBe(5)
    for (const a of resumedAssistants) {
      expect(hasThinking(a)).toBe(true)
    }

    for await (const _ of s2.run("post-u5")) {
      // drain
    }
    const wireAssistants = r2.seen[0].messages.filter((m) => m.role === "assistant")
    expect(wireAssistants.length).toBe(5)
    for (const a of wireAssistants) {
      expect(hasThinking(a)).toBe(true)
    }
    runtime.close()
  })

  it("resets stale keepFromAssistantIndex to 0 when rewind or history_edit appears after thinking_policy", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const store = SessionStore.open({
      sid: "sid-s1-rewind",
      model: "keep-msg",
      cwd: "/tmp/work",
      systemHash: "sys",
      toolsHash: "tools",
      agentVersion: "test",
      dir,
    })
    const firstUserId = store.appendUser("u0")
    store.appendAssistant([think("t0"), { type: "text", text: "a0" }], "end_turn")
    for (let i = 1; i < 10; i++) {
      store.appendUser(`u${i}`)
      store.appendAssistant([think(`t${i}`), { type: "text", text: `a${i}` }], "end_turn")
    }
    // Simulate persisted boundary from legacy resume (keepFromAssistantIndex = 9).
    store.appendThinkingPolicy({ mode: "keep", ladderStep: "keep", keepFromAssistantIndex: 9 })
    // Rewind back to firstUserId, then append 3 fresh turns.
    store.appendRewind(firstUserId, 18)
    store.appendAssistant([think("new-0"), { type: "text", text: "new-a0" }], "end_turn")
    store.appendUser("new-u1")
    store.appendAssistant([think("new-1"), { type: "text", text: "new-a1" }], "end_turn")
    store.appendUser("new-u2")
    store.appendAssistant([think("new-2"), { type: "text", text: "new-a2" }], "end_turn")

    const loaded = loadSession("sid-s1-rewind", dir)
    expect(lastThinkingPolicy(loaded.records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 0,
    })

    const seen: SendOptions[] = []
    const sendFn: TransportFn = async function* (opts) {
      seen.push(opts)
      return {
        blocks: [think("after-resume"), { type: "text", text: "ok" }],
        text: "ok",
        stopReason: "end_turn",
      }
    }
    const runtime = createRuntime()
    const session = runtime.resumeSession("sid-s1-rewind", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })
    for await (const _ of session.run("new-u3")) {
      // drain
    }
    const wireAssistants = seen[0].messages.filter((m) => m.role === "assistant")
    expect(wireAssistants.length).toBe(3)
    for (const a of wireAssistants) {
      expect(hasThinking(a)).toBe(true)
    }

    // history_edit after thinking_policy also clamps keepFromAssistantIndex to 0.
    const editedRecords: SessionRecord[] = [
      {
        kind: "thinking_policy",
        ts: "2026-12-23T00:00:00.000Z",
        mode: "keep",
        ladderStep: "keep",
        keepFromAssistantIndex: 9,
      },
      {
        kind: "history_edit",
        ts: "2026-12-23T00:01:00.000Z",
        targetUserId: "u0",
        backupSid: "sid-backup",
        droppedRecordCount: 16,
      },
    ]
    expect(lastThinkingPolicy(editedRecords)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 0,
    })
    runtime.close()
  })
})
