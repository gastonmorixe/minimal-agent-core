import { describe, expect, it } from "bun:test"

import { EndMarkScanner } from "./end-mark.ts"

const STOP = 'data: {"type":"message_stop"}'
const scan = (...chunks: string[]) => {
  const scanner = new EndMarkScanner()
  for (const chunk of chunks) scanner.push(new TextEncoder().encode(chunk))
  return scanner.seen()
}

describe("EndMarkScanner: a JSON body in place of a stream", () => {
  const json = JSON.stringify({ text: "x".repeat(10_000) }, null, 2)
  for (const [name, body, type, seen] of [
    ["complete", json, "application/json; charset=utf-8", true],
    ["cut", json.slice(0, -1), "application/json", false],
    ["one line of NDJSON", '{"done":false}\n', "application/x-ndjson", false],
  ] as const) {
    it(name, () => {
      const scanner = new EndMarkScanner()
      const bytes = new TextEncoder().encode(body)
      scanner.push(bytes.subarray(0, 9), type)
      scanner.push(bytes.subarray(9), type)
      expect(scanner.seen()).toBe(seen)
    })
  }
})

describe("EndMarkScanner: limits and bytes", () => {
  it("a JSON body over the size limit is not complete", () => {
    const scanner = new EndMarkScanner()
    const body = new TextEncoder().encode(JSON.stringify("x".repeat(6 * 1024 * 1024)))
    for (let i = 0; i < body.length; i += 1024 * 1024) {
      scanner.push(body.subarray(i, i + 1024 * 1024), "application/json")
    }
    expect(scanner.seen()).toBe(false)
  })

  it("decodes a character that is split over chunks", () => {
    const scanner = new EndMarkScanner()
    const line = `data: {"type":"message_stop","x":"${"\u20ac".repeat(2000)}"}\n`
    for (const byte of new TextEncoder().encode(line)) scanner.push(Uint8Array.of(byte))
    expect(scanner.seen()).toBe(true)
  })

  it("reads only a data line", () => expect(scan("note:[DONE]\n")).toBe(false))
})

describe("EndMarkScanner", () => {
  for (const [name, chunks] of [
    ["[DONE]", ["data: {}\n\ndata: [DONE]\n\n"]],
    ["[DONE] with no space and a CR", ["data:[DONE]\r\n"]],
    ["[DONE] with no line end", ["data: [DONE]"]],
    ["each byte alone", "data: {}\n\ndata: [DONE]\n\n".split("")],
    ["message_stop", [`event: message_stop\n${STOP}\n\n`]],
    ["message_stop with more fields", ['data: {"x":1,"type":"message_stop"}\n']],
    ["message_stop with spaces and a CRLF", ['data: { "x": 1, "type" : "message_stop" }\r\n\r\n']],
    ["a mark in two chunks", ["data: [DO", "NE]\n"]],
    ["message_stop in two chunks", [STOP.slice(0, 20), `${STOP.slice(20)}\n`]],
    ["a line after the mark", ["data: [DONE]\n", 'data: {"type":"delta.done"}\n\n']],
    ["after a long line", [`data: ${"x".repeat(10_000)}`, "y\n", `${STOP}\n`]],
  ] as const) {
    it(`finds the mark: ${name}`, () => expect(scan(...chunks)).toBe(true))
  }

  for (const [name, chunks] of [
    ["no body", []],
    ["a cut mark", ["data: {}\n\ndata: [DONE"]],
    ["a cut message_stop", [STOP.slice(0, -1)]],
    ["a nested message_stop", ['data: {"type":"ping","x":{"type":"message_stop"}}\n']],
    ["message_stop in a list", ['data: [{"type":"message_stop"}]\n']],
    ["a mark that is too long, in one chunk", [`${STOP}${" ".repeat(5000)}\n`]],
    ["a long line that starts as a mark, in parts", [STOP + " ".repeat(5000), "\n"]],
    ["a line of 1 MB with many marks", [`data: {${`"type":"message_stop",`.repeat(45_000)}\n`]],
    ["the text of a mark in an answer", ['data: {"text":"\\ndata: [DONE]\\n"}\n']],
    ["message_stop as a text", ['data: {"type":"x","text":"message_stop"}\n']],
    [
      "a mark that is not a data line",
      ["[DONE]\n", 'event: message_stop\n{"type":"message_stop"}\n'],
    ],
    ["a long line that ends as a mark", [`data: ${"x".repeat(10_000)}`, "data: [DONE]\n"]],
  ] as const) {
    it(`finds no mark: ${name}`, () => expect(scan(...chunks)).toBe(false))
  }
})
