/**
 * The two compaction notices of the agent loop, and the pause of queued
 * summaries that fail:
 * - `context_cut_no_summary`: an overflow removed messages with no summary.
 * - `compaction_failed`: a queued summary failed, and the history is unchanged.
 *
 * @module sdk/compact-notices.test
 */

import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test"

import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { NetworkClient, NetworkResponse } from "../network/index.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { PendingCompact } from "./host-ports.ts"
import { QUEUED_SUMMARY_PAUSE_MS } from "./lifecycle-compact.ts"
import type { SessionPersistence } from "./ports.ts"

const MODEL = "notice-model"
const PROVIDER = "notice-prov"

let handle: ReturnType<typeof registerTestProvider>
function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  handle = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
})
afterEach(() => {
  clearAll()
  setSystemTime()
})

function hist(n = 16): Message[] {
  return Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `m${i}`,
  }))
}

interface Setup {
  /** The model takes at most this number of messages. Default: no limit. */
  fits?: number
  /** Taken before each round while it is set. */
  queued?: PendingCompact
  persistence?: SessionPersistence
  /** The first replies that arrive call a tool. */
  toolRounds?: number
  /** The summary ends with this reason. */
  summaryEnd?: "end_turn" | "max_tokens"
}

function setup(s: Setup) {
  const count = { summaries: 0, sends: 0, tools: 0 }
  const state = { ...s }
  const usage = { inputTokens: 1, outputTokens: 1 }
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async () => {
        count.summaries += 1
        return new NetworkResponse({
          status: 200,
          headers: {},
          transport: { id: "fake", protocol: "h2" },
          body: sseBodyFromEvents([
            { type: "message_start", messageId: "x", modelId: MODEL, initialUsage: usage },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "SUMMARY" },
            { type: "text_stop", index: 0 },
            { type: "message_delta", stopReason: state.summaryEnd ?? "max_tokens", usage },
            { type: "message_stop" },
          ]),
        })
      },
    },
  })
  const sendFn: TransportFn = async function* (opts) {
    count.sends += 1
    if (count.sends > 300) throw new Error("the run does not end")
    yield* []
    if (opts.messages.length > (state.fits ?? Number.POSITIVE_INFINITY)) {
      throw Object.assign(new Error("context_length_exceeded"), {
        errorClass: "recoverable",
        recovery: "compact",
        streamErrorType: "context_length_exceeded",
      })
    }
    if (count.tools < (state.toolRounds ?? 0)) {
      const id = `call_${count.tools}`
      const block = { type: "tool_use" as const, id, name: "Work", input: {} }
      return { blocks: [block], text: "", stopReason: "tool_use" }
    }
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const events: AgentEvent[] = []
  const agent = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: { type: "api-key", token: "x" },
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async () => {
        count.tools += 1
        return { content: "done", isError: false }
      },
    },
    eventSink: { emit: (e) => void events.push(e) },
    sendFn,
    networkClient,
    cacheAnchor: false,
    sessionFacts: () => ({ sid: "sid-1", cwd: "/w" }),
    ...(s.persistence ? { sessionPersistence: s.persistence } : {}),
    ports: { compactSource: { take: () => state.queued ?? null } },
  })
  for (const m of hist()) agent.messages.push(m)
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  return { agent, notices, count, state }
}

