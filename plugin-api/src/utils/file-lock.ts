/**
 * file-lock.ts : Cooperative file locking for concurrent agents.
 *
 * When multiple cooperating agents share a worktree (the same directory tree
 * mounted into multiple sessions / processes / hosts), concurrent Edit/Write
 * to the same file produces lost-write races: agent A reads C0, agent B reads
 * C0, both compute new content, both write : last writer wins, the first
 * edit is silently lost.
 *
 * This module provides a sibling-lock-file mechanism that gives every cooperating
 * Edit/Write a brief exclusive section around its read-modify-write. The lock
 * is a sibling file `<filePath>.locked` containing JSON metadata about the
 * holder; concurrent acquirers wait with backoff up to a deadline.
 *
 * **Design properties:**
 *
 * - **Complete at first sight.** The record goes to a temp file, and `link(2)`
 *   gives it the lock name. The link fails when the name exists, so exactly one
 *   of N creators wins, and no reader sees an empty or partial record. On a
 *   filesystem with no hard links, `O_CREAT | O_EXCL` plus a write is used.
 * - **Owned by token.** Each acquire writes a random `token`. Release, exit
 *   cleanup, and {@link LockHandle.stillHeld} act only on a lock that has it.
 * - **One at a time in a process.** A queue for each real file path orders the
 *   acquires of one process, also those of one session. There is no reentrancy:
 *   a nested acquire of the same file waits, and then times out.
 * - **Held briefly.** The lock spans the body of `execEdit` / `execWrite` only
 *   : typically under 100ms. There is no notion of "lock for the whole turn".
 * - **Self-healing.** Three crash safety layers: (a) `try/finally` always
 *   releases on tool exit, (b) a process exit hook removes the locks we still
 *   hold on graceful shutdown, (c) the next acquirer breaks a stale lock (see
 *   {@link isStaleLock}), for example one left by a SIGKILL'd process.
 * - **Cooperative, not enforcing.** Agents that bypass Edit/Write (e.g. raw
 *   Bash `sed -i`) are not protected. The lock is a coordination token among
 *   peers who agree to honor it.
 * - **Test seams.** Time, PID-aliveness, process start time, hostname, link,
 *   and sleep are all injectable so unit tests can simulate contention, stale
 *   locks, and time passing without real wall-clock waits.
 *
 * **Known limits.** The break of a stale lock is not atomic (see
 * `removeIfUnchanged`). The lock name comes from the given path, so two
 * processes that use a symlink and its target take two different locks. An
 * incomplete lock with an mtime in the future stays held until that time plus
 * `staleAfterMs`. A lock name that is a symlink, also a dangling one, or not a
 * regular file is never opened or removed: the acquire gives an error at once.
 *
 * **Lock file format** (single-line JSON, UTF-8). An empty file, or the cut start
 * of a record ({@link isCutRecord}), counts as held until its mtime is older than
 * `staleAfterMs`, because an owner can be between the create and the write. After
 * that, a cut record is removed. An empty file stays, because it can be a file of
 * the user, and the acquire gives an error at once. A file with any other
 * content, or above {@link MAX_LOCK_BYTES}, is a file of the user: the acquire
 * gives an error at once, and no code here removes or changes it.
 *
 * ```json
 * {"v":1,"harness":"minimal-agent","sessionId":"18e1e9e6-...",
 *  "pid":12345,"host":"devbox.local","tool":"Edit",
 *  "callId":"toolu_01abc","filePath":"/abs/foo.ts",
 *  "acquiredAt":"2026-05-10T05:45:30-04:00","acquiredAtMs":1715332530123,
 *  "token":"5f0c...","pidStartMs":1715330000000}
 * ```
 *
 * **Companion plugin**: `plugins/file-lock/` ships a `LockStatus` tool and
 * CLI for human-and-model inspection, plus opt-out via
 * `plugins["file-lock"].enabled = false` in `~/.minimal-agent/config.jsonc`.
 *
 * @module file-lock
 */

import { spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"

import { readProcessStartTimeMs } from "./daemon-lease.ts"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lock file format version. Bump on any incompatible change to the holder shape. */
export const LOCK_FORMAT_VERSION = 1

/** Suffix appended to the locked file's path. `<file>.locked`. */
export const LOCK_SUFFIX = ".locked"

/** Default acquire deadline (30 s). */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Default age beyond which a lock is treated as stale (5 min). */
export const DEFAULT_STALE_AFTER_MS = 5 * 60_000

/** Default backoff schedule for retrying contended acquires. Last entry repeats. */
export const DEFAULT_BACKOFF_MS: readonly number[] = [50, 100, 200, 400, 800, 1000]

/** Identifies us in the holder's `harness` field. */
export const HARNESS_NAME = "minimal-agent"

/** `ps` rounds a start time to 1 second. Same tolerance as `daemon-lease.ts`. */
const START_TIME_TOLERANCE_MS = 2_000

/** Never follow a link at the lock name, and never wait for the writer of a pipe. */
const LOCK_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * The largest lock file that we read. A larger one is a file of the user. Our
 * records stay below 26 KiB: the only long value is the path, the OS limits it
 * to 4096 bytes (Linux) or 1024 bytes (macOS), and JSON writes at most 6 bytes
 * for each one. The session id is a UUID, and the host name is short.
 */
const MAX_LOCK_BYTES = 256 * 1024

/** Reads of a lock name that peers replace all the time, before we give up. */
const MAX_INSPECT_TRIES = 20

/** The longest delay that `setTimeout` accepts. A longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Errors of the temp file and link step that the exclusive create can avoid:
 * no hard links on this filesystem, or a temp name that is too long where the
 * lock name itself still fits.
 */
const FALLBACK_CODES: ReadonlySet<string | undefined> = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "ENAMETOOLONG",
])

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Metadata serialized into the lock file. Single-line JSON keeps the read
 * side reasonably atomic on local filesystems (one inode, one buffer).
 */
