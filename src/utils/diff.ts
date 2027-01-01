/**
 * Unified-diff helpers for the Edit and Write tools.
 *
 * Two builders:
 *
 * - {@link buildEditDiff} — fast path for `Edit`: we already have the exact
 *   `old_string`/`new_string` (and optionally `replaceAll`), so we just locate
 *   each match in the file, expand to whole lines, group matches that share
 *   a line, and keep equal first and last lines as context. Changes with
 *   touching context share one hunk. No diff algorithm needed.
 *
 * - {@link buildFileDiff} — general line-based diff for `Write` (or any
 *   before/after pair). Uses an LCS table for the lines between the equal
 *   first and last lines. A change above {@link MAX_TABLE_CELLS} or
 *   {@link MAX_CHANGED_LINES} gets no table: the diff is then partial
 *   ({@link isPartialDiff}).
 *
 * Both return a standard unified-diff string with `--- a/path`, `+++ b/path`,
 * and `@@ -oldStart,oldLen +newStart,newLen @@` hunk headers. Core passes
 * them to the host as plain text. The host decides how to show them (S29,
 * S41: the colorizer left core for the CLI terminal-kit).
 */

interface Hunk {
  oldStart: number // 1-based line number in `before`
  oldLen: number
  newStart: number // 1-based line number in `after`
  newLen: number
  lines: string[] // Includes display markers that do not count toward either length.
}

const NO_NEWLINE = "\\ No newline at end of file"

/**
 * The largest LCS table, in cells of 2 bytes. Measured on an M1 Max: 9 million
 * cells take about 40 ms and 20 MB, 25 million take 100 ms and 52 MB. The
 * limit is a change of about 3100 lines to 3100 other lines. It also keeps
 * each cell value (at most the smaller line count) far below 65536.
 */
const MAX_TABLE_CELLS = 10_000_000

/**
 * The most lines between the equal first and last lines, old plus new. The
 * table limit alone permits one line against 10 million. Measured on an M1 Max
 * with load: 20000 lines take 50 to 80 ms for the diff and its terminal rows
 * together, 50000 take 100 ms and more. Nobody reads that many rows.
 */
const MAX_CHANGED_LINES = 20_000

/** The rows of each side that a partial diff shows at most. */
const PARTIAL_ROWS = 20

/** The last row of a partial diff. A row with text of a file never starts with `\`. */
const PARTIAL_NOTE = "\\ The change is too large for a full diff. This is only its start."

/**
 * True when `patch` shows only the start of a change. Its rows are true, but
 * they do not give the line counts of the change.
 */
export function isPartialDiff(patch: string): boolean {
  return patch.endsWith(`\n${PARTIAL_NOTE}`)
}

/**
 * The added and removed lines of a patch from this module. `undefined` for a
 * partial diff, because its rows do not give the counts.
 */
export function diffLineCounts(patch: string): { added: number; removed: number } | undefined {
  if (isPartialDiff(patch)) return undefined
  // `formatHunk` writes exactly two header rows. Then each row starts with its mark.
  const rows = patch.split("\n").slice(2)
  const count = (mark: string): number => rows.filter((row) => row.startsWith(mark)).length
  return { added: count("+"), removed: count("-") }
}

/**
 * Split text into lines, preserving the fact that a trailing `\n` yields no
 * extra empty line (matches `git diff` semantics for our purposes).
 */
function splitLines(s: string): string[] {
  if (s === "") return []
  const arr = s.split("\n")
  if (arr[arr.length - 1] === "") arr.pop()
  return arr
}

