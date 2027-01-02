/**
 * Crash and concurrency tests of the rewind transaction (spec 11.5):
 * C-01 (a crash after each of the steps 4 to 8), C-03 (2 calls on one
 * session), C-04 (an append before step 7), C-06 (the copy cannot be
 * written), C-09 (an append between step 7 and step 8).
 *
 * The invariant of each case: the active file is the full chat or the cut
 * chat, never a mix, and no saved copy of an act that was not refused is gone.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { isRewindScratchFile, readRemovedChats, removedSidecarPath } from "./removed-index.ts"
import { type RewindDeps, rewindSession } from "./session-rewind.ts"
import { parseLines, type SessionRecord } from "./session-store.ts"

const SID = "crash-sid"
const COPY_1 = `${SID}-backup-01`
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

function ts(n: number): string {
  return `2027-01-01T10:00:${String(n).padStart(2, "0")}.000Z`
}

function line(r: object): string {
  return JSON.stringify(r)
}

/** 3 prompts. The target `u2` is at line 5: 6 counted records from it to the end. */
function fixtureLines(): string[] {
  const reply = (n: number, text: string) => ({
    kind: "assistant",
    ts: ts(n),
    content: [{ type: "text", text }],
    stopReason: "end_turn",
  })
  return [
    {
      kind: "meta",
      formatVersion: 1,
      sid: SID,
      createdAt: ts(0),
      model: "test",
      cwd: "/project",
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
    },
    { kind: "attach", ts: ts(0), pid: 1, startTime: "x", hostname: "h" },
    { kind: "user", ts: ts(1), content: "first", id: "u1" },
    reply(2, "reply 1"),
    { kind: "note", ts: ts(3), text: "kept note" },
    { kind: "user", ts: ts(4), content: "second", id: "u2" },
    {
      kind: "assistant",
      ts: ts(5),
      content: [{ type: "tool_use", id: "t2", name: "Bash", input: {} }],
      stopReason: "tool_use",
    },
    { kind: "tool_result", ts: ts(6), tool_use_id: "t2", content: "ok", isError: false },
    reply(7, "reply 2"),
    { kind: "user", ts: ts(8), content: "third", id: "u3" },
    reply(9, "reply 3"),
  ].map(line)
}

const TARGET_LINE = 5
const EXPECT = { tailRecords: 6, lastTs: ts(9) }
const INPUT = { sid: SID, targetUserId: "u2", expect: EXPECT, mode: "send" as const }

interface Fixture {
  dir: string
  path: string
  lines: string[]
  /** The bytes of the full chat. */
  full: string
  /** The bytes of the prefix of the cut chat (the audit record follows it). */
  prefix: string
}

function session(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "ma-rewind-crash-"))
  dirs.push(dir)
  const lines = fixtureLines()
  const path = join(dir, `${SID}.jsonl`)
  const full = `${lines.join("\n")}\n`
  writeFileSync(path, full)
  return { dir, path, lines, full, prefix: `${lines.slice(0, TARGET_LINE).join("\n")}\n` }
}

function files(dir: string): string[] {
  return readdirSync(dir).toSorted()
}

function tmpFiles(dir: string): string[] {
  return files(dir).filter((f) => f.endsWith(".tmp"))
}

function copyFiles(dir: string): string[] {
  return files(dir).filter((f) => f.includes("-backup-"))
}

function parsed(path: string): SessionRecord[] {
  const out = parseLines(readFileSync(path, "utf8"))
  // The file parses: no line is a part of a record.
  expect(out.dropped).toEqual([])
  return out.records
}

/** The records that a saved copy of `lines` must hold, after its meta record. */
function chatOf(lines: readonly string[]): SessionRecord[] {
  return parseLines(lines.join("\n")).records.filter(
    (r) => r.kind !== "meta" && r.kind !== "attach" && r.kind !== "detach",
  )
}

