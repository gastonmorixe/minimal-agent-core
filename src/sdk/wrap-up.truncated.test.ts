/**
 * The output limit cuts the final answer of a wrap-up inside a tool call. No
 * call of that answer runs, and none goes into history, the same as in a normal
 * round.
 *
 * @module sdk/wrap-up.truncated.test
 */

import { expect, it } from "bun:test"

import type { CanonicalEvent } from "../llm/canonical-events.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import type { SendOptions, TransportFn } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import { WRAP_UP_REASON, type WrapUpReason } from "./wrap-up.ts"

const REASON: WrapUpReason = { ...WRAP_UP_REASON, tools: ["Report"], text: "Report now." }

for (const [name, raw, stop] of [
  ["an open call", "{", false],
  ["a closed call with broken arguments", "{", true],
  ["an open call with valid JSON", '{"n":1}', false],
] as const) {
  it(`the output limit cuts ${name} in the final answer: nothing runs or is stored`, async () => {
    let sent = 0
    const ac = new AbortController()
    const executed: string[] = []
    const sendFn: TransportFn = async function* (opts: SendOptions) {
      if (++sent === 1) {
        ac.abort(REASON)
        throw opts.signal?.reason
      }
      async function* wire(): AsyncIterable<CanonicalEvent> {
        yield { type: "text_start", index: 0 }
        yield { type: "text_delta", index: 0, text: "Report." }
        yield { type: "text_stop", index: 0 }
        yield { type: "tool_use_start", index: 1, id: "r1", name: "Report" }
        yield { type: "tool_use_stop", index: 1, input: { n: 0 } }
        yield { type: "tool_use_start", index: 2, id: "r2", name: "Report" }
        yield { type: "tool_use_input_delta", index: 2, partialJson: raw }
        if (stop) yield { type: "tool_use_stop", index: 2 }
        const usage = { inputTokens: 1, outputTokens: 1 }
        yield { type: "message_delta", stopReason: "max_tokens", usage }
        yield { type: "message_stop" }
      }
      return yield* assembleStreamedResponse(wire())
    }
    const agent = new AgentCore({
      auth: { type: "api-key", token: "test-token" },
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [{ name: "Report", description: "d", input_schema: {} }] },
      toolExecutor: {
        execute: async (tool) => {
          executed.push(tool.name)
          return { content: "ok", isError: false }
        },
      },
      eventSink: { emit: () => {} },
      sendFn,
    })
    const gen = agent.run("go", { signal: ac.signal })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    expect(step.value.outcome).toBe("truncated")
    expect(sent).toBe(2)
    expect(executed).toEqual([])
    expect(JSON.stringify(agent.history())).not.toContain("tool_use")
    expect(JSON.stringify(agent.history())).toContain("Report.")
  })
}
