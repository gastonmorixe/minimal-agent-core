/**
 * A file of the user can have the lock name: `notes.locked` next to `notes`.
 * Only a lock record in exactly our form, or the cut start of one, is a lock. No
 * code path of the lock removes or changes a different file, at any age. An empty
 * file can be both, so it counts as held at first, and it is never removed.
 *
 * The records are literal text, not the output of `serializeHolder`, so a
 * change of the writer cannot change what a test means.
 */

import * as fs from "node:fs"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import {
  _queueCountForTests,
  acquireLock,
  buildHolder,
  inspectLockFile,
  type LockOpts,
  lockPathFor,
  readLockFile,
  serializeHolder,
  tryAcquireOnce,
} from "../infra/file-lock.ts"
import { restoreLockListeners } from "../test-utils/lock-listeners.ts"

import { _resetFileLockConfigForTests } from "./file-lock.ts"
import { executeTool } from "./tools.ts"

const TMP_ROOT = join(import.meta.dir, "../../tmp")
const LOCK_LIB = join(import.meta.dir, "../infra/file-lock.ts")
const MINUTE_MS = 60_000
const STALE_MS = 5 * MINUTE_MS
/** The size limit of a lock file. A literal, so a change of the limit fails here. */
const MAX_LOCK_BYTES = 256 * 1024
/** File modes do not stop root. */
const IS_ROOT = process.getuid?.() === 0
/** The ages of a planted file: new, past the limit, and a year. */
const AGES = { new: 0, old: STALE_MS + MINUTE_MS, "one year old": 365 * 24 * 60 * MINUTE_MS }

const TEXT: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind} ${JSON.stringify(facts)}`,
}

/** What the clean base wrote, with the optional `callId`. No token. */
const OLD_RECORD =
  '{"v":1,"harness":"minimal-agent","sessionId":"18e1e9e6-0000-4000-8000-000000000000","pid":12345,"host":"devbox.local","tool":"Edit","callId":"toolu_01abc","filePath":"/abs/\\"q\\" \\\\ \\u001f \x7f \uFFFD ñ 😀.ts","acquiredAt":"2026-05-10T05:45:30.000Z","acquiredAtMs":1778391930000}\n'
/** What the present code writes for Edit and Write: no `callId`. */
const NEW_RECORD =
  '{"v":1,"harness":"minimal-agent","sessionId":"s","pid":1,"host":"h","tool":"Write","filePath":"/x","acquiredAt":"2026-05-10T05:45:30.000Z","acquiredAtMs":1778391930000,"token":"5f0c0000-0000-4000-8000-000000000000","pidStartMs":1778390000000}\n'
const NULL_START_RECORD = NEW_RECORD.replace("1778390000000}", "null}")

/** The same record with an owner that is dead on this host: a lock that goes at each age. */
const DEAD_RECORD = OLD_RECORD.replace("devbox.local", hostname()).replace("12345", "99999999")

/** `text` with `bytes` in the place of its first `#`. */
function withBytes(text: string, ...bytes: number[]): Buffer {
  const [before = "", after = ""] = text.split("#")
  return Buffer.concat([Buffer.from(before), Buffer.from(bytes), Buffer.from(after)])
}

/** The start of a record, cut in the session id. */
const CUT = '{"v":1,"harness":"minimal-agent","sessionId":"my '

