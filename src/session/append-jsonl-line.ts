/**
 * Synchronous JSONL append with torn-tail recovery.
 *
 * Kept out of `session-store.ts` to stay under the max-lines budget.
 *
 * @module session/append-jsonl-line
 */

import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs"

import {
  type FileIdentity,
  SessionRewoundElsewhereError,
  sameFileIdentity,
} from "./session-writer-guard.ts"

const NEWLINE_BYTE = 0x0a

/** The flags of `a+` without `O_CREAT`. */
const APPEND_EXISTING = constants.O_RDWR | constants.O_APPEND

/**
 * Append one JSONL line to `path` with `O_APPEND`.
 *
 * When the file is non-empty and does not end with `\n` (for example after an
 * interrupted partial write), prepend `\n` so the new record starts on its own
 * line instead of joining the torn line. Clean or empty files receive only the
 * single record line with no extra blank line.
 *
 * @param path - Target JSONL file path
 * @param line - Serialized JSON record without a trailing newline
 * @param expect - The identity that the opened file must have (the stale
 *   check). Absent: no check, and a file that is not there is made.
 * @throws SessionRewoundElsewhereError when the opened file differs from
 *   `expect`, or when the file is gone. Then nothing is written or made.
 */
export function appendJsonlLine(path: string, line: string, expect?: FileIdentity): void {
  const fd = expect ? openExisting(path) : openSync(path, "a+")
  try {
    let prefix = ""
    const stat = fstatSync(fd)
    if (expect && !sameFileIdentity(stat, expect)) throw new SessionRewoundElsewhereError()
    const { size } = stat
    if (size > 0) {
      const tail = new Uint8Array(1)
      const bytesRead = readSync(fd, tail, 0, 1, size - 1)
      if (bytesRead === 1 && tail[0] !== NEWLINE_BYTE) {
        prefix = "\n"
      }
    }
    const data = Buffer.from(`${prefix}${line}\n`, "utf8")
    let offset = 0
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset)
      if (written <= 0) {
        throw new Error(`appendJsonlLine: short write to ${path}`)
      }
      offset += written
    }
  } finally {
    closeSync(fd)
  }
}

/** Open a tracked file for an append. A file that is gone is not made again. */
function openExisting(path: string): number {
  try {
    return openSync(path, APPEND_EXISTING)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new SessionRewoundElsewhereError()
    throw err
  }
}
