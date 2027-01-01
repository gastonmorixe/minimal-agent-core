/**
 * The compaction requests of a core whose provider has no usable remote
 * compaction: how many go out, and which notices the user gets. Nothing sends
 * a second summary request by itself.
 *
 * @module sdk/compact-remote-fallback.test
 */

import { afterEach, beforeEach, expect, it, setSystemTime } from "bun:test"

import type { StopReason } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { PendingCompact } from "./host-ports.ts"
import { MAX_QUEUED_SUMMARY_PAUSE_MS } from "./lifecycle-compact.ts"

const MODEL = "fallback-model"
const PROVIDER = "fallback-prov"
const count = { remote: 0, summary: 0, turns: 0 }
let summaryEnd: StopReason

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  Object.assign(count, { remote: 0, summary: 0, turns: 0 })
  summaryEnd = "end_turn"
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.compact = async () => {
    count.remote += 1
    return { kind: "remote", replacementMessages: [] }
  }
  adapter.run = async function* () {
    count.summary += 1
    yield { type: "text_delta", index: 0, text: "SUMMARY" }
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_delta", stopReason: summaryEnd, usage }
    yield { type: "message_stop" }
  }
})
afterEach(() => {
  clearAll()
  setSystemTime()
})

const REMOTE: PendingCompact = { reason: "auto", mode: "remote" }

function history(size: number, chars = 5): Message[] {
  return Array.from({ length: size }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `<m${i}>`.padEnd(chars, "x"),
  }))
}

function setup(messages: Message[], take: () => PendingCompact | null = () => null) {
  const events: AgentEvent[] = []
  const sendFn: TransportFn = async function* () {
    count.turns += 1
    yield* []
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const agent = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: { type: "api-key", token: "x" },
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    eventSink: { emit: (e) => void events.push(e) },
    sendFn,
    cacheAnchor: false,
    initialMessages: messages,
    ports: { compactSource: { take } },
  })
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  return { agent, notices }
}

async function turn(agent: AgentCore): Promise<string> {
  const gen = agent.run("go")
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value.outcome
  }
}

it("a queued remote request with a long history: one loss notice with the count", async () => {
  const queue = [REMOTE]
  const { agent, notices } = setup(history(12, 50_000), () => queue.shift() ?? null)
  expect(await turn(agent)).toBe("completed")
  await turn(agent)
  expect(count).toEqual({ remote: 1, summary: 1, turns: 2 })
  expect(notices()).toEqual([
    {
      kind: "summary_input_cut",
      severity: "warn",
      omittedMessages: 4,
      missingChars: 35_082,
      transcriptSaved: false,
    },
  ])
})

it("a manual compaction whose summary fails: two requests, then none in 40 turns", async () => {
  summaryEnd = "max_tokens"
  const { agent, notices } = setup(history(16))
  await expect(agent.compact({ reason: "manual" })).rejects.toMatchObject({
    category: "incomplete_summary",
    upstreamType: "max_tokens",
  })
  expect(count).toEqual({ remote: 1, summary: 1, turns: 0 })
  expect(agent.messages).toEqual(history(16))
  for (let i = 0; i < 40; i++) await turn(agent)
  expect(count).toEqual({ remote: 1, summary: 1, turns: 40 })
  expect(notices()).toEqual([])
}, 60_000)

it("a queued remote request in each of 40 turns: requests for one failure only, one notice", async () => {
  setSystemTime(1_800_000_000_000)
  summaryEnd = "max_tokens"
  const { agent, notices } = setup(history(16), () => REMOTE)
  for (let i = 0; i < 40; i++) expect(await turn(agent)).toBe("completed")
  expect(count).toEqual({ remote: 1, summary: 1, turns: 40 })
  expect(notices()).toMatchObject([{ kind: "compaction_failed", type: "max_tokens" }])
  expect(agent.messages.slice(0, 16)).toEqual(history(16))
}, 60_000)

it("the end of the pause sends nothing by itself", async () => {
  let now = 1_800_000_000_000
  setSystemTime(now)
  summaryEnd = "max_tokens"
  const queue = [REMOTE]
  const { agent } = setup(history(16), () => queue.shift() ?? null)
  await turn(agent)
  for (let i = 0; i < 5; i++) {
    setSystemTime((now += MAX_QUEUED_SUMMARY_PAUSE_MS + 1))
    await turn(agent)
  }
  expect(count).toEqual({ remote: 1, summary: 1, turns: 6 })
})