export interface LockHolder {
  /** Format version. Currently 1. */
  v: number
  /** Always {@link HARNESS_NAME}. A file with a different value is not a lock of ours. */
  harness: string
  /** The agent's session id (UUID). Same as `getSessionId()`. */
  sessionId: string
  /** OS process id of the holder. Combined with `host` it uniquely identifies a process. */
  pid: number
  /** The holder's hostname. Lets stale-detection skip PID probes across hosts. */
  host: string
  /** Tool that acquired the lock, e.g. `"Edit"` or `"Write"`. */
  tool: string
  /** Optional API tool_use id; surfaces in error messages and "stolen lock" diagnostics. */
  callId?: string
  /** Absolute path of the locked file (the lock file itself is `<filePath>.locked`). */
  filePath: string
  /** ISO timestamp at acquire time. Human-readable diagnostic. */
  acquiredAt: string
  /** Milliseconds since epoch at acquire time. Authoritative for age math. */
  acquiredAtMs: number
  /** Random, unique for each acquire: the proof of ownership. Absent in old records. */
  token?: string
  /**
   * Start time of the owner process (epoch ms), which tells a live owner from a
   * reused PID. `null` when the owner could not read it. Absent in old records.
   */
  pidStartMs?: number | null
}

/**
 * Start time of a process (epoch ms), or `null` when it cannot be read. The
 * object form is a zombie: it ended, but its parent did not reap it.
 */
export type ProcessStart = number | null | { zombie: true; startMs: number | null }

/** Tunables for {@link acquireLock}. Most callers use the defaults. */
export interface LockOpts {
  /** Total wait deadline before giving up. Default {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Locks older than this are stale by time. Default {@link DEFAULT_STALE_AFTER_MS}. */
  staleAfterMs?: number
  /** Backoff schedule for retries. Last value repeats. Default {@link DEFAULT_BACKOFF_MS}. */
  backoffMs?: readonly number[]
  /** Last line of the timeout message, in place of the default advice. */
  timeoutHint?: string
  /** Aborts a pending acquire. Throws {@link LockAbortedError}. */
  signal?: AbortSignal
  /**
   * Test seam: time provider, for the lock ages and for the deadline. Default
   * `Date.now` for the ages, and a monotonic clock for the deadline.
   */
  now?: () => number
  /** Test seam: PID liveness probe. Default uses `process.kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean
  /** Test seam: hostname source. Default `os.hostname()`. */
  hostname?: () => string
  /** Test seam: sleep with abort. Default `setTimeout` + AbortSignal. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Test seam: process start time. Default: one `ps` call for each PID. */
  readStartTime?: (pid: number) => ProcessStart
  /** Test seam: hard link. Default `linkSync`. */
  link?: (from: string, to: string) => void
}

/** Returned from a successful {@link acquireLock}. `release()` is idempotent. */
export interface LockHandle {
  /** The protected file. */
  filePath: string
  /** The lock sibling (`<filePath>.locked`). */
  lockPath: string
  /** Holder metadata that was written to disk. */
  holder: LockHolder
  /**
   * True only if the lock file has our token now and we did not release it.
   * Reads the disk on each call, changes nothing, and never throws.
   */
  stillHeld: () => boolean
  /**
   * Release the lock. Idempotent and best-effort: removes the lock file only
   * when it has our token. A missing, incomplete, unreadable, or foreign lock
   * file stays as it is.
   */
  release: () => void
  /**
   * Disposable support for `using` syntax.
   */
  [Symbol.dispose]: () => void
}

/**
 * Thrown by {@link acquireLock} when the deadline is reached without a
 * successful create. The error message is human-readable and lists the
 * holder's session/pid/host so the model or user can decide to retry,
 * inspect, or break the lock.
 */
export class LockTimeoutError extends Error {
  constructor(
    public filePath: string,
    public lockPath: string,
    public holder: LockHolder | null,
    public waitedMs: number,
    public ourNow: () => number,
    hint?: string,
    seen?: LockFileState,
  ) {
    const unknown = unknownHolderText(filePath, lockPath, seen)
    super(formatTimeoutMessage(filePath, holder, waitedMs, ourNow, unknown, hint))
    this.name = "LockTimeoutError"
  }
}

/** Thrown by {@link acquireLock} when its `signal` aborts during a wait. */
export class LockAbortedError extends Error {
  constructor(public filePath: string) {
    super(`Lock acquire aborted for ${filePath}`)
    this.name = "LockAbortedError"
  }
}

// ---------------------------------------------------------------------------
// Lock path / serialization
// ---------------------------------------------------------------------------

/**
 * Compute the sibling lock path for a given file path. The path stays as given:
 * `join` and `resolve` remove `..` as text, so `symlink/../f` would name a
 * folder that is not the one that the OS opens.
 */
export function lockPathFor(filePath: string): string {
  return filePath + LOCK_SUFFIX
}

/** Serialize a holder for the lock file. Single-line JSON + trailing newline. */
export function serializeHolder(h: LockHolder): string {
  return JSON.stringify(h) + "\n"
}

/**
 * A value as `JSON.stringify` writes it. `whole` finds it at the start of a text,
 * and `cut` finds a text that is only the start of it.
 */
interface RecordValue {
  whole: RegExp
  cut: RegExp
}

/** One character in a text value. JSON has only these escapes in its output. */
const TEXT_CHAR = String.raw`(?:[^"\\\p{Cc}]|[\u007f-\u009f]|\\["\\bfnrt]|\\u(?:00(?:0[0-7bef]|1[0-9a-f])|d[89a-f][0-9a-f]{2}))`
const CUT_ESCAPE = String.raw`\\(?:u(?:0(?:0[01]?)?|d(?:[89a-f][0-9a-f]?)?)?)?`
const TEXT_VALUE: RecordValue = {
  whole: new RegExp(`^"${TEXT_CHAR}*"`, "u"),
  cut: new RegExp(`^(?:"${TEXT_CHAR}*(?:${CUT_ESCAPE})?)?$`, "u"),
}
const NUMBER_VALUE: RecordValue = { whole: /^(?:0|[1-9]\d*)/, cut: /^$/ }
const START_VALUE: RecordValue = { whole: /^(?:0|[1-9]\d*|null)/, cut: /^(?:n|nu|nul)?$/ }

