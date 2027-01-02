/**
 * The rewind transaction (contracts 1.3, spec 5.2).
 *
 * `rewindSession` removes one prompt and each record after it from the active
 * session file. It saves the full chat first, so nothing is lost:
 *
 * 1. Take the lock `<sid>.rewind.lock`.
 * 2. Read the active file one time, find the target, compare `expect`.
 * 3. Ask the host (`beforeWrite`, synchronous).
 * 4. Write the saved copy `<sid>-backup-NN.jsonl` with `wx`, then fsync.
 * 5. Append the line of the copy to the sidecar, then fsync.
 * 6. Write the temporary file, then fsync: the prefix, the lines of the cut
 *    part that stay (`session-rewind-lines.ts`), and the audit record.
 * 7. `stat` the active file: another size gives `changed`.
 * 8. `rename` the temporary file to the active file. Then move each line that
 *    another process appended in the meantime to the saved copy.
 * 9. Remove the lock.
 *
 * Steps 4 to 8 are synchronous, so no write of this process comes between
 * them. A crash after any step leaves the active file as the full chat or as
 * the cut chat, never a mix: the only write to the active path is the rename.
 *
 * Delete rule: the only file that this module removes, other than its own
 * lock and its own temporary file, is the NEW copy of an act that is refused
 * in the same call. It never removes another saved copy.
 *
 * @module session/session-rewind
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { dirname, join } from "node:path"

import { isProcessAlive } from "../infra/lockfile.ts"
import type { Message } from "../llm/messages.ts"

import {
  appendRemovedLine,
  nextRemovedChatId,
  type RemovedChatInfo,
  removedChatIdFor,
  removedChatNumber,
} from "./removed-index.ts"
import type {
  HistoryEditRecord,
  RemovedCounts,
  RemovedSummary,
  RewindExpect,
  RewindNote,
} from "./rewind-records.ts"
import { foldRecordsForModel, repairMessages } from "./session-restore.ts"
import { isProcessRecord, linesThatStay, saveLateLines, warnLate } from "./session-rewind-lines.ts"
import {
  defaultSessionsDir,
  indexFilePath,
  type MetaRecord,
  parseLines,
  type SessionRecord,
  sessionFilePath,
} from "./session-store.ts"
import { adoptPath, type FileIdentity, sameFileIdentity } from "./session-writer-guard.ts"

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

/** A lock is stale when it is older than this, also when its process is alive. */
const LOCK_STALE_MS = 10 * 60 * 1000
/** The longest text of a sidecar line, in characters. */
const TEXT_MAX = 200
/** Tries of the `wx` write when another writer took the number first. */
const COPY_NAME_TRIES = 5
const NEWLINE_BYTE = 0x0a
const SAFE_ID = /^[A-Za-z0-9_-]+$/

// ---------------------------------------------------------------------------
// rewindSession
// ---------------------------------------------------------------------------

/**
 * Remove the target prompt and each record after it from the session file.
 * A full copy is saved first.
 *
 * A refused act changes no byte of the active file and leaves no copy file and
 * no temporary file. Its sidecar line stays, so its copy number is not used
 * again.
 *
 * @param input - The session, the target and the expected tail
 * @param deps - The injected parts
 * @returns The result of the act, or the reason of the refusal
 */
export function rewindSession(
  input: RewindSessionInput,
  deps: RewindDeps = {},
): RewindDone | RewindFailure {
  if (!SAFE_ID.test(input.sid) || !SAFE_ID.test(input.targetUserId))
    return fail("invalid_input", "invalid session or user id")
  const dir = deps.dir ?? defaultSessionsDir()
  const path = sessionFilePath(input.sid, dir)
  if (!isFile(path)) return fail("not_found", `session not found: ${input.sid}`)
  const own: OwnCopy = {}
  try {
    return withRewindLock(input.sid, dir, deps, () => rewindLocked(input, dir, path, deps, own))
  } catch (err) {
    // The test hook acts as a crash: its throw goes to the test.
    if (deps.fault) throw err
    // An error that no step expects. Each step after the rename catches its
    // own errors, so the chat is not cut here. The new copy of this refused
    // act goes, but only when a read proves that the active file does not name it.
    if (own.id !== undefined && activeFileDoesNotName(path, own.id)) removeOwnCopy(dir, own.id)
    return fail("write_failed", `the rewind stopped: ${text(err)}`)
  }
}

