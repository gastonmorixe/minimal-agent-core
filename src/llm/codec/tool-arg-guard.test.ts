/**
 * The tool-argument stream guard: the run rule, the repeat rule, the byte
 * cap, the `\uXXXX` escape form, and an error that holds no raw `Cf` text.
 *
 * @module llm/codec/tool-arg-guard.test
 */

import { describe, expect, it } from "bun:test"

import {
  DEFAULT_TOOL_ARG_GUARD,
  TOOL_ARGS_RUNAWAY_TAG,
  ToolArgGuard,
  ToolArgsRunawayError,
  toolArgLimitsFor,
} from "./tool-arg-guard.ts"

const ZWSP = String.fromCodePoint(0x200b)
const BOM = String.fromCodePoint(0xfeff)
/** Any `Cf` code point (format characters such as U+200B). */
const RAW_CF = /\p{Cf}/u

function guard(tool = "Task"): ToolArgGuard {
  return new ToolArgGuard({ ...DEFAULT_TOOL_ARG_GUARD, tool })
}

/** Feed `json` in small chunks, as a provider stream does. */
function feedChunked(g: ToolArgGuard, json: string, size = 7): void {
  for (let i = 0; i < json.length; i += size) g.feed(json.slice(i, i + size))
}

function thrown(fn: () => void): ToolArgsRunawayError {
  try {
    fn()
  } catch (err) {
    if (err instanceof ToolArgsRunawayError) return err
    throw err
  }
  throw new Error("the guard did not trip")
}

/** Varied text with no long run and no short repeated window. */
function plainText(bytes: number): string {
  const parts: string[] = []
  let size = 0
  for (let i = 0; size < bytes; i++) {
    const line = `line ${i}: value=${(i * 7919) % 104_729} ok\n`
    parts.push(line)
    size += line.length
  }
  return parts.join("").slice(0, bytes)
}

