/**
 * Wave 0 of the rewind feature: each stub returns `handler_unavailable`, an
 * empty list or zero counts, and writes nothing. The package that fills a stub
 * (WP-C2, WP-C3, WP-C4) replaces its cases here with the real tests.
 */

import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  isRewindScratchFile,
  nextRemovedChatId,
  readRemovedChats,
  removedSidecarPath,
} from "./removed-index.ts"
import {
  listRemovedChats,
  restoreRemovedChat,
  sweepRewindLeftovers,
} from "./session-rewind-restore.ts"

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
})

describe("session-rewind and session-rewind-restore (wave 0)", () => {
  it("the stub undo returns handler_unavailable and writes nothing", () => {
    const dir = tmp()
    const undo = restoreRemovedChat(
      { sid: SID, removedChatId: `${SID}-backup-01`, expect: EXPECT },
      { dir },
    )
    expect(undo).toMatchObject({ ok: false, code: "handler_unavailable" })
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
