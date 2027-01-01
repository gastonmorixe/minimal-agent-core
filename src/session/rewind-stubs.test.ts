/**
 * Wave 0 of the rewind feature: each stub returns `handler_unavailable`, an
 * empty list or zero counts, and writes nothing. The package that fills a stub
 * (WP-C2, WP-C3, WP-C4) replaces its cases here with the real tests.
 */

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { appendJsonlLine } from "./append-jsonl-line.ts"
import {
  appendRemovedLine,
  isRewindScratchFile,
  nextRemovedChatId,
  type RemovedChatInfo,
  readRemovedChats,
  removedSidecarPath,
} from "./removed-index.ts"
import {
  countTail,
  replaceActiveFile,
  rewindSession,
  withRewindLock,
  writeSavedCopy,
} from "./session-rewind.ts"
import {
  listRemovedChats,
  restoreRemovedChat,
  sweepRewindLeftovers,
} from "./session-rewind-restore.ts"
import {
  adoptPath,
  isStalePath,
  SessionRewoundElsewhereError,
  trackedIdentity,
  trackPath,
} from "./session-writer-guard.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ma-rewind-stubs-"))
}

const SID = "ma-stub-sid"
const EXPECT = { tailRecords: 0, lastTs: null }

describe("removed-index (wave 0)", () => {
  it("isRewindScratchFile accepts the lock and the temporary files only", () => {
    expect(isRewindScratchFile(`${SID}.rewind.lock`)).toBe(true)
    expect(isRewindScratchFile(`${SID}.jsonl.history-edit-123-1700000000000.tmp`)).toBe(true)
    expect(isRewindScratchFile("other.history-edit-x.tmp")).toBe(true)
    expect(isRewindScratchFile(`${SID}.jsonl`)).toBe(false)
    expect(isRewindScratchFile(`${SID}.removed.jsonl`)).toBe(false)
    expect(isRewindScratchFile(`${SID}.tasks.jsonl`)).toBe(false)
    expect(isRewindScratchFile(`${SID}.draft`)).toBe(false)
    expect(isRewindScratchFile(`${SID}.history-edit-1.tmp.bak`)).toBe(false)
    expect(isRewindScratchFile(`${SID}.rewind.lock.old`)).toBe(false)
    expect(isRewindScratchFile("")).toBe(false)
  })

  it("removedSidecarPath is <dir>/<sid>.removed.jsonl", () => {
    expect(removedSidecarPath(SID, "/x/sessions")).toBe(join("/x/sessions", `${SID}.removed.jsonl`))
  })

  it("readRemovedChats of a session with no sidecar gives an empty list", () => {
    const dir = tmp()
    expect(readRemovedChats(SID, dir)).toEqual([])
    expect(listRemovedChats(SID, { dir })).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  })

  it("nextRemovedChatId has the form <sid>-backup-NN", () => {
    expect(nextRemovedChatId(SID, tmp())).toMatch(new RegExp(`^${SID}-backup-\\d{2,}$`))
  })

  it("the stub appendRemovedLine throws and writes nothing", () => {
    const dir = tmp()
    const line: RemovedChatInfo = {
      removedChatId: `${SID}-backup-01`,
      by: "rewind",
      at: "2027-01-01T00:00:00.000Z",
      backupSid: `${SID}-backup-01`,
      backupOfSid: SID,
      prompts: 1,
      replies: 1,
      toolCalls: 0,
      firstTs: "",
      lastTs: "",
      firstNumber: 0,
      lastNumber: 0,
    }
    expect(() => appendRemovedLine(SID, dir, line)).toThrow()
    expect(readdirSync(dir)).toEqual([])
  })
})

describe("session-rewind and session-rewind-restore (wave 0)", () => {
  it("each act returns handler_unavailable and writes nothing", () => {
    const dir = tmp()
    const rewind = rewindSession(
      { sid: SID, targetUserId: "u1", expect: EXPECT, mode: "send" },
      { dir },
    )
    const undo = restoreRemovedChat(
      { sid: SID, removedChatId: `${SID}-backup-01`, expect: EXPECT },
      { dir },
    )
    expect(rewind).toMatchObject({ ok: false, code: "handler_unavailable" })
    expect(undo).toMatchObject({ ok: false, code: "handler_unavailable" })
    expect(readdirSync(dir)).toEqual([])
  })

  it("the stub helpers do not run the work and write nothing", () => {
    const dir = tmp()
    let ran = false
    const locked = withRewindLock(SID, dir, {}, () => {
      ran = true
      return 1
    })
    expect(locked).toMatchObject({ ok: false, code: "handler_unavailable" })
    expect(ran).toBe(false)
    expect(() => writeSavedCopy([], SID, dir, "2027-01-01T00:00:00.000Z")).toThrow()
    expect(replaceActiveFile(join(dir, `${SID}.jsonl`), ["{}"], 0, {})).toEqual({
      ok: false,
      code: "write_failed",
    })
    expect(countTail([], 0)).toEqual({ tailRecords: 0, lastTs: null })
    expect(readdirSync(dir)).toEqual([])
  })

  it("the stub sweep removes nothing", () => {
    const dir = tmp()
    writeFileSync(join(dir, `${SID}.rewind.lock`), "1\n")
    writeFileSync(join(dir, `${SID}.jsonl.history-edit-1-1.tmp`), "x\n")
    expect(sweepRewindLeftovers(SID, { dir })).toEqual({
      tmpRemoved: 0,
      lockRemoved: false,
      linesAdded: 0,
    })
    expect(readdirSync(dir).length).toBe(2)
  })
})

describe("session-writer-guard (wave 0)", () => {
  it("no path is tracked, so no path is stale", () => {
    const path = join(tmp(), `${SID}.jsonl`)
    writeFileSync(path, "{}\n")
    trackPath(path)
    adoptPath(path)
    expect(trackedIdentity(path)).toBeUndefined()
    expect(isStalePath(path)).toBe(false)
    expect(isStalePath(join(tmp(), "absent.jsonl"))).toBe(false)
  })

  it("the error has the code rewound_elsewhere", () => {
    const err = new SessionRewoundElsewhereError()
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe("rewound_elsewhere")
  })

  it("appendJsonlLine accepts the third parameter and still appends", () => {
    const path = join(tmp(), "a.jsonl")
    appendJsonlLine(path, '{"a":1}')
    appendJsonlLine(path, '{"a":2}', undefined)
    appendJsonlLine(path, '{"a":3}', { dev: 1, ino: 2 })
    expect(readFileSync(path, "utf-8")).toBe('{"a":1}\n{"a":2}\n{"a":3}\n')
  })
})
