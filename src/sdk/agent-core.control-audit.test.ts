/**
 * N2 / SPEC-FLEET-9: each target change of `AgentCore` writes one
 * `control_action` record (accepted or refused) with its transport sender,
 * and one Notice line for ma.log. The record holds no token or key.
 *
 * @module sdk/agent-core.control-audit.test
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { ControlActionEntry } from "../../plugin-api/src/types/control-action.ts"
import type { AuthResult } from "../auth/auth.ts"
import { type LogEvent, Severity } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  type ModelEntry,
  registerModel,
} from "../llm/model-registry.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"
import { loadSessionFromText } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"

import { AgentCore } from "./agent-core.ts"
import { controlAuditLine } from "./control-audit.ts"
import type { AgentCoreConfig, SessionPersistence } from "./ports.ts"

const SECRET = "sk-secret-token-123"
const AUTH: AuthResult = { type: "api-key", token: SECRET }
const P = "audit-provider"
const ZERO = {
  inputUSD: 0,
  outputUSD: 0,
  cacheWriteUSD: 0,
  cacheReadUSD: 0,
  webSearchPerCallUSD: 0,
}

function model(id: string): void {
  registerModel({
    id,
    providerId: P,
    surfaceId: "test",
    displayName: id,
    capabilities: {
      ...defaultCapabilities(),
      effort: { levels: ["low", "high"], default: "low" } as ModelEntry["capabilities"]["effort"],
    },
    pricing: ZERO,
  })
}

async function* endTurn(): AsyncGenerator<string, StreamedResponse, undefined> {
  yield "ok"
  const text = "ok"
  return { blocks: [{ type: "text", text }], text, stopReason: "end_turn" } as StreamedResponse
}

function fakePersistence(records: ControlActionEntry[]): SessionPersistence {
  return {
    appendUser: () => "u1",
    appendAssistant: () => undefined,
    appendToolResult: () => undefined,
    appendNote: () => undefined,
    appendRewind: () => undefined,
    appendControlAction: (e: ControlActionEntry) => records.push(e),
  } as unknown as SessionPersistence
}

function build(records: ControlActionEntry[], events: LogEvent[]): AgentCore {
  return new AgentCore({
    auth: AUTH,
    model: "model-a",
    providerId: P,
    systemPrompt: "",
    maxTokens: 1024,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    sendFn: endTurn,
    sessionPersistence: fakePersistence(records),
    diagnostics: createDiagnostics({ emit: (e) => events.push(e) }),
  } as unknown as AgentCoreConfig)
}

describe("AgentCore control_action audit (N2)", () => {
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
  })

  it("an accepted switch writes one record with the sender and a Notice line", () => {
    model("model-a")
    model("model-b")
    const records: ControlActionEntry[] = []
    const events: LogEvent[] = []
    const core = build(records, events)
    core.switchTarget({ model: "model-b", auth: AUTH }, { quiet: true, by: "lead:abc123" })
    expect(core.getModel()).toBe("model-b")
    expect(records).toEqual([
      {
        action: "switch_target",
        sender: "lead:abc123",
        target: `${P} model-b effort=default`,
        decision: "accepted",
      },
    ])
    const line = events.find((e) => e.source === "control.action")
    expect(line?.message).toBe(controlAuditLine(records[0]!))
    expect(line?.severity).toBe(Severity.Notice)
    expect(JSON.stringify([records, events])).not.toContain(SECRET)
  })

  it("no sender gives sender unknown (an old caller keeps working)", () => {
    model("model-a")
    model("model-b")
    const records: ControlActionEntry[] = []
    build(records, []).setModel("model-b")
    expect(records.map((r) => r.sender)).toEqual(["unknown"])
  })

  it("a refused switch writes a refused record, keeps the target, and throws", () => {
    model("model-a")
    const records: ControlActionEntry[] = []
    const core = build(records, [])
    expect(() => core.setEffort("ultra", { by: "web_token" })).toThrow()
    expect(core.getEffort()).toBeUndefined()
    expect(records).toEqual([
      {
        action: "switch_target",
        sender: "web_token",
        target: `${P} model-a effort=default`,
        decision: "refused",
        reason: "invalid_target",
      },
    ])
  })

  it("the session store writes the record, and restore skips it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-control-audit-"))
    try {
      const store = SessionStore.open({
        sid: "audit",
        model: "m",
        cwd: "/p",
        systemHash: "s",
        toolsHash: "t",
        agentVersion: "0",
        dir,
        lineage: null,
      })
      store.appendUser("hello")
      store.appendControlAction({
        action: "slash_command",
        sender: "inject:schedule",
        target: "/provider",
        decision: "refused",
        reason: "inject_source",
      })
      const text = readFileSync(store.path, "utf8")
      expect(text).toContain('"kind":"control_action"')
      expect(text).toContain('"sender":"inject:schedule"')
      const loaded = loadSessionFromText(text)
      expect(loaded.messages).toHaveLength(1)
      expect(loaded.dropped).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
