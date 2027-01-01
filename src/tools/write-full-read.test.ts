/** Write on an existing file needs Read records that cover all of this version of the file. */

import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool, type ToolExecOpts } from "./tools.ts"

// Show the kind and the facts, because core has no words of its own.
const text: SyntheticTextResolver = {
  resolve(kind, { path: _path, detail: _detail, ...facts }) {
    return `${kind} ${JSON.stringify(facts)}`
  },
}
const WRITTEN = "tool_text.Write.written {}"
const cut = (unread: string) =>
  `tool_text.Write.not_read ${JSON.stringify({ state: "cut", unread })}`
const partial = (unread: string, more?: number) =>
  `tool_text.Write.not_read ${JSON.stringify({ state: "partial", unread, ...(more ? { more } : {}) })}`

let dir = ""
let file = ""

beforeEach(() => {
  const tmp = join(import.meta.dir, "../../tmp")
  mkdirSync(tmp, { recursive: true })
  dir = mkdtempSync(join(tmp, "write-full-read-"))
  file = join(dir, "input.txt")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** `count` lines, with a final newline. */
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("")

/** One process of a session. With no `sid`, the store is memory-only. */
function open(sid?: string, more: ToolExecOpts = {}) {
  const store = new FileTrackingStore(sid ? { sid, dir } : { sid: "memory" })
  const run = async (tool: string, input: Record<string, unknown>) =>
    (
      await executeTool(
        tool,
        { file_path: file, ...input },
        { fileTrackingStore: store, text, ...more },
      )
    ).content
  return {
    store,
    read: (offset?: number, limit?: number, path = file) =>
      run("Read", {
        file_path: path,
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
      }),
    write: (content = "new\n", path = file) => run("Write", { content, file_path: path }),
    edit: (old_string: string, new_string: string, path = file) =>
      run("Edit", { old_string, new_string, file_path: path }),
  }
}

type Session = ReturnType<typeof open>

/** The Write is refused with this text, and the file keeps its bytes. */
async function expectRefused(session: Session, content: string) {
  const before = readFileSync(file)
  expect(await session.write()).toBe(content)
  expect(readFileSync(file)).toEqual(before)
}

async function expectWritten(session: Session) {
  expect(await session.write()).toBe(WRITTEN)
  expect(readFileSync(file, "utf8")).toEndWith("new\n")
}

for (const sid of ["saved", undefined]) {
  describe(sid ? "a store with a file" : "a memory-only store", () => {
    it("a Read of 5 lines permits no Write, and the text names the other lines", async () => {
      writeFileSync(file, lines(5000))
      const session = open(sid)
      await session.read(0, 5)
      await expectRefused(session, partial("6-5000"))
    })

    it("a Read past the end shows nothing and permits no Write", async () => {
      writeFileSync(file, lines(5000))
      const session = open(sid)
      expect(await session.read(9000)).toBe("")
      await expectRefused(session, partial("1-5000"))
    })

    it("a Read that the output limit cuts counts only for the lines that it shows", async () => {
      writeFileSync(file, lines(5000))
      const session = open(sid)
      await session.read()
      await expectRefused(session, partial("1001-5000"))
      for (const offset of [1000, 2000, 3000]) await session.read(offset)
      await expectRefused(session, partial("4001-5000"))
      await session.read(4000)
      await expectWritten(session)
    })
  })
}

describe("which lines count", () => {
  it("a line that the byte limit cuts does not count", async () => {
    // 100 lines of 1001 bytes: the limit of 64000 bytes ends inside a line.
    writeFileSync(file, `${"x".repeat(1000)}\n`.repeat(100))
    const session = open()
    const shown = (await session.read()).split("\n\n")[0]?.split("\n") ?? []
    const full = shown.filter((line) => line.endsWith(`\t${"x".repeat(1000)}`)).length
    expect(full).toBeGreaterThan(50)
    await expectRefused(session, partial(`${full + 1}-100`))
    await session.read(full)
    await expectWritten(session)
  })

  it("a line that the byte limit cuts in multibyte text does not count", async () => {
    writeFileSync(file, `${"\u00e9".repeat(5000)}\n`.repeat(12))
    const session = open()
    await session.read()
    await expectRefused(session, partial("7-12"))
    await session.read(6)
    await expectWritten(session)
  })

  it("reads that overlap, come in any order, or run in parallel count together", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await Promise.all([session.read(20, 10), session.read(0, 12), session.read(8, 15)])
    await expectWritten(session)
  })

  it("one line that no Read shows stops the Write", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await session.read(0, 14)
    await session.read(15)
    await expectRefused(session, partial("15"))
    await session.read(14, 1)
    await expectWritten(session)
  })

  it("the text names 5 ranges and the number of the others", async () => {
    writeFileSync(file, lines(20))
    const session = open()
    for (let line = 1; line < 16; line += 2) await session.read(line, 1)
    await expectRefused(session, partial("1,3,5,7,9", 4))
  })

  for (const [name, content] of [
    ["an empty file", ""],
    ["one line", "a\n"],
    ["one line with no final newline", "a"],
    ["only a newline", "\n"],
    ["no final newline", "a\nb"],
    ["empty lines at the end", "a\n\n\n"],
    ["CRLF", "a\r\nb\r\n"],
    ["a BOM", "\ufeffa\nb\n"],
    ["1000 lines", lines(999).concat("x")],
  ] as const) {
    it(`one usual Read is sufficient: ${name}`, async () => {
      writeFileSync(file, content)
      const session = open()
      await session.read()
      await expectWritten(session)
    })
  }

  it("a limit of the number of lines is sufficient with a final newline", async () => {
    writeFileSync(file, lines(3))
    const session = open()
    await session.read(0, 3)
    await expectWritten(session)
  })

  it("Read shows an empty line at the end, so that line counts", async () => {
    writeFileSync(file, "a\n\n")
    const session = open()
    await session.read(0, 1)
    await expectRefused(session, partial("2"))
  })
})