/** `last`: a record can end after this field. */
type RecordField = readonly [before: string, value: RecordValue, last?: "last"]

/**
 * Each record that this code writes or wrote: the exact text before each value,
 * in the order of {@link buildHolder}. Old versions wrote no `token` and no
 * `pidStartMs`. `callId` is optional in all versions.
 */
const recordShape = (...callId: RecordField[]): RecordField[] => [
  [`{"v":${LOCK_FORMAT_VERSION},"harness":"${HARNESS_NAME}","sessionId":`, TEXT_VALUE],
  [',"pid":', NUMBER_VALUE],
  [',"host":', TEXT_VALUE],
  [',"tool":', TEXT_VALUE],
  ...callId,
  [',"filePath":', TEXT_VALUE],
  [',"acquiredAt":', TEXT_VALUE],
  [',"acquiredAtMs":', NUMBER_VALUE, "last"],
  [',"token":', TEXT_VALUE, "last"],
  [',"pidStartMs":', START_VALUE, "last"],
]
const RECORD_SHAPES = [recordShape(), recordShape([',"callId":', TEXT_VALUE])]

/** Compare `text` with one shape: a complete record, the start of one, or neither. */
function matchShape(text: string, shape: readonly RecordField[]): "whole" | "cut" | null {
  let rest = text
  for (const [before, value, last] of shape) {
    if (before.startsWith(rest)) return "cut"
    if (!rest.startsWith(before)) return null
    rest = rest.slice(before.length)
    const whole = value.whole.exec(rest)
    if (!whole) return value.cut.test(rest) ? "cut" : null
    rest = rest.slice(whole[0].length)
    if (last && (rest === "}" || rest === "}\n")) return "whole"
  }
  return rest === "" ? "cut" : null
}

/**
 * Parse the text of a lock file. Returns `null` when it is not exactly what
 * {@link serializeHolder} writes or wrote for a holder of {@link buildHolder}:
 * the same version, harness, keys, order, spaces and escapes, with or without
 * the final line break. A JSON file of the user is thus not a lock. `null` does
 * not mean stale: the owner can still be writing (see {@link inspectLockFile}).
 */
export function parseHolder(text: string): LockHolder | null {
  if (!RECORD_SHAPES.some((shape) => matchShape(text, shape) === "whole")) return null
  const holder = JSON.parse(text) as LockHolder
  // Not the same for a number that is too large to be one of ours.
  return JSON.stringify(holder) === text.trimEnd() ? holder : null
}

/**
 * True when `text` is the start of a record that this code writes, cut at any
 * character: a process stopped, or still is, in the middle of the write. Also
 * true for an empty text. The form must be exact, as for {@link parseHolder}.
 */
export function isCutRecord(text: string): boolean {
  return RECORD_SHAPES.some((shape) => matchShape(text, shape) === "cut")
}

/**
 * The text of a lock file, or `null` when the bytes are not UTF-8. A cut can be
 * inside one character: then U+FFFD takes the place of that last part, which
 * {@link isCutRecord} accepts only where a record can have such a character.
 */
function decodeLockText(bytes: Uint8Array): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let text: string
  try {
    text = decoder.decode(bytes, { stream: true })
  } catch {
    return null
  }
  try {
    return text + decoder.decode()
  } catch {
    return `${text}\uFFFD`
  }
}

/** What the user can do about a lock file with no record. It follows "the user". */
function clearAdvice(filePath: string): string {
  return (
    "can remove it or run `LockStatus clear` for this file. " +
    `The \`path\` for LockStatus is ${filePath}.`
  )
}

/** The error for an empty file that is too old to be a lock in the making. */
function emptyFileError(filePath: string, lockPath: string): Error {
  return new Error(
    `${lockPath} is empty. It can be a file of the user, or a lock that a stopped process left. ` +
      `Nothing was changed. The user ${clearAdvice(filePath)}`,
  )
}

/** What a timeout says when there is no known holder. */
function unknownHolderText(filePath: string, lockPath: string, seen?: LockFileState): string {
  if (seen?.kind !== "incomplete") return "Current holder unknown."
  const what = seen.text === "" ? "is empty" : "has only the start of a lock record"
  return (
    `Current holder unknown: the lock file ${lockPath} ${what}. ` +
    `A process can be writing it now. Nothing was changed. If it stays, the user ${clearAdvice(filePath)}`
  )
}

/**
 * Build a fresh holder for the calling process, with a new token. Caller
 * supplies the session id (from `metadata.getSessionId()` in production) and
 * the tool name; the rest is read from `process` + `os`. `pidStartMs` is only
 * recorded when given, because the default read of it starts a subprocess.
 */
export function buildHolder(args: {
  sessionId: string
  tool: string
  filePath: string
  callId?: string
  harness?: string
  host?: string
  now?: () => number
  pidStartMs?: number | null
}): LockHolder {
  const nowMs = (args.now ?? Date.now)()
  return {
    v: LOCK_FORMAT_VERSION,
    harness: args.harness ?? HARNESS_NAME,
    sessionId: args.sessionId,
    pid: process.pid,
    host: args.host ?? hostname(),
    tool: args.tool,
    callId: args.callId,
    filePath: args.filePath,
    acquiredAt: new Date(nowMs).toISOString(),
    acquiredAtMs: nowMs,
    token: crypto.randomUUID(),
    ...(args.pidStartMs !== undefined ? { pidStartMs: args.pidStartMs } : {}),
  }
}

// ---------------------------------------------------------------------------
// Stale detection
// ---------------------------------------------------------------------------

/** Inputs to {@link isStaleLock}. Time, probes, and our hostname are injectable for tests. */
export interface IsStaleArgs {
  staleAfterMs: number
  ourHost: string
  pidAlive: (pid: number) => boolean
  now: () => number
  /** Process start time reader. Default: one `ps` call. */
  readStartTime?: (pid: number) => ProcessStart
}

