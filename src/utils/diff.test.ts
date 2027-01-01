import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"
import { executeTool as rawExecuteTool, type ToolExecOpts } from "../tools/tools.ts"

import { buildEditDiff, buildFileDiff, diffLineCounts, isPartialDiff } from "./diff.ts"

// Text from the real text plugins, not a core fallback.
const TEXT = textFixturesPresent() ? fixtureSyntheticTextResolver() : undefined
/** `executeTool` with the fixture text resolver (an explicit `opts.text` wins). */
const executeTool = (name: string, input: Record<string, unknown>, opts: ToolExecOpts = {}) =>
  rawExecuteTool(name, input, { text: TEXT, ...opts })

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "diff-test-"))
}

const MARKER = "\\ No newline at end of file"
const linesOf = (s: string) => (s === "" ? [] : (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n"))

/** The rows of a patch, each with its old and new line index. Checks the counts and the order of the hunks. */
function patchRows(patch: string) {
  const rows: { mark: string; text: string; o: number; n: number; eof: boolean }[] = []
  const lines = patch.split("\n").slice(2)
  let i = 0
  let end = 0
  while (i < lines.length) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[i++])
    if (!header) return undefined
    let [o, oldLeft, n, newLeft] = header.slice(1).map(Number)
    // A line can be in one hunk only.
    if (o < end) return undefined
    end = o + oldLeft
    while (oldLeft > 0 || newLeft > 0) {
      const row = lines[i++]
      if (row === undefined) return undefined
      const eof = lines[i] === MARKER
      if (eof) i++
      rows.push({ mark: row[0], text: row.slice(1), o: o - 1, n: n - 1, eof })
      if (row[0] !== "+") [o, oldLeft] = [o + 1, oldLeft - 1]
      if (row[0] !== "-") [n, newLeft] = [n + 1, newLeft - 1]
    }
    if (oldLeft !== 0 || newLeft !== 0) return undefined
  }
  return rows
}

/** The text after the patch, or `undefined` when the patch does not fit `before`. */
function applyPatch(before: string, patch: string): string | undefined {
  const rows = patchRows(patch)
  if (!rows?.some((r) => r.mark !== " ")) return undefined
  const old = linesOf(before)
  const removed = new Set<number>()
  const added = new Map<number, string[]>()
  let open = before !== "" && !before.endsWith("\n")
  for (const { mark, text, o, eof } of rows) {
    if (mark === "+") added.set(o, [...(added.get(o) ?? []), text])
    else if (old[o] !== text) return undefined
    if (mark === "-") removed.add(o)
    // The last marker tells if the new text has no final line break. None: both sides are the same.
    if (eof) open = mark !== "-"
  }
  const out: string[] = []
  for (let i = 0; i <= old.length; i++) {
    out.push(...(added.get(i) ?? []))
    if (i < old.length && !removed.has(i)) out.push(old[i])
  }
  return out.length === 0 ? "" : out.join("\n") + (open ? "" : "\n")
}

/** True when a context or added row does not have its line number in `after`. */
function numberFault(patch: string, after: string): boolean {
  const now = linesOf(after)
  return patchRows(patch)?.some((r) => r.mark !== "-" && now[r.n] !== r.text) ?? true
}

