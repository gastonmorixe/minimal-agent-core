import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { getDiagnosticBus, type LogEvent } from "../bus/diagnostic-bus.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

// Show the kind and the facts of a text, because core has no words of its own.
const text: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind}: ${facts.detail ?? facts.status ?? ""}`,
}

let dir = ""
let file = ""
let records = ""
let warnings: LogEvent[] = []
let off = () => {}

beforeEach(() => {
  const tmp = join(import.meta.dir, "../../tmp")
  mkdirSync(tmp, { recursive: true })
  dir = mkdtempSync(join(tmp, "tools-tracking-failure-"))
  file = join(dir, "input.txt")
  records = join(dir, "sid.files.jsonl")
  writeFileSync(file, "old")
  warnings = []
  off = getDiagnosticBus().on(
    (event) => event.source.startsWith("file-tracking"),
    (event) => warnings.push(event),
  )
})

afterEach(() => {
  off()
  if (existsSync(records)) chmodSync(records, 0o600)
  rmSync(dir, { recursive: true, force: true })
})

/** One process of the session. Call it again for a restart. */
function open() {
  const store = new FileTrackingStore({ sid: "sid", dir })
  const run = (tool: "Read" | "Edit" | "Write", input: Record<string, unknown> = {}) =>
    executeTool(tool, { file_path: file, ...input }, { fileTrackingStore: store, text })
  const edit = (from: string, to: string) => run("Edit", { old_string: from, new_string: to })
  return { store, run, edit }
}

const disk = () => readFileSync(file, "utf8")

// The root user can read and write a file with each mode.
describe.skipIf(process.getuid?.() === 0)("a records file with an access fault", () => {
  it("E22: Read, Edit and Write work when the records file is read-only", async () => {
    const { store, run, edit } = open()
    chmodSync(records, 0o400)

    const read = await run("Read")
    expect(read).toMatchObject({ content: "1\told" })
    expect(read.is_error).toBeFalsy()
    expect(store.lookup(file)?.observation).toBeDefined()

    const edited = await edit("old", "new")
    expect(edited.content).not.toContain("tracking failed")
    expect(edited.is_error).toBeFalsy()
    const written = await run("Write", { content: "last" })
    expect(written).toMatchObject({ content: "tool_text.Write.written: " })
    expect(written.is_error).toBeFalsy()
    expect(disk()).toBe("last")

    // The full check stays on in this process.
    writeFileSync(file, "peer")
    expect(await edit("peer", "x")).toMatchObject({ reason: "stale", is_error: true })
    expect((await run("Write", { content: "x" })).content).toBe("tool_text.Write.stale: changed")
    expect(disk()).toBe("peer")

    // An absent file has the same path.
    const absent = await run("Read", { file_path: join(dir, "absent.txt") })
    expect(absent.content).toContain("ENOENT")

    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain("EACCES")
    expect(warnings[0]?.message).toContain(records)
    expect(readFileSync(records, "utf8")).toBe("")

    // After a restart a new Read is necessary.
    const next = open()
    expect(await next.edit("peer", "x")).toMatchObject({ reason: "missing_read", is_error: true })
    expect(disk()).toBe("peer")
  })

  it("S3: with an unreadable records file, each change needs a new Read", async () => {
    const first = open()
    await first.run("Read")
    chmodSync(records, 0o000)

    const { store, run, edit } = open()
    expect(store.openError?.code).toBe("EACCES")
    expect(store.current()).toEqual([])
    expect(await edit("old", "new")).toMatchObject({ reason: "missing_read", is_error: true })
    expect((await run("Write", { content: "x" })).content).toBe("tool_text.Write.not_read: ")
    expect(disk()).toBe("old")

    expect((await run("Read")).content).toBe("1\told")
    expect((await edit("old", "new")).is_error).toBeFalsy()
    expect(disk()).toBe("new")
    // The host shows `openError`, so a second warning is not necessary.
    expect(warnings).toEqual([])
  })

  it("W1: a record that is saved late stops an Edit of a similar name after a restart", async () => {
    const actual = join(dir, "a\u202fb.txt")
    const alias = join(dir, "a b.txt")
    writeFileSync(actual, "old")
    const { run } = open()
    expect((await run("Read", { file_path: actual })).is_error).toBeFalsy()
    chmodSync(records, 0o400)
    expect((await run("Write", { file_path: alias, content: "old" })).is_error).toBeFalsy()
    rmSync(alias)
    chmodSync(records, 0o600)
    await run("Read")

    const change = { file_path: alias, old_string: "old", new_string: "new" }
    const result = await open().run("Edit", change)
    expect(readFileSync(actual, "utf8")).toBe("old")
    expect(result).toMatchObject({ reason: "stale", is_error: true })
  })

  it("W2: a sessions folder with no access gives openError and no second warning", async () => {
    const sessions = join(dir, "sessions")
    mkdirSync(sessions)
    chmodSync(sessions, 0o000)
    try {
      const store = new FileTrackingStore({ sid: "sid", dir: sessions })
      expect(store.openError?.code).toBe("EACCES")
      const read = await executeTool("Read", { file_path: file }, { fileTrackingStore: store })
      expect(read.is_error).toBeFalsy()
      expect(store.lookup(file)?.observation).toBeDefined()
      expect(warnings).toEqual([])
    } finally {
      chmodSync(sessions, 0o700)
    }
  })

  // The time is a full second, so that utimes can put back the same value.
  const time = new Date("2026-01-01T00:00:00.000Z")

  it("an old record on disk permits no Edit when a newer record was not saved", async () => {
    utimesSync(file, time, time)
    const { run, edit } = open()
    await run("Read")
    const saved = readFileSync(records, "utf8")
    chmodSync(records, 0o400)
    expect((await edit("old", "new")).is_error).toBeFalsy()
    utimesSync(file, time, time)
    expect(readFileSync(records, "utf8")).toBe(saved)

    // The size, the time and the inode agree with the old record. Only the digest does not.
    const next = open()
    expect(next.store.status(file)).toBe("present")
    expect(next.store.lookup(file)?.observation).toBeDefined()
    expect(await next.edit("new", "x")).toMatchObject({ reason: "stale", is_error: true })
    expect((await next.run("Write", { content: "x" })).content).toContain("Write.stale")
    expect(disk()).toBe("new")
  })

  it("an old record on disk permits no Edit when a revoke was not saved", async () => {
    utimesSync(file, time, time)
    const { store, run, edit } = open()
    await run("Read")
    chmodSync(records, 0o400)
    store.invalidateObservation(file)
    expect(await edit("old", "new")).toMatchObject({ reason: "missing_read", is_error: true })
    writeFileSync(file, "new")
    utimesSync(file, time, time)

    const next = open()
    expect(next.store.lookup(file)?.observation).toBeDefined()
    expect(await next.edit("new", "x")).toMatchObject({ reason: "stale", is_error: true })
    expect(disk()).toBe("new")
  })

  it("an old record of absence permits no change when the create was not saved", async () => {
    rmSync(file)
    const { run } = open()
    await run("Read")
    chmodSync(records, 0o400)
    expect((await run("Write", { content: "new" })).is_error).toBeFalsy()

    const next = open()
    expect(next.store.lookup(file)?.confirmedAbsent).toBe(true)
    expect(await next.edit("new", "x")).toMatchObject({ reason: "missing_read", is_error: true })
    expect((await next.run("Write", { content: "x" })).is_error).toBe(true)
    expect(disk()).toBe("new")
  })
})
