/**
 * Which lines of a file version the model did not see. Write replaces the full
 * file, so it needs Reads that together showed each line.
 *
 * A line counts only when the final text of the Read result has it complete,
 * with its number. So `offset`, `limit`, the output limits, and each later step
 * that hides or changes text all count, and this module needs no data from them.
 *
 * Line indexes start at 0. Ranges are flat pairs: start, then end (not included).
 *
 * @module tools/shown-lines
 */

import { isUtf8 } from "node:buffer"

import type {
  FileCoverage,
  FileObservation,
  FileTrackingStore,
  TrackedFile,
} from "../session/file-tracking-store.ts"

import { containsScrubbableDataUri } from "./embedded-payload-scrub.ts"
import { type FileSnapshot, sameObservation } from "./file-observation.ts"
import { clearReadRefusal } from "./read-refusals.ts"
import { MAX_TOOL_OUTPUT_LINE_CHARS } from "./truncation-parts.ts"

/** The most ranges that a refusal names. */
const MAX_NAMED_RANGES = 5

/**
 * The binary guard withholds a result with a NUL in its first 8192 characters.
 * Half of that leaves space for a note before the first line.
 */
const NUL_HEAD_CHARS = 4096

/** The lines as Read numbers them. The empty text after a final newline is not a line. */
function fileLines(content: string): string[] {
  const lines = content.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

/** The range of all lines of a file with `count` lines. */
function allLines(count: number): number[] {
  return count > 0 ? [0, count] : []
}

/** The unread lines of a file with `count` lines. A range past its end is not true, so nothing is known. */
function unreadLines(unread: number[] | undefined, count: number): number[] {
  return unread && (unread.at(-1) ?? 0) <= count ? unread : allLines(count)
}

/** Line indexes as ranges. */
function sortedRanges(lines: ReadonlySet<number>): number[] {
  const ranges: number[] = []
  for (const line of [...lines].sort((a, b) => a - b)) {
    if (ranges.at(-1) === line) ranges[ranges.length - 1] = line + 1
    else ranges.push(line, line + 1)
  }
  return ranges
}

/** `ranges` without the ranges `remove`. Both are sorted, so one pass is sufficient. */
function subtract(ranges: readonly number[], remove: readonly number[]): number[] {
  const left: number[] = []
  let r = 0
  for (let i = 0; i < ranges.length; i += 2) {
    let start = ranges[i] ?? 0
    const end = ranges[i + 1] ?? 0
    while (r < remove.length && (remove[r + 1] ?? 0) <= start) r += 2
    // The last range of `remove` here can also cover a part of the next range.
    for (let k = r; k < remove.length && (remove[k] ?? 0) < end; k += 2) {
      const from = remove[k] ?? 0
      if (start < from) left.push(start, from)
      start = remove[k + 1] ?? 0
    }
    if (start < end) left.push(start, end)
  }
  return left
}

/** One Read of a text file. */
export interface TextRead {
  content: string
  offset: number
  limit: number | undefined
  /** The text before the first line. */
  note: string
}

/**
 * Compare the final body of a Read with the file.
 *
 * `cut` has a line only when it is sure that no Read shows it: the line is
 * above the limit for one line, the data URI scrub changed it, or it has a NUL
 * that makes each Read of it binary. For all other causes a new Read can help.
 */
function compare(read: TextRead, lines: string[], body: string) {
  const start = read.offset
  const end = Math.min(read.limit ? start + read.limit : lines.length, lines.length)
  const shown = new Set<number>()
  const changed = new Map<number, string>()
  for (const row of body.slice(body.startsWith(read.note) ? read.note.length : 0).split("\n")) {
    const tab = row.indexOf("\t")
    if (tab < 1 || !/^\d+$/.test(row.slice(0, tab))) continue
    const index = Number(row.slice(0, tab)) - 1
    if (index < start || index >= end) continue
    const got = row.slice(tab + 1)
    if (got === lines[index]) shown.add(index)
    else changed.set(index, got)
  }
  const cut = new Set<number>()
  for (const [i, got] of changed) {
    const line = lines[i] ?? ""
    const isLong = `${i + 1}\t${line}`.length > MAX_TOOL_OUTPUT_LINE_CHARS
    // The start of a line alone is the byte limit, and a later Read can show that line.
    if (isLong || (!line.startsWith(got) && containsScrubbableDataUri(line))) cut.add(i)
  }
  // The position in a Read from the start. A Read with an offset has the line earlier.
  let position = 0
  for (let i = 0; i < end && position < NUL_HEAD_CHARS; i++) {
    const row = `${i + 1}\t${lines[i]}\n`
    const nul = row.indexOf("\0")
    if (i >= start && nul >= 0 && position + nul < NUL_HEAD_CHARS) cut.add(i)
    position += row.length
  }
  for (const i of shown) cut.delete(i)
  return { shown: sortedRanges(shown), cut: sortedRanges(cut) }
}

/** What the model knows of this version of the file. */
function coverageOf(
  store: FileTrackingStore,
  path: string,
  observation: FileObservation,
): FileCoverage | undefined {
  const record = store.lookup(path)
  if (!record?.observation || !sameObservation(record.observation, observation)) return undefined
  const { unread, cut, before } = record
  return { unread, cut, before }
}

/** The link between a tool call and the delivery of its result to the model. */
export interface ReadDelivery {
  /** The id of the model answer of the call. Omitted: not known. */
  answerId?: string
  /** Read sets it. Call it with the final body, when the model gets the result. */
  note?: (body: string) => void
}

/**
 * Record a Read, and set `delivery.note`, which adds the lines or the media.
 * Until then the Read permits Edit but adds no knowledge. The lines that earlier
 * Reads of the same version showed stay.
 */
export function trackRead(
  store: FileTrackingStore,
  file: FileSnapshot & { path: string; requested: string },
  read: TextRead | "media",
  delivery: ReadDelivery = {},
): void {
  const { path, requested, observation } = file
  clearReadRefusal(store, path)
  // In memory only: the delivery saves, so that one Read makes one line on disk.
  store.trackObserved(path, observation, requested, coverageOf(store, path, observation), false)
  const lossy = read !== "media" && read.content.includes("\uFFFD") && !isUtf8(file.bytes)
  delivery.note = (body) => {
    const old = coverageOf(store, path, observation)
    // A different version is in the record now.
    if (!old) return
    const { answerId } = delivery
    const before =
      answerId === undefined || old.before?.answerId === answerId
        ? old.before
        : { answerId, ...(old.unread ? { unread: old.unread } : {}) }
    if (read === "media") {
      // The model gets media as one piece.
      store.trackObserved(path, observation, path, { unread: [], before })
      return
    }
    if (lossy) {
      // A replacement character is not the original byte. Keep prior media coverage only.
      const all = allLines(fileLines(read.content).length)
      store.trackObserved(path, observation, path, old.unread?.length === 0 ? old : { unread: all })
      return
    }
    const lines = fileLines(read.content)
    const now = compare(read, lines, body)
    const unread = subtract(unreadLines(old.unread, lines.length), now.shown)
    // The cut lines of this Read and of earlier Reads, without a line that some Read showed.
    const notCut = subtract(subtract(unread, old.cut ?? []), now.cut)
    store.trackObserved(path, observation, path, { unread, cut: subtract(unread, notCut), before })
  }
}

/**
 * What the model knows after its own change. It sent all of the text of a
 * Write. An Edit keeps full knowledge. It can move lines, so after a partial
 * Read no line counts, and a Write needs new Reads.
 */
export function coverageAfter(tool: "Edit" | "Write", record?: TrackedFile): FileCoverage {
  if (tool === "Write") return { unread: [] }
  const keep = (unread?: number[]) => (unread?.length === 0 ? { unread } : {})
  const before = record?.before
  return {
    ...keep(record?.unread),
    ...(before ? { before: { answerId: before.answerId, ...keep(before.unread) } } : {}),
  }
}

/** The facts of a refused Write. */
export type UnreadCause =
  | {
      /** `cut`: Read cannot show these lines. `partial`: a new Read can help. */
      state: "partial" | "cut"
      /** Line numbers from 1, for example `6-20,31`. */
      unread: string
      /** The number of ranges that `unread` does not name. */
      more?: number
    }
  /** The Reads showed all lines, but the model sent the Write before it saw them. */
  | { state: "same_answer" }
  /** The text decoder cannot show the exact bytes. */
  | { state: "unreadable" }

/** Why the model does not know all of this file, or undefined when it does. No record: a host with no store. */
export function unreadCause(
  record: TrackedFile | undefined,
  snapshot: FileSnapshot | null,
  { answerId }: ReadDelivery = {},
): UnreadCause | undefined {
  if (!record || !snapshot) return undefined
  const { cut = [], before } = record
  const early = answerId !== undefined && before?.answerId === answerId ? before : undefined
  if (record.unread?.length === 0 && (!early || early.unread?.length === 0)) return undefined
  if (record.unread?.length && !isUtf8(snapshot.bytes)) return { state: "unreadable" }
  const { length } = fileLines(new TextDecoder().decode(snapshot.bytes))
  const unread = unreadLines(record.unread, length)
  if (unread.length === 0) {
    return early && unreadLines(early.unread, length).length > 0
      ? { state: "same_answer" }
      : undefined
  }
  const ranges = cut.length > 0 ? cut : unread
  const names: string[] = []
  for (let i = 0; i < ranges.length && names.length < MAX_NAMED_RANGES; i += 2) {
    const [start = 0, end = 0] = ranges.slice(i, i + 2)
    names.push(end - start === 1 ? `${end}` : `${start + 1}-${end}`)
  }
  const more = ranges.length / 2 - names.length
  return {
    state: cut.length > 0 ? "cut" : "partial",
    unread: names.join(","),
    ...(more > 0 ? { more } : {}),
  }
}