describe("buildEditDiff", () => {
  it("emits a hunk with @@ ranges, -/+ lines, and context for a single-line replace", async () => {
    const before = "line1\nline2\nline3\nline4\nline5\n"
    const patch = buildEditDiff("foo.txt", before, "line3", "LINE3", false)
    expect(patch).toContain("--- a/foo.txt")
    expect(patch).toContain("+++ b/foo.txt")
    // 5 lines, change on line 3 with 3 lines context → covers all 5 lines.
    expect(patch).toContain("@@ -1,5 +1,5 @@")
    expect(patch).toContain("-line3")
    expect(patch).toContain("+LINE3")
    expect(patch).toContain(" line2")
    expect(patch).toContain(" line4")
  })

  it("handles multi-line replacements (different old/new line counts)", async () => {
    const before = "a\nb\nc\nd\ne\n"
    const patch = buildEditDiff("x", before, "b\nc\nd", "B\nC", false)
    expect(patch).toContain("-b")
    expect(patch).toContain("-c")
    expect(patch).toContain("-d")
    expect(patch).toContain("+B")
    expect(patch).toContain("+C")
    // old: 5 lines covered, new: 4 lines.
    expect(patch).toMatch(/@@ -1,5 \+1,4 @@/)
  })

  it("emits multiple hunks for replace_all when matches are far apart", async () => {
    const before = Array.from({ length: 30 }, (_, i) =>
      i === 1 ? "needle" : i === 25 ? "needle" : `pad${i}`,
    ).join("\n")
    const patch = buildEditDiff("y", before, "needle", "NEEDLE", true)
    const hunkHeaders = patch.split("\n").filter((l) => l.startsWith("@@"))
    expect(hunkHeaders.length).toBe(2)
    expect(patch).toContain("-needle")
    expect(patch).toContain("+NEEDLE")
  })

  it("shows adjacent literal matches on one line only once", () => {
    expect(buildEditDiff("x", "aaaaa", "aa", "X", true)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-aaaaa\n+XXa",
    )
    expect(buildEditDiff("x", "aaaaa", "aa", "X", false)).toEndWith("\n-aaaaa\n+Xaaa")
  })

  it("marks the old line when adding a final newline without changing the counts", () => {
    expect(buildEditDiff("x", "foo", "foo", "foo\n", true)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-foo\n\\ No newline at end of file\n+foo",
    )
  })

  it("marks the new line when removing a final newline without changing the counts", () => {
    expect(buildEditDiff("x", "foo\n", "foo\n", "foo", true)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-foo\n+foo\n\\ No newline at end of file",
    )
  })

  it("puts adjacent changes in one hunk", () => {
    expect(buildEditDiff("x", "a\na\n", "a", "b", true)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n-a\n+b",
    )
  })

  it("shows the lines between near matches one time, in one hunk", () => {
    const patch = buildEditDiff("x", "x\n1\n2\nx\n3\n", "x", "y", true)
    expect(patch).toBe("--- a/x\n+++ b/x\n@@ -1,5 +1,5 @@\n-x\n+y\n 1\n 2\n-x\n+y\n 3")
    // 6 lines between the changes fill both contexts. 7 lines leave a gap.
    for (const [between, hunks] of [
      [6, 1],
      [7, 2],
    ] as const) {
      const text = `x\n${"-\n".repeat(between)}x\n`
      const headers = buildEditDiff("x", text, "x", "y", true).match(/^@@.*$/gm)
      expect(headers).toHaveLength(hunks)
    }
  })

  it("formats a large grouped hunk without spreading its lines as arguments", () => {
    const before = "x".repeat(900)
    const replacement = "\n".repeat(900)
    const patch = buildEditDiff("x", before, "x", replacement, true)
    const count = before.length * replacement.length
    const header = `--- a/x\n+++ b/x\n@@ -1,1 +1,${count} @@\n-${before}\n\\ No newline at end of file`
    expect(patch.startsWith(header)).toBe(true)
    expect(patch.length).toBe(header.length + count * 2)
    expect(patch.slice(-4)).toBe("\n+\n+")
  })

  it("groups multiline matches that share a line and preserves the outer text", () => {
    const patch = buildEditDiff("x", "pre a\nb a\nb end\n", "a\nb", "$&$$", true)
    expect(patch).toBe(
      "--- a/x\n+++ b/x\n@@ -1,3 +1,1 @@\n-pre a\n-b a\n-b end\n+pre $&$$ $&$$ end",
    )
  })

  it("counts inserted lines once per match and shifts the next hunk", () => {
    const patch = buildEditDiff("x", "xx\nkeep\nx!", "x", "A\nB", true, 0)
    expect(patch).toBe(
      "--- a/x\n+++ b/x\n@@ -1,1 +1,3 @@\n-xx\n+A\n+BA\n+B\n@@ -3,1 +5,2 @@\n-x!\n+A\n+B!",
    )
  })

  it("deletes repeated matches without losing CRLF or unchanged text", () => {
    const patch = buildEditDiff("x", "top\r\nxx.yxx\r\nend\r\n", "xx", "", true)
    expect(patch).toBe("--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n top\r\n-xx.yxx\r\n+.y\r\n end\r")
  })

  it("joins lines when adjacent matches consume their line breaks", () => {
    const patch = buildEditDiff("x", "pre x\nx\nend\n", "x\n", "", true)
    expect(patch).toBe("--- a/x\n+++ b/x\n@@ -1,3 +1,1 @@\n-pre x\n-x\n-end\n+pre end")
  })

  it("keeps the -/+ pair of each source line together", () => {
    const patch = buildEditDiff("x", "x\nx\n", "x\n", "y\n", true, 0)
    expect(patch).toBe("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-x\n+y\n-x\n+y")
  })

  it("shows unchanged first and last lines of the match as context", () => {
    const before = "a\n[b]\ntimeout = 10\nend\nz\n"
    const rows = "\n a\n [b]\n-timeout = 10\n+timeout = 25\n end\n z"
    for (const [from, to] of [
      ["[b]\ntimeout = 10", "[b]\ntimeout = 25"],
      ["timeout = 10\nend\n", "timeout = 25\nend\n"],
      ["[b]\ntimeout = 10\nend", "[b]\ntimeout = 25\nend"],
    ]) {
      const patch = buildEditDiff("x", before, from, to, false)
      expect(patch).toBe(`--- a/x\n+++ b/x\n@@ -1,5 +1,5 @@${rows}`)
    }
  })

  it("counts context from the changed line, not from the match", () => {
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n"
    const patch = buildEditDiff("x", before, before, before.replace("5", "five"), false, 2)
    expect(patch).toBe("--- a/x\n+++ b/x\n@@ -3,5 +3,5 @@\n 3\n 4\n-5\n+five\n 6\n 7")
  })

  it("shows a pure insertion and a pure deletion without the anchor lines", () => {
    expect(buildEditDiff("x", "a\nb\n", "a\nb", "a\nnew\nb", false)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n+new\n b",
    )
    expect(buildEditDiff("x", "a\nold\nb\n", "a\nold\nb", "a\nb", false)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,3 +1,2 @@\n a\n-old\n b",
    )
  })

  it("keeps the numbers of touching replace_all matches with an unchanged first line", () => {
    expect(buildEditDiff("x", "k\nx\nk\nx\n", "k\nx\n", "k\ny\ny\n", true)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,4 +1,6 @@\n k\n-x\n+y\n+y\n k\n-x\n+y\n+y",
    )
  })

  it("does not call a line unchanged when only its final newline or CR changes", () => {
    expect(buildEditDiff("x", "a\nb", "a\nb", "a\nb\n", false)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b",
    )
    expect(buildEditDiff("x", "a\nb\n", "a\nb\n", "a\nb\nc", false)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n b\n+c\n\\ No newline at end of file",
    )
    expect(buildEditDiff("x", "a\r\nb\r\n", "a\r\nb", "a\nB", false)).toBe(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\r\n-b\r\n+a\n+B\r",
    )
  })

  it("gives a patch that turns the old text into the new text for many small edits", () => {
    const pieces = ["a", "b", "a\n", "b\r\n", "\n", "a\nb", "b\r\na\n", "a\nb\na"]
    const texts = pieces.flatMap((p) => pieces.flatMap((q) => pieces.map((r) => p + q + r)))
    const wrong: string[] = []
    for (const before of texts) {
      for (const from of pieces) {
        for (const to of ["", ...pieces]) {
          if (from === to || !before.includes(from)) continue
          for (const all of [false, true]) {
            const after = all ? before.split(from).join(to) : before.replace(from, () => to)
            const patch = buildEditDiff("x", before, from, to, all)
            if (applyPatch(before, patch) !== after || numberFault(patch, after)) {
              wrong.push(JSON.stringify([before, from, to, all]))
            }
          }
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it("returns empty string when oldString is not found", async () => {
    expect(buildEditDiff("z", "hello\n", "missing", "x", false)).toBe("")
  })

  it("handles a partial-line replacement (match not on line boundaries)", async () => {
    const before = "hello world\nfoo bar\n"
    const patch = buildEditDiff("p.txt", before, "world", "WORLD", false)
    expect(patch).toContain("-hello world")
    expect(patch).toContain("+hello WORLD")
  })
})

describe("buildFileDiff", () => {
  it("returns empty string for identical inputs", async () => {
    expect(buildFileDiff("a", "x\ny\n", "x\ny\n")).toBe("")
  })

  it("diffs an added line", async () => {
    const patch = buildFileDiff("a", "x\ny\n", "x\ny\nz\n")
    expect(patch).toContain("+z")
    expect(patch).not.toContain("-x")
  })

  it("diffs a removed line", async () => {
    const patch = buildFileDiff("a", "x\ny\nz\n", "x\nz\n")
    expect(patch).toContain("-y")
  })

  it("diffs a modified line as -/+ pair", async () => {
    const patch = buildFileDiff("a", "x\ny\nz\n", "x\nY\nz\n")
    expect(patch).toContain("-y")
    expect(patch).toContain("+Y")
  })

  it("creates a hunk against empty file (new file)", async () => {
    const patch = buildFileDiff("a", "", "hello\nworld\n")
    expect(patch).toContain("+hello")
    expect(patch).toContain("+world")
    expect(patch).toMatch(/@@ -1,0 \+1,2 @@/)
  })
})

/**
 * The diff of the first release: one full table, no removal of equal lines.
 * The last line of a text with no final line break gets a mark, because it is
 * a different line. The result must stay byte equal to this one.
 */
function referenceFileDiff(before: string, after: string, context: number): string {
  const lines = (s: string) => {
    const out = linesOf(s)
    if (out.length > 0 && !s.endsWith("\n")) out[out.length - 1] += `\n${MARKER}`
    return out
  }
  const [a, b] = [lines(before), lines(after)]
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: { row: string; i: number; j: number }[] = []
  let [i, j] = [0, 0]
  while (i < a.length || j < b.length) {
    const at = { i, j }
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ row: ` ${a[(j++, i++)]}`, ...at })
    else if (j === b.length || (i < a.length && dp[i + 1][j] >= dp[i][j + 1]))
      ops.push({ row: `-${a[i++]}`, ...at })
    else ops.push({ row: `+${b[j++]}`, ...at })
  }
  const ranges: [number, number][] = []
  for (const [k, op] of ops.entries()) {
    if (op.row[0] === " ") continue
    const last = ranges.at(-1)
    const end = Math.min(ops.length, k + context + 1)
    if (last && Math.max(0, k - context) <= last[1]) last[1] = end
    else ranges.push([Math.max(0, k - context), end])
  }
  const hunks = ranges.map(([from, to]) => {
    const part = ops.slice(from, to)
    const count = (mark: string) => part.filter((op) => op.row[0] !== mark).length
    const head = `@@ -${part[0].i + 1},${count("+")} +${part[0].j + 1},${count("-")} @@`
    return [head, ...part.map((op) => op.row)].join("\n")
  })
  return hunks.length === 0 ? "" : ["--- a/x", "+++ b/x", ...hunks].join("\n")
}

describe("buildFileDiff: same bytes as a full table", () => {
  it("for random texts with few different lines", () => {
    let seed = 7
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    const text = () => {
      const kinds = 1 + rand(5)
      const body = Array.from({ length: rand(14) }, () => "abcde"[rand(kinds)]).join("\n")
      return body + (rand(3) > 0 ? "\n" : "")
    }
    const wrong: string[] = []
    for (let n = 0; n < 20_000; n++) {
      const [before, after, context] = [text(), text(), rand(4)]
      const patch = buildFileDiff("x", before, after, context)
      const applied = before === after ? patch === "" : applyPatch(before, patch) === after
      if (!applied || patch !== referenceFileDiff(before, after, context)) {
        wrong.push(JSON.stringify([before, after, context]))
      }
    }
    expect(wrong.slice(0, 3)).toEqual([])
  })
})

describe("buildFileDiff: final line break", () => {
  it("shows a change of the final line break only", () => {
    expect(buildFileDiff("x", "a\nb", "a\nb\n")).toBe(
      `--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n${MARKER}\n+b`,
    )
    expect(buildFileDiff("x", "a\nb\n", "a\nb")).toBe(
      `--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n${MARKER}`,
    )
  })

  it("marks each shown last line that has no line break", () => {
    expect(buildFileDiff("x", "a\nb", "A\nb")).toEndWith(`\n-a\n+A\n b\n${MARKER}`)
    expect(buildFileDiff("x", "a", "b")).toEndWith(`\n-a\n${MARKER}\n+b\n${MARKER}`)
    expect(buildFileDiff("x", "", "a")).toEndWith(`\n+a\n${MARKER}`)
    // The last line is not in the hunk.
    expect(buildFileDiff("x", "a\n1\n2\n3\n4", "A\n1\n2\n3\n4")).not.toContain(MARKER)
  })
})

describe("diffLineCounts", () => {
  it("counts the rows of the diff and not the path or the marker", () => {
    for (const path of ["x", "a\n+b", "a\n@@ -1,1 +1,1 @@\n-b"]) {
      expect(diffLineCounts(buildFileDiff(path, "-- a\nb", "++ a\nb\nc"))).toEqual({
        added: 3,
        removed: 2,
      })
    }
    expect(buildEditDiff("a\nb", "x", "x", "y", false)).toStartWith("--- a/a\\nb\n+++ b/a\\nb\n@@")
    // A lone CR moves the cursor of a terminal to the start of the row.
    expect(buildFileDiff("a\rb", "x", "y")).toStartWith("--- a/a\\rb\n+++ b/a\\rb\n@@")
  })
})

describe("buildFileDiff: large files", () => {
  const file = (n: number, line = (i: number) => `line ${i}`) =>
    `${Array.from({ length: n }, (_, i) => line(i)).join("\n")}\n`

  it("gives the exact diff of one changed line in a large file, with a small table", () => {
    const before = file(200_000)
    const patch = buildFileDiff("x", before, before.replace("line 150000\n", "new\n"))
    expect(isPartialDiff(patch)).toBe(false)
    expect(patch).toBe(
      "--- a/x\n+++ b/x\n@@ -149998,7 +149998,7 @@\n line 149997\n line 149998\n line 149999" +
        "\n-line 150000\n+new\n line 150001\n line 150002\n line 150003",
    )
  })

  it("shows only the start of a change that is too large, and tells it", () => {
    const patch = buildFileDiff("x", `top\n${file(5000)}`, `top\n${file(5000, (i) => `new ${i}`)}`)
    expect(isPartialDiff(patch)).toBe(true)
    expect(diffLineCounts(patch)).toBeUndefined()
    const rows = patch.split("\n")
    expect(rows).toHaveLength(2 + 1 + 1 + 20 + 20 + 1)
    expect(rows.slice(2, 5)).toEqual(["@@ -1,21 +1,21 @@", " top", "-line 0"])
    expect(rows[24]).toBe("+new 0")
    expect(rows.at(-1)).toStartWith("\\ ")
  })

  it("does not call a moved line removed or added in a partial diff", () => {
    // 10 new first lines, and a far change that makes the table too large.
    const before = file(5000)
    const after = file(10, (i) => `new ${i}`) + before.replace("line 4999\n", "end\n")
    const patch = buildFileDiff("x", before, after)
    const added = Array.from({ length: 10 }, (_, i) => `+new ${i}`)
    expect(patch.split("\n").slice(2, -1)).toEqual(["@@ -1,0 +1,10 @@", ...added])
    // Both first lines occur on the other side: no row, only the note.
    const swapped = buildFileDiff("x", `a\nb\n${before}`, `b\na\n${after}`)
    expect(swapped.split("\n").slice(2, -1)).toEqual(["@@ -1,0 +1,0 @@"])
    expect(isPartialDiff(swapped)).toBe(true)
  })

  /** Build a diff. Also tell if it made an LCS table. */
  const build = (before: string, after: string) => {
    const real = globalThis.Uint16Array
    let table = false
    globalThis.Uint16Array = class extends real {
      constructor(size: number) {
        super(size)
        table = true
      }
    } as unknown as typeof real
    try {
      const patch = buildFileDiff("x", before, after)
      return { patch, table, partial: isPartialDiff(patch) }
    } finally {
      globalThis.Uint16Array = real
    }
  }

  it("makes a table of exactly 10 million cells, and none above it", () => {
    const old = file(2000)
    const at = build(
      old,
      file(5000, (i) => `new ${i}`),
    )
    expect([at.partial, at.table]).toEqual([false, true])
    expect(diffLineCounts(at.patch)).toEqual({ added: 5000, removed: 2000 })
    const above = build(
      old,
      file(5001, (i) => `new ${i}`),
    )
    expect([above.partial, above.table]).toEqual([true, false])
  })

  it("is partial above 20000 changed lines, with no table", () => {
    const at = build("top\nold\n", `top\n${file(19_999)}`)
    expect(at.partial).toBe(false)
    expect(diffLineCounts(at.patch)).toEqual({ added: 19_999, removed: 1 })
    // One line to many, many lines to few, only added lines, only removed lines.
    for (const [before, after, removed, added] of [
      ["top\nold\n", `top\n${file(20_000)}`, 1, 20],
      [`top\n${file(100_000)}`, `top\n${file(5, (i) => `new ${i}`)}`, 20, 5],
      ["top\n", `top\n${file(20_001)}`, 0, 20],
      [`top\n${file(20_001)}`, "top\n", 20, 0],
      [file(20_001), "", 20, 0],
    ] as const) {
      const { patch, partial, table } = build(before, after)
      expect([partial, table]).toEqual([true, false])
      expect(diffLineCounts(patch)).toBeUndefined()
      const context = before.startsWith("top") ? 1 : 0
      const rows = patch.split("\n")
      expect(rows).toHaveLength(2 + 1 + context + removed + added + 1)
      expect(rows[2]).toBe(`@@ -1,${context + removed} +1,${context + added} @@`)
      expect(rows.filter((r) => r.startsWith("-line")).length).toBe(removed === 20 ? 20 : 0)
    }
  })

  it("has true numbers, context and final marker in a partial diff in the middle of a file", () => {
    const head = file(9)
    const { patch, partial } = build(`${head}old`, `${head}${file(20_000, (i) => `new ${i}`)}`)
    expect(partial).toBe(true)
    expect(patch.split("\n").slice(2, 9)).toEqual([
      "@@ -7,4 +7,23 @@",
      " line 6",
      " line 7",
      " line 8",
      "-old",
      MARKER,
      "+new 0",
    ])
  })

  it("keeps all rows of a new file, because its label counts them", () => {
    const { patch, partial } = build("", file(30_000))
    expect(partial).toBe(false)
    expect(diffLineCounts(patch)).toEqual({ added: 30_000, removed: 0 })
  })

  it("counts more than 255 common lines in the table", () => {
    const common = Array.from({ length: 700 }, (_, i) => `c${i % 11}${i % 7}${i}`)
    const before = ["old first", ...common, "old last"].join("\n")
    const after = ["new first", ...common.flatMap((l, i) => (i % 9 ? [l] : [l, "+"])), "new last"]
    const patch = buildFileDiff("x", before, after.join("\n"))
    expect(patch).toBe(referenceFileDiff(before, after.join("\n"), 3))
    expect(diffLineCounts(patch)).toEqual({ added: 80, removed: 2 })
  })

  it("is not deceived by a file line that looks like the note", () => {
    const note = buildFileDiff(
      "x",
      file(4000),
      file(4000, (i) => `n${i}`),
    )
      .split("\n")
      .at(-1)
    expect(isPartialDiff(buildFileDiff("x", "a\n", `b\n${note}\n`))).toBe(false)
    expect(isPartialDiff(buildFileDiff("x", "a\n", `b\n${note}`))).toBe(false)
  })
})

describe.skipIf(!textFixturesPresent())("executeTool integration", () => {
  it("Edit returns a plain diff and no display field (S29, S41)", async () => {
    const dir = tmp()
    const f = join(dir, "a.txt")
    writeFileSync(f, "alpha\nbeta\ngamma\n")
    try {
      const r = await executeTool("Edit", {
        file_path: f,
        old_string: "beta",
        new_string: "BETA",
      })
      expect(r.is_error).toBeFalsy()
      expect(r.content).toContain("File edited")
      expect("display" in r).toBe(false)
      const patch = r._displayPatch ?? ""
      expect(patch).toContain("-beta")
      expect(patch).toContain("+BETA")
      expect(patch).toContain("@@")
      // Core emits no escape codes: the terminal host colors the diff.
      expect(patch).not.toContain("\x1b")
      expect(readFileSync(f, "utf-8")).toBe("alpha\nBETA\ngamma\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("Write returns a plain diff marked new for new files (S29)", async () => {
    const dir = tmp()
    const f = join(dir, "new.txt")
    try {
      const r = await executeTool("Write", { file_path: f, content: "hi\nthere\n" })
      expect(r.is_error).toBeFalsy()
      expect("display" in r).toBe(false)
      expect(r._displayNewFile).toBe(true)
      const patch = r._displayPatch ?? ""
      expect(patch).toContain("+hi")
      expect(patch).toContain("+there")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("Write returns a plain diff for overwrites, not marked new", async () => {
    const dir = tmp()
    const f = join(dir, "existing.txt")
    writeFileSync(f, "one\ntwo\nthree\n")
    try {
      const r = await executeTool("Write", {
        file_path: f,
        content: "one\nTWO\nthree\n",
      })
      const patch = r._displayPatch ?? ""
      expect(patch).toContain("-two")
      expect(patch).toContain("+TWO")
      expect(r._displayNewFile).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("Edit with replace_all produces multiple hunks when matches are far apart", async () => {
    const dir = tmp()
    const f = join(dir, "many.txt")
    const lines: string[] = []
    for (let i = 0; i < 40; i++) lines.push(i === 2 || i === 30 ? "TAG" : `l${i}`)
    writeFileSync(f, lines.join("\n") + "\n")
    try {
      const r = await executeTool("Edit", {
        file_path: f,
        old_string: "TAG",
        new_string: "TAGGED",
        replace_all: true,
      })
      expect(r.content).toContain("(2 replacement(s))")
      const headers = (r._displayPatch ?? "").split("\n").filter((l) => l.startsWith("@@"))
      expect(headers.length).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
