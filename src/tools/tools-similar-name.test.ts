/**
 * Edit with a similar name: the requested name `a b.txt` does not exist, and
 * the folder has `a<U+202F>b.txt`. Edit can use that file only when a Read in
 * this process used the requested name and opened the same file.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

const text: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind}: ${facts.path ?? facts.detail ?? facts.status ?? ""}\n`,
}

let dir = ""
/** The name that the model uses. */
let asked = ""
/** The file in the folder. */
let actual = ""

beforeEach(() => {
  const tmp = join(import.meta.dir, "../../tmp")
  mkdirSync(tmp, { recursive: true })
  dir = mkdtempSync(join(tmp, "tools-similar-name-"))
  asked = join(dir, "a b.txt")
  actual = join(dir, "a\u202fb.txt")
  writeFileSync(actual, "old")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** One process of a session. With no `sid`, the store is memory-only. */
function open(sid?: string) {
  const store = new FileTrackingStore(sid ? { sid, dir } : { sid: "memory" })
  const opts = { fileTrackingStore: store, text }
  return {
    store,
    read: async (path: string) => {
      const result = await executeTool("Read", { file_path: path }, opts)
      expect(result.is_error).toBeFalsy()
      return result
    },
    write: async (path: string, content: string) => {
      const result = await executeTool("Write", { file_path: path, content }, opts)
      expect(result.is_error).toBeFalsy()
    },
    edit: (path = asked, resolver = text) =>
      executeTool(
        "Edit",
        { file_path: path, old_string: "old", new_string: "new" },
        { ...opts, text: resolver },
      ),
  }
}

type Session = ReturnType<typeof open>

async function expectRefused(session: Session, reason: "missing_read" | "stale" = "missing_read") {
  const before = readFileSync(actual)
  expect(await session.edit()).toMatchObject({ reason, is_error: true })
  expect(readFileSync(actual)).toEqual(before)
  expect(existsSync(asked)).toBe(false)
}

async function expectEdited(session: Session) {
  expect((await session.edit()).is_error).toBeFalsy()
  expect(readFileSync(actual, "utf8")).toBe("new")
  expect(existsSync(asked)).toBe(false)
}

for (const sid of ["saved", undefined]) {
  describe(sid ? "a store with a file" : "a memory-only store", () => {
    it("a Read with the asked name permits the Edit, and a second Edit", async () => {
      const session = open(sid)
      expect((await session.read(asked)).content).toContain(actual)
      await expectEdited(session)
      const again = await executeTool(
        "Edit",
        { file_path: asked, old_string: "new", new_string: "last" },
        { fileTrackingStore: session.store, text },
      )
      expect(again.is_error).toBeFalsy()
      expect(readFileSync(actual, "utf8")).toBe("last")
    })

    it("a Read with the exact name does not permit it, until a Read with the asked name", async () => {
      const session = open(sid)
      await session.read(actual)
      await expectRefused(session)
      await session.read(asked)
      await expectEdited(session)
    })

    it("a record of the asked name removes the permission", async () => {
      const session = open(sid)
      await session.read(asked)
      await session.write(asked, "old")
      rmSync(asked)
      await expectRefused(session, "stale")
    })

    it("a revoke of the actual file removes the permission", async () => {
      const session = open(sid)
      await session.read(asked)
      session.store.invalidateObservation(actual)
      await expectRefused(session)
      // The exact Read permits its own name only.
      await session.read(actual)
      await expectRefused(session)
    })

    it("a different file with a similar name is refused", async () => {
      const session = open(sid)
      await session.read(asked)
      const other = join(dir, "a\u00a0b.txt")
      renameSync(actual, other)
      expect(await session.edit()).toMatchObject({ reason: "missing_read", is_error: true })
      // Also when that file has its own Read.
      await session.read(other)
      expect(await session.edit()).toMatchObject({ reason: "missing_read", is_error: true })
      expect(readFileSync(other, "utf8")).toBe("old")
    })

    it("a record of the asked name during the Edit stops the change", async () => {
      const session = open(sid)
      await session.read(asked)
      const result = await session.edit(asked, {
        resolve(kind) {
          if (kind === "tool_text.Edit.edited") session.store.trackObserved(asked, null)
          return kind
        },
      })
      expect(result).toMatchObject({ reason: "stale", is_error: true })
      expect(readFileSync(actual, "utf8")).toBe("old")
    })
  })
}

it("a restart needs a new Read with the asked name", async () => {
  await open("sid").read(asked)
  const next = open("sid")
  expect(next.store.lookup(actual)?.observation).toBeDefined()
  await expectRefused(next)
  await next.read(asked)
  await expectEdited(next)
})

it("a fork needs a new Read with the asked name", async () => {
  const source = open("source")
  await source.read(asked)
  copyFileSync(source.store.path, join(dir, "fork.files.jsonl"))
  const fork = open("fork")
  expect(fork.store.lookup(actual)?.observation).toBeDefined()
  await expectRefused(fork)
  await fork.read(asked)
  await expectEdited(fork)
})

// This does not prove the rule of this file: the record of the exact name also stops the Edit
// without it. The tests of a lost record below prove the rule.
it("a saved record of a deleted file stops the Edit after a restart (exact record rule)", async () => {
  const session = open("sid")
  await session.read(asked)
  await session.write(asked, "old")
  rmSync(asked)
  await expectRefused(open("sid"), "stale")
})

for (const name of ["asked", "actual"] as const) {
  it(`a lost record of a deleted file permits no Edit after a restart (Read of the ${name} name)`, async () => {
    const session = open("sid")
    await session.read(name === "asked" ? asked : actual)
    // A folder at the records path: no save works, also for root.
    const { path } = session.store
    renameSync(path, `${path}.saved`)
    mkdirSync(path)
    await session.write(asked, "old")
    rmSync(asked)
    rmdirSync(path)
    renameSync(`${path}.saved`, path)

    const next = open("sid")
    expect(next.store.lookup(asked)).toBeUndefined()
    expect(next.store.lookup(actual)?.observation).toBeDefined()
    await expectRefused(next)
  })
}

it("two files with a similar name at one time are refused", async () => {
  const session = open()
  await session.read(asked)
  const second = join(dir, "a\u00a0b.txt")
  writeFileSync(second, "old")
  await expectRefused(session)
  const read = await executeTool("Read", { file_path: asked }, { fileTrackingStore: session.store })
  expect(read.is_error).toBe(true)
  await expectRefused(session)
  expect(readFileSync(second, "utf8")).toBe("old")
})

it("a different file at the actual name after the Read is stale, also with the same bytes", async () => {
  const session = open()
  await session.read(asked)
  const other = join(dir, "other.txt")
  writeFileSync(other, "old")
  renameSync(other, actual)
  await expectRefused(session, "stale")
})

it("a Read through the real folder does not permit an Edit through a linked folder", async () => {
  const session = open()
  const link = join(dir, "link")
  symlinkSync(dir, link)
  await session.read(asked)
  const linked = await session.edit(join(link, "a b.txt"))
  expect(linked).toMatchObject({ reason: "missing_read", is_error: true })
  expect(readFileSync(actual, "utf8")).toBe("old")
  await expectEdited(session)
})

it("relative names use the cwd of the store", async () => {
  const store = new FileTrackingStore({ sid: "relative", cwd: dir })
  const run = (tool: "Read" | "Edit", file_path: string) =>
    executeTool(
      tool,
      { file_path, old_string: "old", new_string: "new" },
      { fileTrackingStore: store, text },
    )
  expect(await run("Edit", "a b.txt")).toMatchObject({ reason: "missing_read", is_error: true })
  expect(readFileSync(actual, "utf8")).toBe("old")
  expect((await run("Read", "a b.txt")).is_error).toBeFalsy()
  expect((await run("Edit", "./a b.txt")).is_error).toBeFalsy()
  expect(readFileSync(actual, "utf8")).toBe("new")
})

// With media, Read waits for the media decision before it records the file.
const media = {
  modalities: { image: false, audio: false, pdf: false, video: false },
  limits: defaultMediaLimits(),
}

for (const first of ["Read", "Edit"] as const) {
  it(`an Edit in parallel with the Read is refused (${first} starts first)`, async () => {
    const session = open()
    const opts = { fileTrackingStore: session.store, text, media }
    const read = () => executeTool("Read", { file_path: asked }, opts)
    const [a, b] =
      first === "Read"
        ? await Promise.all([read(), session.edit()])
        : await Promise.all([session.edit(), read()])
    const [readResult, editResult] = first === "Read" ? [a, b] : [b, a]
    expect(readResult.is_error).toBeFalsy()
    expect(editResult).toMatchObject({ reason: "missing_read", is_error: true })
    expect(readFileSync(actual, "utf8")).toBe("old")
    await expectEdited(session)
  })
}

it("a rejected Read gives no permission", async () => {
  writeFileSync(actual, "%PDF-1.7\nold\n")
  const session = open()
  const opts = { fileTrackingStore: session.store, text, media }
  const read = await executeTool("Read", { file_path: asked }, opts)
  expect(read.content).not.toContain("1\t%PDF")
  expect(session.store.similarName(asked)).toBeUndefined()
  await expectRefused(session)
})