/** Contents of a user, also JSON and contents that are almost a lock record. */
const USER_TEXTS: Record<string, string | Buffer> = {
  "a record with line breaks and spaces": JSON.stringify(JSON.parse(DEAD_RECORD), null, 2),
  "a record with an extra key": DEAD_RECORD.replace("}\n", ',"note":"mine"}\n'),
  "a record of a different harness": DEAD_RECORD.replace('"minimal-agent"', '"other"'),
  "a record of a different version": DEAD_RECORD.replace('"v":1', '"v":2'),
  "a record with a different key order": DEAD_RECORD.replace(
    '"v":1,"harness":"minimal-agent"',
    '"harness":"minimal-agent","v":1',
  ),
  "a record with a different escape": DEAD_RECORD.replace('"Edit"', '"\\u0045dit"'),
  "a record with a pair of escapes for one character": DEAD_RECORD.replace(
    '"Edit"',
    '"\\ud83d\\ude00"',
  ),
  "a record with a number that is too large": DEAD_RECORD.replace(
    "1778391930000",
    "99999999999999999999999",
  ),
  "a cut record with a zero before the pid": `${CUT}","pid":007`,
  "a cut record with a zero before the start time": NEW_RECORD.replace("1778390000000}\n", "07"),
  "a cut record with an escape that we do not write": `${CUT}\\u0041 notes`,
  "a cut record with the start of an escape that we do not write": `${CUT}\\u00e`,
  "a record after a space": ` ${DEAD_RECORD}`,
  "a record and two line breaks": `${DEAD_RECORD}\n`,
  "a record and a CRLF": DEAD_RECORD.replace("\n", "\r\n"),
  "a record with a byte that is not UTF-8": withBytes(DEAD_RECORD.replace("toolu", "#"), 0xff),
  "a cut record, then bytes that are not UTF-8": withBytes(
    '{"v":1,"harness":"minimal-agent","sessionId":"my #',
    0xff,
    0xfe,
  ),
  "a cut record with a part of a character in it": withBytes(
    '{"v":1,"harness":"minimal-agent","sessionId":"my # notes',
    0xc3,
  ),
  "a part of a character outside a text value": withBytes('{"v"#', 0xc3),
  "normal text": "my notes\n",
  "white space": " \n",
  "a byte order mark": "\uFEFF",
  "NUL bytes": "\0".repeat(64),
  "a JSON object": '{"name":"mine","pid":4}\n',
  "a JSON array": "[1,2,3]",
  "an open brace and more": "{ todo: buy milk",
  "a cut record with other spaces": '{ "v": 1, "harness": "min',
  "a record of a different harness, cut": '{"v":1,"harness":"other","sess',
  "a record with a wrong type": OLD_RECORD.replace("12345", '"12345"'),
  "a record with a missing field": OLD_RECORD.replace('"tool":"Edit",', ""),
  "a cut record and more text": `${OLD_RECORD.slice(0, 60)}\nmy notes`,
  "a record and more text": `${OLD_RECORD}my notes\n`,
}

let dir: string
let file: string
let lockPath: string
let savedConfig: string | undefined
let savedDisabled: string | undefined

restoreLockListeners()

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(join(TMP_ROOT, "file-lock-user-file-"))
  file = join(dir, "notes")
  lockPath = lockPathFor(file)
  savedConfig = process.env.MINIMAL_AGENT_CONFIG
  savedDisabled = process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  process.env.MINIMAL_AGENT_CONFIG = join(dir, "config.jsonc")
  delete process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  _resetFileLockConfigForTests()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (savedConfig === undefined) delete process.env.MINIMAL_AGENT_CONFIG
  else process.env.MINIMAL_AGENT_CONFIG = savedConfig
  if (savedDisabled === undefined) delete process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  else process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED = savedDisabled
  _resetFileLockConfigForTests()
})

function plant(text: string | Buffer, ageMs: number): void {
  writeFileSync(lockPath, text)
  const mtime = new Date(Date.now() - ageMs)
  utimesSync(lockPath, mtime, mtime)
}

/** The exact file: identity, time and bytes. */
function snapshot() {
  const { ino, mtimeNs } = statSync(lockPath, { bigint: true })
  return { ino, mtimeNs, bytes: readFileSync(lockPath, "latin1") }
}

