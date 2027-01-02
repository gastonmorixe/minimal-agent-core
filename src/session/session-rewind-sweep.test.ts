/**
 * The sweep after a crash (contracts 1.3 rule 3, spec 5.3 list rule 4):
 * U-CORE-08 (the sweep part) and C-02. The sweep removes only old temporary
 * files and a stale lock, and it never deletes or changes a saved copy.
 */

import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { removedSidecarPath } from "./removed-index.ts"
import { rewindSession } from "./session-rewind.ts"
import {
  listRemovedChats,
  restoreRemovedChat,
  sweepRewindLeftovers,
} from "./session-rewind-restore.ts"
import { parseLines, SessionStore } from "./session-store.ts"

const SID = "sweep-sid"
const ZERO = { tmpRemoved: 0, lockRemoved: false, linesAdded: 0 }
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ts(n: number): string {
  return `2027-01-01T10:00:${String(n).padStart(2, "0")}.000Z`
}

function metaOf(sid: string, over: object = {}): object {
  return {
    kind: "meta",
    formatVersion: 1,
    sid,
    createdAt: ts(0),
    model: "test",
    cwd: "/project",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
    ...over,
  }
}

function pair(n: number, id: string): object[] {
  return [
    { kind: "user", ts: ts(n), content: `prompt ${id}`, id },
    {
      kind: "assistant",
      ts: ts(n + 1),
      content: [{ type: "text", text: `reply ${id}` }],
      stopReason: "end_turn",
    },
  ]
}

function jsonl(records: readonly object[]): string {
  return records.map((r) => `${JSON.stringify(r)}\n`).join("")
}

const CHAT = [...pair(1, "u1"), ...pair(3, "u2")]

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-sweep-"))
  dirs.push(dir)
  writeFileSync(join(dir, `${SID}.jsonl`), jsonl([metaOf(SID), ...CHAT]))
  return dir
}

function copyId(n: number): string {
  return `${SID}-backup-${String(n).padStart(2, "0")}`
}

/** A saved copy with no sidecar line, as a crash after step 4 or an old build leaves it. */
function orphan(dir: string, n: number): string {
  const text = jsonl([
    metaOf(copyId(n), { backup: true, backupOfSid: SID, createdAt: ts(n) }),
    ...CHAT,
  ])
  writeFileSync(join(dir, `${copyId(n)}.jsonl`), text)
  return text
}

function file(dir: string, name: string, ageMs: number): void {
  writeFileSync(join(dir, name), "x\n")
  const at = new Date(Date.now() - ageMs)
  utimesSync(join(dir, name), at, at)
}

function names(dir: string): string[] {
  return readdirSync(dir).toSorted()
}

function prompts(path: string): string[] {
  return parseLines(readFileSync(path, "utf8")).records.flatMap((r) =>
    r.kind === "user" ? [r.id ?? "?"] : [],
  )
}

describe("sweepRewindLeftovers: temporary files and the lock", () => {
  it("removes a temporary file older than 60 s and keeps a younger one", () => {
    const dir = folder()
    file(dir, `${SID}.jsonl.history-edit-1-1.tmp`, 61_000)
    file(dir, `${SID}.jsonl.history-edit-1-2.tmp`, 5_000)
    file(dir, "notes.tmp", 999_000)
    expect(sweepRewindLeftovers(SID, { dir })).toEqual({ ...ZERO, tmpRemoved: 1 })
    expect(names(dir)).toEqual(
      ["notes.tmp", `${SID}.jsonl`, `${SID}.jsonl.history-edit-1-2.tmp`].toSorted(),
    )
  })

  it("removes the lock of a dead process, and a lock older than 10 minutes", () => {
    for (const [ageMs, alive] of [
      [1000, false],
      [10 * 60_000 + 1000, true],
    ] as const) {
      const dir = folder()
      const lock = JSON.stringify({ pid: 4242, at: new Date(Date.now() - ageMs).toISOString() })
      writeFileSync(join(dir, `${SID}.rewind.lock`), lock)
      expect(sweepRewindLeftovers(SID, { dir, pidAlive: () => alive })).toEqual({
        ...ZERO,
        lockRemoved: true,
      })
      expect(names(dir)).toEqual([`${SID}.jsonl`])
    }
  })

  it("does nothing while a live process holds a lock younger than 10 minutes", () => {
    const dir = folder()
    orphan(dir, 1)
    file(dir, `${SID}.jsonl.history-edit-1-1.tmp`, 61_000)
    const lock = JSON.stringify({ pid: 4242, at: new Date().toISOString() })
    writeFileSync(join(dir, `${SID}.rewind.lock`), lock)
    const before = names(dir)
    expect(sweepRewindLeftovers(SID, { dir, pidAlive: () => true })).toEqual(ZERO)
    expect(names(dir)).toEqual(before)
    expect(readFileSync(join(dir, `${SID}.rewind.lock`), "utf8")).toBe(lock)
  })

  it("does not take the lock of another session", () => {
    const dir = folder()
    writeFileSync(join(dir, "other.rewind.lock"), JSON.stringify({ pid: 1, at: ts(0) }))
    expect(sweepRewindLeftovers(SID, { dir, pidAlive: () => false })).toEqual(ZERO)
    expect(existsSync(join(dir, "other.rewind.lock"))).toBe(true)
  })

  it("an absent folder and an unsafe id give zero counts", () => {
    expect(sweepRewindLeftovers(SID, { dir: join(folder(), "absent") })).toEqual(ZERO)
    expect(sweepRewindLeftovers("../x", { dir: folder() })).toEqual(ZERO)
    expect(listRemovedChats("../x", { dir: folder() })).toEqual([])
  })
})

