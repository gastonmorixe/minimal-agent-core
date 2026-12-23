/**
 * End-to-end resume tests for `initialThinkingPolicy` plumbing and the
 * `strip -> keep` resume normalization rule across `AgentCore` and
 * `createRuntime().resumeSession`.
 *
 * @module sdk/thinking-policy-resume.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { lastThinkingPolicy, loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

const THINKING_400 =
  "Provider API 400: messages.1.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified."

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
  thinking: label,
  signature: `sig-${label}`,
})

const hasThinking = (m: Message): boolean =>
  typeof m.content !== "string" && m.content.some((b) => b.type === "thinking")

function captureTransport(replies: Array<StreamedResponse | Error>): {
  seen: SendOptions[]
  sendFn: TransportFn
} {
  const seen: SendOptions[] = []
  const sendFn: TransportFn = async function* (opts) {
    seen.push(opts)
    const next = replies.shift()
    if (next instanceof Error) throw next
    const response: StreamedResponse = next ?? {
      blocks: [think("t-new"), { type: "text", text: "ok" }],
      text: "ok",
      stopReason: "end_turn",
    }
    return response
  }
  return { seen, sendFn }
}

const tempDirs: string[] = []
function tempSessionsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-thinking-resume-"))
  tempDirs.push(dir)
  return dir
}

/** Seed a session on disk with two prior assistant turns carrying thinking blocks. */
function seedTwoTurnSession(
  dir: string,
  sid: string,
  policy?: Parameters<SessionStore["appendThinkingPolicy"]>[0],
): void {
  const store = SessionStore.open({
    sid,
    model: "keep-msg",
    cwd: "/tmp/work",
    systemHash: "sys",
    toolsHash: "tools",
    agentVersion: "test",
    dir,
  })
  if (policy) store.appendThinkingPolicy(policy)
  store.appendUser("turn 1")
  store.appendAssistant([think("t0"), { type: "text", text: "reply 1" }], "end_turn")
  store.appendUser("turn 2")
  store.appendAssistant([think("t1"), { type: "text", text: "reply 2" }], "end_turn")
}

async function drainRun(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _entry of iter) {
    // consume run entries
  }
}

