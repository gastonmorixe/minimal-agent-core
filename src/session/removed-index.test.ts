/**
 * The sidecar of removed chats (contracts 1.2, spec 5.3 list rules 1 to 9).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import {
  appendRemovedLine,
  nextRemovedChatId,
  type RemovedChatInfo,
  readRemovedChats,
  removedSidecarPath,
} from "./removed-index.ts"

const SID = "rx-sid"
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-removed-index-"))
  dirs.push(dir)
  return dir
}

function info(n: number, over: Partial<RemovedChatInfo> = {}): RemovedChatInfo {
  const id = `${SID}-backup-${String(n).padStart(2, "0")}`
  return {
    removedChatId: id,
    by: "rewind",
    at: `2027-01-01T00:00:0${n}.000Z`,
    backupSid: id,
    backupOfSid: SID,
    prompts: 1,
    replies: 1,
    toolCalls: 0,
    firstTs: "2027-01-01T00:00:00.000Z",
    lastTs: "2027-01-01T00:00:01.000Z",
    firstNumber: 1,
    lastNumber: 1,
    ...over,
  }
}

/** Make the copy file that a sidecar line names. */
function copyFile(dir: string, id: string): string {
  const path = join(dir, `${id}.jsonl`)
  writeFileSync(path, '{"kind":"meta"}\n')
  return path
}

describe("appendRemovedLine", () => {
  it("appends one JSON line for each call", () => {
    const dir = tmp()
    appendRemovedLine(SID, dir, info(1))
    appendRemovedLine(SID, dir, info(2))
    const text = readFileSync(removedSidecarPath(SID, dir), "utf8")
    expect(text.endsWith("\n")).toBe(true)
    const lines = text.split("\n").filter(Boolean)
    expect(lines.map((l) => JSON.parse(l))).toEqual([info(1), info(2)])
  })

  it("starts a new line after a torn tail", () => {
    const dir = tmp()
    writeFileSync(removedSidecarPath(SID, dir), '{"removedChatId":"torn')
    appendRemovedLine(SID, dir, info(1))
    const lines = readFileSync(removedSidecarPath(SID, dir), "utf8").split("\n").filter(Boolean)
    expect(lines.length).toBe(2)
    expect(JSON.parse(lines[1] ?? "")).toEqual(info(1))
  })

  it("throws when the sidecar cannot be written, and makes no file", () => {
    const dir = tmp()
    mkdirSync(removedSidecarPath(SID, dir))
    expect(() => appendRemovedLine(SID, dir, info(1))).toThrow()
  })
})