/** Acquire and release. Gives "acquired" or the error, and the number of waits. */
async function tryLock(opts: LockOpts = {}) {
  let waits = 0
  const sleep = async () => {
    waits++
    await Bun.sleep(5)
  }
  try {
    const handle = await acquireLock(
      file,
      { sessionId: "s", tool: "Edit" },
      { timeoutMs: 60, backoffMs: [5], staleAfterMs: STALE_MS, sleep, ...opts },
    )
    handle.release()
    return { outcome: "acquired", message: "", waits }
  } catch (e) {
    return { outcome: (e as Error).name, message: (e as Error).message, waits }
  }
}

describe("a user file with the lock name", () => {
  for (const [what, text] of Object.entries(USER_TEXTS)) {
    for (const [age, ageMs] of Object.entries(AGES)) {
      it(`acquire refuses at once and keeps it: ${what}, ${age}`, async () => {
        plant(text, ageMs)
        const before = snapshot()
        const result = await tryLock()
        expect(existsSync(lockPath)).toBe(true)
        expect(snapshot()).toEqual(before)
        expect(result).toMatchObject({ outcome: "Error", waits: 0 })
        expect(result.message).toContain(lockPath)
        expect(result.message).toContain("not a lock of ours")
        expect(readdirSync(dir)).toEqual(["notes.locked"])
        expect(_queueCountForTests()).toBe(0)
      })
    }
  }

  for (const tool of ["Edit", "Write"]) {
    it(`${tool} fails at once with a clear error, and changes nothing`, async () => {
      writeFileSync(file, "alpha\n")
      plant("my notes\n", AGES.old)
      const before = snapshot()
      const input =
        tool === "Edit"
          ? { file_path: file, old_string: "alpha", new_string: "beta" }
          : { file_path: file, content: "beta\n" }
      const start = performance.now()
      const result = await executeTool(tool, input, { text: TEXT })
      expect(existsSync(lockPath)).toBe(true)
      // The default deadline is 30 s.
      expect(performance.now() - start).toBeLessThan(3_000)
      expect(snapshot()).toEqual(before)
      expect(readFileSync(file, "utf-8")).toBe("alpha\n")
      expect(result.is_error).toBe(true)
      expect(result.content).toStartWith("tool_result.lock_failed ")
      const { detail } = JSON.parse(result.content.slice(result.content.indexOf("{")))
      expect(detail).toContain(lockPath)
      expect(detail).toContain("not a lock of ours")
      expect(detail).toContain("Nothing was changed")
      expect(detail).toMatch(/user must move or rename/)
      expect(detail).not.toMatch(/delete|remove/i)
      if (tool === "Edit") expect(result).toHaveProperty("reason", "lock_error")
    })
  }

  it("the release keeps a user file that took the place of the lock", async () => {
    const handle = await acquireLock(file, { sessionId: "s", tool: "Edit" })
    unlinkSync(lockPath)
    plant("my notes\n", AGES.old)
    expect(handle.stillHeld()).toBe(false)
    handle.release()
    expect(readFileSync(lockPath, "utf-8")).toBe("my notes\n")
  })

  for (const [how, end, code] of [
    ["exit", "process.exit(0)", 0],
    ["SIGTERM", 'process.kill(process.pid, "SIGTERM"); await Bun.sleep(5_000)', 143],
  ] as const) {
    it(`the ${how} cleanup keeps a user file that took the place of the lock`, async () => {
      const script = join(dir, "peer.ts")
      writeFileSync(
        script,
        `import { writeFileSync } from "node:fs"
        import { acquireLock } from ${JSON.stringify(LOCK_LIB)}
        const lock = await acquireLock(${JSON.stringify(file)}, { sessionId: "s", tool: "Edit" })
        writeFileSync(lock.lockPath, "my notes\\n")
        ${end}`,
      )
      const peer = Bun.spawn([process.execPath, script], { stdio: ["ignore", "ignore", "inherit"] })
      expect(await peer.exited).toBe(code)
      expect(readFileSync(lockPath, "utf-8")).toBe("my notes\n")
    }, 15_000)
  }

  it("a user file that is there after a release that could not read our lock stays", async () => {
    const leaked = await acquireLock(file, { sessionId: "s", tool: "Edit" })
    unlinkSync(lockPath)
    // A folder cannot be read as a lock, so the release keeps the token to try again.
    mkdirSync(lockPath)
    leaked.release()
    rmSync(lockPath, { recursive: true })
    plant("my notes\n", AGES.old)
    expect(await tryLock()).toMatchObject({ outcome: "Error", waits: 0 })
    expect(readFileSync(lockPath, "utf-8")).toBe("my notes\n")
  })

  for (const how of ["a new file", "the same file"]) {
    it(`a failed write of the record keeps user text in ${how}`, () => {
      const realWrite = fs.writeFileSync
      let failed = 0
      // Only the create with no hard link writes to a descriptor.
      const spy = spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
        if (typeof target !== "number") return realWrite(target, data, options)
        failed++
        if (how === "a new file") unlinkSync(lockPath)
        realWrite(lockPath, "my notes\n")
        throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" })
      })
      const link = () => {
        throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" })
      }
      try {
        const holder = buildHolder({ sessionId: "s", tool: "Edit", filePath: file })
        const result = tryAcquireOnce(file, holder, { link })
        expect(result).toMatchObject({ ok: false, reason: "io", err: { code: "ENOSPC" } })
      } finally {
        spy.mockRestore()
      }
      expect(failed).toBe(1)
      expect(readFileSync(lockPath, "utf-8")).toBe("my notes\n")
    })
  }

  it("a user file that replaces a stale lock during the examination stays", async () => {
    plant(serializeHolder(buildHolder({ sessionId: "dead", tool: "Edit", filePath: file })), 0)
    const result = await tryLock({
      pidAlive: () => {
        writeFileSync(lockPath, "my notes\n")
        return false
      },
    })
    expect(readFileSync(lockPath, "utf-8")).toBe("my notes\n")
    expect(result.outcome).toBe("Error")
  })
})

