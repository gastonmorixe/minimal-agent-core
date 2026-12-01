/**
 * The abort-after-promote contract (background promotion design 7.8) and
 * the crash case, through the production build (`buildTestCore`) with a
 * plugin tool `Look` (concurrency-safe), a real session store, and a fake
 * background provider attached through the real path.
 *
 * - Promote call 1, abort while call 2 runs, start the next run: history
 *   has the handle for call 1 and the aborted result for call 2.
 * - The same when call 2 fails the batch: orphan repair (also the public
 *   `repairOrphanedToolUse` that hosts call after `rollbackPendingTurn`)
 *   uses the stored handle, never "aborted", and writes no second record.
 * - A crash while call 0 still runs keeps the handle (one record with its
 *   `promoted` mark) on disk. A resume closes call 0 and keeps the handle:
 *   in round 2 (a round checkpoint), and in round 1 (no checkpoint, review
 *   B1), with a new prompt and with `/continue`. A second load after the
 *   resumed turn still has the round and the handle.
 * - A tail compaction after a promote, and the next run.
 *
 * The pairing invariant runs in throw mode on every request, and the fake
 * model port checks each request too. The test waits for states with
 * `until`, and removes its temp dirs after each test.
 *
 * @module sdk/agent-core.promote-abort.test
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { Message, ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { lastTurnRoundCheckpoint, loadSession } from "../session/session-restore.ts"
import { SessionStore, sessionFilePath } from "../session/session-store.ts"
import { attachFakeBackground, fakeBackground } from "../test-utils/fake-background.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { until } from "../test-utils/until.ts"

import type { AgentCore } from "./agent-core.ts"
import { findToolPairingViolations } from "./tool-pairing.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

const look = (id: string): ToolUseBlock => ({ type: "tool_use", id, name: "Look", input: {} })

/** The temp dirs of the current test, removed in `afterEach`. */
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A loader stub with one plugin tool `Look`. Each run waits until the test ends it. */
function lookLoader(instant: ReadonlySet<string> = new Set()) {
  const runs = new Map<string, { end(text: string): void; fail(): void }>()
  const loader = {
    getPromptBlocksAsync: async () => ({ afterInstructions: null, sessionContext: null }),
    getPromptBlock: () => null,
    getExtraTools: () => [
      { name: "Look", description: "look", input_schema: { type: "object", properties: {} } },
    ],
    getToolAliases: () => new Map<string, string>(),
    hasTool: (name: string) => name === "Look",
    toolConcurrency: (name: string) => (name === "Look" ? { flag: true } : undefined),
    dispatch: (trigger: { tool_use_id: string }, _cwd: string, signal?: AbortSignal) => {
      const id = trigger.tool_use_id
      if (instant.has(id)) {
        return Promise.resolve({ kind: "tool_result" as const, content: `ok ${id}` })
      }
      return new Promise((resolve, reject) => {
        const done = (content: string, isError = false) =>
          resolve({ kind: "tool_result" as const, content, is_error: isError })
        runs.set(id, { end: (t) => done(t), fail: () => reject(new Error(`boom ${id}`)) })
        signal?.addEventListener("abort", () => done(`aborted ${id}`, true), { once: true })
      })
    },
  } as unknown as PluginLoader
  const run = (id: string) => {
    const r = runs.get(id)
    if (!r) throw new Error(`no run ${id}`)
    return r
  }
  return { loader, run }
}

