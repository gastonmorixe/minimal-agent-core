/**
 * Tests for `src/file-lock.ts`.
 *
 * Each `describe` block targets one piece of the public API. Time, PID
 * liveness, hostname, and sleep are all injected via `LockOpts` so tests
 * never wait on the real wall clock and can simulate live/dead PIDs at
 * will.
 *
 * Tmp directory model: each test creates its own `mkdtempSync` dir and
 * removes it in `afterEach`. The lock library's exit hook is reset via
 * `_resetForTests()` so we don't accumulate `process.on("exit", ...)`
 * registrations across the test file.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { restoreLockListeners } from "../test-utils/lock-listeners.ts"

import {
  _heldLocksSnapshot,
  _queueCountForTests,
  _resetForTests,
  acquireLock,
  buildHolder,
  DEFAULT_BACKOFF_MS,
  DEFAULT_STALE_AFTER_MS,
  DEFAULT_TIMEOUT_MS,
  HARNESS_NAME,
  isStaleLock,
  LOCK_FORMAT_VERSION,
  LOCK_SUFFIX,
  LockAbortedError,
  type LockHolder,
  type LockOpts,
  LockTimeoutError,
  listLocksUnder,
  lockPathFor,
  parseHolder,
  readLockFile,
  serializeHolder,
  tryAcquireOnce,
} from "./file-lock.ts"

let dir: string

restoreLockListeners()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "file-lock-test-"))
  _resetForTests()
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("lockPathFor", () => {
  it("appends .locked to the file path", () => {
    expect(lockPathFor("/tmp/foo.ts")).toBe("/tmp/foo.ts.locked")
  })
  it("idempotent under repeated suffix only by accident : caller is responsible", () => {
    // Documents that we don't dedupe; lockPathFor("x.locked") -> "x.locked.locked"
    expect(lockPathFor("/tmp/foo.locked")).toBe("/tmp/foo.locked.locked")
  })
})

describe("parseHolder", () => {
  const valid: LockHolder = {
    v: 1,
    harness: "minimal-agent",
    sessionId: "sid-1",
    pid: 999,
    host: "h1",
    tool: "Edit",
    filePath: "/x",
    acquiredAt: "2026-05-10T00:00:00Z",
    acquiredAtMs: 1715299200000,
  }
  it("parses a well-formed serialized holder", () => {
    const text = serializeHolder(valid)
    expect(parseHolder(text)).toEqual(valid)
  })
  it("returns null for empty input", () => {
    expect(parseHolder("")).toBeNull()
    expect(parseHolder("   \n  ")).toBeNull()
  })
  it("returns null for non-JSON garbage", () => {
    expect(parseHolder("not json at all")).toBeNull()
  })
  it("returns null when JSON is an array", () => {
    expect(parseHolder("[1,2,3]")).toBeNull()
  })
  it("returns null when required field is missing", () => {
    const { pid: _pid, ...missing } = valid
    expect(parseHolder(JSON.stringify(missing))).toBeNull()
  })
  it("returns null when a required field has wrong type", () => {
    expect(parseHolder(JSON.stringify({ ...valid, pid: "999" }))).toBeNull()
    expect(parseHolder(JSON.stringify({ ...valid, acquiredAtMs: "x" }))).toBeNull()
  })
  it("keeps token and pidStartMs, and rejects a wrong type of them", () => {
    const full = { ...valid, token: "t", pidStartMs: 5 }
    expect(parseHolder(serializeHolder(full))).toEqual(full)
    expect(parseHolder(JSON.stringify({ ...full, pidStartMs: null }))?.pidStartMs).toBeNull()
    expect(parseHolder(JSON.stringify({ ...valid, token: 1 }))).toBeNull()
    expect(parseHolder(JSON.stringify({ ...full, pidStartMs: "5" }))).toBeNull()
  })
  it("returns null for an extra field, a different harness, version, or layout", () => {
    for (const wrong of [{ extra: "ok" }, { harness: "other" }, { v: 2 }])
      expect(parseHolder(JSON.stringify({ ...valid, ...wrong }))).toBeNull()
    expect(parseHolder(JSON.stringify(valid, null, 2))).toBeNull()
    expect(parseHolder(`${serializeHolder(valid)}\n`)).toBeNull()
  })
})

describe("buildHolder", () => {
  it("populates v=1, harness=minimal-agent, pid=process.pid by default", () => {
    const h = buildHolder({ sessionId: "s", tool: "Edit", filePath: "/x" })
    expect(h.v).toBe(LOCK_FORMAT_VERSION)
    expect(h.harness).toBe(HARNESS_NAME)
    expect(h.pid).toBe(process.pid)
    expect(h.tool).toBe("Edit")
    expect(h.sessionId).toBe("s")
    expect(h.filePath).toBe("/x")
    expect(typeof h.host).toBe("string")
    expect(typeof h.acquiredAt).toBe("string")
    expect(typeof h.acquiredAtMs).toBe("number")
  })
  it("gives each holder its own token", () => {
    const args = { sessionId: "s", tool: "Edit", filePath: "/x", now: () => 0 }
    expect(buildHolder(args).token).not.toBe(buildHolder(args).token)
  })
  it("uses injected now()", () => {
    const h = buildHolder({
      sessionId: "s",
      tool: "Edit",
      filePath: "/x",
      now: () => 0,
    })
    expect(h.acquiredAtMs).toBe(0)
    expect(h.acquiredAt).toBe(new Date(0).toISOString())
  })
  it("respects host override (cross-host simulation)", () => {
    const h = buildHolder({ sessionId: "s", tool: "Edit", filePath: "/x", host: "elsewhere" })
    expect(h.host).toBe("elsewhere")
  })
})

// ---------------------------------------------------------------------------
// Stale detection
// ---------------------------------------------------------------------------

describe("isStaleLock", () => {
  const fresh: LockHolder = buildHolder({
    sessionId: "s",
    tool: "Edit",
    filePath: "/x",
    host: "ourhost",
    now: () => 1_000_000,
  })

  it("not stale when same-host PID is alive and recent", () => {
    const r = isStaleLock(fresh, {
      staleAfterMs: 60_000,
      ourHost: "ourhost",
      pidAlive: () => true,
      now: () => 1_010_000, // 10s after acquire
    })
    expect(r.stale).toBe(false)
  })

  it("stale when same-host PID is dead", () => {
    const r = isStaleLock(fresh, {
      staleAfterMs: 60_000,
      ourHost: "ourhost",
      pidAlive: () => false,
      now: () => 1_010_000,
    })
    expect(r.stale).toBe(true)
    expect(r.reason).toMatch(/pid.*not alive/)
  })

  it("stale by time threshold when PID is alive and the record has no start time", () => {
    const r = isStaleLock(fresh, {
      staleAfterMs: 5_000,
      ourHost: "ourhost",
      pidAlive: () => true,
      now: () => 1_000_000 + 6_000,
    })
    expect(r.stale).toBe(true)
    expect(r.reason).toMatch(/old/)
  })

  describe("with a recorded start time, same host, live PID, past the threshold", () => {
    const verdict = (startNow: number | null) =>
      isStaleLock(
        { ...fresh, pidStartMs: 500_000 },
        {
          staleAfterMs: 5_000,
          ourHost: "ourhost",
          pidAlive: () => true,
          now: () => 1_000_000 + 6_000,
          readStartTime: () => startNow,
        },
      )
    it("held when the start time matches, within the 2 s tolerance", () => {
      expect(verdict(500_000).stale).toBe(false)
      expect(verdict(502_000).stale).toBe(false)
    })
    it("stale when the start time shows a reused PID", () => {
      expect(verdict(502_001).stale).toBe(true)
      expect(verdict(502_001).reason).toMatch(/different process/)
    })
    it("held when the start time cannot be read now", () => {
      expect(verdict(null).stale).toBe(false)
    })
  })

  it("does not read the start time of a peer below the threshold", () => {
    const r = isStaleLock(
      { ...fresh, pidStartMs: 1 },
      {
        staleAfterMs: 60_000,
        ourHost: "ourhost",
        pidAlive: () => true,
        now: () => 1_010_000,
        readStartTime: () => {
          throw new Error("read")
        },
      },
    )
    expect(r.stale).toBe(false)
  })

  it("does not probe PID across hosts (different host => skip kill probe)", () => {
    let probed = false
    const r = isStaleLock(fresh, {
      staleAfterMs: 60_000,
      ourHost: "differenthost",
      pidAlive: () => {
        probed = true
        return false
      },
      now: () => 1_010_000,
    })
    expect(r.stale).toBe(false)
    expect(probed).toBe(false)
  })

  it("cross-host stale only by time", () => {
    const r = isStaleLock(fresh, {
      staleAfterMs: 5_000,
      ourHost: "differenthost",
      pidAlive: () => true,
      now: () => 1_010_000,
    })
    expect(r.stale).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// tryAcquireOnce
// ---------------------------------------------------------------------------

describe("tryAcquireOnce", () => {
  it("creates the lock file with serialized holder", () => {
    const file = join(dir, "a.txt")
    const holder = buildHolder({ sessionId: "s1", tool: "Edit", filePath: file })
    const r = tryAcquireOnce(file, holder)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const text = readFileSync(r.handle.lockPath, "utf-8")
    expect(parseHolder(text)).toEqual(r.handle.holder)
    expect(r.handle.holder).toEqual({ ...holder, token: expect.any(String) })
    expect(r.handle.lockPath).toBe(file + LOCK_SUFFIX)
    r.handle.release()
  })

  it("creates parent directory if missing (Write target under new subdir)", () => {
    const file = join(dir, "fresh-subdir", "b.txt")
    const holder = buildHolder({ sessionId: "s1", tool: "Write", filePath: file })
    const r = tryAcquireOnce(file, holder)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(existsSync(r.handle.lockPath)).toBe(true)
    r.handle.release()
  })

  it("returns reason='exists' on EEXIST with parsed holder", () => {
    const file = join(dir, "c.txt")
    const h1 = buildHolder({ sessionId: "s1", tool: "Edit", filePath: file })
    const r1 = tryAcquireOnce(file, h1)
    expect(r1.ok).toBe(true)
    const h2 = buildHolder({ sessionId: "s2", tool: "Edit", filePath: file })
    const r2 = tryAcquireOnce(file, h2)
    expect(r2.ok).toBe(false)
    if (r2.ok) return
    expect(r2.reason).toBe("exists")
    if (r2.reason !== "exists") return
    expect(r2.existing).toEqual(r1.ok ? r1.handle.holder : null)
    if (r1.ok) r1.handle.release()
  })

  it("returns existing=null on EEXIST when the record is cut", () => {
    const file = join(dir, "d.txt")
    writeFileSync(file + LOCK_SUFFIX, '{"v":1,"harness"')
    const r = tryAcquireOnce(file, buildHolder({ sessionId: "s1", tool: "Edit", filePath: file }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    if (r.reason !== "exists") {
      throw new Error(`expected reason=exists, got ${r.reason}`)
    }
    expect(r.existing).toBeNull()
  })

  it("release deletes the lock file", () => {
    const file = join(dir, "e.txt")
    const r = tryAcquireOnce(file, buildHolder({ sessionId: "s1", tool: "Edit", filePath: file }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(existsSync(r.handle.lockPath)).toBe(true)
    r.handle.release()
    expect(existsSync(r.handle.lockPath)).toBe(false)
  })

  it("release is idempotent", () => {
    const file = join(dir, "f.txt")
    const r = tryAcquireOnce(file, buildHolder({ sessionId: "s1", tool: "Edit", filePath: file }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    r.handle.release()
    // Second call must not throw and must not unlink any file that
    // may have re-appeared in the meantime.
    expect(() => r.handle.release()).not.toThrow()
  })

  it("release refuses to unlink a lock that was stolen", () => {
    const file = join(dir, "g.txt")
    const r = tryAcquireOnce(file, buildHolder({ sessionId: "s1", tool: "Edit", filePath: file }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Simulate someone breaking and replacing our lock.
    const stolen = buildHolder({
      sessionId: "thief",
      tool: "Edit",
      filePath: file,
      now: () => Date.now() + 1,
    })
    writeFileSync(r.handle.lockPath, serializeHolder(stolen))
    r.handle.release()
    // The thief's lock must still be there.
    expect(existsSync(r.handle.lockPath)).toBe(true)
    const cur = readLockFile(r.handle.lockPath)
    expect(cur?.sessionId).toBe("thief")
  })
})

// ---------------------------------------------------------------------------
// acquireLock : the public path
// ---------------------------------------------------------------------------

/**
 * Build a controllable LockOpts:
 *   - `now()` reads from a mutable cell so tests can step time forward.
 *   - `sleep()` advances time by the requested ms (so the next backoff
 *     attempt sees a later `now`) and returns immediately : no real wall
 *     clock waits.
 *   - `pidAlive` defaults to "alive" but is replaceable.
 */