describe("which lines count, special cases", () => {
  it("a byte limit that ends inside an ASCII line does not count that line", async () => {
    writeFileSync(file, `${"x".repeat(8000)}\n`.repeat(12))
    const session = open()
    const body = (await session.read()).split("\n\n")[0] ?? ""
    expect(body).toMatch(/\n8\tx+$/)
    expect(body).not.toEndWith("x".repeat(8000))
    await expectRefused(session, partial("8-12"))
    await session.read(7)
    await expectWritten(session)
  })

  it("many ranges agree with a simple model, in any order of the Reads", async () => {
    writeFileSync(file, lines(400))
    const session = open()
    const left = new Set(Array.from({ length: 400 }, (_, i) => i))
    let seed = 7
    const next = (max: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % max
    for (let n = 0; n < 120; n++) {
      const offset = next(400)
      const limit = 1 + next(5)
      await session.read(offset, limit)
      for (let i = offset; i < offset + limit; i++) left.delete(i)
      const unread = session.store.lookup(file)?.unread ?? []
      const model: number[] = []
      for (const i of left) {
        if (model.at(-1) === i) model[model.length - 1] = i + 1
        else model.push(i, i + 1)
      }
      expect(unread).toEqual(model)
    }
    expect(left.size).toBeGreaterThan(50)
  })
})

describe("a new version of the file", () => {
  it("a change between two partial Reads starts again from nothing", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await session.read(0, 15)
    appendFileSync(file, "line 31\n")
    await session.read(15)
    await expectRefused(session, partial("1-15"))
    await session.read(0, 15)
    await expectWritten(session)
  })

  it("the same bytes in a different file start again from nothing", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await session.read(0, 15)
    const other = join(dir, "other")
    writeFileSync(other, lines(30))
    renameSync(other, file)
    await session.read(15)
    await expectRefused(session, partial("1-15"))
  })

  it("a changed file is stale also when all of it was shown", async () => {
    writeFileSync(file, "old\n")
    const session = open()
    await session.read()
    writeFileSync(file, "a peer wrote this\n")
    await expectRefused(session, 'tool_text.Write.stale {"status":"changed"}')
  })

  it("the stale text comes before the partial text", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await session.read(0, 5)
    appendFileSync(file, "peer\n")
    await expectRefused(session, 'tool_text.Write.stale {"status":"changed"}')
  })
})

describe("changes by the model", () => {
  it("a Write gives full knowledge, for a new file and for an old file", async () => {
    const session = open()
    // No Read: the file does not exist.
    expect(await session.write(lines(5000))).toBe(WRITTEN)
    expect(await session.write(lines(4000))).toBe(WRITTEN)
    expect(await session.edit("line 4000\n", "last\n")).toStartWith("tool_text.Edit.edited")
    await expectWritten(session)
  })

  it("an Edit keeps full knowledge", async () => {
    writeFileSync(file, "a\nb\n")
    const session = open()
    await session.read()
    expect(await session.edit("a\n", "c\nd\n")).toStartWith("tool_text.Edit.edited")
    await expectWritten(session)
  })

  it("an Edit after a partial Read is permitted, and Write then needs all lines", async () => {
    writeFileSync(file, lines(30))
    const session = open()
    await session.read(0, 15)
    expect(await session.edit("line 20\n", "x\ny\n")).toStartWith("tool_text.Edit.edited")
    expect(await session.edit("line 21\n", "z\n")).toStartWith("tool_text.Edit.edited")
    await expectRefused(session, partial("1-31"))
    await session.read()
    await expectWritten(session)
  })
})