describe("ToolArgGuard", () => {
  it("has the SPEC defaults", () => {
    expect(DEFAULT_TOOL_ARG_GUARD).toEqual({
      maxBytes: 262_144,
      maxRun: 64,
      maxRepeats: 256,
      window: 2,
    })
  })

  it("trips on 64 U+200B in a row inside a string", () => {
    const g = guard()
    const err = thrown(() => feedChunked(g, `{"action":"start","id":"1a${ZWSP.repeat(64)}`))
    expect(err.tool).toBe("Task")
    expect(err.field).toBe("id")
    expect(err.codePoints).toEqual(["U+200B"])
    expect(err.streamErrorType).toBe(TOOL_ARGS_RUNAWAY_TAG)
    expect(err.errorClass).toBe("transient")
  })

  it("passes 63 U+200B in a row", () => {
    const g = guard()
    expect(() => feedChunked(g, `{"id":"1a${ZWSP.repeat(63)}"}`)).not.toThrow()
    expect(() => g.check(`{"id":"1a${ZWSP.repeat(63)}"}`)).not.toThrow()
  })

  it("trips on U+200B U+FEFF x 256", () => {
    const g = guard()
    const err = thrown(() => feedChunked(g, `{"id":"${(ZWSP + BOM).repeat(256)}"}`))
    expect(err.codePoints).toEqual(["U+200B", "U+FEFF"])
    expect(err.field).toBe("id")
  })

  it("passes a visible window repeated 300 times: the repeat rule needs a Cf code point", () => {
    const g = guard()
    expect(() => feedChunked(g, `{"id":"${"ab".repeat(300)}"}`)).not.toThrow()
  })

  it("passes a window with one Cf and one visible code point repeated 256 times", () => {
    // The repeat rule counts only all-Cf windows. The run rule resets on `a`.
    const g = guard()
    expect(() => feedChunked(g, `{"id":"${`a${ZWSP}`.repeat(256)}"}`)).not.toThrow()
  })

  describe("RTL text with marks passes (the repeat rule needs an all-Cf window)", () => {
    const rlm = String.fromCodePoint(0x200f)
    const lrm = String.fromCodePoint(0x200e)
    const cases: ReadonlyArray<[string, string]> = [
      ["U+200F | x 256", `${rlm}|`.repeat(256)],
      ["U+200E newline x 256", `${lrm}\n`.repeat(256)],
    ]
    for (const [name, text] of cases) {
      it(name, () => {
        const json = JSON.stringify({ id: text })
        expect(() => feedChunked(guard(), json)).not.toThrow()
        expect(() => guard().check(json)).not.toThrow()
      })
    }
  })

  it("still trips the Astra pairs by the repeat rule: U+FEFF U+200B x 256", () => {
    // maxRun above the length: only the repeat rule can trip.
    const g = new ToolArgGuard({ ...DEFAULT_TOOL_ARG_GUARD, maxRun: 100_000, tool: "Task" })
    const err = thrown(() => feedChunked(g, `{"id":"${(BOM + ZWSP).repeat(256)}"}`))
    expect(err.rule).toBe("repeat")
    expect(err.codePoints).toEqual(["U+FEFF", "U+200B"])
  })

  it("decodes the \\u200b escape form before the class test", () => {
    const g = guard()
    const err = thrown(() => feedChunked(g, `{"id":"1a${"\\u200b".repeat(64)}"}`, 5))
    expect(err.codePoints).toEqual(["U+200B"])
  })

  it("ignores characters outside JSON strings", () => {
    const g = guard()
    expect(() => feedChunked(g, `{"a":1,${" ".repeat(200)}"b":2}`)).not.toThrow()
  })

  it("passes a plain long Write.content of 200 KB", () => {
    const g = guard("Write")
    const json = JSON.stringify({ file_path: "/x.txt", content: plainText(200 * 1024) })
    expect(() => feedChunked(g, json, 4096)).not.toThrow()
  })

  it("trips above the cap: 257 KB", () => {
    const g = guard("Write")
    const json = JSON.stringify({ file_path: "/x.txt", content: plainText(257 * 1024) })
    const err = thrown(() => feedChunked(g, json, 4096))
    expect(err.bytes).toBeGreaterThan(DEFAULT_TOOL_ARG_GUARD.maxBytes)
    expect(err.field).toBe("content")
    expect(err.codePoints).toEqual([])
  })

  it("check() scans a one-shot input", () => {
    const g = guard()
    const err = thrown(() => g.check(JSON.stringify({ id: `1a${ZWSP.repeat(80)}` })))
    expect(err.bytes).toBeGreaterThan(0)
    expect(err.field).toBe("id")
  })

  it("the message holds U+200B and no raw Cf character", () => {
    const g = guard()
    const key = `i${ZWSP}d`
    const err = thrown(() => feedChunked(g, `{"${key}":"${ZWSP.repeat(64)}"}`))
    expect(err.message).toContain("U+200B")
    expect(RAW_CF.test(err.message)).toBe(false)
    expect(RAW_CF.test(err.field ?? "")).toBe(false)
    expect(err.field).toBe("iU+200Bd")
  })

  it("trips on U+200B U+FEFF x 2048 (run or repeat)", () => {
    const g = guard()
    const err = thrown(() => feedChunked(g, `{"id":"${(ZWSP + BOM).repeat(2048)}"}`))
    expect(["run", "repeat"]).toContain(err.rule)
    expect(err.codePoints).toEqual(["U+200B", "U+FEFF"])
  })

  it("trips the run rule on 65 U+200B in a row", () => {
    const g = guard()
    const err = thrown(() => feedChunked(g, `{"id":"${ZWSP.repeat(65)}"}`))
    expect(err.rule).toBe("run")
  })

  it("a visible code point resets the run", () => {
    const g = guard()
    const text = `${ZWSP.repeat(40)}x${ZWSP.repeat(40)}`
    expect(() => feedChunked(g, `{"id":"${text}"}`)).not.toThrow()
  })

  it("trips the byte rule on a 300 KB Bash command", () => {
    const g = new ToolArgGuard({
      ...DEFAULT_TOOL_ARG_GUARD,
      ...toolArgLimitsFor("Bash"),
      tool: "Bash",
    })
    const json = JSON.stringify({ command: plainText(300 * 1024) })
    const err = thrown(() => feedChunked(g, json, 4096))
    expect(err.rule).toBe("bytes")
  })

  it("passes a 300 KB Write content with the Write limits", () => {
    const g = new ToolArgGuard({
      ...DEFAULT_TOOL_ARG_GUARD,
      ...toolArgLimitsFor("Write"),
      tool: "Write",
    })
    const json = JSON.stringify({ file_path: "/x.txt", content: plainText(300 * 1024) })
    expect(() => feedChunked(g, json, 4096)).not.toThrow()
  })

  describe("visible text passes with the Write limits", () => {
    const writeGuard = (): ToolArgGuard =>
      new ToolArgGuard({ ...DEFAULT_TOOL_ARG_GUARD, ...toolArgLimitsFor("Write"), tool: "Write" })
    const heart = String.fromCodePoint(0x2764, 0xfe0f)
    const cases: ReadonlyArray<[string, string]> = [
      ["newline + 80 spaces", `\n${" ".repeat(80)}`],
      ["4 newlines + 60 spaces", `\n\n\n\n${" ".repeat(60)}`],
      ["300 dashes", "-".repeat(300)],
      ["400 A (base64)", "A".repeat(400)],
      ["ab x 300", "ab".repeat(300)],
      ["CJK pair x 300", "漢字".repeat(300)],
      ["emoji with U+FE0F x 300", heart.repeat(300)],
    ]
    for (const [name, text] of cases) {
      it(name, () => {
        const json = JSON.stringify({ file_path: "/x.txt", content: text })
        expect(() => feedChunked(writeGuard(), json)).not.toThrow()
        expect(() => writeGuard().check(json)).not.toThrow()
      })
    }
  })

  it("Write and Edit get a larger cap; other tools keep the default", () => {
    expect(toolArgLimitsFor("Write").maxBytes).toBeGreaterThan(DEFAULT_TOOL_ARG_GUARD.maxBytes)
    expect(toolArgLimitsFor("Edit").maxBytes).toBeGreaterThan(DEFAULT_TOOL_ARG_GUARD.maxBytes)
    expect(toolArgLimitsFor("Task")).toEqual({})
  })
})