/** The id of the copy that this call made, when it made one. */
interface OwnCopy {
  id?: string
}

/** True only when the active file was read and no audit record in it names `id`. */
function activeFileDoesNotName(path: string, id: string): boolean {
  const content = readText(path)
  if (content === null) return false
  return !parseLines(content).records.some(
    (r) =>
      (r.kind === "history_edit" && r.backupSid === id) ||
      (r.kind === "history_restore" && (r.savedAs === id || r.restoredFrom === id)),
  )
}

/** Steps 2 to 8. The caller holds the lock. */
function rewindLocked(
  input: RewindSessionInput,
  dir: string,
  path: string,
  deps: RewindDeps,
  own: OwnCopy,
): RewindDone | RewindFailure {
  // Step 2: one read. The copy and the prefix both come from it (rule 2).
  const read = readSession(path)
  if (!read) return fail("not_found", `session not found: ${input.sid}`)
  try {
    return rewindRead(input, dir, path, deps, read, own)
  } finally {
    // The handle of the read stays open until the end of the act (rule 8).
    closeQuiet(read.fd)
  }
}

/** Steps 2 (after the read) to 8. */
function rewindRead(
  input: RewindSessionInput,
  dir: string,
  path: string,
  deps: RewindDeps,
  read: SessionRead,
  own: OwnCopy,
): RewindDone | RewindFailure {
  const { records, lines, lineOf, readSize } = read
  const targetIndex = records.findIndex((r) => r.kind === "user" && r.id === input.targetUserId)
  const target = records[targetIndex]
  if (!target || target.kind !== "user")
    return fail("target_not_found", "selected user prompt no longer exists")
  const tail = countTail(records, targetIndex)
  if (tail.tailRecords !== input.expect.tailRecords || tail.lastTs !== input.expect.lastTs)
    return { ...fail("changed", "the chat changed after it was read"), now: tail }
  const meta = records.find((r): r is MetaRecord => r.kind === "meta")
  if (!meta) return fail("save_failed", "the session has no meta record, so no copy can be saved")
  // A process record of the cut part stays in the file, so it is not removed.
  const removedTail = records.slice(targetIndex).filter((r) => !isProcessRecord(r))
  const counts = input.removed ? cleanCounts(input.removed.counts) : countRemoved(removedTail)
  // The note goes into the audit record. It must serialize before a byte is written.
  const note = plainNote(input.note)
  if (note === null) return fail("invalid_input", "the note of the rewind is not plain data")
  // The file after the cut, without its audit record: each line before the line
  // of the target with its exact bytes, then the lines of the cut part that stay.
  const cut = records.slice(targetIndex).map((record, i) => ({
    raw: lines[lineOf[targetIndex + i] ?? -1] ?? JSON.stringify(record),
    record,
  }))
  const kept = [...lines.slice(0, lineOf[targetIndex]), ...linesThatStay(cut)]
  // Fold what a resume will read. It parses the lines again, because the fold
  // can add a tool result to a user record, and `records` go to the saved copy.
  const modelMessages = repairMessages(foldRecordsForModel(parseLines(kept.join("\n")).records))

  // Step 3: the host check. No byte is written before it.
  const refusal = askHost(deps, {
    kind: "rewind",
    targetUserId: input.targetUserId,
    removedRecords: removedTail.length,
    modelMessages,
  })
  if (refusal) return refusal

  // Step 4: the saved copy.
  const at = clock(deps).toISOString()
  let copy: { removedChatId: string; bytes: number }
  try {
    copy = writeSavedCopy(records, input.sid, dir, at)
  } catch (err) {
    return fail("save_failed", `the saved copy was not written: ${text(err)}`)
  }
  own.id = copy.removedChatId
  deps.fault?.(4)

  // Step 5: the sidecar line. It stays after a refused act (rule 3).
  const line: RemovedChatInfo = {
    removedChatId: copy.removedChatId,
    by: "rewind",
    at,
    backupSid: copy.removedChatId,
    backupOfSid: input.sid,
    ...counts,
    bytes: copy.bytes,
  }
  const firstText = input.removed?.firstText
  const lastText = input.removed?.lastText
  if (typeof firstText === "string") line.firstText = clip(firstText)
  if (typeof lastText === "string") line.lastText = clip(lastText)
  try {
    appendRemovedLine(input.sid, dir, line)
  } catch (err) {
    removeOwnCopy(dir, copy.removedChatId)
    return fail("save_failed", `the saved copy was not recorded: ${text(err)}`)
  }
  deps.fault?.(5)

  // Steps 6 to 8: the cut.
  const audit: HistoryEditRecord = {
    kind: "history_edit",
    ts: at,
    targetUserId: input.targetUserId,
    backupSid: copy.removedChatId,
    droppedRecordCount: removedTail.length,
    mode: input.mode,
    removed: counts,
  }
  if (note) audit.notePending = note
  const replaced = replaceFile(path, [...kept, JSON.stringify(audit)], readSize, deps, read.fd)
  if (!replaced.ok) {
    // The act is refused: the active file still holds the full chat, and no
    // record names the new copy. This is the only delete of a copy file.
    removeOwnCopy(dir, copy.removedChatId)
    if (replaced.code === "write_failed")
      return fail("write_failed", "the session file was not replaced")
    const failure = fail("changed", "the chat changed during the rewind")
    const now = tailNow(path, input.targetUserId)
    return now ? { ...failure, now } : failure
  }

  // The chat is cut. Nothing after this line can refuse the act.
  const late = parseLate(replaced.lateLines)
  if (late.length > 0) keepLateLines(dir, input.sid, line, replaced.lateLines, late)
  appendSharedIndex(meta, copy.removedChatId, input.sid, dir, at)
  return {
    ok: true,
    kind: "rewind",
    removedChatId: copy.removedChatId,
    removedRecords: removedTail.length + late.length,
    // The place of the cut in chat time: each record from this time on is removed.
    cutTs: target.ts,
    modelMessages,
    removedToolUseIds: toolUseIds([...removedTail, ...late]),
    restoredToolUseIds: [],
  }
}

