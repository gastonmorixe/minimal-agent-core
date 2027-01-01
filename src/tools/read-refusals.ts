/**
 * The text of a refused Edit or Write. The usual text asks for a Read. In some
 * cases a Read cannot help, and then the text must name a different step. This
 * module selects that text only. It never permits or refuses a change.
 *
 * The files that Read refused stay in memory. After a restart the usual text
 * comes one time, and the next Read fills the data again.
 *
 * @module tools/read-refusals
 */

import { lstatSync, statSync } from "node:fs"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { FileObservation, FileTrackingStore } from "../session/file-tracking-store.ts"

import type { EditReason } from "./edit-reason.ts"
import { missingTargetDetail } from "./file-observation.ts"
import { resolveWhitespaceConfusablePath } from "./path-heal.ts"
import { notReadText, staleReadText, writeErrorText } from "./tool-result-text.ts"

const refusals = new WeakMap<FileTrackingStore, Map<string, string>>()

function statOf(path: string) {
  try {
    return statSync(path, { bigint: true })
  } catch {
    return undefined
  }
}

/** A changed file gets a new key, so an old refusal does not apply to it. */
function keyOf(dev: unknown, ino: unknown, size: unknown, mtimeNs: unknown = ""): string {
  return [dev, ino, size, mtimeNs].join(":")
}

function note(store: FileTrackingStore | undefined, path: string, key: string): void {
  if (!store) return
  const paths = refusals.get(store) ?? new Map<string, string>()
  refusals.set(store, paths.set(path, key))
}

/**
 * Record that Read cannot make a record for this file, because of its type.
 * `seen` is the file that Read opened: the path can have a new file now.
 */
export function noteReadRefusal(
  store: FileTrackingStore | undefined,
  path: string,
  seen: FileObservation | undefined,
): void {
  if (seen) note(store, path, keyOf(seen.deviceId, seen.inodeId, seen.size, seen.mtimeNs))
}

/**
 * The same for a Read that has no observation of the file. Only a virtual file
 * (/proc), with no disk blocks, counts: a file that grew can be read again. The
 * key has no time, because the time of a virtual file is not stable.
 */
export function noteVirtualRead(store: FileTrackingStore | undefined, path: string): void {
  const stats = statOf(path)
  if (stats?.blocks === 0n) note(store, path, keyOf(stats.dev, stats.ino, stats.size))
}

/** A Read made a record, so an earlier refusal is not true now. */
export function clearReadRefusal(store: FileTrackingStore | undefined, path: string): void {
  if (store) refusals.get(store)?.delete(path)
}

/** True if the file is above the Read limit, or is the same file that Read refused. */
function isUnreadable(store: FileTrackingStore, path: string, maxBytes: number): boolean {
  const stats = statOf(path)
  if (!stats?.isFile()) return false
  if (stats.size > BigInt(maxBytes)) return true
  const { dev, ino, size, blocks, mtimeNs } = stats
  const key = refusals.get(store)?.get(path)
  return key === keyOf(dev, ino, size, mtimeNs) || (blocks === 0n && key === keyOf(dev, ino, size))
}

type Cause = { state?: "absent" | "unreadable"; similar?: string }

/** Why a Read of the target cannot help. Never throws: on an error, the usual text is correct. */
function causeOf({ tool, target, store, maxReadBytes }: RefusedCall): Cause {
  if (!store) return {}
  try {
    if (isUnreadable(store, target, maxReadBytes)) return { state: "unreadable" }
    const record = store.lookup(target)
    if (!record || lstatSync(target, { throwIfNoEntry: false })) return {}
    // The record stops the use of a similar name, and a Read of this name opens the similar file.
    const similar = resolveWhitespaceConfusablePath(target)
    if (similar !== null) return { similar }
    return record.confirmedAbsent && tool === "Edit" ? { state: "absent" } : {}
  } catch {
    // For example ENOTDIR, when a file replaced a folder of the path.
    return {}
  }
}

/** The refused call. */
export interface RefusedCall {
  tool: "Edit" | "Write"
  /** The absolute path of the file. */
  target: string
  /** The path as the model wrote it. */
  display: string
  store?: FileTrackingStore
  text?: SyntheticTextResolver
  /** The size limit of Read. */
  maxReadBytes: number
}

/** The result of a refused Edit or Write. Only an Edit has a `reason`. */
export function refuseMutation(
  call: RefusedCall,
  why: "unread" | "missing" | "changed",
): { content: string; is_error: true; reason?: EditReason } {
  const { tool, target, display, text } = call
  const refuse = (reason: EditReason, content: string) =>
    tool === "Edit"
      ? { content, is_error: true as const, reason }
      : { content, is_error: true as const }

  // Read cannot succeed on a link with no target, so do not tell the model to read it.
  const detail = tool === "Write" ? missingTargetDetail(target) : undefined
  if (detail) return { content: writeErrorText(text, detail), is_error: true }
  const cause = causeOf(call)
  if (why === "unread" || cause.state === "unreadable") {
    return refuse("missing_read", notReadText(text, tool, display, cause))
  }
  return refuse("stale", staleReadText(text, tool, display, why, cause.similar))
}