describe("a lock name that we cannot read", () => {
  const makers: Record<string, () => void> = {
    "a symlink to a user file": () => {
      writeFileSync(join(dir, "real"), "my notes\n")
      symlinkSync("real", lockPath)
    },
    "a dangling symlink": () => symlinkSync("no-such-file", lockPath),
    "a folder": () => mkdirSync(lockPath),
    "a pipe": () => expect(Bun.spawnSync(["mkfifo", lockPath]).exitCode).toBe(0),
  }
  const NO_READ = "a file with no read permission"
  if (!IS_ROOT) {
    makers[NO_READ] = () => {
      plant("my notes\n", AGES.old)
      chmodSync(lockPath, 0o000)
    }
  }
  for (const [what, make] of Object.entries(makers)) {
    for (const tool of ["Edit", "Write"]) {
      it(`${tool} gives the way out at once, and keeps ${what}`, async () => {
        writeFileSync(file, "alpha\n")
        make()
        const before = lstatSync(lockPath, { bigint: true })
        const input =
          tool === "Edit"
            ? { file_path: file, old_string: "alpha", new_string: "beta" }
            : { file_path: file, content: "beta\n" }
        const result = await executeTool(tool, input, { text: TEXT })
        const { detail } = JSON.parse(result.content.slice(result.content.indexOf("{")))
        expect(detail).toContain(`cannot read the lock file ${lockPath}: `)
        expect(detail).toContain("Nothing was changed")
        if (what === NO_READ) {
          expect(detail).toContain("It can be a lock of another user of this computer")
          expect(detail).toContain(`The user must examine it before ${file} can be edited.`)
          expect(detail).not.toMatch(/move|rename/i)
        } else {
          expect(detail).toContain(`The user must move or rename it before ${file} can be edited.`)
        }
        expect(detail).not.toMatch(/delete|remove/i)
        const after = lstatSync(lockPath, { bigint: true })
        expect([after.ino, after.mode, after.mtimeNs]).toEqual([
          before.ino,
          before.mode,
          before.mtimeNs,
        ])
        expect(readFileSync(file, "utf-8")).toBe("alpha\n")
      })
    }
  }
})