/** Tell which chat the active file holds. It fails for a mix. */
function activeState(f: Fixture): "full" | "cut" {
  const text = readFileSync(f.path, "utf8")
  if (text === f.full) return "full"
  expect(text.startsWith(f.prefix)).toBe(true)
  const rest = text.slice(f.prefix.length).split("\n").filter(Boolean)
  expect(rest.length).toBe(1)
  expect(JSON.parse(rest[0] ?? "")).toMatchObject({ kind: "history_edit", targetUserId: "u2" })
  parsed(f.path)
  return "cut"
}

/** The copy of the first act holds the full chat, with the meta of a saved copy. */
function expectCopyIsFullChat(f: Fixture, extra: readonly string[] = []): void {
  const copy = parsed(join(f.dir, `${COPY_1}.jsonl`))
  expect(copy[0]).toMatchObject({ kind: "meta", sid: COPY_1, backup: true, backupOfSid: SID })
  expect(copy.slice(1)).toEqual(chatOf([...f.lines, ...extra]))
}

/** Run the act with a crash after `step`. */
function crashAfter(f: Fixture, step: 4 | 5 | 6 | 7 | 8): void {
  const seen: number[] = []
  expect(() =>
    rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        seen.push(s)
        if (s === step) throw new Error(`crash after step ${step}`)
      },
    }),
  ).toThrow(`crash after step ${step}`)
  expect(seen).toEqual([4, 5, 6, 7, 8].filter((s) => s <= step))
}

/** The deps of a later process: the process of the crash is dead. */
function later(ms = 1000): RewindDeps {
  return { now: () => new Date(NOW.getTime() + ms), pidAlive: () => false }
}

// ---------------------------------------------------------------------------
// C-01
// ---------------------------------------------------------------------------

describe("C-01: a crash after a step of the transaction", () => {
  it("after step 4: the full chat, and an orphan copy with no sidecar line", () => {
    const f = session()
    crashAfter(f, 4)
    expect(activeState(f)).toBe("full")
    expectCopyIsFullChat(f)
    expect(existsSync(removedSidecarPath(SID, f.dir))).toBe(false)
    expect(readRemovedChats(SID, f.dir)).toEqual([])
    expect(tmpFiles(f.dir)).toEqual([])
    expect(files(f.dir)).toEqual([`${COPY_1}.jsonl`, `${SID}.jsonl`, `${SID}.rewind.lock`])
  })

  it("after step 5: the full chat, and the copy is a row with the same chat", () => {
    const f = session()
    crashAfter(f, 5)
    expect(activeState(f)).toBe("full")
    expectCopyIsFullChat(f)
    const rows = readRemovedChats(SID, f.dir)
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({
      removedChatId: COPY_1,
      by: "rewind",
      backupSid: COPY_1,
      backupOfSid: SID,
      prompts: 2,
      replies: 3,
      toolCalls: 1,
      bytes: statSync(join(f.dir, `${COPY_1}.jsonl`)).size,
    })
    expect(tmpFiles(f.dir)).toEqual([])
  })

  it.each([6, 7] as const)(
    "after step %i: the full chat, the copy, its line, and one stale temporary file",
    (step) => {
      const f = session()
      crashAfter(f, step)
      expect(activeState(f)).toBe("full")
      expectCopyIsFullChat(f)
      expect(readRemovedChats(SID, f.dir).map((r) => r.removedChatId)).toEqual([COPY_1])
      const tmps = tmpFiles(f.dir)
      expect(tmps.length).toBe(1)
      expect(isRewindScratchFile(tmps[0] ?? "")).toBe(true)
      // The temporary file is complete: it is the cut chat.
      const tmpText = readFileSync(join(f.dir, tmps[0] ?? ""), "utf8")
      expect(tmpText.startsWith(f.prefix)).toBe(true)
      expect(parseLines(tmpText).records.at(-1)).toMatchObject({
        kind: "history_edit",
        backupSid: COPY_1,
      })
    },
  )

  it("after step 8: the cut chat, and the record names a copy with the full chat", () => {
    const f = session()
    crashAfter(f, 8)
    expect(activeState(f)).toBe("cut")
    const audit = parsed(f.path).at(-1)
    expect(audit).toMatchObject({
      kind: "history_edit",
      backupSid: COPY_1,
      droppedRecordCount: 6,
      mode: "send",
    })
    expectCopyIsFullChat(f)
    expect(readRemovedChats(SID, f.dir).map((r) => r.removedChatId)).toEqual([COPY_1])
    expect(tmpFiles(f.dir)).toEqual([])
    // The shared index has no line. The list does not read it, so the row is there.
    expect(existsSync(join(f.dir, "index.jsonl"))).toBe(false)
  })

  it.each([4, 5, 6, 7] as const)(
    "the next act after a crash at step %i works, keeps the old copy and takes a new number",
    (step) => {
      const f = session()
      crashAfter(f, step)
      const copyBefore = readFileSync(join(f.dir, `${COPY_1}.jsonl`), "utf8")

      // A live lock that is younger than 10 minutes is not taken.
      const held = rewindSession(INPUT, { dir: f.dir, now: () => NOW, pidAlive: () => true })
      expect(held).toMatchObject({ ok: false, code: "locked" })
      expect(activeState(f)).toBe("full")

      const out = rewindSession(INPUT, { dir: f.dir, ...later() })
      expect(out).toMatchObject({ ok: true, removedChatId: `${SID}-backup-02` })
      expect(activeState(f)).toBe("cut")
      expect(parsed(f.path).at(-1)).toMatchObject({ backupSid: `${SID}-backup-02` })
      // No copy is deleted or written again.
      expect(readFileSync(join(f.dir, `${COPY_1}.jsonl`), "utf8")).toBe(copyBefore)
      expect(copyFiles(f.dir)).toEqual([`${COPY_1}.jsonl`, `${SID}-backup-02.jsonl`])
      expect(existsSync(join(f.dir, `${SID}.rewind.lock`))).toBe(false)
    },
  )

  it("the next act after a crash at step 8 finds the cut chat and removes nothing", () => {
    const f = session()
    crashAfter(f, 8)
    const active = readFileSync(f.path, "utf8")
    const out = rewindSession(INPUT, { dir: f.dir, ...later() })
    expect(out).toMatchObject({ ok: false, code: "target_not_found" })
    expect(readFileSync(f.path, "utf8")).toBe(active)
    expect(copyFiles(f.dir)).toEqual([`${COPY_1}.jsonl`])
    expectCopyIsFullChat(f)
  })

  it("a lock older than 10 minutes is taken, also when its process is alive", () => {
    const f = session()
    crashAfter(f, 4)
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => new Date(NOW.getTime() + 10 * 60_000 + 1),
      pidAlive: () => true,
    })
    expect(out).toMatchObject({ ok: true, removedChatId: `${SID}-backup-02` })
  })
})