/**
 * Decide whether an existing holder is stale and may be unlinked by the
 * caller before retry:
 *
 * 1. **Same host, dead PID** (`process.kill(pid, 0)` → ESRCH): stale. The
 *    holder process died without releasing.
 * 2. **Same host, live PID, recorded `pidStartMs`:** age alone never breaks
 *    it, because a slow owner still writes. Past `staleAfterMs`, a different
 *    start time shows a reused PID, and a zombie is a dead owner: stale. An
 *    unreadable start time proves nothing: held.
 * 3. **Other host, or no `pidStartMs`:** stale when older than
 *    `staleAfterMs`. We cannot identify the owner, so age is all we have.
 */
export function isStaleLock(
  holder: LockHolder,
  args: IsStaleArgs,
): { stale: boolean; reason?: string } {
  const sameHost = holder.host === args.ourHost
  if (sameHost && !args.pidAlive(holder.pid)) {
    return { stale: true, reason: `holder pid ${holder.pid} not alive on this host` }
  }
  const age = args.now() - holder.acquiredAtMs
  if (age <= args.staleAfterMs) return { stale: false }
  if (sameHost && holder.pidStartMs != null) {
    // Only here, past the age limit: the read starts a `ps` process.
    const start = (args.readStartTime ?? readProcessStart)(holder.pid)
    const zombie = typeof start === "object" && start !== null
    const startMs = zombie ? start.startMs : start
    if (startMs !== null && Math.abs(startMs - holder.pidStartMs) > START_TIME_TOLERANCE_MS) {
      return { stale: true, reason: `holder pid ${holder.pid} is a different process now` }
    }
    if (zombie) return { stale: true, reason: `holder pid ${holder.pid} is a zombie` }
    return { stale: false }
  }
  return {
    stale: true,
    reason: `holder is ${Math.round(age / 1000)}s old (>${Math.round(args.staleAfterMs / 1000)}s threshold)`,
  }
}

/**
 * {@link readProcessStartTimeMs}, plus the zombie state from the same `ps` call.
 * A zombie still answers `kill(pid, 0)`, so {@link defaultPidAlive} is true for it.
 */
function readProcessStart(pid: number): ProcessStart {
  // That module keeps the start time of our own process.
  if (pid === process.pid) return readProcessStartTimeMs(pid)
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const ps = spawnSync("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    })
    const [, state, started] = /^\s*(\S+)\s+(\S.*)/.exec(ps.stdout ?? "") ?? []
    if (ps.status !== 0 || state === undefined) return null
    const ms = Date.parse(`${started?.trim()} UTC`)
    const startMs = Number.isFinite(ms) ? ms : null
    return state.startsWith("Z") ? { zombie: true, startMs } : startMs
  } catch {
    return null
  }
}

/** Default same-host PID probe. ESRCH → not alive; EPERM → alive but unsignalable. */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    // EPERM: process exists but we can't signal it. Treat as alive.
    return true
  }
}

// ---------------------------------------------------------------------------
// Lock file state
// ---------------------------------------------------------------------------

/**
 * What is at the lock path now. `fileId` (device, inode, mtime) and `text`
 * identify the exact file that was read. `incomplete` is an empty file or a cut
 * record. `foreign` has other text, or is too large and was not read: it is a
 * file of the user, never remove it. `because` tells why a new try cannot help:
 * the `type` is not a regular file, or we have no `access` to read it.
 */
export type LockFileState =
  | { kind: "missing" }
  | { kind: "record"; holder: LockHolder; fileId: string; text: string }
  | { kind: "incomplete"; mtimeMs: number; fileId: string; text: string }
  | { kind: "foreign" }
  | { kind: "unreadable"; err: Error; because?: "type" | "access" }

/** Identity of an open file: a replaced file gets a different one. */
function statOpenFile(fd: number) {
  const { dev, ino, mtimeNs, mtimeMs, size } = fstatSync(fd, { bigint: true })
  return { fileId: `${dev}:${ino}:${mtimeNs}`, mtimeMs: Number(mtimeMs), dev, ino, size }
}

/**
 * Read the lock file and tell apart the cases that {@link readLockFile} joins
 * into `null`. Never throws. Only ENOENT means "missing": each other error
 * (for example EACCES) can hide the lock of a live peer. A symlink or another
 * type that is not a regular file is "unreadable", and is not opened. Links in
 * the parent folders are permitted.
 */
export function inspectLockFile(lockPath: string): LockFileState {
  for (let i = 0; i < MAX_INSPECT_TRIES; i++) {
    const state = inspectOnce(lockPath)
    if (state !== "replaced") return state
  }
  // Also when a filesystem gives a different inode number for each call.
  const err = new Error(`${lockPath} is a different file at each look`)
  return { kind: "unreadable", err }
}

/** One look. `"replaced"` when a peer changed the file between the two steps. */
function inspectOnce(lockPath: string): LockFileState | "replaced" {
  let fd: number | null = null
  try {
    const named = lstatSync(lockPath, { bigint: true })
    if (!named.isFile()) {
      const what = named.isSymbolicLink() ? "a symbolic link" : "not a regular file"
      return { kind: "unreadable", err: new Error(`${lockPath} is ${what}`), because: "type" }
    }
    // One descriptor, so the identity and the text are from the same file.
    fd = openSync(lockPath, LOCK_OPEN_FLAGS)
    const { fileId, mtimeMs, dev, ino, size } = statOpenFile(fd)
    if (dev !== named.dev || ino !== named.ino) return "replaced"
    if (size > MAX_LOCK_BYTES) return { kind: "foreign" }
    const text = decodeLockText(readFileSync(fd))
    if (text === null) return { kind: "foreign" }
    const holder = parseHolder(text)
    if (holder) return { kind: "record", holder, fileId, text }
    return isCutRecord(text) ? { kind: "incomplete", mtimeMs, fileId, text } : { kind: "foreign" }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { kind: "missing" }
    // A link took the place of the file. The next look reports it.
    if (code === "ELOOP" && fd === null) return "replaced"
    const because = code === "EACCES" || code === "EPERM" ? "access" : undefined
    return { kind: "unreadable", err: e as Error, because }
  } finally {
    if (fd !== null) closeQuietly(fd)
  }
}

