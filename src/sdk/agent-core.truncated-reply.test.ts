/**
 * A reply whose tool batch the output limit cut, through `send`. No call of it
 * goes into history: a `tool_use` with no result makes the next request invalid.
 * The path through `run` is in the plugins repo (`tests/chat-unfinished-tool-call`).
 *
 * @module sdk/agent-core.truncated-reply.test
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../../plugin-api/src/llm/canonical-events.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"

import { AgentCore } from "./agent-core.ts"

const usage = { inputTokens: 1, outputTokens: 1 }

/** One text and one tool call. `cut`: the output limit closed the call. */
async function* reply(cut: boolean): AsyncIterable<CanonicalEvent> {
  yield { type: "text_start", index: 0 }
  yield { type: "text_delta", index: 0, text: "I look." }
  yield { type: "text_stop", index: 0 }
  yield { type: "tool_use_start", index: 1, id: "call_0", name: "Probe" }
  yield { type: "tool_use_stop", index: 1, input: {}, inputSource: "default" }
  yield cut
    ? { type: "message_delta", stopReason: "max_tokens", truncatedToolBatch: true, usage }
    : { type: "message_delta", stopReason: "tool_use", usage }
  yield { type: "message_stop" }
}

function setup(cut: boolean) {
  return new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
    sendFn: () => assembleStreamedResponse(reply(cut)),
  })
}

async function drain<T>(gen: AsyncGenerator<string, T, undefined>): Promise<T> {
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  return step.value
}

describe("send", () => {
  it("a cut call is not in the history and not in the answer, and the text stays", async () => {
    const core = setup(true)
    const answer = await drain(core.send("go"))
    expect(answer).toMatchObject({ text: "I look.", stopReason: "max_tokens" })
    expect(answer.truncatedToolBatch).toBe(true)
    expect(answer.blocks).toEqual([{ type: "text", text: "I look." }])
    expect(JSON.stringify(core.history())).not.toContain("tool_use")
    expect(core.history()).toHaveLength(2)
  })

  it("a complete answer does not change", async () => {
    const core = setup(false)
    const answer = await drain(core.send("go"))
    expect(answer.blocks).toHaveLength(2)
    expect(core.history().at(-1)?.content).toEqual(answer.blocks)
  })
})
