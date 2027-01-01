import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

const bom = Buffer.from([0xef, 0xbb, 0xbf])

function marked(body: string) {
  return Buffer.concat([bom, Buffer.from(body)])
}

async function fixture(bytes: Buffer) {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "edit-encoding-"))
  const file = join(dir, "input.txt")
  writeFileSync(file, bytes)
  const store = new FileTrackingStore({ sid: "edit-encoding", dir })
  const opts = { fileTrackingStore: store }
  const read = await executeTool("Read", { file_path: file }, opts)
  expect(read.is_error).toBeFalsy()
  expect(store.lookup(file)?.metadata?.size).toBe(bytes.length)
  function edit(old_string: string, new_string: string, replace_all = false) {
    return executeTool("Edit", { file_path: file, old_string, new_string, replace_all }, opts)
  }
  return { file, store, read, edit }
}

test("Edit keeps the BOM outside Read text and patches across successive edits", async () => {
  const body = "first\r\ncaf\u00e9\ufefflast\r\n"
  const { file, store, read, edit } = await fixture(marked(body))
  expect(read.content).toBe("1\tfirst\r\n2\tcaf\u00e9\ufefflast\r\n3\t")
  expect(read._truncInfo?.totalBytes).toBe(Buffer.byteLength(body))
  const first = await edit("first", "$&")
  expect(first.is_error).toBeFalsy()
  expect(first._displayPatch?.split("\n")).toContain("+$&\r")
  expect(readFileSync(file)).toEqual(marked("$&\r\ncaf\u00e9\ufefflast\r\n"))
  expect(store.status(file)).toBe("present")
  expect((await edit("last", "end")).is_error).toBeFalsy()
  const expected = marked("$&\r\ncaf\u00e9\ufeffend\r\n")
  expect(readFileSync(file)).toEqual(expected)
  expect(store.lookup(file)?.metadata?.size).toBe(expected.length)
  expect(store.status(file)).toBe("present")
})

for (const encode of [marked, (body: string) => Buffer.from(body)]) {
  test(`Edit preserves CRLF and internal FEFF with prefix length ${encode("").length}`, async () => {
    const { file, edit } = await fixture(encode("old\r\nold\ufeffold\r\n"))
    expect((await edit("old", "new", true)).is_error).toBeFalsy()
    expect(readFileSync(file)).toEqual(encode("new\r\nnew\ufeffnew\r\n"))
  })
}

test("Edit cannot match the BOM itself", async () => {
  const { file, edit } = await fixture(bom)
  expect((await edit("\ufeff", "new")).is_error).toBe(true)
  expect(readFileSync(file)).toEqual(bom)
})

test("Edit refuses a stale Read even when only the BOM changed", async () => {
  const { file, store, edit } = await fixture(marked("old"))
  const plain = Buffer.from("old")
  writeFileSync(file, plain)
  expect((await edit("old", "new")).is_error).toBe(true)
  expect(readFileSync(file)).toEqual(plain)
  expect(store.status(file)).toBe("changed")
})

for (const [old, replacement, all] of [
  ["\ud834", "new", false],
  ["\udd1e", "new", true],
  ["old", "\ud834", true],
  ["old", "\udd1e", false],
] as const) {
  test(`Edit rejects a lone surrogate in ${old === "old" ? "new" : "old"}_string with replace_all=${all}`, async () => {
    const bytes = marked("\ud834\udd1e old")
    const { file, edit } = await fixture(bytes)
    const result = await edit(old, replacement, all)
    expect(readFileSync(file)).toEqual(bytes)
    expect(result.is_error).toBe(true)
    expect(result._displayPatch).toBeUndefined()
  })
}

test("Edit accepts complete surrogate pairs in both strings", async () => {
  const { file, edit } = await fixture(marked("\ud834\udd1e"))
  expect((await edit("\ud834\udd1e", "\ud834\udd22")).is_error).toBeFalsy()
  expect(readFileSync(file)).toEqual(marked("\ud834\udd22"))
})

test("Edit counts dense overlapping starts in a large file", async () => {
  const bytes = marked("x".repeat(1_000_000))
  const { file, store } = await fixture(bytes)
  const result = await executeTool(
    "Edit",
    { file_path: file, old_string: "x".repeat(10_000), new_string: "new" },
    {
      fileTrackingStore: store,
      text: { resolve: (kind, facts) => `${kind}:${facts.count}` },
    },
  )
  expect(result.is_error).toBe(true)
  expect(result.content).toBe("tool_text.Edit.multiple:990001")
  expect(readFileSync(file)).toEqual(bytes)
})

test("Edit refuses to rewrite malformed UTF-8 outside the match", async () => {
  const bytes = Buffer.concat([marked("old\n"), Buffer.from([0xff])])
  const { file, edit } = await fixture(bytes)
  const result = await edit("old", "new")
  expect(readFileSync(file)).toEqual(bytes)
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
})
