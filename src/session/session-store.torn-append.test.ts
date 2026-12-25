/**
 * Torn-append recovery and clean-append invariants for `SessionStore.write`.
 *
 * Kept out of `session-store.test.ts` to stay under the max-lines budget.
 *
 * @module session/session-store.torn-append.test
 */

import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { loadSession } from "./session-restore.ts"
import { parseLines, SessionStore, type UserRecord } from "./session-store.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ma-session-torn-append-"))
}

const baseOpenOpts = {
  model: "test-model-1",
  cwd: "/tmp/example",
  systemHash: "deadbeef",
  toolsHash: "cafebabe",
  agentVersion: "test",
}

describe("SessionStore.write torn-append guard", () => {
  it("writes exactly one line per record with no extra blank lines on clean appends", () => {
    const dir = tmp()
    const store = SessionStore.open({ ...baseOpenOpts, sid: "ma-clean-lines", dir })

    store.appendUser("first")
    store.appendAssistant([{ type: "text", text: "reply" }], "end_turn")
    store.appendNote("done")

    const raw = readFileSync(store.path, "utf-8")
    expect(raw.endsWith("\n")).toBe(true)
    expect(raw.includes("\n\n")).toBe(false)
    // meta + 3 appended records + trailing empty segment after final "\n"
    const rawLines = raw.split("\n")
    expect(rawLines).toHaveLength(5)
    expect(rawLines[4]).toBe("")
    for (const line of rawLines.slice(0, 4)) {
      expect(line.length).toBeGreaterThan(0)
      expect(() => JSON.parse(line)).not.toThrow()
    }
  })

  it("recovers after a torn partial write without swallowing the next record", () => {
    const dir = tmp()
    const sid = "ma-torn-append"
    const store = SessionStore.open({ ...baseOpenOpts, sid, dir })

    store.appendUser("before tear")
    // Simulate a write interrupted part-way with no trailing newline.
    appendFileSync(
      store.path,
      '{"kind":"assistant","ts":"2026-04-28T00:00:01Z","content":[{"type":',
    )
    // The next valid append must isolate the torn line instead of joining it.
    store.appendUser("after tear")
    store.appendNote("still clean")

    const raw = readFileSync(store.path, "utf-8")
    expect(raw.endsWith("\n")).toBe(true)
    expect(raw.includes("\n\n")).toBe(false)
    // meta + user1 + torn + user2 + note + trailing ""
    expect(raw.split("\n")).toHaveLength(6)

    const { records, dropped } = parseLines(raw)
    expect(dropped).toHaveLength(1)
    expect(dropped[0]?.line).toBe(3)
    expect(records).toHaveLength(4)
    expect((records[1] as UserRecord).content).toBe("before tear")
    expect((records[2] as UserRecord).content).toBe("after tear")
    expect((records[3] as { kind: string }).kind).toBe("note")

    const loaded = loadSession(sid, dir)
    expect(loaded.dropped).toHaveLength(1)
    expect(loaded.records).toHaveLength(4)
    expect((loaded.records[2] as UserRecord).content).toBe("after tear")
  })

  it("recovers when a reopened store appends after a torn partial write", () => {
    const dir = tmp()
    const sid = "ma-torn-reopen"
    const first = SessionStore.open({ ...baseOpenOpts, sid, dir })
    first.appendUser("before crash")
    appendFileSync(first.path, '{"kind":"note","ts":"2026-04-28T00:00:02Z","text":"half')

    const reopened = SessionStore.open({ ...baseOpenOpts, sid, dir, existsOk: true })
    reopened.appendUser("after reopen")

    const loaded = loadSession(sid, dir)
    expect(loaded.dropped).toHaveLength(1)
    expect(loaded.dropped[0]?.line).toBe(3)
    expect(loaded.records).toHaveLength(3)
    expect((loaded.records[1] as UserRecord).content).toBe("before crash")
    expect((loaded.records[2] as UserRecord).content).toBe("after reopen")
  })

  it("recovers after a torn write ending mid-UTF-8 character", () => {
    const dir = tmp()
    const store = SessionStore.open({ ...baseOpenOpts, sid: "ma-torn-utf8", dir })

    // Partial JSON ending with an incomplete 3-byte UTF-8 sequence (no "\n").
    appendFileSync(store.path, Buffer.from([0x7b, 0x22, 0xe2, 0x80]))
    store.appendUser("after utf8 tear")

    const { records, dropped } = parseLines(readFileSync(store.path, "utf-8"))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]?.line).toBe(2)
    expect(records).toHaveLength(2)
    expect((records[1] as UserRecord).content).toBe("after utf8 tear")
  })

  it("does not prepend a leading newline when appending to an empty file", () => {
    const dir = tmp()
    const store = SessionStore.open({ ...baseOpenOpts, sid: "ma-empty-append", dir })

    writeFileSync(store.path, "")
    store.appendNote("first on empty")

    const raw = readFileSync(store.path, "utf-8")
    expect(raw.startsWith("\n")).toBe(false)
    expect(raw.endsWith("\n")).toBe(true)
    const rawLines = raw.split("\n")
    expect(rawLines).toHaveLength(2)
    expect((JSON.parse(rawLines[0] ?? "") as { kind: string; text: string }).text).toBe(
      "first on empty",
    )
  })
})
