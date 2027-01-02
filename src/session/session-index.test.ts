import { describe, expect, test } from "bun:test"

import { matchSidPrefix, resolveLastSessionSid, resolveSidByPrefix } from "./session-index.ts"
import type { IndexRecord } from "./session-store.ts"

function rec(sid: string): IndexRecord {
  return { sid, createdAt: "2026-01-01T00:00:00Z", cwd: "/tmp", model: "test" }
}

const FIXTURE: IndexRecord[] = [
  rec("abc12345-aaaa-aaaa-aaaa-aaaaaaaaaaaa"),
  rec("abd67890-bbbb-bbbb-bbbb-bbbbbbbbbbbb"),
  rec("abc12345-cccc-cccc-cccc-cccccccccccc"),
  rec("zzz99999-dddd-dddd-dddd-dddddddddddd"),
]

describe("resolveLastSessionSid", () => {
  test("excludes backups but preserves explicit backup resolution through the normal prefix path", () => {
    const primary = rec("primary")
    const backup = { ...rec("primary-backup-01"), backup: true }
    expect(resolveLastSessionSid([primary, backup], "/tmp")).toBe("primary")
    expect(resolveSidByPrefix("primary-backup-01", [primary, backup])).toBe("primary-backup-01")
  })

  test("returns null when only archival backups exist", () => {
    expect(resolveLastSessionSid([{ ...rec("only-backup"), backup: true }], "/tmp")).toBeNull()
  })
})

describe("resolveSidByPrefix", () => {
  test("exactly one prefix match returns that sid", () => {
    expect(resolveSidByPrefix("abd", FIXTURE)).toBe("abd67890-bbbb-bbbb-bbbb-bbbbbbbbbbbb")
  })

  test("multiple prefixes with an exact match returns the exact match", () => {
    // Both "abc12345-aaaa-..." and "abc12345-cccc-..." start with "abc12345".
    // An exact search for the full sid of the first one should return it.
    const exact = "abc12345-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    expect(resolveSidByPrefix(exact, FIXTURE)).toBe(exact)
  })

  test("multiple prefix matches, no exact, returns null (ambiguous)", () => {
    // Two sessions start with "abc1" and neither is the full sid.
    expect(resolveSidByPrefix("abc1", FIXTURE)).toBeNull()
  })

  test("no prefix match returns target unchanged (pass-through)", () => {
    expect(resolveSidByPrefix("nosuch", FIXTURE)).toBe("nosuch")
  })

  test("case insensitive matching", () => {
    expect(resolveSidByPrefix("ZZZ", FIXTURE)).toBe("zzz99999-dddd-dddd-dddd-dddddddddddd")
  })

  test("empty records returns target unchanged", () => {
    expect(resolveSidByPrefix("abc", [])).toBe("abc")
  })

  test("full exact sid matches itself as a prefix", () => {
    const full = "zzz99999-dddd-dddd-dddd-dddddddddddd"
    expect(resolveSidByPrefix(full, FIXTURE)).toBe(full)
  })

  test("empty target matches everything and returns null (ambiguous)", () => {
    expect(resolveSidByPrefix("", FIXTURE)).toBeNull()
  })
})

describe("matchSidPrefix", () => {
  test("one prefix match is resolved to the full sid", () => {
    expect(matchSidPrefix("abd", FIXTURE)).toEqual({
      kind: "resolved",
      sid: "abd67890-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    })
  })

  test("an ambiguous prefix gives the prefix and each record that matches", () => {
    expect(matchSidPrefix("abc1", FIXTURE)).toEqual({
      kind: "ambiguous",
      prefix: "abc1",
      matches: [FIXTURE[0], FIXTURE[2]],
    })
  })

  describe("saved copies", () => {
    const primary = rec("0a1b2c3d-1111-4222-8333-444455556666")
    const copy = (n: string): IndexRecord => ({
      ...rec(`${primary.sid}-backup-${n}`),
      backup: true,
    })
    const copies = [copy("01"), copy("02")]
    const all = [primary, ...copies]

    test("a short id and the full sid resolve to the session, not to its copies", () => {
      const session = { kind: "resolved", sid: primary.sid } as const
      expect(matchSidPrefix("0a1b2c3d", all)).toEqual(session)
      expect(matchSidPrefix(primary.sid, all)).toEqual(session)
    })

    test("with no line for the session, its full sid does not resolve to a copy", () => {
      const unchanged = { kind: "resolved", sid: primary.sid } as const
      expect(matchSidPrefix(primary.sid, [copy("01")])).toEqual(unchanged)
      expect(matchSidPrefix(primary.sid, copies)).toEqual(unchanged)
    })

    test("a target with `-backup-` finds a copy: the full id, a prefix, and an ambiguous prefix", () => {
      const resolved = { kind: "resolved", sid: `${primary.sid}-backup-02` } as const
      expect(matchSidPrefix(resolved.sid, all)).toEqual(resolved)
      expect(matchSidPrefix(`${primary.sid}-BACKUP-02`, all)).toEqual(resolved)
      const first = { kind: "resolved", sid: `${primary.sid}-backup-01` } as const
      expect(matchSidPrefix(`${primary.sid}-backup-`, [primary, copy("01")])).toEqual(first)
      const prefix = `${primary.sid}-backup-`
      expect(matchSidPrefix(prefix, all)).toEqual({ kind: "ambiguous", prefix, matches: copies })
    })

    test("a target that stops at `-backup` finds the copies too", () => {
      const prefix = `${primary.sid}-backup`
      const first = { kind: "resolved", sid: `${primary.sid}-backup-01` } as const
      expect(matchSidPrefix(prefix, [primary, copy("01")])).toEqual(first)
      expect(matchSidPrefix(prefix, all)).toEqual({ kind: "ambiguous", prefix, matches: copies })
    })

    test("2 sessions with one prefix stay ambiguous, and no copy is in the matches", () => {
      const other = rec("0a1b2c3d-9999-4222-8333-444455556666")
      expect(matchSidPrefix("0a1b2c3d", [...all, other])).toEqual({
        kind: "ambiguous",
        prefix: "0a1b2c3d",
        matches: [primary, other],
      })
    })
  })

  test("no prefix match passes the target through as resolved", () => {
    expect(matchSidPrefix("nosuch", FIXTURE)).toEqual({ kind: "resolved", sid: "nosuch" })
  })

  test("resolveSidByPrefix agrees: null only for the ambiguous kind", () => {
    for (const target of ["abd", "abc1", "nosuch", "", "ZZZ"]) {
      const match = matchSidPrefix(target, FIXTURE)
      expect(resolveSidByPrefix(target, FIXTURE)).toBe(match.kind === "resolved" ? match.sid : null)
    }
  })
})
