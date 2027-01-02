/**
 * Undo, the list of removed chats, and the sweep (contracts 1.3, spec 5.3).
 *
 * `restoreRemovedChat` makes a saved copy the active chat again. It saves the
 * present chat first, so an undo of an undo works. It uses the steps and the 3
 * helpers of `session-rewind.ts`:
 *
 * 1. Take the lock.
 * 2. Read the saved copy and the active file, compare `expect`.
 * 3. Ask the host (`beforeWrite`, synchronous).
 * 4. Write the saved copy of the present chat.
 * 5. Append its line to the sidecar.
 * 6. to 8. Write the temporary file, `stat`, `rename`. Then move each line that
 *    another process appended in the meantime to the new saved copy.
 * 9. Remove the lock.
 *
 * Delete rule: nothing here deletes or changes an older saved copy. The only
 * copy that an undo removes is its own new copy, when the same call is refused.
 * The sweep removes only old temporary files and a stale lock.
 *
 * @module session/session-rewind-restore
 */

import {
  appendFileSync,
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { processDiagnostics } from "../diagnostics/hub.ts"
import { currentDiagnosticsScope } from "../diagnostics/run-scope.ts"
import type { Message } from "../llm/messages.ts"

import {
  appendRemovedLine,
  isRewindScratchFile,
  type RemovedChatInfo,
  readRemovedChats,
  removedChatNumber,
  removedSidecarPath,
} from "./removed-index.ts"
import type {
  HistoryEditRecord,
  HistoryRestoreRecord,
  RemovedCounts,
  RemovedSummary,
  RewindExpect,
  RewindNote,
} from "./rewind-records.ts"
import { foldRecordsForModel, repairMessages } from "./session-restore.ts"
import {
  countTail,
  type PreparedRewind,
  type RewindDeps,
  type RewindDone,
  type RewindFailure,
  type RewindFailureCode,
  replaceActiveFile,
  withRewindLock,
  writeSavedCopy,
} from "./session-rewind.ts"
import {
  defaultSessionsDir,
  indexFilePath,
  type MetaRecord,
  parseLines,
  type SessionRecord,
  sessionFilePath,
} from "./session-store.ts"

/** The input of {@link restoreRemovedChat}. */
export interface RestoreRemovedChatInput {
  sid: string
  removedChatId: string
  /** The records after the last `history_edit` or `history_restore` record. */
  expect: RewindExpect
  /** The description of the active chat, which the call saves first. */
  removed?: RemovedSummary
  note?: RewindNote
}

/** The result of {@link sweepRewindLeftovers}. */
export interface RewindSweepResult {
  /** The number of removed temporary files. */
  tmpRemoved: number
  /** True when the sweep removed a stale lock. */
  lockRemoved: boolean
  /** The number of sidecar lines that the sweep added. */
  linesAdded: number
}

const SAFE_ID = /^[A-Za-z0-9_-]+$/
/** The longest text of a sidecar line, in characters. */
const TEXT_MAX = 200
/** A temporary file is old, and the sweep removes it, after this time. */
const TMP_OLD_MS = 60 * 1000
/** The first read of a saved copy in the sweep: the meta record is in it. */
const HEAD_BYTES = 64 * 1024
const NEWLINE_BYTE = 0x0a
const NO_COUNTS: RemovedCounts = {
  prompts: 0,
  replies: 0,
  toolCalls: 0,
  firstTs: "",
  lastTs: "",
  firstNumber: 0,
  lastNumber: 0,
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

/**
 * List the removed chats of `sid`, newest first. It reads only the sidecar.
 *
 * @param sid - The session id
 * @param deps - The sessions directory. Default: the directory of the agent home
 * @returns The rows. {@link restoreRemovedChat} accepts the id of each row
 */
export function listRemovedChats(
  sid: string,
  deps: Pick<RewindDeps, "dir"> = {},
): RemovedChatInfo[] {
  if (!SAFE_ID.test(sid)) return []
  return readRemovedChats(sid, deps.dir ?? defaultSessionsDir())
}

// ---------------------------------------------------------------------------
// The undo
// ---------------------------------------------------------------------------

/** The id of the copy that this call made, when it made one. */
interface OwnCopy {
  id?: string
}

/**
 * Make a removed chat the active chat again. The active chat is saved first.
 *
 * It accepts each id that {@link listRemovedChats} gives. Another id, and a
 * copy that is absent or damaged, gives `copy_missing`. A refused act changes
 * no byte of the active file and leaves no new copy.
 *
 * `input.expect` must be the count of the `user`, `assistant`, `tool_result`
 * and `compact` records after the last `history_edit` or `history_restore`
 * record of the active file, or from the file start when there is none.
 *
 * @param input - The session, the removed chat and the expected tail
 * @param deps - The injected parts
 * @returns The result of the act, or the reason of the refusal
 */
export function restoreRemovedChat(
  input: RestoreRemovedChatInput,
  deps: RewindDeps = {},
): RewindDone | RewindFailure {
  if (!SAFE_ID.test(input.sid)) return fail("invalid_input", "invalid session id")
  const dir = deps.dir ?? defaultSessionsDir()
  const path = sessionFilePath(input.sid, dir)
  if (!isFile(path)) return fail("not_found", `session not found: ${input.sid}`)
  const own: OwnCopy = {}
  try {
    return withRewindLock(input.sid, dir, deps, () => restoreLocked(input, dir, path, deps, own))
  } catch (err) {
    // The test hook acts as a crash: its throw goes to the test.
    if (deps.fault) throw err
    // An error that no step expects. The new copy of this refused act goes, but
    // only when a read proves that the active file does not name it.
    if (own.id !== undefined && activeFileDoesNotName(path, own.id)) removeOwnCopy(dir, own.id)
    return fail("write_failed", `the undo stopped: ${text(err)}`)
  }
}

/** Steps 2 to 8. The caller holds the lock. */
function restoreLocked(
  input: RestoreRemovedChatInput,
  dir: string,
  path: string,
  deps: RewindDeps,
  own: OwnCopy,
): RewindDone | RewindFailure {
  // Step 2: the saved copy. Only an id of the list becomes a file name here.
  const row = readRemovedChats(input.sid, dir).find((r) => r.removedChatId === input.removedChatId)
  const copy = row ? readCopy(join(dir, `${row.backupSid}.jsonl`), row.bytes) : null
  if (!copy) return fail("copy_missing", "the removed chat is not there or is damaged")

  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return fail("not_found", `session not found: ${input.sid}`)
  }
  try {
    return restoreRead(input, dir, path, deps, own, copy, fd)
  } finally {
    // The handle stays open until the end of the act, so that the file system
    // cannot give the inode number of the read to another file.
    closeQuiet(fd)
  }
}

/** Steps 2 (the active file) to 8. `fd` is the open active file. */
function restoreRead(
  input: RestoreRemovedChatInput,
  dir: string,
  path: string,
  deps: RewindDeps,
  own: OwnCopy,
  copy: readonly Line[],
  fd: number,
): RewindDone | RewindFailure {
  const buf = readFileSync(fd)
  const active = toLines(buf.toString("utf8")).lines
  const records = active.map((l) => l.record)
  // The count rule: after the last audit record, or from the file start with none.
  const auditIndex = records.findLastIndex(isAudit)
  const now = countTail(records, auditIndex + 1)
  if (now.tailRecords !== input.expect.tailRecords || now.lastTs !== input.expect.lastTs)
    return { ...fail("changed", "the chat changed after it was read"), now }
  const metaLine = active.find((l) => l.record.kind === "meta")
  if (!metaLine)
    return fail("save_failed", "the session has no meta record, so no copy can be saved")
  const meta = metaLine.record as MetaRecord
  // The note goes into the audit record. It must serialize before a byte is written.
  const note = plainNote(input.note)
  if (note === null) return fail("invalid_input", "the note of the undo is not plain data")

  // The try: what the undo takes out of the chat.
  const tried = records.slice(auditIndex + 1).filter(isChat)
  const counts = input.removed ? cleanCounts(input.removed.counts) : countRecords(tried)
  let modelMessages: Message[]
  try {
    modelMessages = repairMessages(foldRecordsForModel([meta, ...copy.map((l) => l.record)]))
  } catch (err) {
    return fail("copy_missing", `the removed chat is damaged: ${text(err)}`)
  }

  // Step 3: the host check. No byte is written before it.
  const refusal = askHost(deps, { kind: "undo", removedRecords: tried.length, modelMessages })
  if (refusal) return refusal

  // Step 4: the saved copy of the present chat.
  const at = clock(deps).toISOString()
  let saved: { removedChatId: string; bytes: number }
  try {
    saved = writeSavedCopy(records, input.sid, dir, at)
  } catch (err) {
    return fail("save_failed", `the saved copy was not written: ${text(err)}`)
  }
  own.id = saved.removedChatId
  deps.fault?.(4)

  // Step 5: the sidecar line. It stays after a refused act.
  const base: RemovedChatInfo = {
    removedChatId: saved.removedChatId,
    by: "undo",
    at,
    backupSid: saved.removedChatId,
    backupOfSid: input.sid,
    ...counts,
    bytes: saved.bytes,
  }
  if (typeof input.removed?.firstText === "string") base.firstText = clip(input.removed.firstText)
  if (typeof input.removed?.lastText === "string") base.lastText = clip(input.removed.lastText)
  // The list hides a row with 0 prompts and 0 replies. That is correct for an
  // empty try only: a chat that is in no other copy must stay a row.
  const onlyHere = now.tailRecords > 0 || !sourceCopyExists(records[auditIndex], dir)
  const line = onlyHere ? asRow(base) : base
  try {
    appendRemovedLine(input.sid, dir, line)
  } catch (err) {
    removeOwnCopy(dir, saved.removedChatId)
    return fail("save_failed", `the saved copy was not recorded: ${text(err)}`)
  }
  deps.fault?.(5)

  // Steps 6 to 8: the active meta, the removed chat, the process records of
  // the active file (a saved copy has none), and the audit record.
  const audit: HistoryRestoreRecord = {
    kind: "history_restore",
    ts: at,
    restoredFrom: input.removedChatId,
    savedAs: saved.removedChatId,
    removed: counts,
  }
  if (note) audit.notePending = note
  const newLines = [
    metaLine.raw,
    ...copy.map((l) => l.raw),
    ...active.filter((l) => isProcessRecord(l.record)).map((l) => l.raw),
    JSON.stringify(audit),
  ]
  const replaced = replaceActiveFile(path, newLines, buf.length, deps, fstatSync(fd))
  if (!replaced.ok) {
    // The act is refused: the active file still holds the present chat, and no
    // record names the new copy. This is the only delete of a copy file.
    removeOwnCopy(dir, saved.removedChatId)
    if (replaced.code === "write_failed")
      return fail("write_failed", "the session file was not replaced")
    const failure = fail("changed", "the chat changed during the undo")
    const tail = tailNow(path)
    return tail ? { ...failure, now: tail } : failure
  }

  // The chat is back. Nothing after this line can refuse the act.
  const late = replaced.lateLines.flatMap((l) => parseLines(l).records).filter(isChat)
  if (replaced.lateLines.length > 0) keepLateLines(dir, input.sid, line, replaced.lateLines, late)
  appendSharedIndex(meta, saved.removedChatId, input.sid, dir, at)
  const before = toolUseIds([...records, ...late])
  const after = toolUseIds(copy.map((l) => l.record))
  const beforeSet = new Set(before)
  const afterSet = new Set(after)
  return {
    ok: true,
    kind: "undo",
    removedChatId: saved.removedChatId,
    removedRecords: tried.length + late.length,
    cutTs: recordTs(tried[0]) || at,
    modelMessages,
    removedToolUseIds: before.filter((id) => !afterSet.has(id)),
    restoredToolUseIds: after.filter((id) => !beforeSet.has(id)),
  }
}

/** One line of a session file that is a record, with its exact text. */
interface Line {
  raw: string
  record: SessionRecord
}

/** The record lines of a text. `bad` is the number of lines that are not a record. */
function toLines(content: string): { lines: Line[]; bad: number } {
  const lines: Line[] = []
  let bad = 0
  for (const raw of content.split("\n")) {
    if (raw.length === 0) continue
    const record = parseLines(raw).records[0]
    if (record) lines.push({ raw, record })
    else bad++
  }
  return { lines, bad }
}

/**
 * Read a saved copy. It is never written.
 *
 * `null` for a copy that is absent or damaged: shorter than its recorded size,
 * a line that is not a record, or no meta record of a saved copy. A bad line
 * after the recorded size is skipped: it is a late line of another process
 * that a crash cut, and the chat before it is complete.
 *
 * @returns The chat lines: no `meta`, `attach` or `detach` record
 */
function readCopy(path: string, bytes: number | undefined): Line[] | null {
  let buf: Buffer
  try {
    buf = readFileSync(path)
  } catch {
    return null
  }
  const size = bytes ?? buf.length
  if (buf.length < size) return null
  const main = toLines(buf.toString("utf8", 0, size))
  const meta = main.lines[0]?.record
  if (main.bad > 0 || meta?.kind !== "meta" || meta.backup !== true) return null
  return [...main.lines, ...toLines(buf.toString("utf8", size)).lines].filter((l) =>
    isChat(l.record),
  )
}

/**
 * Tell whether the copy that the active chat came from is still there. With an
 * empty try, the active chat is that copy or the first part of it.
 */
function sourceCopyExists(audit: SessionRecord | undefined, dir: string): boolean {
  let id: unknown
  if (audit?.kind === "history_edit") id = audit.backupSid
  else if (audit?.kind === "history_restore") id = audit.restoredFrom
  return typeof id === "string" && SAFE_ID.test(id) && isFile(join(dir, `${id}.jsonl`))
}

/** True only when the active file was read and no audit record in it names `id`. */
function activeFileDoesNotName(path: string, id: string): boolean {
  try {
    return !parseLines(readFileSync(path, "utf8")).records.some(
      (r) => r.kind === "history_restore" && r.savedAs === id,
    )
  } catch {
    return false
  }
}

/** The tail of the file now, for a `changed` result. */
function tailNow(path: string): RewindExpect | undefined {
  try {
    const { records } = parseLines(readFileSync(path, "utf8"))
    return countTail(records, records.findLastIndex(isAudit) + 1)
  } catch {
    return undefined
  }
}

/**
 * Add the late lines to the new saved copy, then append a second sidecar line
 * with the same id. Best-effort: the undo is done, so a failure cannot refuse it.
 */
function keepLateLines(
  dir: string,
  sid: string,
  line: RemovedChatInfo,
  lateLines: readonly string[],
  late: readonly SessionRecord[],
): void {
  try {
    const fd = openSync(join(dir, `${line.removedChatId}.jsonl`), "a")
    let bytes: number
    try {
      writeFileSync(fd, `${lateLines.join("\n")}\n`)
      fsyncSync(fd)
      bytes = fstatSync(fd).size
    } finally {
      closeSync(fd)
    }
    if (late.length === 0) {
      appendRemovedLine(sid, dir, { ...line, bytes })
      return
    }
    const more = countRecords(late)
    const { noCounts: _noCounts, ...rest } = line
    appendRemovedLine(
      sid,
      dir,
      asRow({
        ...rest,
        prompts: line.prompts + more.prompts,
        replies: line.replies + more.replies,
        toolCalls: line.toolCalls + more.toolCalls,
        firstTs: line.firstTs || more.firstTs,
        lastTs: more.lastTs || line.lastTs,
        bytes,
      }),
    )
  } catch (err) {
    // The late lines can be in no file now. Tell it: this must never be silent.
    try {
      const diagnostics = currentDiagnosticsScope() ?? processDiagnostics()
      diagnostics.warn(
        "session-rewind.late-lines-not-saved",
        `An undo of session ${sid} could not add ${lateLines.length} late line(s) of another process to the saved copy ${line.removedChatId} (${text(err)}).`,
      )
    } catch {
      // The undo is done: no error after the rename can go to the caller.
    }
  }
}

/** The line of the shared session index, as a rewind writes it. Best-effort. */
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
    // The list of removed chats does not read this index.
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
  const later = result as PromiseLike<unknown> | null | undefined
  if (typeof later?.then !== "function") return null
  // An async check cannot refuse in time. Its late rejection must not be unhandled.
  later.then(undefined, () => {})
  return fail("handler_unavailable", "the host check of an undo must be synchronous")
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/**
 * Remove what a crashed rewind left behind: each temporary file older than 60 s
 * and a stale lock. Add a sidecar line for each saved copy of `sid` that has none.
 *
 * It deletes no saved copy, also not a damaged one. A damaged copy gets no
 * line, because an undo cannot use it. The sweep does nothing while another
 * process holds the lock, and takes no lock when there is no work.
 *
 * @param sid - The session id
 * @param deps - The sessions directory, the clock and the process check
 * @returns What the sweep did
 */
export function sweepRewindLeftovers(
  sid: string,
  deps: Pick<RewindDeps, "dir" | "now" | "pidAlive"> = {},
): RewindSweepResult {
  const nothing: RewindSweepResult = { tmpRemoved: 0, lockRemoved: false, linesAdded: 0 }
  if (!SAFE_ID.test(sid)) return nothing
  const dir = deps.dir ?? defaultSessionsDir()
  const nowMs = clock(deps).getTime()
  const first = findLeftovers(sid, dir, nowMs)
  if (!first.lock && first.tmps.length === 0 && first.orphans.length === 0) return nothing
  const swept = withRewindLock(sid, dir, deps, (): RewindSweepResult => {
    // Look again with the lock: an act can have ended between the 2 reads.
    const { tmps, orphans } = findLeftovers(sid, dir, nowMs)
    let tmpRemoved = 0
    for (const name of tmps) if (remove(join(dir, name))) tmpRemoved++
    return {
      tmpRemoved,
      // The lock was there and this call has it now, so the old one was stale,
      // or its owner removed it in between.
      lockRemoved: first.lock,
      linesAdded: addOrphanLines(sid, dir, orphans),
    }
  })
  return "ok" in swept ? nothing : swept
}

/** The files that the sweep must handle. It changes nothing. */
function findLeftovers(
  sid: string,
  dir: string,
  nowMs: number,
): { lock: boolean; tmps: string[]; orphans: string[] } {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { lock: false, tmps: [], orphans: [] }
  }
  const tmps = names.filter(
    (name) => name.endsWith(".tmp") && isRewindScratchFile(name) && isOlder(join(dir, name), nowMs),
  )
  const copies = names
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .filter((id) => removedChatNumber(sid, id) > 0)
    .toSorted((a, b) => removedChatNumber(sid, a) - removedChatNumber(sid, b))
  const known = copies.length > 0 ? sidecarIds(sid, dir) : new Set<string>()
  return {
    lock: names.includes(`${sid}.rewind.lock`),
    tmps,
    orphans: copies.filter((id) => !known.has(id)),
  }
}