/**
 * Count the tail of a session from one record index (rule 6 of spec 5.2).
 *
 * Only `user`, `assistant`, `tool_result` and `compact` records count. A
 * `note` record or a `target_switch` record does not change the result.
 *
 * @param records - The records of the session
 * @param fromIndex - The index of the first tail record
 * @returns The count, and the `ts` of the last counted record
 */
export function countTail(records: readonly SessionRecord[], fromIndex: number): RewindExpect {
  let tailRecords = 0
  let lastTs: string | null = null
  for (let i = Math.max(0, fromIndex); i < records.length; i++) {
    const r = records[i]
    if (!r) continue
    if (
      r.kind === "user" ||
      r.kind === "assistant" ||
      r.kind === "tool_result" ||
      r.kind === "compact"
    ) {
      tailRecords++
      lastTs = r.ts
    }
  }
  return { tailRecords, lastTs }
}

// ---------------------------------------------------------------------------
// The 3 helpers that the undo uses too
// ---------------------------------------------------------------------------

/**
 * Run `run` while this process holds the rewind lock of `sid`.
 *
 * The lock is the file `<dir>/<sid>.rewind.lock`, made with `wx`. It holds
 * the pid and a time. A lock is stale, and is taken, when its process is not
 * alive or when it is older than 10 minutes by `deps.now`. A lock file with
 * no readable content counts as held until its file time is 10 minutes old:
 * its owner can be between the create and the write.
 *
 * The lock is removed after `run`, also when `run` throws. One exception:
 * with the test hook `deps.fault`, a throw leaves the lock, as a crash does.
 *
 * @param sid - The session id
 * @param dir - The sessions directory
 * @param deps - The injected parts
 * @param run - The work to do with the lock
 * @returns The result of `run`. `locked` when another act holds the lock, and
 *   `save_failed` when the lock file cannot be made
 */
