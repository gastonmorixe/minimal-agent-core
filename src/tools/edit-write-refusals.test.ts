/** Refusals of Edit, Write and Read with the real plugin texts: each one names a step that can work. */

import * as fs from "node:fs"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import {
  buildHolder,
  lockPathFor,
  _resetForTests as resetLockLib,
  serializeHolder,
} from "../infra/file-lock.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { _resetFileLockConfigForTests, executeTool, type ToolExecOpts } from "./tools.ts"

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const OVER_LIMIT = 50 * 1024 * 1024 + 1
const ENV = ["MINIMAL_AGENT_CONFIG", "MINIMAL_AGENT_FILE_LOCK_DISABLED"] as const

let dir: string
let file: string
let store: FileTrackingStore
let opts: ToolExecOpts
let saved: (string | undefined)[]

beforeEach(() => {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  dir = mkdtempSync(join(root, "refusals-"))
  file = join(dir, "input.txt")
  store = new FileTrackingStore({ sid: "refusals" })
  opts = { fileTrackingStore: store, text: fixtureSyntheticTextResolver() }
  saved = ENV.map((key) => process.env[key])
  process.env.MINIMAL_AGENT_CONFIG = join(dir, "config.jsonc")
  delete process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  _resetFileLockConfigForTests()
  resetLockLib()
})

afterEach(() => {
  ENV.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key]
    else process.env[key] = saved[i]
  })
  _resetFileLockConfigForTests()
  resetLockLib()
  rmSync(dir, { recursive: true, force: true })
})

const read = (path = file, more: ToolExecOpts = {}) =>
  executeTool("Read", { file_path: path }, { ...opts, ...more })
const edit = (old_string = "old", new_string = "new", path = file) =>
  executeTool("Edit", { file_path: path, old_string, new_string }, opts)
const write = (content = "new", path = file) =>
  executeTool("Write", { file_path: path, content }, opts)
const mutate = (tool: "Edit" | "Write") => (tool === "Edit" ? edit() : write())
/** Only an Edit text has the code of the reason. */
const codeOf = (tool: string, reason: string) => (tool === "Edit" ? `[${reason}] ` : "")
const noMedia = () => ({
  modalities: { image: false, audio: false, pdf: false, video: false },
  limits: defaultMediaLimits(),
})
/** The real texts. `act` runs when the text of a kind that agrees with `kind` is made. */
function textWith(kindRe: RegExp, act: () => void): SyntheticTextResolver {
  const real = opts.text as SyntheticTextResolver
  return {
    resolve(kind, facts) {
      if (kindRe.test(kind)) act()
      return real.resolve(kind, facts)
    },
  }
}
function lockOff() {
  process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED = "1"
  _resetFileLockConfigForTests()
}