/**
 * The id of each sidecar line, also of a line that the list hides. So a copy
 * with an empty try does not get a second line at each open.
 */
function sidecarIds(sid: string, dir: string): Set<string> {
  const ids = new Set<string>()
  let content: string
  try {
    content = readFileSync(removedSidecarPath(sid, dir), "utf8")
  } catch {
    return ids
  }
  for (const raw of content.split("\n")) {
    try {
      const id = (JSON.parse(raw) as { removedChatId?: unknown } | null)?.removedChatId
      if (typeof id === "string") ids.add(id)
    } catch {
      // An empty line or a torn line names no copy.
    }
  }
  return ids
}

/** Append one sidecar line for each orphan copy that is sound. Returns the number of lines. */
function addOrphanLines(sid: string, dir: string, orphans: readonly string[]): number {
  if (orphans.length === 0) return 0
  const audits = new Map<string, HistoryEditRecord | HistoryRestoreRecord>()
  try {
    for (const r of parseLines(readFileSync(sessionFilePath(sid, dir), "utf8")).records) {
      if (r.kind === "history_edit") audits.set(r.backupSid, r)
      else if (r.kind === "history_restore") audits.set(r.savedAs, r)
    }
  } catch {
    // No active file: the meta record of the copy has the time.
  }
  let added = 0
  for (const id of orphans) {
    const copy = inspectCopy(join(dir, `${id}.jsonl`))
    if (!copy) continue
    const audit = audits.get(id)
    const line: RemovedChatInfo = {
      removedChatId: id,
      by: audit?.kind === "history_restore" ? "undo" : "rewind",
      at: recordTs(audit) || copy.at,
      backupSid: id,
      backupOfSid: sid,
      ...(audit?.removed ? cleanCounts(audit.removed) : NO_COUNTS),
      bytes: copy.bytes,
    }
    appendRemovedLine(sid, dir, asRow(line))
    added++
  }
  return added
}