describe("a file that Read cannot show in full", () => {
  for (const byte of [0x80, 0xff]) {
    it(`a replacement for invalid byte ${byte} does not count as a full Read`, async () => {
      writeFileSync(file, Buffer.from([0x41, byte, 0x42, 0x0a]))
      const session = open("sid")
      expect(await session.read()).toContain("A\uFFFDB")
      const refused = 'tool_text.Write.not_read {"state":"unreadable"}'
      await expectRefused(session, refused)
      await expectRefused(open("sid"), refused)
    })
  }

  it("a literal replacement character in valid UTF-8 counts as shown", async () => {
    writeFileSync(file, "A\uFFFDB\n")
    const session = open()
    await session.read()
    await expectWritten(session)
  })

  it("a long line that is cut gives the text that names Edit, and Edit works", async () => {
    writeFileSync(file, `start\n${"x".repeat(9000)}\nend\n`)
    const session = open()
    await session.read()
    await expectRefused(session, cut("2"))
    // More Reads do not change it, so there is no loop.
    await session.read(1, 1)
    await expectRefused(session, cut("2"))
    expect(await session.edit("end\n", "last\n")).toStartWith("tool_text.Edit.edited")
  })

  it("the lines after a long line count", async () => {
    writeFileSync(file, `start\n${"x".repeat(9000)}\nend\n`)
    const session = open()
    await session.read()
    expect(session.store.lookup(file)?.unread).toEqual([1, 2])
  })

  it("after a restart, one Read gives the same text again", async () => {
    writeFileSync(file, "x".repeat(9000))
    await open("sid").read()
    const next = open("sid")
    await expectRefused(next, partial("1"))
    await next.read()
    await expectRefused(next, cut("1"))
  })

  it("a shorter version of the file can be replaced", async () => {
    writeFileSync(file, "x".repeat(9000))
    const session = open()
    await session.read()
    writeFileSync(file, "short\n")
    await session.read()
    await expectWritten(session)
  })
})

