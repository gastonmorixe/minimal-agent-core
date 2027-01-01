/**
 * Integration test: `executeTool` with file-lock wiring.
 *
 * Asserts the Edit/Write paths actually:
 *   1. acquire a lock around the read-modify-write,
 *   2. release the lock so the post-state directory is clean,
 *   3. surface a useful error when the lock is held by someone else,
 *   4. obey the env opt-out (`MINIMAL_AGENT_FILE_LOCK_DISABLED=1`),
 *   5. obey the config opt-out (`plugins["file-lock"].enabled = false`).
 *
 * The lock-library tests in `src/file-lock.test.ts` cover the protocol in
 * isolation; this file covers the integration seam in `tools.ts`, and the
 * waits of the lock library that involve its queue, its deadline, and links.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import {
  _queueCountForTests,
  acquireLock,
  buildHolder,
  isStaleLock,
  LockAbortedError,
  LockTimeoutError,
  lockPathFor,
  readLockFile,
  _resetForTests as resetLockLib,
  serializeHolder,
  tryAcquireOnce,
} from "../infra/file-lock.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"
import { restoreLockListeners } from "../test-utils/lock-listeners.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { type FileLockToolResult, withFileLock } from "./file-lock.ts"
import {
  _resetFileLockConfigForTests,
  executeTool as rawExecuteTool,
  type ToolExecOpts,
} from "./tools.ts"

// Text from the real text plugins, not a core fallback.
const TEXT = textFixturesPresent() ? fixtureSyntheticTextResolver() : undefined
/** `executeTool` with the fixture text resolver (an explicit `opts.text` wins). */
const executeTool = (name: string, input: Record<string, unknown>, opts: ToolExecOpts = {}) =>
  rawExecuteTool(name, input, { text: TEXT, ...opts })

let dir: string
let savedConfigEnv: string | undefined
let savedDisabledEnv: string | undefined
let configPath: string

restoreLockListeners()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tools-flock-"))
  configPath = join(dir, "config.jsonc")
  savedConfigEnv = process.env.MINIMAL_AGENT_CONFIG
  savedDisabledEnv = process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  // Use MINIMAL_AGENT_CONFIG (not HOME) : `os.homedir()` reads from getpwuid
  // on macOS, not $HOME, so HOME-override would leak to the real
  // ~/.minimal-agent/config.jsonc.
  process.env.MINIMAL_AGENT_CONFIG = configPath
  delete process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  _resetFileLockConfigForTests()
  resetLockLib()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (savedConfigEnv === undefined) delete process.env.MINIMAL_AGENT_CONFIG
  else process.env.MINIMAL_AGENT_CONFIG = savedConfigEnv
  if (savedDisabledEnv === undefined) delete process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED
  else process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED = savedDisabledEnv
  _resetFileLockConfigForTests()
  resetLockLib()
})

