import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { beginHistoryEdit, commitHistoryEdit, prepareHistoryEdit } from "./session-history-edit.ts"
import { parseLines, SessionStore } from "./session-store.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(): { dir: string; sid: string; ids: string[]; store: SessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "ma-history-edit-"))
  dirs.push(dir)
  const sid = "active-session"
  const store = SessionStore.open({
    sid,
    model: "test",
    cwd: "/project",
    systemHash: "system",
    toolsHash: "tools",
    agentVersion: "0",
    dir,
  })
  const ids = [store.appendUser("first"), store.appendUser("second"), store.appendUser("third")]
  writeFileSync(join(dir, `${sid}.draft`), "draft")
  return { dir, sid, ids, store }
}

function staged() {
  const { dir, sid, ids, store } = fixture()
  const targetUserId = ids[1]
  const begun = beginHistoryEdit({ sid, targetUserId }, { dir })
  if (!begun.ok) throw new Error(begun.message)
  const input = { sid, targetUserId, backupSid: begun.backupSid }
  const active = join(dir, `${sid}.jsonl`)
  const backup = join(dir, `${begun.backupSid}.jsonl`)
  function expectRefusal() {
    const before = readFileSync(active, "utf8")
    const archive = readFileSync(backup, "utf8")
    expect(commitHistoryEdit(input, { dir })).toMatchObject({ ok: false, code: "backup_mismatch" })
    expect(readFileSync(active, "utf8")).toBe(before)
    expect(readFileSync(backup, "utf8")).toBe(archive)
  }
  return { store, active, backup, expectRefusal }
}

describe("history edit backup validation", () => {
  it("refuses a prompt added after staging", () => {
    const { store, expectRefusal } = staged()
    store.appendUser("new prompt")
    expectRefusal()
  })

  it("refuses a non-message event added after staging", () => {
    const { store, expectRefusal } = staged()
    store.appendUserRollback({ reason: "turn_aborted" })
    expectRefusal()
  })

  it.each(["first", "second", "third"])("refuses changed content in %s", (text) => {
    const { active, expectRefusal } = staged()
    writeFileSync(active, readFileSync(active, "utf8").replace(`"${text}"`, '"other"'))
    expectRefusal()
  })

  it.each([{ backup: false }, { sid: "other" }, { backupOfSid: "other" }])(
    "refuses unrelated backup metadata %j even with identical records",
    (patch) => {
      const { backup, expectRefusal } = staged()
      const { records } = parseLines(readFileSync(backup, "utf8"))
      Object.assign(records[0], patch)
      writeFileSync(backup, records.map((r) => JSON.stringify(r)).join("\n"))
      expectRefusal()
    },
  )

  it("refuses a backup with the target but no later prompt", () => {
    const { backup, expectRefusal } = staged()
    const lines = readFileSync(backup, "utf8").trimEnd().split("\n")
    writeFileSync(backup, lines.slice(0, -1).join("\n"))
    expectRefusal()
  })

  it.each(["active", "backup"] as const)("refuses a torn %s log", (key) => {
    const edit = staged()
    writeFileSync(edit[key], '{"kind":', { flag: "a" })
    edit.expectRefusal()
  })

  it("accepts an unchanged timeline across attachment and metadata changes", () => {
    const { dir, sid, ids, store } = fixture()
    store.appendAttach()
    store.appendNote("retain this in the backup")
    const targetUserId = ids[1]
    const begun = beginHistoryEdit({ sid, targetUserId }, { dir })
    if (!begun.ok) throw new Error(begun.message)
    store.appendDetach("exit")
    const result = commitHistoryEdit({ sid, targetUserId, backupSid: begun.backupSid }, { dir })
    expect(result).toEqual({ ok: true, droppedRecordCount: 5 })
    const backup = readFileSync(join(dir, `${begun.backupSid}.jsonl`), "utf8")
    expect(parseLines(backup).records.at(-1)).toMatchObject({ kind: "note" })
  })
})