/** A fake model port: scripted tool calls, then text. Every request is checked. */
function modelPort(script: ToolUseBlock[][]) {
  const requests: Message[][] = []
  let call = 0
  const sendFn = async function* (opts: SendOptions) {
    const copy = JSON.parse(JSON.stringify(opts.messages)) as Message[]
    requests.push(copy)
    expect(findToolPairingViolations(copy)).toEqual([])
    const blocks = script[call++] ?? []
    yield ""
    return (
      blocks.length > 0
        ? { blocks, text: "", stopReason: "tool_use" }
        : { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    ) as StreamedResponse
  }
  return { sendFn, requests }
}

function openStore(sid: string, dir = mkdtempSync(join(tmpdir(), "ma-promote-abort-"))) {
  if (!dirs.includes(dir)) dirs.push(dir)
  const store = SessionStore.open({
    sid,
    model: "test-model",
    cwd: "/tmp/x",
    systemHash: "h",
    toolsHash: "h",
    agentVersion: "test",
    dir,
    existsOk: true,
  })
  return { store, dir }
}

/** A copy of a session log as it is now (the "crash"), as a new session in a new dir. */
function crashCopy(text: string, sid: string) {
  const dir = mkdtempSync(join(tmpdir(), "ma-promote-crash-"))
  dirs.push(dir)
  writeFileSync(sessionFilePath(sid, dir), text)
  return dir
}

/** A core over a loaded session, with its own store (the resumed process). */
async function resumedCore(sid: string, dir: string) {
  const loaded = loadSession(sid, dir)
  const checkpoint = lastTurnRoundCheckpoint(loaded.records)
  const port = modelPort([])
  const { store } = openStore(sid, dir)
  const core = await buildTestCore({
    auth: AUTH,
    sendFn: port.sendFn as never,
    loader: lookLoader().loader,
    store,
    initialMessages: loaded.messages,
    ...(checkpoint ? { initialCheckpoint: checkpoint } : {}),
  })
  return { core, port, loaded, checkpoint }
}

const running = (core: AgentCore) => core.runningCalls().map((c) => c.callId)

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<unknown> {
  for (;;) {
    const { done, value } = await gen.next()
    if (done) return value
  }
}

const resultsOf = (m: Message | undefined): ToolResultBlock[] =>
  Array.isArray(m?.content)
    ? m.content.filter((b): b is ToolResultBlock => b.type === "tool_result")
    : []

async function setup(script: ToolUseBlock[][], sid: string, instant?: ReadonlySet<string>) {
  const { store, dir } = openStore(sid)
  const port = modelPort(script)
  const tools = lookLoader(instant)
  const core: AgentCore = await buildTestCore({
    auth: AUTH,
    sendFn: port.sendFn as never,
    loader: tools.loader,
    store,
  })
  attachFakeBackground(core, fakeBackground(), (tool) => tool === "Look")
  return { core, port, tools, store, dir }
}

describe("abort after promote (design 7.8)", () => {
  it("promote call 1, abort while call 2 runs: the next run has the handle and the aborted result", async () => {
    const s = await setup([[look("a"), look("b")]], "promote-abort-1")
    const ac = new AbortController()
    const first = drain(s.core.run("go", { signal: ac.signal }))
    await until(() => running(s.core).length === 2)
    expect(s.core.runningCalls().map((c) => `${c.callId}:${c.phase}:${c.promotable}`)).toEqual([
      "a:running:true",
      "b:running:true",
    ])
    expect(await s.core.promoteToolCall("a")).toEqual({ ok: true, jobId: "j1" })
    expect(s.core.runningCalls().map((c) => c.callId)).toEqual(["b"])
    ac.abort()
    await expect(first).rejects.toThrow("aborted")
    await drain(s.core.run("again"))
    const sent = s.port.requests.at(-1) as Message[]
    const results = resultsOf(sent[2])
    expect(results.map((r) => r.tool_use_id)).toEqual(["a", "b"])
    expect(results[0]).toMatchObject({ content: "a moved to the background as j1" })
    // Call 2 has an aborted result (its run, or the skip text of a busy section).
    expect(results[1]).toMatchObject({ is_error: true, content: expect.stringContaining("abort") })
    // On disk: one result per call, the handle first, with its mark on the
    // same record line.
    const records = loadSession("promote-abort-1", s.dir).records
    const kinds = records.flatMap((r) =>
      r.kind === "tool_result"
        ? [
            `result:${r.tool_use_id}${r.promoted ? `:${r.promoted.jobId}:${r.promoted.trigger}` : ""}`,
          ]
        : [],
    )
    expect(kinds).toEqual(["result:a:j1:user", "result:b"])
    expect(s.core.runningCalls()).toEqual([])
  })

  it("a failed batch: orphan repair uses the stored handle and writes no second record", async () => {
    const s = await setup([[look("a"), look("b")]], "promote-abort-2")
    const first = drain(s.core.run("go"))
    await until(() => running(s.core).length === 2)
    await s.core.promoteToolCall("a", { trigger: "policy" })
    s.tools.run("b").fail()
    await expect(first).rejects.toThrow("boom b")
    // The host path after an abort: rollback, then the orphan repair.
    expect(s.core.rollbackPendingTurn()).toBe(false)
    const repaired = s.core.repairOrphanedToolUse()
    expect(repaired.map((r) => r.tool_use_id)).toEqual(["a", "b"])
    expect(repaired[0]?.content).toBe("a moved to the background as j1")
    expect(repaired[1]?.content).not.toBe(repaired[0]?.content)
    await drain(s.core.run("again"))
    const sent = s.port.requests.at(-1) as Message[]
    expect(resultsOf(sent[2]).map((r) => r.tool_use_id)).toEqual(["a", "b"])
    expect(resultsOf(sent[2])[0]?.content).toBe("a moved to the background as j1")
    const records = loadSession("promote-abort-2", s.dir).records
    const aResults = records.filter((r) => r.kind === "tool_result" && r.tool_use_id === "a")
    expect(aResults).toHaveLength(1)
    expect(aResults[0]).toMatchObject({ promoted: { jobId: "j1", trigger: "policy" } })
    // The closing of `b` went to disk too (the round has a handle), so a
    // later load keeps the round and the handle.
    const reloaded = loadSession("promote-abort-2", s.dir).messages
    expect(findToolPairingViolations(reloaded)).toEqual([])
    expect(JSON.stringify(reloaded)).toContain("a moved to the background as j1")
  })

  it("a crash in round 2 while call 0 runs keeps the handle, and a resume pairs every call", async () => {
    const s = await setup([[look("x")], [look("c0"), look("c1")]], "promote-crash", new Set(["x"]))
    const first = drain(s.core.run("go"))
    await until(() => running(s.core).length === 2)
    expect(running(s.core)).toEqual(["c0", "c1"])
    await s.core.promoteToolCall("c1")
    // The "crash": read the disk now, while c0 still runs.
    const text = readFileSync(sessionFilePath("promote-crash", s.dir), "utf-8")
    s.tools.run("c0").end("late")
    await first
    const dir = crashCopy(text, "promote-crash")
    const r = await resumedCore("promote-crash", dir)
    const last = r.loaded.records.at(-1)
    expect(last).toMatchObject({
      kind: "tool_result",
      tool_use_id: "c1",
      content: "c1 moved to the background as j1",
      promoted: { jobId: "j1", trigger: "user" },
    })
    // A resume of the cut-off round keeps the handle and closes c0.
    expect(r.checkpoint?.round).toBe(1)
    await drain(r.core.run("", { resume: true }))
    const sent = r.port.requests[0] as Message[]
    const results = resultsOf(sent.at(-1))
    expect(results.map((b) => b.tool_use_id).sort()).toEqual(["c0", "c1"])
    expect(results.find((b) => b.tool_use_id === "c1")?.content).toBe(
      "c1 moved to the background as j1",
    )
  })

  describe("a crash in round 1 while call 0 runs (review B1)", () => {
    /** Run 1: round 1 has c0 and c1. Promote c1, then copy the log while c0 runs. */
    async function crashInRound1(sid: string) {
      const s = await setup([[look("c0"), look("c1")]], sid)
      const first = drain(s.core.run("go"))
      await until(() => running(s.core).length === 2)
      expect(await s.core.promoteToolCall("c1")).toEqual({ ok: true, jobId: "j1" })
      const text = readFileSync(sessionFilePath(sid, s.dir), "utf-8")
      s.tools.run("c0").end("late")
      await first
      return crashCopy(text, sid)
    }

    /** The cut-off round of the load: [go, assistant(c0, c1), user(handle c1)]. */
    function expectKeptRound(messages: Message[]) {
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"])
      expect(resultsOf(messages[2])).toMatchObject([
        { tool_use_id: "c1", content: "c1 moved to the background as j1" },
      ])
    }

    /** The resumed request: the round, then c1 (the handle) and c0 closed. */
    function expectPaired(sent: Message[]) {
      expect(findToolPairingViolations(sent)).toEqual([])
      const results = resultsOf(sent[2])
      expect(results.map((b) => b.tool_use_id)).toEqual(["c1", "c0"])
      expect(results[0]?.content).toBe("c1 moved to the background as j1")
      expect(results[1]).toMatchObject({ is_error: true })
    }

    it("the load keeps the round with no checkpoint, and a new prompt closes c0", async () => {
      const dir = await crashInRound1("b1-prompt")
      const r = await resumedCore("b1-prompt", dir)
      expect(r.checkpoint).toBeNull()
      expect(r.loaded.records.at(-1)).toMatchObject({
        kind: "tool_result",
        tool_use_id: "c1",
        promoted: { jobId: "j1", trigger: "user" },
      })
      expectKeptRound(r.loaded.messages)
      await drain(r.core.run("next"))
      const sent = r.port.requests[0] as Message[]
      expectPaired(sent)
      expect(JSON.stringify(sent[2])).toContain("next")
      // A second load (after the resumed turn) still has the round and the
      // handle: the closing of c0 is on disk.
      const again = loadSession("b1-prompt", dir).messages
      expect(findToolPairingViolations(again)).toEqual([])
      expect(again.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
      expect(resultsOf(again[2]).map((b) => b.tool_use_id)).toEqual(["c1", "c0"])
    })

    it("the load keeps the round, and /continue closes c0", async () => {
      const dir = await crashInRound1("b1-continue")
      const r = await resumedCore("b1-continue", dir)
      expectKeptRound(r.loaded.messages)
      // The /continue command of a host: the resumed marker, then run("").
      r.core.noteSessionResumed()
      await drain(r.core.run(""))
      expectPaired(r.port.requests[0] as Message[])
      const again = loadSession("b1-continue", dir).messages
      expect(findToolPairingViolations(again)).toEqual([])
      expect(resultsOf(again[2]).map((b) => b.tool_use_id)).toEqual(["c1", "c0"])
    })

    it("with no promote, a crash in round 1 drops the round as before", async () => {
      const s = await setup([[look("c0"), look("c1")]], "b1-none")
      const first = drain(s.core.run("go"))
      await until(() => running(s.core).length === 2)
      s.tools.run("c1").end("done c1")
      await until(() => running(s.core).length === 1)
      const text = readFileSync(sessionFilePath("b1-none", s.dir), "utf-8")
      s.tools.run("c0").end("late")
      await first
      const r = await resumedCore("b1-none", crashCopy(text, "b1-none"))
      // No promoted id: the round goes, and its result too (today's repair).
      // The prompt then is the pending draft.
      expect(r.loaded.messages).toEqual([])
      expect(r.loaded.pendingDraft).toBe("go")
    })
  })

  it("a tail compaction after a promote: the next request pairs every call", async () => {
    const s = await setup([[look("a"), look("b")], [look("z")]], "promote-compact", new Set(["b"]))
    const first = drain(s.core.run("go"))
    await until(() => running(s.core).includes("a"))
    await s.core.promoteToolCall("a")
    await until(() => running(s.core).includes("z"))
    s.tools.run("z").end("z done")
    await first
    s.tools.run("a").end("late a")
    // [go, asst(a, b), user(handle a, b), asst(z), user(z), asst(done)]
    expect(s.core.history()).toHaveLength(6)
    for (const keepTail of [1, 2, 3, 4]) {
      await s.core.compact({ mode: "tail", keepTail })
      await drain(s.core.run(`again ${keepTail}`))
      expect(findToolPairingViolations(s.port.requests.at(-1) as Message[])).toEqual([])
    }
    const loaded = loadSession("promote-compact", s.dir).messages
    expect(findToolPairingViolations(loaded)).toEqual([])
  })

  /** Role and content only: the shape that the model gets. */
  const strip = (m: Message[]) =>
    JSON.parse(JSON.stringify(m.map(({ role, content }) => ({ role, content }))))

  it("review 1b1 t2: on the wave path, the resumed history equals the live one", async () => {
    const s = await setup([[look("a"), look("b")]], "promote-wave-m2")
    const first = drain(s.core.run("go"))
    await until(() => running(s.core).length === 2)
    await s.core.promoteToolCall("a", { trigger: "policy" })
    s.tools.run("b").end("b done")
    await first
    s.tools.run("a").end("late a")
    const loaded = loadSession("promote-wave-m2", s.dir).messages
    expect(findToolPairingViolations(loaded)).toEqual([])
    expect(strip(loaded)).toEqual(strip(s.core.history()))
    expect(JSON.stringify(loaded)).toContain("a moved to the background as j1")
  })

  it("review 1b1 t2: on the failed-batch path, the repaired handle equals the one on disk", async () => {
    const s = await setup([[look("a"), look("b")]], "promote-fail-m2")
    const first = drain(s.core.run("go"))
    await until(() => running(s.core).length === 2)
    await s.core.promoteToolCall("a")
    s.tools.run("b").fail()
    await expect(first).rejects.toThrow("boom b")
    const repaired = s.core.repairOrphanedToolUse()
    const onDisk = loadSession("promote-fail-m2", s.dir).records.find(
      (r) => r.kind === "tool_result" && r.tool_use_id === "a",
    )
    expect(onDisk).toMatchObject({ content: repaired[0]?.content, promoted: { jobId: "j1" } })
  })
})
