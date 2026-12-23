/**
 * Shared multi-session daemon lease helpers (Tier B supervision).
 *
 * Pure-TS leaf utility under `plugin-api`: imports only `node:*` builtins,
 * zero `src/` imports, zero timers, zero stdio writes.
 *
 * Lease files live at `<sock>.leases/<pid>` and contain JSON:
 * `{"pid": number, "startTime": number | null, "time": number}`.
 * The format is forward- and backward-compatible with
 * `ma-chrome-cdp-plugin/lib/lifetime.ts` (which reads `time` and ignores
 * extra fields).
 *
 * @module utils/daemon-lease
 */

import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Default maximum age (ms) of an unrefreshed lease before sweep removes it (24 h). */
export const DEFAULT_LEASE_MAX_AGE_MS = 86_400_000

/** Tolerance (ms) for `ps -o lstart=` 1-second wall-clock rounding when checking PID reuse. */
const START_TIME_TOLERANCE_MS = 2_000

/** JSON body stored inside `<sock>.leases/<pid>`. */
export interface DaemonLeaseRecord {
  /** PID of the client process holding this lease. */
  readonly pid: number
  /** Process creation time (epoch ms) for PID-reuse detection, or `null` when unavailable. */
  readonly startTime: number | null
  /** Last acquire or refresh time (epoch ms). */
  readonly time: number
}

/** Options for {@link acquireLease} and {@link createSessionLeaseHandle}. */
export interface AcquireLeaseOptions {
  /** Owner PID. Default: `process.pid`. */
  readonly pid?: number
  /** Explicit process start time (epoch ms) or `null`. Default: read from OS. */
  readonly startTime?: number | null
  /** Wall-clock time (epoch ms). Default: `Date.now()`. */
  readonly now?: number
  /** Override lease directory path. Default: `${sockPath}.leases`. */
  readonly leaseDir?: string
  /** Injectable process start-time reader for tests. Default: {@link readProcessStartTimeMs}. */
  readonly readStartTime?: (pid: number) => number | null
}

/** Options for {@link releaseLease}. */
export interface ReleaseLeaseOptions {
  /** Override lease directory path. Default: `${sockPath}.leases`. */
  readonly leaseDir?: string
}

/** Options for {@link sweepLeases}, {@link countLiveLeases}, and {@link shouldBootSweep}. */
export interface SweepLeasesOptions {
  /** Max age (ms) of an unrefreshed lease; `0` disables age expiry. Default: 24 h. */
  readonly maxAgeMs?: number
  /** Wall-clock time (epoch ms). Default: `Date.now()`. */
  readonly now?: number
  /** Injectable PID liveness probe. Default: {@link pidAlive}. */
  readonly isPidAlive?: (pid: number) => boolean
  /** Injectable start-time reader (epoch ms). Default: {@link readProcessStartTimeMs}. */
  readonly readStartTime?: (pid: number) => number | null
  /** Override lease directory path. Default: `${sockPath}.leases`. */
  readonly leaseDir?: string
}

/** Outcome of {@link sweepLeases}. */
export interface SweepLeasesResult {
  /** Number of live leases remaining after sweeping stale files. */
  readonly live: number
  /** Number of stale lease files removed during the sweep. */
  readonly removed: number
  /** Sorted PIDs of live lease holders remaining. */
  readonly livePids: readonly number[]
}

/** Handle for a session-owned lease on a shared multi-session daemon. */
export interface SessionLeaseHandle {
  /** Socket path the lease belongs to. */
  readonly sockPath: string
  /** Owner PID of this lease. */
  readonly pid: number
  /** Full path to the lease file `<sock>.leases/<pid>`. */
  readonly path: string
  /** Rewrite the lease file with a fresh timestamp. */
  refresh: () => string
  /** Remove the lease file. Idempotent. */
  release: () => void
  /** Alias of {@link release} for plugin `dispose()` hooks. Idempotent. */
  dispose: () => void
}

let cachedOwnStartTime: number | null | undefined

