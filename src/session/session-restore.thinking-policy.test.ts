/**
 * Session persistence, restore, and fork coverage for `thinking_policy` records.
 *
 * @module session/session-restore.thinking-policy.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { SessionPersistenceAdapter } from "../adapters/session-persistence-adapter.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"

import {
  foldRecordsForDisplay,
  foldRecordsForModel,
  hasPriorAssistantMessages,
  lastThinkingPolicy,
  loadSession,
  loadSessionFromText,
} from "./session-restore.ts"
import {
  isThinkingPolicyRecord,
  type SessionRecord,
  SessionStore,
  type ThinkingPolicyRecord,
} from "./session-store.ts"

describe("thinking_policy persistence, restore, and fork", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ma-thinking-policy-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const openOpts = (sid: string) => ({
    sid,
    model: "test-model",
    cwd: "/tmp/work",
    systemHash: "sys1",
    toolsHash: "tools1",
    agentVersion: "0.1.0",
    dir,
    now: () => new Date("2026-12-01T00:00:00.000Z"),
  })

  it("appends a thinking_policy record and restores it via loadSession and lastThinkingPolicy", () => {
    const store = SessionStore.open(openOpts("sid-single"))
    store.appendUser("hello", new Date("2026-12-01T00:00:01.000Z"))
    store.appendThinkingPolicy(
      {
        mode: "strip",
        ladderStep: "strip",
        reason: "thinking_rejected",
        reprobeAfterCompactions: 2,
        compactionsSinceLatch: 0,
      },
      new Date("2026-12-01T00:00:02.000Z"),
    )
    store.appendAssistant(
      [{ type: "text", text: "world" }],
      "end_turn",
      undefined,
      new Date("2026-12-01T00:00:03.000Z"),
    )

    const loaded = loadSession("sid-single", dir)
    expect(loaded.dropped).toEqual([])
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(loaded.displayMessages.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(lastThinkingPolicy(loaded.records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:02.000Z",
      mode: "strip",
      ladderStep: "strip",
      reason: "thinking_rejected",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 0,
    })
  })

  it("returns the latest thinking_policy record when multiple transitions exist", () => {
    const store = SessionStore.open(openOpts("sid-multi"))
    store.appendThinkingPolicy({
      ts: "2026-12-01T00:00:01.000Z",
      mode: "keep",
      ladderStep: "keep",
      reason: "initial",
    })
    store.appendThinkingPolicy({
      ts: "2026-12-01T00:00:02.000Z",
      mode: "strip",
      ladderStep: "strip",
      reason: "first_rejection",
      reprobeAfterCompactions: 3,
      compactionsSinceLatch: 0,
    })
    store.appendThinkingPolicy({
      ts: "2026-12-01T00:00:03.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "second_rejection",
      reprobeAfterCompactions: 5,
      compactionsSinceLatch: 1,
    })

    const loaded = loadSession("sid-multi", dir)
    expect(lastThinkingPolicy(loaded.records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:03.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "second_rejection",
      reprobeAfterCompactions: 5,
      compactionsSinceLatch: 1,
    })
  })

  it("preserves thinking_policy records verbatim across SessionStore.fork", () => {
    const parent = SessionStore.open(openOpts("sid-parent"))
    parent.appendUser("prompt 1", new Date("2026-12-01T00:00:01.000Z"))
    parent.appendAssistant(
      [{ type: "text", text: "reply 1" }],
      "end_turn",
      undefined,
      new Date("2026-12-01T00:00:02.000Z"),
    )
    parent.appendThinkingPolicy({
      ts: "2026-12-01T00:00:03.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "latched_on_400",
      reprobeAfterCompactions: 4,
      compactionsSinceLatch: 2,
    })

    SessionStore.fork({
      srcSid: "sid-parent",
      dstSid: "sid-fork",
      model: "test-model",
      cwd: "/tmp/work",
      systemHash: "sys1",
      toolsHash: "tools1",
      agentVersion: "0.1.0",
      dir,
      now: () => new Date("2026-12-01T00:01:00.000Z"),
    })

    const parentLoaded = loadSession("sid-parent", dir)
    const forkLoaded = loadSession("sid-fork", dir)
    expect(lastThinkingPolicy(forkLoaded.records)).toEqual(lastThinkingPolicy(parentLoaded.records))
    expect(lastThinkingPolicy(forkLoaded.records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:03.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "latched_on_400",
      reprobeAfterCompactions: 4,
      compactionsSinceLatch: 2,
    })
    expect(forkLoaded.messages).toEqual(parentLoaded.messages)
  })

  it("keeps backwards compatibility for older session JSONL without thinking_policy", () => {
    const legacyLines = [
      JSON.stringify({
        kind: "meta",
        formatVersion: 1,
        sid: "sid-old",
        createdAt: "2026-01-01T00:00:00.000Z",
        model: "test-model",
        cwd: "/tmp/work",
        systemHash: "sys1",
        toolsHash: "tools1",
        agentVersion: "0.0.1",
      }),
      JSON.stringify({ kind: "user", ts: "2026-01-01T00:00:01.000Z", content: "hi", id: "u1" }),
      JSON.stringify({
        kind: "assistant",
        ts: "2026-01-01T00:00:02.000Z",
        content: [{ type: "text", text: "hello" }],
        stopReason: "end_turn",
      }),
    ].join("\n")

    const loaded = loadSessionFromText(legacyLines)
    expect(loaded.dropped).toEqual([])
    expect(lastThinkingPolicy(loaded.records)).toBeUndefined()
    expect(loaded.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ])
    expect(foldRecordsForModel(loaded.records)).toEqual(loaded.messages)
    expect(foldRecordsForDisplay(loaded.records)).toEqual(loaded.messages)
  })

  it("tolerates unknown future fields and skips malformed thinking_policy records", () => {
    const lines = [
      JSON.stringify({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:01.000Z",
        mode: "strip",
        ladderStep: "strip",
        futureFlag: true,
        futureNested: { version: 2 },
      }),
      JSON.stringify({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:02.000Z",
        mode: "invalid_mode",
        ladderStep: "strip",
      }),
      JSON.stringify({
        kind: "user",
        ts: "2026-12-01T00:00:03.000Z",
        content: "still works",
      }),
      JSON.stringify({
        kind: "assistant",
        ts: "2026-12-01T00:00:04.000Z",
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      }),
    ].join("\n")

    const loaded = loadSessionFromText(lines)
    expect(loaded.dropped).toEqual([])
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    const latest = lastThinkingPolicy(loaded.records)
    expect(latest).toMatchObject({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:01.000Z",
      mode: "strip",
      ladderStep: "strip",
    })
    expect(isThinkingPolicyRecord(latest)).toBe(true)
    expect(
      isThinkingPolicyRecord({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:01.000Z",
        mode: "strip",
        ladderStep: "unknown_step",
      }),
    ).toBe(false)
  })

  it("treats thinking_policy as pure metadata for cleanupIfUnused", () => {
    const store = SessionStore.open(openOpts("sid-meta-only"))
    store.appendThinkingPolicy({ mode: "strip", ladderStep: "strip" })
    expect(store.cleanupIfUnused()).toBe(true)
  })

  it("fork of a meta + thinking_policy-only session does not mark hasConversation", () => {
    const parent = SessionStore.open(openOpts("sid-parent-meta-only"))
    parent.appendThinkingPolicy({
      ts: "2026-12-01T00:00:01.000Z",
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 1,
    })

    const forked = SessionStore.fork({
      srcSid: "sid-parent-meta-only",
      dstSid: "sid-fork-meta-only",
      model: "test-model",
      cwd: "/tmp/work",
      systemHash: "sys1",
      toolsHash: "tools1",
      agentVersion: "0.1.0",
      dir,
      now: () => new Date("2026-12-01T00:01:00.000Z"),
    })

    expect(lastThinkingPolicy(loadSession("sid-fork-meta-only", dir).records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:01.000Z",
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 1,
    })
    expect(forked.cleanupIfUnused()).toBe(true)
  })

  it("validates and round-trips keepFromAssistantIndex on thinking_policy records", () => {
    const store = SessionStore.open(openOpts("sid-keep-from"))
    store.appendThinkingPolicy({
      ts: "2026-12-01T00:00:05.000Z",
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 2,
    })
    expect(lastThinkingPolicy(loadSession("sid-keep-from", dir).records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:05.000Z",
      mode: "keep",
      ladderStep: "keep",
      keepFromAssistantIndex: 2,
    })

    expect(
      isThinkingPolicyRecord({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:05.000Z",
        mode: "keep",
        ladderStep: "keep",
        keepFromAssistantIndex: 0,
      }),
    ).toBe(true)
    expect(
      isThinkingPolicyRecord({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:05.000Z",
        mode: "keep",
        ladderStep: "keep",
        keepFromAssistantIndex: -1,
      }),
    ).toBe(false)
    expect(
      isThinkingPolicyRecord({
        kind: "thinking_policy",
        ts: "2026-12-01T00:00:05.000Z",
        mode: "keep",
        ladderStep: "keep",
        keepFromAssistantIndex: 1.5,
      }),
    ).toBe(false)
  })

  it("forwards appendThinkingPolicy through SessionPersistenceAdapter and SessionStorePersistence", () => {
    const store1 = SessionStore.open(openOpts("sid-adapter"))
    const adapter = new SessionPersistenceAdapter(store1)
    adapter.appendThinkingPolicy({
      ts: "2026-12-01T00:00:10.000Z",
      mode: "keep",
      ladderStep: "keep",
      reason: "via_adapter",
    })
    expect(lastThinkingPolicy(loadSession("sid-adapter", dir).records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:10.000Z",
      mode: "keep",
      ladderStep: "keep",
      reason: "via_adapter",
    })

    const store2 = SessionStore.open(openOpts("sid-runtime-store"))
    const runtimePersistence = new SessionStorePersistence(store2)
    runtimePersistence.appendThinkingPolicy({
      ts: "2026-12-01T00:00:11.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "via_runtime",
      compactionsSinceLatch: 3,
    })
    expect(lastThinkingPolicy(loadSession("sid-runtime-store", dir).records)).toEqual({
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:11.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "via_runtime",
      compactionsSinceLatch: 3,
    })
  })

  it("detects prior assistant messages via hasPriorAssistantMessages", () => {
    const policyRec: ThinkingPolicyRecord = {
      kind: "thinking_policy",
      ts: "2026-12-01T00:00:01.000Z",
      mode: "strip",
      ladderStep: "strip",
    }
    const noAssistant: SessionRecord[] = [
      policyRec,
      { kind: "user", ts: "2026-12-01T00:00:02.000Z", content: "hello" },
    ]
    expect(hasPriorAssistantMessages(noAssistant)).toBe(false)

    const withAssistant: SessionRecord[] = [
      ...noAssistant,
      {
        kind: "assistant",
        ts: "2026-12-01T00:00:03.000Z",
        content: [{ type: "text", text: "hi" }],
        stopReason: "end_turn",
      },
    ]
    expect(hasPriorAssistantMessages(withAssistant)).toBe(true)

    const withCompactAssistant: SessionRecord[] = [
      {
        kind: "compact",
        ts: "2026-12-01T00:00:04.000Z",
        reason: "auto",
        compactKind: "local",
        messagesBefore: 4,
        messagesAfter: 2,
        replacementMessages: [
          { role: "user", content: "checkpoint" },
          { role: "assistant", content: "acked" },
        ],
      },
    ]
    expect(hasPriorAssistantMessages(withCompactAssistant)).toBe(true)
  })
})
