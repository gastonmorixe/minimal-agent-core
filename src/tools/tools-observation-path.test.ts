import * as fs from "node:fs"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join, relative } from "node:path"

import { expect, spyOn, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

function fixture() {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "tools-observation-path-"))
  const file = join(dir, "input.txt")
  const store = new FileTrackingStore({ sid: "tools-observation-path", dir })
  return { file, store, opts: { fileTrackingStore: store } }
}

type Options = ReturnType<typeof fixture>["opts"]

async function read(file: string, opts: Options) {
  const result = await executeTool("Read", { file_path: file }, opts)
  expect(result.is_error).toBeFalsy()
  expect(result.content).toContain("old")
}

function mutate(tool: "Write" | "Edit", file: string, opts: Options) {
  const input =
    tool === "Edit"
      ? { file_path: file, old_string: "old", new_string: "new" }
      : { file_path: file, content: "new" }
  return executeTool(tool, input, opts)
}

test("Read gives the content and permits an Edit when the record cannot be saved", async () => {
  const { file, store, opts } = fixture()
  writeFileSync(file, "old")
  // A folder at the path of the records file: no write can work, also for root.
  unlinkSync(store.path)
  mkdirSync(store.path)
  await read(file, opts)
  expect(store.lookup(file)?.observation).toBeDefined()
  expect((await mutate("Edit", file, opts)).is_error).toBeFalsy()
  expect(readFileSync(file, "utf8")).toBe("new")
})

for (const suffix of ["/", "/."]) {
  test(`Read of relative input.txt${suffix} grants no authorization`, async () => {
    const { file, store, opts } = fixture()
    writeFileSync(file, "old")
    const history = readFileSync(store.path)
    const path = relative(process.cwd(), file) + suffix
    const result = await executeTool("Read", { file_path: path }, opts)
    expect(result.is_error).toBe(true)
    expect(store.current()).toEqual([])
    expect(readFileSync(store.path)).toEqual(history)
    expect(readFileSync(file, "utf8")).toBe("old")
  })

  test(`Write refuses relative input.txt${suffix} even after Read of input.txt`, async () => {
    const { file, store, opts } = fixture()
    writeFileSync(file, "old")
    await read(file, opts)
    const history = readFileSync(store.path)
    const path = relative(process.cwd(), file) + suffix
    const result = await mutate("Write", path, opts)
    expect(readFileSync(file, "utf8")).toBe("old")
    expect(result.is_error).toBe(true)
    expect(readFileSync(store.path)).toEqual(history)
  })
}

test("Write through a symlink followed by .. never overwrites the lexical target", async () => {
  const { file, store, opts } = fixture()
  const parent = `${file}.parent`
  const child = join(parent, "child")
  mkdirSync(child, { recursive: true })
  symlinkSync(child, `${file}.link`)
  writeFileSync(join(parent, "input.txt"), "other")
  writeFileSync(file, "old")
  await read(file, opts)
  const history = readFileSync(store.path)
  const path = `${relative(process.cwd(), file)}.link/../input.txt`
  const result = await mutate("Write", path, opts)
  expect(readFileSync(file, "utf8")).toBe("old")
  expect(readFileSync(join(parent, "input.txt"), "utf8")).toBe("other")
  expect(result.is_error).toBe(true)
  expect(readFileSync(store.path)).toEqual(history)
})

test("Read on a symlink loop preserves the prior observation and Write refuses", async () => {
  const { file, store, opts } = fixture()
  writeFileSync(file, "old")
  await read(file, opts)
  const prior = structuredClone(store.lookup(file))
  const history = readFileSync(store.path)
  const saved = `${file}.saved`
  renameSync(file, saved)
  symlinkSync(file, file)
  expect(() => statSync(file)).toThrow(/ELOOP/)

  const failed = await executeTool("Read", { file_path: file }, opts)
  expect(failed.is_error).toBe(true)
  const result = await mutate("Write", file, opts)
  expect(readlinkSync(file)).toBe(file)
  expect(readFileSync(saved, "utf8")).toBe("old")
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
  expect(store.lookup(file)).toEqual(prior)
  expect(readFileSync(store.path)).toEqual(history)
})

