/**
 * The rewind hooks of `SessionStore` (wave 0): the fork skip, the sidecar
 * copy, the sweep call at an open, `staleCheck`, `isStale`, `adoptFile`, and
 * the new record kind. Kept out of `session-store.test.ts` for its max-lines
 * budget.
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  type HistoryEditRecord,
  type HistoryRestoreRecord,
  parseLines,
  type RewindRecord,
  SessionStore,
  sessionFilePath,
  type UserRecord,
} from "./session-store.ts"
import { isStalePath, trackedIdentity } from "./session-writer-guard.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ma-session-store-rewind-"))
}

const baseOpenOpts = {
  model: "test-model-1",
  cwd: "/tmp/example",
  systemHash: "deadbeef",
  toolsHash: "cafebabe",
  agentVersion: "test",
}

describe("SessionStore.fork and the rewind files", () => {
  it("fork skips the lock and a temporary file, and copies the sidecar", () => {
    const dir = tmp()
    const srcSid = "ma-parent-rewind-A"
    const dstSid = "ma-fork-rewind-A"
    SessionStore.open({ ...baseOpenOpts, sid: srcSid, dir }).appendUser("first user prompt")
    const tmpSuffix = ".jsonl.history-edit-123-456.tmp"
    writeFileSync(join(dir, `${srcSid}.rewind.lock`), "123\n")
    writeFileSync(join(dir, `${srcSid}${tmpSuffix}`), "partial\n")
    writeFileSync(join(dir, `${srcSid}.removed.jsonl`), '{"removedChatId":"x"}\n')
    writeFileSync(join(dir, `${srcSid}.draft`), "draft\n")

    SessionStore.fork({ ...baseOpenOpts, srcSid, dstSid, dir })

    expect(existsSync(join(dir, `${dstSid}.rewind.lock`))).toBe(false)
    expect(existsSync(join(dir, `${dstSid}${tmpSuffix}`))).toBe(false)
    expect(readFileSync(join(dir, `${dstSid}.removed.jsonl`), "utf-8")).toBe(
      '{"removedChatId":"x"}\n',
    )
    // Another sidecar is copied as before.
    expect(readFileSync(join(dir, `${dstSid}.draft`), "utf-8")).toBe("draft\n")
    // The parent keeps its own files.
    expect(existsSync(join(dir, `${srcSid}.rewind.lock`))).toBe(true)
    expect(existsSync(join(dir, `${srcSid}${tmpSuffix}`))).toBe(true)
  })
})

describe("SessionStore.open and the rewind hooks", () => {
  it("an open with staleCheck absent tracks no path", () => {
    const dir = tmp()
    const store = SessionStore.open({ ...baseOpenOpts, sid: "ma-stale-A", dir })
    expect(trackedIdentity(store.path)).toBeUndefined()
    expect(isStalePath(store.path)).toBe(false)
    expect(store.isStale()).toBe(false)
    store.adoptFile()
    expect(trackedIdentity(store.path)).toBeUndefined()
  })

  it("an open with staleCheck still opens and appends", () => {
    const dir = tmp()
    const sid = "ma-stale-D"
    const store = SessionStore.open({ ...baseOpenOpts, sid, dir, staleCheck: true })
    expect(store.isStale()).toBe(false)
    store.appendUser("hello")
    const { records } = parseLines(readFileSync(sessionFilePath(sid, dir), "utf-8"))
    expect(records.map((r) => r.kind)).toEqual(["meta", "user"])
  })

  it("sweeps what an old rewind left only with rewindSweep", () => {
    const dir = tmp()
    const sid = "ma-sweep-A"
    const copySid = `${sid}-backup-01`
    SessionStore.open({ ...baseOpenOpts, sid, dir }).appendUser("hello")
    const meta = {
      kind: "meta",
      formatVersion: 1,
      sid: copySid,
      createdAt: "2027-01-01T00:00:00.000Z",
      ...baseOpenOpts,
      backup: true,
      backupOfSid: sid,
    }
    const user = { kind: "user", ts: "2027-01-01T00:00:01.000Z", content: "old", id: "u1" }
    writeFileSync(
      sessionFilePath(copySid, dir),
      `${JSON.stringify(meta)}\n${JSON.stringify(user)}\n`,
    )
    const leftover = join(dir, `${sid}.jsonl.history-edit-1-1.tmp`)
    writeFileSync(leftover, "x\n")
    const old = new Date(Date.now() - 61_000)
    utimesSync(leftover, old, old)
    const names = readdirSync(dir).sort()

    for (const rewindSweep of [undefined, false]) {
      SessionStore.open({ ...baseOpenOpts, sid, dir, existsOk: true, rewindSweep })
      expect(readdirSync(dir).sort()).toEqual(names)
    }

    SessionStore.open({ ...baseOpenOpts, sid, dir, existsOk: true, rewindSweep: true })
    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(join(dir, `${sid}.removed.jsonl`))).toBe(true)
  })

  it("a second open with existsOk changes no file and adds none", () => {
    const dir = tmp()
    const sid = "ma-stale-B"
    SessionStore.open({ ...baseOpenOpts, sid, dir }).appendUser("hello")
    const before = readFileSync(sessionFilePath(sid, dir), "utf-8")
    const names = readdirSync(dir).sort()
    SessionStore.open({ ...baseOpenOpts, sid, dir, existsOk: true })
    expect(readFileSync(sessionFilePath(sid, dir), "utf-8")).toBe(before)
    expect(readdirSync(dir).sort()).toEqual(names)
  })
})

describe("the record types of contracts 1.1", () => {
  it("a history_restore record parses and is not conversation content", () => {
    const dir = tmp()
    const sid = "ma-stale-C"
    SessionStore.open({ ...baseOpenOpts, sid, dir })
    const restore: HistoryRestoreRecord = {
      kind: "history_restore",
      ts: "2027-01-01T00:00:00.000Z",
      restoredFrom: `${sid}-backup-01`,
      savedAs: `${sid}-backup-02`,
    }
    writeFileSync(sessionFilePath(sid, dir), `${JSON.stringify(restore)}\n`, { flag: "a" })
    const { records } = parseLines(readFileSync(sessionFilePath(sid, dir), "utf-8"))
    expect(records.at(-1)).toEqual(restore)
    // Only the marker after the meta: the session is still "unused".
    const store = SessionStore.open({ ...baseOpenOpts, sid, dir, existsOk: true })
    expect(store.cleanupIfUnused()).toBe(true)
  })

  it("session-store.ts exports the record types, with the new optional fields", () => {
    const user: UserRecord = {
      kind: "user",
      ts: "t",
      content: "x",
      origin: { source: "inject", injectSource: "cron:1", midTurn: true },
    }
    const edit: HistoryEditRecord = {
      kind: "history_edit",
      ts: "t",
      targetUserId: "u1",
      backupSid: "s-backup-01",
      droppedRecordCount: 2,
      mode: "stop",
      notePending: { firstRemoved: 1, lastRemoved: 2, filesThatStay: [] },
    }
    const rewind: RewindRecord = { kind: "rewind", ts: "t", to: "u1", droppedCount: 0 }
    expect(user.origin?.source).toBe("inject")
    expect(edit.mode).toBe("stop")
    expect(rewind.kind).toBe("rewind")
  })
})
