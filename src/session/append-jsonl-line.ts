/**
 * Synchronous JSONL append with torn-tail recovery.
 *
 * Kept out of `session-store.ts` to stay under the max-lines budget.
 *
 * @module session/append-jsonl-line
 */

import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs"

import type { FileIdentity } from "./session-writer-guard.ts"

const NEWLINE_BYTE = 0x0a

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
 * @param _expect - The identity that the opened file must have. Not used yet:
 *   the stale check (WP-C4) throws `SessionRewoundElsewhereError` and writes
 *   nothing when the opened file differs.
 */
export function appendJsonlLine(path: string, line: string, _expect?: FileIdentity): void {
  const fd = openSync(path, "a+")
  try {
    let prefix = ""
    const { size } = fstatSync(fd)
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
