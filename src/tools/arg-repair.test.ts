import { describe, expect, it } from "bun:test"

import {
  escapeCodePoints,
  MAX_REPAIR_CHARS,
  patternCacheForTests,
  patternCompileCountForTests,
  repairIdentifier,
  repairToolInput,
  stripRepairKeywords,
} from "./arg-repair.ts"

/** The Task ID form (`TASK_ID_RE` with an optional `#`). */
const ID = /^#?(?:[1-9][0-9]*)(?:[a-z]+)?$/u
const CF = /\p{Cf}/u

const TASK_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "done"] },
    id: { type: ["string", "integer"], pattern: ID.source, "x-ma-repair": "identifier" },
    note: { type: "string" },
  },
}

describe("repairIdentifier", () => {
  const cases: [string, string, string[]][] = [
    ["1a' ", "1a", ["U+0027", "U+0020"]],
    ["1c  ", "1c", ["U+0020", "U+0020"]],
    ["2a.", "2a", ["U+002E"]],
    ["1a\u200b\ufeff", "1a", ["U+200B", "U+FEFF"]],
    ["'1a'", "1a", ["U+0027", "U+0027"]],
    ["`3`", "3", ["U+0060", "U+0060"]],
    [" \u200b1a;:", "1a", ["U+0020", "U+200B", "U+003B", "U+003A"]],
  ]
  for (const [raw, value, removed] of cases) {
    it(`repairs ${JSON.stringify(raw)} to ${value}`, () => {
      expect(repairIdentifier(raw, ID)).toEqual({ value, removed })
    })
  }

  it("gives null when the raw value passes the pattern", () => {
    expect(repairIdentifier("1a", ID)).toBeNull()
  })

  it("gives null when the repaired value still fails", () => {
    expect(repairIdentifier("zz'", ID)).toBeNull()
    expect(repairIdentifier("1a b", ID)).toBeNull()
    expect(repairIdentifier("\u200b\u200b", ID)).toBeNull()
    expect(repairIdentifier("", ID)).toBeNull()
  })
})

describe("repairToolInput", () => {
  it("repairs an opted-in field and keeps the input object", () => {
    const input = { action: "start", id: "1a' ", note: "x' " }
    const r = repairToolInput(input, TASK_SCHEMA)
    expect(r.input).toEqual({ action: "start", id: "1a", note: "x' " })
    expect(input.id).toBe("1a' ")
    expect(r.repairs).toEqual([
      { field: "id", from: "1a' ", to: "1a", removed: ["U+0027", "U+0020"] },
    ])
  })

  it("gives the same object when nothing is repaired", () => {
    const input = { action: "start", id: "1a" }
    const r = repairToolInput(input, TASK_SCHEMA)
    expect(r.input).toBe(input)
    expect(r.repairs).toEqual([])
  })

  it("does not repair without `pattern`, with a bad pattern, or with a non-string value", () => {
    const noPattern = {
      properties: { id: { type: "string", "x-ma-repair": "identifier" } },
    }
    expect(repairToolInput({ id: "1a' " }, noPattern).repairs).toEqual([])
    const badPattern = {
      properties: { id: { type: "string", pattern: "([", "x-ma-repair": "identifier" } },
    }
    expect(repairToolInput({ id: "1a' " }, badPattern).repairs).toEqual([])
    expect(repairToolInput({ id: 3 }, TASK_SCHEMA).repairs).toEqual([])
    expect(repairToolInput({ id: "1a' " }, undefined).repairs).toEqual([])
  })

  it("does not repair a field with no opt-in", () => {
    const schema = { properties: { id: { type: "string", pattern: ID.source } } }
    expect(repairToolInput({ id: "1a' " }, schema).repairs).toEqual([])
  })
})