export function withRewindLock<T>(
  sid: string,
  dir: string,
  deps: RewindDeps,
  run: () => T,
): T | RewindFailure {
  const lock = join(dir, `${sid}.rewind.lock`)
  const mine = JSON.stringify({ pid: process.pid, at: clock(deps).toISOString() })
  const taken = takeLock(lock, mine, deps)
  if (taken !== null) return taken
  let crashed = false
  try {
    return run()
  } catch (err) {
    crashed = deps.fault !== undefined
    throw err
  } finally {
    if (!crashed) releaseLock(lock, mine)
  }
}

/**
 * Write the saved copy of a chat with the flag `wx`, then fsync.
 *
 * The text format is the copy format of `beginHistoryEdit`: the meta record
 * with the new sid, `backup: true` and `backupOfSid`, then each record that
 * is not a `meta`, `attach` or `detach` record. It never writes over a file:
 * the name is new (`nextRemovedChatId`). A write that fails removes its own
 * partial file.
 *
 * @param records - The records of the chat, with its meta record
 * @param sid - The session id of the chat
 * @param dir - The sessions directory
 * @param at - The timestamp of the act
 * @returns The id and the size of the copy
 * @throws Error when the chat has no meta record, or when the write fails
 */
export function writeSavedCopy(
  records: readonly SessionRecord[],
  sid: string,
  dir: string,
  at: string,
): { removedChatId: string; bytes: number } {
  const meta = records.find((r): r is MetaRecord => r.kind === "meta")
  if (!meta) throw new Error("session has no meta record")
  // A number that an audit record of the chat names is taken too (spec 5.3,
  // "Names"): its copy can be a copy of an old build that the owner deleted.
  let named = 0
  for (const r of records) {
    if (r.kind === "history_edit") named = Math.max(named, copyNumber(sid, r.backupSid))
    else if (r.kind === "history_restore")
      named = Math.max(named, copyNumber(sid, r.savedAs), copyNumber(sid, r.restoredFrom))
  }
  for (let attempt = 1; ; attempt++) {
    const free = nextRemovedChatId(sid, dir)
    const removedChatId =
      removedChatNumber(sid, free) > named ? free : removedChatIdFor(sid, named + 1)
    const lines = [
      JSON.stringify({
        ...meta,
        sid: removedChatId,
        createdAt: at,
        backup: true,
        backupOfSid: sid,
      }),
    ]
    for (const r of records) if (inCopy(r)) lines.push(JSON.stringify(r))
    const data = Buffer.from(`${lines.join("\n")}\n`, "utf8")
    const path = join(dir, `${removedChatId}.jsonl`)
    let fd: number
    try {
      fd = openSync(path, "wx")
    } catch (err) {
      // Another writer took this number after the read of the names.
      if (errno(err) === "EEXIST" && attempt < COPY_NAME_TRIES) continue
      throw err
    }
    try {
      writeAll(fd, data)
      fsyncSync(fd)
    } catch (err) {
      closeQuiet(fd)
      // This call made the file, and no record names it: a part of a copy must not stay.
      remove(path)
      throw err
    }
    closeSync(fd)
    syncDir(dir)
    return { removedChatId, bytes: data.length }
  }
}