function fakeClock(start = 1_000_000): {
  now: () => number
  advance: (ms: number) => void
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
} {
  let t = start
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms
    },
    sleep: (ms, signal) => {
      if (signal?.aborted) return Promise.reject(new LockAbortedError(""))
      t += ms
      return Promise.resolve()
    },
  }
}

describe("acquireLock : happy path", () => {
  it("acquires immediately when no contention", async () => {
    const file = join(dir, "h.txt")
    const handle = await acquireLock(file, { sessionId: "s1", tool: "Edit" })
    expect(existsSync(handle.lockPath)).toBe(true)
    expect(handle.holder.tool).toBe("Edit")
    expect(handle.holder.sessionId).toBe("s1")
    handle.release()
    expect(existsSync(handle.lockPath)).toBe(false)
  })

  it("registers the lock in heldLocks while held", async () => {
    const file = join(dir, "i.txt")
    expect(_heldLocksSnapshot()).toHaveLength(0)
    const handle = await acquireLock(file, { sessionId: "s1", tool: "Edit" })
    // The exit cleanup uses the path with its links resolved.
    expect(_heldLocksSnapshot()).toEqual([join(realpathSync.native(dir), "i.txt.locked")])
    handle.release()
    expect(_heldLocksSnapshot()).toEqual([])
  })
})

