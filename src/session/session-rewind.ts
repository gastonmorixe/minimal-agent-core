/**
 * The rewind transaction (contracts 1.3, spec 5.2).
 *
 * Wave 0 stub: the types are final. Each function returns
 * `handler_unavailable` or throws, and writes nothing. WP-C2 owns the real
 * code.
 *
 * @module session/session-rewind
 */

import type { Message } from "../llm/messages.ts"

import type { RemovedSummary, RewindExpect, RewindNote } from "./rewind-records.ts"
import type { SessionRecord } from "./session-store.ts"

/** The reason why a rewind or an undo was refused. */
export type RewindFailureCode =
  | "busy"
  | "compacting"
  | "changed"
  | "target_not_found"
  | "save_failed"
  | "write_failed"
  | "locked"
  | "handler_unavailable"
  | "copy_missing"
  | "not_found"
  | "invalid_input"

/** The result of a refused rewind or undo. The session file did not change. */
export interface RewindFailure {
  ok: false
  code: RewindFailureCode
  message: string
  /** With the code `changed`: the state of the tail now. */
  now?: RewindExpect
}

/** The act that the transaction is ready to write. */
export interface PreparedRewind {
  kind: "rewind" | "undo"
  targetUserId?: string
  removedRecords: number
  /** The folded and repaired chat after the act. */
  modelMessages: Message[]
}

/** The result of a rewind or an undo that is on the disk. */
export interface RewindDone {
  ok: true
  kind: "rewind" | "undo"
  removedChatId: string
  removedRecords: number
  cutTs: string
  /** The folded and repaired chat after the act. */
  modelMessages: Message[]
  removedToolUseIds: string[]
  restoredToolUseIds: string[]
}

/** The injected parts of the transaction. */
export interface RewindDeps {
  /** The sessions directory. Default: the directory of the agent home. */
  dir?: string
  /** The clock. */
  now?: () => Date
  /** Tell whether a process is alive, for the stale lock check. */
  pidAlive?: (pid: number) => boolean
  /**
   * Called before the first write. Synchronous: it throws to refuse the act.
   * A thenable result gives `handler_unavailable`.
   */
  beforeWrite?: (p: PreparedRewind) => void
  /**
   * Test hook: called after that step. It throws to act as a crash, or it
   * appends a record.
   */
  fault?: (step: 4 | 5 | 6 | 7 | 8) => void
}

/** The input of {@link rewindSession}. */
export interface RewindSessionInput {
  sid: string
  targetUserId: string
  expect: RewindExpect
  mode: "send" | "stop"
  removed?: RemovedSummary
  note?: RewindNote
}

const UNAVAILABLE: RewindFailure = {
  ok: false,
  code: "handler_unavailable",
  message: "rewind is not available in this build",
}

/**
 * Remove the target prompt and each record after it from the session file.
 * A full copy is saved first.
 *
 * Wave 0 stub.
 *
 * @param _input - The session, the target and the expected tail
 * @param _deps - The injected parts
 * @returns `handler_unavailable`
 */
export function rewindSession(
  _input: RewindSessionInput,
  _deps?: RewindDeps,
): RewindDone | RewindFailure {
  return { ...UNAVAILABLE }
}

/**
 * Count the tail of a session from one record index (rule 6 of spec 5.2).
 *
 * Wave 0 stub.
 *
 * @param _records - The records of the session
 * @param _fromIndex - The index of the first tail record
 * @returns An empty tail
 */
export function countTail(_records: readonly SessionRecord[], _fromIndex: number): RewindExpect {
  return { tailRecords: 0, lastTs: null }
}

/**
 * Run `run` while this process holds the rewind lock of `sid`.
 *
 * Wave 0 stub: it does not call `run`.
 *
 * @param _sid - The session id
 * @param _dir - The sessions directory
 * @param _deps - The injected parts
 * @param _run - The work to do with the lock
 * @returns `handler_unavailable`
 */
export function withRewindLock<T>(
  _sid: string,
  _dir: string,
  _deps: RewindDeps,
  _run: () => T,
): T | RewindFailure {
  return { ...UNAVAILABLE }
}

/**
 * Write the saved copy of a chat with the flag `wx`, then fsync.
 *
 * Wave 0 stub: it writes nothing and always throws.
 *
 * @param _records - The records of the chat
 * @param _sid - The session id of the chat
 * @param _dir - The sessions directory
 * @param _at - The timestamp of the act
 * @returns The id and the size of the copy
 * @throws Error always, with the code `handler_unavailable`
 */
export function writeSavedCopy(
  _records: readonly SessionRecord[],
  _sid: string,
  _dir: string,
  _at: string,
): { removedChatId: string; bytes: number } {
  throw Object.assign(new Error("writeSavedCopy is not available in this build"), {
    code: "handler_unavailable",
  })
}

/**
 * Replace the active session file with `lines` (steps 6 to 8 and rule 8 of
 * spec 5.2).
 *
 * Wave 0 stub: it writes nothing.
 *
 * @param _path - The session file path
 * @param _lines - The new lines of the file
 * @param _readSize - The size of the file at the read
 * @param _deps - The injected parts
 * @returns `write_failed`
 */
export function replaceActiveFile(
  _path: string,
  _lines: readonly string[],
  _readSize: number,
  _deps: RewindDeps,
): { ok: true; lateLines: string[] } | { ok: false; code: "changed" | "write_failed" } {
  return { ok: false, code: "write_failed" }
}
