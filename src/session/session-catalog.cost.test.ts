/**
 * The cost of one `listSessions` call on a large index (item 8 of the
 * session catalog).
 *
 * The guard is a count of the io calls and of the parsed lines, not a time:
 * a count is the same on each machine. The fixture has one session file for
 * each index record, as a real store has. (Rows with no file are in the M3
 * and D2 tests of `session-catalog.test.ts`.)
 *
 * One time limit stays as a gross slowdown check, for work in memory that no
 * count sees (a quadratic loop over the rows). It is not a performance goal
 * and not a proof. It found such a loop on a Raspberry Pi 5 (4.5 to 9.9 s).
 * On a faster machine, and with the larger CI limit, the same loop can pass.
 *
 * The test gives a metered io to `listSessions`, so it measures the path of
 * an injected io.
 *
 * @module session/session-catalog.cost.test
 */

import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import {
  maxCallsOfOnePath,
  meteredCatalogIo,
  totalCalls,
} from "../test-utils/metered-catalog-io.ts"
import { GROSS_SLOWDOWN_LIMIT_MS, perfBudgetMs } from "../test-utils/perf-budget.ts"

import { listSessions } from "./session-catalog.ts"
import { indexFilePath, indexMetaFilePath, sessionFilePath } from "./session-store.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-session-catalog-cost-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A UUID-like sid from a number. */
function sidOf(n: number): string {
  return `aaaaaaaa-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
}

describe("listSessions cost", () => {
  const N = 20_000
  /** Records with `i % 4 === 3` are children of the record before. */
  const TOPS = (N / 4) * 3
  /** Each 10th record is a top-level row with 0 turns: hidden as "empty". */
  const EMPTY_TOPS = N / 10
  const body = (): void => {
    const lines: string[] = []
    for (let i = 0; i < N; i++) {
      const sid = sidOf(i)
      const isChild = i % 4 === 3
      lines.push(
        JSON.stringify({
          sid,
          createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
          cwd: `/Users/x/Projects/p${i % 37}`,
          model: i % 2 ? "model-big-1" : "model-small-2",
          argv: [
            "/bin/bun",
            "/x/src/index.ts",
            "--model",
            "model-big-1",
            "--prompt",
            "y".repeat(400),
          ],
          ...(isChild ? { leadSid: sidOf(i - 1), agentId: "A1", role: "worker" } : {}),
        }),
      )
      lines.push(
        JSON.stringify({
          kind: "summary",
          sid,
          title: `task number ${i}`,
          tokens: i * 10,
          estimated: false,
          turns: i % 10 === 0 ? 0 : 3,
          endedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000 + 30_000).toISOString(),
          status: "done",
        }),
      )
    }
    writeFileSync(indexFilePath(dir), `${lines.join("\n")}\n`)
    for (let i = 0; i < N; i++) {
      writeFileSync(sessionFilePath(sidOf(i), dir), "{}\n")
      // mtime = endedAt of its summary line: the line is not stale (N2).
      const t = new Date(Date.UTC(2026, 0, 1) + i * 60_000 + 30_000)
      utimesSync(sessionFilePath(sidOf(i), dir), t, t)
    }

    const { io, calls, reset } = meteredCatalogIo()
    listSessions({ dir, io, writeSummaries: false }) // warm up the JIT
    reset()
    const t0 = performance.now()
    const out = listSessions({ dir, io, writeSummaries: false })
    const ms = performance.now() - t0

    // The result: exact, so a wrong shortcut in the count pass shows. The
    // page is the 30 newest visible top-level rows, each with its child.
    const expected: { sid: string; children: string[] }[] = []
    for (let i = N - 1; expected.length < 30; i--) {
      if (i % 4 === 3 || i % 10 === 0) continue // a child, or an empty row
      expected.push({ sid: sidOf(i), children: i % 4 === 2 ? [sidOf(i + 1)] : [] })
    }
    expect(out.rows.map((r) => ({ sid: r.sid, children: r.children.map((c) => c.sid) }))).toEqual(
      expected,
    )
    const returnedSids = expected.flatMap((r) => [r.sid, ...r.children])
    const returned = returnedSids.length
    expect(returned).toBe(40)
    const returnedPaths = new Set(returnedSids.map((sid) => sessionFilePath(sid, dir)))
    expect({ total: out.total, hidden: out.hiddenCount, unknown: out.unknownCount }).toEqual({
      total: TOPS - EMPTY_TOPS,
      hidden: EMPTY_TOPS,
      unknown: 0,
    })

    // The index: one read attempt for each of the two files, no other read.
    expect(Object.fromEntries(calls.readFile)).toEqual({
      [indexFilePath(dir)]: 1,
      [indexMetaFilePath(dir)]: 1,
    })
    // The count pass: at most one `stat` for each path, and not more calls
    // than the top-level rows plus the children of the returned rows. This
    // is a limit on the numbers. It does not check which paths got a `stat`.
    expect(maxCallsOfOnePath(calls.stat)).toBe(1)
    expect(totalCalls(calls.stat)).toBeLessThanOrEqual(TOPS + (returned - out.rows.length))
    // Only the returned rows and their children get more than a `stat`.
    expect(maxCallsOfOnePath(calls.exists)).toBeLessThanOrEqual(1)
    expect([...calls.exists.keys()].filter((p) => !returnedPaths.has(p))).toEqual([])
    expect(maxCallsOfOnePath(calls.readHead)).toBeLessThanOrEqual(1)
    expect([...calls.readHead.keys()].filter((p) => !returnedPaths.has(p))).toEqual([])
    expect(Math.max(0, ...calls.headBytes)).toBeLessThanOrEqual(4096)
    expect(totalCalls(calls.size)).toBe(0)
    expect(calls.appends).toBe(0)

    // One `JSON.parse` for each index line, plus the head of each returned
    // row. A second parse of the same text does no io: only this count
    // finds it.
    const parse = spyOn(JSON, "parse")
    try {
      listSessions({ dir, io, writeSummaries: false })
      expect(parse.mock.calls.length).toBeLessThanOrEqual(lines.length + returned)
    } finally {
      parse.mockRestore()
    }

    // The gross slowdown check (see the module comment).
    expect(ms).toBeLessThan(perfBudgetMs(GROSS_SLOWDOWN_LIMIT_MS))
    expect(existsSync(indexFilePath(dir))).toBe(true)
  }
  // The time limit of the test is for the 20k file writes and deletes.
  test("20k index records with a file each: bounded io calls, exact counts", body, 120_000)
})
