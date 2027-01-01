/** A Read must reach the session before it can permit a file change on resume. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"
import { runToolCalls } from "../sdk/tool-calls.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { ToolExecutorAdapter } from "./assemble.ts"

const text: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind} ${facts.state ?? ""}`.trim(),
}
const original = "FIRST-PAGE\nHIDDEN-PAGE\n"
const sid = "guard"
let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-read-delivery-"))
  file = join(dir, "input.txt")
  writeFileSync(file, original)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function options() {
  return {
    dir,
    cwd: dir,
    model: "test-model",
    systemHash: "x",
    toolsHash: "x",
    agentVersion: "test",
    lineage: { leadSid: "lead", agentId: "A1", role: "worker" },
  }
}

/** The SDK writes results through persistence, not through the adapter's store. */
function session(id = sid) {
  const opts = { ...options(), sid: id }
  const store = SessionStore.open({ ...opts, existsOk: true })
  const persistence = new SessionStorePersistence(store)
  const executor = new ToolExecutorAdapter({
    loader: null,
    modeManager: null,
    store: null,
    fileTrackingStore: new FileTrackingStore(opts),
    model: opts.model,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
  })
  const host = {
    executor,
    persistence,
    emit: () => {},
    wantsToolOutput: false,
    now: () => 0,
    context: () => ({ text, sid: id }),
  }
  function answer(...blocks: ToolUseBlock[]) {
    persistence.appendAssistant(blocks, "tool_use")
    return runToolCalls(host, blocks, undefined)
  }
  return { store, persistence, executor, answer }
}

function read(id: string, offset = 0, limit = 2): ToolUseBlock {
  return { type: "tool_use", id, name: "Read", input: { file_path: file, offset, limit } }
}

function write(id = "overwrite"): ToolUseBlock {
  return {
    type: "tool_use",
    id,
    name: "Write",
    input: { file_path: file, content: "replacement\n" },
  }
}

async function expectRefused(id = sid) {
  const [result] = await session(id).answer(write("denied"))
  expect(result?.is_error).toBe(true)
  expect(result?.content).toContain("tool_text.Write.not_read")
  expect(readFileSync(file, "utf8")).toBe(original)
}

async function expectWritten(id = sid) {
  const [result] = await session(id).answer(write())
  expect(result?.is_error).toBe(false)
  expect(readFileSync(file, "utf8")).toBe("replacement\n")
}

test("a failed last page append cannot complete a Read on resume", async () => {
  const { store, persistence, answer } = session()
  persistence.appendUser("read")
  await answer(read("page1", 0, 1))
  store.appendToolResult = (block) => {
    expect(block.content).toContain("HIDDEN-PAGE")
    throw new Error("append interrupted")
  }
  await expect(answer(read("page2", 1, 1))).rejects.toThrow("append interrupted")
  const history = JSON.stringify(loadSession(sid, dir).messages)
  expect(history).toContain("FIRST-PAGE")
  expect(history).not.toContain("HIDDEN-PAGE")
  await expectRefused()
})

test("a fork during a failed batch append inherits only the saved page", async () => {
  const { store, persistence, answer } = session()
  persistence.appendUser("read")
  const append = store.appendToolResult.bind(store)
  store.appendToolResult = (...args) => {
    if (args[0].tool_use_id === "page1") return append(...args)
    // Capture the disk state before any error handler can undo an early grant.
    SessionStore.fork({ ...options(), srcSid: sid, dstSid: "fork" })
    throw new Error("append interrupted")
  }
  await expect(answer(read("page1", 0, 1), read("page2", 1, 1))).rejects.toThrow(
    "append interrupted",
  )
  const saved = loadSession("fork", dir).records.filter((r) => r.kind === "tool_result")
  expect(saved.map((r) => r.tool_use_id)).toEqual(["page1"])
  await expectRefused("fork")
  await session("fork").answer(read("retry", 1, 1))
  await expectWritten("fork")
})

test("an interrupted first Read cannot permit Edit on resume", async () => {
  const { store, persistence, answer } = session()
  persistence.appendUser("read")
  store.appendToolResult = () => {
    throw new Error("append interrupted")
  }
  await expect(answer(read("first"))).rejects.toThrow("append interrupted")
  const [result] = await session().answer({
    type: "tool_use",
    id: "change",
    name: "Edit",
    input: { file_path: file, old_string: "FIRST-PAGE", new_string: "replacement" },
  })
  expect(result?.is_error).toBe(true)
  expect(result?.content).toContain("tool_text.Edit.not_read")
  expect(readFileSync(file, "utf8")).toBe(original)
})

for (const action of ["drop", "replace"] as const) {
  test(`an executor that can ${action} a Read before append gives no Write permission`, async () => {
    const { executor, persistence, answer } = session()
    persistence.appendUser("read")
    const execute = executor.execute.bind(executor)
    executor.execute = async (...args) => {
      const result = await execute(...args)
      expect(result.content).toContain("HIDDEN-PAGE")
      if (action === "drop") throw new Error("result lost")
      result.content = "withheld"
      return result
    }
    if (action === "drop") await expect(answer(read("first"))).rejects.toThrow("result lost")
    else expect((await answer(read("first")))[0]?.content).toBe("withheld")
    expect(JSON.stringify(loadSession(sid, dir).messages)).not.toContain("HIDDEN-PAGE")
    await expectRefused()
  })
}

test("a saved Read permits Write on same-SID resume but not in the same answer", async () => {
  const { persistence, answer } = session()
  persistence.appendUser("read")
  const [, denied] = await answer(read("full"), write("early"))
  expect(denied?.content).toBe("tool_text.Write.not_read same_answer")
  expect(readFileSync(file, "utf8")).toBe(original)
  expect(JSON.stringify(loadSession(sid, dir).messages)).toContain("HIDDEN-PAGE")
  await expectWritten()
})

test("a direct adapter call delivers the Read without SDK persistence", async () => {
  const { executor } = session()
  const result = await executor.execute(read("direct"), undefined, { text })
  expect(result.content).toContain("HIDDEN-PAGE")
  const written = await executor.execute(write(), undefined, { text })
  expect(written.isError).toBe(false)
  expect(readFileSync(file, "utf8")).toBe("replacement\n")
})

for (const boundary of ["compact", "rewind"] as const) {
  for (const changed of [false, true]) {
    const expected = changed ? "refuses a stale file" : "permits unchanged bytes"
    test(`a saved full Read after ${boundary} ${expected}`, async () => {
      const { persistence, answer } = session()
      const user = persistence.appendUser("read")
      await answer(read("full"))
      expect(JSON.stringify(loadSession(sid, dir).messages)).toContain("HIDDEN-PAGE")
      if (boundary === "compact") {
        persistence.appendCompact({
          reason: "manual",
          compactKind: "local",
          messagesBefore: 3,
          messagesAfter: 1,
          replacementMessages: [{ role: "user", content: "summary" }],
        })
      } else persistence.appendRewind(user, 2)
      expect(JSON.stringify(loadSession(sid, dir).messages)).not.toContain("HIDDEN-PAGE")
      if (!changed) return expectWritten()
      const other = original.replace("HIDDEN", "CHANGE")
      writeFileSync(file, other)
      const [result] = await session().answer(write())
      expect(result?.is_error).toBe(true)
      expect(result?.content).toContain("tool_text.Write.stale")
      expect(readFileSync(file, "utf8")).toBe(other)
    })
  }
}