describe("sweepRewindLeftovers: saved copies", () => {
  it("a folder with 5 copies keeps 5 copies with the same bytes, and each gets one line", () => {
    const dir = folder()
    const texts = [1, 2, 3, 4, 5].map((n) => orphan(dir, n))
    expect(sweepRewindLeftovers(SID, { dir })).toEqual({ ...ZERO, linesAdded: 5 })
    expect(
      [1, 2, 3, 4, 5].map((n) => readFileSync(join(dir, `${copyId(n)}.jsonl`), "utf8")),
    ).toEqual(texts)
    const rows = listRemovedChats(SID, { dir })
    expect(rows.map((r) => r.removedChatId)).toEqual([5, 4, 3, 2, 1].map(copyId))
    expect(rows[0]).toMatchObject({
      by: "rewind",
      at: ts(5),
      backupSid: copyId(5),
      backupOfSid: SID,
      noCounts: true,
      prompts: 0,
      bytes: statSync(join(dir, `${copyId(5)}.jsonl`)).size,
    })
    // A second sweep adds no line.
    const sidecar = readFileSync(removedSidecarPath(SID, dir), "utf8")
    expect(sweepRewindLeftovers(SID, { dir })).toEqual(ZERO)
    expect(readFileSync(removedSidecarPath(SID, dir), "utf8")).toBe(sidecar)
  })

  it("the line comes from the audit record when the active file has one", () => {
    const dir = folder()
    orphan(dir, 1)
    orphan(dir, 2)
    const removed = {
      prompts: 3,
      replies: 4,
      toolCalls: 5,
      firstTs: ts(1),
      lastTs: ts(9),
      firstNumber: 2,
      lastNumber: 4,
    }
    appendFileSync(
      join(dir, `${SID}.jsonl`),
      jsonl([
        {
          kind: "history_edit",
          ts: ts(20),
          targetUserId: "u9",
          backupSid: copyId(1),
          droppedRecordCount: 2,
          removed,
        },
        { kind: "history_restore", ts: ts(21), restoredFrom: copyId(1), savedAs: copyId(2) },
      ]),
    )
    expect(sweepRewindLeftovers(SID, { dir }).linesAdded).toBe(2)
    const rows = listRemovedChats(SID, { dir })
    expect(rows[0]).toMatchObject({ removedChatId: copyId(2), by: "undo", at: ts(21) })
    expect(rows[1]).toMatchObject({
      removedChatId: copyId(1),
      by: "rewind",
      at: ts(20),
      ...removed,
    })
    expect(rows[1]?.noCounts).toBeUndefined()
  })

  it("a copy of an old build can be restored after the sweep", () => {
    const dir = folder()
    orphan(dir, 1)
    writeFileSync(join(dir, `${SID}.jsonl`), jsonl([metaOf(SID), ...pair(1, "u1")]))
    sweepRewindLeftovers(SID, { dir })
    const out = restoreRemovedChat(
      { sid: SID, removedChatId: copyId(1), expect: { tailRecords: 2, lastTs: ts(2) } },
      { dir },
    )
    expect(out).toMatchObject({ ok: true, removedChatId: copyId(2) })
    expect(prompts(join(dir, `${SID}.jsonl`))).toEqual(["u1", "u2"])
  })

  it("a copy that a crash cut gets no line, and is not deleted", () => {
    const dir = folder()
    const text = orphan(dir, 1)
    writeFileSync(join(dir, `${copyId(1)}.jsonl`), text.slice(0, -20))
    writeFileSync(join(dir, `${copyId(2)}.jsonl`), "")
    expect(sweepRewindLeftovers(SID, { dir }).linesAdded).toBe(0)
    expect(listRemovedChats(SID, { dir })).toEqual([])
    expect(readFileSync(join(dir, `${copyId(1)}.jsonl`), "utf8")).toBe(text.slice(0, -20))
    expect(existsSync(join(dir, `${copyId(2)}.jsonl`))).toBe(true)
  })

  it("a meta record longer than the first read is found", () => {
    const dir = folder()
    const meta = metaOf(copyId(1), { backup: true, backupOfSid: SID, pad: "é".repeat(50_000) })
    writeFileSync(join(dir, `${copyId(1)}.jsonl`), jsonl([meta, ...CHAT]))
    expect(sweepRewindLeftovers(SID, { dir }).linesAdded).toBe(1)
  })

  it("the copies of another session, also of a copy of this one, get no line", () => {
    const dir = folder()
    writeFileSync(join(dir, "other-backup-01.jsonl"), jsonl([metaOf("other", { backup: true })]))
    writeFileSync(join(dir, `${copyId(1)}-backup-01.jsonl`), jsonl([metaOf("x", { backup: true })]))
    expect(sweepRewindLeftovers(SID, { dir })).toEqual(ZERO)
  })

  it("a line that the list hides (an empty try) is not added again", () => {
    const dir = folder()
    const now = () => new Date(ts(30))
    rewindSession(
      { sid: SID, targetUserId: "u2", expect: { tailRecords: 2, lastTs: ts(4) }, mode: "stop" },
      { dir, now },
    )
    restoreRemovedChat(
      { sid: SID, removedChatId: copyId(1), expect: { tailRecords: 0, lastTs: null } },
      { dir, now },
    )
    expect(names(dir)).toContain(`${copyId(2)}.jsonl`)
    expect(listRemovedChats(SID, { dir }).length).toBe(1)
    expect(sweepRewindLeftovers(SID, { dir })).toEqual(ZERO)
  })
})

