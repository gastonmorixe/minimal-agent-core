/**
 * Only a complete summary can replace the history. A summary that ends at the
 * output limit, by a refusal or a filter, with an unknown or null reason, with
 * no `message_stop`, or with no text leaves the history unchanged and throws a
 * typed error. The retries have a limit, and a full context does not loop.
 *
 * @module agent/run-compact-incomplete-summary.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { CompactSummaryStreamError } from "../errors/compact.ts"
import type { CanonicalEvent, StopReason } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { NetworkClient, NetworkResponse, type NetworkTransport } from "../network/index.ts"
import { AgentCore, type TurnResult } from "../sdk/agent-core.ts"
import { denyDecision, type LifecyclePort, NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import type { CompactStats } from "./context-compact.ts"
import { runCompact } from "./run-compact.ts"

const MODEL = "incomplete-model"
const PROVIDER = "incomplete-prov"
const CUT = "CUT-SUMMARY"

function hist(): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `u${i}` })
    messages.push({ role: "assistant", content: `a${i}` })
  }
  return messages
}

/** The events of one summary reply. `reason: undefined` sends no `message_delta`. */
function reply(
  text: string,
  reason: StopReason | null | undefined,
  opts: { stop?: boolean; extra?: CanonicalEvent[] } = {},
): CanonicalEvent[] {
  const usage = { inputTokens: 1, outputTokens: 1 }
  return [
    { type: "message_start", messageId: "msg_inc", modelId: MODEL, initialUsage: usage },
    { type: "text_start", index: 0 },
    ...(text === "" ? [] : [{ type: "text_delta" as const, index: 0, text }]),
    { type: "text_stop", index: 0 },
    ...(opts.extra ?? []),
    ...(reason === undefined
      ? []
      : [{ type: "message_delta" as const, stopReason: reason, usage }]),
    ...(opts.stop === false ? [] : [{ type: "message_stop" as const }]),
  ]
}

/** A reply that breaks after some text, with the fast retry curve. */
const BROKEN: CanonicalEvent[] = [
  ...reply(CUT, undefined, { stop: false }),
  { type: "stream_error", retryable: true, category: "api", upstreamType: "api_error" },
]

/** A network client that gives `replies` in order, then repeats the last one. */
function client(replies: Array<CanonicalEvent[] | Error>) {
  const state = { calls: 0 }
  const transport: NetworkTransport = {
    id: "fake",
    request: async () => {
      const next = replies[Math.min(state.calls, replies.length - 1)]
      state.calls += 1
      // Safety stop: a retry with no limit must fail the test, not hang it.
      if (state.calls > 40) throw new Error("too many summary requests")
      if (next === undefined) throw new Error("no reply")
      if (next instanceof Error) throw next
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        transport: { id: "fake", protocol: "h2" },
        body: sseBodyFromEvents(next),
      })
    },
  }
  return { state, networkClient: new NetworkClient({ primary: transport }) }
}

/** Run one local compaction over `replies`. */
async function compact(
  replies: Array<CanonicalEvent[] | Error>,
  lifecycle: LifecyclePort = NOOP_LIFECYCLE,
) {
  const { state, networkClient } = client(replies)
  const messages = hist()
  const before = messages.slice()
  const notes: string[] = []
  const persisted: unknown[] = []
  let stats: CompactStats | undefined
  let error: unknown
  try {
    stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle,
      messages,
      model: MODEL,
      providerId: PROVIDER,
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient,
      sleep: async () => {},
      appendNote: (n) => notes.push(n),
      appendCompact: (r) => persisted.push(r),
    })
  } catch (e) {
    error = e
  }
  return { stats, error, messages, before, notes, persisted, calls: state.calls }
}

function registerIncompleteProvider(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  registerTestProvider({
    id: PROVIDER,
    displayName: "Incomplete Prov",
    shortCode: "inp",
    models: [{ id: MODEL }],
  })
}

beforeEach(registerIncompleteProvider)
afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
})