function formatHunk(path: string, hunks: Hunk[]): string {
  if (hunks.length === 0) return ""
  // A line break in the path would make more rows, which look like rows of the diff.
  const name = path.replaceAll("\r", "\\r").replaceAll("\n", "\\n")
  const out: string[] = [`--- a/${name}`, `+++ b/${name}`]
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLen} +${h.newStart},${h.newLen} @@`)
    for (const line of h.lines) out.push(line)
  }
  return out.join("\n")
}

/**
 * Build a unified diff for an `Edit` tool invocation.
 *
 * Emits one hunk for each group of matches that share original lines.
 * Adds up to `contextLines` lines of context on each side of the changed
 * lines. Equal first and last lines of a group are context, not changes.
 */
export function buildEditDiff(
  filePath: string,
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  contextLines = 3,
): string {
  if (before === "" || oldString === "") return ""

  // Find all match offsets (or just the first one).
  const offsets: number[] = []
  let from = 0
  while (true) {
    const idx = before.indexOf(oldString, from)
    if (idx === -1) break
    offsets.push(idx)
    from = idx + oldString.length
    if (!replaceAll) break
  }
  if (offsets.length === 0) return ""

  const beforeLines = splitLines(before)
  // Precompute cumulative line offsets so we can convert char-offset → line index.
  const lineStartOffsets: number[] = [0]
  for (let i = 0; i < beforeLines.length; i++) {
    lineStartOffsets.push(lineStartOffsets[i] + beforeLines[i].length + 1)
  }
  const offsetToLine = (off: number): number => {
    // binary search for largest index where lineStartOffsets[i] <= off
    let lo = 0
    let hi = lineStartOffsets.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStartOffsets[mid] <= off) lo = mid
      else hi = mid - 1
    }
    return lo // 0-based line index
  }

  const hunks: Hunk[] = []
  let hunk: Hunk | undefined
  let cumulativeShift = 0 // tracks new-file line offset vs old-file as we walk
  /** Add the unchanged lines `from` to `to` (not included) to a hunk. */
  const addContext = (target: Hunk, from: number, to: number): void => {
    for (let i = from; i < to; i++) target.lines.push(` ${beforeLines[i]}`)
    target.oldLen += to - from
    target.newLen += to - from
  }

  // Removing a line break joins the following line to the changed text.
  const joinsNext = oldString.endsWith("\n") && !newString.endsWith("\n")
  let match = 0
  let previousEnd = -1
  while (match < offsets.length) {
    let startLine = offsetToLine(offsets[match])
    let cursor = lineStartOffsets[startLine]
    let endLine: number
    let newChunkText = ""
    // Apply each match once, using only offsets in the original text.
    do {
      const off = offsets[match++]
      newChunkText += before.slice(cursor, off) + newString
      cursor = off + oldString.length
      endLine = offsetToLine(joinsNext && cursor < before.length ? cursor : cursor - 1)
    } while (match < offsets.length && offsets[match] < lineStartOffsets[endLine + 1])

    let oldChunkLines = beforeLines.slice(startLine, endLine + 1)
    newChunkText += before.slice(cursor, lineStartOffsets[endLine + 1])
    let newChunkLines = splitLines(newChunkText)
    const oldUnterminated = endLine === beforeLines.length - 1 && !before.endsWith("\n")
    const newUnterminated = newChunkText !== "" && !newChunkText.endsWith("\n")

    // A last line that gains or loses its line break is a change.
    const oldLast = oldUnterminated && !newUnterminated ? oldChunkLines.length - 1 : -1
    const newLast = newUnterminated && !oldUnterminated ? newChunkLines.length - 1 : -1
    const unchanged = (o: number, n: number): boolean =>
      oldChunkLines[o] === newChunkLines[n] && o !== oldLast && n !== newLast
    const shorter = Math.min(oldChunkLines.length, newChunkLines.length)
    let head = 0
    while (head < shorter && unchanged(head, head)) head++
    let tail = 0
    while (
      tail < shorter - head &&
      unchanged(oldChunkLines.length - 1 - tail, newChunkLines.length - 1 - tail)
    ) {
      tail++
    }
    oldChunkLines = oldChunkLines.slice(head, oldChunkLines.length - tail)
    newChunkLines = newChunkLines.slice(head, newChunkLines.length - tail)
    startLine += head
    endLine -= tail

    // Touching contexts make one hunk, so no line shows two times.
    if (hunk !== undefined && startLine - previousEnd - 1 <= 2 * contextLines) {
      addContext(hunk, previousEnd + 1, startLine)
    } else {
      if (hunk !== undefined) addContext(hunk, previousEnd + 1, previousEnd + 1 + contextLines)
      const first = Math.max(0, startLine - contextLines)
      hunk = {
        oldStart: first + 1,
        oldLen: 0,
        newStart: first + 1 + cumulativeShift,
        newLen: 0,
        lines: [],
      }
      hunks.push(hunk)
      addContext(hunk, first, startLine)
    }
    previousEnd = endLine

    for (const l of oldChunkLines) hunk.lines.push(`-${l}`)
    if (oldUnterminated && !newUnterminated) hunk.lines.push(NO_NEWLINE)
    for (const l of newChunkLines) hunk.lines.push(`+${l}`)
    if (newUnterminated && !oldUnterminated) hunk.lines.push(NO_NEWLINE)
    hunk.oldLen += oldChunkLines.length
    hunk.newLen += newChunkLines.length
    cumulativeShift += newChunkLines.length - oldChunkLines.length
  }
  if (hunk !== undefined) {
    const end = Math.min(beforeLines.length, previousEnd + 1 + contextLines)
    addContext(hunk, previousEnd + 1, end)
  }

  return formatHunk(filePath, hunks)
}

/**
 * The lines of a text for a comparison. A last line with no line break is a
 * different line from the same text with one, so it holds the marker row.
 */
function comparedLines(s: string): string[] {
  const lines = splitLines(s)
  if (lines.length > 0 && !s.endsWith("\n")) lines[lines.length - 1] += `\n${NO_NEWLINE}`
  return lines
}

/** A run of changed lines: `a[a0..a1)` was removed and `b[b0..b1)` was added. */
interface Change {
  a0: number
  a1: number
  b0: number
  b1: number
}

/**
 * The text between the equal first and last lines, as offsets of line starts:
 * `before[start..beforeEnd)` and `after[start..afterEnd)`. It makes no copy,
 * so it is also cheap for a very large file.
 */
interface ChangedText {
  start: number
  beforeEnd: number
  afterEnd: number
}

function changedText(before: string, after: string): ChangedText {
  const shorter = Math.min(before.length, after.length)
  let same = 0
  while (same < shorter && before.charCodeAt(same) === after.charCodeAt(same)) same++
  // Go back to the start of the line that has the first difference.
  const start = same === 0 ? 0 : before.lastIndexOf("\n", same - 1) + 1

  let beforeEnd = before.length
  let afterEnd = after.length
  while (
    beforeEnd > start &&
    afterEnd > start &&
    before.charCodeAt(beforeEnd - 1) === after.charCodeAt(afterEnd - 1)
  ) {
    beforeEnd--
    afterEnd--
  }
  // Go on to the next place that is a line start on both sides.
  const isLineStart = (text: string, at: number): boolean => at === 0 || text[at - 1] === "\n"
  if (!isLineStart(before, beforeEnd) || !isLineStart(after, afterEnd)) {
    const lineBreak = before.indexOf("\n", beforeEnd)
    const skipped = (lineBreak === -1 ? before.length : lineBreak + 1) - beforeEnd
    beforeEnd += skipped
    afterEnd += skipped
  }
  return { start, beforeEnd, afterEnd }
}

/** The number of lines in `text[from..to)`. `from` is a line start. */
function countLines(text: string, from: number, to: number): number {
  let count = 0
  let at = from
  while (at < to) {
    count++
    const lineBreak = text.indexOf("\n", at)
    if (lineBreak === -1) break
    at = lineBreak + 1
  }
  return count
}

/**
 * Build a unified diff between two arbitrary texts using a line-level LCS.
 *
 * Suitable for `Write` (we read the existing file before overwriting). The
 * equal first and last lines need no table. When the rest is above
 * {@link MAX_TABLE_CELLS} or {@link MAX_CHANGED_LINES}, the result is a small
 * partial diff. A text that was empty always gives all lines: a host shows
 * the line count of a new file and only its first lines.
 */
export function buildFileDiff(
  filePath: string,
  before: string,
  after: string,
  contextLines = 3,
): string {
  if (before === after) return ""
  const part = changedText(before, after)
  const removed = countLines(before, part.start, part.beforeEnd)
  const added = countLines(after, part.start, part.afterEnd)
  if (removed * added > MAX_TABLE_CELLS || (before !== "" && removed + added > MAX_CHANGED_LINES)) {
    const hunk = partialHunk(before, after, part, contextLines)
    return `${formatHunk(filePath, [hunk])}\n${PARTIAL_NOTE}`
  }

  const a = comparedLines(before)
  const b = comparedLines(after)
  const head = countLines(before, 0, part.start)
  const rest: Change = { a0: head, a1: head + removed, b0: head, b1: head + added }

  const hunks: Hunk[] = []
  let hunk: Hunk | undefined
  let shown = 0 // The old line after the last row of `hunk`.
  const addContext = (target: Hunk, to: number): void => {
    target.oldLen += to - shown
    target.newLen += to - shown
    for (; shown < to; shown++) target.lines.push(` ${a[shown]}`)
  }
  for (const { a0, a1, b0, b1 } of changedRuns(a, b, rest)) {
    if (hunk === undefined || a0 - shown > 2 * contextLines) {
      if (hunk !== undefined) addContext(hunk, shown + contextLines)
      shown = Math.max(0, a0 - contextLines)
      hunk = {
        oldStart: shown + 1,
        oldLen: 0,
        newStart: b0 - (a0 - shown) + 1,
        newLen: 0,
        lines: [],
      }
      hunks.push(hunk)
    }
    addContext(hunk, a0)
    for (let i = a0; i < a1; i++) hunk.lines.push(`-${a[i]}`)
    for (let j = b0; j < b1; j++) hunk.lines.push(`+${b[j]}`)
    hunk.oldLen += a1 - a0
    hunk.newLen += b1 - b0
    shown = a1
  }
  if (hunk !== undefined) addContext(hunk, Math.min(a.length, shown + contextLines))
  return formatHunk(filePath, hunks)
}

/**
 * The changed runs, in order. A run has only removed lines, only added lines,
 * or removed lines and then added lines.
 *
 * The table covers `rest` only. The walk goes on after it, into the equal last
 * lines: in `a a` to `a a a` the walk pairs the first lines, so the added line
 * is the last one. The result is thus the same as with a table of all lines.
 */
function changedRuns(a: string[], b: string[], rest: Change): Change[] {
  const n = rest.a1 - rest.a0
  const m = rest.b1 - rest.b0
  const width = m + 1
  const table = n === 0 || m === 0 ? undefined : lcsTable(a, b, rest)

  const runs: Change[] = []
  let i = 0
  let j = 0
  const same = (): boolean => {
    const line = a[rest.a0 + i]
    return line !== undefined && line === b[rest.b0 + j]
  }
  /** More old lines than new lines are left after this place. */
  const surplus = (): number => a.length - rest.a0 - i - (b.length - rest.b0 - j)
  const inTable = (): boolean => i < n && j < m
  /** For two different lines: true to remove the old one, false to add the new one. */
  const removes = (): boolean =>
    table !== undefined && inTable()
      ? table[(i + 1) * width + j] >= table[i * width + j + 1]
      : surplus() > 0

  // After the table, all lines of the shorter side occur in the longer side, in order.
  while (inTable() || surplus() !== 0) {
    if (same()) {
      i++
      j++
      continue
    }
    const a0 = rest.a0 + i
    const b0 = rest.b0 + j
    const open = (): boolean => (inTable() || surplus() !== 0) && !same()
    while (open() && removes()) i++
    while (open() && !removes()) j++
    runs.push({ a0, a1: rest.a0 + i, b0, b1: rest.b0 + j })
  }
  return runs
}

/** `table[i * (m + 1) + j]` is the LCS length of the lines of `rest` after `i` and `j`. */
function lcsTable(a: string[], b: string[], rest: Change): Uint16Array {
  // Small numbers compare faster than strings.
  const ids = new Map<string, number>()
  const toIds = (lines: string[]): Uint32Array =>
    Uint32Array.from(lines, (line) => {
      const id = ids.get(line) ?? ids.size
      if (id === ids.size) ids.set(line, id)
      return id
    })
  const x = toIds(a.slice(rest.a0, rest.a1))
  const y = toIds(b.slice(rest.b0, rest.b1))
  const width = y.length + 1
  const table = new Uint16Array((x.length + 1) * width)
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      const at = i * width + j
      if (x[i] === y[j]) table[at] = table[at + width + 1] + 1
      else table[at] = Math.max(table[at + width], table[at + 1])
    }
  }
  return table
}

/**
 * At most `max` lines of `text[from..to)`, in the form of {@link comparedLines}.
 * `from` is a line start.
 */
function takeLines(text: string, from: number, to: number, max: number): string[] {
  const lines: string[] = []
  let at = from
  while (at < to && lines.length < max) {
    const lineBreak = text.indexOf("\n", at)
    if (lineBreak === -1) {
      lines.push(`${text.slice(at)}\n${NO_NEWLINE}`)
      break
    }
    lines.push(text.slice(at, lineBreak))
    at = lineBreak + 1
  }
  return lines
}

/** The first of `lines`, up to the first one that is also a line of `other`. */
function linesNotIn(lines: string[], other: string): string[] {
  const wanted = new Set(lines)
  // A copy of each line of a very large text is slow. Copy only a line that can be equal.
  const lengths = new Set(lines.map((line) => line.length))
  const common = new Set<string>()
  for (let at = 0; at < other.length; ) {
    const lineBreak = other.indexOf("\n", at)
    if (lineBreak === -1) {
      common.add(`${other.slice(at)}\n${NO_NEWLINE}`)
      break
    }
    if (lengths.has(lineBreak - at)) {
      const line = other.slice(at, lineBreak)
      if (wanted.has(line)) common.add(line)
    }
    at = lineBreak + 1
  }
  const stop = lines.findIndex((line) => common.has(line))
  return stop === -1 ? lines : lines.slice(0, stop)
}

/**
 * The start of a change that is too large for a full diff: the first lines of
 * each side that do not occur on the other side at all. Such a line is
 * removed or added in each correct diff, so no row can be wrong. A line that
 * occurs on both sides ends the rows, because it was possibly not changed.
 */
function partialHunk(before: string, after: string, part: ChangedText, contextLines: number): Hunk {
  const first = (text: string, end: number, other: string): string[] =>
    linesNotIn(takeLines(text, part.start, end, PARTIAL_ROWS), other)
  const removed = first(before, part.beforeEnd, after)
  const added = first(after, part.afterEnd, before)
  let start = part.start
  for (let n = 0; n < contextLines && start > 0; n++) {
    start = start === 1 ? 0 : before.lastIndexOf("\n", start - 2) + 1
  }
  const context = takeLines(before, start, part.start, contextLines)
  const line = countLines(before, 0, start) + 1
  return {
    oldStart: line,
    oldLen: context.length + removed.length,
    newStart: line,
    newLen: context.length + added.length,
    lines: [
      ...context.map((text) => ` ${text}`),
      ...removed.map((text) => `-${text}`),
      ...added.map((text) => `+${text}`),
    ],
  }
}
