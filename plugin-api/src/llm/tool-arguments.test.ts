import { describe, expect, it } from "bun:test"

import { checkToolInput, jsonChunks, readToolArguments, sameJson } from "./tool-arguments.ts"

it("reads a JSON object, and blank text as no arguments", () => {
  expect(readToolArguments('{"a":[1]}')).toEqual({ input: { a: [1] } })
  for (const raw of ["", " ", "\n\t"]) expect(readToolArguments(raw)).toEqual({ input: {} })
})

it("names what is not a JSON object", () => {
  for (const [raw, fault] of [
    ["{", "invalid JSON"],
    ['{"a":1}}', "invalid JSON"],
    ["null", "null"],
    ["[]", "array"],
    ['""', "string"],
    ["0", "number"],
    ["false", "boolean"],
  ] as const) {
    expect(readToolArguments(raw)).toEqual({ fault })
  }
  expect(checkToolInput(undefined)).toEqual({ fault: "invalid JSON" })
})

describe("sameJson and jsonChunks", () => {
  const VALUES: unknown[] = [
    { a: 1, b: [1, "é\n", null, true, {}, []], "k\"": { c: -0 } },
    { gone: undefined, list: [undefined, Number.NaN, 1] },
    [],
    "text",
    null,
    [[1], [2, [3]]],
  ]

  it("write the text of JSON.stringify", () => {
    for (const value of VALUES) expect([...jsonChunks(value)].join("")).toBe(JSON.stringify(value))
  })

  it("compare as the JSON text does, with no key order", () => {
    for (const [i, a] of VALUES.entries()) {
      for (const [j, b] of VALUES.entries()) {
        expect(sameJson(a, JSON.parse(JSON.stringify(b)))).toBe(i === j)
      }
    }
    expect(sameJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(sameJson([1, 2], [2, 1])).toBe(false)
    expect(sameJson({}, [])).toBe(false)
    expect(sameJson({ a: null }, {})).toBe(false)
    expect(sameJson({ a: undefined }, { b: undefined })).toBe(true)
    expect(sameJson({ a: undefined, b: 1 }, { a: 1 })).toBe(false)
  })
})