describe("runCompact local summary: a bad end never replaces the history", () => {
  const refusal: CanonicalEvent = { type: "refusal_delta", text: "no" }
  // [name, reply, `upstreamType` of the error, requests]
  const cases: Array<[string, CanonicalEvent[], string, number]> = [
    ["max_tokens", reply(CUT, "max_tokens"), "max_tokens", 1],
    ["max_tokens, no message_stop", reply(CUT, "max_tokens", { stop: false }), "max_tokens", 1],
    ["refusal", reply(CUT, "refusal"), "refusal", 1],
    ["refusal text, then end_turn", reply(CUT, "end_turn", { extra: [refusal] }), "refusal", 1],
    ["content_filter", reply(CUT, "content_filter"), "content_filter", 1],
    [
      "context_window_exceeded",
      reply(CUT, "context_window_exceeded"),
      "context_window_exceeded",
      1,
    ],
    ["error (an unknown reason)", reply(CUT, "error"), "error", 3],
    ["tool_use", reply(CUT, "tool_use"), "tool_use", 3],
    ["pause_turn", reply(CUT, "pause_turn"), "pause_turn", 3],
    ["a null reason", reply(CUT, null), "no_stop_reason", 3],
    ["no message_delta", reply(CUT, undefined), "no_stop_reason", 3],
    ["no message_stop", reply(CUT, "end_turn", { stop: false }), "no_message_stop", 3],
    ["no end at all", reply(CUT, undefined, { stop: false }), "no_message_stop", 3],
    ["end_turn with no text", reply("", "end_turn"), "empty_summary", 3],
    ["end_turn with only spaces", reply(" \n ", "end_turn"), "empty_summary", 3],
  ]
  for (const [name, events, upstreamType, requests] of cases) {
    it(`${name}: history unchanged, typed error, ${requests} request(s)`, async () => {
      const r = await compact([events])
      expect(r.messages).toEqual(r.before)
      expect(r.persisted).toEqual([])
      expect(r.error).toBeInstanceOf(CompactSummaryStreamError)
      expect(r.error).toMatchObject({ category: "incomplete_summary", upstreamType })
      expect(r.calls).toBe(requests)
      expect(r.notes.join("\n")).toContain(`type=${upstreamType}`)
    })
  }

  for (const reason of ["end_turn", "stop_sequence"] as const) {
    it(`${reason} with text replaces the history after one request`, async () => {
      const r = await compact([reply("FULL-SUMMARY", reason)])
      expect(r.error).toBeUndefined()
      expect(r.stats?.summaryText).toBe("FULL-SUMMARY")
      expect(r.persisted).toHaveLength(1)
      expect(r.messages).toHaveLength(7)
      expect(r.calls).toBe(1)
    })
  }

  it("a good summary after a cut one replaces the history, with no cut text", async () => {
    const r = await compact([reply(CUT, null), reply("FULL-SUMMARY", "end_turn")])
    expect(r.error).toBeUndefined()
    expect(r.stats?.summaryText).toBe("FULL-SUMMARY")
    expect(JSON.stringify(r.messages)).not.toContain(CUT)
    expect(r.calls).toBe(2)
  })

  it("message.didSend goes out one time for 3 replies with a bad end", async () => {
    let sent = 0
    const r = await compact([reply(CUT, null)], {
      ...NOOP_LIFECYCLE,
      afterSend: () => {
        sent += 1
      },
    } as LifecyclePort)
    expect(r.calls).toBe(3)
    expect(sent).toBe(1)
  })

  const network = Object.assign(new Error("reset"), { streamErrorType: "network_error" })
  const permanent = Object.assign(new Error("bad request"), { errorClass: "permanent" })
  // [name, replies, requests]
  const broken: Array<[string, Array<CanonicalEvent[] | Error>, number]> = [
    ["each stream breaks after text", [BROKEN], 8],
    ["a broken stream, then network failures", [BROKEN, network], 8],
    ["a broken stream, then a permanent error", [BROKEN, permanent], 2],
    ["a null reason, then network failures", [reply(CUT, null), network], 9],
    ["network failures with no text", [network], 8],
    ["a permanent error with no text", [permanent], 1],
  ]
  for (const [name, replies, requests] of broken) {
    it(`${name}: history unchanged after ${requests} requests`, async () => {
      const r = await compact(replies)
      expect(r.messages).toEqual(r.before)
      expect(r.persisted).toEqual([])
      expect(r.error).toMatchObject({
        kind: "CompactSummaryStreamError",
        category: "request_failed",
      })
      expect(r.calls).toBe(requests)
    })
  }
})

