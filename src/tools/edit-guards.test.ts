import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import { FileTrackingStore } from "../session/file-tracking-store.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { executeTool } from "./tools.ts"

const text = textFixturesPresent() ? fixtureSyntheticTextResolver() : undefined

async function fixture(content: string) {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "edit-guards-"))
  const file = join(dir, "input.txt")
  writeFileSync(file, content)
  // A rewrite must be visible even on a filesystem with coarse timestamps.
  utimesSync(file, 1, 1)
  const opts = { fileTrackingStore: new FileTrackingStore({ sid: "edit-guards", dir }), text }
  const read = await executeTool("Read", { file_path: file }, opts)
  expect(read.is_error).toBeFalsy()
  return { file, opts }
}

for (const [content, old, replacement, all, reason] of [
  ["ab", "", "X", false, "old_string must not be empty"],
  ["ab", "", "X", true, "old_string must not be empty"],
  ["", "", "X", false, "old_string must not be empty"],
  ["", "", "X", true, "old_string must not be empty"],
  ["A old B\r\n", "old", "old", false, "new_string must differ from old_string"],
  ["old old", "old", "old", true, "new_string must differ from old_string"],
  ["aaa", "aa", "X", false, "matches 2 locations"],
  ["ababa", "aba", "X", false, "matches 2 locations"],
  ["aaaa", "aa", "X", false, "matches 3 locations"],
] as const) {
  test(`Edit rejects ${reason} on ${JSON.stringify(content)} with replace_all=${all}`, async () => {
    const { file, opts } = await fixture(content)
    const before = statSync(file, { bigint: true })
    const result = await executeTool(
      "Edit",
      { file_path: file, old_string: old, new_string: replacement, replace_all: all },
      opts,
    )

    expect(readFileSync(file)).toEqual(Buffer.from(content))
    const after = statSync(file, { bigint: true })
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect(after.ctimeNs).toBe(before.ctimeNs)
    expect(result.is_error).toBe(true)
    expect(result._displayPatch).toBeUndefined()
    if (text) expect(result.content).toContain(reason)
  })
}

test("Edit leaves the file unchanged if rendering the success message fails", async () => {
  const { file, opts } = await fixture("old")
  const result = await executeTool(
    "Edit",
    { file_path: file, old_string: "old", new_string: "changed" },
    {
      ...opts,
      text: {
        resolve(kind) {
          if (kind === "tool_text.Edit.edited") throw new Error("render failed")
          return kind
        },
      },
    },
  )
  expect(result.is_error).toBe(true)
  expect(result.content).toBe("tool_text.Edit.error")
  expect(readFileSync(file, "utf8")).toBe("old")
  expect(opts.fileTrackingStore.status(file)).toBe("present")
})

for (const [content, replacement, all, expected] of [
  ["aaaaa", "X", true, "XXa"],
  ["left aa right\r\n", "", false, "left  right\r\n"],
  ["aaaaa", "", true, "a"],
] as const) {
  test(`Edit replaces aa with ${JSON.stringify(replacement)} with replace_all=${all}`, async () => {
    const { file, opts } = await fixture(content)
    const result = await executeTool(
      "Edit",
      { file_path: file, old_string: "aa", new_string: replacement, replace_all: all },
      opts,
    )

    expect(result.is_error).toBeFalsy()
    expect(readFileSync(file)).toEqual(Buffer.from(expected))
    expect(opts.fileTrackingStore.status(file)).toBe("present")
    if (text && all) expect(result.content).toContain("2 replacement")
  })
}