/**
 * True when `pid` names an existing process (`kill(pid, 0)` succeeds or throws `EPERM`).
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Read a process's creation time as epoch ms via `ps -o lstart=` in UTC, or `null`
 * if the process does not exist or `ps` is unavailable. Caches the result for
 * `process.pid` so repeated lease refreshes do not spawn subprocesses.
 */
export function readProcessStartTimeMs(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (pid === process.pid && cachedOwnStartTime !== undefined) {
    return cachedOwnStartTime
  }
  let result: number | null = null
  try {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    })
    if (r.status === 0) {
      const raw = (r.stdout ?? "").trim()
      if (raw !== "") {
        const ms = new Date(`${raw} UTC`).getTime()
        if (Number.isFinite(ms)) result = ms
      }
    }
  } catch {
    result = null
  }
  if (pid === process.pid) cachedOwnStartTime = result
  return result
}

/**
 * Return the lease directory for `sockPath`: `overrideDir` when non-empty,
 * otherwise `${sockPath}.leases`.
 */
export function leaseDirForSocket(sockPath: string, overrideDir?: string): string {
  return overrideDir !== undefined && overrideDir !== "" ? overrideDir : `${sockPath}.leases`
}

/**
 * Acquire (create or overwrite) the lease file `<sock>.leases/<pid>` containing
 * `{"pid", "startTime", "time"}` JSON. Returns the lease file path.
 */
export function acquireLease(sockPath: string, opts: AcquireLeaseOptions = {}): string {
  const dir = leaseDirForSocket(sockPath, opts.leaseDir)
  mkdirSync(dir, { recursive: true })
  const pid = opts.pid ?? process.pid
  const time = opts.now ?? Date.now()
  const readStart = opts.readStartTime ?? readProcessStartTimeMs
  const startTime = opts.startTime !== undefined ? opts.startTime : readStart(pid)
  const record: DaemonLeaseRecord = { pid, startTime, time }
  const filePath = join(dir, String(pid))
  writeFileSync(filePath, `${JSON.stringify(record)}\n`)
  return filePath
}

/**
 * Refresh the lease timestamp for `pid` (default: `process.pid`) on `sockPath`.
 * Returns the lease file path.
 */
export function refreshLease(
  sockPath: string,
  pid: number = process.pid,
  opts: Omit<AcquireLeaseOptions, "pid"> = {},
): string {
  return acquireLease(sockPath, { ...opts, pid })
}

/**
 * Release (unlink) the lease file for `pid` (default: `process.pid`) on `sockPath`.
 * Returns `true` when the file was removed, `false` when already absent or unreadable.
 */
export function releaseLease(
  sockPath: string,
  pid: number = process.pid,
  opts: ReleaseLeaseOptions = {},
): boolean {
  const filePath = join(leaseDirForSocket(sockPath, opts.leaseDir), String(pid))
  try {
    unlinkSync(filePath)
    return true
  } catch {
    return false
  }
}

interface ParsedLease {
  readonly time: number | undefined
  readonly startTime: number | null
}

function readLeaseFile(filePath: string): ParsedLease {
  let time: number | undefined
  let startTime: number | null = null
  try {
    const raw = readFileSync(filePath, "utf8").trim()
    if (raw !== "") {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed === "number" && Number.isFinite(parsed)) {
        time = parsed
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as { time?: unknown; startTime?: unknown }
        if (typeof obj.time === "number" && Number.isFinite(obj.time)) time = obj.time
        if (typeof obj.startTime === "number" && Number.isFinite(obj.startTime)) {
          startTime = obj.startTime
        }
      }
    }
  } catch {
    // Non-JSON or torn file: fall back to mtime below.
  }
  if (time === undefined) {
    try {
      time = statSync(filePath).mtimeMs
    } catch {
      time = undefined
    }
  }
  return { time, startTime }
}