/** Read+parse the lock file. Returns null on missing, malformed, or unreadable. */
export function readLockFile(lockPath: string): LockHolder | null {
  const state = inspectLockFile(lockPath)
  return state.kind === "record" ? state.holder : null
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // ignore
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // ignore
  }
}

/** True when the lock file has a complete record with `token`. */
function hasToken(lockPath: string, token: string): boolean {
  const state = inspectLockFile(lockPath)
  return state.kind === "record" && state.holder.token === token
}

/**
 * Remove the lock file only if it has our `token`. When we cannot remove or
 * read our own lock, keep the token in {@link shared}: the lock names a live
 * process, so no other rule would recover it.
 */
function removeOwnLock(lockPath: string, token: string): void {
  const state = inspectLockFile(lockPath)
  if (state.kind === "unreadable") shared.leakedTokens.add(token)
  if (state.kind !== "record" || state.holder.token !== token) return
  try {
    unlinkSync(lockPath)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") shared.leakedTokens.add(token)
  }
}

/**
 * Remove a lock that `seen` shows as abandoned, if the file is still the same.
 *
 * NOT ATOMIC. POSIX has no "unlink if unchanged". A peer can replace the file
 * between this read and the unlink, and then we remove the lock of that peer.
 * The read and the unlink have no `await` between them, so the window is a few
 * microseconds. {@link LockHandle.stillHeld} lets an owner find out.
 */
function removeIfUnchanged(lockPath: string, seen: LockFileState): void {
  if (seen.kind !== "record" && seen.kind !== "incomplete") return
  const cur = inspectLockFile(lockPath)
  if (cur.kind !== seen.kind || cur.fileId !== seen.fileId || cur.text !== seen.text) return
  try {
    unlinkSync(lockPath)
    if (seen.kind === "record" && seen.holder.token) shared.leakedTokens.delete(seen.holder.token)
  } catch {
    // The caller sleeps and tries again, up to its deadline.
  }
}

// ---------------------------------------------------------------------------
// Single-attempt acquire (no waiting)
// ---------------------------------------------------------------------------

/** One attempt to create the lock file atomically. */
export type TryResult =
  | { ok: true; handle: LockHandle; cleanupPath: string }
  | { ok: false; reason: "exists"; existing: LockHolder | null; state: LockFileState }
  | { ok: false; reason: "io"; err: Error }

/**
 * True when the lock name is a link to our temp file. The token alone is not
 * proof: the file must also be the same one (device and inode).
 *
 * LIMIT: a network filesystem can report unstable inode numbers. Then we do not
 * claim our own lock, and it stays until this process ends. The result is a
 * wait or an error, never a wrong claim.
 */
function isOurLink(tmpPath: string, lockPath: string, token: string): boolean {
  if (!hasToken(lockPath, token)) return false
  try {
    const tmp = lstatSync(tmpPath, { bigint: true })
    const lock = lstatSync(lockPath, { bigint: true })
    return tmp.dev === lock.dev && tmp.ino === lock.ino
  } catch {
    return false
  }
}

/**
 * Make `text`, which has `token`, visible at `lockPath` in one step. Throws
 * EEXIST when the lock name exists.
 */
function publishLock(
  lockPath: string,
  text: string,
  token: string,
  link: (from: string, to: string) => void,
): void {
  // A suffix keeps the temp file in the folder of the lock, also for a path with
  // `symlink/../`. It must not end in `.locked`, or lock listings show it.
  const tmpPath = `${lockPath}.${crypto.randomUUID().slice(0, 13)}.tmp`
  try {
    writeFileSync(tmpPath, text, { flag: "wx" })
    link(tmpPath, lockPath)
    return
  } catch (e) {
    // A network filesystem can make the link and still report an error, for
    // example when the reply is lost. Check before the temp file is removed.
    if (isOurLink(tmpPath, lockPath, token)) return
    if (!FALLBACK_CODES.has((e as NodeJS.ErrnoException).code)) throw e
  } finally {
    unlinkQuietly(tmpPath)
  }
  // EPERM can also be a real permission error: then this create fails too,
  // with an error that names the lock file.
  createExclusive(lockPath, text)
}

/** Fallback publish: a peer can see the file before its record is complete. */
function createExclusive(lockPath: string, text: string): void {
  const fd = openSync(lockPath, "wx")
  try {
    writeFileSync(fd, text)
  } catch (e) {
    // For example ENOSPC. Do not leave a partial lock that blocks each peer
    // until it is old, but remove only the file that we created.
    const ours = statOpenFile(fd).fileId
    const cur = inspectLockFile(lockPath)
    if ("fileId" in cur && cur.fileId === ours) unlinkQuietly(lockPath)
    throw e
  } finally {
    closeQuietly(fd)
  }
}

/**
 * The lock path with the links of its folder resolved. A link in the given path
 * can change while we hold the lock, and then only this path finds our lock. A
 * change between the create and this call is not covered.
 */
function resolveCleanupPath(lockPath: string): string {
  try {
    return join(realpathSync.native(dirname(lockPath)), basename(lockPath))
  } catch {
    return lockPath
  }
}

/**
 * Attempt to atomically create the lock file with the given holder content and
 * a new token. A token in `holder` is ignored: `handle.holder` has the real one.
 * A holder that is not in our exact form is an "io" error: no peer would know
 * its file as a lock, and we could not release it.
 *
 * - Returns `{ok: true, handle, cleanupPath}` if we won the create.
 *   `cleanupPath` is only for the removal of the lock.
 * - Returns `{ok: false, reason: "exists", existing, state}` when the lock name
 *   exists. `existing` is the parsed holder, or `null` when there is no valid
 *   record; `state` tells why.
 * - Returns `{ok: false, reason: "io", err}` for any other filesystem error,
 *   also when the existing lock cannot be read, or is a file of the user.
 *
 * This does not wait and does not enter the queue of the process. Use
 * {@link acquireLock} for that.
 */
