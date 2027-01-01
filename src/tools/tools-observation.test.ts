import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

const original = "old A\n"
const concurrent = "old B\n"

function fixture() {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "tools-observation-"))
  const file = join(dir, "input.txt")
  const fileTrackingStore = new FileTrackingStore({ sid: "tools-observation", dir })
  return { file, opts: { fileTrackingStore } }
}

function snapshot(file: string) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true })
  return { dev, ino, size, mtimeNs, ctimeNs }
}

async function observedFile() {
  const { file, opts } = fixture()
  writeFileSync(file, original)
  utimesSync(file, 1, 1)
  const read = await executeTool("Read", { file_path: file }, opts)
  expect(read.is_error).toBeFalsy()
  expect(opts.fileTrackingStore.status(file)).toBe("present")
  return { file, opts }
}

async function expectRefusal(
  tool: "Edit" | "Write",
  { file, opts }: ReturnType<typeof fixture>,
  expected: string,
) {
  const before = snapshot(file)
  const store = opts.fileTrackingStore
  const observation = structuredClone(store.lookup(file))
  const history = readFileSync(store.path)
  const input =
    tool === "Edit"
      ? { file_path: file, old_string: "old", new_string: "new" }
      : { file_path: file, content: "new\n" }

  // A refusal must not authorize the next attempt without a fresh Read.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await executeTool(tool, input, opts)
    expect(readFileSync(file)).toEqual(Buffer.from(expected))
    expect(snapshot(file)).toEqual(before)
    expect(result.is_error).toBe(true)
    expect(result._displayPatch).toBeUndefined()
    expect(store.lookup(file)).toEqual(observation)
    expect(readFileSync(store.path)).toEqual(history)
  }
}

for (const tool of ["Edit", "Write"] as const) {
  test(`${tool} refuses changed bytes with the same size and restored mtime`, async () => {
    const context = await observedFile()
    const { file } = context
    const before = snapshot(file)
    // Keep the Edit target intact. Only unrelated bytes change.
    writeFileSync(file, concurrent)
    utimesSync(file, 1, 1)
    const after = snapshot(file)
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(before.size)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    await expectRefusal(tool, context, concurrent)
  })

  test(`${tool} refuses a replacement with identical bytes and mtime`, async () => {
    const context = await observedFile()
    const { file } = context
    const before = snapshot(file)
    // Allocate the replacement first so the filesystem cannot reuse the original inode.
    const replacement = `${file}.replacement`
    writeFileSync(replacement, original)
    utimesSync(replacement, 1, 1)
    renameSync(replacement, file)
    expect(snapshot(file).ino).not.toBe(before.ino)
    await expectRefusal(tool, context, original)
  })

  test(`consecutive ${tool} calls refresh the observation`, async () => {
    const { file, opts } = await observedFile()
    let previous = original
    for (const next of ["second\n", "third\n"]) {
      const input =
        tool === "Edit"
          ? { file_path: file, old_string: previous, new_string: next }
          : { file_path: file, content: next }
      const result = await executeTool(tool, input, opts)
      expect(result.is_error).toBeFalsy()
      expect(readFileSync(file, "utf8")).toBe(next)
      expect(opts.fileTrackingStore.status(file)).toBe("present")
      previous = next
    }
  })
}

test("Write refuses to recreate a file deleted after Read", async () => {
  const { file, opts } = await observedFile()
  const store = opts.fileTrackingStore
  const history = readFileSync(store.path)
  unlinkSync(file)
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await executeTool("Write", { file_path: file, content: "new\n" }, opts)
    expect(existsSync(file)).toBe(false)
    expect(result.is_error).toBe(true)
    expect(result._displayPatch).toBeUndefined()
    expect(readFileSync(store.path)).toEqual(history)
  }
})

for (const refused of ["Edit", "Write"] as const) {
  test(`after a missing ${refused} refusal, a failed Read lets Write create the file`, async () => {
    const { file, opts } = await observedFile()
    const store = opts.fileTrackingStore
    const calls: unknown[] = []
    const run = (tool: "Read" | "Edit" | "Write") => {
      const edit = { old_string: "old", new_string: "new" }
      const args = { Read: {}, Edit: edit, Write: { content: "new\n" } }[tool]
      const text = {
        resolve: (kind: string, facts: unknown) => {
          calls.push([kind, facts])
          return kind
        },
      }
      return executeTool(tool, { file_path: file, ...args }, { ...opts, text })
    }
    unlinkSync(file)

    expect((await run(refused)).is_error).toBe(true)
    expect(calls).toEqual([[`tool_text.${refused}.stale`, { path: file, status: "missing" }]])
    expect(store.lookup(file)?.confirmedAbsent).toBeUndefined()

    const read = await run("Read")
    expect(read).toMatchObject({ is_error: true, content: "tool_text.Read.error" })
    expect(calls.at(-1)).toEqual([
      "tool_text.Read.error",
      { detail: expect.stringContaining("ENOENT") },
    ])
    expect(store.lookup(file)?.confirmedAbsent).toBe(true)

    // Edit cannot create the file. Its refusal keeps the recorded absence.
    expect(await run("Edit")).toMatchObject({ is_error: true, reason: "missing_read" })
    expect(existsSync(file)).toBe(false)
    expect(store.lookup(file)?.confirmedAbsent).toBe(true)

    expect((await run("Write")).is_error).toBeFalsy()
    expect(readFileSync(file, "utf8")).toBe("new\n")
    expect(store.status(file)).toBe("present")
  })
}

test("Write refuses to overwrite a competing create during success rendering", async () => {
  const { file, opts } = fixture()
  let created: ReturnType<typeof snapshot> | undefined
  const result = await executeTool(
    "Write",
    { file_path: file, content: "new\n" },
    {
      ...opts,
      text: {
        resolve(kind) {
          if (kind === "tool_text.Write.written") {
            writeFileSync(file, concurrent, { flag: "wx" })
            utimesSync(file, 1, 1)
            created = snapshot(file)
          }
          return kind
        },
      },
    },
  )
  if (created === undefined) throw new Error("Missing snapshot of the competing file")
  expect(readFileSync(file)).toEqual(Buffer.from(concurrent))
  expect(snapshot(file)).toEqual(created)
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
  expect(opts.fileTrackingStore.lookup(file)).toBeUndefined()
  await expectRefusal("Write", { file, opts }, concurrent)
})