describe("C-01: a crash, with an attach and a target_switch in the cut part", () => {
  const attached = line({ kind: "attach", ts: ts(7), pid: 2, startTime: "y", hostname: "h" })
  const switched = line({
    kind: "target_switch",
    ts: ts(8),
    providerId: "p",
    model: "other",
    discardedThinking: true,
  })

  /** The fixture, with the 2 records after `reply 2`. The counts of `EXPECT` do not change. */
  function resumedSession(): Fixture {
    const f = session()
    f.lines.splice(9, 0, attached, switched)
    f.full = `${f.lines.join("\n")}\n`
    writeFileSync(f.path, f.full)
    return f
  }

  it.each([4, 5, 6, 7, 8] as const)(
    "step %i: the full chat, or the cut chat with the 2 records, and never a part",
    (step) => {
      const f = resumedSession()
      crashAfter(f, step)
      const active = readFileSync(f.path, "utf8")
      if (step < 8) {
        expect(active).toBe(f.full)
      } else {
        // The 2 lines are in the same replace as the cut, with their exact bytes.
        const head = `${f.prefix}${attached}\n${switched}\n`
        expect(active.startsWith(head)).toBe(true)
        const rest = active.slice(head.length).split("\n").filter(Boolean)
        expect(rest.length).toBe(1)
        expect(JSON.parse(rest[0] ?? "")).toMatchObject({ kind: "history_edit" })
      }
      // The copy has the full chat, with the switch and with no process record.
      expectCopyIsFullChat(f)
    },
  )
})

// ---------------------------------------------------------------------------
// C-03
// ---------------------------------------------------------------------------