export function tryAcquireOnce(
  filePath: string,
  holder: LockHolder,
  opts: { onRelease?: (lockPath: string) => void; link?: LockOpts["link"] } = {},
): TryResult {
  const lockPath = lockPathFor(filePath)
  const token = crypto.randomUUID()
  const owned = { ...holder, token }
  if (filePath.endsWith("/")) {
    // The lock would go INTO that path, and the `mkdirSync` below would make a
    // folder with the name of the file.
    const err = new Error(`cannot lock ${filePath}: a path with a final slash is not a file`)
    return { ok: false, reason: "io", err }
  }
  // Ensure the parent dir exists. `Write` may target a file under a not-yet-
  // -created directory; without this the lock create would race ahead of the
  // executor's own `mkdirSync`.
  try {
    mkdirSync(dirname(lockPath), { recursive: true })
  } catch (e) {
    return { ok: false, reason: "io", err: e as Error }
  }
  const record = serializeHolder(owned)
  if (parseHolder(record) === null) {
    const err = new Error(`cannot lock ${filePath}: the holder is not in the form of a lock record`)
    return { ok: false, reason: "io", err }
  }
  try {
    publishLock(lockPath, record, token, opts.link ?? linkSync)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
      return { ok: false, reason: "io", err: e as Error }
    }
    const state = inspectLockFile(lockPath)
    const wayOut = `Nothing was changed. The user must move or rename it before ${filePath} can be edited.`
    if (state.kind === "unreadable") {
      let text = `cannot read the lock file ${lockPath}: ${state.err.message}`
      if (state.because === "type") text += `. ${wayOut}`
      if (state.because === "access") {
        text +=
          ". It can be a lock of another user of this computer. Nothing was changed. " +
          `The user must examine it before ${filePath} can be edited.`
      }
      return { ok: false, reason: "io", err: new Error(text, { cause: state.err }) }
    }
    if (state.kind === "foreign") {
      const err = new Error(`${lockPath} is not a lock of ours: it has other content. ${wayOut}`)
      return { ok: false, reason: "io", err }
    }
    const existing = state.kind === "record" ? state.holder : null
    return { ok: false, reason: "exists", existing, state }
  }
  const cleanupPath = resolveCleanupPath(lockPath)
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    removeOwnLock(cleanupPath, token)
    opts.onRelease?.(lockPath)
  }
  return {
    ok: true,
    cleanupPath,
    handle: {
      filePath,
      lockPath,
      holder: owned,
      // The given path, not `cleanupPath`: after a change of a link in it, the
      // file that the caller writes is not the file that we locked.
      stillHeld: () => !released && hasToken(lockPath, token),
      release,
      [Symbol.dispose]: release,
    },
  }
}

// ---------------------------------------------------------------------------
// In-process queue
// ---------------------------------------------------------------------------

/** The acquires of one file in this process. The entry exists while one is active. */
interface LockQueue {
  /** Grant functions of the waiters, first in, first out. */
  waiters: Array<() => void>
  /** The record of the current owner, for the timeout message of a waiter. */
  holder: LockHolder | null
}

/** State that all copies of this module in one process share. */
interface SharedLockState {
  queues: Map<string, LockQueue>
  /** Tokens of our own locks that we could not remove at release. */
  leakedTokens: Set<string>
}

/**
 * `Symbol.for` gives the same key in each copy of this module, as for
 * {@link SIGNAL_FANOUT}. Two copies must agree on the shape of the value: use a
 * new name when {@link SharedLockState} changes.
 */
const SHARED_STATE: unique symbol = Symbol.for("minimal-agent.file-lock-state.v1")

const globalState = globalThis as { [SHARED_STATE]?: SharedLockState }
globalState[SHARED_STATE] ??= { queues: new Map(), leakedTokens: new Set() }
const shared: SharedLockState = globalState[SHARED_STATE]

/**
 * One key for each real file, so that a symlink and its target share a queue.
 * For a path that does not exist yet, resolve the nearest folder that does.
 *
 * Only `realpathSync.native` follows the OS. The plain `realpathSync` of Bun
 * removes `..` as text before it resolves the links. The `join` here is safe:
 * `tail` starts at a name that does not exist, so no link is in it.
 *
 * LIMIT: a dangling symlink does not resolve, so it and its missing target have
 * different keys.
 */
function queueKeyFor(filePath: string): string {
  let head = filePath
  let tail = ""
  while (true) {
    try {
      return join(realpathSync.native(head), tail)
    } catch {
      const parent = dirname(head)
      if (parent === head) return filePath
      tail = join(basename(head), tail)
      head = parent
    }
  }
}

/** A place in the queue of one file. */
interface QueueTicket {
  key: string
  queue: LockQueue
  /** True when it is our turn. */
  granted: () => boolean
  /** Resolves when it is our turn. */
  turn: Promise<void>
  /** Give the turn to the next waiter, or leave the line. Idempotent. */
  leave: () => void
}

function enterQueue(key: string): QueueTicket {
  const active = shared.queues.get(key)
  const queue: LockQueue = active ?? { waiters: [], holder: null }
  const { promise: turn, resolve: wake } = Promise.withResolvers<void>()
  let granted = false
  let left = false
  const grant = (): void => {
    granted = true
    wake()
  }
  if (active) {
    queue.waiters.push(grant)
  } else {
    shared.queues.set(key, queue)
    grant()
  }
  const leave = (): void => {
    if (left) return
    left = true
    if (!granted) {
      queue.waiters.splice(queue.waiters.indexOf(grant), 1)
      return
    }
    queue.holder = null
    const next = queue.waiters.shift()
    if (next) next()
    else if (shared.queues.get(key) === queue) shared.queues.delete(key)
  }
  return { key, queue, granted: () => granted, turn, leave }
}

// ---------------------------------------------------------------------------
// Process-wide cleanup
// ---------------------------------------------------------------------------

/**
 * The locks that the current process holds: token to cleanup path. Populated on
 * acquire, cleared on release. The exit hook walks this map on
 * `exit`/SIGINT/SIGTERM and removes anything left behind, so a tidy
 * shutdown doesn't leave PID-stale locks for the next acquirer to break.
 * It checks the token first: a peer can have replaced our lock.
 *
 * NOTE: `process.on("exit", ...)` only runs on graceful exit. SIGKILL,
 * OOM, and kernel panics bypass it : those are handled by the next
 * acquirer's PID-based stale detection (layer 3).
 */
