/**
 * The `origin` field of a `user` record (rewind spec 5.1, U-CORE-03): each
 * entry point writes it, and a record of an older build reads with none.
 *
 * @module session/session-store.origin.test
 */

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { SyntheticTextProvider } from "../../plugin-api/src/types/synthetic-text.ts"
import { SessionPersistenceAdapter } from "../adapters/session-persistence-adapter.ts"
import type { AuthResult } from "../auth/auth.ts"
import { ToolArgsRunawayError } from "../llm/codec/tool-arg-guard.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"
import { AgentCore, type TurnResult } from "../sdk/agent-core.ts"
import type { InputQueuePort } from "../sdk/host-ports.ts"
import type { AgentCoreConfig } from "../sdk/ports.ts"
import { harnessOrigin } from "../sdk/turn-input.ts"
import { WRAP_UP_REASON } from "../sdk/wrap-up.ts"

import { loadSession } from "./session-restore.ts"
import {
  parseLines,
  SessionStore,
  type UserRecord,
  type UserRecordOrigin,
} from "./session-store.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const SID = "origin-session"

const DONE: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function openStore(): { dir: string; store: SessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "ma-origin-"))
  dirs.push(dir)
  const store = SessionStore.open({
    sid: SID,
    model: "test",
    cwd: "/project",
    systemHash: "system",
    toolsHash: "tools",
    agentVersion: "0",
    dir,
  })
  return { dir, store }
}

function userRecords(store: SessionStore): UserRecord[] {
  const { records } = parseLines(readFileSync(store.path, "utf8"))
  return records.filter((r): r is UserRecord => r.kind === "user")
}

function toolRound(id: string): StreamedResponse {
  return {
    blocks: [{ type: "tool_use", id, name: "Bash", input: {} }],
    text: "",
    stopReason: "tool_use",
  }
}

/** A transport that gives each response in order. An `Error` entry is thrown. */
function script(steps: Array<StreamedResponse | Error>): {
  sendFn: TransportFn
  sent: SendOptions[]
} {
  const sent: SendOptions[] = []
  const sendFn: TransportFn = async function* (opts) {
    sent.push(opts)
    yield ""
    const step = steps[sent.length - 1] ?? DONE
    if (step instanceof Error) throw step
    return step
  }
  return { sendFn, sent }
}

