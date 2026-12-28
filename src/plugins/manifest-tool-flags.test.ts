import { describe, expect, it } from "bun:test"

import { parseManifest } from "./manifest.ts"

/** Parse a manifest with one tool that has the extra fields `extra`. */
function parsedTool(extra: Record<string, unknown>): Record<string, unknown> {
  const tool = { name: "NotesAdd", description: "d", input_schema: { type: "object" }, ...extra }
  const raw = {
    id: "p",
    name: "P",
    version: "0.1.0",
    description: "d",
    headless: {
      tools: [
        {
          id: "t",
          trigger: { type: "tool", tool },
          handler: { type: "module", path: "./h.ts" },
          interactive: false,
        },
      ],
    },
  }
  const trigger = parseManifest(raw, "/x").tools?.[0]?.trigger
  if (trigger?.type !== "tool") throw new Error("no tool trigger")
  return { ...trigger.tool }
}

describe("tool.readOnly", () => {
  it("keeps true and false: the two values have a meaning", () => {
    expect(parsedTool({ readOnly: true }).readOnly).toBe(true)
    expect(parsedTool({ readOnly: false }).readOnly).toBe(false)
  })

  it("adds no key when the field is absent or null", () => {
    expect("readOnly" in parsedTool({})).toBe(false)
    expect("readOnly" in parsedTool({ readOnly: null })).toBe(false)
  })

  it("rejects non-boolean", () => {
    expect(() => parsedTool({ readOnly: "true" })).toThrow(/tool\.readOnly must be a boolean/)
  })
})