describe("C-03: 2 calls on one session", () => {
  it("a call during another call gets `locked`, and one copy is named by the file", () => {
    const f = session()
    let inner: unknown
    const outer = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      beforeWrite: () => {
        inner = rewindSession(INPUT, { dir: f.dir, now: () => NOW })
      },
    })
    expect(inner).toMatchObject({ ok: false, code: "locked" })
    expect(outer).toMatchObject({ ok: true, removedChatId: COPY_1 })
    expect(activeState(f)).toBe("cut")
    expect(copyFiles(f.dir)).toEqual([`${COPY_1}.jsonl`])
    expect(parsed(f.path).filter((r) => r.kind === "history_edit").length).toBe(1)
  })

  it("a call with the counts of before the other call gets `changed`, and leaves no copy", () => {
    const f = session()
    const first = rewindSession(INPUT, { dir: f.dir, now: () => NOW })
    expect(first).toMatchObject({ ok: true })
    const active = readFileSync(f.path, "utf8")
    // The second caller read the file before the first act: 8 records from `u1`.
    const second = rewindSession(
      { ...INPUT, targetUserId: "u1", expect: { tailRecords: 8, lastTs: ts(9) } },
      { dir: f.dir, ...later() },
    )
    expect(second).toMatchObject({
      ok: false,
      code: "changed",
      now: { tailRecords: 2, lastTs: ts(2) },
    })
    expect(readFileSync(f.path, "utf8")).toBe(active)
    expect(copyFiles(f.dir)).toEqual([`${COPY_1}.jsonl`])
  })

  it("2 processes at the same time: one ok, the other refused, one copy", async () => {
    const f = session()
    const module = join(import.meta.dir, "session-rewind.ts")
    // Each process holds the lock for 400 ms in its host check, so the 2 acts overlap.
    const script = `
      const { rewindSession } = await import(${JSON.stringify(module)})
      const out = rewindSession(${JSON.stringify(INPUT)}, {
        dir: ${JSON.stringify(f.dir)},
        beforeWrite: () => { const end = Date.now() + 400; while (Date.now() < end) {} },
      })
      process.stdout.write(JSON.stringify({ ok: out.ok, code: out.code, id: out.removedChatId }))
    `
    const run = async () => {
      const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (code !== 0) throw new Error(`child exit ${code}: ${err}`)
      return JSON.parse(out) as { ok: boolean; code?: string; id?: string }
    }
    const results = await Promise.all([run(), run()])
    const won = results.filter((r) => r.ok)
    const lost = results.filter((r) => !r.ok)
    expect(won.length).toBe(1)
    expect(lost.length).toBe(1)
    expect(["locked", "changed", "target_not_found"]).toContain(lost[0]?.code ?? "")

    expect(activeState(f)).toBe("cut")
    const edits = parsed(f.path).filter((r) => r.kind === "history_edit")
    expect(edits.length).toBe(1)
    expect(edits[0]).toMatchObject({ backupSid: won[0]?.id })
    // The refused act left no copy. The copy of the other act holds the full chat.
    expect(copyFiles(f.dir)).toEqual([`${won[0]?.id}.jsonl`])
    expect(parsed(join(f.dir, `${won[0]?.id}.jsonl`)).slice(1)).toEqual(chatOf(f.lines))
    expect(existsSync(join(f.dir, `${SID}.rewind.lock`))).toBe(false)
    expect(tmpFiles(f.dir)).toEqual([])
  }, 30_000)
})

// ---------------------------------------------------------------------------
// C-04
// ---------------------------------------------------------------------------