describe("stripRepairKeywords", () => {
  it("removes each x-ma- keyword, keeps `pattern`, and does not change the input", () => {
    const schema = structuredClone(TASK_SCHEMA)
    const out = stripRepairKeywords(schema)
    expect(JSON.stringify(out)).not.toContain("x-ma-")
    expect((out.properties as Record<string, Record<string, unknown>>).id?.pattern).toBe(ID.source)
    expect(schema).toEqual(TASK_SCHEMA)
  })

  it("keeps a property that is named x-ma-something", () => {
    const schema = {
      properties: { "x-ma-name": { type: "string", "x-ma-repair": "identifier" } },
      $defs: { "x-ma-def": { type: "string" } },
      items: [{ "x-ma-repair": "identifier", type: "string" }],
    }
    const out = stripRepairKeywords(schema) as Record<string, unknown>
    const properties = out.properties as Record<string, unknown>
    const defs = out.$defs as Record<string, unknown>
    const items = out.items as unknown[]
    expect(Object.keys(properties)).toEqual(["x-ma-name"])
    expect(properties["x-ma-name"]).toEqual({ type: "string" })
    expect(Object.keys(defs)).toEqual(["x-ma-def"])
    expect(items).toEqual([{ type: "string" }])
  })

  it("gives the same object when no keyword is present", () => {
    const schema = { type: "object", properties: { a: { type: "string", pattern: "^a$" } } }
    expect(stripRepairKeywords(schema)).toBe(schema)
  })
})

describe("escapeCodePoints", () => {
  it("quotes safe runs and writes the other code points as U+XXXX", () => {
    expect(escapeCodePoints("1a' ")).toBe('"1a" + U+0027 U+0020')
    expect(escapeCodePoints("\u200b1a")).toBe('U+200B + "1a"')
    expect(escapeCodePoints("1a")).toBe('"1a"')
    expect(escapeCodePoints("")).toBe('""')
    expect(escapeCodePoints("\u{1F600}")).toBe("U+1F600")
  })

  it("never holds a raw Cf character", () => {
    expect(CF.test(escapeCodePoints("1a\u200b\ufeff\u2060"))).toBe(false)
  })
})

describe("repairToolInput: pattern guard and cache (review fix)", () => {
  it("does not test a value over MAX_REPAIR_CHARS against the pattern", () => {
    let tests = 0
    const spy = /^a$/u
    const real = spy.test.bind(spy)
    spy.test = (s: string) => {
      tests++
      return real(s)
    }
    const prop = { type: "string", pattern: "^a$", "x-ma-repair": "identifier" }
    const schema = { properties: { id: prop } }
    patternCacheForTests.set(prop, spy)
    expect(
      repairToolInput({ id: `${"b".repeat(MAX_REPAIR_CHARS + 44)}'` }, schema).repairs,
    ).toEqual([])
    expect(tests).toBe(0)
    expect(repairToolInput({ id: "a'" }, schema).repairs).toHaveLength(1)
    expect(tests).toBeGreaterThan(0)
  })

  it("returns fast for a catastrophic pattern and a 300-char value", () => {
    const schema = {
      properties: { id: { type: "string", pattern: "^(a+)+$", "x-ma-repair": "identifier" } },
    }
    const start = performance.now()
    const r = repairToolInput({ id: `${"a".repeat(299)}!` }, schema)
    expect(performance.now() - start).toBeLessThan(50)
    expect(r.repairs).toEqual([])
  })

  it("compiles the pattern of one schema node once for 3 calls", () => {
    const schema = {
      properties: { id: { type: "string", pattern: "^[0-9]+$", "x-ma-repair": "identifier" } },
    }
    const before = patternCompileCountForTests()
    for (const raw of ["1'", "2.", "3 "]) repairToolInput({ id: raw }, schema)
    expect(patternCompileCountForTests() - before).toBe(1)
  })

  it("caches a failed compile as null", () => {
    const schema = {
      properties: { id: { type: "string", pattern: "([", "x-ma-repair": "identifier" } },
    }
    const before = patternCompileCountForTests()
    for (let i = 0; i < 3; i++) expect(repairToolInput({ id: "1'" }, schema).repairs).toEqual([])
    expect(patternCompileCountForTests() - before).toBe(1)
  })
})
