/**
 * The `loop` rule of the tool-argument guard: string values only, each unit
 * size and chunk size, and no rule for `Write` and `Edit`.
 *
 * @module llm/codec/tool-arg-guard.loop.test
 */

import { describe, expect, it } from "bun:test"

import {
  createToolArgGuard,
  type GuardTrip,
  MAX_TOOL_ARG_LOOP_CHARS,
  toolArgLimitsFor,
  toolArgsRunawayError,
} from "./tool-arg-guard.ts"

const MAX = MAX_TOOL_ARG_LOOP_CHARS
const EMOJI = String.fromCodePoint(0x1f600)

/** The trip of `json` for `tool`, with the limits of core. */
function scan(tool: string, json: string, size = 4096): GuardTrip | null {
  const guard = createToolArgGuard({ tool, ...toolArgLimitsFor(tool) })
  for (let i = 0; i < json.length; i += size) guard.push(json.slice(i, i + size))
  return guard.trip
}

/** `unit` repeated to exactly `n` code points. */
function loopOf(unit: string, n: number): string {
  const cps = Array.from(unit)
  return Array.from({ length: n }, (_, i) => cps[i % cps.length]).join("")
}

const unit64 = Array.from({ length: 64 }, (_, i) => String.fromCharCode(0x30 + i)).join("")

describe("tool-argument loop rule", () => {
  for (const unit of ["a", "ab", "a\nb ", unit64, EMOJI, `${EMOJI}x`, " ", "\n  "]) {
    for (const size of [1, 7, 4096]) {
      it(`unit ${JSON.stringify(unit).slice(0, 12)}, chunks of ${size}: at the limit, not one below`, () => {
        const args = (n: number) => JSON.stringify({ id: "1a", command: loopOf(unit, n) })
        expect(scan("Bash", args(MAX - 1), size)).toBeNull()
        const trip = scan("Bash", args(MAX), size)
        expect(trip).toMatchObject({ rule: "loop", field: "command", repeated: MAX })
        expect(trip?.unit).toBe(Array.from(unit).length)
      })
    }
  }

  describe("file content in tools that core does not know", () => {
    const heredoc = (body: string) => `cat > /x.txt <<'EOF'\n${body}\nEOF`
    const calls: ReadonlyArray<[string, string, (body: string) => unknown]> = [
      ["Bash", "command", (b) => ({ command: heredoc(b) })],
      ["mcp__filesystem__write_file", "content", (b) => ({ path: "/x.txt", content: b })],
      ["SubAgentsReportResult", "summary", (b) => ({ summary: `Result:\n${b}\nend` })],
      ["Task", "id", (b) => ({ action: "start", id: b })],
    ]
    for (const [tool, field, input] of calls) {
      it(`${tool}.${field}: passes 8,192 and 32,767 equal characters, trips at 32,768`, () => {
        for (const size of [1, 7, 4096]) {
          expect(scan(tool, JSON.stringify(input("=".repeat(8192))), size)).toBeNull()
          expect(scan(tool, JSON.stringify(input("=".repeat(32_767))), size)).toBeNull()
          const trip = scan(tool, JSON.stringify(input("=".repeat(32_768))), size)
          expect(trip).toMatchObject({ tool, field, rule: "loop", unit: 1, repeated: 32_768 })
        }
      })
    }
  })

  it("decodes escapes first: \\u0061 is a", () => {
    expect(scan("Bash", `{"command":"${"\\u0061a".repeat(MAX / 2)}"}`, 5)?.unit).toBe(1)
  })

  it("does not join two strings", () => {
    const half = "a".repeat(MAX - 1)
    expect(scan("Task", JSON.stringify({ order: [half, half] }))).toBeNull()
  })

  it("passes a table separator of 2,000 characters and base64 with 4,000 A", () => {
    const body = `|${"-".repeat(2000)}|\niVBORw0KGgo${"A".repeat(4000)}5CYII=`
    expect(scan("Bash", JSON.stringify({ command: body }))).toBeNull()
  })

  it("Write and Edit pass 100,000 equal characters", () => {
    const text = "=".repeat(100_000)
    for (const size of [1, 7, 4096]) {
      expect(scan("Write", JSON.stringify({ file_path: "/x", content: text }), size)).toBeNull()
      expect(scan("Edit", JSON.stringify({ file_path: "/x", new_string: text }), size)).toBeNull()
    }
    expect(scan("Bash", JSON.stringify({ command: text }))?.rule).toBe("loop")
  })

  it("the error has counts and labels, and no raw text", () => {
    const trip = scan("Bash", JSON.stringify({ command: loopOf("SECRET", MAX) }))
    const err = toolArgsRunawayError(trip as GuardTrip)
    expect(err.message).toContain(`${MAX} characters in a row that repeat a unit of 6`)
    expect(err.message).toContain("U+0053 U+0045")
    expect(err.message).not.toContain("SECRET")
    expect(err.streamErrorType).toBe("tool_args_runaway")
  })
})