describe.skipIf(!textFixturesPresent())("refusals of Edit, Write and Read", () => {
  for (const content of ["a\ud800b", "\udc00"]) {
    test(`E4 Write refuses the lone surrogate in ${JSON.stringify(content)}`, async () => {
      writeFileSync(file, "old")
      await read()
      const result = await write(content)
      expect(readFileSync(file, "utf8")).toBe("old")
      expect(result.is_error).toBe(true)
      expect(result.content).toBe(
        "Write error: content must be well-formed UTF-16. Correct the input before you send Write again.",
      )
      const fresh = join(dir, "folder", "new.txt")
      expect((await write(content, fresh)).is_error).toBe(true)
      expect(existsSync(join(dir, "folder"))).toBe(false)
      expect((await write("\ud834\udd1e")).is_error).toBeFalsy()
      expect(readFileSync(file, "utf8")).toBe("\ud834\udd1e")
    })
  }

  for (const [name, content] of [
    ["no BOM", "one\nTWO\n"],
    ["a BOM", "\ufeffone\nTWO\n"],
  ] as const) {
    test(`E5 Write with ${name} keeps one BOM of the file and a correct patch`, async () => {
      writeFileSync(file, Buffer.concat([BOM, Buffer.from("one\ntwo\n")]))
      await read()
      const result = await write(content)
      expect(result.is_error).toBeFalsy()
      expect(readFileSync(file)).toEqual(Buffer.concat([BOM, Buffer.from("one\nTWO\n")]))
      expect(result.content).toBe(`File written: ${file}`)
      const lines = result._displayPatch?.split("\n") ?? []
      expect(lines.filter((line) => /^[-+](?![-+])/.test(line))).toEqual(["-two", "+TWO"])
      expect(store.status(file)).toBe("present")
    })
  }

  test("E5 Write of a new file, or of a file with no BOM, is exact", async () => {
    for (const content of ["plain", "\ufeffmarked"]) {
      const fresh = join(dir, `${content.length}.txt`)
      expect((await write(content, fresh)).is_error).toBeFalsy()
      expect(readFileSync(fresh)).toEqual(Buffer.from(content))
    }
    writeFileSync(file, "old")
    await read()
    expect((await write("\ufeffnew")).is_error).toBeFalsy()
    expect(readFileSync(file)).toEqual(Buffer.from("\ufeffnew"))
  })

  for (const [name, old, content, expected] of [
    ["empty content", "\ufeffold", "", "\ufeff"],
    ["a file that has only a BOM", "\ufeff", "new", "\ufeffnew"],
    ["two BOMs in the file", "\ufeff\ufeffold", "new", "\ufeffnew"],
    ["two BOMs in the content", "\ufeffold", "\ufeff\ufeffnew", "\ufeffnew"],
  ] as const) {
    test(`E5 Write with ${name} gives one BOM, with and without a store`, async () => {
      writeFileSync(file, old)
      await read()
      expect((await write(content)).is_error).toBeFalsy()
      expect(readFileSync(file)).toEqual(Buffer.from(expected))

      writeFileSync(file, old)
      const input = { file_path: file, content }
      expect((await executeTool("Write", input, { text: opts.text })).is_error).toBeFalsy()
      expect(readFileSync(file)).toEqual(Buffer.from(expected))
    })
  }

  test("E6 Edit writes nothing when the missing folder comes back during the call", async () => {
    const folder = join(dir, "folder")
    const path = join(folder, "f.txt")
    mkdirSync(folder)
    writeFileSync(path, "old")
    await read(path)
    for (const store of [opts.fileTrackingStore, undefined]) {
      // The rename keeps the file itself, so the record still agrees with it.
      fs.renameSync(folder, `${folder}.away`)
      const real = fs.existsSync
      const spy = spyOn(fs, "existsSync").mockImplementation((name) => {
        const found = real(name)
        if (name === folder && !found) fs.renameSync(`${folder}.away`, folder)
        return found
      })
      try {
        const input = { file_path: path, old_string: "old", new_string: "new" }
        const result = await executeTool("Edit", input, { ...opts, fileTrackingStore: store })
        expect(result).toMatchObject({ is_error: true, reason: "lock_lost" })
      } finally {
        spy.mockRestore()
      }
      expect(readFileSync(path, "utf8")).toBe("old")
    }
  })

  for (const tool of ["Edit", "Write"] as const) {
    test(`${tool} gives the usual stale text when a file replaced the folder`, async () => {
      // With the lock, Write stops before this point, because it cannot make the lock file.
      if (tool === "Write") lockOff()
      const top = join(dir, "q")
      const path = join(top, "s", "f")
      mkdirSync(join(top, "s"), { recursive: true })
      writeFileSync(path, "old")
      await read(path)
      rmSync(top, { recursive: true })
      writeFileSync(top, "a file")
      const result = tool === "Edit" ? await edit("old", "new", path) : await write("new", path)
      expect(result.is_error).toBe(true)
      expect(result.reason).toBe(tool === "Edit" ? "stale" : undefined)
      expect(result.content).toContain(`the file changed after the last read: ${path}.`)
      expect(readFileSync(top, "utf8")).toBe("a file")
    })

    test(`${tool} refuses a folder with the usual text`, async () => {
      const path = join(dir, "folder")
      mkdirSync(path)
      expect((await read(path)).is_error).toBe(true)
      const result = tool === "Edit" ? await edit("old", "new", path) : await write("new", path)
      expect(result.is_error).toBe(true)
      expect(result.reason).toBe(tool === "Edit" ? "missing_read" : undefined)
      expect(result.content).toContain(`No current Read record for ${path}.`)
      expect(fs.readdirSync(path)).toEqual([])
    })

    test.skipIf(process.getuid?.() === 0)(
      `${tool} refuses a file with no read permission`,
      async () => {
        writeFileSync(file, "old")
        await read()
        fs.chmodSync(file, 0)
        try {
          const known = await mutate(tool)
          expect(known.is_error).toBe(true)
          expect(known.content).toContain("EACCES")
          // A session with no record of the file.
          opts = { ...opts, fileTrackingStore: new FileTrackingStore({ sid: "other" }) }
          expect((await read()).content).toContain("EACCES")
          const unknown = await mutate(tool)
          expect(unknown.is_error).toBe(true)
          expect(unknown.content).toContain(`No current Read record for ${file}.`)
        } finally {
          fs.chmodSync(file, 0o644)
        }
        expect(readFileSync(file, "utf8")).toBe("old")
      },
    )
  }

  test("E6 a refused Edit makes no folder, and Write to a new folder works", async () => {
    const folder = join(dir, "missing")
    const path = join(folder, "deep", "f.txt")
    const unread = await edit("old", "new", path)
    expect(unread.reason).toBe("missing_read")
    expect(existsSync(folder)).toBe(false)
    const untracked = await executeTool(
      "Edit",
      { file_path: path, old_string: "old", new_string: "new" },
      { text: opts.text },
    )
    expect(untracked.content).toContain("ENOENT")
    expect(existsSync(folder)).toBe(false)

    expect((await write("old", path)).is_error).toBeFalsy()
    rmSync(folder, { recursive: true })
    expect((await edit("old", "new", path)).reason).toBe("stale")
    expect(existsSync(folder)).toBe(false)
  })

  test("E7 Edit with LF text on a CRLF file says what to send", async () => {
    writeFileSync(file, "one\r\ntwo\r\n")
    await read()
    const result = await edit("one\ntwo", "1\n2")
    expect(result.reason).toBe("absent")
    expect(result.content).toBe(
      `Edit error: [absent] Send \\r\\n for each line break in old_string and new_string. The file uses CRLF line breaks. With CRLF, old_string occurs in ${file}`,
    )
    expect((await edit("one\nthree")).content).not.toContain("CRLF")
    expect((await edit("three")).content).not.toContain("CRLF")
    expect(readFileSync(file, "utf8")).toBe("one\r\ntwo\r\n")
    expect((await edit("one\r\ntwo", "1\r\n2")).is_error).toBeFalsy()
  })

  test("E8 Edit of a file that is not UTF-8 gives a clear text", async () => {
    const bytes = Buffer.concat([Buffer.from("old\n"), Buffer.from([0xff])])
    writeFileSync(file, bytes)
    await read()
    const result = await edit()
    expect(readFileSync(file)).toEqual(bytes)
    expect(result.content).toBe(
      `Edit error: Edit cannot change this file, because it is not valid UTF-8. Nothing was changed. Ask the user before you change or replace it in a different way. File: ${file}`,
    )
  })

  const NO_RECORD = {
    Edit: "Edit error: [missing_read] Edit and Write cannot change this file. Ask the user before you change or replace it in a different way.",
    Write:
      "Write error: Edit and Write cannot change this file. Ask the user before you change or replace it in a different way.",
  }

  test("E9 a file that replaced the PDF during its Read gets the usual text", async () => {
    writeFileSync(file, "%PDF-1.7\nold\n")
    const text = textWith(/binary_rejected$/, () => {
      unlinkSync(file)
      writeFileSync(file, "old text")
    })
    expect((await read(file, { media: noMedia(), text })).content).toContain("application/pdf")
    for (const tool of ["Edit", "Write"] as const) {
      const result = await mutate(tool)
      expect(result.is_error).toBe(true)
      expect(result.content).toContain(`No current Read record for ${file}.`)
    }
    // The step in the text works.
    await read(file, { media: noMedia() })
    expect((await edit()).is_error).toBeFalsy()
  })

  for (const tool of ["Edit", "Write"] as const) {
    test(`E9 ${tool} after a Read above the limit names the way out`, async () => {
      writeFileSync(file, "old")
      await read()
      truncateSync(file, OVER_LIMIT)
      expect((await mutate(tool)).content).toStartWith(NO_RECORD[tool])
      expect((await read()).is_error).toBe(true)
      const result = await mutate(tool)
      expect(result.is_error).toBe(true)
      expect(result.content).toStartWith(NO_RECORD[tool])
      expect(result.content).toContain(file)
      if (tool === "Edit") expect(result.reason).toBe("missing_read")
      else expect(result).not.toHaveProperty("reason")
      // A smaller file can be read, so the usual text is correct again.
      writeFileSync(file, "old")
      expect((await mutate(tool)).content).toContain("Read the file")
      await read()
      expect((await mutate(tool)).is_error).toBeFalsy()
    })

    test(`E9 ${tool} after a Read that rejects a PDF names the way out`, async () => {
      writeFileSync(file, "%PDF-1.7\nold\n")
      expect((await mutate(tool)).content).not.toStartWith(NO_RECORD[tool])
      expect((await read(file, { media: noMedia() })).content).toContain("application/pdf")
      expect((await mutate(tool)).content).toStartWith(NO_RECORD[tool])
      expect(readFileSync(file, "utf8")).toBe("%PDF-1.7\nold\n")
      writeFileSync(file, "old text")
      expect((await mutate(tool)).content).not.toStartWith(NO_RECORD[tool])
    })

    test(`E9 ${tool} after a Read of a virtual file names the way out`, async () => {
      writeFileSync(file, "old")
      const virtual = <T extends typeof fs.statSync | typeof fs.fstatSync>(original: T): T =>
        ((...args: Parameters<T>) => {
          const stats = (original as (...a: unknown[]) => fs.BigIntStats)(...args)
          const own = stats && typeof stats.size === "bigint" && stats.size === 3n
          return own ? Object.assign(stats, { size: 0n, blocks: 0n }) : stats
        }) as T
      // Make the two from the real functions before the first spy replaces one.
      const descriptorStat = virtual(fs.fstatSync)
      const pathStat = virtual(fs.statSync)
      const spies = [
        spyOn(fs, "fstatSync").mockImplementation(descriptorStat),
        spyOn(fs, "statSync").mockImplementation(pathStat),
      ]
      try {
        expect((await read()).content).toBe("1\told")
        expect((await mutate(tool)).content).toStartWith(NO_RECORD[tool])
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      expect(readFileSync(file, "utf8")).toBe("old")
    })
  }

  test("E10 Edit after a Read that found no file names Write", async () => {
    expect((await edit()).content).toContain("Read the file first")
    expect((await read()).is_error).toBe(true)
    const result = await edit()
    expect(result.reason).toBe("missing_read")
    expect(result.content).toBe(
      `Edit error: [missing_read] Edit cannot change a file that does not exist. If the task needs the file, call Write to create it. The last Read found no file at ${file}.`,
    )
    // A peer made the file: now Read can help.
    writeFileSync(file, "old")
    expect((await edit()).content).toContain("Read the file first")
    unlinkSync(file)
    expect((await write("old")).is_error).toBeFalsy()
    expect((await edit()).is_error).toBeFalsy()
  })

  for (const tool of ["Edit", "Write"] as const) {
    test(`E11 ${tool} with a lost lock says that the file was not changed`, async () => {
      writeFileSync(file, "old")
      await read()
      const text = textWith(/\.(edited|written)$/, () => unlinkSync(lockPathFor(file)))
      const input = tool === "Edit" ? { old_string: "old", new_string: "new" } : { content: "new" }
      const result = await executeTool(tool, { file_path: file, ...input }, { ...opts, text })
      expect(readFileSync(file, "utf8")).toBe("old")
      const code = codeOf(tool, "lock_lost")
      expect(result.content).toBe(
        `${tool} error: ${code}Read the file again before you retry. ${tool} lost its lock before the write and did not change the file. Cause: Lost lock on ${file}`,
      )
    })

    test(`E11 ${tool} with a user file in the way tells what the user can do`, async () => {
      writeFileSync(file, "old")
      await read()
      writeFileSync(lockPathFor(file), "my notes\n")
      const result = await mutate(tool)
      const code = codeOf(tool, "lock_error")
      expect(result.content).toStartWith(
        `${tool} error: ${code}Tell the user the cause. Do not retry before it is corrected. ${tool} cannot get the lock: `,
      )
      expect(result.content).toContain("is not a lock of ours")
      expect(result.content.match(/must move or rename/g)).toHaveLength(1)
      expect(result.content).not.toContain("write permission")
      expect(readFileSync(lockPathFor(file), "utf8")).toBe("my notes\n")
    })
  }

  test("E11 Write with a lost lock on a new file does not ask for a Read", async () => {
    const input = { file_path: file, content: "new" }
    for (const store of [opts.fileTrackingStore, undefined]) {
      const text = textWith(/\.written$/, () => unlinkSync(lockPathFor(file)))
      const result = await executeTool("Write", input, { fileTrackingStore: store, text })
      expect(result.is_error).toBe(true)
      expect(result.content).toBe(
        `Write error: Send Write again to create the file. Write lost its lock before the write and did not create the file. Cause: Lost lock on ${file}`,
      )
      expect(existsSync(file)).toBe(false)
    }
    // The step in the text works.
    expect((await write()).is_error).toBeFalsy()
    expect(readFileSync(file, "utf8")).toBe("new")
  })

  test.skipIf(process.getuid?.() === 0)(
    "E11 a folder with no write permission names that permission",
    async () => {
      writeFileSync(file, "old")
      await read()
      fs.chmodSync(dir, 0o555)
      try {
        for (const tool of ["Edit", "Write"] as const) {
          const result = await mutate(tool)
          expect(result.is_error).toBe(true)
          expect(result.content).toContain("The user must give write permission for the folder.")
        }
      } finally {
        fs.chmodSync(dir, 0o755)
      }
      expect(readFileSync(file, "utf8")).toBe("old")
    },
  )

  test("E11 Edit stopped during the lock wait has the code and the stop text", async () => {
    writeFileSync(file, "old")
    await read()
    const peer = buildHolder({ sessionId: "peer", tool: "Edit", filePath: file })
    writeFileSync(lockPathFor(file), serializeHolder(peer))
    const input = { file_path: file, old_string: "old", new_string: "new" }
    const result = await executeTool("Edit", input, { ...opts, signal: AbortSignal.timeout(20) })
    expect(result).toMatchObject({ is_error: true, _aborted: true, reason: "lock_aborted" })
    expect(result.content).toBe(
      `Edit error: ${codeOf("Edit", "lock_aborted")}The user stopped Edit before it got the lock. Edit did not change the file.`,
    )
  })

  for (const tool of ["Edit", "Write"] as const) {
    test(`a deleted file with a similar name does not send ${tool} into a Read loop`, async () => {
      const asked = join(dir, "a b.txt")
      const actual = join(dir, "a\u202fb.txt")
      const run = (path: string) =>
        tool === "Edit" ? edit("old", "new", path) : write("new", path)
      writeFileSync(asked, "old")
      await read(asked)
      unlinkSync(asked)
      expect((await run(asked)).content).not.toContain("similar")
      writeFileSync(actual, "old")
      // The Read opens the similar file, and the record of the asked name stays.
      expect((await read(asked)).content).toContain(actual)
      const refused = await run(asked)
      expect(refused.is_error).toBe(true)
      expect(refused.content).toContain(`exact name: ${actual}`.slice(1))
      expect(refused.content).not.toContain("it will fail")
      // The two names look the same, so the text names the character.
      expect(refused.content).toContain("Its name has U+202F where you sent a space.")
      expect(refused.content).not.toContain("Bash")
      expect(readFileSync(actual, "utf8")).toBe("old")
      // The step in the text works.
      await read(actual)
      expect((await run(actual)).is_error).toBeFalsy()
      expect(readFileSync(actual, "utf8")).toBe("new")
      expect(existsSync(asked)).toBe(false)
    })
  }

  test("E13 Write with no current record does not say that the model did not read", async () => {
    writeFileSync(file, "old")
    const result = await write()
    expect(result.content).toBe(
      `Write error: No current Read record for ${file}. Read the file first. Then call Write again.`,
    )
  })

  test("E23 Read above the limit names Grep and Bash, not offset and limit", async () => {
    writeFileSync(file, "old")
    truncateSync(file, OVER_LIMIT)
    const result = await read()
    expect(result.is_error).toBe(true)
    expect(result.content).toBe(
      "File is 50.0 MB. The read limit is 50 MB. Use Grep to search the file, or use Bash to show a part of it.",
    )
  })
})