const heldLocks = new Map<string, string>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  const cleanup = (): void => {
    for (const [token, path] of heldLocks) removeOwnLock(path, token)
    heldLocks.clear()
  }
  process.on("exit", cleanup)
  process.on("SIGINT", lockSignalListener("SIGINT", 130, cleanup))
  process.on("SIGTERM", lockSignalListener("SIGTERM", 143, cleanup))
}

/**
 * Shared marker on each signal fan-out listener: a listener that only
 * cleans up and never owns the signal. `Symbol.for` gives the same symbol
 * in each module, so the plugin fan-outs (ma-hooks `engine/runner.ts`,
 * ma-background `lib/registry.ts`) and this module see each other's tag
 * without an import. Keep the name identical.
 */
export const SIGNAL_FANOUT: unique symbol = Symbol.for("minimal-agent.signal-fanout")

/** A signal listener that can have the {@link SIGNAL_FANOUT} tag. */
type FanOutListener = ((...args: unknown[]) => void) & { [SIGNAL_FANOUT]?: true }

/** The number of `sig` listeners with no fan-out tag: they own the signal. */
export function signalOwnerCount(sig: NodeJS.Signals): number {
  const ls = process.listeners(sig) as FanOutListener[]
  return ls.filter((l) => l[SIGNAL_FANOUT] !== true).length
}

/**
 * The SIGINT/SIGTERM listener of the lock table. It is a fan-out (tagged
 * with {@link SIGNAL_FANOUT}). Thus it never counts as an owner, and the
 * plugin fan-outs never count it as an owner:
 *
 * 1. An untagged listener exists (for example a headless run that wraps up
 *    on SIGTERM, or the TUI on SIGINT): that listener owns the signal and
 *    ends the process. Do nothing. The `exit` hook releases the locks.
 * 2. Only fan-outs exist: release the locks, then exit with 130/143 (POSIX
 *    convention). `process.exit` fires the `exit` event, so the `exit`
 *    hooks of the other fan-outs also run.
 *
 * A fan-out defers only to an untagged listener. Thus no two fan-outs can
 * defer to each other forever.
 */
function lockSignalListener(
  sig: "SIGINT" | "SIGTERM",
  code: number,
  cleanup: () => void,
): FanOutListener {
  const listener: FanOutListener = (): void => {
    if (signalOwnerCount(sig) > 0) return
    cleanup()
    process.exit(code)
  }
  listener[SIGNAL_FANOUT] = true
  return listener
}

/** Test seam: forget the exit hook, the queues, and the leaked tokens. NOT safe in production. */
export function _resetForTests(): void {
  heldLocks.clear()
  shared.queues.clear()
  shared.leakedTokens.clear()
  exitHookInstalled = false
}

/** Test seam: peek at the cleanup paths of the held locks. */
export function _heldLocksSnapshot(): string[] {
  return [...heldLocks.values()]
}

/** Test seam: the number of files that have an in-process queue. */
export function _queueCountForTests(): number {
  return shared.queues.size
}

// ---------------------------------------------------------------------------
// Sleep
// ---------------------------------------------------------------------------

/** Default sleep: setTimeout + abort listener. Resolves on time, rejects on abort. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LockAbortedError(""))
      return
    }
    const t = setTimeout(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(t)
      reject(new LockAbortedError(""))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// ---------------------------------------------------------------------------
// Wait + retry acquire (the public path)
// ---------------------------------------------------------------------------

/**
 * Acquire an exclusive lock on `filePath`, waiting until success or deadline.
 *
 * Algorithm:
 *
 * 1. Wait for our turn in the queue of this process for the real file. If the
 *    path leads to a different file after the wait, go to the queue of that file.
 * 2. Try to atomically create `<filePath>.locked`.
 * 3. When the lock name exists, look at the lock file. If its owner is gone
 *    ({@link isStaleLock}), or it is a cut record and is older than
 *    `staleAfterMs`, or it is a lock that this process failed to remove, then
 *    break it. In all cases sleep with backoff and go to 2.
 * 4. On another IO error, a lock file that we cannot read (also a symlink), a
 *    file of the user with the lock name, or an empty file older than
 *    `staleAfterMs`: throw. The caller must not run.
 *
 * One deadline and one abort signal cover all waits. After the deadline,
 * throw {@link LockTimeoutError}. On abort, throw {@link LockAbortedError}.
 *
 * NOT REENTRANT: an acquire of a file inside the locked section of the same
 * file waits for itself, and then times out.
 *
 * The `args` record carries the holder identity (`sessionId`, `tool`, and
 * optional `callId`) written into the lock file. A `harness` that is not
 * {@link HARNESS_NAME} is an error. `opts` carries
 * tunables and test seams.
 *
 * @param filePath - absolute path of the file to be edited / written
 */
