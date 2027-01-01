/**
 * Stale check of a session file (contracts 1.4, spec 5.9).
 *
 * A second process can replace the session file with a rename. A writer that
 * tracks its path sees that the file identity changed and stops its writes.
 *
 * Wave 0 stub: no path is tracked, so each function does nothing. WP-C4 owns
 * the real code.
 *
 * @module session/session-writer-guard
 */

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

/**
 * Keep the identity of `path` and one read-only handle.
 *
 * @param _path - The session file path
 */
export function trackPath(_path: string): void {
  // Wave 0 stub: WP-C4 keeps the identity here.
}

/**
 * Take the new identity of `path` after a rename by this process.
 * It does nothing for a path that is not tracked.
 *
 * @param _path - The session file path
 */
export function adoptPath(_path: string): void {
  // Wave 0 stub: WP-C4 reads the new identity here.
}

/**
 * The identity that {@link trackPath} kept for `path`.
 *
 * @param _path - The session file path
 * @returns The identity, or `undefined` for a path that is not tracked
 */
export function trackedIdentity(_path: string): FileIdentity | undefined {
  return undefined
}

/**
 * Tell whether the file at `path` is not the tracked file any more.
 *
 * @param _path - The session file path
 * @returns `false` for a path that is not tracked
 */
export function isStalePath(_path: string): boolean {
  return false
}
