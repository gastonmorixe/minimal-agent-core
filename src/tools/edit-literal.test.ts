import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import { executeTool } from "./tools.ts"

const combined = "$&|$$|$`|$'"
for (const [replacement, replaceAll] of [
  ["plain", false],
  ["$&", false],
  ["$$", false],
  ["$`", false],
  ["$'", false],
  [combined, false],
  [combined, true],
] as const) {
  test(`Edit writes literal ${replacement} with replace_all=${replaceAll}`, async () => {
    const root = join(import.meta.dir, "../../tmp")
    mkdirSync(root, { recursive: true })
    const file = join(mkdtempSync(join(root, "edit-literal-")), "input.txt")
    const count = replaceAll ? 2 : 1
    writeFileSync(file, "left OLD right\r\n".repeat(count))

    const result = await executeTool("Edit", {
      file_path: file,
      old_string: "OLD",
      new_string: replacement,
      replace_all: replaceAll,
    })

    const line = `left ${replacement} right\r`
    expect(result.is_error).toBeFalsy()
    expect(result._displayPatch?.split("\n")).toContain(`+${line}`)
    expect(readFileSync(file)).toEqual(Buffer.from(`${line}\n`.repeat(count)))
  })
}