export async function acquireLock(
  filePath: string,
  args: { sessionId: string; tool: string; callId?: string; harness?: string },
  opts: LockOpts = {},
): Promise<LockHandle> {
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  const now = opts.now ?? Date.now
  // Not the wall clock: a step back of it would make the wait longer.
  const elapsed = opts.now ?? (() => performance.now())
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const sleep = opts.sleep ?? defaultSleep
  const readStartTime = memoize(opts.readStartTime ?? readProcessStart)
  const ourHost = (opts.hostname ?? hostname)()
  const lockPath = lockPathFor(filePath)
  const startMs = elapsed()
  const deadline = startMs + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const timeoutError = (holder: LockHolder | null, seen?: LockFileState): LockTimeoutError => {
    const waitedMs = Math.round(elapsed() - startMs)
    return new LockTimeoutError(filePath, lockPath, holder, waitedMs, now, opts.timeoutHint, seen)
  }

  if (opts.signal?.aborted) throw new LockAbortedError(filePath)
  installExitHook()

  // An empty file can be a lock that a process was making, or a file of the user
  // (`touch deploy.locked`), and nothing in it tells which. So we never remove it.
  // REMAINING RISK: a process that stops between the create and the write leaves an
  // empty lock, which blocks each edit of the file until the user clears it. Only
  // the create with no hard link has this gap.
  const isOldEmpty = (state: LockFileState): boolean =>
    state.kind === "incomplete" && state.text === "" && now() - state.mtimeMs > staleAfterMs

  const isAbandoned = (state: LockFileState): boolean => {
    if (state.kind === "incomplete") {
      return state.text !== "" && now() - state.mtimeMs > staleAfterMs
    }
    if (state.kind !== "record") return false
    if (state.holder.token && shared.leakedTokens.has(state.holder.token)) return true
    return isStaleLock(state.holder, { staleAfterMs, ourHost, pidAlive, now, readStartTime }).stale
  }

  let ticket = enterQueue(queueKeyFor(filePath))
  try {
    while (true) {
      if (!ticket.granted()) {
        await waitForTurn(ticket, deadline - elapsed(), sleep, opts.signal)
        if (!ticket.granted()) throw timeoutError(ticket.queue.holder)
      }
      // A link in the path can change during the wait. A change after this check
      // stays possible: then we hold the turn of the old file, and only the lock
      // file protects the new one.
      const key = queueKeyFor(filePath)
      if (key === ticket.key) break
      ticket.leave()
      // Ends the loop when the link changes again and again.
      if (elapsed() >= deadline) throw timeoutError(null)
      ticket = enterQueue(key)
    }
    const turn = ticket
    for (let attempt = 0; ; attempt++) {
      if (opts.signal?.aborted) throw new LockAbortedError(filePath)
      const ownStart = readStartTime(process.pid)
      const holder = buildHolder({
        ...args,
        filePath,
        host: ourHost,
        now,
        pidStartMs: typeof ownStart === "number" ? ownStart : null,
      })
      let token = ""
      const result = tryAcquireOnce(filePath, holder, {
        link: opts.link,
        onRelease: () => {
          heldLocks.delete(token)
          turn.leave()
        },
      })
      if (result.ok) {
        // The token on disk, which is not the one of `holder`.
        token = result.handle.holder.token as string
        heldLocks.set(token, result.cleanupPath)
        turn.queue.holder = result.handle.holder
        return result.handle
      }
      if (result.reason === "io") throw result.err
      if (isOldEmpty(result.state)) throw emptyFileError(filePath, lockPath)
      if (isAbandoned(result.state)) removeIfUnchanged(lockPath, result.state)
      // Sleep after a break too. A break can fail each time (for example in a
      // read-only folder), and a loop with no sleep would block the process.
      const remaining = deadline - elapsed()
      if (remaining <= 0) throw timeoutError(result.existing, result.state)
      const step = backoff[Math.min(attempt, backoff.length - 1)] ?? 1000
      await sleep(Math.min(step, remaining), opts.signal)
    }
  } catch (e) {
    ticket.leave()
    // The sleep does not know the path.
    if (e instanceof LockAbortedError) throw new LockAbortedError(filePath)
    throw e
  }
}

/** Wait until it is our turn or `ms` passed. The caller asks the ticket which one. */
async function waitForTurn(
  ticket: QueueTicket,
  ms: number,
  sleep: NonNullable<LockOpts["sleep"]>,
  signal?: AbortSignal,
): Promise<void> {
  // Stops the timer when our turn comes first. A live timer keeps the process up.
  const stop = new AbortController()
  const either = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  try {
    await Promise.race([ticket.turn, sleep(Math.min(Math.max(ms, 0), MAX_TIMER_MS), either)])
  } finally {
    stop.abort()
  }
}

/**
 * One read for each PID in one acquire: a retry must not start `ps` again. An
 * owner that becomes a zombie after the read is found by the next acquire.
 */
function memoize(read: (pid: number) => ProcessStart): (pid: number) => ProcessStart {
  const seen = new Map<number, ProcessStart>()
  return (pid) => {
    let value = seen.get(pid)
    if (value === undefined) {
      value = read(pid)
      seen.set(pid, value)
    }
    return value
  }
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function formatTimeoutMessage(
  filePath: string,
  holder: LockHolder | null,
  waitedMs: number,
  now: () => number,
  unknown: string,
  hint?: string,
): string {
  const waited = (waitedMs / 1000).toFixed(1)
  if (!holder) {
    const text = `File ${filePath} is locked (waited ${waited}s). ${unknown}`
    return hint ? `${text}\n${hint}` : text
  }
  const ageS = Math.round((now() - holder.acquiredAtMs) / 1000)
  return [
    `File ${filePath} is locked (waited ${waited}s).`,
    `Holder: ${holder.harness} session=${holder.sessionId} pid=${holder.pid} host=${holder.host}`,
    `Tool: ${holder.tool}. Held since ${holder.acquiredAt} (${ageS}s ago).`,
    hint ?? `Inspect with the LockStatus tool, or wait and retry.`,
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Inventory: list locks under a directory
// ---------------------------------------------------------------------------

/** A located `.locked` file plus its parsed holder (or null with no valid record). */
export interface ListedLock {
  /** Absolute path to the .locked file. */
  lockPath: string
  /** Absolute path to the protected file (lockPath without `.locked`). */
  filePath: string
  /** Parsed holder, or `null`: incomplete, unreadable, or a file of the user. */
  holder: LockHolder | null
}

/**
 * Recursively walk `rootDir` and return every `*.locked` file found.
 *
 * Skips common heavy directories (`node_modules`, `.git`, `dist`, `build`,
 * `.cache`) so a worktree-wide list stays fast. The skip list is
 * conservative : locks under those dirs would still be honored by acquire,
 * we just don't surface them in inventory walks.
 */
export function listLocksUnder(rootDir: string): ListedLock[] {
  const SKIP = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".cache",
    ".net-dbg",
  ])
  const out: ListedLock[] = []
  const walk = (dir: string): void => {
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP.has(e.name)) continue
        walk(full)
      } else if (e.isFile() && e.name.endsWith(LOCK_SUFFIX)) {
        const filePath = full.slice(0, -LOCK_SUFFIX.length)
        const holder = readLockFile(full)
        out.push({ lockPath: full, filePath, holder })
      }
    }
  }
  walk(rootDir)
  return out
}
