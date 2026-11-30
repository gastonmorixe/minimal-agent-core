/**
 * Unit tests of the Bash golden normalizer. They pin each rule, so a rule
 * cannot grow and hide a real change of Bash.
 */

import { describe, expect, it } from "bun:test"

import {
  describeText,
  digestLongTexts,
  INLINE_TEXT_MAX_BYTES,
  type Json,
  maskVolatile,
  normalizeRecord,
  rootByteDelta,
  scrubRoots,
  TMP_TOKEN,
  VOLATILE_MARK,
} from "./bash-golden-normalize.ts"

const ROOT = "/private/var/folders/xx/T/bash-golden-AbC123"
const DELTA = Buffer.byteLength(ROOT) - TMP_TOKEN.length

describe("rule 1: root path", () => {
  it("replaces every copy, longest root first", () => {
    expect(scrubRoots(`${ROOT}/a and ${ROOT}`, [ROOT])).toBe(`${TMP_TOKEN}/a and ${TMP_TOKEN}`)
    expect(scrubRoots("/tmp/x/y /tmp/x", ["/tmp/x", "/tmp/x/y"])).toBe(`${TMP_TOKEN} ${TMP_TOKEN}`)
  })

  it("leaves a text with no root as it is", () => {
    expect(scrubRoots("hello", [ROOT])).toBe("hello")
    expect(scrubRoots("hello", [""])).toBe("hello")
  })
})

describe("rule 2: byte counts", () => {
  it("counts the bytes that rule 1 removes", () => {
    expect(rootByteDelta(`${ROOT}\n${ROOT}/child`, [ROOT])).toBe(2 * DELTA)
    expect(rootByteDelta("no path", [ROOT])).toBe(0)
  })

  it("lowers the byte counts, and only the byte counts", () => {
    const raw = `${ROOT}/child`
    const record: Json = { shownBytes: raw.length, totalBytes: raw.length, shownLines: 1, n: 7 }
    const out = normalizeRecord(record, { roots: [ROOT], rawContent: raw, truncated: false })
    expect(out).toEqual({
      shownBytes: raw.length - DELTA,
      totalBytes: raw.length - DELTA,
      shownLines: 1,
      n: 7,
    })
  })

  it("refuses a clamped result with a root path", () => {
    expect(() =>
      normalizeRecord({}, { roots: [ROOT], rawContent: `${ROOT}/x`, truncated: true }),
    ).toThrow("clamped")
  })
})

describe("rule 3: volatile totals", () => {
  const volatile = { minBytes: 100, maxBytes: 200, values: [150, 70] }

  it("masks the totals and the same numbers in a text, whole numbers only", () => {
    expect(maskVolatile("shown 20 of 150 bytes, 70/1500 lines", volatile.values)).toBe(
      `shown 20 of ${VOLATILE_MARK} bytes, ${VOLATILE_MARK}/1500 lines`,
    )
    const out = normalizeRecord(
      { totalBytes: 150, totalLines: 70, noticeTotalLines: 70, shownBytes: 20, text: "of 150" },
      { roots: [ROOT], rawContent: "", truncated: true, volatile },
    )
    expect(out).toEqual({
      totalBytes: VOLATILE_MARK,
      totalLines: VOLATILE_MARK,
      noticeTotalLines: VOLATILE_MARK,
      shownBytes: 20,
      text: `of ${VOLATILE_MARK}`,
    })
  })

  it("fails when totalBytes is out of its range", () => {
    expect(() =>
      normalizeRecord(
        { totalBytes: 99 },
        { roots: [ROOT], rawContent: "", truncated: true, volatile },
      ),
    ).toThrow("out of range")
    expect(() =>
      normalizeRecord(
        { totalBytes: 201 },
        { roots: [ROOT], rawContent: "", truncated: true, volatile },
      ),
    ).toThrow("out of range")
  })
})

describe("rule 4: long text", () => {
  it("keeps a short text whole", () => {
    expect(describeText("x".repeat(INLINE_TEXT_MAX_BYTES))).toBe("x".repeat(INLINE_TEXT_MAX_BYTES))
  })

  it("digests a long text: size in bytes, SHA-256, head and tail", () => {
    const text = `${"a".repeat(INLINE_TEXT_MAX_BYTES)}é`
    const d = describeText(text)
    expect(d).toEqual({
      bytes: INLINE_TEXT_MAX_BYTES + 2,
      sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
      head: "a".repeat(80),
      tail: `${"a".repeat(79)}é`,
    })
  })

  it("digests a nested string and keeps the rest", () => {
    const big = "y".repeat(INLINE_TEXT_MAX_BYTES + 1)
    const out = digestLongTexts({ a: [big, "ok"], b: 1, c: null }) as {
      a: [{ bytes: number }, string]
      b: number
      c: null
    }
    expect(out.a[0].bytes).toBe(INLINE_TEXT_MAX_BYTES + 1)
    expect(out.a[1]).toBe("ok")
    expect(out.b).toBe(1)
    expect(out.c).toBeNull()
  })
})