describe("acquireLock : same-session serialization", () => {
  it("makes a second acquire of the same session wait for the release of the first", async () => {
    const file = join(dir, "j.txt")
    const first = await acquireLock(file, { sessionId: "s1", tool: "Edit" })
    let entered = false
    const pending = acquireLock(file, { sessionId: "s1", tool: "Edit" }).then((h) => {
      entered = true
      return h
    })
    await Bun.sleep(30)
    expect(entered).toBe(false)
    expect(first.stillHeld()).toBe(true)
    first.release()
    const second = await pending
    expect(second.holder.token).not.toBe(first.holder.token)
    // A late second release of the first owner must not touch the new lock.
    first.release()
    expect(second.stillHeld()).toBe(true)
    second.release()
    expect(existsSync(second.lockPath)).toBe(false)
  })
})

describe("acquireLock : stale detection breaks and continues", () => {
  it("breaks a lock whose holder PID is dead (same-host)", async () => {
    const file = join(dir, "k.txt")
    const dead = buildHolder({
      sessionId: "old",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
    })
    writeFileSync(lockPathFor(file), serializeHolder(dead))
    const fc = fakeClock()
    const handle = await acquireLock(
      file,
      { sessionId: "s1", tool: "Edit" },
      {
        ...fc,
        pidAlive: () => false, // simulates ESRCH on the holder pid
        hostname: () => "ourhost",
      },
    )
    expect(handle.holder.sessionId).toBe("s1")
    expect(readLockFile(handle.lockPath)?.sessionId).toBe("s1")
    handle.release()
  })

  it("breaks a time-stale lock (alive PID, no start time in the record)", async () => {
    const file = join(dir, "l.txt")
    const fc = fakeClock(10_000_000)
    const old = buildHolder({
      sessionId: "old",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
      now: () => 1, // ancient
    })
    writeFileSync(lockPathFor(file), serializeHolder(old))
    const handle = await acquireLock(
      file,
      { sessionId: "s1", tool: "Edit" },
      {
        ...fc,
        staleAfterMs: 1000,
        pidAlive: () => true,
        hostname: () => "ourhost",
      },
    )
    expect(handle.holder.sessionId).toBe("s1")
    handle.release()
  })

  it("does not break an old lock whose owner is alive with the same start time", async () => {
    const file = join(dir, "l2.txt")
    const fc = fakeClock(10_000_000)
    const old = buildHolder({
      sessionId: "slow",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
      now: () => 1,
      pidStartMs: 7,
    })
    writeFileSync(lockPathFor(file), serializeHolder(old))
    const pending = acquireLock(
      file,
      { sessionId: "s1", tool: "Edit" },
      {
        ...fc,
        timeoutMs: 100,
        staleAfterMs: 1000,
        pidAlive: () => true,
        hostname: () => "ourhost",
        readStartTime: () => 7,
      },
    )
    expect(await pending.catch((e) => e)).toBeInstanceOf(LockTimeoutError)
    expect(readLockFile(lockPathFor(file))?.sessionId).toBe("slow")
  })

  it("holds a fresh cut lock and recovers an old one", async () => {
    const file = join(dir, "m.txt")
    const lockPath = lockPathFor(file)
    const acquire = () =>
      acquireLock(
        file,
        { sessionId: "s1", tool: "Edit" },
        { timeoutMs: 40, backoffMs: [10], staleAfterMs: 60_000 },
      )
    const cut = '{"v":1,"harness"'
    writeFileSync(lockPath, cut)
    expect(await acquire().catch((e) => e)).toBeInstanceOf(LockTimeoutError)
    expect(readFileSync(lockPath, "utf-8")).toBe(cut)

    const old = new Date(Date.now() - 120_000)
    utimesSync(lockPath, old, old)
    const handle = await acquire()
    expect(handle.stillHeld()).toBe(true)
    handle.release()
  })

  it("does not remove a stale lock that a peer replaced after the check", async () => {
    const file = join(dir, "m2.txt")
    const lockPath = lockPathFor(file)
    const record = (sessionId: string) =>
      serializeHolder(buildHolder({ sessionId, tool: "Edit", filePath: file, host: "ourhost" }))
    writeFileSync(lockPath, record("dead"))
    const err = await acquireLock(
      file,
      { sessionId: "s1", tool: "Edit" },
      {
        timeoutMs: 40,
        backoffMs: [10],
        hostname: () => "ourhost",
        // The peer breaks the dead lock while we decide about it.
        pidAlive: () => {
          if (readLockFile(lockPath)?.sessionId !== "dead") return true
          unlinkSync(lockPath)
          writeFileSync(lockPath, record("peer"))
          return false
        },
      },
    ).catch((e) => e)
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect(readLockFile(lockPath)?.sessionId).toBe("peer")
  })
})