describe("the size limit of a lock file", () => {
  it("a record above the limit is a user file, and one at the limit is a lock", () => {
    // A longer path keeps the form, so only the size makes the difference.
    const withSize = (size: number) =>
      NEW_RECORD.replace("/x", `/${"x".repeat(size - NEW_RECORD.length + 1)}`)
    writeFileSync(lockPath, withSize(MAX_LOCK_BYTES))
    expect(statSync(lockPath).size).toBe(MAX_LOCK_BYTES)
    expect(inspectLockFile(lockPath).kind).toBe("record")
    writeFileSync(lockPath, withSize(MAX_LOCK_BYTES + 1))
    expect(inspectLockFile(lockPath).kind).toBe("foreign")
  })

  it("a large file is refused with no read of it", async () => {
    plant("my notes\n", 0)
    truncateSync(lockPath, 64 * 1024 * 1024) // Sparse: it uses no space on the disk.
    const mtime = new Date(Date.now() - AGES.old)
    utimesSync(lockPath, mtime, mtime)
    const before = statSync(lockPath, { bigint: true })
    const spy = spyOn(fs, "readFileSync")
    let reads: number
    let result: Awaited<ReturnType<typeof tryLock>>
    try {
      result = await tryLock()
      reads = spy.mock.calls.filter(([target]) => typeof target === "number").length
    } finally {
      spy.mockRestore()
    }
    expect(reads).toBe(0)
    expect(result).toMatchObject({ outcome: "Error", waits: 0 })
    expect(result.message).toContain("not a lock of ours")
    const after = statSync(lockPath, { bigint: true })
    expect([after.ino, after.size, after.mtimeNs]).toEqual([
      before.ino,
      before.size,
      before.mtimeNs,
    ])
  })

  it("the record of the longest path is far below the limit", async () => {
    // A control character is 1 byte in the path and 6 bytes in the record.
    let folder = dir
    let longest = ""
    try {
      for (;;) {
        mkdirSync(folder, { recursive: true })
        const path = join(folder, "f")
        const lock = await acquireLock(path, { sessionId: crypto.randomUUID(), tool: "Write" })
        expect(statSync(lock.lockPath).size).toBeLessThan(MAX_LOCK_BYTES / 8)
        lock.release()
        expect(existsSync(lock.lockPath)).toBe(false)
        longest = path
        folder = join(folder, "\u0001".repeat(40))
      }
    } catch (e) {
      expect((e as NodeJS.ErrnoException).code).toBe("ENAMETOOLONG")
    }
    expect(longest.length).toBeGreaterThan(900)
    expect(readLockFile(lockPathFor(longest))).toBeNull()
  })
})

describe("an empty file with the lock name", () => {
  for (const tool of ["Edit", "Write"]) {
    for (const [age, ageMs] of Object.entries({
      old: AGES.old,
      "one year old": AGES["one year old"],
    })) {
      it(`${tool} fails at once and keeps it: ${age}`, async () => {
        writeFileSync(file, "alpha\n")
        plant("", ageMs)
        const before = snapshot()
        const input =
          tool === "Edit"
            ? { file_path: file, old_string: "alpha", new_string: "beta" }
            : { file_path: file, content: "beta\n" }
        const start = performance.now()
        const result = await executeTool(tool, input, { text: TEXT })
        expect(existsSync(lockPath)).toBe(true)
        expect(performance.now() - start).toBeLessThan(3_000)
        expect(snapshot()).toEqual(before)
        expect(readFileSync(file, "utf-8")).toBe("alpha\n")
        expect(result.content).toStartWith("tool_result.lock_failed ")
        if (tool === "Edit") expect(result).toHaveProperty("reason", "lock_error")
        const { detail } = JSON.parse(result.content.slice(result.content.indexOf("{")))
        expect(detail).toContain(`${lockPath} is empty`)
        expect(detail).toContain("Nothing was changed")
        expect(detail).toContain("The user can remove it or run `LockStatus clear` for this file.")
      })
    }
  }

  it("the wait ends with the same error when the file gets older than the limit", async () => {
    plant("", 0)
    const result = await tryLock({ staleAfterMs: 30, timeoutMs: 5_000 })
    expect(result.outcome).toBe("Error")
    expect(result.waits).toBeGreaterThan(0)
    expect(result.message).toContain("is empty")
    expect(existsSync(lockPath)).toBe(true)
  })
})

