/**
 * The rewind transaction (contracts 1.3, spec 5.2): the 3 shared helpers,
 * `countTail`, and U-CORE-01 (each step and each failure code).
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { isRewindScratchFile, readRemovedChats, removedSidecarPath } from "./removed-index.ts"
import { beginHistoryEdit } from "./session-history-edit.ts"
import {
  countTail,
  type PreparedRewind,
  type RewindDeps,
  replaceActiveFile,
  rewindSession,
  withRewindLock,
  writeSavedCopy,
} from "./session-rewind.ts"
import { parseLines, type SessionRecord, SessionStore } from "./session-store.ts"

const SID = "rw-sid"
const NOW = new Date("2027-01-01T12:00:00.000Z")
const IS_ROOT = process.getuid?.() === 0
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o755)
    } catch {
      // gone
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-rewind-"))
  dirs.push(dir)
  return dir
}

function ts(n: number): string {
  return `2027-01-01T10:00:${String(n).padStart(2, "0")}.000Z`
}

/** The lines of the fixture session: 3 prompts, 2 tool calls, 1 note, 1 attach. */
function fixtureLines(sid = SID): string[] {
  const use = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "ls" } })
  return [
    {
      kind: "meta",
      formatVersion: 1,
      sid,
      createdAt: ts(0),
      model: "test",
      cwd: "/project",
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
    },
    { kind: "attach", ts: ts(0), pid: 1, startTime: "x", hostname: "h" },
    { kind: "user", ts: ts(1), content: "first", id: "u1" },
    { kind: "assistant", ts: ts(2), content: [use("t1")], stopReason: "tool_use" },
    { kind: "tool_result", ts: ts(3), tool_use_id: "t1", content: "ok", isError: false },
    {
      kind: "assistant",
      ts: ts(4),
      content: [{ type: "text", text: "done 1" }],
      stopReason: "end_turn",
    },
    { kind: "user", ts: ts(5), content: "second", id: "u2" },
    { kind: "assistant", ts: ts(6), content: [use("t2")], stopReason: "tool_use" },
    { kind: "tool_result", ts: ts(7), tool_use_id: "t2", content: "ok", isError: false },
    {
      kind: "assistant",
      ts: ts(8),
      content: [{ type: "text", text: "done 2" }],
      stopReason: "end_turn",
    },
    { kind: "note", ts: ts(9), text: "a note" },
    { kind: "user", ts: ts(10), content: [{ type: "text", text: "third" }], id: "u3" },
    {
      kind: "assistant",
      ts: ts(11),
      content: [{ type: "text", text: "done 3" }],
      stopReason: "end_turn",
    },
  ].map((r) => JSON.stringify(r))
}

/** The index of the line of `u2` in the fixture. */
const U2 = 6
/** The expected tail from `u2`: 6 counted records (the note is not counted). */
const EXPECT_U2 = { tailRecords: 6, lastTs: ts(11) }

function session(sid = SID): { dir: string; path: string; lines: string[]; text: string } {
  const dir = tmp()
  const lines = fixtureLines(sid)
  const path = join(dir, `${sid}.jsonl`)
  const text = `${lines.join("\n")}\n`
  writeFileSync(path, text)
  return { dir, path, lines, text }
}

function records(lines: readonly string[]): SessionRecord[] {
  return parseLines(lines.join("\n")).records
}

function files(dir: string): string[] {
  return readdirSync(dir).toSorted()
}

function lockPath(dir: string, sid = SID): string {
  return join(dir, `${sid}.rewind.lock`)
}

function input(over: Partial<Parameters<typeof rewindSession>[0]> = {}) {
  return { sid: SID, targetUserId: "u2", expect: EXPECT_U2, mode: "send" as const, ...over }
}

// ---------------------------------------------------------------------------
// The 3 shared helpers
// ---------------------------------------------------------------------------