describe("C-04: another process appends a record before step 7", () => {
  const lateUser = line({ kind: "user", ts: ts(20), content: "from another process", id: "u9" })

  it.each([4, 5, 6] as const)("an append after step %i gives `changed`", (step) => {
    const f = session()
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s === step) appendFileSync(f.path, `${lateUser}\n`)
      },
    })
    expect(out).toMatchObject({
      ok: false,
      code: "changed",
      now: { tailRecords: 7, lastTs: ts(20) },
    })
    // Nothing is removed: the full chat and the new record.
    expect(readFileSync(f.path, "utf8")).toBe(`${f.full}${lateUser}\n`)
    // No copy and no temporary file stay, and the lock is free.
    expect(files(f.dir)).toEqual([`${SID}.jsonl`, `${SID}.removed.jsonl`])
    // The sidecar line of the refused act stays, and gives no row.
    const sidecar = readFileSync(removedSidecarPath(SID, f.dir), "utf8").split("\n").filter(Boolean)
    expect(sidecar.length).toBe(1)
    expect(JSON.parse(sidecar[0] ?? "")).toMatchObject({ removedChatId: COPY_1 })
    expect(readRemovedChats(SID, f.dir)).toEqual([])

    // The next act, with the counts of `now`, works and takes a new number.
    if (out.ok || !out.now) throw new Error("no counts")
    const again = rewindSession({ ...INPUT, expect: out.now }, { dir: f.dir, ...later() })
    expect(again).toMatchObject({
      ok: true,
      removedChatId: `${SID}-backup-02`,
      removedRecords: 7,
    })
    expect(readRemovedChats(SID, f.dir).map((r) => r.removedChatId)).toEqual([`${SID}-backup-02`])
    expect(parsed(join(f.dir, `${SID}-backup-02.jsonl`)).slice(1)).toEqual(
      chatOf([...f.lines, lateUser]),
    )
  })

  it("a file that another process replaced with the same size gives `changed`", () => {
    const f = session()
    const other = f.full.replace('"third"', '"THIRD"')
    expect(other.length).toBe(f.full.length)
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s !== 6) return
        // As a rewind or an undo of another process does: a new file, then a rename.
        rmSync(f.path)
        writeFileSync(f.path, other)
      },
    })
    expect(out).toMatchObject({ ok: false, code: "changed" })
    expect(readFileSync(f.path, "utf8")).toBe(other)
    expect(copyFiles(f.dir)).toEqual([])
    expect(tmpFiles(f.dir)).toEqual([])
  })

  it("the same, when the replace comes between the read and step 4", () => {
    const f = session()
    const other = f.full.replace('"third"', '"THIRD"')
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      // The host check runs after the read of step 2 and before each write.
      beforeWrite: () => {
        const next = join(f.dir, "other-process-file")
        writeFileSync(next, other)
        renameSync(next, f.path)
      },
    })
    expect(out).toMatchObject({ ok: false, code: "changed" })
    // The file of the other process is not cut and not written over.
    expect(readFileSync(f.path, "utf8")).toBe(other)
    expect(copyFiles(f.dir)).toEqual([])
    expect(tmpFiles(f.dir)).toEqual([])
    expect(existsSync(join(f.dir, `${SID}.rewind.lock`))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// C-06
// ---------------------------------------------------------------------------

describe("C-06: the copy cannot be written", () => {
  it.skipIf(IS_ROOT)("a read-only folder gives `save_failed` and the same bytes", () => {
    const f = session()
    chmodSync(f.dir, 0o555)
    const out = rewindSession(INPUT, { dir: f.dir, now: () => NOW })
    chmodSync(f.dir, 0o755)
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(f.path, "utf8")).toBe(f.full)
    expect(files(f.dir)).toEqual([`${SID}.jsonl`])
  })

  it.skipIf(IS_ROOT)("a folder that becomes read-only after the host check: the same", () => {
    const f = session()
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      beforeWrite: () => chmodSync(f.dir, 0o555),
    })
    chmodSync(f.dir, 0o755)
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(f.path, "utf8")).toBe(f.full)
    expect(copyFiles(f.dir)).toEqual([])
    expect(tmpFiles(f.dir)).toEqual([])
    expect(readRemovedChats(SID, f.dir)).toEqual([])
  })

  it("a session with no meta record gives `save_failed` and the same bytes", () => {
    const f = session()
    const noMeta = `${f.lines.slice(1).join("\n")}\n`
    writeFileSync(f.path, noMeta)
    const out = rewindSession(INPUT, { dir: f.dir, now: () => NOW })
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(f.path, "utf8")).toBe(noMeta)
    expect(files(f.dir)).toEqual([`${SID}.jsonl`])
  })
})