describe("a file that is a lock", () => {
  it("each cut start of a record is incomplete, and a changed one is not", () => {
    for (const record of [OLD_RECORD, NEW_RECORD, NULL_START_RECORD]) {
      // A write can stop between any two bytes, also inside one character.
      const bytes = Buffer.from(record)
      for (let end = 0; end < bytes.length - 1; end++) {
        writeFileSync(lockPath, bytes.subarray(0, end))
        expect(`${end} ${inspectLockFile(lockPath).kind}`).toBe(`${end} incomplete`)
        writeFileSync(lockPath, Buffer.concat([bytes.subarray(0, end), Buffer.from("\n")]))
        expect(`${end} ${inspectLockFile(lockPath).kind}`).toBe(`${end} foreign`)
      }
      for (const end of [bytes.length - 1, bytes.length]) {
        writeFileSync(lockPath, bytes.subarray(0, end))
        expect(inspectLockFile(lockPath).kind).toBe("record")
      }
    }
  })

  for (const [what, text, shown] of [
    ["an empty file", "", "is empty"],
    ["a cut record", '{"v":1,"ha', "has only the start of a lock record"],
  ] as const) {
    it(`${what} counts as held when it is new, and the timeout says what it is`, async () => {
      plant(text, 0)
      const result = await tryLock()
      expect(result.outcome).toBe("LockTimeoutError")
      expect(result.waits).toBeGreaterThan(0)
      expect(readFileSync(lockPath, "utf-8")).toBe(text)
      expect(result.message).toContain(`the lock file ${lockPath} ${shown}`)
      expect(result.message).toContain(
        "the user can remove it or run `LockStatus clear` for this file",
      )
      expect(result.message).not.toContain("unreadable")
    })
  }

  it("a cut record is removed when it is older than the limit", async () => {
    for (const text of ["{", '{"v":1,"ha', withBytes(`${NEW_RECORD.slice(0, 46)}#`, 0xf0, 0x9f)]) {
      plant(text, AGES.old)
      expect((await tryLock()).outcome).toBe("acquired")
      expect(existsSync(lockPath)).toBe(false)
    }
  })

  it("a record of a dead owner with U+FFFD in its path is removed", async () => {
    expect(DEAD_RECORD).toContain("\uFFFD")
    plant(DEAD_RECORD, 0)
    expect((await tryLock()).outcome).toBe("acquired")
    expect(existsSync(lockPath)).toBe(false)
  })

  it("a holder that is not in our form gets no lock, because we could not release it", () => {
    const holder = buildHolder({ sessionId: "s", tool: "Edit", filePath: file })
    for (const wrong of [{ harness: "other" }, { v: 2 }, { acquiredAtMs: 1.5 }, { note: "x" }]) {
      expect(tryAcquireOnce(file, { ...holder, ...wrong })).toMatchObject({
        ok: false,
        reason: "io",
      })
      expect(readdirSync(dir)).toEqual([])
    }
  })

  it("an old record with no token stays a lock: held, then removed when its owner is dead", async () => {
    const record = OLD_RECORD.replace("devbox.local", hostname()).replace(
      "1778391930000",
      String(Date.now()),
    )
    plant(record, 0)
    expect((await tryLock({ pidAlive: () => true })).outcome).toBe("LockTimeoutError")
    expect(readFileSync(lockPath, "utf-8")).toBe(record)
    expect((await tryLock({ pidAlive: () => false })).outcome).toBe("acquired")
    expect(existsSync(lockPath)).toBe(false)
  })
})