describe("withRewindLock", () => {
  it("runs the work with the lock and removes the lock after it", () => {
    const dir = tmp()
    let during: string | null = null
    const out = withRewindLock(SID, dir, { now: () => NOW }, () => {
      during = readFileSync(lockPath(dir), "utf8")
      return 42
    })
    expect(out).toBe(42)
    expect(JSON.parse(during ?? "")).toEqual({ pid: process.pid, at: NOW.toISOString() })
    expect(files(dir)).toEqual([])
  })

  it("the lock name is a scratch file, so a fork skips it", () => {
    expect(isRewindScratchFile(`${SID}.rewind.lock`)).toBe(true)
  })

  it("a second call inside the first gets `locked` and does not run", () => {
    const dir = tmp()
    let ran = false
    const outer = withRewindLock(SID, dir, {}, () =>
      withRewindLock(SID, dir, {}, () => {
        ran = true
        return 1
      }),
    )
    expect(outer).toMatchObject({ ok: false, code: "locked" })
    expect(ran).toBe(false)
    expect(files(dir)).toEqual([])
  })

  it("a young lock of a live process is not taken", () => {
    const dir = tmp()
    const held = JSON.stringify({ pid: 4242, at: new Date(NOW.getTime() - 9 * 60_000) })
    writeFileSync(lockPath(dir), held)
    let ran = false
    const out = withRewindLock(SID, dir, { now: () => NOW, pidAlive: () => true }, () => {
      ran = true
    })
    expect(out).toMatchObject({ ok: false, code: "locked" })
    expect(ran).toBe(false)
    expect(readFileSync(lockPath(dir), "utf8")).toBe(held)
  })

  it("a lock of a dead process is stale and is taken", () => {
    const dir = tmp()
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 4242, at: NOW.toISOString() }))
    const asked: number[] = []
    const out = withRewindLock(
      SID,
      dir,
      {
        now: () => NOW,
        pidAlive: (pid) => {
          asked.push(pid)
          return false
        },
      },
      () => "ran",
    )
    expect(out).toBe("ran")
    expect(asked).toEqual([4242])
    expect(files(dir)).toEqual([])
  })

  it("a lock older than 10 minutes is stale, also when its process is alive", () => {
    const dir = tmp()
    const at = new Date(NOW.getTime() - 10 * 60_000 - 1).toISOString()
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 4242, at }))
    const out = withRewindLock(SID, dir, { now: () => NOW, pidAlive: () => true }, () => "ran")
    expect(out).toBe("ran")
    expect(files(dir)).toEqual([])
  })

  it("a lock with no readable content is held while its file is young", () => {
    const dir = tmp()
    writeFileSync(lockPath(dir), "")
    const young = withRewindLock(SID, dir, { pidAlive: () => false }, () => "ran")
    expect(young).toMatchObject({ ok: false, code: "locked" })
    const later = new Date(Date.now() + 11 * 60_000)
    expect(withRewindLock(SID, dir, { now: () => later }, () => "ran")).toBe("ran")
  })

  it("a throw of the work removes the lock and goes to the caller", () => {
    const dir = tmp()
    expect(() =>
      withRewindLock(SID, dir, {}, () => {
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect(files(dir)).toEqual([])
  })

  it("with the test hook `fault`, a throw leaves the lock, as a crash does", () => {
    const dir = tmp()
    expect(() =>
      withRewindLock(SID, dir, { fault: () => {} }, () => {
        throw new Error("crash")
      }),
    ).toThrow("crash")
    expect(files(dir)).toEqual([`${SID}.rewind.lock`])
  })

  it("a folder that does not exist gives a failure, not a throw", () => {
    const out = withRewindLock(SID, join(tmp(), "absent"), {}, () => "ran")
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
  })

  it("the lock of one session does not block another session", () => {
    const dir = tmp()
    const out = withRewindLock(SID, dir, {}, () => withRewindLock("other", dir, {}, () => "ran"))
    expect(out).toBe("ran")
  })
})

describe("writeSavedCopy", () => {
  it("writes the copy format of today (`makeBackupText`)", () => {
    const old = session()
    const begun = beginHistoryEdit(
      { sid: SID, targetUserId: "u2" },
      { dir: old.dir, now: () => NOW },
    )
    if (!begun.ok) throw new Error(begun.message)
    const want = readFileSync(join(old.dir, `${begun.backupSid}.jsonl`), "utf8")

    const dir = tmp()
    const out = writeSavedCopy(records(old.lines), SID, dir, NOW.toISOString())
    expect(out.removedChatId).toBe(`${SID}-backup-01`)
    const path = join(dir, `${SID}-backup-01.jsonl`)
    expect(readFileSync(path, "utf8")).toBe(want)
    expect(out.bytes).toBe(statSync(path).size)
    expect(files(dir)).toEqual([`${SID}-backup-01.jsonl`])
  })

  it("the copy has the meta of a saved copy and no attach record", () => {
    const { lines } = session()
    const dir = tmp()
    const out = writeSavedCopy(records(lines), SID, dir, NOW.toISOString())
    const copy = parseLines(readFileSync(join(dir, `${out.removedChatId}.jsonl`), "utf8"))
    expect(copy.dropped).toEqual([])
    expect(copy.records[0]).toMatchObject({
      kind: "meta",
      sid: out.removedChatId,
      backup: true,
      backupOfSid: SID,
      createdAt: NOW.toISOString(),
    })
    expect(copy.records.filter((r) => r.kind === "attach" || r.kind === "detach")).toEqual([])
    expect(copy.records.slice(1)).toEqual(
      records(lines).filter((r) => r.kind !== "meta" && r.kind !== "attach"),
    )
  })

  it("a number that an audit record of the chat names is not used again", () => {
    const { lines } = session()
    const dir = tmp()
    // The copy 07 of an old build is gone, and the sidecar has no line for it.
    const audit = JSON.stringify({
      kind: "history_edit",
      ts: ts(20),
      targetUserId: "u9",
      backupSid: `${SID}-backup-07`,
      droppedRecordCount: 1,
    })
    const restore = JSON.stringify({
      kind: "history_restore",
      ts: ts(21),
      restoredFrom: `${SID}-backup-03`,
      savedAs: "other-backup-40",
    })
    const out = writeSavedCopy(records([...lines, audit, restore]), SID, dir, NOW.toISOString())
    expect(out.removedChatId).toBe(`${SID}-backup-08`)
  })

  it("never writes over a copy: each call takes a new number", () => {
    const { lines } = session()
    const dir = tmp()
    const a = writeSavedCopy(records(lines), SID, dir, NOW.toISOString())
    const first = readFileSync(join(dir, `${a.removedChatId}.jsonl`), "utf8")
    const b = writeSavedCopy(records(lines.slice(0, 6)), SID, dir, NOW.toISOString())
    expect([a.removedChatId, b.removedChatId]).toEqual([`${SID}-backup-01`, `${SID}-backup-02`])
    expect(readFileSync(join(dir, `${a.removedChatId}.jsonl`), "utf8")).toBe(first)
  })

  it("throws for a chat with no meta record, and leaves no file", () => {
    const { lines } = session()
    const dir = tmp()
    expect(() => writeSavedCopy(records(lines.slice(1)), SID, dir, NOW.toISOString())).toThrow()
    expect(files(dir)).toEqual([])
  })

  it("throws when the folder does not exist", () => {
    const { lines } = session()
    expect(() =>
      writeSavedCopy(records(lines), SID, join(tmp(), "absent"), NOW.toISOString()),
    ).toThrow()
  })
})

describe("replaceActiveFile", () => {
  it("replaces the file and leaves no temporary file", () => {
    const { dir, path, lines, text } = session()
    const steps: number[] = []
    const out = replaceActiveFile(path, lines.slice(0, 3), Buffer.byteLength(text), {
      fault: (step) => {
        steps.push(step)
      },
    })
    expect(out).toEqual({ ok: true, lateLines: [] })
    expect(readFileSync(path, "utf8")).toBe(`${lines.slice(0, 3).join("\n")}\n`)
    expect(files(dir)).toEqual([`${SID}.jsonl`])
    expect(steps).toEqual([6, 7, 8])
  })

  it("gives `changed` when the size differs from the read, and changes nothing", () => {
    const { dir, path, lines, text } = session()
    appendFileSync(path, '{"kind":"note","ts":"x","text":"late"}\n')
    const now = readFileSync(path, "utf8")
    const out = replaceActiveFile(path, lines.slice(0, 3), Buffer.byteLength(text), {})
    expect(out).toEqual({ ok: false, code: "changed" })
    expect(readFileSync(path, "utf8")).toBe(now)
    expect(files(dir)).toEqual([`${SID}.jsonl`])
  })

  it("gives `write_failed` for a file that is absent, and makes no file", () => {
    const dir = tmp()
    const out = replaceActiveFile(join(dir, `${SID}.jsonl`), ["{}"], 0, {})
    expect(out).toEqual({ ok: false, code: "write_failed" })
    expect(files(dir)).toEqual([])
  })

  it("gives the lines that another process appended between the stat and the rename", () => {
    const { dir, path, lines, text } = session()
    const late1 = '{"kind":"user","ts":"z1","content":"late","id":"u9"}'
    const late2 = '{"kind":"note","ts":"z2","text":"late 2"}'
    const out = replaceActiveFile(path, lines.slice(0, 3), Buffer.byteLength(text), {
      fault: (step) => {
        if (step === 7) appendFileSync(path, `${late1}\n${late2}\n{"kind":"note","ts":"torn`)
      },
    })
    // The torn last line is not complete, so it is not a late line.
    expect(out).toEqual({ ok: true, lateLines: [late1, late2] })
    expect(readFileSync(path, "utf8")).toBe(`${lines.slice(0, 3).join("\n")}\n`)
    expect(files(dir)).toEqual([`${SID}.jsonl`])
  })

  it("a crash after step 6 leaves the full file and one stale temporary file", () => {
    const { dir, path, lines, text } = session()
    expect(() =>
      replaceActiveFile(path, lines.slice(0, 3), Buffer.byteLength(text), {
        fault: (step) => {
          if (step === 6) throw new Error("crash")
        },
      }),
    ).toThrow("crash")
    expect(readFileSync(path, "utf8")).toBe(text)
    const rest = files(dir).filter((f) => f !== `${SID}.jsonl`)
    expect(rest.length).toBe(1)
    expect(isRewindScratchFile(rest[0] ?? "")).toBe(true)
    expect(readFileSync(join(dir, rest[0] ?? ""), "utf8")).toBe(`${lines.slice(0, 3).join("\n")}\n`)
  })
})

// ---------------------------------------------------------------------------
// countTail (rule 6 of spec 5.2)
// ---------------------------------------------------------------------------

describe("countTail", () => {
  it("counts user, assistant, tool_result and compact records only", () => {
    const recs = records(fixtureLines())
    expect(countTail(recs, U2)).toEqual(EXPECT_U2)
    expect(countTail(recs, 0)).toEqual({ tailRecords: 10, lastTs: ts(11) })
    expect(countTail(recs, recs.length)).toEqual({ tailRecords: 0, lastTs: null })
    expect(countTail([], 0)).toEqual({ tailRecords: 0, lastTs: null })
  })

  it("a note, a target_switch or an audit record after the tail does not change it", () => {
    const more = [
      ...fixtureLines(),
      JSON.stringify({ kind: "note", ts: ts(20), text: "n" }),
      JSON.stringify({ kind: "target_switch", ts: ts(21), model: "m" }),
      JSON.stringify({ kind: "round_checkpoint", ts: ts(22) }),
    ]
    expect(countTail(records(more), U2)).toEqual(EXPECT_U2)
  })

  it("counts a compact record", () => {
    const more = [
      ...fixtureLines(),
      JSON.stringify({ kind: "compact", ts: ts(30), replacementMessages: [] }),
    ]
    expect(countTail(records(more), U2)).toEqual({ tailRecords: 7, lastTs: ts(30) })
  })
})

// ---------------------------------------------------------------------------
// U-CORE-01: rewindSession
// ---------------------------------------------------------------------------

describe("rewindSession: the act", () => {
  it("cuts the file at the target and saves the full chat first", () => {
    const { dir, path, lines, text } = session()
    const out = rewindSession(input(), { dir, now: () => NOW })
    if (!out.ok) throw new Error(`${out.code}: ${out.message}`)
    const id = `${SID}-backup-01`
    expect(out).toMatchObject({
      ok: true,
      kind: "rewind",
      removedChatId: id,
      removedRecords: 7,
      cutTs: ts(5),
      removedToolUseIds: ["t2"],
      restoredToolUseIds: [],
    })
    expect(out.modelMessages.length).toBeGreaterThan(0)
    expect(out.modelMessages[0]?.role).toBe("user")
    expect(JSON.stringify(out.modelMessages)).not.toContain("second")

    // The active file: the same bytes of the prefix, then one audit record.
    const after = readFileSync(path, "utf8")
    const prefix = `${lines.slice(0, U2).join("\n")}\n`
    expect(after.startsWith(prefix)).toBe(true)
    const tail = after.slice(prefix.length).split("\n").filter(Boolean)
    expect(tail.length).toBe(1)
    expect(JSON.parse(tail[0] ?? "")).toEqual({
      kind: "history_edit",
      ts: NOW.toISOString(),
      targetUserId: "u2",
      backupSid: id,
      droppedRecordCount: 7,
      mode: "send",
      removed: {
        prompts: 2,
        replies: 3,
        toolCalls: 1,
        firstTs: ts(5),
        lastTs: ts(11),
        firstNumber: 0,
        lastNumber: 0,
      },
    })

    // The saved copy holds the full chat.
    const copyPath = join(dir, `${id}.jsonl`)
    const copy = parseLines(readFileSync(copyPath, "utf8"))
    expect(copy.dropped).toEqual([])
    expect(copy.records[0]).toMatchObject({ kind: "meta", sid: id, backup: true, backupOfSid: SID })
    expect(copy.records.slice(1)).toEqual(
      records(lines).filter((r) => r.kind !== "meta" && r.kind !== "attach"),
    )

    // The sidecar line has all the data of the row.
    const rows = readRemovedChats(SID, dir)
    expect(rows).toEqual([
      {
        removedChatId: id,
        by: "rewind",
        at: NOW.toISOString(),
        backupSid: id,
        backupOfSid: SID,
        prompts: 2,
        replies: 3,
        toolCalls: 1,
        firstTs: ts(5),
        lastTs: ts(11),
        firstNumber: 0,
        lastNumber: 0,
        bytes: statSync(copyPath).size,
      },
    ])

    // The shared index gets its line as today. No lock and no temporary file stay.
    const index = readFileSync(join(dir, "index.jsonl"), "utf8").split("\n").filter(Boolean)
    expect(index.map((l) => JSON.parse(l))).toEqual([
      {
        sid: id,
        createdAt: NOW.toISOString(),
        cwd: "/project",
        model: "test",
        backup: true,
        backupOfSid: SID,
      },
    ])
    expect(files(dir)).toEqual([
      "index.jsonl",
      `${id}.jsonl`,
      `${SID}.jsonl`,
      `${SID}.removed.jsonl`,
    ])
    expect(text.length).toBeGreaterThan(after.length)
  })

  it("uses the summary and the note of the caller, and cuts each text to 200 characters", () => {
    const { dir, path } = session()
    const counts = {
      prompts: 2,
      replies: 3,
      toolCalls: 1,
      firstTs: ts(5),
      lastTs: ts(11),
      firstNumber: 2,
      lastNumber: 3,
    }
    const note = { firstRemoved: 2, lastRemoved: 3, filesThatStay: ["a.ts"], text: "the note" }
    const out = rewindSession(
      input({
        mode: "stop",
        removed: { counts, firstText: "f".repeat(300), lastText: "last" },
        note,
      }),
      { dir, now: () => NOW },
    )
    expect(out.ok).toBe(true)
    const audit = parseLines(readFileSync(path, "utf8")).records.at(-1)
    expect(audit).toMatchObject({
      kind: "history_edit",
      mode: "stop",
      removed: counts,
      notePending: note,
    })
    const row = readRemovedChats(SID, dir)[0]
    expect(row).toMatchObject({ ...counts, firstText: "f".repeat(200), lastText: "last" })
  })

  it("a note record after the read of the caller does not change `tailRecords`", () => {
    const { dir, path } = session()
    appendFileSync(path, `${JSON.stringify({ kind: "note", ts: ts(40), text: "late note" })}\n`)
    const out = rewindSession(input(), { dir, now: () => NOW })
    expect(out).toMatchObject({ ok: true, removedRecords: 8 })
  })

  it("gives `beforeWrite` the act before a byte is written", () => {
    const { dir, text, path } = session()
    const seen: PreparedRewind[] = []
    let filesAtCheck: string[] = []
    const out = rewindSession(input(), {
      dir,
      beforeWrite: (p) => {
        seen.push(p)
        filesAtCheck = files(dir)
        expect(readFileSync(path, "utf8")).toBe(text)
      },
    })
    if (!out.ok) throw new Error(out.message)
    expect(filesAtCheck).toEqual([`${SID}.jsonl`, `${SID}.rewind.lock`])
    expect(seen.length).toBe(1)
    expect(seen[0]).toMatchObject({ kind: "rewind", targetUserId: "u2", removedRecords: 7 })
    expect(seen[0]?.modelMessages).toEqual(out.modelMessages)
  })

  it("2 rewinds give 2 copies with 2 numbers, and the list is newest first", () => {
    const { dir } = session()
    const first = rewindSession(
      input({ targetUserId: "u3", expect: { tailRecords: 2, lastTs: ts(11) } }),
      {
        dir,
        now: () => NOW,
      },
    )
    const second = rewindSession(input({ expect: { tailRecords: 4, lastTs: ts(8) } }), {
      dir,
      now: () => new Date(NOW.getTime() + 1000),
    })
    expect(first).toMatchObject({ ok: true, removedChatId: `${SID}-backup-01` })
    expect(second).toMatchObject({ ok: true, removedChatId: `${SID}-backup-02` })
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([
      `${SID}-backup-02`,
      `${SID}-backup-01`,
    ])
    expect(existsSync(join(dir, `${SID}-backup-01.jsonl`))).toBe(true)
  })

  it("a file with a torn last line is cut, and the copy still has each record", () => {
    const { dir, path, lines } = session()
    appendFileSync(path, '{"kind":"assistant","ts":"torn')
    const out = rewindSession(input(), { dir, now: () => NOW })
    expect(out).toMatchObject({ ok: true, removedRecords: 7 })
    const after = parseLines(readFileSync(path, "utf8"))
    expect(after.dropped).toEqual([])
    expect(after.records.length).toBe(U2 + 1)
    const copy = parseLines(readFileSync(join(dir, `${SID}-backup-01.jsonl`), "utf8"))
    expect(copy.records.length).toBe(lines.length - 1)
  })
})

describe("rewindSession: the stale check and odd files", () => {
  it("the store of this process appends after its own rewind (adoptPath)", () => {
    const dir = tmp()
    const store = SessionStore.open({
      sid: SID,
      model: "test",
      cwd: "/project",
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
      dir,
      staleCheck: true,
    })
    store.appendUser("first")
    const target = store.appendUser("second")
    const path = join(dir, `${SID}.jsonl`)
    const before = parseLines(readFileSync(path, "utf8")).records
    const index = before.findIndex((r) => r.kind === "user" && r.id === target)
    const out = rewindSession(
      { sid: SID, targetUserId: target, expect: countTail(before, index), mode: "send" },
      { dir },
    )
    expect(out).toMatchObject({ ok: true, removedRecords: before.length - index })
    expect(store.isStale()).toBe(false)
    const next = store.appendUser("the new second")
    const after = parseLines(readFileSync(path, "utf8"))
    expect(after.dropped).toEqual([])
    expect(after.records.slice(index).map((r) => r.kind)).toEqual(["history_edit", "user"])
    expect(after.records.at(-1)).toMatchObject({ kind: "user", id: next })
  })

  it("a line before the target that is not a record stays in the file", () => {
    const { dir, path, lines } = session()
    const odd = "this line is not JSON"
    const withOdd = [...lines.slice(0, 3), odd, ...lines.slice(3)]
    writeFileSync(path, `${withOdd.join("\n")}\n`)
    const out = rewindSession(input(), { dir, now: () => NOW })
    expect(out).toMatchObject({ ok: true, removedRecords: 7 })
    const after = readFileSync(path, "utf8")
    expect(after.startsWith(`${withOdd.slice(0, U2 + 1).join("\n")}\n`)).toBe(true)
    expect(after.split("\n").filter(Boolean).length).toBe(U2 + 2)
  })

  it("a note that does not serialize refuses the act before a write", () => {
    const { dir, path, text } = session()
    const loop: {
      firstRemoved: number
      lastRemoved: number
      filesThatStay: string[]
      me?: unknown
    } = { firstRemoved: 1, lastRemoved: 2, filesThatStay: [] }
    loop.me = loop
    const out = rewindSession(input({ note: loop }), { dir, now: () => NOW })
    expect(out).toMatchObject({ ok: false, code: "invalid_input" })
    expect(readFileSync(path, "utf8")).toBe(text)
    expect(files(dir)).toEqual([`${SID}.jsonl`])
  })

  it("an error that no step expects gives `write_failed`, and the chat is not cut", () => {
    const { dir, path, text } = session()
    let calls = 0
    const out = rewindSession(input(), {
      dir,
      // The clock fails at the time of the act, after the lock and the host check.
      now: () => {
        calls++
        if (calls > 1) throw new Error("clock broke")
        return NOW
      },
    })
    expect(out).toMatchObject({ ok: false, code: "write_failed" })
    expect(readFileSync(path, "utf8")).toBe(text)
    expect(files(dir)).toEqual([`${SID}.jsonl`])
  })
})

describe("rewindSession: each refusal changes nothing", () => {
  /** Run a refused act and check that the folder has the same files and bytes. */
  function refused(
    code: string,
    over: Partial<Parameters<typeof rewindSession>[0]>,
    deps: RewindDeps = {},
    extraFiles: string[] = [],
  ) {
    const s = session()
    const out = rewindSession(input(over), { dir: s.dir, now: () => NOW, ...deps })
    expect(out).toMatchObject({ ok: false, code })
    expect(readFileSync(s.path, "utf8")).toBe(s.text)
    expect(files(s.dir)).toEqual([`${SID}.jsonl`, ...extraFiles].toSorted())
    expect(readRemovedChats(SID, s.dir)).toEqual([])
    return { ...s, out }
  }

  it("`invalid_input` for an unsafe session id or target id", () => {
    refused("invalid_input", { targetUserId: "../u2" })
    refused("invalid_input", { targetUserId: "" })
    const dir = tmp()
    expect(rewindSession(input({ sid: "../x" }), { dir })).toMatchObject({
      ok: false,
      code: "invalid_input",
    })
    expect(files(dir)).toEqual([])
  })

  it("`not_found` for a session with no file", () => {
    const dir = tmp()
    expect(rewindSession(input(), { dir })).toMatchObject({ ok: false, code: "not_found" })
    expect(files(dir)).toEqual([])
  })

  it("`target_not_found` for a prompt that is not in the file", () => {
    refused("target_not_found", { targetUserId: "u404" })
  })

  it("`changed` with the counts of now, for another count or another last time", () => {
    const a = refused("changed", { expect: { tailRecords: 5, lastTs: ts(11) } })
    expect(a.out).toMatchObject({ now: EXPECT_U2 })
    const b = refused("changed", { expect: { tailRecords: 6, lastTs: ts(8) } })
    expect(b.out).toMatchObject({ now: EXPECT_U2 })
  })

  it("a busy host: a sync throw refuses with `busy`", () => {
    refused(
      "busy",
      {},
      {
        beforeWrite: () => {
          throw new Error("a turn runs")
        },
      },
    )
    refused(
      "busy",
      {},
      {
        beforeWrite: () => {
          throw Object.assign(new Error("a turn runs"), { code: "busy" })
        },
      },
    )
    refused(
      "busy",
      {},
      {
        beforeWrite: () => {
          throw Object.assign(new Error("other"), { code: "ENOENT" })
        },
      },
    )
  })

  it("a host that compacts: the code of the throw is kept", () => {
    const { out } = refused(
      "compacting",
      {},
      {
        beforeWrite: () => {
          throw Object.assign(new Error("a compaction runs"), { code: "compacting" })
        },
      },
    )
    expect(out).toMatchObject({ message: "a compaction runs" })
  })

  it("an `async` host check gives `handler_unavailable`, also when it would refuse", () => {
    const asyncOk = (async () => {}) as unknown as (p: PreparedRewind) => void
    refused("handler_unavailable", {}, { beforeWrite: asyncOk })
    const asyncRefuse = (async () => {
      throw new Error("busy, but too late")
    }) as unknown as (p: PreparedRewind) => void
    refused("handler_unavailable", {}, { beforeWrite: asyncRefuse })
  })

  it("`locked` while another act holds the lock", () => {
    const s = session()
    writeFileSync(lockPath(s.dir), JSON.stringify({ pid: 4242, at: NOW.toISOString() }))
    const out = rewindSession(input(), { dir: s.dir, now: () => NOW, pidAlive: () => true })
    expect(out).toMatchObject({ ok: false, code: "locked" })
    expect(readFileSync(s.path, "utf8")).toBe(s.text)
    expect(files(s.dir)).toEqual([`${SID}.jsonl`, `${SID}.rewind.lock`])
  })

  it("`save_failed` at step 5: the new copy is removed in the same call", () => {
    const s = session()
    // The sidecar cannot be appended: its path is a folder.
    mkdirSync(removedSidecarPath(SID, s.dir))
    const out = rewindSession(input(), { dir: s.dir, now: () => NOW })
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(s.path, "utf8")).toBe(s.text)
    expect(files(s.dir)).toEqual([`${SID}.jsonl`, `${SID}.removed.jsonl`])
  })

  it("`write_failed` at step 6: no copy, no row, and the next copy gets a new number", () => {
    const s = session()
    // The name of the temporary file is taken, so the `wx` write of step 6 fails.
    const taken = `${s.path}.history-edit-${process.pid}-${NOW.getTime()}.tmp`
    writeFileSync(taken, "not mine\n")
    const out = rewindSession(input(), { dir: s.dir, now: () => NOW })
    expect(out).toMatchObject({ ok: false, code: "write_failed" })
    expect(readFileSync(s.path, "utf8")).toBe(s.text)
    // The sidecar line of the refused act stays, and gives no row.
    expect(files(s.dir)).toEqual(
      [`${SID}.jsonl`, `${SID}.removed.jsonl`, taken.slice(s.dir.length + 1)].toSorted(),
    )
    expect(readFileSync(taken, "utf8")).toBe("not mine\n")
    expect(readRemovedChats(SID, s.dir)).toEqual([])
    expect(existsSync(join(s.dir, "index.jsonl"))).toBe(false)

    const again = rewindSession(input(), { dir: s.dir, now: () => new Date(NOW.getTime() + 5) })
    expect(again).toMatchObject({ ok: true, removedChatId: `${SID}-backup-02` })
    expect(readRemovedChats(SID, s.dir).map((r) => r.removedChatId)).toEqual([`${SID}-backup-02`])
  })

  it.skipIf(IS_ROOT)("`save_failed` at step 4: a folder that refuses a new file", () => {
    const s = session()
    const out = rewindSession(input(), {
      dir: s.dir,
      now: () => NOW,
      // The lock exists. Now the folder becomes read-only, as a full disk does.
      beforeWrite: () => chmodSync(s.dir, 0o555),
    })
    chmodSync(s.dir, 0o755)
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(s.path, "utf8")).toBe(s.text)
    expect(files(s.dir).filter((f) => f.includes("-backup-"))).toEqual([])
    expect(existsSync(removedSidecarPath(SID, s.dir))).toBe(false)
  })
})