/**
 * Replace the active session file with `lines` (steps 6 to 8 and rule 8 of
 * spec 5.2).
 *
 * It keeps the old file open across the rename. So it can read each line that
 * another process appended after the `stat` of step 7: those lines are in
 * `lateLines` and not in the new file, and the caller must save them.
 *
 * It calls `deps.fault` after the steps 6, 7 and 8. It never throws for a
 * file error. A refusal removes the temporary file and changes nothing.
 *
 * @param path - The session file path
 * @param lines - The new lines of the file, each with no newline
 * @param readSize - The size of the file in bytes at the read
 * @param deps - The injected parts
 * @param expect - The identity of the file of the read. With it, a file that
 *   another process replaced after the read gives `changed`, also with the
 *   same size. The caller keeps its handle of the read open until the return
 * @returns `lateLines`: each complete record line after `readSize` in the old
 *   file. `changed` when the file is not the file of the read any more
 */
export function replaceActiveFile(
  path: string,
  lines: readonly string[],
  readSize: number,
  deps: RewindDeps,
  expect?: FileIdentity,
): { ok: true; lateLines: string[] } | { ok: false; code: "changed" | "write_failed" } {
  return replaceFile(path, lines, readSize, deps, undefined, expect)
}

/**
 * The code of {@link replaceActiveFile}. With `readFd`, the open handle of the
 * read, step 7 compares the file at the path with the file that was read. So
 * it also refuses a file that another process replaced between the read and
 * this call with a file of the same size. The caller closes `readFd`.
 */
function replaceFile(
  path: string,
  lines: readonly string[],
  readSize: number,
  deps: RewindDeps,
  readFd?: number,
  expect?: FileIdentity,
): { ok: true; lateLines: string[] } | { ok: false; code: "changed" | "write_failed" } {
  let old: number
  if (readFd === undefined) {
    try {
      old = openSync(path, "r")
    } catch {
      return { ok: false, code: "write_failed" }
    }
  } else {
    old = readFd
  }
  try {
    // Step 6: the temporary file, next to the active file.
    let stamp: number
    try {
      stamp = clock(deps).getTime()
    } catch {
      return { ok: false, code: "write_failed" }
    }
    const tmp = `${path}.history-edit-${process.pid}-${stamp}.tmp`
    if (!writeTmp(tmp, lines)) return { ok: false, code: "write_failed" }
    deps.fault?.(6)

    // Step 7: the file at the path must be the file of the read, with no new byte.
    let same: boolean
    try {
      const atPath = statSync(path)
      const opened = fstatSync(old)
      same =
        atPath.size === readSize &&
        opened.size === readSize &&
        sameFileIdentity(atPath, opened) &&
        (expect === undefined || sameFileIdentity(atPath, expect))
    } catch {
      remove(tmp)
      return { ok: false, code: "write_failed" }
    }
    if (!same) {
      remove(tmp)
      return { ok: false, code: "changed" }
    }
    deps.fault?.(7)

    // Step 8: the cut. The rename is the only write to the active path.
    try {
      renameSync(tmp, path)
    } catch {
      remove(tmp)
      return { ok: false, code: "write_failed" }
    }
    // Same tick as the rename: the stale check must not see this process as another writer.
    // The chat is cut now, so no error after this line can refuse the act.
    try {
      adoptPath(path)
    } catch {
      // The next append of this process then reports the stale file.
    }
    syncDir(dirname(path))
    // Rule 8: what another process appended to the old file after step 7.
    const lateLines = readLateLines(old, readSize)
    deps.fault?.(8)
    return { ok: true, lateLines }
  } finally {
    if (readFd === undefined) closeQuiet(old)
  }
}

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

/** Take the lock file with the text `mine`. `null` means that this process holds it now. */
function takeLock(lock: string, mine: string, deps: RewindDeps): RewindFailure | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number
    try {
      fd = openSync(lock, "wx")
    } catch (err) {
      if (errno(err) !== "EEXIST")
        return fail("save_failed", `the sessions folder cannot be written: ${text(err)}`)
      if (attempt > 0 || !removeStaleLock(lock, deps)) break
      continue
    }
    try {
      writeAll(fd, Buffer.from(mine, "utf8"))
    } catch (err) {
      // A disk that cannot hold the lock text cannot hold a saved copy.
      closeQuiet(fd)
      remove(lock)
      return fail("save_failed", `the sessions folder cannot be written: ${text(err)}`)
    }
    closeQuiet(fd)
    return null
  }
  return fail("locked", "another rewind of this session is in progress")
}