function isLeaseLive(
  pid: number,
  filePath: string,
  maxAgeMs: number,
  now: number,
  isPidAlive: (pid: number) => boolean,
  readStartTime: (pid: number) => number | null,
): boolean {
  const { time, startTime } = readLeaseFile(filePath)
  if (maxAgeMs > 0 && time !== undefined && now - time > maxAgeMs) return false
  if (!isPidAlive(pid)) return false
  if (startTime !== null) {
    const liveStart = readStartTime(pid)
    if (liveStart !== null && Math.abs(liveStart - startTime) > START_TIME_TOLERANCE_MS) {
      return false
    }
  }
  return true
}

/**
 * Sweep stale lease files in `<sock>.leases` (dead PIDs, reused PIDs whose start
 * time changed, and leases older than `maxAgeMs`, default 24 h) and return the
 * count and sorted PIDs of remaining live leases.
 */
export function sweepLeases(
  sockPath: string,
  opts: SweepLeasesOptions = {},
): SweepLeasesResult {
  const dir = leaseDirForSocket(sockPath, opts.leaseDir)
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_LEASE_MAX_AGE_MS
  const now = opts.now ?? Date.now()
  const alive = opts.isPidAlive ?? pidAlive
  const readStart = opts.readStartTime ?? readProcessStartTimeMs

  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { live: 0, removed: 0, livePids: [] }
  }

  const livePids: number[] = []
  let removed = 0
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const filePath = join(dir, name)
    if (isLeaseLive(pid, filePath, maxAgeMs, now, alive, readStart)) {
      livePids.push(pid)
      continue
    }
    try {
      unlinkSync(filePath)
      removed++
    } catch {
      // Another sweeper removed it first.
    }
  }
  livePids.sort((a, b) => a - b)
  return { live: livePids.length, removed, livePids }
}

/**
 * Count live leases in `<sock>.leases` without removing any files on disk.
 */
export function countLiveLeases(sockPath: string, opts: SweepLeasesOptions = {}): number {
  const dir = leaseDirForSocket(sockPath, opts.leaseDir)
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_LEASE_MAX_AGE_MS
  const now = opts.now ?? Date.now()
  const alive = opts.isPidAlive ?? pidAlive
  const readStart = opts.readStartTime ?? readProcessStartTimeMs

  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }

  let live = 0
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const filePath = join(dir, name)
    if (isLeaseLive(pid, filePath, maxAgeMs, now, alive, readStart)) live++
  }
  return live
}

/**
 * Decide whether a boot sweep may clean up a wedged shared daemon on `sockPath`.
 *
 * Returns `true` ONLY when `isWedged` is `true` AND zero live sessions hold a
 * lease after sweeping dead/expired lease entries. Never approves killing a
 * daemon while any live sibling session holds a lease.
 */
export function shouldBootSweep(
  sockPath: string,
  isWedged: boolean,
  opts: SweepLeasesOptions = {},
): boolean {
  if (!isWedged) return false
  return sweepLeases(sockPath, opts).live === 0
}

/**
 * Acquire a session-scoped lease handle on `sockPath`.
 *
 * Pure filesystem utility: registers no process-global event listeners.
 * Call `handle.dispose()` (or `handle.release()`) from plugin `dispose()` hooks
 * (or host-level exit handlers) to remove only this session's lease without
 * signaling the shared daemon.
 */
export function createSessionLeaseHandle(
  sockPath: string,
  opts: AcquireLeaseOptions = {},
): SessionLeaseHandle {
  const pid = opts.pid ?? process.pid
  const readStart = opts.readStartTime ?? readProcessStartTimeMs
  const startTime = opts.startTime !== undefined ? opts.startTime : readStart(pid)
  const leaseDir = opts.leaseDir
  const path = acquireLease(sockPath, {
    pid,
    startTime,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(leaseDir !== undefined ? { leaseDir } : {}),
  })

  let released = false
  const release = (): void => {
    if (released) return
    released = true
    releaseLease(sockPath, pid, leaseDir !== undefined ? { leaseDir } : {})
  }

  return {
    sockPath,
    pid,
    path,
    refresh: () =>
      acquireLease(sockPath, {
        pid,
        startTime,
        ...(leaseDir !== undefined ? { leaseDir } : {}),
      }),
    release,
    dispose: release,
  }
}
