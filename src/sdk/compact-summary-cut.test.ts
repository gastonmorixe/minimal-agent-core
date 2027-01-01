/**
 * The notice `summary_input_cut` of the agent loop, and the pause when a queued
 * compaction has nothing to summarize.
 *
 * @module sdk/compact-summary-cut.test
 */

import { afterEach, beforeEach, expect, it, setSystemTime } from "bun:test"

import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { PendingCompact } from "./host-ports.ts"
import { type LifecyclePort, NOOP_LIFECYCLE } from "./lifecycle.ts"
import { QUEUED_SUMMARY_PAUSE_MS } from "./lifecycle-compact.ts"

const MODEL = "cut-model"
const PROVIDER = "cut-prov"
let summaries = 0

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  summaries = 0
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* () {
    summaries += 1
    yield { type: "text_delta", index: 0, text: "SUMMARY" }
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_delta", stopReason: "end_turn", usage }
    yield { type: "message_stop" }
  }
})
afterEach(() => {
  clearAll()
  setSystemTime()
})

/** The send hook of a compaction removes each message. */
const EMPTY_INPUT: LifecyclePort = {
  ...NOOP_LIFECYCLE,
  beforeSend: async (payload) => ({
    action: "allow",
    payload: payload.compact ? { ...payload, messages: [] } : payload,
  }),
}

function setup(messages: Message[], queue: PendingCompact[], lifecycle = NOOP_LIFECYCLE) {
  const events: AgentEvent[] = []
  const sendFn: TransportFn = async function* () {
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
    lifecycle,
    cacheAnchor: false,
    initialMessages: messages,
    ports: { compactSource: { take: () => queue.shift() ?? null } },
  })
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  return { agent, notices }
}

async function turn(agent: AgentCore, text: string): Promise<string> {
  const gen = agent.run(text)
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value.outcome
  }
}

function big(count: number, size = 50_000): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `m${i}`.padEnd(size, "x"),
  }))
}

const AUTO: PendingCompact = { reason: "auto", mode: "local" }

it("a queued compaction that leaves messages out: one notice with the count, and the turn goes on", async () => {
  const { agent, notices } = setup(big(12), [AUTO])
  expect(await turn(agent, "go")).toBe("completed")
  expect(summaries).toBe(1)
  // 13 messages with "go". The tail has 7 to 12. Before it, 5 and 6 fit, and a part of 4.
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

it("a queued compaction where all fits: no notice", async () => {
  const { agent, notices } = setup(big(12, 5), [AUTO])
  await turn(agent, "go")
  expect(summaries).toBe(1)
  expect(notices()).toEqual([])
})

it("a manual compaction: the stats have the facts, and there is no event outside a run", async () => {
  const { agent, notices } = setup(big(12), [])
  const stats = await agent.compact({ reason: "manual", mode: "local" })
  expect(stats.summaryCut).toMatchObject({ omittedMessages: 3, transcriptSaved: false })
  expect(notices()).toEqual([])
})

it("40 turns with a queued compaction and no input: no request, one notice, history kept, and a pause", async () => {
  let now = 1_800_000_000_000
  setSystemTime(now)
  const queue = Array.from({ length: 42 }, () => AUTO)
  const { agent, notices } = setup(
    [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
    ],
    queue,
    EMPTY_INPUT,
  )
  for (let i = 0; i < 40; i++) expect(await turn(agent, `t${i}`)).toBe("completed")
  expect(summaries).toBe(0)
  const failed = {
    kind: "compaction_failed",
    severity: "warn",
    category: "incomplete_summary",
    type: "empty_input",
  } as const
  expect(notices()).toEqual([failed])
  expect(agent.messages).toHaveLength(82)
  // After the pause it is tried again, with no second notice.
  setSystemTime((now += QUEUED_SUMMARY_PAUSE_MS + 1))
  await turn(agent, "later")
  expect(notices()).toEqual([failed])
}, 60_000)

it("a manual compaction with no input runs at once, also in the pause of queued ones", async () => {
  const { agent } = setup([{ role: "user", content: "first" }], [AUTO], EMPTY_INPUT)
  await turn(agent, "go")
  for (let i = 0; i < 3; i++) {
    await expect(agent.compact({ mode: "local" })).rejects.toMatchObject({
      upstreamType: "empty_input",
    })
  }
  await agent.compact({ mode: "tail", keepTail: 1 })
  expect(agent.messages).toHaveLength(2)
  expect(summaries).toBe(0)
})
