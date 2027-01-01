/**
 * Ownership and exclusion tests for the file lock of Edit and Write.
 *
 * Each test states the correct behavior. The number in a `describe` title is
 * the number of the defect that the group shows. The "control" tests hold
 * before and after a change of the lock.
 *
 * A second process is a small script that the test writes to its own folder.
 * The fixtures are in the ignored `tmp/` folder of core.
 */

import * as fs from "node:fs"
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import {
  acquireLock,
  buildHolder,
  inspectLockFile,
  LockAbortedError,
  type LockHolder,
  type LockOpts,
  LockTimeoutError,
  lockPathFor,
  parseHolder,
  readLockFile,
  serializeHolder,
  tryAcquireOnce,
} from "../infra/file-lock.ts"
import { runInSessionScope, type SessionScope } from "../infra/session-scope.ts"
import { getSessionId } from "../session/session-id.ts"
import { restoreLockListeners } from "../test-utils/lock-listeners.ts"

import {
  _resetFileLockConfigForTests,
  type FileLockGuard,
  type FileLockToolResult,
  withFileLock,
} from "./file-lock.ts"

const TMP_ROOT = join(import.meta.dir, "../../tmp")
const LOCK_LIB = join(import.meta.dir, "../infra/file-lock.ts")
const LOCK_TOOL = join(import.meta.dir, "file-lock.ts")
const HOUR_MS = 60 * 60_000
/** File modes do not stop root, so the permission tests have no meaning there. */
const IS_ROOT = process.getuid?.() === 0

