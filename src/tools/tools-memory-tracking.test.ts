import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { getDiagnosticBus } from "../bus/diagnostic-bus.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

let root = ""
let cwd = ""
let file = ""

beforeEach(() => {
  const tmp = join(import.meta.dir, "../../tmp")
  mkdirSync(tmp, { recursive: true })
  root = mkdtempSync(join(tmp, "tools-memory-tracking-"))
  cwd = join(root, "cwd")
  file = join(root, "input.txt")
  mkdirSync(cwd)
  writeFileSync(file, "old")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

// Show the kind of a text, because core has no words of its own.
const text: SyntheticTextResolver = { resolve: (kind) => kind }

function memoryOnly() {
  const store = new FileTrackingStore({ sid: "memory", cwd })
  const run = (tool: string, input: Record<string, unknown>) =>
    executeTool(tool, { file_path: file, ...input }, { fileTrackingStore: store, text })
  return { store, run }
}

test("a memory-only store permits Read, Edit and Write, and writes no file", async () => {
  const sources: string[] = []
  const off = getDiagnosticBus().on("*", (event) => sources.push(event.source))
  try {
    const { store, run } = memoryOnly()
    expect(store.path).toBe("")
    const edit = { old_string: "old", new_string: "new" }
    expect(await run("Edit", edit)).toMatchObject({ reason: "missing_read", is_error: true })
    expect((await run("Write", { content: "x" })).content).toBe("tool_text.Write.not_read")
    expect(readFileSync(file, "utf8")).toBe("old")

    expect((await run("Read", {})).is_error).toBeFalsy()
    expect((await run("Edit", edit)).is_error).toBeFalsy()
    expect((await run("Write", { content: "last" })).is_error).toBeFalsy()
    expect(readFileSync(file, "utf8")).toBe("last")
    expect(store.status(file)).toBe("present")
  } finally {
    off()
  }
  expect(readdirSync(cwd)).toEqual([])
  expect(sources.filter((source) => source.startsWith("file-tracking"))).toEqual([])
})

test("a memory-only store refuses a stale file and an occupied absent path", async () => {
  const { store, run } = memoryOnly()
  await run("Read", {})
  writeFileSync(file, "old and changed")
  const stale = await run("Edit", { old_string: "old", new_string: "new" })
  expect(stale).toMatchObject({ reason: "stale", is_error: true })
  expect((await run("Write", { content: "x" })).content).toBe("tool_text.Write.stale")
  expect(readFileSync(file, "utf8")).toBe("old and changed")

  const absent = join(root, "absent.txt")
  await run("Read", { file_path: absent })
  expect(store.lookup(absent)?.confirmedAbsent).toBe(true)
  writeFileSync(absent, "peer")
  expect((await run("Write", { file_path: absent, content: "x" })).is_error).toBe(true)
  expect(readFileSync(absent, "utf8")).toBe("peer")
  expect(readdirSync(cwd)).toEqual([])
})

test("a memory-only store keeps a revoke, and replay keeps its records", async () => {
  const { store, run } = memoryOnly()
  await run("Read", {})
  expect(store.replay()).toEqual(store.current())
  expect(store.lookup(file)?.observation).toBeDefined()
  store.invalidateObservation(file)
  const refused = await run("Edit", { old_string: "old", new_string: "new" })
  expect(refused).toMatchObject({ reason: "missing_read", is_error: true })
  expect(existsSync(join(cwd, "memory.files.jsonl"))).toBe(false)
  expect(readdirSync(cwd)).toEqual([])
})
