import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  acquireLease,
  countLiveLeases,
  createSessionLeaseHandle,
  DEFAULT_LEASE_MAX_AGE_MS,
  leaseDirForSocket,
  pidAlive,
  refreshLease,
  releaseLease,
  shouldBootSweep,
  sweepLeases,
} from "./daemon-lease.ts"

describe("daemon-lease", () => {
  let root: string
  let sockPath: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ma-daemon-lease-"))
    sockPath = join(root, "cud.sock")
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("computes <sock>.leases and honors overrideDir", () => {
    expect(leaseDirForSocket(sockPath)).toBe(`${sockPath}.leases`)
    expect(leaseDirForSocket(sockPath, "/custom/leases")).toBe("/custom/leases")
    expect(leaseDirForSocket(sockPath, "")).toBe(`${sockPath}.leases`)
  })

  it("acquires, refreshes, and releases a lease in chrome-cdp compatible JSON", () => {
    const file = acquireLease(sockPath, { pid: 12345, startTime: 1_700_000_000_000, now: 1000 })
    expect(file).toBe(join(`${sockPath}.leases`, "12345"))
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      pid: 12345,
      startTime: 1_700_000_000_000,
      time: 1000,
    })

    refreshLease(sockPath, 12345, { startTime: 1_700_000_000_000, now: 5000 })
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      pid: 12345,
      startTime: 1_700_000_000_000,
      time: 5000,
    })

    expect(releaseLease(sockPath, 12345)).toBe(true)
    expect(existsSync(file)).toBe(false)
    expect(releaseLease(sockPath, 12345)).toBe(false)
  })

  it("sweeps dead PIDs, expired leases, and reused PIDs with mismatched startTime", () => {
    const livePids = new Set([100, 300, 400])
    const starts = new Map<number, number>([
      [100, 1_700_000_000_000],
      [300, 1_700_000_000_000],
      [400, 1_700_000_500_000], // PID 400 reused with a different start time
    ])
    const now = 2_000_000_000_000

    // Live valid lease
    acquireLease(sockPath, { pid: 100, startTime: 1_700_000_000_000, now: now - 1000 })
    // Dead PID lease
    acquireLease(sockPath, { pid: 200, startTime: 1_700_000_000_000, now: now - 1000 })
    // Expired lease (> 24h)
    acquireLease(sockPath, {
      pid: 300,
      startTime: 1_700_000_000_000,
      now: now - DEFAULT_LEASE_MAX_AGE_MS - 1,
    })
    // Reused PID lease
    acquireLease(sockPath, { pid: 400, startTime: 1_700_000_000_000, now: now - 1000 })
    // Non-PID noise file must be ignored
    mkdirSync(leaseDirForSocket(sockPath), { recursive: true })
    writeFileSync(join(leaseDirForSocket(sockPath), "README"), "keep")

    const opts = {
      now,
      isPidAlive: (p: number) => livePids.has(p),
      readStartTime: (p: number) => starts.get(p) ?? null,
    }

    // countLiveLeases is read-only
    expect(countLiveLeases(sockPath, opts)).toBe(1)
    expect(existsSync(join(leaseDirForSocket(sockPath), "200"))).toBe(true)

    const swept = sweepLeases(sockPath, opts)
    expect(swept).toEqual({ live: 1, removed: 3, livePids: [100] })
    expect(existsSync(join(leaseDirForSocket(sockPath), "100"))).toBe(true)
    expect(existsSync(join(leaseDirForSocket(sockPath), "200"))).toBe(false)
    expect(existsSync(join(leaseDirForSocket(sockPath), "300"))).toBe(false)
    expect(existsSync(join(leaseDirForSocket(sockPath), "400"))).toBe(false)
    expect(existsSync(join(leaseDirForSocket(sockPath), "README"))).toBe(true)
  })

  it("shouldBootSweep returns true ONLY when liveLeases === 0 && isWedged", () => {
    const live = new Set([500])
    const opts = {
      now: 10_000,
      isPidAlive: (p: number) => live.has(p),
      readStartTime: () => null,
    }
    acquireLease(sockPath, { pid: 500, startTime: null, now: 9_000 })

    // Another live session holds a lease -> NEVER sweep even if wedged
    expect(shouldBootSweep(sockPath, true, opts)).toBe(false)
    expect(shouldBootSweep(sockPath, false, opts)).toBe(false)

    // Session dies -> liveLeases drops to 0
    live.delete(500)
    expect(shouldBootSweep(sockPath, false, opts)).toBe(false)
    expect(shouldBootSweep(sockPath, true, opts)).toBe(true)
  })

  it("createSessionLeaseHandle acquires, refreshes, and idempotently disposes without process.on side effects", () => {
    const exitListenersBefore = process.listenerCount("exit")
    const handle = createSessionLeaseHandle(sockPath, {
      pid: 7777,
      startTime: 12345,
      now: 100,
    })
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
    expect(existsSync(handle.path)).toBe(true)
    handle.refresh()
    expect(JSON.parse(readFileSync(handle.path, "utf8")).pid).toBe(7777)
    handle.dispose()
    expect(existsSync(handle.path)).toBe(false)
    expect(() => handle.dispose()).not.toThrow()
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
    expect(pidAlive(process.pid)).toBe(true)
    expect(pidAlive(-1)).toBe(false)
  })
})
