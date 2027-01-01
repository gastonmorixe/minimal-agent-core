/**
 * Stale check of a session file (contracts 1.4, spec 5.9).
 *
 * A rewind or an undo replaces the session file with a rename, so the path
 * gets a new inode. A writer that tracks its path sees that the file is not
 * the file that it opened, and stops its writes. Without this check, two
 * processes mix their records in one file, and nothing can repair that.
 *
 * The check is off by default: only `SessionStore.open({ staleCheck: true })`
 * tracks a path. With no tracked path, each function except `trackPath`
 * returns at once and makes no system call.
 *
 * The state belongs to the process, with one entry for each path. So each
 * store of this process on a tracked path has the check.
 *
 * Limit: the check compares inode numbers. On a file system that gives none
 * (`ino` is 0), or that gives the same number to 2 files, a rewind by another
 * process is not found. A good session is never refused for that reason.
 *
 * @module session/session-writer-guard
 */

import { closeSync, fstatSync, openSync, statSync } from "node:fs"
import { resolve } from "node:path"

/** The identity of one file on the disk. */
export interface FileIdentity {
  /** The device number of the file. */
  dev: number
  /** The inode number of the file. */
  ino: number
}

/** The error of a write to a session file that another process replaced. */
export class SessionRewoundElsewhereError extends Error {
  readonly code = "rewound_elsewhere"

  /**
   * Make the error.
   *
   * @param message - The text for the log
   */
  constructor(message = "the session file was replaced by another process") {
    super(message)
    this.name = "SessionRewoundElsewhereError"
  }
}

interface TrackedFile {
  readonly identity: FileIdentity
  /**
   * A read-only handle. While it is open, the file system cannot give the old
   * inode number to a new file, so 2 rewinds cannot hide each other.
   * `undefined` when the open failed (for example: too many open files).
   */
  readonly fd: number | undefined
}

const tracked = new Map<string, TrackedFile>()

/**
 * Compare 2 identities. An inode of 0 means that the file system gives no
 * number, so it counts as equal: the check must not refuse a good session.
 *
 * @param a - One identity
 * @param b - The other identity
 * @returns `false` only when the 2 files are different for certain
 */
export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  if (a.ino === 0 || b.ino === 0) return true
  return a.dev === b.dev && a.ino === b.ino
}

/**
 * Keep the identity of `path` and one read-only handle. A second call takes
 * the file that is there now. It does nothing when the file is not there.
 *
 * @param path - The session file path
 */
export function trackPath(path: string): void {
  const key = resolve(path)
  const next = readIdentity(key)
  if (!next) return
  const old = tracked.get(key)
  tracked.set(key, next)
  closeQuietly(old?.fd)
}

/**
 * Take the new identity of `path` after a rename by this process. Call it in
 * the same tick as the rename.
 * It does nothing for a path that is not tracked.
 *
 * @param path - The session file path
 */
export function adoptPath(path: string): void {
  if (trackedIdentity(path)) trackPath(path)
}

/**
 * The identity that {@link trackPath} kept for `path`.
 *
 * @param path - The session file path
 * @returns The identity, or `undefined` for a path that is not tracked
 */
export function trackedIdentity(path: string): FileIdentity | undefined {
  if (tracked.size === 0) return undefined
  return tracked.get(resolve(path))?.identity
}

/**
 * Tell whether the file at `path` is not the tracked file any more. A file
 * that is gone is stale too. Another error of the `stat` is not an answer, so
 * it gives `false`, and the next append reports the real error.
 *
 * @param path - The session file path
 * @returns `false` for a path that is not tracked
 */
export function isStalePath(path: string): boolean {
  const expected = trackedIdentity(path)
  if (!expected) return false
  try {
    const now = statSync(path, { throwIfNoEntry: false })
    return now === undefined || !sameFileIdentity(now, expected)
  } catch {
    return false
  }
}

/** Open the file and read its identity from the handle. Never throws. */
function readIdentity(path: string): TrackedFile | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const { dev, ino } = fstatSync(fd)
    return { identity: { dev, ino }, fd }
  } catch {
    closeQuietly(fd)
  }
  try {
    // No handle: the identity alone still finds one rewind.
    const { dev, ino } = statSync(path)
    return { identity: { dev, ino }, fd: undefined }
  } catch {
    return undefined
  }
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return
  try {
    closeSync(fd)
  } catch {
    // The handle is only a guard: a failed close changes nothing.
  }
}