afterEach(() => {
  clearModelRegistry()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("thinking_policy resume and strip-to-keep normalization", () => {
  it("normalizes a legacy session (no thinking_policy) once on resume under keep and keeps newest thinking", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-legacy")

    const runtime = createRuntime()
    const { seen, sendFn } = captureTransport([
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
      {
        blocks: [think("t3"), { type: "text", text: "reply 4" }],
        text: "reply 4",
        stopReason: "end_turn",
      },
    ])
    const session = runtime.resumeSession("sid-legacy", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    // Startup normalization: older assistant (index 1) lost thinking, newest (index 3) kept it.
    const initialHistory = session.agentCore().history()
    expect(hasThinking(initialHistory[1])).toBe(false)
    expect(hasThinking(initialHistory[3])).toBe(true)

    // First resumed request is legal under keep: never re-adds t0, keeps t1.
    await drainRun(session.run("turn 3"))
    expect(seen.length).toBe(1)
    expect(hasThinking(seen[0].messages[1])).toBe(false)
    expect(hasThinking(seen[0].messages[3])).toBe(true)

    // Subsequent turns run append-only keep: both t1 and t2 stay intact.
    await drainRun(session.run("turn 4"))
    expect(seen.length).toBe(2)
    expect(hasThinking(seen[1].messages[1])).toBe(false)
    expect(hasThinking(seen[1].messages[3])).toBe(true)
    expect(hasThinking(seen[1].messages[5])).toBe(true)

    // The active keep policy was persisted with the cut boundary so the next resume keeps A1 stripped.
    const loaded = loadSession("sid-legacy", dir)
    expect(lastThinkingPolicy(loaded.records)).toMatchObject({
      kind: "thinking_policy",
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 1,
    })
    runtime.close()
  })

  it("persists the strip -> keep cut boundary across multiple resumes so A1 never re-adds thinking", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    // Legacy session with A1(t0) and A2(t1).
    seedTwoTurnSession(dir, "sid-multi-resume")

    const runtime = createRuntime()
    // Resume #1 under keep: A1 stripped, A2 kept, adds A3(t2).
    const first = captureTransport([
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
    ])
    const session1 = runtime.resumeSession("sid-multi-resume", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: first.sendFn,
    })
    await drainRun(session1.run("turn 3"))
    expect(hasThinking(first.seen[0].messages[1])).toBe(false)
    expect(hasThinking(first.seen[0].messages[3])).toBe(true)
    session1.close()

    expect(lastThinkingPolicy(loadSession("sid-multi-resume", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 1,
    })

    // Resume #2 under keep: A1 STILL has NO thinking, while A2 and A3 keep thinking.
    const second = captureTransport([
      {
        blocks: [think("t3"), { type: "text", text: "reply 4" }],
        text: "reply 4",
        stopReason: "end_turn",
      },
    ])
    const session2 = runtime.resumeSession("sid-multi-resume", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: second.sendFn,
    })
    const resumedHistory = session2.agentCore().history()
    expect(hasThinking(resumedHistory[1])).toBe(false)
    expect(hasThinking(resumedHistory[3])).toBe(true)
    expect(hasThinking(resumedHistory[5])).toBe(true)

    await drainRun(session2.run("turn 4"))
    expect(second.seen.length).toBe(1)
    expect(hasThinking(second.seen[0].messages[1])).toBe(false)
    expect(hasThinking(second.seen[0].messages[3])).toBe(true)
    expect(hasThinking(second.seen[0].messages[5])).toBe(true)
    runtime.close()
  })

  it("latches and persists provider-healed thinkingStripped immediately and sends turn 2 stripped", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const runtime = createRuntime()
    const { seen, sendFn } = captureTransport([
      {
        blocks: [think("t0"), { type: "text", text: "reply 1" }],
        text: "reply 1",
        stopReason: "end_turn",
        thinkingStripped: true,
      },
      {
        blocks: [think("t1"), { type: "text", text: "reply 2" }],
        text: "reply 2",
        stopReason: "end_turn",
      },
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
    ])

    const session = runtime.openSession({
      id: "sid-provider-healed",
      auth: AUTH,
      model: "keep-msg",
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    // Turn 1: provider returns thinkingStripped: true -> latches strip with reason "provider-healed".
    await drainRun(session.run("turn 1"))
    const afterTurn1 = loadSession("sid-provider-healed", dir).records.filter(
      (r) => r.kind === "thinking_policy",
    )
    expect(afterTurn1.length).toBe(1)
    expect(afterTurn1[0]).toMatchObject({
      kind: "thinking_policy",
      mode: "strip",
      ladderStep: "strip",
      reason: "provider-healed",
    })

    // Turn 2 and Turn 3: sent stripped (keepThinking = false), no extra thinking_policy records.
    await drainRun(session.run("turn 2"))
    await drainRun(session.run("turn 3"))
    expect(seen.length).toBe(3)
    expect(hasThinking(seen[2].messages[1])).toBe(false)
    expect(hasThinking(seen[2].messages[3])).toBe(true)

    const allPolicies = loadSession("sid-provider-healed", dir).records.filter(
      (r) => r.kind === "thinking_policy",
    )
    expect(allPolicies.length).toBe(1)
    runtime.close()
  })

  it("plain config switch from keep to strip does not latch failure when resumed under keep", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const runtime = createRuntime()

    // Session runs under keep.
    const run1 = captureTransport([
      { blocks: [think("t0"), { type: "text", text: "r1" }], text: "r1", stopReason: "end_turn" },
    ])
    const s1 = runtime.openSession({
      id: "sid-config-switch",
      auth: AUTH,
      model: "keep-msg",
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: run1.sendFn,
    })
    await drainRun(s1.run("turn 1"))
    s1.close()
    expect(lastThinkingPolicy(loadSession("sid-config-switch", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
    })

    // Switch config to strip and send a turn -> persists { mode: "strip", ladderStep: "keep" } with NO reason.
    const run2 = captureTransport([
      { blocks: [think("t1"), { type: "text", text: "r2" }], text: "r2", stopReason: "end_turn" },
    ])
    const s2 = runtime.resumeSession("sid-config-switch", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "strip",
      persist: { dir },
      sendFn: run2.sendFn,
    })
    await drainRun(s2.run("turn 2"))
    s2.close()
    const afterStrip = lastThinkingPolicy(loadSession("sid-config-switch", dir).records)
    expect(afterStrip).toMatchObject({
      mode: "strip",
      ladderStep: "keep",
    })
    expect(afterStrip?.reason).toBeUndefined()

    // Resume again under keep -> NOT latched; keeps thinking for new turns while honoring cut boundary.
    const run3 = captureTransport([
      { blocks: [think("t2"), { type: "text", text: "r3" }], text: "r3", stopReason: "end_turn" },
      { blocks: [think("t3"), { type: "text", text: "r4" }], text: "r4", stopReason: "end_turn" },
    ])
    const s3 = runtime.resumeSession("sid-config-switch", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: run3.sendFn,
    })
    await drainRun(s3.run("turn 3"))
    await drainRun(s3.run("turn 4"))
    expect(run3.seen.length).toBe(2)
    // t0 was before the strip -> keep cut boundary (stripped); t1 and t2 are kept!
    expect(hasThinking(run3.seen[1].messages[1])).toBe(false)
    expect(hasThinking(run3.seen[1].messages[3])).toBe(true)
    expect(hasThinking(run3.seen[1].messages[5])).toBe(true)
    expect(lastThinkingPolicy(loadSession("sid-config-switch", dir).records)).toMatchObject({
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 1,
    })
    runtime.close()
  })

  it("applies the same strip-once startup normalization for a session saved with mode: strip and keeps the latch active", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-explicit-strip", {
      mode: "strip",
      ladderStep: "strip",
      reason: "thinking_rejected",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 0,
    })

    const runtime = createRuntime()
    const { seen, sendFn } = captureTransport([
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
      {
        blocks: [think("t3"), { type: "text", text: "reply 4" }],
        text: "reply 4",
        stopReason: "end_turn",
      },
    ])
    const session = runtime.resumeSession("sid-explicit-strip", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    // Startup normalization strips t0 and keeps t1.
    const initialHistory = session.agentCore().history()
    expect(hasThinking(initialHistory[1])).toBe(false)
    expect(hasThinking(initialHistory[3])).toBe(true)

    // Latched fallback stays active: turn 4 strips t1 as well (keepsThinkingHistory is false).
    await drainRun(session.run("turn 3"))
    await drainRun(session.run("turn 4"))
    expect(seen.length).toBe(2)
    expect(hasThinking(seen[0].messages[1])).toBe(false)
    expect(hasThinking(seen[0].messages[3])).toBe(true)
    expect(hasThinking(seen[1].messages[1])).toBe(false)
    expect(hasThinking(seen[1].messages[3])).toBe(false)
    expect(hasThinking(seen[1].messages[5])).toBe(true)

    // Persisted latch metadata stays intact (not overwritten with mode: keep).
    expect(lastThinkingPolicy(loadSession("sid-explicit-strip", dir).records)).toMatchObject({
      mode: "strip",
      ladderStep: "strip",
      reason: "thinking_rejected",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 0,
    })
    runtime.close()
  })

  it("preserves a latched strip_all policy across runtime.resumeSession", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-strip-all", {
      mode: "strip",
      ladderStep: "strip_all",
      reason: "second_rejection",
      reprobeAfterCompactions: 4,
      compactionsSinceLatch: 1,
    })

    const runtime = createRuntime()
    const { seen, sendFn } = captureTransport([
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
      {
        blocks: [think("t3"), { type: "text", text: "reply 4" }],
        text: "reply 4",
        stopReason: "end_turn",
      },
    ])
    const session = runtime.resumeSession("sid-strip-all", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    await drainRun(session.run("turn 3"))
    await drainRun(session.run("turn 4"))
    expect(hasThinking(seen[1].messages[3])).toBe(false)
    expect(lastThinkingPolicy(loadSession("sid-strip-all", dir).records)).toMatchObject({
      mode: "strip",
      ladderStep: "strip_all",
      reason: "second_rejection",
      reprobeAfterCompactions: 4,
      compactionsSinceLatch: 1,
    })
    runtime.close()
  })

  it("preserves full prior thinking untouched when resuming a mode:keep / ladderStep:keep session under keep", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-keep-keep", {
      mode: "keep",
      ladderStep: "keep",
    })

    const runtime = createRuntime()
    const { seen, sendFn } = captureTransport([
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
    ])
    const session = runtime.resumeSession("sid-keep-keep", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    // Both t0 and t1 stay intact on startup and on the wire.
    const initialHistory = session.agentCore().history()
    expect(hasThinking(initialHistory[1])).toBe(true)
    expect(hasThinking(initialHistory[3])).toBe(true)

    await drainRun(session.run("turn 3"))
    expect(seen.length).toBe(1)
    expect(hasThinking(seen[0].messages[1])).toBe(true)
    expect(hasThinking(seen[0].messages[3])).toBe(true)
    runtime.close()
  })

  it("persists a fallback latch after a thinking 400 so a subsequent resumeSession stays latched", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-latch-roundtrip", {
      mode: "keep",
      ladderStep: "keep",
    })

    const runtime = createRuntime()
    const first = captureTransport([
      new Error(THINKING_400),
      {
        blocks: [think("t2"), { type: "text", text: "reply 3" }],
        text: "reply 3",
        stopReason: "end_turn",
      },
    ])
    const session1 = runtime.resumeSession("sid-latch-roundtrip", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: first.sendFn,
    })
    await drainRun(session1.run("turn 3"))
    expect(first.seen.length).toBe(2)
    expect(hasThinking(first.seen[0].messages[1])).toBe(true)
    expect(hasThinking(first.seen[1].messages[1])).toBe(false)
    session1.close()

    const persisted = lastThinkingPolicy(loadSession("sid-latch-roundtrip", dir).records)
    expect(persisted).toMatchObject({
      mode: "strip",
      ladderStep: "strip",
      reprobeAfterCompactions: 1,
      compactionsSinceLatch: 0,
    })
    expect(persisted?.reason).toContain("cannot be modified")

    // Resume again under keep: the persisted latch prevents keep from firing.
    const second = captureTransport([
      {
        blocks: [think("t3"), { type: "text", text: "reply 4" }],
        text: "reply 4",
        stopReason: "end_turn",
      },
    ])
    const session2 = runtime.resumeSession("sid-latch-roundtrip", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn: second.sendFn,
    })
    await drainRun(session2.run("turn 4"))
    expect(second.seen.length).toBe(1)
    expect(hasThinking(second.seen[0].messages[1])).toBe(false)
    expect(hasThinking(second.seen[0].messages[3])).toBe(false)
    expect(hasThinking(second.seen[0].messages[5])).toBe(true)
    runtime.close()
  })

  it("writes no thinking_policy record for a default strip session", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    const runtime = createRuntime()
    const { sendFn } = captureTransport([
      { blocks: [think("t0"), { type: "text", text: "hi" }], text: "hi", stopReason: "end_turn" },
    ])
    const session = runtime.openSession({
      id: "sid-default-strip",
      auth: AUTH,
      model: "keep-msg",
      providerId: "test-provider",
      persist: { dir },
      sendFn,
    })
    await drainRun(session.run("hello"))
    expect(lastThinkingPolicy(loadSession("sid-default-strip", dir).records)).toBeUndefined()
    runtime.close()
  })

  it("persists the fallback latch even if the turn aborts immediately after latching", async () => {
    registerModel(keepAllEntry("keep-msg"))
    const dir = tempSessionsDir()
    seedTwoTurnSession(dir, "sid-abort-after-latch", { mode: "keep", ladderStep: "keep" })

    const ac = new AbortController()
    let calls = 0
    const sendFn: TransportFn = async function* () {
      calls++
      if (calls === 1) throw new Error(THINKING_400)
      ac.abort()
      const abortErr = new Error("aborted")
      abortErr.name = "AbortError"
      throw abortErr
    }

    const runtime = createRuntime()
    const session = runtime.resumeSession("sid-abort-after-latch", {
      auth: AUTH,
      providerId: "test-provider",
      thinkingHistory: "keep",
      persist: { dir },
      sendFn,
    })

    await expect(drainRun(session.run("turn 3", { signal: ac.signal }))).rejects.toThrow()
    expect(calls).toBe(2)
    expect(lastThinkingPolicy(loadSession("sid-abort-after-latch", dir).records)).toMatchObject({
      mode: "strip",
      ladderStep: "strip",
      reprobeAfterCompactions: 1,
      compactionsSinceLatch: 0,
    })
    runtime.close()
  })
})