/**
 * Remove the lock after the work. A lock with another text is not removed:
 * another act took it as stale, and it is the lock of that act now.
 */
function releaseLock(lock: string, mine: string): void {
  if (readText(lock) === mine) remove(lock)
}

/**
 * Remove the lock file when it is stale. Returns `true` after a removal.
 *
 * Limit: 2 processes that find the same stale lock in the same instant can
 * both take it. The second read below makes that window small. Each of the 2
 * acts then saves a full copy from its own read before its cut, and step 7
 * refuses the act that sees the rename of the other. One very small loss stays
 * possible: one act ends, and its process appends a new record, while the
 * other act is between the `stat` of step 7 and the `rename` of step 8. That
 * rename then replaces the file with the new record, and no copy has it.
 */
function removeStaleLock(lock: string, deps: RewindDeps): boolean {
  const seen = readText(lock)
  if (seen === null) return true // The owner removed it between the 2 calls.
  if (!lockIsStale(lock, seen, deps)) return false
  // The owner of a stale lock is gone, so its text cannot change. A new text
  // is the fresh lock of another act that took the stale lock first.
  if (readText(lock) !== seen) return false
  remove(lock)
  return true
}

function lockIsStale(lock: string, content: string, deps: RewindDeps): boolean {
  const nowMs = clock(deps).getTime()
  let pid: number | null = null
  let atMs = Number.NaN
  try {
    const parsed = JSON.parse(content) as { pid?: unknown; at?: unknown }
    if (typeof parsed.pid === "number") pid = parsed.pid
    if (typeof parsed.at === "string") atMs = Date.parse(parsed.at)
  } catch {
    // No readable content: use the file time below.
  }
  if (Number.isNaN(atMs)) {
    try {
      atMs = statSync(lock).mtimeMs
    } catch {
      return true
    }
  }
  if (nowMs - atMs > LOCK_STALE_MS) return true
  if (pid === null) return false
  return !(deps.pidAlive ?? isProcessAlive)(pid)
}

// ---------------------------------------------------------------------------
// Parts of the transaction
// ---------------------------------------------------------------------------

/**
 * Read the active file one time.
 *
 * `lines` has each line that is not empty, with its exact text, also a line
 * that does not parse. `lineOf[i]` is the index in `lines` of `records[i]`.
 * So the prefix of a cut keeps each line that was before the target, also a
 * line that is not a record. A line after the target that is not a record
 * (a torn write) is in no record, so it is not in the saved copy.
 */
function readSession(path: string): {
  records: SessionRecord[]
  lines: string[]
  lineOf: number[]
  readSize: number
  /** The open handle of the file of the read. The caller closes it. */
  fd: number
} | null {
  let buf: Buffer
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  try {
    buf = readFileSync(fd)
  } catch {
    closeQuiet(fd)
    return null
  }
  const records: SessionRecord[] = []
  const lines: string[] = []
  const lineOf: number[] = []
  for (const raw of buf.toString("utf8").split("\n")) {
    if (raw.length === 0) continue
    // One line at a time, so a record keeps the exact text of its line.
    const rec = parseLines(raw).records[0]
    if (rec) {
      records.push(rec)
      lineOf.push(lines.length)
    }
    lines.push(raw)
  }
  return { records, lines, lineOf, readSize: buf.length, fd }
}

type SessionRead = NonNullable<ReturnType<typeof readSession>>

/** The counts of the caller, as plain numbers and strings. */
function cleanCounts(c: RemovedCounts): RemovedCounts {
  const num = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
  const str = (v: unknown): string => (typeof v === "string" ? v : "")
  return {
    prompts: num(c?.prompts),
    replies: num(c?.replies),
    toolCalls: num(c?.toolCalls),
    firstTs: str(c?.firstTs),
    lastTs: str(c?.lastTs),
    firstNumber: num(c?.firstNumber),
    lastNumber: num(c?.lastNumber),
  }
}

