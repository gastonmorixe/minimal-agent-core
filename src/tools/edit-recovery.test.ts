import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

const original = "old aaa"

function fixture(onPreview?: (file: string) => void) {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "edit-recovery-"))
  const file = join(dir, "document")
  writeFileSync(file, original)
  const store = new FileTrackingStore({ dir, sid: "edit-recovery" })
  const calls: Parameters<SyntheticTextResolver["resolve"]>[] = []
  const text: SyntheticTextResolver = {
    resolve(kind, facts) {
      calls.push([kind, facts])
      if (kind === "tool_text.Edit.edited") onPreview?.(file)
      return "same text"
    },
  }
  const opts = { fileTrackingStore: store, text }
  const read = async () => {
    const result = await executeTool("Read", { file_path: file }, opts)
    expect(result.is_error).toBeFalsy()
    calls.length = 0
  }
  const edit = (old_string = "old", new_string = "new") =>
    executeTool("Edit", { file_path: file, old_string, new_string }, opts)
  const write = () => executeTool("Write", { file_path: file, content: "new" }, opts)
  return { file, store, calls, read, edit, write }
}

test("Edit requires an observation even with a metadata-only record", async () => {
  const { file, store, calls, edit, write } = fixture()
  expect((await edit()).reason).toBe("missing_read")
  store.track(file)
  expect(store.lookup(file)?.observation).toBeUndefined()
  expect((await edit()).reason).toBe("missing_read")
  expect(calls).toEqual(Array(2).fill(["tool_text.Edit.not_read", { path: file }]))
  const result = await write()
  expect(result.is_error).toBe(true)
  expect(result).not.toHaveProperty("reason")
  expect(readFileSync(file, "utf8")).toBe(original)
})

for (const status of ["missing", "changed"] as const) {
  test(`Edit reports stale when the observed file is ${status}`, async () => {
    const { file, calls, read, edit, write } = fixture()
    await read()
    if (status === "missing") renameSync(file, `${file}.moved`)
    else writeFileSync(file, "peer edit")
    expect((await edit()).reason).toBe("stale")
    expect(calls).toEqual([["tool_text.Edit.stale", { path: file, status }]])
    const result = await write()
    expect(result.is_error).toBe(true)
    expect(result).not.toHaveProperty("reason")
  })
}

test("Edit reports stale if the file changes during preview", async () => {
  const { file, calls, read, edit } = fixture((path) => writeFileSync(path, "peer"))
  await read()
  const result = await edit()
  expect(result.reason).toBe("stale")
  expect(result._displayPatch).toBeUndefined()
  expect(calls).toEqual([
    ["tool_text.Edit.edited", { path: file, replacements: 1 }],
    ["tool_text.Edit.stale", { path: file, status: "changed" }],
  ])
  expect(readFileSync(file, "utf8")).toBe("peer")
})

for (const [old, replacement, reason] of [
  ["missing", "new", "absent"],
  ["aa", "new", "ambiguous"],
  ["old", "old", "no_op"],
  ["", "new", "invalid_input"],
  ["\ud800", "new", "invalid_input"],
  ["old", "\udc00", "invalid_input"],
] as const) {
  test(`Edit reports ${reason} for ${JSON.stringify([old, replacement])}`, async () => {
    const { file, calls, store, read, edit } = fixture()
    await read()
    const history = readFileSync(store.path)
    const result = await edit(old, replacement)
    expect(result.is_error).toBe(true)
    expect(result.reason).toBe(reason)
    expect(result._displayPatch).toBeUndefined()
    if (reason === "absent") {
      expect(calls).toEqual([["tool_text.Edit.not_found", { path: file }]])
    } else if (reason === "ambiguous") {
      expect(calls).toEqual([["tool_text.Edit.multiple", { path: file, count: 2 }]])
    } else {
      expect(calls).toEqual([["tool_text.Edit.error", { detail: expect.any(String), reason }]])
    }
    expect(readFileSync(store.path)).toEqual(history)
    expect(readFileSync(file, "utf8")).toBe(original)
  })
}

test("Edit success has no refusal reason", async () => {
  const { file, read, edit } = fixture()
  await read()
  const result = await edit()
  expect(result.is_error).toBeFalsy()
  expect(result).not.toHaveProperty("reason")
  expect(readFileSync(file, "utf8")).toBe("new aaa")
})

test("A generic preview exception does not become an Edit reason", async () => {
  const { file, calls, read, edit } = fixture(() => {
    throw new Error("stale")
  })
  await read()
  const result = await edit()
  expect(result.is_error).toBe(true)
  expect(result).not.toHaveProperty("reason")
  expect(calls.at(-1)).toEqual(["tool_text.Edit.error", { detail: "stale" }])
  expect(readFileSync(file, "utf8")).toBe(original)
})

test("A tracking failure after Edit has no refusal reason", async () => {
  const { file, store, calls, read, edit } = fixture()
  await read()
  store.trackObserved = () => {
    throw new Error("tracking failed")
  }
  const result = await edit()
  expect(result.is_error).toBe(true)
  expect(result).not.toHaveProperty("reason")
  expect(calls.at(-1)).toEqual(["tool_text.Edit.error", { detail: expect.any(String) }])
  expect(readFileSync(file, "utf8")).toBe("new aaa")
})
