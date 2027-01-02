/**
 * Tests for durable `user_rollback` records, lazy one-shot supersede on next
 * submit, and RAM/disk rollback parity.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { ContentBlock, Message, SendOptions, StreamedResponse } from "../client/types.ts"
import { ToolArgsRunawayError } from "../llm/codec/tool-arg-guard.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"
import { AgentCore, type TurnResult } from "../sdk/agent-core.ts"
import { WRAP_UP_REASON } from "../sdk/wrap-up.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import {
  foldRecordsForModel,
  lastTurnRoundCheckpoint,
  loadSession,
  loadSessionFromText,
  repairMessages,
} from "./session-restore.ts"
import { type SessionRecord, SessionStore } from "./session-store.ts"

const AUTH: AuthResult = { type: "api-key", token: "test" }
const TS = "2026-12-24T12:00:00.000Z"

const BASE_OPEN_OPTS = {
  model: "test-model",
  cwd: "/tmp/x",
  systemHash: "h",
  toolsHash: "h",
  agentVersion: "test",
}

function make400Error(): Error {
  return Object.assign(new Error("400 bad request"), {
    errorClass: "permanent" as const,
    status: 400,
  })
}

async function drainRun(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

function textBlocksOf(msg: Message | undefined): string[] {
  if (!msg) return []
  if (typeof msg.content === "string") return [msg.content]
  return msg.content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
}

function makeFailing400SendFn(recorded?: Message[][]) {
  return async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse, undefined> {
    if (recorded) recorded.push(structuredClone(opts.messages))
    throw make400Error()
  }
}

function makeOkSendFn(reply = "ok") {
  return async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
    yield reply
    return {
      blocks: [{ type: "text", text: reply }],
      text: reply,
      stopReason: "end_turn",
    } as StreamedResponse
  }
}

describe("user_rollback and draft supersede", () => {
  it("1. resume with pendingDraft after tool_result -> submit B -> 400 -> rollback -> resume has single B and keeps tool_result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-1-"))
    const sid = "ur-case-1"

    // Seed disk: user("go"), assistant(tool_use: u1), tool_result(u1), unsent user("B").
    const store1 = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store1.appendUser([{ type: "text", text: "go" }])
    store1.appendAssistant(
      [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }],
      "tool_use",
    )
    store1.appendToolResult({
      type: "tool_result",
      tool_use_id: "u1",
      content: "files",
      is_error: false,
    })
    store1.appendUser([{ type: "text", text: "B" }])

    // Resume 1: pendingDraft === "B", tool_result preserved.
    const loaded1 = loadSession(sid, dir)
    expect(loaded1.pendingDraft).toBe("B")

    const store2 = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir, existsOk: true })
    const agent = await buildTestCore({
      auth: AUTH,
      sendFn: makeFailing400SendFn(),
      store: store2,
      initialMessages: loaded1.messages,
    })
    agent.notePendingDraftExtracted()

    // Submit restored draft "B", hit 400, rollback RAM.
    const res = await drainRun(agent.run("B"))
    expect(res.outcome).toBe("waiting")
    expect(agent.rollbackPendingTurn()).toBe(true)

    // Resume 2: pendingDraft must be "B" (1x, NOT "B\n\nB") and tool_result preserved.
    const loaded2 = loadSession(sid, dir)
    expect(loaded2.pendingDraft).toBe("B")
    const lastMsg = loaded2.messages.at(-1)
    expect(lastMsg?.role).toBe("user")
    const lastBlocks = Array.isArray(lastMsg?.content) ? lastMsg.content : []
    expect(lastBlocks.some((b) => b.type === "tool_result")).toBe(true)
  })

  it("2. resume with pendingDraft -> notePendingDraftExtracted -> exit without submitting preserves pendingDraft", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-2-"))
    const sid = "ur-case-2"

    const store1 = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store1.appendUser([{ type: "text", text: "go" }])
    store1.appendAssistant([{ type: "text", text: "hi" }], "end_turn")
    store1.appendUser([{ type: "text", text: "B" }])

    // Resume via runtime (which calls notePendingDraftExtracted when pendingDraft !== null)
    // and close without submitting.
    const runtime = createRuntime()
    const session = runtime.resumeSession(sid, {
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      sendFn: makeOkSendFn(),
      persist: { dir, cwd: "/tmp/x" },
    })
    session.close()
    runtime.close()

    // Resume again: "B" is still preserved and no user_rollback was written.
    const loaded = loadSession(sid, dir)
    expect(loaded.pendingDraft).toBe("B")
    expect(loaded.records.some((r) => r.kind === "user_rollback")).toBe(false)
  })

  it("3. resume with pendingDraft B -> submit B2 -> assistant ok -> resume has only B2 + ok", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-3-"))
    const sid = "ur-case-3"

    const store1 = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store1.appendUser([{ type: "text", text: "B" }])

    const loaded1 = loadSession(sid, dir)
    expect(loaded1.pendingDraft).toBe("B")
    expect(loaded1.messages).toHaveLength(0)

    const store2 = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir, existsOk: true })
    const agent = await buildTestCore({
      auth: AUTH,
      sendFn: makeOkSendFn("ok"),
      store: store2,
      initialMessages: loaded1.messages,
    })
    agent.notePendingDraftExtracted()

    const res = await drainRun(agent.run("B2"))
    expect(res.outcome).toBe("completed")

    const loaded2 = loadSession(sid, dir)
    expect(loaded2.pendingDraft).toBeNull()
    expect(loaded2.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(textBlocksOf(loaded2.messages[0])).toEqual(["B2"])
    expect(textBlocksOf(loaded2.messages[1])).toEqual(["ok"])
  })

  it("4. live 400 loop after tool_result: submit hi -> 400 -> rollback, submit play -> 400 -> rollback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-4-"))
    const sid = "ur-case-4"

    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store.appendUser([{ type: "text", text: "go" }])
    store.appendAssistant(
      [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "pwd" } }],
      "tool_use",
    )
    store.appendToolResult({
      type: "tool_result",
      tool_use_id: "u1",
      content: "/x",
      is_error: false,
    })

    const loaded0 = loadSession(sid, dir)
    const sentSnapshots: Message[][] = []
    const agent = await buildTestCore({
      auth: AUTH,
      sendFn: makeFailing400SendFn(sentSnapshots),
      store,
      initialMessages: loaded0.messages,
    })

    // First failed submit: "hi" -> 400 -> rollback.
    const r1 = await drainRun(agent.run("hi"))
    expect(r1.outcome).toBe("waiting")
    expect(agent.rollbackPendingTurn()).toBe(true)

    // Second failed submit: "play" -> 400 -> rollback.
    const r2 = await drainRun(agent.run("play"))
    expect(r2.outcome).toBe("waiting")
    expect(agent.rollbackPendingTurn()).toBe(true)

    // RAM on second send must NOT carry "hi" alongside "play".
    expect(sentSnapshots).toHaveLength(2)
    const secondLastUser = sentSnapshots[1].at(-1)
    expect(textBlocksOf(secondLastUser)).toEqual(["play"])

    // Resume from disk extracts ONLY "play" (not "hi\n\nplay") and preserves tool_result.
    const loaded = loadSession(sid, dir)
    expect(loaded.pendingDraft).toBe("play")
    const tail = loaded.messages.at(-1)
    expect(tail?.role).toBe("user")
    const tailBlocks = Array.isArray(tail?.content) ? tail.content : []
    expect(tailBlocks.some((b) => b.type === "tool_result")).toBe(true)
  })

  it("4b. a queued message sent with a tool round survives later failed turns, in RAM and on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-4b-"))
    const sid = "ur-case-4b"
    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    let sends = 0
    let queued: string | null = "queued"
    // Built directly: the test factory has no `inputQueue` port.
    const agent = new AgentCore({
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      sessionPersistence: new SessionStorePersistence(store),
      sendFn: async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
        sends++
        if (sends > 1) throw make400Error()
        yield ""
        return {
          blocks: [{ type: "tool_use", id: "u1", name: "NoSuchTool", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      },
      ports: {
        inputQueue: {
          take: () => {
            const text = queued
            queued = null
            return text
          },
        },
      },
    })

    // Round 1 calls a tool and takes the queued text. Round 2 fails.
    await drainRun(agent.run("go"))
    agent.rollbackPendingTurn()
    expect(textBlocksOf(agent.history().at(-1))).toEqual(["queued"])

    // A later failed prompt goes away. The queued text stays.
    await drainRun(agent.run("hi"))
    agent.rollbackPendingTurn()
    expect(textBlocksOf(agent.history().at(-1))).toEqual(["queued"])

    await drainRun(agent.run("play"))
    expect(textBlocksOf(agent.history().at(-1))).toEqual(["queued", "play"])
    expect(loadSession(sid, dir).pendingDraft).toBe("queued\n\nplay")
  })

  for (const queued of [null, "queued"]) {
    it(`4c. a runaway note goes away with its failed prompt (queued text: ${queued})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ma-ur-4c-"))
      const sid = "ur-case-4c"
      const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
      if (queued !== null) {
        store.appendUser([{ type: "text", text: "go" }])
        store.appendAssistant([{ type: "tool_use", id: "u1", name: "X", input: {} }], "tool_use")
        store.appendToolResult({ type: "tool_result", tool_use_id: "u1", content: "ok" })
        store.appendUser([{ type: "text", text: queued }])
      }
      const before = loadSession(sid, dir).records
      let sends = 0
      const agent = await buildTestCore({
        auth: AUTH,
        store,
        initialMessages: repairMessages(foldRecordsForModel(before)),
        syntheticTextProviders: [{ kinds: ["runtime.tool_args_runaway"], text: () => "NOTE" }],
        retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0 },
        sendFn: async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
          sends++
          if (sends > 1) throw make400Error()
          throw new ToolArgsRunawayError({
            tool: "Task",
            field: "id",
            bytes: 4096,
            codePoints: ["U+200B"],
            rule: "repeat",
          })
        },
      })
      // The failed turn writes two user records: the prompt and the note.
      await drainRun(agent.run("failed"))
      const written = loadSession(sid, dir).records.slice(before.length)
      expect(written.filter((r) => r.kind === "user")).toHaveLength(2)

      agent.rollbackPendingTurn()
      await drainRun(agent.run("retry"))
      const want = queued === null ? ["retry"] : [queued, "retry"]
      expect(textBlocksOf(agent.history().at(-1))).toEqual(want)
      expect(loadSession(sid, dir).pendingDraft).toBe(want.join("\n\n"))
    })
  }

  it("4d. a wrap-up note goes away with its failed prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-4d-"))
    const sid = "ur-case-4d"
    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    const stop = new AbortController()
    let sends = 0
    const agent = await buildTestCore({
      auth: AUTH,
      store,
      sendFn: async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
        sends++
        if (sends === 1) stop.abort({ ...WRAP_UP_REASON, text: "wrap up now" })
        throw make400Error()
      },
    })
    await drainRun(agent.run("failed", { signal: stop.signal })).catch(() => null)
    const users = loadSession(sid, dir).records.filter((r) => r.kind === "user")
    expect(users).toHaveLength(2)

    agent.rollbackPendingTurn()
    await drainRun(agent.run("retry"))
    expect(textBlocksOf(agent.history().at(-1))).toEqual(["retry"])
    expect(loadSession(sid, dir).pendingDraft).toBe("retry")
  })

  /** A core with an input queue. `script` holds one response or error for each send. */
  function queueCore(
    store: SessionStore,
    script: Array<StreamedResponse | Error>,
    queue: string[],
    over: Partial<ConstructorParameters<typeof AgentCore>[0]> = {},
  ): AgentCore {
    return new AgentCore({
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      sessionPersistence: new SessionStorePersistence(store),
      syntheticTextProviders: [{ kinds: ["runtime.tool_args_runaway"], text: () => "NOTE" }],
      retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0 },
      ports: { inputQueue: { take: () => queue.shift() ?? null } },
      sendFn: async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
        const next = script.shift() ?? make400Error()
        if (next instanceof Error) throw next
        yield ""
        return next
      },
      ...over,
    })
  }

  function toolCall(id: string): StreamedResponse {
    return {
      blocks: [{ type: "tool_use", id, name: "X", input: {} }],
      text: "",
      stopReason: "tool_use",
    } as StreamedResponse
  }

  /** The text of the history that a resume gives, with the draft at its end. */
  function resumedText(sid: string, dir: string): string {
    const { messages, pendingDraft } = loadSession(sid, dir)
    return [...messages.flatMap(textBlocksOf), ...(pendingDraft ? [pendingDraft] : [])].join("\n\n")
  }

  const RUNAWAY = new ToolArgsRunawayError({
    tool: "X",
    field: "id",
    bytes: 4096,
    codePoints: [],
    rule: "repeat",
  })
  // Live and resumed history must hold the same text after a failed turn.
  for (const c of [
    { name: "tool round, queued text, note", round: true, queue: ["queued"], note: true },
    { name: "tool round, note", round: true, queue: [], note: true },
    { name: "tool round only", round: true, queue: [], note: false },
    { name: "note, no tool round", round: false, queue: [], note: true },
  ]) {
    it(`4e. live equals resumed: ${c.name}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ma-ur-4e-"))
      const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid: "4e", dir })
      const script = [...(c.round ? [toolCall("u1")] : []), ...(c.note ? [RUNAWAY] : [])]
      const agent = queueCore(store, script, [...c.queue])
      await drainRun(agent.run("prompt"))
      agent.rollbackPendingTurn()
      await drainRun(agent.run("retry"))
      // An answered prompt stays. A prompt with no answer goes.
      const want = [...(c.round ? ["prompt"] : []), ...c.queue, "retry"]
      expect(agent.history().flatMap(textBlocksOf)).toEqual(want)
      expect(resumedText("4e", dir)).toBe(want.join("\n\n"))
    })
  }

  it("4f. a restored draft never takes queued text that came after a /continue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-4f-"))
    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid: "4f", dir })
    store.appendUser([{ type: "text", text: "go" }])
    store.appendAssistant(toolCall("u1").blocks, "tool_use")
    store.appendToolResult({ type: "tool_result", tool_use_id: "u1", content: "ok" })
    store.appendUser([{ type: "text", text: "queued-1" }])
    store.appendRoundCheckpoint({ round: 1, maxTokensStreak: 0, interruptedStreak: 0 })
    const loaded = loadSession("4f", dir)
    expect(loaded.pendingDraft).toBe("queued-1")

    const agent = queueCore(store, [toolCall("u2")], ["queued-2"], {
      initialMessages: loaded.messages,
      initialCheckpoint: lastTurnRoundCheckpoint(loaded.records) ?? undefined,
    })
    agent.notePendingDraftExtracted()
    agent.noteSessionResumed()
    await drainRun(agent.run(""))
    agent.rollbackPendingTurn()
    await drainRun(agent.run("next"))
    expect(textBlocksOf(agent.history().at(-1))).toEqual(["queued-2", "next"])
    expect(loadSession("4f", dir).pendingDraft).toBe("queued-2\n\nnext")
    // Known difference: the unsent draft stays in the file, before the answer to
    // /continue. Its removal could lose text that is only in the editor.
    expect(agent.history().flatMap(textBlocksOf)).toEqual(["go", "queued-2", "next"])
    expect(resumedText("4f", dir)).toBe("go\n\nqueued-1\n\nqueued-2\n\nnext")
  })

  it("5. mid-tool crash (user go, orphan assistant tool_use) + user_rollback + user new + assistant ok", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: TS, content: [{ type: "text", text: "go" }], id: "u1" },
      {
        kind: "assistant",
        ts: TS,
        content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
        stopReason: "tool_use",
      },
      { kind: "user_rollback", ts: TS, reason: "draft_replaced" },
      { kind: "user", ts: TS, content: [{ type: "text", text: "new" }], id: "u2" },
      {
        kind: "assistant",
        ts: TS,
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      },
    ]
    const raw = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
    const loaded = loadSessionFromText(raw)
    expect(loaded.pendingDraft).toBeNull()
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(textBlocksOf(loaded.messages[0])).toEqual(["new"])
    expect(textBlocksOf(loaded.messages[1])).toEqual(["ok"])
  })

  it("6. durable compact checkpoint + user hi + user_rollback preserves checkpoint and drops hi", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: TS, content: "old", id: "u0" },
      {
        kind: "assistant",
        ts: TS,
        content: [{ type: "text", text: "old-r" }],
        stopReason: "end_turn",
      },
      {
        kind: "compact",
        ts: TS,
        reason: "manual",
        compactKind: "local",
        messagesBefore: 2,
        messagesAfter: 1,
        replacementMessages: [
          {
            role: "user",
            content: [
              { type: "text", text: "checkpoint summary", sideband: { kind: "compaction" } },
            ],
          },
        ],
        meta: { kind: "local", retained: 0, at: TS },
      },
      { kind: "user", ts: TS, content: [{ type: "text", text: "hi" }], id: "u1" },
      { kind: "user_rollback", ts: TS, reason: "turn_error", ids: ["u1"] },
    ]

    const folded = foldRecordsForModel(records)
    expect(folded).toHaveLength(1)
    expect(folded[0].role).toBe("user")
    expect(textBlocksOf(folded[0])).toEqual(["checkpoint summary"])

    const raw = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
    const loaded = loadSessionFromText(raw)
    expect(loaded.pendingDraft).toBeNull()
    expect(loaded.messages).toHaveLength(1)
    expect(textBlocksOf(loaded.messages[0])).toEqual(["checkpoint summary"])
  })

  it("restores RAM history after two exceeded checkpoints, rollback and a good turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-exceeded-"))
    const sid = "ur-exceeded"
    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store.appendUser([{ type: "text", text: "old" }])
    store.appendAssistant([{ type: "text", text: "answer" }], "end_turn")
    let fail = true
    const agent = await buildTestCore({
      auth: AUTH,
      store,
      initialMessages: loadSession(sid, dir).messages,
      syntheticTextProviders: [{ kinds: ["compact.tail_checkpoint"], text: () => "checkpoint" }],
      sendFn: (opts) => (fail ? makeFailing400SendFn()(opts) : makeOkSendFn()()),
    })
    expect((await drainRun(agent.run("failed"))).outcome).toBe("waiting")
    await agent.compact({ mode: "tail", reason: "exceeded", keepTail: 2 })
    await agent.compact({ mode: "tail", reason: "exceeded", keepTail: 2 })
    expect(agent.rollbackPendingTurn()).toBe(true)
    fail = false
    await drainRun(agent.run("next"))
    const loaded = loadSession(sid, dir)
    expect(loaded.records.filter((r) => r.kind === "compact")).toHaveLength(2)
    expect(loaded.pendingDraft).toBeNull()
    expect(textBlocksOf(agent.history().at(-2))).toEqual(["next"])
    expect(loaded.messages).toEqual(agent.history())
  })

  it("rolls back both the retained attachment and a failed host retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-overflow-retry-"))
    const sid = "ur-retry"
    const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
    store.appendUser([{ type: "text", text: "old".repeat(1000) }])
    store.appendAssistant([{ type: "text", text: "answer" }], "end_turn")
    let runs = 0
    const agent = await buildTestCore({
      auth: AUTH,
      store,
      initialMessages: loadSession(sid, dir).messages,
      syntheticTextProviders: [{ kinds: ["compact.tail_checkpoint"], text: () => "checkpoint" }],
      turnAttachments: [
        {
          toAttachment: () =>
            runs
              ? null
              : {
                  type: "text",
                  text: "mail".repeat(10000),
                  sideband: { kind: "intercom-inbox" },
                },
        },
      ],
      sendFn: (opts) => (++runs <= 2 ? makeFailing400SendFn()(opts) : makeOkSendFn()()),
    })
    expect((await drainRun(agent.run("go"))).outcome).toBe("waiting")
    await agent.compact({ reason: "exceeded", mode: "tail", keepTail: 2 })
    expect((await drainRun(agent.run("go"))).outcome).toBe("waiting")
    expect(agent.rollbackPendingTurn()).toBe(true)
    await drainRun(agent.run("next"))
    const restored = loadSession(sid, dir)
    expect(restored.pendingDraft).toBeNull()
    expect(textBlocksOf(restored.messages.at(-2)).map((t) => t.length)).toEqual([4])
    expect(restored.messages).toEqual(agent.history())
  })

  for (const compact of [false, true]) {
    it(`keeps tool results after a failed host retry (compact: ${compact})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ma-retry-tool-"))
      const sid = "retry-tool"
      const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
      store.appendUser([{ type: "text", text: "start" }])
      store.appendAssistant([{ type: "tool_use", id: "t", name: "Read", input: {} }], "tool_use")
      store.appendToolResult({ type: "tool_result", tool_use_id: "t", content: "file" })
      let runs = 0
      const agent = await buildTestCore({
        auth: AUTH,
        store,
        initialMessages: loadSession(sid, dir).messages,
        syntheticTextProviders: [{ kinds: ["compact.tail_checkpoint"], text: () => "checkpoint" }],
        sendFn: (opts) => (++runs <= 2 ? makeFailing400SendFn()(opts) : makeOkSendFn()()),
      })
      await drainRun(agent.run("first"))
      if (compact) await agent.compact({ reason: "exceeded", mode: "tail", keepTail: 2 })
      await drainRun(agent.run("retry"))
      expect(agent.rollbackPendingTurn()).toBe(true)
      await drainRun(agent.run("next"))
      const restored = loadSession(sid, dir)
      expect(textBlocksOf(agent.history().at(-2))).toEqual(["next"])
      expect(restored.messages.at(-2)?.content).toContainEqual(
        expect.objectContaining({ type: "tool_result" }),
      )
      expect(restored.messages).toEqual(agent.history())
    })
  }

  for (const afterTool of [false, true]) {
    it(`keeps pending delivery through an empty reply and failed continuation (tool: ${afterTool})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ma-ur-empty-"))
      const sid = "retry-empty"
      const store = SessionStore.open({ ...BASE_OPEN_OPTS, sid, dir })
      store.appendUser([{ type: "text", text: "start" }])
      if (afterTool) {
        store.appendAssistant([{ type: "tool_use", id: "t", name: "Read", input: {} }], "tool_use")
        store.appendToolResult({ type: "tool_result", tool_use_id: "t", content: "file" })
      } else store.appendAssistant([{ type: "text", text: "prior" }], "end_turn")
      let sends = 0
      const outcomes: string[] = []
      const agent = await buildTestCore({
        auth: AUTH,
        store,
        initialMessages: loadSession(sid, dir).messages,
        syntheticTextProviders: [
          { kinds: ["continue.reply_empty", "assistant.placeholder"], text: (kind) => kind },
        ],
        turnAttachments: [
          {
            toAttachment: () =>
              sends
                ? null
                : { type: "text", text: "pending notice", sideband: { kind: "intercom-inbox" } },
            onDelivery: (_, outcome) => outcomes.push(outcome),
          },
        ],
        async *sendFn(opts) {
          sends++
          if (sends === 1) return { blocks: [], text: "", stopReason: "end_turn" }
          if (sends === 2) throw make400Error()
          expect(JSON.stringify(opts.messages).split("pending notice")).toHaveLength(2)
          return yield* makeOkSendFn()()
        },
      })
      expect((await drainRun(agent.run("question"))).outcome).toBe("waiting")
      expect(agent.rollbackPendingTurn()).toBe(true)
      expect(outcomes).toEqual([])
      await drainRun(agent.run("next"))
      expect(outcomes).toEqual(["answered"])
      expect(loadSession(sid, dir).messages).toEqual(agent.history())
    })
  }

  it("limits exceeded rollback to the matching retained user id and draft", () => {
    const content: ContentBlock[] = [{ type: "text", text: "failed" }]
    const compact: Extract<SessionRecord, { kind: "compact" }> = {
      kind: "compact",
      ts: TS,
      compactKind: "local",
      reason: "exceeded",
      messagesBefore: 2,
      messagesAfter: 2,
      meta: { kind: "local", retained: 1, at: TS },
      replacementMessages: [
        { role: "user", content: "summary" },
        { role: "user", content },
      ],
    }
    const records: SessionRecord[] = [
      { kind: "user", ts: TS, id: "old", content },
      { kind: "user", ts: TS, id: "failed", content },
      compact,
    ]
    const rollback: SessionRecord = {
      kind: "user_rollback",
      ts: TS,
      reason: "turn_error",
      ids: ["old"],
    }
    const retained = foldRecordsForModel(records)
    expect(foldRecordsForModel([...records, rollback])).toEqual(retained)
    expect(
      foldRecordsForModel([
        ...records,
        { kind: "user_rollback", ts: TS, reason: "draft_replaced" },
      ]),
    ).toEqual(retained.slice(0, 1))
    for (const change of [
      { reason: "manual" as const },
      { compactKind: "remote" as const },
      {
        replacementMessages: [
          compact.replacementMessages[0],
          { role: "user" as const, content: "different" },
        ],
      },
    ]) {
      const changed = [...records, { ...compact, ...change }]
      expect(foldRecordsForModel([...changed, { ...rollback, ids: ["failed"] }])).toEqual(
        foldRecordsForModel(changed),
      )
    }
  })

  it("7. a rollback after a compact never removes compact history", () => {
    // The failed text left RAM before the compact, so the compact row does not
    // hold it. A rollback armed before the compact must change nothing in it.
    const compactThenRollback = (tail: ContentBlock[], role: "user" | "assistant") => {
      const records: SessionRecord[] = [
        { kind: "user", ts: TS, content: "failed", id: "u0" },
        {
          kind: "compact",
          ts: TS,
          reason: "manual",
          compactKind: "remote",
          messagesBefore: 1,
          messagesAfter: 1,
          replacementMessages: [{ role, content: tail }],
        },
        { kind: "user_rollback", ts: TS, reason: "turn_error", ids: ["u0"] },
        { kind: "user", ts: TS, content: [{ type: "text", text: "new" }], id: "u1" },
      ]
      return foldRecordsForModel(records)
    }
    const kept = compactThenRollback([{ type: "text", text: "kept" }], "user")
    expect(kept.map(textBlocksOf)).toEqual([["kept"], ["new"]])
    const call = compactThenRollback(
      [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }],
      "assistant",
    )
    expect(call.map((m) => m.role)).toEqual(["assistant", "user"])
  })

  it("lastTurnRoundCheckpoint returns null when user_rollback appears after last user record", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: TS, content: "go", id: "u1" },
      { kind: "round_checkpoint", ts: TS, round: 2, maxTokensStreak: 0, interruptedStreak: 0 },
      { kind: "user_rollback", ts: TS, reason: "turn_aborted" },
    ]
    expect(lastTurnRoundCheckpoint(records)).toBeNull()
  })

  it("SessionStore.appendUserRollback and fork preserve user_rollback without marking conversation", () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-ur-fork-"))
    const src = SessionStore.open({ ...BASE_OPEN_OPTS, sid: "ur-src", dir })
    src.appendUserRollback({ reason: "turn_error" })

    const forked = SessionStore.fork({ ...BASE_OPEN_OPTS, srcSid: "ur-src", dstSid: "ur-dst", dir })
    const loaded = loadSession("ur-dst", dir)
    expect(loaded.records.some((r) => r.kind === "user_rollback")).toBe(true)
    // Pure metadata only: cleanupIfUnused still considers both sessions unused.
    expect(forked.cleanupIfUnused()).toBe(true)
    expect(src.cleanupIfUnused()).toBe(true)
  })
})