/** Shows the kind and the detail, so that a test can read the cause of an error. */
const TEXT: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind} ${JSON.stringify(facts)}`,
}

let dir: string
let file: string
let lockPath: string
let savedConfig: string | undefined
let savedDisabled: string | undefined

restoreLockListeners()

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(join(TMP_ROOT, "file-lock-ownership-"))
  file = join(dir, "target.txt")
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

/** Give the lock of `withFileLock` a short deadline. */
function setLockTimeout(timeoutMs: number): void {
  writeFileSync(
    join(dir, "config.jsonc"),
    JSON.stringify({ plugins: { "file-lock": { enabled: true, timeoutMs } } }),
  )
  _resetFileLockConfigForTests()
}

/** Create the lock file as a peer does, with `content` as its bytes at this time. */
function peerCreatesLock(content: string): void {
  const fd = openSync(lockPath, "wx")
  if (content) writeFileSync(fd, content)
  closeSync(fd)
}

/** Try to acquire. Give "acquired" or the name of the error. */
async function outcomeOfAcquire(opts: LockOpts = {}): Promise<string> {
  try {
    const handle = await acquireLock(
      file,
      { sessionId: "second", tool: "Edit" },
      { timeoutMs: 100, backoffMs: [10], ...opts },
    )
    handle.release()
    return "acquired"
  } catch (e) {
    return (e as Error).name
  }
}

/** Write `source` to the test folder and start it as a second process. */
function spawnScript(source: string) {
  const script = join(dir, "peer.ts")
  writeFileSync(script, source)
  return Bun.spawn([process.execPath, script], {
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  })
}

describe("1. a lock file with no complete record", () => {
  it("counts as held when it is fresh and empty", async () => {
    peerCreatesLock("")
    expect(await outcomeOfAcquire()).toBe("LockTimeoutError")
    expect(existsSync(lockPath)).toBe(true)
  })

  it("counts as held when it is fresh and holds a partial record", async () => {
    const partial = serializeHolder(
      buildHolder({ sessionId: "peer", tool: "Edit", filePath: file }),
    ).slice(0, 40)
    peerCreatesLock(partial)
    expect(await outcomeOfAcquire()).toBe("LockTimeoutError")
    expect(readFileSync(lockPath, "utf-8")).toBe(partial)
  })

  it("makes the acquirer wait until the peer releases it", async () => {
    peerCreatesLock("")
    let waits = 0
    const outcome = await outcomeOfAcquire({
      timeoutMs: 5_000,
      sleep: async () => {
        if (++waits === 2) unlinkSync(lockPath)
      },
    })
    expect({ outcome, waits }).toEqual({ outcome: "acquired", waits: 2 })
  })

  it("control: is recovered when it is cut and older than the stale limit", async () => {
    peerCreatesLock('{"v":1,')
    const old = new Date(Date.now() - HOUR_MS)
    utimesSync(lockPath, old, old)
    expect(await outcomeOfAcquire({ staleAfterMs: 60_000 })).toBe("acquired")
  })
})

describe("2. the lock file is visible only with a complete record", () => {
  it("does not exist while its record is not serialized yet", () => {
    // `toJSON` runs in the acquire, at the moment that the record becomes text.
    let seen = "toJSON did not run"
    const plain = buildHolder({ sessionId: "s", tool: "Edit", filePath: file })
    const holder = {
      ...plain,
      toJSON(): LockHolder {
        seen = existsSync(lockPath)
          ? `file: ${JSON.stringify(readFileSync(lockPath, "utf-8"))}`
          : "no file"
        return plain
      },
    }
    const result = tryAcquireOnce(file, holder)
    expect(result.ok).toBe(true)
    expect(readLockFile(lockPath)?.sessionId).toBe("s")
    expect(seen).toBe("no file")
  })

  it("never shows an empty or partial record to a second process", async () => {
    const peer = spawnScript(`
      import { acquireLock } from ${JSON.stringify(LOCK_LIB)}
      const end = Date.now() + 3000
      while (Date.now() < end) {
        const h = await acquireLock(${JSON.stringify(file)}, { sessionId: "peer", tool: "Edit" })
        h.release()
      }
    `)
    let running = true
    void peer.exited.then(() => {
      running = false
    })
    let complete = 0
    let incomplete = 0
    while (running) {
      for (let i = 0; i < 200; i++) {
        let text: string
        try {
          text = readFileSync(lockPath, "utf-8")
        } catch {
          continue // The peer does not hold the lock now.
        }
        if (parseHolder(text) === null) incomplete++
        else complete++
      }
      await Bun.sleep(0)
    }
    expect(await peer.exited).toBe(0)
    expect(complete).toBeGreaterThan(0)
    expect(incomplete, `${incomplete} incomplete and ${complete} complete reads`).toBe(0)
  }, 15_000)
})

describe("3. release removes only its own lock", () => {
  /** A acquires. Then `next` replaces the lock file, and A releases. */
  async function releaseAfterReplace(next: (a: LockHolder) => string): Promise<string> {
    const a = await acquireLock(file, { sessionId: "same", tool: "Edit", callId: "call-a" })
    unlinkSync(lockPath)
    const content = next(a.holder)
    peerCreatesLock(content)
    a.release()
    expect(existsSync(lockPath) ? readFileSync(lockPath, "utf-8") : "removed").toBe(content)
    return content
  }

  it("control: keeps the lock of a different session", async () => {
    await releaseAfterReplace(() =>
      serializeHolder(buildHolder({ sessionId: "other", tool: "Edit", filePath: file })),
    )
  })

  it("control: keeps a later lock of the same session and pid", async () => {
    await releaseAfterReplace((a) =>
      serializeHolder(
        buildHolder({
          sessionId: "same",
          tool: "Edit",
          filePath: file,
          now: () => a.acquiredAtMs + 1,
        }),
      ),
    )
  })

  it("keeps a lock of the same session and pid from the same millisecond", async () => {
    await releaseAfterReplace((a) =>
      serializeHolder(
        buildHolder({
          sessionId: "same",
          tool: "Edit",
          filePath: file,
          callId: "call-b",
          now: () => a.acquiredAtMs,
        }),
      ),
    )
  })

  it("keeps a new lock that has no record yet", async () => {
    await releaseAfterReplace(() => "")
  })
})

describe("4. two operations of one session in one process", () => {
  it("run the locked section one after the other", async () => {
    const events: string[] = []
    const gate = Promise.withResolvers<void>()
    const aEntered = Promise.withResolvers<void>()
    const bEntered = Promise.withResolvers<void>()
    const input = { file_path: file }
    const a = withFileLock("Edit", input, { text: TEXT }, async () => {
      events.push("A in")
      aEntered.resolve()
      await gate.promise
      events.push("A out")
      return { content: "a" }
    })
    await aEntered.promise
    const b = withFileLock("Edit", input, { text: TEXT }, async () => {
      events.push("B in")
      bEntered.resolve()
      return { content: "b" }
    })
    // B gets time to enter while A is inside. A correct lock uses all of this time.
    await Promise.race([bEntered.promise, Bun.sleep(200)])
    gate.resolve()
    expect(await Promise.all([a, b])).toEqual([{ content: "a" }, { content: "b" }])
    expect(events).toEqual(["A in", "A out", "B in"])
    expect(existsSync(lockPath)).toBe(false)
  })
})

describe("the guard of the locked section", () => {
  /** Run a section, and collect what the guard says before and after `change`. */
  async function guardAround(change: () => void): Promise<boolean[]> {
    const seen: boolean[] = []
    await withFileLock("Edit", { file_path: file }, { text: TEXT }, async (lock) => {
      seen.push(lock.stillHeld())
      change()
      seen.push(lock.stillHeld())
      return { content: "ok" }
    })
    return seen
  }

  it("stays true while the lock is ours, and the calls change nothing", async () => {
    let before = ""
    const seen = await guardAround(() => {
      before = readFileSync(lockPath, "utf-8")
    })
    expect(seen).toEqual([true, true])
    expect(before).toContain('"token"')
  })

  it("turns false when the lock is removed, and does not make it again", async () => {
    expect(await guardAround(() => unlinkSync(lockPath))).toEqual([true, false])
    expect(existsSync(lockPath)).toBe(false)
  })

  it("turns false when a peer replaces the lock, and the release keeps that lock", async () => {
    const peer = serializeHolder(buildHolder({ sessionId: "peer", tool: "Edit", filePath: file }))
    const seen = await guardAround(() => {
      unlinkSync(lockPath)
      peerCreatesLock(peer)
    })
    expect(seen).toEqual([true, false])
    expect(readFileSync(lockPath, "utf-8")).toBe(peer)
  })

  it("is false when the lock has no complete record or cannot be read", async () => {
    expect(await guardAround(() => writeFileSync(lockPath, ""))).toEqual([true, false])
    rmSync(lockPath)
    const seen = await guardAround(() => {
      unlinkSync(lockPath)
      mkdirSync(lockPath)
    })
    expect(seen).toEqual([true, false])
  })

  it("is false after the release", async () => {
    let guard: FileLockGuard | undefined
    await withFileLock("Edit", { file_path: file }, { text: TEXT }, async (lock) => {
      guard = lock
      return { content: "ok" }
    })
    expect(guard?.stillHeld()).toBe(false)
  })

  it("is true with no lock and no queue when the lock is disabled", async () => {
    process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED = "1"
    _resetFileLockConfigForTests()
    const input = { file_path: file }
    const result = await withFileLock("Edit", input, { text: TEXT }, async (outer) =>
      // A nested call would wait for itself if there was a queue.
      withFileLock("Edit", input, { text: TEXT }, async (inner) => ({
        content: `${outer.stillHeld()} ${inner.stillHeld()} ${existsSync(lockPath)}`,
      })),
    )
    expect(result).toEqual({ content: "true true false" })
  })
})

describe("the session id in the lock record", () => {
  /** The session id in the lock record of one locked section. */
  async function sidInLock(name: string): Promise<string | undefined> {
    const target = join(dir, name)
    let sid: string | undefined
    await withFileLock("Edit", { file_path: target }, { text: TEXT }, async () => {
      await Bun.sleep(5) // The sections of two sessions overlap.
      sid = readLockFile(lockPathFor(target))?.sessionId
      return { content: "ok" }
    })
    return sid
  }
  /** The lock reads only the id of the scope. */
  const scopeOf = (sid: string) => ({ sid }) as SessionScope

  it("is the id of the session scope, also for two sessions at the same time", async () => {
    const sids = await Promise.all([
      runInSessionScope(scopeOf("web-one"), () => sidInLock("one.txt")),
      runInSessionScope(scopeOf("web-two"), () => sidInLock("two.txt")),
    ])
    expect(sids).toEqual(["web-one", "web-two"])
  })

  it("is the process session id with no scope", async () => {
    expect(await sidInLock("none.txt")).toBe(getSessionId())
  })
})

describe("the four error results", () => {
  const kindOf = (r: FileLockToolResult) => r.content.split(" ")[0]
  const section = async (): Promise<FileLockToolResult> => ({ content: "ran" })

  it("are different for a timeout, an abort, and a lock error", async () => {
    setLockTimeout(50)
    const input = { file_path: file }
    peerCreatesLock("")
    const timeout = await withFileLock("Edit", input, { text: TEXT }, section)
    expect(kindOf(timeout)).toBe("tool_result.lock_timeout")

    const signal = AbortSignal.timeout(10)
    const aborted = await withFileLock("Edit", input, { text: TEXT, signal }, section)
    expect(kindOf(aborted)).toBe("tool_result.aborted")
    expect(aborted._aborted).toBe(true)

    rmSync(lockPath)
    mkdirSync(lockPath)
    const failed = await withFileLock("Edit", input, { text: TEXT }, section)
    expect(kindOf(failed)).toBe("tool_result.lock_failed")
  })

  for (const tool of ["Edit", "Write"]) {
    it(`${tool}: an error of the section is an error of the tool, not of the lock`, async () => {
      // An error of a nested lock is also an error of this section.
      for (const error of [new Error("section failed"), new LockAbortedError("other.txt")]) {
        const result = await withFileLock(tool, { file_path: file }, { text: TEXT }, async () => {
          throw error
        })
        expect(result).toEqual({
          content: `tool_text.${tool}.error ${JSON.stringify({ detail: error.message })}`,
          is_error: true,
        })
        expect(existsSync(lockPath)).toBe(false)
      }
    })
  }
})

describe("inspectLockFile", () => {
  it("tells apart missing, record, and incomplete", () => {
    const lockPath = join(dir, "x.locked")
    expect(inspectLockFile(lockPath).kind).toBe("missing")
    writeFileSync(lockPath, "")
    expect(inspectLockFile(lockPath).kind).toBe("incomplete")
    writeFileSync(lockPath, '{"v":1')
    expect(inspectLockFile(lockPath).kind).toBe("incomplete")
    writeFileSync(
      lockPath,
      serializeHolder(buildHolder({ sessionId: "s", tool: "Edit", filePath: "/x" })),
    )
    expect(inspectLockFile(lockPath).kind).toBe("record")
  })

  it("reports a lock path that is not a file as unreadable", () => {
    const lockPath = join(dir, "x.locked")
    mkdirSync(lockPath)
    expect(inspectLockFile(lockPath).kind).toBe("unreadable")
    expect(readLockFile(lockPath)).toBeNull()
  })
})

describe("publish without hard links", () => {
  const failLink = (code: string) => () => {
    throw Object.assign(new Error(`${code}: injected`), { code })
  }
  const holderOf = (file: string) => buildHolder({ sessionId: "s", tool: "Edit", filePath: file })

  for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
    it(`${code}: uses the exclusive create and leaves no temp file`, async () => {
      const file = join(dir, "n.txt")
      const handle = await acquireLock(
        file,
        { sessionId: "s", tool: "Edit" },
        { link: failLink(code) },
      )
      expect(handle.stillHeld()).toBe(true)
      expect(readdirSync(dir)).toEqual(["n.txt.locked"])
      expect(tryAcquireOnce(file, holderOf(file), { link: failLink(code) })).toMatchObject({
        ok: false,
        reason: "exists",
      })
      handle.release()
      expect(readdirSync(dir)).toEqual([])
    })
  }

  it("does not use the fallback for a different link error", () => {
    const file = join(dir, "n.txt")
    const result = tryAcquireOnce(file, holderOf(file), { link: failLink("EIO") })
    expect(result).toMatchObject({ ok: false, reason: "io", err: { code: "EIO" } })
    expect(readdirSync(dir)).toEqual([])
  })

  it.skipIf(IS_ROOT)("gives a clear error when EPERM is a real permission error", () => {
    const file = join(dir, "n.txt")
    const result = tryAcquireOnce(file, holderOf(file), {
      link: () => {
        chmodSync(dir, 0o555)
        return failLink("EPERM")()
      },
    })
    chmodSync(dir, 0o755)
    if (result.ok || result.reason !== "io") throw new Error("expected an io error")
    expect(result.err.message).toContain("EACCES")
    expect(result.err.message).toContain(lockPathFor(file))
  })

  it("leaves no partial lock when the write of the record fails", () => {
    const realWrite = fs.writeFileSync
    let failed = 0
    // Only the exclusive create writes to a descriptor.
    const spy = spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
      if (typeof target !== "number") return realWrite(target, data, options)
      failed++
      realWrite(target, String(data).slice(0, 20))
      throw Object.assign(new Error("ENOSPC: injected"), { code: "ENOSPC" })
    })
    try {
      const result = tryAcquireOnce(file, holderOf(file), { link: failLink("EPERM") })
      expect(result).toMatchObject({ ok: false, reason: "io", err: { code: "ENOSPC" } })
    } finally {
      spy.mockRestore()
    }
    expect(failed).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })

  it("locks a file whose lock name fits but whose temp name is too long", async () => {
    const file = join(dir, "n".repeat(248))
    const handle = await acquireLock(file, { sessionId: "s", tool: "Edit" })
    expect(handle.stillHeld()).toBe(true)
    handle.release()
    expect(readdirSync(dir)).toEqual([])
  })
})

describe("a link call that reports an error", () => {
  const CODES = ["EEXIST", "EIO", "EPERM"]
  const id = { sessionId: "s", tool: "Edit" }
  /** A link that does `act` on the lock name, and then reports `code`. */
  const linkThen = (code: string, act: (from: string, to: string) => void) => {
    return (from: string, to: string) => {
      act(from, to)
      throw Object.assign(new Error(`${code}: injected`), { code })
    }
  }
  /** Acquire with that link. Give the handle, or the name or code of the error. */
  async function acquireWith(link: LockOpts["link"]) {
    const opts = { link, timeoutMs: 40, backoffMs: [10] }
    return acquireLock(file, id, opts).catch((e) => (e.code ?? e.name) as string)
  }
  const refusal = (code: string) => (code === "EIO" ? "EIO" : "LockTimeoutError")

  for (const code of CODES) {
    it(`${code}: owns the lock that the link made`, async () => {
      const handle = await acquireWith(linkThen(code, linkSync))
      if (typeof handle === "string") throw new Error(`not acquired: ${handle}`)
      expect(handle.stillHeld()).toBe(true)
      expect(readdirSync(dir)).toEqual(["target.txt.locked"])
      handle.release()
      expect(readdirSync(dir)).toEqual([])
    })

    it(`${code}: does not claim or remove the lock of a peer`, async () => {
      const peer = serializeHolder(buildHolder({ sessionId: "peer", tool: "Edit", filePath: file }))
      const link = linkThen(code, () => {
        if (!existsSync(lockPath)) peerCreatesLock(peer)
      })
      expect(await acquireWith(link)).toBe(refusal(code))
      expect(readFileSync(lockPath, "utf-8")).toBe(peer)
      expect(readdirSync(dir)).toEqual(["target.txt.locked"])
    })

    it(`${code}: does not claim or remove a different file with our token`, async () => {
      let copied = ""
      const link = linkThen(code, (from, to) => {
        if (existsSync(to)) return
        copyFileSync(from, to)
        copied = readFileSync(to, "utf-8")
      })
      expect(await acquireWith(link)).toBe(refusal(code))
      expect(copied).toContain('"token"')
      expect(readFileSync(lockPath, "utf-8")).toBe(copied)
    })
  }

  it("does not claim the lock when the temp file is gone", async () => {
    const link = linkThen("EIO", (from, to) => {
      linkSync(from, to)
      unlinkSync(from)
    })
    expect(await acquireWith(link)).toBe("EIO")
    expect(existsSync(lockPath)).toBe(true)
  })
})

describe("the parent link changes while the lock is held", () => {
  const id = { sessionId: "s", tool: "Edit" }
  let given: string

  beforeEach(() => {
    for (const name of ["a", "b"]) mkdirSync(join(dir, name))
    symlinkSync("a", join(dir, "link"))
    given = join(dir, "link", "f.txt")
  })

  function pointLinkToB(): void {
    unlinkSync(join(dir, "link"))
    symlinkSync("b", join(dir, "link"))
  }

  it("removes our lock in the old folder and keeps a lock in the new one", async () => {
    const handle = await acquireLock(given, id)
    expect(handle.lockPath).toBe(lockPathFor(given))
    expect(readdirSync(join(dir, "a"))).toEqual(["f.txt.locked"])
    pointLinkToB()
    const peer = serializeHolder(buildHolder({ sessionId: "peer", tool: "Edit", filePath: given }))
    writeFileSync(lockPathFor(given), peer)
    expect(handle.stillHeld()).toBe(false)
    handle.release()
    expect(readdirSync(join(dir, "a"))).toEqual([])
    expect(readFileSync(join(dir, "b/f.txt.locked"), "utf-8")).toBe(peer)
  })

  it.skipIf(IS_ROOT)("recovers our lock in the old folder when the release failed", async () => {
    const handle = await acquireLock(given, id)
    pointLinkToB()
    chmodSync(join(dir, "a"), 0o555)
    handle.release()
    chmodSync(join(dir, "a"), 0o755)
    expect(readdirSync(join(dir, "a"))).toEqual(["f.txt.locked"])
    const next = await acquireLock(join(dir, "a/f.txt"), id, { timeoutMs: 1_000 })
    expect(next.stillHeld()).toBe(true)
    next.release()
  })
})

describe("a lock of our own that we could not remove", () => {
  it("is recovered when it was unreadable at the release", async () => {
    const id = { sessionId: "s", tool: "Edit" }
    const leaked = await acquireLock(file, id)
    // A folder at the lock path cannot be read as a file, also not by root.
    renameSync(lockPath, join(dir, "aside"))
    mkdirSync(lockPath)
    leaked.release()
    rmSync(lockPath, { recursive: true })
    renameSync(join(dir, "aside"), lockPath)
    expect(readLockFile(lockPath)?.token).toBe(leaked.holder.token)
    const next = await acquireLock(file, id, { timeoutMs: 1_000 })
    expect(next.stillHeld()).toBe(true)
    next.release()
  })

  it.skipIf(IS_ROOT)("is recovered by a later acquire in this process", async () => {
    const file = join(dir, "leak.txt")
    const leaked = await acquireLock(file, { sessionId: "s", tool: "Edit" })
    chmodSync(dir, 0o555)
    leaked.release()
    chmodSync(dir, 0o755)
    expect(readLockFile(leaked.lockPath)?.token).toBe(leaked.holder.token)
    expect(leaked.stillHeld()).toBe(false)
    const next = await acquireLock(file, { sessionId: "s", tool: "Edit" }, { timeoutMs: 1_000 })
    expect(next.stillHeld()).toBe(true)
    next.release()
    expect(existsSync(next.lockPath)).toBe(false)
  })

  it("control: our pid with an unknown token is not an orphan", async () => {
    const file = join(dir, "leak.txt")
    const planted = buildHolder({ sessionId: "s", tool: "Edit", filePath: file })
    writeFileSync(lockPathFor(file), serializeHolder(planted))
    const err = await acquireLock(
      file,
      { sessionId: "s", tool: "Edit" },
      { timeoutMs: 40, backoffMs: [10] },
    ).catch((e) => e)
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect(readLockFile(lockPathFor(file))?.token).toBe(planted.token)
  })
})

describe("5. controls", () => {
  it("control: holds the lock in the section and releases it after", async () => {
    let inside: LockHolder | null = null
    const result = await withFileLock("Edit", { file_path: file }, { text: TEXT }, async () => {
      inside = readLockFile(lockPath)
      return { content: "ok" }
    })
    expect(result).toEqual({ content: "ok" })
    expect(inside).toMatchObject({ pid: process.pid, tool: "Edit", filePath: file })
    expect(existsSync(lockPath)).toBe(false)
  })

  it("control: recovers the lock of a process that was killed", async () => {
    const peer = spawnScript(`
      import { acquireLock } from ${JSON.stringify(LOCK_LIB)}
      await acquireLock(${JSON.stringify(file)}, { sessionId: "killed", tool: "Edit" })
      process.kill(process.pid, "SIGKILL")
    `)
    await peer.exited
    expect(readLockFile(lockPath)).toMatchObject({ sessionId: "killed", pid: peer.pid })
    expect(await outcomeOfAcquire()).toBe("acquired")
  }, 15_000)

  it("recovers the old lock of a killed process that its parent did not reap", async () => {
    const script = join(dir, "zombie.ts")
    writeFileSync(
      script,
      `import { acquireLock } from ${JSON.stringify(LOCK_LIB)}
      await acquireLock(${JSON.stringify(file)}, { sessionId: "zombie", tool: "Edit" })
      process.kill(process.pid, "SIGKILL")`,
    )
    // The shell becomes `sleep`, which never reaps its child.
    const parent = Bun.spawn(["sh", "-c", '"$0" "$1" & exec sleep 30', process.execPath, script], {
      env: { ...process.env },
      stdio: ["ignore", "ignore", "inherit"],
    })
    try {
      const stateOf = (pid: number) =>
        Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString()
      const end = Date.now() + 10_000
      let pid = 0
      while (Date.now() < end && !(pid && stateOf(pid).startsWith("Z"))) {
        await Bun.sleep(20)
        pid = readLockFile(lockPath)?.pid ?? 0
      }
      expect(stateOf(pid)).toStartWith("Z")
      expect(await outcomeOfAcquire()).toBe("LockTimeoutError") // Not past the age limit.
      expect(await outcomeOfAcquire({ staleAfterMs: 1, timeoutMs: 2_000 })).toBe("acquired")
    } finally {
      parent.kill("SIGKILL")
      await parent.exited
    }
  }, 20_000)

  it("control: releases the lock when the section throws", async () => {
    const result = await withFileLock("Edit", { file_path: file }, { text: TEXT }, async () => {
      expect(existsSync(lockPath)).toBe(true)
      throw new Error("section failed")
    })
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("section failed")
    expect(existsSync(lockPath)).toBe(false)
    expect(await outcomeOfAcquire()).toBe("acquired")
  })
})

describe.skipIf(IS_ROOT)("6. a file system error on the lock", () => {
  it("control: gives an error and no section when the lock cannot be created", async () => {
    let ran = false
    chmodSync(dir, 0o555)
    try {
      const result = await withFileLock(
        "Edit",
        { file_path: file },
        { text: TEXT },
        async (): Promise<FileLockToolResult> => {
          ran = true
          return { content: "ok" }
        },
      )
      expect(ran).toBe(false)
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("EACCES")
      expect(result.content).toContain(lockPath)
    } finally {
      chmodSync(dir, 0o755)
    }
  })

  it("gives an error and no section when the lock of a peer cannot be read", async () => {
    setLockTimeout(100)
    let ran = false
    peerCreatesLock(
      serializeHolder(buildHolder({ sessionId: "peer", tool: "Edit", filePath: file })),
    )
    chmodSync(lockPath, 0o000)
    const result = await withFileLock(
      "Edit",
      { file_path: file },
      { text: TEXT },
      async (): Promise<FileLockToolResult> => {
        ran = true
        return { content: "ok" }
      },
    )
    expect({ ran, isError: result.is_error === true }).toEqual({ ran: false, isError: true })
    expect(existsSync(lockPath)).toBe(true)
  })

  it("gives an error when an old broken lock cannot be removed", async () => {
    // A second process, because an endless loop in the acquire also blocks this test.
    setLockTimeout(100)
    const locked = join(dir, "read-only")
    mkdirSync(locked)
    const target = join(locked, "target.txt")
    writeFileSync(lockPathFor(target), '{"v":1,')
    const old = new Date(Date.now() - HOUR_MS)
    utimesSync(lockPathFor(target), old, old)
    chmodSync(locked, 0o555)
    try {
      const peer = spawnScript(`
        import { writeSync } from "node:fs"
        import { withFileLock } from ${JSON.stringify(LOCK_TOOL)}
        writeSync(1, "started ")
        const r = await withFileLock("Edit", { file_path: ${JSON.stringify(target)} }, {}, async () => ({ content: "ran" }))
        writeSync(1, r.is_error ? "error" : "section ran")
      `)
      const timer = setTimeout(() => peer.kill("SIGKILL"), 4_000)
      const output = await new Response(peer.stdout).text()
      clearTimeout(timer)
      expect(output).toBe("started error")
    } finally {
      chmodSync(locked, 0o755)
    }
  }, 15_000)
})