/**
 * Read the meta record and the last byte of a saved copy, not the full file.
 * `null` for a copy that a crash cut: no meta record, or no newline at the end.
 */
function inspectCopy(path: string): { at: string; bytes: number } | null {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  try {
    const { size, mtime } = fstatSync(fd)
    const last = new Uint8Array(1)
    if (size === 0 || readSync(fd, last, 0, 1, size - 1) !== 1 || last[0] !== NEWLINE_BYTE)
      return null
    const head = Buffer.alloc(Math.min(size, HEAD_BYTES))
    const got = readSync(fd, head, 0, head.length, 0)
    const end = head.subarray(0, got).indexOf(NEWLINE_BYTE)
    const firstLine =
      end >= 0 ? head.toString("utf8", 0, end) : (readFileSync(path, "utf8").split("\n")[0] ?? "")
    const meta = parseLines(firstLine).records[0]
    if (meta?.kind !== "meta" || meta.backup !== true) return null
    const at = typeof meta.createdAt === "string" ? meta.createdAt : mtime.toISOString()
    return { at, bytes: size }
  } catch {
    return null
  } finally {
    closeQuiet(fd)
  }
}

function isOlder(path: string, nowMs: number): boolean {
  try {
    return nowMs - statSync(path).mtimeMs > TMP_OLD_MS
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Small parts
// ---------------------------------------------------------------------------

/** Make sure that the list shows the line: with no prompt and no reply it gets `noCounts`. */
function asRow(line: RemovedChatInfo): RemovedChatInfo {
  if (line.prompts > 0 || line.replies > 0) return line
  return { ...line, ...NO_COUNTS, noCounts: true }
}

function isAudit(r: SessionRecord): boolean {
  return r.kind === "history_edit" || r.kind === "history_restore"
}

/** A record about a process. It belongs to the session file, not to a chat. */
function isProcessRecord(r: SessionRecord): boolean {
  return r.kind === "attach" || r.kind === "detach"
}

function isChat(r: SessionRecord): boolean {
  return r.kind !== "meta" && !isProcessRecord(r)
}

function recordTs(r: SessionRecord | undefined): string {
  const ts = (r as { ts?: unknown } | undefined)?.ts
  return typeof ts === "string" ? ts : ""
}

/** Count records, when the caller gave no counts. The 2 prompt numbers are 0. */
function countRecords(records: readonly SessionRecord[]): RemovedCounts {
  return {
    prompts: records.filter((r) => r.kind === "user").length,
    replies: records.filter((r) => r.kind === "assistant").length,
    toolCalls: toolUseIds(records).length,
    firstTs: recordTs(records[0]),
    lastTs: recordTs(records.at(-1)),
    firstNumber: 0,
    lastNumber: 0,
  }
}

/** Counts from outside of this module, as plain numbers and strings. */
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

/** The note as plain data. `undefined` for no note, `null` for one that does not serialize. */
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

/** The id of each tool call in the records. */
function toolUseIds(records: readonly SessionRecord[]): string[] {
  const ids: string[] = []
  for (const r of records) {
    if (r.kind !== "assistant" || !Array.isArray(r.content)) continue
    // A record comes from the disk, so a block can have any shape.
    for (const block of r.content as unknown[]) {
      const b = block as { type?: unknown; id?: unknown } | null
      if (b?.type === "tool_use" && typeof b.id === "string") ids.push(b.id)
    }
  }
  return ids
}

/** Remove the new copy of a refused undo: only the id that `writeSavedCopy` gave in the same call. */
function removeOwnCopy(dir: string, removedChatId: string): void {
  remove(join(dir, `${removedChatId}.jsonl`))
}

function remove(path: string): boolean {
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

function closeQuiet(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    // closed
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function clock(deps: { now?: () => Date }): Date {
  return deps.now ? deps.now() : new Date()
}

function clip(value: string): string {
  return value.length <= TEXT_MAX ? value : Array.from(value).slice(0, TEXT_MAX).join("")
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function fail(code: RewindFailureCode, message: string): RewindFailure {
  return { ok: false, code, message }
}