function coreOver(store: SessionStore, sendFn: TransportFn, over: Partial<AgentCoreConfig> = {}) {
  let now = 1_000_000
  return new AgentCore({
    auth: AUTH,
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    sessionPersistence: new SessionStorePersistence(store),
    retry: { clock: { now: () => now, sleep: async (ms) => void (now += ms) }, random: () => 0 },
    sendFn,
    ...over,
  })
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

/** A host queue that gives one group of rows at each tool boundary. */
function queueOf(groups: Array<{ text: string; origin: UserRecordOrigin }>): InputQueuePort {
  let last: UserRecordOrigin | undefined
  return {
    take: () => {
      const group = groups.shift()
      last = group?.origin
      return group?.text ?? null
    },
    lastOrigin: () => last,
  }
}

describe("SessionStore.appendUser origin", () => {
  it("appendUser with an origin writes the field, and with no origin writes no field", () => {
    const { store } = openStore()
    const now = new Date("2027-01-01T00:00:00.000Z")
    const id = store.appendUser("digest", now, { source: "inject", injectSource: "subagents:wave" })
    store.appendUser("plain", now)
    const [first, second] = userRecords(store)
    expect(first).toEqual({
      kind: "user",
      ts: now.toISOString(),
      content: "digest",
      id,
      origin: { source: "inject", injectSource: "subagents:wave" },
    })
    expect(Object.keys(second ?? {})).not.toContain("origin")
  })

  it("reads a file with old records and new records: same text, same order", () => {
    const { dir, store } = openStore()
    const old = { kind: "user", ts: "2026-01-01T00:00:00.000Z", content: "old prompt", id: "old-1" }
    appendFileSync(store.path, `${JSON.stringify(old)}\n`)
    store.appendAssistant([{ type: "text", text: "a1" }], "end_turn")
    store.appendUser("new prompt", new Date(), { source: "user", midTurn: true })
    const loaded = loadSession(SID, dir)
    expect(loaded.dropped).toEqual([])
    expect(userRecords(store).map((r) => r.origin)).toEqual([
      undefined,
      { source: "user", midTurn: true },
    ])
    // The fold reads only `content`: the field never reaches the model history.
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    expect(JSON.stringify(loaded.messages)).toContain("old prompt")
    expect(JSON.stringify(loaded.messages)).toContain("new prompt")
    expect(JSON.stringify(loaded.messages)).not.toContain("midTurn")
  })

  it.each([
    ["SessionPersistenceAdapter", SessionPersistenceAdapter],
    ["SessionStorePersistence", SessionStorePersistence],
  ] as const)("%s passes the origin to the store", (_name, Adapter) => {
    const { store } = openStore()
    const adapter = new Adapter(store)
    adapter.appendUser("typed", { source: "user" })
    adapter.appendUser("unknown")
    expect(userRecords(store).map((r) => r.origin)).toEqual([{ source: "user" }, undefined])
  })
})

describe("AgentCore.run origin", () => {
  it("writes the run option on the prompt record, and never sends it", async () => {
    const { store } = openStore()
    const { sendFn, sent } = script([DONE])
    const core = coreOver(store, sendFn)
    await drain(core.run("go", { origin: { source: "expand" } }))
    expect(userRecords(store).map((r) => r.origin)).toEqual([{ source: "expand" }])
    expect(Object.keys(sent[0] ?? {})).not.toContain("origin")
  })

  it("Session.run forwards the origin to the record", async () => {
    const { store } = openStore()
    const runtime = createRuntime()
    const session = runtime.openSession({
      auth: AUTH,
      model: "test-model",
      sendFn: script([DONE]).sendFn,
      sessionPersistence: new SessionStorePersistence(store),
    })
    for await (const _entry of session.run("go", { origin: { source: "command" } })) {
      // drain
    }
    runtime.close()
    expect(userRecords(store).map((r) => r.origin)).toEqual([{ source: "command" }])
  })

  it("writes no origin when the host gives none, also with the option `source`", async () => {
    const { store } = openStore()
    await drain(coreOver(store, script([DONE]).sendFn).run("go", { source: "cron:1" }))
    expect(userRecords(store).map((r) => r.origin)).toEqual([undefined])
  })

  it("a mid-turn text gets the origin of its take, plus midTurn", async () => {
    const { store } = openStore()
    const inputQueue = queueOf([
      { text: "typed while busy", origin: { source: "user" } },
      { text: "digest", origin: { source: "inject", injectSource: "subagent:A1" } },
    ])
    const { sendFn } = script([toolRound("t1"), toolRound("t2"), DONE])
    const core = coreOver(store, sendFn, { ports: { inputQueue } })
    await drain(core.run("go", { origin: { source: "user" } }))
    const records = userRecords(store)
    // A typed group and an injected group are 2 records, each with one origin.
    expect(records.map((r) => r.origin)).toEqual([
      { source: "user" },
      { source: "user", midTurn: true },
      { source: "inject", injectSource: "subagent:A1", midTurn: true },
    ])
    expect(JSON.stringify(records[1]?.content)).toContain("typed while busy")
    expect(JSON.stringify(records[2]?.content)).toContain("digest")
  })

  it("reads lastOrigin directly after take, before the queued prompt hook waits", async () => {
    const { store } = openStore()
    let last: UserRecordOrigin = { source: "user" }
    let text: string | null = "typed"
    const inputQueue: InputQueuePort = {
      take: () => {
        const taken = text
        text = null
        return taken
      },
      lastOrigin: () => last,
    }
    const core = coreOver(store, script([toolRound("t1"), DONE]).sendFn, {
      ports: { inputQueue },
      lifecycle: {
        beforeQueuedPrompt: async (payload) => {
          last = { source: "inject" }
          return { action: "allow", payload }
        },
      },
    })
    await drain(core.run("go"))
    expect(userRecords(store)[1]?.origin).toEqual({ source: "user", midTurn: true })
  })

  it("a queue with no lastOrigin gives a mid-turn record with no origin", async () => {
    const { store } = openStore()
    const texts = ["queued"]
    const inputQueue: InputQueuePort = { take: () => texts.shift() ?? null }
    const { sendFn } = script([toolRound("t1"), DONE])
    await drain(coreOver(store, sendFn, { ports: { inputQueue } }).run("go"))
    const records = userRecords(store)
    expect(records).toHaveLength(2)
    expect(records[1]?.origin).toBeUndefined()
  })

  it("a round record with hook context only is harness text", async () => {
    const { store } = openStore()
    const { sendFn } = script([toolRound("t1"), DONE])
    const core: AgentCore = coreOver(store, sendFn, {
      toolExecutor: {
        execute: async () => {
          core.addSessionContext(["branch main"])
          return { content: "ok", isError: false }
        },
      },
    })
    await drain(core.run("go", { origin: { source: "user" } }))
    expect(userRecords(store).map((r) => r.origin)).toEqual([
      { source: "user" },
      { source: "harness", injectSource: "hook", midTurn: true },
    ])
  })

  it("the runaway note is harness text", async () => {
    const { store } = openStore()
    const provider: SyntheticTextProvider = {
      kinds: ["runtime.tool_args_runaway"],
      text: () => "NOTE",
    }
    const error = new ToolArgsRunawayError({
      tool: "Task",
      field: "id",
      bytes: 4096,
      codePoints: ["U+200B"],
      rule: "repeat",
    })
    const core = coreOver(store, script([error, DONE]).sendFn, {
      syntheticTextProviders: [provider],
    })
    await drain(core.run("go", { origin: { source: "user" } }))
    expect(userRecords(store).map((r) => r.origin)).toEqual([
      { source: "user" },
      { source: "harness", injectSource: "runaway" },
    ])
  })

  it("the wrap-up note is harness text", async () => {
    const { store } = openStore()
    const ac = new AbortController()
    let sends = 0
    const sendFn: TransportFn = async function* () {
      yield ""
      if (++sends > 1) return DONE
      ac.abort({ ...WRAP_UP_REASON, text: "Report now." })
      throw Object.assign(new Error("aborted"), { name: "AbortError" })
    }
    const result = await drain(
      coreOver(store, sendFn).run("go", { signal: ac.signal, origin: { source: "user" } }),
    )
    expect(result.outcome).toBe("truncated")
    expect(userRecords(store).map((r) => r.origin)).toEqual([
      { source: "user" },
      { source: "harness", injectSource: "wrap-up" },
    ])
  })

  it("a stop hook note is harness text with the hook id", async () => {
    const { store } = openStore()
    let halts = 0
    const core = coreOver(store, script([DONE, DONE]).sendFn, {
      lifecycle: {
        beforeTurnStop: async (payload) =>
          ++halts === 1 ? { action: "deny", reason: "keep going" } : { action: "allow", payload },
      },
    })
    await drain(core.run("go", { origin: { source: "user" } }))
    const origin = userRecords(store)[1]?.origin
    expect(origin?.source).toBe("harness")
    expect(origin?.injectSource).toStartWith("hook:")
    expect(origin?.injectSource).toContain("turn.willStop")
  })
})

describe("harnessOrigin", () => {
  it("names the hook, else the kind of the first marked block, else nothing", () => {
    const block = (sideband?: { kind: string; origin?: string }) => ({
      type: "text" as const,
      text: "x",
      ...(sideband ? { sideband } : {}),
    })
    expect(harnessOrigin([block({ kind: "policy", origin: "my-hook" })])).toEqual({
      source: "harness",
      injectSource: "hook:my-hook",
    })
    expect(harnessOrigin([block(), block({ kind: "max-tokens-continue" })])).toEqual({
      source: "harness",
      injectSource: "max-tokens-continue",
    })
    expect(harnessOrigin([block()])).toEqual({ source: "harness" })
  })

  it("keeps the label to 64 characters", () => {
    const origin = "h".repeat(200)
    const got = harnessOrigin([{ type: "text", text: "x", sideband: { kind: "policy", origin } }])
    expect(got.injectSource).toHaveLength(64)
  })
})