// ---------------------------------------------------------------------------
// C-09
// ---------------------------------------------------------------------------

describe("C-09: another process appends between step 7 and step 8", () => {
  const late = [
    line({ kind: "user", ts: ts(30), content: "late prompt", id: "u9" }),
    line({
      kind: "assistant",
      ts: ts(31),
      content: [{ type: "tool_use", id: "t9", name: "Bash", input: {} }],
      stopReason: "tool_use",
    }),
  ]

  it("the late records are in the saved copy, and a second sidecar line has the new size", () => {
    const f = session()
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s === 7) appendFileSync(f.path, `${late.join("\n")}\n`)
      },
    })
    expect(out).toMatchObject({
      ok: true,
      removedChatId: COPY_1,
      removedRecords: 8,
      removedToolUseIds: ["t2", "t9"],
    })
    // The active file is the cut chat: the late records are not after the cut.
    expect(activeState(f)).toBe("cut")
    expect(readFileSync(f.path, "utf8")).not.toContain("late prompt")
    // No byte is lost: the copy has the full chat and the late records, in order.
    expectCopyIsFullChat(f, late)
    const copyText = readFileSync(join(f.dir, `${COPY_1}.jsonl`), "utf8")
    expect(copyText.endsWith(`${late.join("\n")}\n`)).toBe(true)

    const sidecar = readFileSync(removedSidecarPath(SID, f.dir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    expect(sidecar.length).toBe(2)
    expect(sidecar[0]).toMatchObject({ removedChatId: COPY_1, prompts: 2, replies: 3 })
    expect(sidecar[1]).toMatchObject({
      removedChatId: COPY_1,
      prompts: 3,
      replies: 4,
      toolCalls: 2,
      lastTs: ts(31),
      bytes: statSync(join(f.dir, `${COPY_1}.jsonl`)).size,
    })
    expect(sidecar[1].bytes).toBeGreaterThan(sidecar[0].bytes)
    // The last line of the id wins: one row, with the new counts.
    const rows = readRemovedChats(SID, f.dir)
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({ prompts: 3, bytes: sidecar[1].bytes })
  })

  it("a late line that is not complete is not a record, and does not stop the act", () => {
    const f = session()
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s === 7) appendFileSync(f.path, `${late[0]}\n{"kind":"assistant","ts":"torn`)
      },
    })
    expect(out).toMatchObject({ ok: true, removedRecords: 7 })
    expect(activeState(f)).toBe("cut")
    expectCopyIsFullChat(f, [late[0] ?? ""])
  })

  it("a last record with no newline is in the copy one time, with the late record", () => {
    const f = session()
    // The last line of the read is a complete record, but its newline is absent.
    writeFileSync(f.path, f.full.slice(0, -1))
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s === 7) appendFileSync(f.path, `\n${late[0]}\n`)
      },
    })
    expect(out).toMatchObject({ ok: true, removedRecords: 7 })
    expectCopyIsFullChat(f, [late[0] ?? ""])
    expect(readRemovedChats(SID, f.dir)[0]).toMatchObject({ prompts: 3, replies: 3 })
  })

  it("a late record after a torn tail of the read is in the copy", () => {
    const f = session()
    // The file of the read ends in the middle of a line. An append of another
    // process then starts a new line first, as `appendJsonlLine` does.
    appendFileSync(f.path, '{"kind":"assistant","ts":"torn')
    const out = rewindSession(INPUT, {
      dir: f.dir,
      now: () => NOW,
      fault: (s) => {
        if (s === 7) appendFileSync(f.path, `\n${late[0]}\n`)
      },
    })
    expect(out).toMatchObject({ ok: true, removedRecords: 7 })
    expectCopyIsFullChat(f, [late[0] ?? ""])
    parsed(f.path)
  })

  it("with no late append, the sidecar has one line", () => {
    const f = session()
    expect(rewindSession(INPUT, { dir: f.dir, now: () => NOW })).toMatchObject({ ok: true })
    const sidecar = readFileSync(removedSidecarPath(SID, f.dir), "utf8").split("\n").filter(Boolean)
    expect(sidecar.length).toBe(1)
  })
})
