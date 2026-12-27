/**
 * The loop scan and the output guard: each rule at its limit and one below
 * it, for each chunk size, and an error with no raw output.
 *
 * @module llm/codec/output-guard.test
 */

import { describe, expect, it } from "bun:test"

import { LoopScan, MAX_LOOP_UNIT } from "../../../plugin-api/src/llm/loop-scan.ts"

import {
  MAX_OUTPUT_LOOP_CHARS,
  MAX_OUTPUT_SPACE,
  OutputGuard,
  OutputRunawayError,
} from "./output-guard.ts"

const CHUNKS = [1, 7, 4096]
const EMOJI = String.fromCodePoint(0x1f600)
const EMOJI_2 = String.fromCodePoint(0x1f680)

/** The error of `text` in chunks of `size` UTF-16 units, or `undefined`. */
function scan(text: string, size = 4096): OutputRunawayError | undefined {
  const guard = new OutputGuard("text")
  try {
    for (let i = 0; i < text.length; i += size) guard.feed(text.slice(i, i + size))
  } catch (err) {
    if (err instanceof OutputRunawayError) return err
    throw err
  }
  return undefined
}

/** `unit` repeated to exactly `n` code points. */
function loopOf(unit: string, n: number): string {
  const cps = Array.from(unit)
  return Array.from({ length: n }, (_, i) => cps[i % cps.length]).join("")
}

/** A unit of `n` different visible characters. */
function unitOf(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCharCode(0x30 + i)).join("")
}

/** The slow definition: the longest repeat (unit 1 to 64) that ends at each index. */
function slowTrip(cps: readonly number[], max: number): number {
  const match = new Array<number>(MAX_LOOP_UNIT + 1).fill(0)
  for (let i = 0; i < cps.length; i++) {
    for (let p = 1; p <= MAX_LOOP_UNIT; p++) {
      match[p] = i >= p && cps[i] === cps[i - p] ? (match[p] ?? 0) + 1 : 0
      if ((match[p] ?? 0) > 0 && (match[p] ?? 0) + p >= max) return i
    }
  }
  return -1
}

function fastTrip(cps: readonly number[], max: number): number {
  const s = new LoopScan(max)
  return cps.findIndex((cp) => s.push(cp))
}

describe("LoopScan", () => {
  it("agrees with the slow definition on random joined repeats", () => {
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return Math.floor((seed / 2_147_483_648) * n)
    }
    let trips = 0
    for (let round = 0; round < 1500; round++) {
      const cps: number[] = []
      for (let part = 0; part < 4; part++) {
        // Two letters only: many near repeats, and units with a shorter period.
        const unit = Array.from({ length: 1 + rnd(66) }, () => rnd(rnd(4) === 0 ? 2 : 12))
        const length = 60 + rnd(300)
        for (let i = 0; i < length; i++) cps.push(unit[i % unit.length] ?? 0)
      }
      const slow = slowTrip(cps, 256)
      if (slow >= 0) trips++
      expect(fastTrip(cps, 256)).toBe(slow)
    }
    // The sample has the two results.
    expect(trips).toBeGreaterThan(100)
    expect(trips).toBeLessThan(1400)
  })
})

describe("OutputGuard loop rule", () => {
  it("has the limits 8,192 and 4,096", () => {
    expect([MAX_OUTPUT_LOOP_CHARS, MAX_OUTPUT_SPACE]).toEqual([8192, 4096])
  })

  const units: ReadonlyArray<[string, string]> = [
    ["1 character", "a"],
    ["2 characters", "ab"],
    ["4 characters", "abcd"],
    ["64 characters", unitOf(64)],
    ["1 surrogate pair", EMOJI],
    ["2 surrogate pairs", EMOJI + EMOJI_2],
    ["64 characters with pairs", unitOf(62) + EMOJI + EMOJI_2],
  ]
  for (const [name, unit] of units) {
    for (const size of CHUNKS) {
      it(`${name}, chunks of ${size}: trips at the limit, not one below`, () => {
        const head = "The answer is: "
        expect(scan(`${head}${loopOf(unit, MAX_OUTPUT_LOOP_CHARS - 1)}`, size)).toBeUndefined()
        const err = scan(`${head}${loopOf(unit, MAX_OUTPUT_LOOP_CHARS)}`, size)
        expect(err?.rule).toBe("loop")
        expect(err?.repeated).toBe(MAX_OUTPUT_LOOP_CHARS)
        expect(err?.message).toContain(`a unit of ${Array.from(unit).length} (`)
      })
    }
  }

  it("the error is the same for each chunk size", () => {
    const text = `x ${loopOf("abc", MAX_OUTPUT_LOOP_CHARS + 500)}`
    const messages = CHUNKS.map((size) => scan(text, size)?.message)
    expect(messages[0]).toContain("U+0061 U+0062 U+0063")
    expect(new Set(messages).size).toBe(1)
  })

  it("passes a unit of 65 characters, and a repeat with one different character", () => {
    expect(scan(loopOf(unitOf(65), MAX_OUTPUT_LOOP_CHARS * 2))).toBeUndefined()
    const half = "ab".repeat(MAX_OUTPUT_LOOP_CHARS / 4)
    expect(scan(`${half}x${half}x${half}`)).toBeUndefined()
  })

  it("passes a table separator of 2,000 characters and base64 with 4,000 A", () => {
    for (const size of CHUNKS) {
      expect(scan(`| a | b |\n|${"-".repeat(2000)}|\n| 1 | 2 |`, size)).toBeUndefined()
      expect(scan(`|${"---|".repeat(500)}\n`, size)).toBeUndefined()
      expect(
        scan(`data:image/png;base64,iVBORw0KGgo${"A".repeat(4000)}5CYII=`, size),
      ).toBeUndefined()
    }
  })

  it("the error has labels only, at most 8, and no raw output", () => {
    const err = scan(loopOf("SECRETwords", MAX_OUTPUT_LOOP_CHARS))
    expect(err?.message).not.toContain("SECRET")
    expect(err?.message.match(/U\+/g)).toHaveLength(8)
    expect(err).toMatchObject({ streamErrorType: "output_runaway", errorClass: "transient" })
  })
})

describe("OutputGuard white space rule", () => {
  /** `n` white space characters with no period: the gaps between newlines grow. */
  function mixed(n: number): string {
    let out = ""
    for (let gap = 1; out.length < n; gap++) out += `${" ".repeat(gap)}\r\n\t`
    return out.slice(0, n)
  }

  for (const size of CHUNKS) {
    it(`chunks of ${size}: trips at the limit, not one below`, () => {
      const wide = "\u00a0\u2003\u3000\u2028"
      const texts = (n: number) => [" ".repeat(n), "\n".repeat(n), mixed(n), loopOf(wide, n)]
      for (const text of texts(MAX_OUTPUT_SPACE - 1)) {
        expect(scan(`a${text}b${text}`, size)).toBeUndefined()
      }
      for (const text of texts(MAX_OUTPUT_SPACE)) {
        const err = scan(`a${text}`, size)
        expect(err?.rule).toBe("space")
        expect(err?.repeated).toBe(MAX_OUTPUT_SPACE)
      }
    })
  }
})