describe("C-02: an open after a real kill during an undo", () => {
  it.each([4, 5, 6, 7, 8] as const)(
    "SIGKILL after step %i: the open sweeps, each copy stays, and the undo works",
    async (step) => {
      const dir = folder()
      const path = join(dir, `${SID}.jsonl`)
      rewindSession(
        { sid: SID, targetUserId: "u2", expect: { tailRecords: 2, lastTs: ts(4) }, mode: "send" },
        { dir },
      )
      appendFileSync(path, jsonl(pair(40, "try")))
      const active = readFileSync(path, "utf8")
      const copy1 = readFileSync(join(dir, `${copyId(1)}.jsonl`), "utf8")
      const input = {
        sid: SID,
        removedChatId: copyId(1),
        expect: { tailRecords: 2, lastTs: ts(41) },
      }
      const script = `
        const { restoreRemovedChat } = await import(${JSON.stringify(join(import.meta.dir, "session-rewind-restore.ts"))})
        restoreRemovedChat(${JSON.stringify(input)}, {
          dir: ${JSON.stringify(dir)},
          fault: (s) => { if (s === ${step}) process.kill(process.pid, "SIGKILL") },
        })
        process.stdout.write("not killed")
      `
      const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
      const out = await new Response(proc.stdout).text()
      await proc.exited
      expect(out).toBe("")
      expect(proc.signalCode).toBe("SIGKILL")
      expect(existsSync(join(dir, `${SID}.rewind.lock`))).toBe(true)
      if (step < 8) expect(readFileSync(path, "utf8")).toBe(active)
      else expect(prompts(path)).toEqual(["u1", "u2"])

      // The next open, 2 minutes later.
      SessionStore.open({
        sid: SID,
        dir,
        model: "test",
        cwd: "/project",
        systemHash: "s",
        toolsHash: "t",
        agentVersion: "0",
        existsOk: true,
        rewindSweep: true,
        now: () => new Date(Date.now() + 120_000),
      })
      expect(names(dir).filter((n) => n.endsWith(".tmp") || n.endsWith(".lock"))).toEqual([])
      expect(readFileSync(join(dir, `${copyId(1)}.jsonl`), "utf8")).toBe(copy1)
      expect(prompts(join(dir, `${copyId(2)}.jsonl`))).toEqual(["u1", "try"])
      expect(listRemovedChats(SID, { dir }).map((r) => r.removedChatId)).toEqual([
        copyId(2),
        copyId(1),
      ])

      // The present chat is one of the 2 chats, and an undo gives the other one.
      const next =
        step < 8
          ? input
          : { ...input, removedChatId: copyId(2), expect: { tailRecords: 0, lastTs: null } }
      expect(restoreRemovedChat(next, { dir })).toMatchObject({ ok: true })
      expect(prompts(path)).toEqual(step < 8 ? ["u1", "u2"] : ["u1", "try"])
    },
    30_000,
  )
})