/**
 * The note of the caller as plain data. `undefined` for no note, and `null`
 * for a note that does not serialize (the act is then refused before a write).
 */
function plainNote(note: RewindNote | undefined): RewindNote | undefined | null {
  if (note === undefined) return undefined
  try {
    const plain = JSON.parse(JSON.stringify(note)) as unknown
    if (typeof plain !== "object" || plain === null || Array.isArray(plain)) return null
    return plain as RewindNote
  } catch {
    return null
  }
}

/** Step 3. Returns the refusal, or `null` when the host accepts. */
function askHost(deps: RewindDeps, prepared: PreparedRewind): RewindFailure | null {
  if (!deps.beforeWrite) return null
  let result: unknown
  try {
    result = deps.beforeWrite(prepared)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    return fail(code === "compacting" ? "compacting" : "busy", text(err))
  }
  if (isThenable(result)) {
    // An async check cannot refuse in time (rule 7). Its late rejection must not be unhandled.
    result.then(undefined, () => {})
    return fail("handler_unavailable", "the host check of a rewind must be synchronous")
  }
  return null
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

/** Count the removed records, when the caller gave no counts. The 2 numbers are 0. */
function countRemoved(removed: readonly SessionRecord[]): RemovedCounts {
  let prompts = 0
  let replies = 0
  let lastTs = ""
  for (const r of removed) {
    if (r.kind === "user") prompts++
    else if (r.kind === "assistant") replies++
    const ts = (r as { ts?: unknown }).ts
    if (typeof ts === "string") lastTs = ts
  }
  const first = (removed[0] as { ts?: unknown } | undefined)?.ts
  return {
    prompts,
    replies,
    toolCalls: toolUseIds(removed).length,
    firstTs: typeof first === "string" ? first : "",
    lastTs,
    firstNumber: 0,
    lastNumber: 0,
  }
}

/** The id of each tool call in the records. */
function toolUseIds(records: readonly SessionRecord[]): string[] {
  const ids: string[] = []
  for (const r of records) {
    if (r.kind !== "assistant" || !Array.isArray(r.content)) continue
    // A record comes from the disk, so a block can have any shape.
    for (const block of r.content as unknown[]) {
      if (typeof block !== "object" || block === null) continue
      const b = block as { type?: unknown; id?: unknown }
      if (b.type === "tool_use" && typeof b.id === "string") ids.push(b.id)
    }
  }
  return ids
}

/** The tail of the file now, for a `changed` result. */
function tailNow(path: string, targetUserId: string): RewindExpect | undefined {
  const read = readSession(path)
  if (!read) return undefined
  closeQuiet(read.fd)
  const index = read.records.findIndex((r) => r.kind === "user" && r.id === targetUserId)
  return index < 0 ? undefined : countTail(read.records, index)
}

function parseLate(lateLines: readonly string[]): SessionRecord[] {
  return lateLines.flatMap((l) => parseLines(l).records)
}

/**
 * Rule 8: add the late lines to the saved copy of this act, then append a
 * second sidecar line with the same id and the new counts and size.
 * Best-effort: the chat is cut, so a failure here cannot refuse the act.
 */
function keepLateLines(
  dir: string,
  sid: string,
  line: RemovedChatInfo,
  lateLines: readonly string[],
  late: readonly SessionRecord[],
): void {
  const act = `A rewind of session ${sid}`
  const bytes = saveLateLines(dir, line.removedChatId, lateLines, act)
  if (bytes === null) return
  try {
    const more = countRemoved(late)
    appendRemovedLine(sid, dir, {
      ...line,
      prompts: line.prompts + more.prompts,
      replies: line.replies + more.replies,
      toolCalls: line.toolCalls + more.toolCalls,
      lastTs: more.lastTs || line.lastTs,
      bytes,
    })
  } catch (err) {
    // The lines are in the copy. Only the counts of its row are old.
    warnLate(
      `${act} saved late lines in ${line.removedChatId}, but not their counts (${text(err)}).`,
    )
  }
}

/** The line of the shared session index, as `beginHistoryEdit` writes it. Best-effort. */
function appendSharedIndex(
  meta: MetaRecord,
  removedChatId: string,
  sid: string,
  dir: string,
  at: string,
): void {
  try {
    appendFileSync(
      indexFilePath(dir),
      `${JSON.stringify({ sid: removedChatId, createdAt: at, cwd: meta.cwd, model: meta.model, backup: true, backupOfSid: sid })}\n`,
    )
  } catch {
    // The list of removed chats does not read this index (spec 5.2, step 8).
  }
}

/**
 * Remove the new copy of a refused act. Only for the id that
 * {@link writeSavedCopy} gave in the same call.
 */
function removeOwnCopy(dir: string, removedChatId: string): void {
  remove(join(dir, `${removedChatId}.jsonl`))
}

// ---------------------------------------------------------------------------
// File parts
// ---------------------------------------------------------------------------

/** Write the temporary file with `wx`, then fsync. A failure removes what this call made. */
function writeTmp(tmp: string, lines: readonly string[]): boolean {
  let fd: number
  try {
    fd = openSync(tmp, "wx")
  } catch {
    // The file is not from this call (EEXIST), or it was not made: remove nothing.
    return false
  }
  try {
    writeAll(fd, Buffer.from(`${lines.join("\n")}\n`, "utf8"))
    fsyncSync(fd)
    closeSync(fd)
    return true
  } catch {
    closeQuiet(fd)
    remove(tmp)
    return false
  }
}

/**
 * Read each complete record line after `readSize` in the old file.
 *
 * When the read ended in the middle of a line, that line was not a record of
 * the read, so the result has the full line from its start.
 */
function readLateLines(fd: number, readSize: number): string[] {
  try {
    const size = fstatSync(fd).size
    if (size <= readSize) return []
    let from = readSize
    const one = new Uint8Array(1)
    while (from > 0 && readSync(fd, one, 0, 1, from - 1) === 1 && one[0] !== NEWLINE_BYTE) from--
    const buf = Buffer.alloc(size - from)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got)
      if (n <= 0) break
      got += n
    }
    const end = buf.lastIndexOf(NEWLINE_BYTE, got - 1)
    if (end < 0) return []
    // A last line of the read that was a complete record with no newline is
    // in the read already: it must not be in the copy 2 times.
    const head = readSize - from
    const start =
      head > 0 && parseLines(buf.toString("utf8", 0, head)).records.length === 1 ? head : 0
    if (end <= start) return []
    return buf
      .toString("utf8", start, end)
      .split("\n")
      .filter((l) => l.length > 0 && parseLines(l).records.length === 1)
  } catch {
    return []
  }
}