describe("AgentCore: a cut summary in a session with a full context", () => {
  async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
    for (;;) {
      const step = await gen.next()
      if (step.done) return step.value
    }
  }

  /** A core with an automatic local compaction queued before each round. */
  function core(
    sendFn: TransportFn,
    lifecycle: LifecyclePort = NOOP_LIFECYCLE,
    summary: CanonicalEvent[] = reply(CUT, "max_tokens"),
  ) {
    const { state, networkClient } = client([summary])
    const warnings: LogEvent[] = []
    const diagnostics = createDiagnostics({
      emit: (e) => {
        if (e.source === "compact.pending_failed") warnings.push(e)
      },
    })
    const agent = new AgentCore({
      syntheticTextResolver: COMPACT_TEST_TEXT,
      auth: { type: "api-key", token: "test-token" },
      model: MODEL,
      providerId: PROVIDER,
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "", isError: false }) },
      eventSink: { emit: () => {} },
      sendFn,
      networkClient,
      cacheAnchor: false,
      diagnostics,
      lifecycle,
      ports: { compactSource: { take: () => ({ reason: "auto", mode: "local" }) } },
    })
    for (const m of hist()) agent.messages.push(m)
    return { agent, warnings, summaries: state }
  }

  /** A send that fails with a context overflow above `fits` messages. */
  function overflow(counter: { sends: number }, fits = 0): TransportFn {
    return async function* (opts) {
      counter.sends += 1
      if (counter.sends > 40) throw new Error("the turn does not end")
      yield* []
      if (opts.messages.length <= fits) {
        return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
      }
      throw Object.assign(new Error("context_length_exceeded"), {
        errorClass: "recoverable",
        recovery: "compact",
        streamErrorType: "context_length_exceeded",
      })
    }
  }

  it("an automatic compaction that fails keeps the history and names the reason", async () => {
    const seen: Message[][] = []
    const { agent, warnings } = core(async function* (opts) {
      seen.push(opts.messages.slice() as Message[])
      yield "done"
      return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(seen[0]?.slice(0, 16)).toEqual(hist())
    expect(agent.messages.slice(0, 16)).toEqual(hist())
    expect(warnings.map((w) => w.structuredData)).toEqual([
      {
        mode: "local",
        errorKind: "CompactSummaryStreamError",
        category: "incomplete_summary",
        type: "max_tokens",
      },
    ])
  })

  it("compaction fails, overflow, compaction, overflow: the turn ends", async () => {
    const counter = { sends: 0 }
    const { agent, summaries } = core(overflow(counter))
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("waiting")
    // One send, one recovery compaction, one more send. Then the turn stops.
    expect(counter.sends).toBe(2)
    expect(summaries.calls).toBe(1)
    // The next overflow keeps the same checkpoint and tail. No resend
    // is useful when neither message count nor payload size decreased.
    expect((await drain(agent.run("again"))).outcome).toBe("waiting")
    expect(counter.sends).toBe(3)
    expect(summaries.calls).toBe(2)
  }, 60_000)

  it("each summary stream breaks: the recovery stub is the way out, the turn completes", async () => {
    // No jitter: the backoff of the 8 attempts is 0 ms.
    const random = spyOn(Math, "random").mockReturnValue(0)
    try {
      const counter = { sends: 0 }
      const { agent, warnings, summaries } = core(overflow(counter, 10), NOOP_LIFECYCLE, BROKEN)
      const result = await drain(agent.run("go"))
      expect(result.outcome).toBe("completed")
      expect(counter.sends).toBe(2)
      expect(summaries.calls).toBe(8)
      expect(warnings[0]?.structuredData).toMatchObject({ category: "request_failed" })
      expect(JSON.stringify(agent.messages)).not.toContain(CUT)
    } finally {
      random.mockRestore()
    }
  }, 60_000)

  it("after a cut summary, the user can compact with mode tail", async () => {
    const { agent } = core(overflow({ sends: 0 }))
    await expect(agent.compact({ mode: "local" })).rejects.toBeInstanceOf(CompactSummaryStreamError)
    expect(agent.messages).toEqual(hist())
    const stats = await agent.compact({ mode: "tail" })
    expect(stats.messagesAfter).toBe(7)
    expect(agent.messages).toHaveLength(7)
    // Also when one of the last messages is too large: keep none of them.
    await agent.compact({ mode: "tail", keepTail: 0 })
    expect(agent.messages).toHaveLength(1)
  })

  it("the recovery compaction fails too: one send, the turn ends, history unchanged", async () => {
    const counter = { sends: 0 }
    const { agent, summaries } = core(overflow(counter), {
      ...NOOP_LIFECYCLE,
      beforeCompact: async (p) => (p.reason === "exceeded" ? denyDecision("no") : undefined),
    } as LifecyclePort)
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("waiting")
    expect(counter.sends).toBe(1)
    expect(summaries.calls).toBe(1)
    expect(agent.messages.slice(0, 16)).toEqual(hist())
  }, 60_000)
})
