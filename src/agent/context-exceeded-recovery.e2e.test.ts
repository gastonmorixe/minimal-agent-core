/**
 * Recovery helper + AgentCore compact integration (host-owned).
 */
import { afterEach, describe, expect, it } from "bun:test"

import type { Message } from "../llm/messages.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"
import { AgentCore } from "../sdk/agent-core.ts"
import type { AgentCoreConfig, ToolExecutor } from "../sdk/ports.ts"

import { tryRecoverContextExceeded } from "./context-exceeded-recovery.ts"

const EMPTY_EXECUTOR: ToolExecutor = {
  async execute() {
    return { content: "", isError: false }
  },
}

function minimalCore(messages: Message[]): AgentCore {
  const config: AgentCoreConfig = {
    auth: { type: "api-key", token: "t" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: EMPTY_EXECUTOR,
    sendFn: async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
      return { blocks: [], text: "", stopReason: "end_turn" }
    },
    initialMessages: messages,
  }
  return new AgentCore(config)
}

describe("recovery + AgentCore compact integration", () => {
  const prev = process.env.MINIMAL_AGENT_AUTO_COMPACT
  afterEach(() => {
    if (prev === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
    else process.env.MINIMAL_AGENT_AUTO_COMPACT = prev
  })

  it("counts inline media removed by an overflow compact, including tool images", async () => {
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png", data: "x".repeat(5000) },
    }
    const core = minimalCore([
      { role: "user", content: [image, { type: "document", source: image.source }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [image] }] },
      { role: "assistant", content: "answer" },
      { role: "user", content: "pending" },
    ])
    const stats = await core.compact({ reason: "exceeded", mode: "tail", keepTail: 1 })
    expect(stats.bytesSaved).toBeGreaterThan(14000)
  })

  it("stops if a local checkpoint only adds to the retained history", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const core = minimalCore([{ role: "user", content: "pending" }])
    const original = core.compact.bind(core)
    core.compact = async (opts) => original({ ...opts, preferRemote: false })
    const result = await tryRecoverContextExceeded(core, "context_length_exceeded")
    expect(result.shouldRetry).toBe(false)
    expect(result.retryText).toBeNull()
  })

  it("retries if a smaller checkpoint replaces a large message at the same count", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const core = minimalCore([
      { role: "user", content: "older work".repeat(1024) },
      { role: "assistant", content: "prior work" },
      { role: "user", content: "finish the remaining files" },
    ])
    const original = core.compact.bind(core)
    core.compact = async (opts) => original({ ...opts, preferRemote: false, keepTail: 2 })

    const r = await tryRecoverContextExceeded(
      core,
      "context_length_exceeded — input exceeds the context window",
    )
    expect(r.shouldRetry).toBe(true)
    expect(r.retryText).toBe("finish the remaining files")
    expect(core.history().length).toBeLessThan(4)
  })
})