describe("readRemovedChats", () => {
  it("gives an empty list with no sidecar", () => {
    expect(readRemovedChats(SID, tmp())).toEqual([])
  })

  it("gives the rows newest first by `at`", () => {
    const dir = tmp()
    for (const n of [2, 3, 1]) {
      copyFile(dir, info(n).removedChatId)
      appendRemovedLine(SID, dir, info(n))
    }
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([
      `${SID}-backup-03`,
      `${SID}-backup-02`,
      `${SID}-backup-01`,
    ])
  })

  it("the last line of an id wins", () => {
    const dir = tmp()
    copyFile(dir, info(1).removedChatId)
    appendRemovedLine(SID, dir, info(1, { prompts: 1, bytes: 10 }))
    appendRemovedLine(SID, dir, info(1, { prompts: 2, bytes: 20 }))
    const rows = readRemovedChats(SID, dir)
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({ prompts: 2, bytes: 20 })
  })

  it("skips a line that does not parse, and a line with a wrong shape", () => {
    const dir = tmp()
    copyFile(dir, info(1).removedChatId)
    copyFile(dir, info(2).removedChatId)
    appendRemovedLine(SID, dir, info(1))
    writeFileSync(
      removedSidecarPath(SID, dir),
      `{not json\n[1,2]\n"text"\nnull\n{"removedChatId":7}\n{"removedChatId":"../../x","by":"rewind","at":"a","backupSid":"../../x","backupOfSid":"s"}\n`,
      { flag: "a" },
    )
    appendRemovedLine(SID, dir, info(2))
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([
      `${SID}-backup-02`,
      `${SID}-backup-01`,
    ])
  })

  it("ignores a line with no copy file", () => {
    const dir = tmp()
    const kept = copyFile(dir, info(1).removedChatId)
    const gone = copyFile(dir, info(2).removedChatId)
    appendRemovedLine(SID, dir, info(1))
    appendRemovedLine(SID, dir, info(2))
    expect(readRemovedChats(SID, dir).length).toBe(2)
    unlinkSync(gone)
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([`${SID}-backup-01`])
    // The read deletes nothing and does not change the sidecar.
    expect(readFileSync(kept, "utf8")).toBe('{"kind":"meta"}\n')
    expect(
      readFileSync(removedSidecarPath(SID, dir), "utf8").split("\n").filter(Boolean).length,
    ).toBe(2)
  })

  it("leaves out a row with 0 prompts and 0 replies, but keeps a noCounts row", () => {
    const dir = tmp()
    copyFile(dir, info(1).removedChatId)
    copyFile(dir, info(2).removedChatId)
    appendRemovedLine(SID, dir, info(1, { prompts: 0, replies: 0 }))
    appendRemovedLine(SID, dir, info(2, { prompts: 0, replies: 0, noCounts: true }))
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([`${SID}-backup-02`])
  })

  it("reads the sidecar of this sid only, and never the shared index", () => {
    const dir = tmp()
    // A shared index that cannot be read as a file: a read of it would throw.
    mkdirSync(join(dir, "index.jsonl"))
    copyFile(dir, info(1).removedChatId)
    appendRemovedLine(SID, dir, info(1))
    copyFile(dir, "other-backup-01")
    appendRemovedLine("other", dir, {
      ...info(1),
      removedChatId: "other-backup-01",
      backupSid: "other-backup-01",
      backupOfSid: "other",
    })
    expect(readRemovedChats(SID, dir).map((r) => r.removedChatId)).toEqual([`${SID}-backup-01`])
  })

  it("a fork reads the line that names the copy of its parent", () => {
    const dir = tmp()
    copyFile(dir, info(1).removedChatId)
    appendRemovedLine(SID, dir, info(1))
    // The fork copies `<sid>.removed.jsonl` under its own sid.
    writeFileSync(
      removedSidecarPath("fork-sid", dir),
      readFileSync(removedSidecarPath(SID, dir), "utf8"),
    )
    const rows = readRemovedChats("fork-sid", dir)
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({ removedChatId: `${SID}-backup-01`, backupOfSid: SID })
  })
})

describe("nextRemovedChatId", () => {
  it("starts at 01", () => {
    expect(nextRemovedChatId(SID, tmp())).toBe(`${SID}-backup-01`)
  })

  it("is 1 plus the highest number in the folder names", () => {
    const dir = tmp()
    copyFile(dir, `${SID}-backup-01`)
    copyFile(dir, `${SID}-backup-04`)
    mkdirSync(join(dir, `${SID}-backup-07.blobs`))
    copyFile(dir, "other-backup-55")
    copyFile(dir, `${SID}x-backup-60`)
    expect(nextRemovedChatId(SID, dir)).toBe(`${SID}-backup-08`)
  })

  it("does not use a number again after a delete by hand", () => {
    const dir = tmp()
    for (const n of [1, 2, 3]) {
      copyFile(dir, info(n).removedChatId)
      appendRemovedLine(SID, dir, info(n))
    }
    unlinkSync(join(dir, `${SID}-backup-03.jsonl`))
    unlinkSync(join(dir, `${SID}-backup-02.jsonl`))
    expect(nextRemovedChatId(SID, dir)).toBe(`${SID}-backup-04`)
  })

  it("counts a sidecar line of a refused act, which has no file", () => {
    const dir = tmp()
    appendRemovedLine(SID, dir, info(5))
    expect(nextRemovedChatId(SID, dir)).toBe(`${SID}-backup-06`)
  })

  it("goes past 99", () => {
    const dir = tmp()
    copyFile(dir, `${SID}-backup-99`)
    expect(nextRemovedChatId(SID, dir)).toBe(`${SID}-backup-100`)
  })

  it("tolerates a sidecar that cannot be read", () => {
    const dir = tmp()
    mkdirSync(removedSidecarPath(SID, dir))
    copyFile(dir, `${SID}-backup-02`)
    expect(nextRemovedChatId(SID, dir)).toBe(`${SID}-backup-03`)
  })
})
