/**
 * Sidecar of the removed chats of one session (contracts 1.2, spec 5.3).
 *
 * The file `<dir>/<sid>.removed.jsonl` is append only: one line for each chat
 * that a rewind or an undo saved. Nothing in this file deletes a saved copy,
 * and nothing here reads a saved copy or the shared `index.jsonl`.
 *
 * @module session/removed-index
 */

import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs"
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

const NEWLINE_BYTE = 0x0a
const SAFE_ID = /^[A-Za-z0-9_-]+$/
const DIGITS = /^\d+$/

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
 * A sidecar that ends with a torn line gets a newline first, so the new line
 * always starts on its own line.
 *
 * @param sid - The session id
 * @param dir - The sessions directory
 * @param line - The line to append
 * @throws Error when the sidecar cannot be opened, written or synced
 */
export function appendRemovedLine(sid: string, dir: string, line: RemovedChatInfo): void {
  const fd = openSync(removedSidecarPath(sid, dir), "a+")
  try {
    let prefix = ""
    const { size } = fstatSync(fd)
    if (size > 0) {
      const tail = new Uint8Array(1)
      if (readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== NEWLINE_BYTE) prefix = "\n"
    }
    const data = Buffer.from(`${prefix}${JSON.stringify(line)}\n`, "utf8")
    let offset = 0
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset)
      if (written <= 0) throw new Error(`appendRemovedLine: short write for ${sid}`)
      offset += written
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Read the removed chats of `sid` from its sidecar, newest first by `at`.
 *
 * The last line of an id wins. A line that does not parse is skipped. A line
 * whose copy file does not exist is ignored (one `stat` for each id). A row
 * with 0 prompts and 0 replies and no `noCounts` is left out.
 *
 * @param sid - The session id
 * @param dir - The sessions directory
 * @returns The rows. An empty list when the sidecar is absent
 */
export function readRemovedChats(sid: string, dir: string): RemovedChatInfo[] {
  const byId = new Map<string, { info: RemovedChatInfo; order: number }>()
  let order = 0
  for (const info of sidecarLines(sid, dir)) {
    // Delete first: the row takes the place of its last line.
    byId.delete(info.removedChatId)
    byId.set(info.removedChatId, { info, order: order++ })
  }
  const rows = [...byId.values()].filter(
    ({ info }) =>
      (info.noCounts === true || info.prompts > 0 || info.replies > 0) &&
      isFile(join(dir, `${info.backupSid}.jsonl`)),
  )
  rows.sort((a, b) => {
    if (a.info.at !== b.info.at) return a.info.at < b.info.at ? 1 : -1
    return b.order - a.order
  })
  return rows.map((r) => r.info)
}

/**
 * The id of the next saved copy of `sid`: `<sid>-backup-NN`.
 *
 * `NN` is 1 plus the highest number in the names of the directory and in the
 * lines of the sidecar. The sidecar keeps the line of a copy that the owner
 * deleted by hand and the line of a refused act, so a number is never used
 * again.
 *
 * @param sid - The session id
 * @param dir - The sessions directory
 * @returns The id
 */
export function nextRemovedChatId(sid: string, dir: string): string {
  let highest = 0
  for (const name of dirNames(dir)) {
    const dot = name.indexOf(".")
    highest = Math.max(highest, removedChatNumber(sid, dot < 0 ? name : name.slice(0, dot)))
  }
  for (const info of sidecarLines(sid, dir)) {
    highest = Math.max(highest, removedChatNumber(sid, info.removedChatId))
  }
  return removedChatIdFor(sid, highest + 1)
}

/**
 * The number of a saved copy id of `sid`.
 *
 * @param sid - The session id
 * @param id - A saved copy id, for example `<sid>-backup-03`
 * @returns The number, or 0 when `id` is not a saved copy id of `sid`
 */
export function removedChatNumber(sid: string, id: string): number {
  const head = `${sid}-backup-`
  if (!id.startsWith(head)) return 0
  const digits = id.slice(head.length)
  if (!DIGITS.test(digits)) return 0
  const n = Number(digits)
  return Number.isSafeInteger(n) ? n : 0
}

/**
 * The saved copy id of `sid` with the number `n`.
 *
 * @param sid - The session id
 * @param n - The number of the copy, from 1
 * @returns `<sid>-backup-NN`, with 2 digits or more
 */
export function removedChatIdFor(sid: string, n: number): string {
  return `${sid}-backup-${String(n).padStart(2, "0")}`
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

/** Each sound line of the sidecar of `sid`, in file order. */
function sidecarLines(sid: string, dir: string): RemovedChatInfo[] {
  let text: string
  try {
    text = readFileSync(removedSidecarPath(sid, dir), "utf8")
  } catch {
    return []
  }
  const out: RemovedChatInfo[] = []
  for (const raw of text.split("\n")) {
    if (raw.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    const info = toInfo(parsed)
    if (info) out.push(info)
  }
  return out
}

/** Make a clean line from a parsed value, or `null` for a wrong shape. */
function toInfo(value: unknown): RemovedChatInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const id = v.removedChatId
  if (typeof id !== "string" || !SAFE_ID.test(id)) return null
  if (v.by !== "rewind" && v.by !== "undo") return null
  if (typeof v.at !== "string") return null
  // The copy file name comes from this field, so it must be a plain id.
  const backupSid = typeof v.backupSid === "string" ? v.backupSid : id
  if (!SAFE_ID.test(backupSid)) return null
  const info: RemovedChatInfo = {
    removedChatId: id,
    by: v.by,
    at: v.at,
    backupSid,
    backupOfSid: typeof v.backupOfSid === "string" ? v.backupOfSid : "",
    prompts: count(v.prompts),
    replies: count(v.replies),
    toolCalls: count(v.toolCalls),
    firstTs: typeof v.firstTs === "string" ? v.firstTs : "",
    lastTs: typeof v.lastTs === "string" ? v.lastTs : "",
    firstNumber: count(v.firstNumber),
    lastNumber: count(v.lastNumber),
  }
  if (typeof v.firstText === "string") info.firstText = v.firstText
  if (typeof v.lastText === "string") info.lastText = v.lastText
  if (typeof v.bytes === "number" && Number.isFinite(v.bytes)) info.bytes = v.bytes
  if (v.noCounts === true) info.noCounts = true
  return info
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function dirNames(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
