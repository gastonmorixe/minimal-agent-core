import { describe, expect, it } from "bun:test"

import { sendOptionsToCanonical } from "../llm/codec/request-codec.ts"
import type { SendOptions } from "../llm/transport/types.ts"

import { advertisedToolSchemas } from "./agent-core-round.ts"
import type { ToolDefinition, ToolRegistry } from "./ports.ts"

const PATTERN = "^#?(?:[1-9][0-9]*)(?:[a-z]+)?$"

function registry(tools: ToolDefinition[]): ToolRegistry {
  return { list: () => tools }
}

describe("advertisedToolSchemas strips x-ma- keywords (U2)", () => {
  const task: ToolDefinition = {
    name: "Task",
    description: "tasks",
    input_schema: {
      type: "object",
      properties: {
        id: { type: ["string", "integer"], pattern: PATTERN, "x-ma-repair": "identifier" },
        parent: { type: "string", pattern: PATTERN, "x-ma-repair": "identifier" },
      },
    },
  }

  it("sends no x-ma- key and keeps `pattern`", () => {
    const [out] = advertisedToolSchemas(registry([task]), null, null)
    const json = JSON.stringify(out)
    expect(json).not.toContain("x-ma-")
    const props = out?.input_schema.properties as Record<string, Record<string, unknown>>
    expect(props.id?.pattern).toBe(PATTERN)
    expect(props.parent?.pattern).toBe(PATTERN)
    expect(props.id?.type).toEqual(["string", "integer"])
  })

  it("the canonical request that every adapter gets has `pattern` and no x- key", () => {
    const tools = advertisedToolSchemas(registry([task]), null, null)
    const req = sendOptionsToCanonical({
      model: "m",
      messages: [],
      tools,
    } as unknown as SendOptions)
    const schema = req.tools?.[0]?.inputSchema as Record<string, unknown>
    expect(JSON.stringify(schema)).not.toMatch(/"x-/)
    expect(JSON.stringify(schema)).toContain(JSON.stringify(PATTERN))
  })

  it("does not change the registry schema (history of the tool list)", () => {
    advertisedToolSchemas(registry([task]), null, null)
    expect(JSON.stringify(task.input_schema)).toContain("x-ma-repair")
  })

  it("keeps the same schema object for a tool with no x-ma- key", () => {
    const plain: ToolDefinition = { name: "Read", input_schema: { type: "object" } }
    const [out] = advertisedToolSchemas(registry([plain]), null, null)
    expect(out?.input_schema).toBe(plain.input_schema)
  })
})
