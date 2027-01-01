/**
 * Sidecar of the removed chats of one session (contracts 1.2, spec 5.3).
 *
 * The file `<dir>/<sid>.removed.jsonl` is append only: one line for each chat
 * that a rewind or an undo saved.
 *
 * Wave 0 stub: only {@link removedSidecarPath} and {@link isRewindScratchFile}
 * are complete. WP-C2 owns the other functions.
 *
 * @module session/removed-index
 */

import { join } from "node:path"

import type { RemovedCounts } from "./rewind-records.ts"

/**
 * One line of the sidecar: one saved copy of a removed chat.
 *
 * With `noCounts`, the sweep built the line from the meta record only, and the
 * 7 count fields are 0 or the empty string.
 */
export interface RemovedChatInfo extends RemovedCounts {
  /** The id of the saved copy: `<sid>-backup-NN`. */
  removedChatId: string
  /** The act that saved the copy. */
  by: "rewind" | "undo"
  /** The timestamp of the act. */
  at: string
  /** The start of the first removed prompt. */
  firstText?: string
  /** The start of the last removed prompt. */
  lastText?: string
  /** The size of the saved copy in bytes. */
  bytes?: number
  /** The session id of the saved copy (the same value as `removedChatId`). */
  backupSid: string
  /** The session id of the chat that the copy came from. */
  backupOfSid: string
  /** Set when the line has no real counts. */
  noCounts?: true
}

/**
 * The path of the sidecar of `sid`.
 *
 * @param sid - The session id
 * @param dir - The sessions directory
 * @returns `<dir>/<sid>.removed.jsonl`
 */
export function removedSidecarPath(sid: string, dir: string): string {
  return join(dir, `${sid}.removed.jsonl`)
}

/**
 * Append one line to the sidecar, then fsync.
 *
 * Wave 0 stub: it writes nothing and always throws.
 *
 * @param _sid - The session id
 * @param _dir - The sessions directory
 * @param _line - The line to append
 * @throws Error always, with the code `handler_unavailable`
 */
export function appendRemovedLine(_sid: string, _dir: string, _line: RemovedChatInfo): void {
  throw Object.assign(new Error("appendRemovedLine is not available in this build"), {
    code: "handler_unavailable",
  })
}

/**
 * Read the removed chats of `sid` from its sidecar, newest first by `at`.
 *
 * Wave 0 stub: it reads nothing.
 *
 * @param _sid - The session id
 * @param _dir - The sessions directory
 * @returns An empty list
 */
export function readRemovedChats(_sid: string, _dir: string): RemovedChatInfo[] {
  return []
}

/**
 * The id of the next saved copy of `sid`: `<sid>-backup-NN`.
 *
 * Wave 0 stub: it does not read the directory, so `NN` is always `01`.
 *
 * @param sid - The session id
 * @param _dir - The sessions directory
 * @returns The id
 */
export function nextRemovedChatId(sid: string, _dir: string): string {
  return `${sid}-backup-01`
}

const SCRATCH_TMP = /\.history-edit-.*\.tmp$/

/**
 * Tell whether a file name is a scratch file of a rewind: the lock
 * `<sid>.rewind.lock` or a temporary file `*.history-edit-*.tmp`.
 * A fork does not copy such a file.
 *
 * @param name - The file name, with no directory
 * @returns `true` for a scratch file
 */
export function isRewindScratchFile(name: string): boolean {
  return name.endsWith(".rewind.lock") || SCRATCH_TMP.test(name)
}