for (const tool of ["Write", "Edit"] as const) {
  test(`${tool} requires Read after replay of a metadata-only row`, async () => {
    const { file, store, opts } = fixture()
    writeFileSync(file, "old")
    const { size, dev, ino, mtimeMs, mtimeNs } = statSync(file, { bigint: true })
    const metadata = {
      size: Number(size),
      dev: Number(dev),
      ino: Number(ino),
      mtimeMs: Number(mtimeMs),
      mtimeNs: mtimeNs.toString(),
    }
    const row = { path: file, metadata, recordedAt: new Date().toISOString() }
    writeFileSync(store.path, `${JSON.stringify(row)}\n`)
    store.replay()
    expect(store.lookup(file)?.metadata).toEqual(metadata)
    const history = readFileSync(store.path)

    // Refusal must not count as a Read on the next attempt.
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await mutate(tool, file, opts)
      expect(readFileSync(file, "utf8")).toBe("old")
      expect(result.is_error).toBe(true)
      expect(result._displayPatch).toBeUndefined()
      expect(readFileSync(store.path)).toEqual(history)
    }
    await read(file, opts)
    expect((await mutate(tool, file, opts)).is_error).toBeFalsy()
    expect(readFileSync(file, "utf8")).toBe("new")
  })
}

for (const deleted of [false, true]) {
  const state = deleted ? "target deleted after Read" : "initially dangling"
  test(`Write refuses a dangling symlink (${state})`, async () => {
    const { file, store, opts } = fixture()
    const target = `${file}.target`
    symlinkSync(target, file)
    if (deleted) {
      writeFileSync(target, "old")
      await read(file, opts)
      unlinkSync(target)
    }
    const history = readFileSync(store.path)
    const result = await mutate("Write", file, opts)
    expect(existsSync(target)).toBe(false)
    expect(readlinkSync(file)).toBe(target)
    expect(result.is_error).toBe(true)
    expect(result._displayPatch).toBeUndefined()
    expect(readFileSync(store.path)).toEqual(history)
  })
}