describe("saved records", () => {
  const records = (sid: string) =>
    readFileSync(join(dir, `${sid}.files.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  it("the lines of a restart and the lines before it count together", async () => {
    writeFileSync(file, lines(30))
    await open("sid").read(0, 10)
    const next = open("sid")
    await expectRefused(next, partial("11-30"))
    await next.read(10)
    await expectWritten(open("sid"))
  })

  it("a fork has the lines of its source, and the two do not share later lines", async () => {
    writeFileSync(file, lines(30))
    const source = open("source")
    await source.read(0, 10)
    copyFileSync(source.store.path, join(dir, "fork.files.jsonl"))
    const fork = open("fork")
    await source.read(10)
    await expectRefused(fork, partial("11-30"))
    await expectWritten(source)
  })

  it("a restart after a change of the file is stale", async () => {
    writeFileSync(file, "old\n")
    await open("sid").read()
    writeFileSync(file, "peer peer\n")
    await expectRefused(open("sid"), 'tool_text.Write.stale {"status":"changed"}')
  })

  it("a record holds numbers only, and no text of the file", async () => {
    writeFileSync(file, lines(30))
    const session = open("sid")
    await session.read(0, 10)
    expect(records("sid").at(-1)?.unread).toEqual([10, 30])
    await session.read(10)
    expect(records("sid").at(-1)?.unread).toEqual([])
    expect(readFileSync(session.store.path, "utf8")).not.toContain("line ")
    for (const record of records("sid")) {
      // An old CLI reads these fields. Without them it would drop the record.
      expect(record).toMatchObject({ path: file, recordedAt: expect.any(String) })
      expect((record.metadata as { sha256?: string }).sha256).toMatch(/^[a-f0-9]{64}$/)
    }
  })

  for (const [name, unread] of [
    ["no data (an old record)", undefined],
    ["a text", "all"],
    ["an odd count", [1]],
    ["an empty range", [3, 3]],
    ["a wrong order", [5, 9, 7, 12]],
    ["a negative number", [-1, 4]],
    ["a fraction", [0, 1.5]],
    ["null", null],
  ] as const) {
    it(`a record with ${name} permits Edit, and Write only after a new Read`, async () => {
      writeFileSync(file, lines(3))
      await open("sid").read()
      const { unread: _unread, ...old } = records("sid").at(-1) ?? {}
      const line = { ...old, ...(unread === undefined ? {} : { unread }) }
      writeFileSync(join(dir, "sid.files.jsonl"), `${JSON.stringify(line)}\n`)
      const next = open("sid")
      await expectRefused(next, partial("1-3"))
      await next.read()
      await expectWritten(next)

      writeFileSync(join(dir, "old.files.jsonl"), "")
      const edited = open("old")
      await edited.read()
      const { unread: _none, ...plain } = records("old").at(-1) ?? {}
      writeFileSync(join(dir, "old.files.jsonl"), `${JSON.stringify(plain)}\n`)
      expect(await open("old").edit("new", "x")).toStartWith("tool_text.Edit.edited")
    })
  }

  for (const unread of [
    [2, 9],
    [7, 9],
    [0, 1, 3, 4],
  ]) {
    it(`a saved range past the end (${unread}) goes away with one Read`, async () => {
      writeFileSync(file, lines(3))
      await open("sid").read()
      const line = { ...records("sid").at(-1), unread }
      writeFileSync(join(dir, "sid.files.jsonl"), `${JSON.stringify(line)}\n`)
      const next = open("sid")
      await expectRefused(next, partial("1-3"))
      await next.read()
      expect(records("sid").at(-1)?.unread).toEqual([])
      await expectWritten(next)
    })
  }

  it("each Read makes exactly one line on disk", async () => {
    writeFileSync(file, lines(30))
    const session = open("sid")
    for (let n = 1; n <= 3; n++) {
      await session.read(n, 2)
      expect(records("sid")).toHaveLength(n)
    }
  })

  it("a torn line removes the knowledge of the records before it", async () => {
    writeFileSync(file, lines(3))
    await open("sid").read()
    appendFileSync(join(dir, "sid.files.jsonl"), '{"path":')
    await expectRefused(open("sid"), "tool_text.Write.not_read {}")
  })
})

describe("names", () => {
  it("a Read by a similar name counts for the file, and the exact name can be written", async () => {
    const actual = join(dir, "a\u202fb.txt")
    const asked = join(dir, "a b.txt")
    writeFileSync(actual, lines(30))
    const session = open()
    // The note with the exact name is before the first line.
    expect(await session.read(0, 10, asked)).toContain("whitespace_resolved")
    expect(session.store.lookup(actual)?.unread).toEqual([10, 30])
    await session.read(10, undefined, asked)
    expect(session.store.lookup(actual)?.unread).toEqual([])
    expect(session.store.similarName(asked)).toBe(actual)
    expect(await session.edit("line 30\n", "last\n", asked)).toStartWith("tool_text.Edit.edited")
    expect(await session.write("new\n", actual)).toBe(WRITTEN)
  })

  it("a similar name counts correctly when the output is cut", async () => {
    const actual = join(dir, "a\u202fb.txt")
    writeFileSync(actual, lines(1500))
    for (const end of ["", "\n"]) {
      const note: SyntheticTextResolver = {
        resolve: (kind) => (kind === "tool_text.Read.whitespace_resolved" ? `note${end}` : kind),
      }
      const session = open(undefined, { text: note })
      await session.read(undefined, undefined, join(dir, "a b.txt"))
      const first = end === "" ? 1000 : 999
      expect(session.store.lookup(actual)?.unread).toEqual([first, 1500])
    }
  })

  it("a Read through a linked folder does not count for the real path", async () => {
    writeFileSync(file, "old\n")
    const link = join(dir, "link")
    symlinkSync(dir, link)
    const session = open()
    await session.read(0, undefined, join(link, "input.txt"))
    await expectRefused(session, "tool_text.Write.not_read {}")
  })
})

describe("no change", () => {
  it("a host with no store can write after no Read", async () => {
    writeFileSync(file, lines(30))
    const input = { file_path: file, content: "new\n" }
    expect((await executeTool("Write", input, { text })).content).toBe(WRITTEN)
  })

  it("an image that the model received as an image counts as all of the file", async () => {
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    png[19] = 16
    png[23] = 16
    writeFileSync(file, png)
    const modalities = { image: true, audio: false, pdf: true, video: false }
    const media = { modalities, limits: defaultMediaLimits(), modelId: "test-model" }
    const session = open(undefined, { media })
    expect(await session.read()).toContain("image_summary")
    await expectWritten(session)
  })

  it("the size and the time of the file do not replace the digest", async () => {
    const time = new Date("2026-01-01T00:00:00.000Z")
    writeFileSync(file, "aaa\n")
    utimesSync(file, time, time)
    const session = open()
    await session.read()
    writeFileSync(file, "bbb\n")
    utimesSync(file, time, time)
    await expectRefused(session, 'tool_text.Write.stale {"status":"changed"}')
  })
})
