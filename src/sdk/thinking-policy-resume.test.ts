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

    // The active keep policy was persisted so the next resume preserves t1/t2/t3.
    const loaded = loadSession("sid-legacy", dir)
    expect(lastThinkingPolicy(loaded.records)).toMatchObject({
      kind: "thinking_policy",
      mode: "keep",
      ladderStep: "keep",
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
})
