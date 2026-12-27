/**
 * The input of an Anthropic server tool. The block has no canonical form, so
 * its input must not look like the arguments of a tool call of the host.
 */

import { describe, expect, it } from "bun:test"

import { type AnthropicStreamEvent, translateAnthropicStream } from "./anthropic-stream.ts"

async function* wire(first: object | undefined): AsyncIterable<AnthropicStreamEvent> {
  const input = (index: number, partial_json: string) => ({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json },
  })
  const events = [
    ...(first ? [{ type: "content_block_start", index: 0, content_block: first }] : []),
    input(0, '{"query":"x"}'),
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "call_1", name: "Demo", input: {} },
    },
    input(1, '{"n":1}'),
    { type: "content_block_stop", index: 1 },
  ]
  for (const ev of events) yield ev as AnthropicStreamEvent
}

async function toolEvents(first: object | undefined): Promise<Array<[string, number]>> {
  const out: Array<[string, number]> = []
  for await (const ev of translateAnthropicStream(wire(first))) {
    if ("index" in ev) out.push([ev.type, ev.index])
  }
  return out
}

const CALL: Array<[string, number]> = [
  ["tool_use_start", 1],
  ["tool_use_input_delta", 1],
  ["tool_use_stop", 1],
]

describe("translateAnthropicStream: tool input with no tool_use block", () => {
  it("gives no event for the input of a server tool", async () => {
    const block = { type: "server_tool_use", id: "srv_0", name: "web_search", input: {} }
    expect(await toolEvents(block)).toEqual(CALL)
  })

  it("still reports the input of a block that never started", async () => {
    expect(await toolEvents(undefined)).toEqual([["tool_use_input_delta", 0], ...CALL])
  })
})