describe.skipIf(!textFixturesPresent())("Edit + file-lock wiring", () => {
  it("Edit succeeds and leaves no .locked sibling behind", async () => {
    const file = join(dir, "edit-ok.txt")
    writeFileSync(file, "alpha\n")
    const r = await executeTool("Edit", {
      file_path: file,
      old_string: "alpha",
      new_string: "ALPHA",
    })
    expect(r.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("ALPHA\n")
    expect(existsSync(lockPathFor(file))).toBe(false)
  })

  it("Edit returns is_error with holder details when another process holds the lock", async () => {
    const file = join(dir, "edit-locked.txt")
    writeFileSync(file, "alpha\n")
    // Pre-write a lock file claiming a live PID on our host. Edit should
    // time out fast (we set a tiny timeout via a fake config).
    writeConfig({
      plugins: {
        "file-lock": {
          enabled: true,
          timeoutMs: 80,
          staleAfterMs: 60_000_000, // never break by time
        },
      },
    })
    const otherHolder = buildHolder({
      sessionId: "peer-session",
      tool: "Edit",
      filePath: file,
    })
    writeFileSync(lockPathFor(file), serializeHolder(otherHolder))

    const r = await executeTool("Edit", {
      file_path: file,
      old_string: "alpha",
      new_string: "ALPHA",
    })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("Edit error:")
    expect(r.content).toContain("locked")
    expect(r.content).toContain("peer-session")
    // File untouched (the other peer's lock prevented us).
    expect(readFileSync(file, "utf-8")).toBe("alpha\n")
    // Other peer's lock still there : we must NOT have smashed it.
    expect(existsSync(lockPathFor(file))).toBe(true)
  })

  it("Edit waits for a fresh cut lock and recovers an old one", async () => {
    const file = join(dir, "edit-corrupt.txt")
    const lockPath = lockPathFor(file)
    const input = { file_path: file, old_string: "alpha", new_string: "ALPHA" }
    writeConfig({
      plugins: { "file-lock": { enabled: true, timeoutMs: 80, staleAfterMs: 60_000 } },
    })
    writeFileSync(file, "alpha\n")
    const cut = '{"v":1,"harness"'
    writeFileSync(lockPath, cut)
    const held = await executeTool("Edit", input)
    expect(held.is_error).toBe(true)
    expect(held.content).toContain("locked")
    expect(readFileSync(file, "utf-8")).toBe("alpha\n")
    expect(readFileSync(lockPath, "utf-8")).toBe(cut)

    const old = new Date(Date.now() - 120_000)
    utimesSync(lockPath, old, old)
    const r = await executeTool("Edit", input)
    expect(r.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("ALPHA\n")
    expect(existsSync(lockPath)).toBe(false)
  })
})

describe("Write + file-lock wiring", () => {
  it("Write succeeds and leaves no .locked sibling behind", async () => {
    const file = join(dir, "write-ok.txt")
    const r = await executeTool("Write", { file_path: file, content: "hello\n" })
    expect(r.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("hello\n")
    expect(existsSync(lockPathFor(file))).toBe(false)
  })

  it("Write under a not-yet-created subdirectory still locks safely", async () => {
    const file = join(dir, "freshdir", "deep", "w.txt")
    const r = await executeTool("Write", { file_path: file, content: "x\n" })
    expect(r.is_error).toBeFalsy()
    expect(existsSync(file)).toBe(true)
    expect(existsSync(lockPathFor(file))).toBe(false)
  })
})

describe("failure reasons of the lock", () => {
  /** Shows the kind and the detail, with no text plugin. */
  const text = {
    resolve: (kind: string, facts: unknown) => `${kind} ${JSON.stringify(facts)}`,
  }
  const HINT = {
    Edit: "Check LockStatus or wait. Read the file again before you retry.",
    Write: "Inspect with the LockStatus tool, or wait and retry.",
  }
  let file: string

  beforeEach(() => {
    file = join(dir, "reason.txt")
    writeConfig({ plugins: { "file-lock": { enabled: true, timeoutMs: 40 } } })
  })

  function plantPeerLock(): void {
    const peer = buildHolder({ sessionId: "peer", tool: "Edit", filePath: file })
    writeFileSync(lockPathFor(file), serializeHolder(peer))
  }

  const run = (tool: string, signal?: AbortSignal) =>
    withFileLock(
      tool,
      { file_path: file },
      { text, signal },
      async (): Promise<FileLockToolResult> => ({ content: "ran" }),
    )

  /** Edit gives `reason`. Write gives the same result shape as before: no such key. */
  function expectReason(tool: string, result: object, reason: string): void {
    if (tool === "Edit") expect(result).toHaveProperty("reason", reason)
    else expect(Object.keys(result)).not.toContain("reason")
  }

  for (const tool of ["Edit", "Write"] as const) {
    it(`${tool}: timeout`, async () => {
      plantPeerLock()
      const result = await run(tool)
      expect(result.is_error).toBe(true)
      expect(result.content).toStartWith("tool_result.lock_timeout ")
      const facts = JSON.parse(result.content.slice(result.content.indexOf("{")))
      expect(Object.keys(facts)).toEqual(["tool", "detail"])
      const lines = facts.detail.split("\n")
      expect(lines).toHaveLength(4)
      expect(lines[0]).toContain("is locked (waited")
      expect(lines[1]).toContain("session=peer")
      expect(lines[2]).toStartWith("Tool: Edit. Held since")
      expect(lines[3]).toBe(HINT[tool])
      expectReason(tool, result, "lock_timeout")
    })

    it(`${tool}: abort during the lock wait`, async () => {
      writeConfig({ plugins: { "file-lock": { enabled: true, timeoutMs: 5_000 } } })
      plantPeerLock()
      const result = await run(tool, AbortSignal.timeout(20))
      expect(result).toMatchObject({ is_error: true, _aborted: true })
      expect(result.content).toStartWith("tool_result.aborted ")
      expectReason(tool, result, "lock_aborted")
    })

    it(`${tool}: a lock that cannot be read or created`, async () => {
      mkdirSync(lockPathFor(file))
      const unreadable = await run(tool)
      file = join(dir, "not-a-folder", "f.txt")
      writeFileSync(join(dir, "not-a-folder"), "")
      const notCreated = await run(tool)
      for (const result of [unreadable, notCreated]) {
        expect(result.is_error).toBe(true)
        expect(result.content).toStartWith("tool_result.lock_failed ")
        expectReason(tool, result, "lock_error")
      }
    })

    it(`${tool}: an error of the section has no reason`, async () => {
      const result = await withFileLock(tool, { file_path: file }, { text }, async () => {
        throw new Error("section failed")
      })
      expect(result.content).toStartWith(`tool_text.${tool}.error `)
      expect(Object.keys(result)).not.toContain("reason")
    })
  }

  it("Edit: a timeout with no known holder also ends with the Edit hint", async () => {
    writeFileSync(lockPathFor(file), "")
    const result = await run("Edit")
    expect(result.content).toContain("Current holder unknown")
    expect(result.content).toContain(HINT.Edit)
    expectReason("Edit", result, "lock_timeout")
  })
})

describe("the owner, the wait and the queue of the lock library", () => {
  const id = { sessionId: "s", tool: "Edit" }

  it("counts a zombie owner as dead only past the age limit", () => {
    const holder = buildHolder({ ...id, filePath: "/x", now: () => 0, pidStartMs: 500_000 })
    const verdict = (ageMs: number, startMs: number | null) =>
      isStaleLock(holder, {
        staleAfterMs: 5_000,
        ourHost: holder.host,
        pidAlive: () => true,
        now: () => ageMs,
        readStartTime: () => ({ zombie: true, startMs }),
      })
    expect(verdict(5_000, 500_000).stale).toBe(false)
    for (const startMs of [500_000, null]) {
      expect(verdict(5_001, startMs)).toMatchObject({
        stale: true,
        reason: expect.stringContaining("zombie"),
      })
    }
    expect(verdict(5_001, 1)).toMatchObject({
      stale: true,
      reason: expect.stringContaining("different process"),
    })
  })

  it("does not use the start time of a PID on another host", () => {
    const holder = buildHolder({
      ...id,
      filePath: "/x",
      host: "ourhost",
      now: () => 1_000_000,
      pidStartMs: 500_000,
    })
    const r = isStaleLock(holder, {
      staleAfterMs: 5_000,
      ourHost: "differenthost",
      pidAlive: () => true,
      now: () => 1_010_000,
      // The same PID here is a different process with the same start time.
      readStartTime: () => 500_000,
    })
    expect(r.stale).toBe(true)
    expect(r.reason).toMatch(/old/)
  })

  it("makes a new token for each lock, also when the caller uses a holder again", () => {
    const file = join(dir, "c2.txt")
    const holder = buildHolder({ sessionId: "s1", tool: "Edit", filePath: file })
    const r1 = tryAcquireOnce(file, holder)
    unlinkSync(lockPathFor(file))
    const r2 = tryAcquireOnce(file, holder)
    if (!r1.ok || !r2.ok) throw new Error("expected two locks")
    expect(r1.handle.stillHeld()).toBe(false)
    r1.handle.release()
    expect(r2.handle.stillHeld()).toBe(true)
    expect(readLockFile(r2.handle.lockPath)?.token).toBe(r2.handle.holder.token)
    r2.handle.release()
    expect(existsSync(r2.handle.lockPath)).toBe(false)
  })

  it("records the start time of this process", async () => {
    const file = join(dir, "h2.txt")
    const handle = await acquireLock(
      file,
      { sessionId: "s1", tool: "Edit" },
      { readStartTime: (pid) => (pid === process.pid ? 1234 : null) },
    )
    expect(readLockFile(handle.lockPath)?.pidStartMs).toBe(1234)
    handle.release()
  })

  it("keeps its deadline when the wall clock steps back during the wait", async () => {
    const file = join(dir, "o2.txt")
    const peer = buildHolder({ sessionId: "peer", tool: "Edit", filePath: file })
    writeFileSync(lockPathFor(file), serializeHolder(peer))
    const realNow = Date.now
    let step = 0
    const spy = spyOn(Date, "now").mockImplementation(() => realNow() + step)
    try {
      const pending = acquireLock(
        file,
        { sessionId: "s1", tool: "Edit" },
        // The signal ends the test when the deadline moved by an hour.
        { timeoutMs: 100, backoffMs: [10], signal: AbortSignal.timeout(1_500) },
      ).catch((e) => e)
      step = -3_600_000
      const err = await pending
      expect(err).toBeInstanceOf(LockTimeoutError)
      expect(err.waitedMs).toBeGreaterThanOrEqual(99)
      expect(err.waitedMs).toBeLessThan(1_500)
    } finally {
      spy.mockRestore()
    }
  })

  it("aborts when the signal fires at the moment that the turn comes", async () => {
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, id)
    const ac = new AbortController()
    const second = acquireLock(file, id, { signal: ac.signal }).catch((e) => e)
    // The turn is granted first, so only a check after the wait sees the abort.
    first.release()
    ac.abort()
    expect(await second).toBeInstanceOf(LockAbortedError)
    expect(readdirSync(dir)).toEqual([])
    expect(_queueCountForTests()).toBe(0)
  })

  it("shares the tokens of leaked locks between two copies of the module", async () => {
    const source = join(import.meta.dir, "../../plugin-api/src/utils/file-lock.ts")
    const copy = (await import(`${source}?copy`)) as typeof import("../infra/file-lock.ts")
    const file = join(dir, "q.txt")
    const leaked = await acquireLock(file, id)
    const record = readFileSync(leaked.lockPath, "utf-8")
    // A folder at the lock path cannot be read, so the release leaks the token.
    unlinkSync(leaked.lockPath)
    mkdirSync(leaked.lockPath)
    leaked.release()
    rmSync(leaked.lockPath, { recursive: true })
    writeFileSync(leaked.lockPath, record)
    const next = await copy.acquireLock(file, id, { timeoutMs: 1_000 })
    expect(next.stillHeld()).toBe(true)
    next.release()
  })

  describe("when a link in the path changes during the wait", () => {
    let given: string
    const pointLinkTo = (name: string) => {
      rmSync(join(dir, "link"), { force: true })
      symlinkSync(name, join(dir, "link"))
    }

    beforeEach(() => {
      for (const name of ["a", "b", "c"]) mkdirSync(join(dir, name))
      pointLinkTo("a")
      given = join(dir, "link", "f.txt")
    })

    /** A holds the queue of a/, and B the queue of b/ with no lock file on disk. */
    async function holdBoth() {
      const a = await acquireLock(join(dir, "a/f.txt"), id)
      const b = await acquireLock(join(dir, "b/f.txt"), { ...id, sessionId: "owner-b" })
      unlinkSync(b.lockPath)
      return { a, b }
    }

    it("moves to the queue of the new file, and the next waiter gets its turn", async () => {
      const { a, b } = await holdBoth()
      let entered = false
      const moved = acquireLock(given, id).then((h) => {
        entered = true
        return h
      })
      const next = acquireLock(join(dir, "a/f.txt"), id, { timeoutMs: 1_000 })
      pointLinkTo("b")
      a.release()
      ;(await next).release()
      await Bun.sleep(30)
      expect(entered).toBe(false)
      b.release()
      const handle = await moved
      expect(handle.stillHeld()).toBe(true)
      expect(readdirSync(join(dir, "b"))).toEqual(["f.txt.locked"])
      handle.release()
      expect(_queueCountForTests()).toBe(0)
    })

    it("keeps the same deadline in the new queue", async () => {
      const { a, b } = await holdBoth()
      const start = performance.now()
      const moved = acquireLock(given, id, { timeoutMs: 400 }).catch((e) => e)
      pointLinkTo("b")
      await Bun.sleep(300)
      a.release()
      const err = await moved
      expect(err).toBeInstanceOf(LockTimeoutError)
      expect(err.holder?.sessionId).toBe("owner-b")
      expect(performance.now() - start).toBeLessThan(650)
      b.release()
      expect(_queueCountForTests()).toBe(0)
    })

    it("keeps the abort signal in the new queue", async () => {
      const { a, b } = await holdBoth()
      const ac = new AbortController()
      const moved = acquireLock(given, id, { signal: ac.signal, timeoutMs: 2_000 }).catch((e) => e)
      pointLinkTo("b")
      a.release()
      await Bun.sleep(20)
      ac.abort()
      expect(await moved).toBeInstanceOf(LockAbortedError)
      b.release()
      expect(_queueCountForTests()).toBe(0)
    })

    it("ends at the deadline when the link changes again and again", async () => {
      const first = await acquireLock(given, id)
      let moving = false
      let t = 1_000_000
      let calls = 0
      // Each look at the clock costs 10 ms and moves the link to the next folder.
      const now = () => {
        if (moving) pointLinkTo(["b", "c", "a"][++calls % 3] as string)
        return (t += 10)
      }
      const pending = acquireLock(given, id, { now, timeoutMs: 200 }).catch((e) => e)
      moving = true
      pointLinkTo("b")
      first.release()
      expect(await pending).toBeInstanceOf(LockTimeoutError)
      expect(calls).toBeGreaterThan(5)
      for (const name of ["a", "b", "c"]) expect(readdirSync(join(dir, name))).toEqual([])
      expect(_queueCountForTests()).toBe(0)
    })
  })
})

describe("opt-out paths", () => {
  it("env MINIMAL_AGENT_FILE_LOCK_DISABLED=1 skips locking entirely", async () => {
    const file = join(dir, "disabled-env.txt")
    writeFileSync(file, "x\n")
    // Pre-write a fresh, live-pid-on-our-host lock that would normally
    // make us wait + time out. With locking disabled, Edit must succeed
    // without touching the lock at all.
    writeConfig({
      plugins: { "file-lock": { enabled: true, timeoutMs: 5 } },
    })
    const otherHolder = buildHolder({
      sessionId: "peer",
      tool: "Edit",
      filePath: file,
    })
    writeFileSync(lockPathFor(file), serializeHolder(otherHolder))
    process.env.MINIMAL_AGENT_FILE_LOCK_DISABLED = "1"
    _resetFileLockConfigForTests()

    const r = await executeTool("Edit", {
      file_path: file,
      old_string: "x",
      new_string: "X",
    })
    expect(r.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("X\n")
    // The peer's lock is left untouched : we didn't acquire/release it.
    expect(existsSync(lockPathFor(file))).toBe(true)
  })

  it("config plugins['file-lock'].enabled=false skips locking", async () => {
    const file = join(dir, "disabled-cfg.txt")
    writeFileSync(file, "x\n")
    writeConfig({
      plugins: { "file-lock": { enabled: false } },
    })
    const otherHolder = buildHolder({
      sessionId: "peer",
      tool: "Edit",
      filePath: file,
    })
    writeFileSync(lockPathFor(file), serializeHolder(otherHolder))
    _resetFileLockConfigForTests()

    const r = await executeTool("Edit", {
      file_path: file,
      old_string: "x",
      new_string: "X",
    })
    expect(r.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("X\n")
  })
})

describe("FileTrackingStore integration", () => {
  it.skipIf(!textFixturesPresent())(
    "records Read and rejects an Edit after an external change",
    async () => {
      const file = join(dir, "tracked.txt")
      writeFileSync(file, "alpha\n")
      const store = new FileTrackingStore({ sid: "tracking-test", dir })
      const read = await executeTool("Read", { file_path: file }, { fileTrackingStore: store })
      expect(read.is_error).toBeFalsy()
      expect(store.lookup(file)).toBeDefined()

      writeFileSync(file, "changed externally\n")
      const edit = await executeTool(
        "Edit",
        { file_path: file, old_string: "alpha", new_string: "ALPHA" },
        { fileTrackingStore: store },
      )
      expect(edit.is_error).toBe(true)
      expect(edit.content).toContain("the file changed after the last read")
      expect(readFileSync(file, "utf-8")).toBe("changed externally\n")
    },
  )

  it("records successful Write observations", async () => {
    const file = join(dir, "tracked-write.txt")
    const store = new FileTrackingStore({ sid: "tracking-write", dir })
    // A Write may create a path only after a Read observed it missing.
    const read = await executeTool("Read", { file_path: file }, { fileTrackingStore: store })
    expect(read.is_error).toBe(true) // canonical Read error for a missing file
    const result = await executeTool(
      "Write",
      { file_path: file, content: "hello\n" },
      { fileTrackingStore: store },
    )
    expect(result.is_error).toBeFalsy()
    expect(store.lookup(file)?.metadata?.size).toBe(6)
    expect(store.status(file)).toBe("present")
  })

  it.skipIf(!textFixturesPresent())("rejects Edit on a file that was never read", async () => {
    const file = join(dir, "never-read-edit.txt")
    writeFileSync(file, "alpha\n")
    const store = new FileTrackingStore({ sid: "tracking-never-read", dir })
    const result = await executeTool(
      "Edit",
      { file_path: file, old_string: "alpha", new_string: "ALPHA" },
      { fileTrackingStore: store },
    )
    expect(result.is_error).toBe(true)
    expect(result.content).toContain("No current Read record for")
    expect(readFileSync(file, "utf-8")).toBe("alpha\n")
  })

  it.skipIf(!textFixturesPresent())(
    "rejects Write over an existing file that was never read",
    async () => {
      const file = join(dir, "never-read-write.txt")
      writeFileSync(file, "precious\n")
      const store = new FileTrackingStore({ sid: "tracking-never-read-write", dir })
      const result = await executeTool(
        "Write",
        { file_path: file, content: "clobbered\n" },
        { fileTrackingStore: store },
      )
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("No current Read record for")
      expect(readFileSync(file, "utf-8")).toBe("precious\n")
    },
  )

  it.skipIf(!textFixturesPresent())(
    "rejects Edit when the file was deleted since it was read",
    async () => {
      const file = join(dir, "deleted-after-read.txt")
      writeFileSync(file, "alpha\n")
      const store = new FileTrackingStore({ sid: "tracking-deleted", dir })
      await executeTool("Read", { file_path: file }, { fileTrackingStore: store })
      rmSync(file)
      const result = await executeTool(
        "Edit",
        { file_path: file, old_string: "alpha", new_string: "ALPHA" },
        { fileTrackingStore: store },
      )
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("the file does not exist now")
    },
  )

  it("allows Write to create a file after Read observed it missing", async () => {
    const file = join(dir, "create-after-missing.txt")
    const store = new FileTrackingStore({ sid: "tracking-create-missing", dir })
    await executeTool("Read", { file_path: file }, { fileTrackingStore: store })
    const result = await executeTool(
      "Write",
      { file_path: file, content: "new\n" },
      { fileTrackingStore: store },
    )
    expect(result.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("new\n")
    expect(store.status(file)).toBe("present")
  })

  it("allows Write to create a brand-new file WITHOUT any prior Read (nothing to overwrite)", async () => {
    const file = join(dir, "create-fresh.txt")
    const store = new FileTrackingStore({ sid: "tracking-create-fresh", dir })
    const result = await executeTool(
      "Write",
      { file_path: file, content: "brand new\n" },
      { fileTrackingStore: store },
    )
    expect(result.is_error).toBeFalsy()
    expect(readFileSync(file, "utf-8")).toBe("brand new\n")
    // The successful create still records the observation so FilesStats and
    // subsequent Edit/Write safety see it as present.
    expect(store.lookup(file)).toBeDefined()
    expect(store.status(file)).toBe("present")
  })

  it.skipIf(!textFixturesPresent())(
    "still rejects Write when a never-read file EXISTS and would be clobbered",
    async () => {
      const file = join(dir, "exists-unread.txt")
      writeFileSync(file, "keep me\n")
      const store = new FileTrackingStore({ sid: "tracking-exists-unread", dir })
      const result = await executeTool(
        "Write",
        { file_path: file, content: "clobber\n" },
        { fileTrackingStore: store },
      )
      expect(result.is_error).toBe(true)
      expect(result.content).toContain("No current Read record for")
      expect(readFileSync(file, "utf-8")).toBe("keep me\n")
    },
  )
})

describe("error path: missing file_path", () => {
  it("falls through to executor's own validation when input lacks file_path", async () => {
    const r = await executeTool("Edit", {
      old_string: "x",
      new_string: "y",
    } as unknown as Record<string, unknown>)
    expect(r.is_error).toBe(true)
    // Whatever the executor's own error text is : important: NOT a lock error.
    expect(r.content).not.toContain("locked")
    expect(r.content).not.toContain("lock acquire")
  })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Write the config file at the path pointed to by `MINIMAL_AGENT_CONFIG`. */
function writeConfig(body: Record<string, unknown>): void {
  writeFileSync(configPath, JSON.stringify(body, null, 2))
}