// Show the facts of a text, because core has no words of its own.
const factText: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind}: ${facts.detail ?? facts.status ?? ""}`,
}

for (const [state, link] of [
  ["never read", "absolute"],
  ["never read", "relative"],
  ["target deleted after Read", "absolute"],
] as const) {
  test(`Write and Read name the missing target of a link (${state}, ${link})`, async () => {
    const { file, opts: base } = fixture()
    const opts = { ...base, text: factText }
    const target = `${file}.target`
    symlinkSync(link === "absolute" ? target : "input.txt.target", file)
    if (state !== "never read") {
      writeFileSync(target, "old")
      expect((await executeTool("Read", { file_path: file }, opts)).is_error).toBeFalsy()
      unlinkSync(target)
    }
    const detail = `'${file}' is a symbolic link, and its target '${target}' does not exist. To create the target, use Write with the target path.`
    for (const tool of ["Write", "Read", "Write"] as const) {
      const result = await executeTool(tool, { file_path: file, content: "new" }, opts)
      expect(result.is_error).toBe(true)
      expect(result.content).toBe(`tool_text.${tool}.error: ${detail}`)
      expect(existsSync(target)).toBe(false)
    }

    // The next step in the text works, and the link then works also.
    expect((await mutate("Write", target, opts)).is_error).toBeFalsy()
    expect(readFileSync(target, "utf8")).toBe("new")
    expect(readlinkSync(file)).toBe(link === "absolute" ? target : "input.txt.target")
    expect((await executeTool("Read", { file_path: file }, opts)).is_error).toBeFalsy()
    expect((await mutate("Write", file, opts)).is_error).toBeFalsy()
  })
}

test("Write names the last target of a chain of links", async () => {
  const { file, opts } = fixture()
  const target = `${file}.target`
  symlinkSync(`${file}.second`, file)
  symlinkSync(target, `${file}.second`)
  const result = await mutate("Write", file, { ...opts, text: factText } as Options)
  expect(result.content).toContain(`its target '${target}' does not exist`)
  expect(existsSync(target)).toBe(false)
})

test("the named target is correct when a link goes through a linked parent and ..", async () => {
  const { file, opts } = fixture()
  const parent = `${file}.parent`
  mkdirSync(join(parent, "child"), { recursive: true })
  symlinkSync(join(parent, "child"), `${file}.dir`)
  symlinkSync("input.txt.dir/../gone", file)
  const result = await mutate("Write", file, { ...opts, text: factText } as Options)
  expect(result.content).toContain(`its target '${join(parent, "gone")}' does not exist`)
})

test("Edit through a dangling link keeps its reasons and texts", async () => {
  const { file, opts: base } = fixture()
  const opts = { ...base, text: factText }
  const target = `${file}.target`
  symlinkSync(target, file)
  const unread = await mutate("Edit", file, opts)
  expect(unread).toMatchObject({ reason: "missing_read", content: "tool_text.Edit.not_read: " })
  writeFileSync(target, "old")
  await read(file, base)
  unlinkSync(target)
  const stale = await mutate("Edit", file, opts)
  expect(stale).toMatchObject({ reason: "stale", content: "tool_text.Edit.stale: changed" })
})

test.each([0n, 4096n])(
  "Read of a virtual file that reports size %d permits no change",
  async (size) => {
    const { file, store, opts } = fixture()
    writeFileSync(file, "old")
    // Change only this file: the lock and the tracking store use the same functions.
    const { ino } = statSync(file, { bigint: true })
    const virtual = <T extends typeof fs.statSync | typeof fs.fstatSync>(original: T): T =>
      new Proxy(original, {
        apply(call, receiver, args) {
          const stats = Reflect.apply(call, receiver, args)
          return stats?.ino === ino ? Object.assign(stats, { size, blocks: 0n }) : stats
        },
      })
    const descriptorStat = virtual(fs.fstatSync)
    const pathStat = virtual(fs.statSync)
    const spies = [
      spyOn(fs, "fstatSync").mockImplementation(descriptorStat),
      spyOn(fs, "statSync").mockImplementation(pathStat),
    ]
    try {
      const result = await executeTool("Read", { file_path: file }, { ...opts, text: factText })
      expect(result.content).toBe("1\told")
      expect(result.is_error).toBeFalsy()
      expect(store.lookup(file)?.observation).toBeUndefined()
      for (const tool of ["Edit", "Write"] as const) {
        const refused = await mutate(tool, file, { ...opts, text: factText } as Options)
        expect(refused).toMatchObject({ is_error: true, content: `tool_text.${tool}.not_read: ` })
      }
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(readFileSync(file, "utf8")).toBe("old")
  },
)

test("Read and Edit track the resolved whitespace alias without an implicit Read", async () => {
  const { file, store, opts } = fixture()
  const alias = `${file} PM`
  const actual = `${file}\u202fPM`
  writeFileSync(actual, "old")
  const history = readFileSync(store.path)
  const refused = await mutate("Edit", alias, opts)
  expect(refused.is_error).toBe(true)
  expect(readFileSync(actual, "utf8")).toBe("old")
  expect(store.current()).toEqual([])
  expect(readFileSync(store.path)).toEqual(history)

  await read(alias, opts)
  expect(store.status(actual)).toBe("present")
  const result = await mutate("Edit", alias, opts)
  expect(result.is_error).toBeFalsy()
  expect(readFileSync(actual, "utf8")).toBe("new")
  expect(existsSync(alias)).toBe(false)
  expect(store.status(actual)).toBe("present")
})
