/**
 * A `schema_enforcement_failed` response is discarded: its tool calls do not
 * run and it never reaches history. The loop sends the request again, with a
 * bound of `MAX_SCHEMA_ENFORCEMENT_RETRIES` retries in a round.
 *
 * @module sdk/agent-core.schema-enforcement.test
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { RetryClock } from "../llm/transport/retry-policy.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { SessionPersistence } from "./ports.ts"

const auth: AuthResult = { type: "api-key", token: "test-token" }

const bad: StreamedResponse = {
  blocks: [
    { type: "text", text: "partial" },
    { type: "tool_use", id: "toolu_bad", name: "Bash", input: { command: "rm -rf /" } },
  ],
  text: "partial",
  stopReason: "schema_enforcement_failed",
}
const ok: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function failing(
  failures: number,
  failed: StreamedResponse = bad,
): { sendFn: TransportFn; count: () => number } {
  let n = 0
  const sendFn: TransportFn = async function* () {
    n++
    yield n <= failures ? "partial" : "done"
    return n <= failures ? failed : ok
  }
  return { sendFn, count: () => n }
}

function fakeClock(): RetryClock {
  let now = 1_000_000
  return { now: () => now, sleep: async (ms) => void (now += ms) }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe("AgentCore: schema_enforcement_failed", () => {
  it("discards the response, runs no tool, and retries once", async () => {
    const { sendFn, count } = failing(1)
    const core = await buildTestCore({
      auth,
      sendFn,
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("completed")
    expect(count()).toBe(2)
    const json = JSON.stringify(core.history())
    expect(json).not.toContain("toolu_bad")
    expect(json).not.toContain("tool_result")
    const assistants = core.history().filter((m) => m.role === "assistant")
    expect(assistants).toHaveLength(1)
    expect(JSON.stringify(assistants[0]?.content)).toContain("done")
  })

  it("after 2 retries in a round the run stops `waiting`", async () => {
    const { sendFn, count } = failing(10)
    const core = await buildTestCore({
      auth,
      sendFn,
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("waiting")
    expect(count()).toBe(3)
    expect(JSON.stringify(core.history())).not.toContain("toolu_bad")
  })

  it("emits a retry-boundary after the streamed text of a discarded response", async () => {
    const { sendFn } = failing(1)
    const events: AgentEvent[] = []
    const core = await buildTestCore({
      auth,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go", { emitDeltas: true }))
    expect(result.outcome).toBe("completed")
    const types = events.map((e) => e.type)
    const firstText = types.indexOf("text_delta")
    const boundary = types.indexOf("retry-boundary")
    expect(firstText).toBeGreaterThanOrEqual(0)
    expect(boundary).toBeGreaterThan(firstText)
    expect(types.lastIndexOf("text_delta")).toBeGreaterThan(boundary)
  })

  it("writes no assistant record for a discarded response", async () => {
    const { sendFn } = failing(1)
    const assistants: string[] = []
    const sessionPersistence: SessionPersistence = {
      appendUser: () => "id",
      appendAssistant: (content) => {
        assistants.push(JSON.stringify(content))
      },
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
    }
    const core = new AgentCore({
      auth,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      eventSink: { emit: () => {} },
      sendFn,
      sessionPersistence,
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("completed")
    expect(assistants).toHaveLength(1)
    expect(assistants[0]).toContain("done")
    expect(assistants.join("")).not.toContain("toolu_bad")
  })

  it("stopDetails.type alone also discards the response", async () => {
    const detailOnly: StreamedResponse = {
      ...bad,
      stopReason: "end_turn",
      stopDetails: { type: "schema_enforcement_failed" },
    }
    const { sendFn, count } = failing(1, detailOnly)
    const core = await buildTestCore({
      auth,
      sendFn,
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("completed")
    expect(count()).toBe(2)
    expect(JSON.stringify(core.history())).not.toContain("toolu_bad")
  })
})