async function turn(agent: AgentCore, text = "go"): Promise<TurnResult> {
  const gen = agent.run(text)
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

const QUEUED: PendingCompact = { reason: "auto", mode: "local" }

describe("context_cut_no_summary: an overflow with no summary", () => {
  it("one notice with the real number of messages, and the turn continues", async () => {
    const { agent, notices, count } = setup({ fits: 10 })
    expect((await turn(agent)).outcome).toBe("completed")
    expect(count.sends).toBe(2)
    // Checkpoint, the last 6 messages, and the answer.
    expect(agent.messages).toHaveLength(8)
    expect(notices()).toEqual([
      {
        kind: "context_cut_no_summary",
        severity: "warn",
        keptMessages: 6,
        transcriptSaved: false,
      },
    ])
  })

  it("the number is not a fixed 6: a tool pair at the edge is dropped", async () => {
    const { agent, notices } = setup({ fits: 10 })
    // The tail of 6 starts with this result, and its call is not in the tail.
    agent.messages.splice(
      10,
      2,
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
    )
    expect((await turn(agent)).outcome).toBe("completed")
    expect(notices()).toMatchObject([{ kind: "context_cut_no_summary", keptMessages: 5 }])
  })

  it("a session with a transcript store: the notice has the session id", async () => {
    const persistence = {
      appendUser: () => "id",
      appendAssistant: () => {},
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
      appendCompact: () => {},
    } as unknown as SessionPersistence
    const { agent, notices } = setup({ fits: 10, persistence })
    await turn(agent)
    expect(notices()).toMatchObject([{ transcriptSaved: true, sessionId: "sid-1" }])
  })

  it("one long turn with 100 tool rounds and many overflows continues to its end", async () => {
    const { agent, notices, count } = setup({ fits: 20, toolRounds: 100 })
    expect((await turn(agent)).outcome).toBe("completed")
    expect(count.tools).toBe(100)
    const cuts = notices().length
    expect(cuts).toBeGreaterThan(5)
    expect(count.sends).toBe(101 + cuts)
    expect(new Set(notices().map((n) => n.kind))).toEqual(new Set(["context_cut_no_summary"]))
  }, 60_000)

  it("no notice when the remote compaction of the provider works", async () => {
    handle.adapter.compact = async () => ({
      kind: "remote",
      replacementMessages: [{ role: "user", content: "remote" }],
    })
    const { agent, notices } = setup({ fits: 10 })
    expect((await turn(agent)).outcome).toBe("completed")
    expect(notices()).toEqual([])
  })

  it("the remote compaction gives no usable item: the stub, one notice, and no summary request", async () => {
    let remotes = 0
    handle.adapter.compact = async () => {
      remotes += 1
      return { kind: "remote", replacementMessages: [] }
    }
    const { agent, notices, count } = setup({ fits: 10 })
    expect((await turn(agent, "NEW QUESTION")).outcome).toBe("completed")
    expect([remotes, count.summaries, count.sends]).toEqual([1, 0, 2])
    expect(notices()).toMatchObject([{ kind: "context_cut_no_summary", keptMessages: 6 }])
    expect(JSON.stringify(agent.messages.at(-2))).toContain("NEW QUESTION")
  })

  it("no notice for a compaction that the user asked for", async () => {
    for (const opts of [
      { mode: "tail" as const },
      { mode: "tail" as const, keepTail: 0 },
      { mode: "remote" as const },
      { reason: "exceeded" as const, mode: "tail" as const },
    ]) {
      const { agent, notices } = setup({ summaryEnd: "end_turn" })
      await agent.compact(opts)
      expect(agent.messages.length).toBeLessThan(16)
      expect(notices()).toEqual([])
    }
  })
})

describe("compaction_failed: a queued summary that fails", () => {
  it("40 turns with a queued summary: one request, one notice, history kept", async () => {
    const { agent, notices, count } = setup({ queued: QUEUED })
    for (let i = 0; i < 40; i++) {
      expect((await turn(agent, `t${i}`)).outcome).toBe("completed")
    }
    expect(count.sends).toBe(40)
    expect(count.summaries).toBe(1)
    expect(notices()).toEqual([
      {
        kind: "compaction_failed",
        severity: "warn",
        category: "incomplete_summary",
        type: "max_tokens",
      },
    ])
    expect(agent.messages.slice(0, 16)).toEqual(hist())
    expect(agent.messages).toHaveLength(16 + 80)
  }, 60_000)

  it("the pause doubles, gives no second notice, and a good summary ends it", async () => {
    let now = 1_800_000_000_000
    setSystemTime(now)
    const { agent, notices, count, state } = setup({ queued: QUEUED })
    await turn(agent)
    expect(count.summaries).toBe(1)
    setSystemTime((now += QUEUED_SUMMARY_PAUSE_MS + 1))
    await turn(agent)
    expect(count.summaries).toBe(2)
    // The second pause is longer than the first one.
    setSystemTime((now += QUEUED_SUMMARY_PAUSE_MS + 1))
    await turn(agent)
    expect(count.summaries).toBe(2)
    setSystemTime((now += QUEUED_SUMMARY_PAUSE_MS))
    state.summaryEnd = "end_turn"
    await turn(agent)
    expect(count.summaries).toBe(3)
    expect(notices()).toHaveLength(1)
    // After a good summary the count starts again: a new failure has a notice.
    state.summaryEnd = "max_tokens"
    await turn(agent)
    expect(count.summaries).toBe(4)
    expect(notices()).toHaveLength(2)
  }, 60_000)

  it("the user can still compact during the pause", async () => {
    const { agent, count } = setup({ queued: QUEUED })
    await turn(agent)
    await expect(agent.compact({ mode: "local" })).rejects.toMatchObject({
      category: "incomplete_summary",
    })
    expect(count.summaries).toBe(2)
    await agent.compact({ mode: "tail" })
    expect(agent.messages).toHaveLength(7)
  })

  it("summary fails, turns continue, the context overflows, the stub and its notice, the run continues", async () => {
    const { agent, notices, count } = setup({ queued: QUEUED, fits: 25 })
    for (let i = 0; i < 30; i++) {
      expect((await turn(agent, `t${i}`)).outcome).toBe("completed")
    }
    const kinds = notices().map((n) => n.kind)
    expect(kinds.slice(0, 2)).toEqual(["compaction_failed", "context_cut_no_summary"])
    // One notice for each cut, and each cut has one more send.
    const cuts = kinds.filter((k) => k === "context_cut_no_summary").length
    expect(cuts).toBeGreaterThan(1)
    expect(count.sends).toBe(30 + cuts)
    // A cut makes room, so a queued summary runs again: at most one for each cut.
    expect(count.summaries).toBeLessThanOrEqual(1 + cuts)
  }, 60_000)
})
