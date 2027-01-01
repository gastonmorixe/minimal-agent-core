import * as fs from "node:fs"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, expect, spyOn, test } from "bun:test"

import { FileTrackingStore } from "../session/file-tracking-store.ts"
import { restoreLockListeners } from "../test-utils/lock-listeners.ts"

import { executeTool } from "./tools.ts"

const fixtures: string[] = []

restoreLockListeners()

afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, "observation-drift-"))
  fixtures.push(dir)
  return dir
}

test("Edit reports the changed whitespace alias when the exact path is absent", async () => {
  const dir = fixture()
  const exact = join(dir, "input PM")
  const alias = join(dir, "input\u202fPM")
  writeFileSync(alias, "old")
  const opts = { fileTrackingStore: new FileTrackingStore({ dir, sid: "alias" }) }
  expect((await executeTool("Read", { file_path: exact }, opts)).is_error).toBeFalsy()
  const input = { file_path: exact, old_string: "old", new_string: "new" }
  const result = await executeTool("Edit", input, {
    ...opts,
    text: {
      resolve(kind, facts) {
        return kind === "tool_text.Edit.edited" ? String(facts.path) : kind
      },
    },
  })
  expect(result.is_error).toBeFalsy()
  expect(result.content).toBe(alias)
  expect(readFileSync(alias, "utf8")).toBe("new")
  expect(fs.lstatSync(exact, { throwIfNoEntry: false })).toBeUndefined()
})

test("Edit refuses a whitespace alias if the exact path appears during success rendering", async () => {
  const dir = fixture()
  const exact = join(dir, "input PM")
  const alias = join(dir, "input\u202fPM")
  writeFileSync(alias, "old")
  const store = new FileTrackingStore({ dir, sid: "drift" })
  const opts = { fileTrackingStore: store }
  expect((await executeTool("Read", { file_path: exact }, opts)).is_error).toBeFalsy()
  expect(store.lookup(alias)?.observation).toBeDefined()
  const input = { file_path: exact, old_string: "old", new_string: "new" }
  const result = await executeTool("Edit", input, {
    ...opts,
    text: {
      resolve(kind) {
        if (kind === "tool_text.Edit.edited") writeFileSync(exact, "peer")
        return kind
      },
    },
  })
  expect({
    reason: result.reason,
    alias: readFileSync(alias, "utf8"),
    exact: readFileSync(exact, "utf8"),
  }).toEqual({ reason: "stale", alias: "old", exact: "peer" })
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
})

