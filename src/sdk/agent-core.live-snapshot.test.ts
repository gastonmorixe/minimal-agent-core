/**
 * The live prefix snapshot in `AgentCore` (spec 5.3.2 rule 7, offline test
 * 5): a live turn commits a snapshot, and each non-append change to history
 * clears it. A tool list change and a mode change keep it.
 *
 * @module sdk/agent-core.live-snapshot.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { CanonicalEvent } from "../llm/canonical-events.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { transportSessionId } from "../llm/transport/canonical-send.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { NetworkClient, NetworkResponse } from "../network/index.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { LivePrefixSnapshot, LiveSnapshotHolder } from "./live-snapshot.ts"
import type { ModeProvider, ToolDefinition } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const PROV = "snap-prov"

const DONE: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function summaryResponse(): NetworkResponse {
  const events: CanonicalEvent[] = [
    {
      type: "message_start",
      messageId: "msg_snap",
      modelId: "model-a",
      initialUsage: { inputTokens: 1, outputTokens: 0 },
    },
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text: "SUMMARY" },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    { type: "message_stop" },
  ]
  return new NetworkResponse({
    status: 200,
    headers: { "content-type": "text/event-stream", "request-id": "req_snap" },
    transport: { id: "fake", protocol: "h2" },
    body: sseBodyFromEvents(events),
  })
}

interface Built {
  core: AgentCore
  sent: SendOptions[]
  tools: ToolDefinition[]
  setMode: (id: string) => void
}

function build(): Built {
  const sent: SendOptions[] = []
  const tools: ToolDefinition[] = []
  let mode = "default"
  const modeProvider = { activeModeId: () => mode } as unknown as ModeProvider
  const core = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: AUTH,
    model: "model-a",
    providerId: PROV,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => tools },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    modeProvider,
    diagnostics: createDiagnostics({ emit: () => {} }, { sessionId: "sid-live" }),
    cacheAnchor: false,
    networkClient: new NetworkClient({
      primary: { id: "fake", request: async () => summaryResponse() },
    }),
    sendFn: async function* (opts) {
      sent.push(opts)
      yield "done"
      return DONE
    },
  })
  return { core, sent, tools, setMode: (id) => (mode = id) }
}

function snapshotOf(core: AgentCore): LivePrefixSnapshot | undefined {
  return (core as unknown as { liveSnapshot: LiveSnapshotHolder }).liveSnapshot.current()
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

/** A core after one completed live turn, with a committed snapshot. */
async function afterTurn(): Promise<Built> {
  const built = build()
  expect((await drain(built.core.run("hello"))).outcome).toBe("completed")
  expect(snapshotOf(built.core)).toBeDefined()
  return built
}

beforeEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  registerTestProvider({
    id: PROV,
    displayName: "Snap Prov",
    models: [{ id: "model-a" }, { id: "model-b" }],
  })
})

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
})

describe("AgentCore live snapshot: commit", () => {
  it("starts with no snapshot and commits the wire request of a live turn", async () => {
    const built = build()
    expect(snapshotOf(built.core)).toBeUndefined()
    await drain(built.core.run("hello"))
    const snap = snapshotOf(built.core)
    const wire = built.sent.at(-1)
    // The transport sid (scope sid, else process sid), not the diagnostics sid.
    expect(snap?.sid).toBe(transportSessionId())
    expect(snap?.model).toBe("model-a")
    expect(snap?.providerId).toBe(PROV)
    expect(JSON.parse(snap?.json ?? "{}").messages).toEqual(
      JSON.parse(JSON.stringify(wire?.messages)),
    )
    expect(snap?.messageCount).toBe(wire?.messages.length)
  })
})

describe("AgentCore live snapshot: invalidation (test 5)", () => {
  it("replaceMessages clears it", async () => {
    const { core } = await afterTurn()
    core.replaceMessages(core.history().slice(0, 1))
    expect(snapshotOf(core)).toBeUndefined()
  })

  it("applyTarget (setModel) clears it", async () => {
    const { core } = await afterTurn()
    core.setModel("model-b")
    expect(snapshotOf(core)).toBeUndefined()
  })

  it("the end of a compaction clears it", async () => {
    const { core } = await afterTurn()
    await core.compact({ reason: "manual", mode: "local" })
    expect(snapshotOf(core)).toBeUndefined()
  })

  it("rollbackPendingTurn clears it only when it returns true", async () => {
    const { core } = await afterTurn()
    expect(core.rollbackPendingTurn()).toBe(false)
    expect(snapshotOf(core)).toBeDefined()
    core.messages.push({ role: "user", content: "pending" })
    expect(core.rollbackPendingTurn()).toBe(true)
    expect(snapshotOf(core)).toBeUndefined()
  })

  it("repairOrphanedToolUse clears it only when it repairs", async () => {
    const { core } = await afterTurn()
    expect(core.repairOrphanedToolUse()).toEqual([])
    expect(snapshotOf(core)).toBeDefined()
    core.messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: "tu_1", name: "Read", input: {} }],
    })
    expect(core.repairOrphanedToolUse()).toHaveLength(1)
    expect(snapshotOf(core)).toBeUndefined()
  })

  it("a tool list change and a mode change keep it", async () => {
    const { core, tools, setMode } = await afterTurn()
    const before = snapshotOf(core)
    tools.push({ name: "Read", description: "read", input_schema: { type: "object" } })
    setMode("plan")
    expect(snapshotOf(core)).toBe(before)
  })
})