/** The copy number in an id that comes from the disk, or 0. */
function copyNumber(sid: string, id: unknown): number {
  return typeof id === "string" ? removedChatNumber(sid, id) : 0
}

function inCopy(r: SessionRecord): boolean {
  return r.kind !== "meta" && !isProcessRecord(r)
}

function writeAll(fd: number, data: Uint8Array): void {
  let offset = 0
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset)
    if (written <= 0) throw new Error("short write")
    offset += written
  }
}

/** Sync a directory, so a new name in it is on the disk. Best-effort. */
function syncDir(dir: string): void {
  let fd: number
  try {
    fd = openSync(dir, "r")
  } catch {
    return
  }
  try {
    fsyncSync(fd)
  } catch {
    // Not all platforms can sync a directory.
  }
  closeQuiet(fd)
}

function closeQuiet(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // closed
  }
}

function remove(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // absent, or the folder refuses
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function clock(deps: RewindDeps): Date {
  return deps.now ? deps.now() : new Date()
}

function clip(value: string): string {
  if (value.length <= TEXT_MAX) return value
  return Array.from(value).slice(0, TEXT_MAX).join("")
}

function errno(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === "string" ? code : undefined
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function fail(code: RewindFailureCode, message: string): RewindFailure {
  return { ok: false, code, message }
}