// Isolate file system spies and lock settings from the rest of the suite.
function isolated(name: string, run: () => Promise<void>) {
  if (process.env.MA_DRIFT_CASE === name) {
    test(name, run)
  } else if (!process.env.MA_DRIFT_CASE) {
    test(name, () => {
      const env = { ...process.env }
      delete env.MINIMAL_AGENT_FILE_LOCK_DISABLED
      const config = join(fixture(), "config.jsonc")
      writeFileSync(config, JSON.stringify({ plugins: { "file-lock": { enabled: true } } }))
      const child = Bun.spawnSync([process.execPath, "test", import.meta.path, "-t", name], {
        env: { ...env, MINIMAL_AGENT_CONFIG: config, MA_DRIFT_CASE: name },
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
    })
  }
}

isolated("Edit refuses a whitespace alias if the exact path appears during lock wait", async () => {
  const { buildHolder, lockPathFor, serializeHolder } = await import("../infra/file-lock.ts")
  const dir = fixture()
  const exact = join(dir, "input PM")
  const alias = join(dir, "input\u202fPM")
  writeFileSync(alias, "old")
  const store = new FileTrackingStore({ dir, sid: "wait" })
  const opts = { fileTrackingStore: store }
  expect((await executeTool("Read", { file_path: exact }, opts)).is_error).toBeFalsy()
  expect(store.lookup(alias)?.observation).toBeDefined()
  const lock = lockPathFor(alias)
  const holder = buildHolder({ sessionId: "peer", tool: "Edit", filePath: alias })
  const record = serializeHolder(holder)
  writeFileSync(lock, record)

  // Release only after the contender reads the live holder and enters backoff.
  const original = fs.readFileSync
  let contended = false
  const spy = spyOn(fs, "readFileSync").mockImplementation(
    new Proxy(original, {
      apply(target, receiver, args) {
        const value = Reflect.apply(target, receiver, args)
        if (!contended && String(value) === record) {
          contended = true
          queueMicrotask(() => {
            writeFileSync(exact, "peer")
            fs.unlinkSync(lock)
          })
        }
        return value
      },
    }),
  )
  const input = { file_path: exact, old_string: "old", new_string: "new" }
  const result = await executeTool("Edit", input, opts).finally(() => spy.mockRestore())
  expect(contended).toBe(true)
  expect({
    reason: result.reason,
    alias: readFileSync(alias, "utf8"),
    exact: readFileSync(exact, "utf8"),
  }).toEqual({ reason: "stale", alias: "old", exact: "peer" })
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
})

isolated("Edit refuses a whitespace alias after an unstable exact Read", () =>
  checkExact("unstable"),
)
test("Edit refuses a whitespace alias with a legacy exact record", () => checkExact("legacy"))
test("Edit refuses a whitespace alias after confirmed absence and a healed Read", () =>
  checkExact("absent"))

async function checkExact(record: "unstable" | "legacy" | "absent") {
  const dir = fixture()
  const exact = join(dir, "input PM")
  const alias = join(dir, "input\u202fPM")
  const store = new FileTrackingStore({ dir, sid: record })
  const opts = { fileTrackingStore: store }
  if (record === "absent") {
    expect((await executeTool("Read", { file_path: exact }, opts)).is_error).toBe(true)
  }
  writeFileSync(alias, "old")
  const read = await executeTool(
    "Read",
    { file_path: exact },
    {
      ...opts,
      text: {
        resolve(kind, facts) {
          return kind === "tool_text.Read.whitespace_resolved" ? String(facts.path) : kind
        },
      },
    },
  )
  expect(read.is_error).toBeFalsy()
  expect(read.content).toContain(alias)
  expect(store.lookup(alias)?.observation).toBeDefined()
  if (record === "absent") {
    expect(store.lookup(exact)?.confirmedAbsent).toBe(true)
  } else {
    writeFileSync(exact, "old")
    if (record === "unstable") await readDuringGrowth(exact, store)
    else expect(store.append(exact).metadata).not.toBeNull()
    fs.unlinkSync(exact)
  }
  expect(store.lookup(exact)).toBeDefined()
  expect(store.lookup(exact)?.observation).toBeUndefined()
  const input = { file_path: exact, old_string: "old", new_string: "new" }
  const result = await executeTool("Edit", input, opts)
  expect({
    reason: result.reason,
    alias: readFileSync(alias, "utf8"),
    exact: fs.lstatSync(exact, { throwIfNoEntry: false }),
  }).toEqual({ reason: "missing_read", alias: "old", exact: undefined })
  expect(result.is_error).toBe(true)
  expect(result._displayPatch).toBeUndefined()
  if (record === "absent") {
    expect((await executeTool("Edit", { ...input, file_path: alias }, opts)).is_error).toBeFalsy()
    expect(readFileSync(alias, "utf8")).toBe("new")
  }
}

async function readDuringGrowth(
  file: string,
  store: FileTrackingStore,
  growth: "continuous" | "once" = "continuous",
) {
  const { dev, ino, size } = fs.statSync(file, { bigint: true })
  let content = "old"
  const captures: string[] = []
  const original = fs.readSync
  const spy = spyOn(fs, "readSync").mockImplementation(
    new Proxy(original, {
      apply(target, receiver, args) {
        const count = Reflect.apply(target, receiver, args)
        if (count > 0) {
          const opened = fs.fstatSync(args[0], { bigint: true })
          if (opened.dev === dev && opened.ino === ino) {
            // Prefix checks read fewer bytes than the current file contains.
            if (BigInt(count) === opened.size) captures.push(content)
            if (growth === "continuous" || content === "old") {
              fs.appendFileSync(file, " extra")
              content += " extra"
            }
          }
        }
        return count
      },
    }),
  )
  const result = await executeTool(
    "Read",
    { file_path: file },
    { fileTrackingStore: store },
  ).finally(() => spy.mockRestore())
  expect(readFileSync(file, "utf8")).toBe(content)
  expect(result.is_error).toBeFalsy()
  if (growth === "continuous") {
    expect(captures).toHaveLength(3)
    expect(result.content).toBe(`1\t${captures.at(-1)}`)
    expect(result.content).not.toBe(`1\t${content}`)
    expect(store.lookup(file)?.observation).toBeUndefined()
  } else {
    expect(captures).toHaveLength(2)
    expect(result.content).toBe("1\told extra")
    expect(store.lookup(file)?.observation).toBeDefined()
  }
  return { size, content }
}

isolated("Read authorizes Edit when growth stops after one append", async () => {
  const dir = fixture()
  const file = join(dir, "input")
  writeFileSync(file, "old")
  const store = new FileTrackingStore({ dir, sid: "transient" })
  await readDuringGrowth(file, store, "once")
  const input = { file_path: file, old_string: "extra", new_string: "new" }
  expect((await executeTool("Edit", input, { fileTrackingStore: store })).is_error).toBeFalsy()
  expect(readFileSync(file, "utf8")).toBe("old new")
})

isolated("Read shows captured bytes but grants no edit after growth", () => checkGrowth(false))
isolated("Read revokes a prior observation after growth and replay", () => checkGrowth(true))

async function checkGrowth(prior: boolean) {
  const dir = fixture()
  const file = join(dir, "input")
  writeFileSync(file, "old")
  const store = new FileTrackingStore({ dir, sid: "growth" })
  const opts = { fileTrackingStore: store }
  const read = () => executeTool("Read", { file_path: file }, opts)
  const edit = () =>
    executeTool("Edit", { file_path: file, old_string: "old", new_string: "new" }, opts)
  if (prior) {
    expect((await read()).is_error).toBeFalsy()
    expect(store.lookup(file)?.observation).toBeDefined()
  }

  const { size, content } = await readDuringGrowth(file, store)
  store.replay()
  if (prior) expect(store.lookup(file)?.metadata?.size).toBe(Number(size))
  expect(store.lookup(file)?.observation).toBeUndefined()
  expect((await edit()).reason).toBe("missing_read")
  expect(readFileSync(file, "utf8")).toBe(content)
  const stable = await read()
  expect(stable.is_error).toBeFalsy()
  expect(stable.content).toBe(`1\t${content}`)
  expect(store.lookup(file)?.observation).toBeDefined()
  expect((await edit()).is_error).toBeFalsy()
  expect(readFileSync(file, "utf8")).toBe(content.replace("old", "new"))
}
