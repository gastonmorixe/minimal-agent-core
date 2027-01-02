/**
 * Cases of wave 0 of the rewind feature that stay: the file names of the
 * sidecar, the scratch files and the saved copies. The cases of the stubs are
 * replaced by the tests of the real code.
 */

import { mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  isRewindScratchFile,
  nextRemovedChatId,
  readRemovedChats,
  removedSidecarPath,
} from "./removed-index.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ma-rewind-stubs-"))
}

const SID = "ma-stub-sid"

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
    expect(readdirSync(dir)).toEqual([])
  })

  it("nextRemovedChatId has the form <sid>-backup-NN", () => {
    expect(nextRemovedChatId(SID, tmp())).toMatch(new RegExp(`^${SID}-backup-\\d{2,}$`))
  })
})