describe("history edit transaction", () => {
  it("creates a durable backup before touching the active transcript", () => {
    const { dir, sid, ids } = fixture()
    const before = readFileSync(join(dir, `${sid}.jsonl`), "utf8")

    const result = beginHistoryEdit({ sid, targetUserId: ids[1] }, { dir, now: () => new Date(0) })

    expect(result).toMatchObject({
      ok: true,
      backupSid: "active-session-backup-01",
      selectedText: "second",
      targetRecordIndex: 2,
      userPromptOrdinal: 2,
      totalUserPrompts: 3,
    })
    expect(readFileSync(join(dir, `${sid}.jsonl`), "utf8")).toBe(before)
    const backup = parseLines(
      readFileSync(join(dir, "active-session-backup-01.jsonl"), "utf8"),
    ).records
    expect(backup[0]).toMatchObject({
      kind: "meta",
      sid: "active-session-backup-01",
      backup: true,
      backupOfSid: sid,
    })
    expect(backup.filter((r) => r.kind === "user")).toHaveLength(3)
    // Sidecar archival is deliberately deferred. The JSONL is the first-slice
    // durable backup contract and is complete before any active mutation.
    expect(() => readFileSync(join(dir, "active-session-backup-01.draft"), "utf8")).toThrow()
  })

  it("increments backup suffixes deterministically", () => {
    const { dir, sid, ids } = fixture()
    expect(beginHistoryEdit({ sid, targetUserId: ids[0] }, { dir })).toMatchObject({
      backupSid: "active-session-backup-01",
    })
    expect(beginHistoryEdit({ sid, targetUserId: ids[0] }, { dir })).toMatchObject({
      backupSid: "active-session-backup-02",
    })
  })

  it("prepares model history strictly before the selected prompt", () => {
    const { dir, sid, ids } = fixture()
    const prepared = prepareHistoryEdit({ sid, targetUserId: ids[1] }, { dir })
    if (!prepared.ok) throw new Error(prepared.message)
    expect(prepared.modelMessages).toHaveLength(1)
    expect(prepared.modelMessages[0]?.content).toBe("first")
  })

  it("repairs an incomplete tool pair in the strict prefix", () => {
    const { dir, sid } = fixture()
    const store = SessionStore.open({
      sid,
      model: "test",
      cwd: "/project",
      systemHash: "system",
      toolsHash: "tools",
      agentVersion: "0",
      dir,
      existsOk: true,
    })
    store.appendAssistant([{ type: "tool_use", id: "orphan", name: "Bash", input: {} }], "tool_use")
    const target = store.appendUser("replace after orphan")
    const prepared = prepareHistoryEdit({ sid, targetUserId: target }, { dir })
    if (!prepared.ok) throw new Error(prepared.message)
    expect(prepared.modelMessages).toHaveLength(1)
    expect(
      prepared.modelMessages.some((message) => JSON.stringify(message).includes("orphan")),
    ).toBe(false)
  })

  // F14 (spec S7, T11): the prefix gets the same adjacent-user merge as resume.
  it("keeps every text of adjacent user records in the prefix", () => {
    const { dir, sid } = fixture()
    const store = SessionStore.open({
      sid,
      model: "test",
      cwd: "/project",
      systemHash: "system",
      toolsHash: "tools",
      agentVersion: "0",
      dir,
      existsOk: true,
    })
    store.appendAssistant([{ type: "tool_use", id: "u1", name: "Bash", input: {} }], "tool_use")
    store.appendToolResult({
      type: "tool_result",
      tool_use_id: "u1",
      content: "ok",
      is_error: false,
    })
    store.appendUser("typed")
    store.appendUser("A38 digest")
    store.appendUser("A39 digest")
    store.appendAssistant([{ type: "text", text: "ok" }], "end_turn")
    const target = store.appendUser("edit me")
    const prepared = prepareHistoryEdit({ sid, targetUserId: target }, { dir })
    if (!prepared.ok) throw new Error(prepared.message)
    const merged = prepared.modelMessages.at(-2)
    const blocks = Array.isArray(merged?.content) ? merged.content : []
    expect(blocks.map((b) => (b.type === "text" ? b.text : b.type))).toEqual([
      "tool_result",
      "typed",
      "A38 digest",
      "A39 digest",
    ])
  })

  it("strictly cuts before the selected prompt and writes an audit record", () => {
    const { dir, sid, ids } = fixture()
    const begun = beginHistoryEdit({ sid, targetUserId: ids[1] }, { dir, now: () => new Date(0) })
    if (!begun.ok) throw new Error(begun.message)

    const committed = commitHistoryEdit(
      { sid, targetUserId: ids[1], backupSid: begun.backupSid },
      { dir, now: () => new Date(1000) },
    )

    expect(committed).toEqual({ ok: true, droppedRecordCount: 2 })
    const active = parseLines(readFileSync(join(dir, `${sid}.jsonl`), "utf8")).records
    expect(active.map((r) => r.kind)).toEqual(["meta", "user", "history_edit"])
    expect(active[2]).toMatchObject({
      targetUserId: ids[1],
      backupSid: begun.backupSid,
      droppedRecordCount: 2,
    })
  })

  it("rejects missing backup without mutating active history", () => {
    const { dir, sid, ids } = fixture()
    const before = readFileSync(join(dir, `${sid}.jsonl`), "utf8")
    expect(
      commitHistoryEdit({ sid, targetUserId: ids[0], backupSid: "missing" }, { dir }),
    ).toMatchObject({
      ok: false,
      code: "backup_not_found",
    })
    expect(readFileSync(join(dir, `${sid}.jsonl`), "utf8")).toBe(before)
  })
})