describe("acquireLock : contention with backoff", () => {
  it("waits, retries, succeeds when the holder releases", async () => {
    const file = join(dir, "n.txt")
    const fc = fakeClock()
    const otherHolder = buildHolder({
      sessionId: "other",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
      now: fc.now,
    })
    writeFileSync(lockPathFor(file), serializeHolder(otherHolder))

    let attempts = 0
    const sleepMs: number[] = []
    const opts: LockOpts = {
      now: fc.now,
      pidAlive: () => true,
      hostname: () => "ourhost",
      timeoutMs: 60_000,
      staleAfterMs: 60_000_000,
      backoffMs: [10, 20, 40],
      sleep: async (ms, _signal) => {
        sleepMs.push(ms)
        attempts++
        // After the second sleep, the other holder "releases".
        if (attempts === 2) {
          try {
            // unlink to simulate release
            const fs = await import("node:fs")
            fs.unlinkSync(lockPathFor(file))
          } catch {
            // ignore
          }
        }
        fc.advance(ms)
      },
    }
    const handle = await acquireLock(file, { sessionId: "s1", tool: "Edit" }, opts)
    expect(handle.holder.sessionId).toBe("s1")
    expect(sleepMs.slice(0, 2)).toEqual([10, 20]) // backoff applied
    handle.release()
  })

  it("times out with LockTimeoutError carrying holder details", async () => {
    const file = join(dir, "o.txt")
    const fc = fakeClock()
    const other = buildHolder({
      sessionId: "stuckpeer",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
      now: fc.now,
    })
    writeFileSync(lockPathFor(file), serializeHolder(other))

    let err: unknown = null
    try {
      await acquireLock(
        file,
        { sessionId: "s1", tool: "Edit" },
        {
          ...fc,
          pidAlive: () => true,
          hostname: () => "ourhost",
          timeoutMs: 100,
          staleAfterMs: 60_000_000,
          backoffMs: [50, 50, 50],
        },
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(LockTimeoutError)
    const e = err as LockTimeoutError
    expect(e.filePath).toBe(file)
    expect(e.holder?.sessionId).toBe("stuckpeer")
    expect(e.message).toContain("locked")
    expect(e.message).toContain("stuckpeer")
    // Other peer's lock must still be there : we didn't smash it.
    expect(existsSync(e.lockPath)).toBe(true)
  })

  it("aborts on signal during the sleep phase", async () => {
    const file = join(dir, "p.txt")
    const fc = fakeClock()
    const other = buildHolder({
      sessionId: "otherp",
      tool: "Edit",
      filePath: file,
      host: "ourhost",
      now: fc.now,
    })
    writeFileSync(lockPathFor(file), serializeHolder(other))

    const ac = new AbortController()
    const sleepFn = async (ms: number, signal?: AbortSignal): Promise<void> => {
      // First call: abort then reject.
      ac.abort()
      if (signal?.aborted) throw new LockAbortedError("")
      fc.advance(ms)
    }

    let err: unknown = null
    try {
      await acquireLock(
        file,
        { sessionId: "s1", tool: "Edit" },
        {
          now: fc.now,
          pidAlive: () => true,
          hostname: () => "ourhost",
          timeoutMs: 60_000,
          staleAfterMs: 60_000_000,
          backoffMs: [10],
          sleep: sleepFn,
          signal: ac.signal,
        },
      )
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(LockAbortedError)
  })
})

// ---------------------------------------------------------------------------
// In-process queue
// ---------------------------------------------------------------------------

describe("in-process queue", () => {
  const id = { sessionId: "s", tool: "Edit" }

  it("times out in the queue with the holder, and does not block the next waiter", async () => {
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, { ...id, sessionId: "owner" })
    const failing = acquireLock(file, id, { timeoutMs: 30 }).catch((e) => e)
    const third = acquireLock(file, id)
    const err = await failing
    expect(err).toBeInstanceOf(LockTimeoutError)
    expect(err.holder?.sessionId).toBe("owner")
    expect(first.stillHeld()).toBe(true)
    first.release()
    ;(await third).release()
    expect(_queueCountForTests()).toBe(0)
  })

  it("aborts in the queue, and does not block the next waiter", async () => {
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, id)
    const ac = new AbortController()
    const aborted = acquireLock(file, id, { signal: ac.signal }).catch((e) => e)
    const third = acquireLock(file, id)
    ac.abort()
    const err = await aborted
    expect(err).toBeInstanceOf(LockAbortedError)
    expect(err.filePath).toBe(file)
    first.release()
    ;(await third).release()
    expect(_queueCountForTests()).toBe(0)
  })

  it("passes the turn on when the owner of the turn fails to acquire", async () => {
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, id)
    const link = () => {
      throw Object.assign(new Error("injected"), { code: "EIO" })
    }
    const failing = acquireLock(file, id, { link }).catch((e) => e)
    const third = acquireLock(file, id)
    first.release()
    expect(await failing).toMatchObject({ code: "EIO" })
    ;(await third).release()
    expect(_queueCountForTests()).toBe(0)
  })

  it("uses one deadline for the queue wait and the lock wait", async () => {
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, id)
    const start = performance.now()
    const second = acquireLock(file, id, { timeoutMs: 300, backoffMs: [10] }).catch((e) => e)
    await Bun.sleep(200)
    first.release()
    // A peer takes the lock before the waiter runs.
    const peer = buildHolder({ sessionId: "peer", tool: "Edit", filePath: file })
    writeFileSync(lockPathFor(file), serializeHolder(peer))
    expect(await second).toBeInstanceOf(LockTimeoutError)
    expect(performance.now() - start).toBeLessThan(480)
  })

  it("serializes a symlink and its target", async () => {
    const file = join(dir, "real.txt")
    const alias = join(dir, "alias.txt")
    writeFileSync(file, "x")
    symlinkSync(file, alias)
    const first = await acquireLock(file, id)
    expect(await acquireLock(alias, id, { timeoutMs: 30 }).catch((e) => e)).toBeInstanceOf(
      LockTimeoutError,
    )
    first.release()
    const second = await acquireLock(alias, id)
    expect(second.lockPath).toBe(lockPathFor(alias))
    second.release()
  })

  it("serializes a file that does not exist yet through a symlinked folder", async () => {
    mkdirSync(join(dir, "real"))
    symlinkSync("real", join(dir, "alias"))
    const first = await acquireLock(join(dir, "real/new/f.txt"), id)
    const second = acquireLock(join(dir, "alias/new/f.txt"), id, { timeoutMs: 30 })
    expect(await second.catch((e) => e)).toBeInstanceOf(LockTimeoutError)
    first.release()
  })

  it("follows the OS for a path with symlink/../", async () => {
    mkdirSync(join(dir, "a"))
    mkdirSync(join(dir, "b/sub"), { recursive: true })
    symlinkSync("../b/sub", join(dir, "a/link"))
    // Not `join`: it would remove the `..`.
    const odd = `${dir}/a/link/../f.txt`
    // First with no file (the key comes from the parent), then with one.
    for (const files of [[], ["f.txt"]]) {
      for (const name of files) {
        writeFileSync(join(dir, "a", name), "a")
        writeFileSync(join(dir, "b", name), "b")
      }
      const first = await acquireLock(odd, id)
      expect(first.lockPath).toBe(`${odd}.locked`)
      expect(readdirSync(join(dir, "b")).sort()).toEqual([...files, "f.txt.locked", "sub"].sort())
      expect(readdirSync(join(dir, "a")).sort()).toEqual([...files, "link"].sort())
      const other = await acquireLock(join(dir, "a/f.txt"), id, { timeoutMs: 30 })
      expect(_queueCountForTests()).toBe(2)
      other.release()
      // Remove the lock file, so that only the queue can stop the direct path.
      unlinkSync(join(dir, "b/f.txt.locked"))
      const direct = acquireLock(join(dir, "b/f.txt"), id, { timeoutMs: 30 })
      expect(await direct.catch((e) => e)).toBeInstanceOf(LockTimeoutError)
      first.release()
      expect(_queueCountForTests()).toBe(0)
    }
  })

  it("refuses a path with a final slash and changes nothing on disk", async () => {
    writeFileSync(join(dir, "f.txt"), "x")
    for (const name of ["f.txt/", "new.txt/"]) {
      const err = await acquireLock(`${dir}/${name}`, id).catch((e) => e)
      expect(err.message).toContain("final slash")
    }
    expect(readdirSync(dir)).toEqual(["f.txt"])
    expect(_queueCountForTests()).toBe(0)
  })

  it("is shared by two copies of the module", async () => {
    const source = join(import.meta.dir, "../../plugin-api/src/utils/file-lock.ts")
    // The query gives a second module instance.
    const copy = (await import(`${source}?copy`)) as typeof import("./file-lock.ts")
    expect(copy.acquireLock).not.toBe(acquireLock)
    const file = join(dir, "q.txt")
    const first = await acquireLock(file, id)
    unlinkSync(first.lockPath)
    const second = copy.acquireLock(file, id, { timeoutMs: 30 })
    expect(await second.catch((e) => (e as Error).name)).toBe("LockTimeoutError")
    first.release()
  })

  it("works for the arguments of the binaries store (a manifest, two sessions)", async () => {
    const manifest = join(dir, "bin", "manifest.json")
    const order: string[] = []
    await Promise.all(
      ["one", "two"].map(async (sessionId) => {
        const lock = await acquireLock(
          manifest,
          { sessionId, tool: "binary-provision" },
          { timeoutMs: 10_000 },
        )
        order.push(`${sessionId} in`)
        await Bun.sleep(5)
        order.push(`${sessionId} out`)
        lock.release()
      }),
    )
    expect(order).toEqual(["one in", "one out", "two in", "two out"])
    expect(readdirSync(join(dir, "bin"))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

describe("default constants", () => {
  it("DEFAULT_TIMEOUT_MS is 30 seconds", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(30_000)
  })
  it("DEFAULT_STALE_AFTER_MS is 5 minutes", () => {
    expect(DEFAULT_STALE_AFTER_MS).toBe(300_000)
  })
  it("DEFAULT_BACKOFF_MS escalates and caps at 1000", () => {
    expect(DEFAULT_BACKOFF_MS[0]).toBeLessThanOrEqual(100)
    expect(DEFAULT_BACKOFF_MS.at(-1)).toBe(1000)
    for (let i = 1; i < DEFAULT_BACKOFF_MS.length; i++) {
      const prev = DEFAULT_BACKOFF_MS[i - 1]
      const cur = DEFAULT_BACKOFF_MS[i]
      expect(prev).toBeDefined()
      expect(cur).toBeDefined()
      expect((cur as number) >= (prev as number)).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// listLocksUnder
// ---------------------------------------------------------------------------

describe("listLocksUnder", () => {
  it("returns empty array for empty dir", () => {
    expect(listLocksUnder(dir)).toEqual([])
  })

  it("finds .locked files at any depth, parsing holders", async () => {
    const f1 = join(dir, "a.txt")
    const subdir = join(dir, "sub")
    const f2 = join(subdir, "b.txt")
    const h1 = await acquireLock(f1, { sessionId: "s1", tool: "Edit" })
    const h2 = await acquireLock(f2, { sessionId: "s2", tool: "Write" })
    const list = listLocksUnder(dir)
    expect(list).toHaveLength(2)
    const sids = list.map((l) => l.holder?.sessionId).sort()
    expect(sids).toEqual(["s1", "s2"])
    const fps = list.map((l) => l.filePath).sort()
    expect(fps).toEqual([f1, f2].sort())
    h1.release()
    h2.release()
  })

  it("surfaces corrupt locks with holder=null", () => {
    const f = join(dir, "c.txt")
    writeFileSync(lockPathFor(f), "garbage")
    const list = listLocksUnder(dir)
    expect(list).toHaveLength(1)
    expect(list[0]?.holder).toBeNull()
  })

  it("skips node_modules / .git / dist subtrees", async () => {
    const skipped = ["node_modules", ".git", "dist", "build", ".cache"]
    for (const s of skipped) {
      const sub = join(dir, s)
      const f = join(sub, "leaked.txt")
      const h = await acquireLock(f, { sessionId: "skip", tool: "Edit" })
      h.release()
      // Pre-write a bare lock file to be sure (release would have removed it).
      writeFileSync(
        lockPathFor(f),
        serializeHolder(buildHolder({ sessionId: "skip", tool: "Edit", filePath: f })),
      )
    }
    const list = listLocksUnder(dir)
    expect(list).toHaveLength(0)
  })
})
