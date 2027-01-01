/**
 * How many summary requests go out when each summary fails. The first automatic
 * round has all its tries (8). Each later one has 1, until a compaction gives a
 * summary or the user compacts. The pauses between the rounds do not change.
 *
 * The clock is fake: each timer fires at once and moves the clock.
 *
 * @module sdk/compact-repeat.test
 */

import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test"

import type { CanonicalEvent, StopReason } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore } from "./agent-core.ts"
import type { PendingCompact } from "./host-ports.ts"
import { NOOP_LIFECYCLE } from "./lifecycle.ts"

const MODEL = "repeat-model"
const PROVIDER = "repeat-prov"
const MINUTE = 60_000
const START = 1_800_000_000_000
const DAY_TURNS = 24 * 60

type Server = "cut" | "503" | "good" | "quota" | StopReason

let now = START
let server: Server
let requests = 0
let adapter: ReturnType<typeof registerTestProvider>["adapter"]
const realSetTimeout = globalThis.setTimeout

function moveTo(time: number): void {
  now = Math.max(now, time)
  setSystemTime(now)
}

async function* summary(): AsyncGenerator<CanonicalEvent> {
  requests += 1
  if (server === "503") {
    const facts = { errorClass: "transient", streamErrorType: "api_error" }
    throw Object.assign(new Error("HTTP 503"), facts)
  }
  if (server === "quota") {
    server = "503"
    const facts = { errorClass: "recoverable", recovery: "wait_for_quota" }
    throw Object.assign(new Error("quota"), { ...facts, resetAt: now + 2 * 60 * MINUTE })
  }
  yield { type: "text_delta", index: 0, text: "SUMMARY" }
  if (server === "cut") {
    const upstreamType = "stream_closed_without_terminal"
    yield { type: "stream_error", retryable: true, category: "api", upstreamType }
    return
  }
  const usage = { inputTokens: 1, outputTokens: 1 }
  yield { type: "message_delta", stopReason: server === "good" ? "end_turn" : server, usage }
  yield { type: "message_stop" }
}

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  now = START
  setSystemTime(now)
  requests = 0
  adapter = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] }).adapter
  adapter.run = summary
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    moveTo(now + ms)
    return realSetTimeout(fn, 0)
  }) as typeof setTimeout
})
afterEach(() => {
  globalThis.setTimeout = realSetTimeout
  clearAll()
  setSystemTime()
})

interface Setup {
  /** The request in the queue before each round. Default: one from the harness. */
  ask?: PendingCompact
  /** The model takes at most this number of messages. */
  fits?: number
  /** The number of tool rounds of a turn. Each one takes a minute. */
  toolRounds?: number
}

function setup(first: Server, s: Setup = {}) {
  server = first
  const state = {
    ask: (s.ask ?? { reason: "auto", mode: "local" }) as PendingCompact | null,
    /** The send policy denies each summary request. */
    deny: false,
  }
  const notices: string[] = []
  let calls = 0
  const sendFn: TransportFn = async function* (opts) {
    yield* []
    if (opts.messages.length > (s.fits ?? Number.POSITIVE_INFINITY)) {
      const facts = { errorClass: "recoverable", recovery: "compact" }
      throw Object.assign(new Error("context_length_exceeded"), facts)
    }
    if (calls < (s.toolRounds ?? 0)) {
      calls += 1
      moveTo(START + calls * MINUTE)
      const block = { type: "tool_use" as const, id: `c${calls}`, name: "Work", input: {} }
      return { blocks: [block], text: "", stopReason: "tool_use" }
    }
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const history: Message[] = Array.from({ length: 16 }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `m${i}`,
  }))
  const agent = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: { type: "api-key", token: "x" },
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "done", isError: false }) },
    eventSink: { emit: (e) => void (e.type === "notice" && notices.push(e.notice.kind)) },
    sendFn,
    cacheAnchor: false,
    initialMessages: history,
    lifecycle: {
      ...NOOP_LIFECYCLE,
      // Only a summary request has a system prompt here.
      beforeSend: async (payload) =>
        state.deny && payload.system
          ? { action: "deny", reason: "policy" }
          : { action: "allow", payload },
    },
    ports: { compactSource: { take: () => state.ask } },
  })
  const turn = async () => {
    const gen = agent.run("go")
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    expect(step.value.outcome).toBe("completed")
  }
  /** One turn after the longest pause. Gives the number of summary requests. */
  const laterRound = async () => {
    moveTo(now + 61 * MINUTE)
    const before = requests
    await turn()
    return requests - before
  }
  return { agent, notices, state, turn, laterRound }
}

describe("24 hours, one turn each minute, and each summary fails", () => {
  for (const [fault, why] of [
    // 8 is more than in release 0.1.4: there a cut made 2 requests and lost the history.
    ["cut", "8 + 26 later rounds"],
    // 8 is the same as in release 0.1.4, but there each turn made 8 and lost the history.
    ["503", "8 + 26 later rounds"],
  ] as const) {
    it(`${fault}: 34 requests (${why}), one notice, history kept`, async () => {
      const { agent, notices, turn } = setup(fault)
      for (let i = 0; i < DAY_TURNS; i++) {
        moveTo(START + i * MINUTE)
        await turn()
        if (i === 0) expect(requests).toBe(8)
      }
      expect(requests).toBe(34)
      expect(notices).toEqual(["compaction_failed"])
      expect(agent.messages).toHaveLength(16 + 2 * DAY_TURNS)
    }, 60_000)
  }

  it("one run with 1440 tool rounds: also 34", async () => {
    const { notices, turn } = setup("cut", { toolRounds: DAY_TURNS })
    await turn()
    // 8 is more than in release 0.1.4: there a cut made 2 requests and lost the history.
    expect(requests).toBe(34)
    expect(notices).toEqual(["compaction_failed"])
  }, 60_000)
})

describe("the tries of a later automatic round", () => {
  it("a tool call of the model is an automatic round, also with the reason manual", async () => {
    const { turn, laterRound } = setup("cut", { ask: { reason: "manual", mode: "local" } })
    await turn()
    // 8 is more than in release 0.1.4: there a cut made 2 requests and lost the history.
    expect(requests).toBe(8)
    expect(await laterRound()).toBe(1)
  })

  it("a bad end that is sent again has 3 tries in the first round, then 1", async () => {
    const { turn, laterRound } = setup("tool_use")
    await turn()
    expect(requests).toBe(3)
    expect(await laterRound()).toBe(1)
  })

  it("a good summary clears the record: the next failed round has 8 again", async () => {
    const { turn, laterRound } = setup("503")
    await turn()
    expect(await laterRound()).toBe(1)
    server = "good"
    expect(await laterRound()).toBe(1)
    server = "503"
    // 8 is the same as in release 0.1.4, but there the history was lost.
    expect(await laterRound()).toBe(8)
  })

  it("a quota wait does not count: the round sends again after the reset, one time", async () => {
    const { turn, laterRound } = setup("503")
    await turn()
    server = "quota"
    const before = now
    expect(await laterRound()).toBe(2)
    expect(now - before).toBeGreaterThan(3 * 60 * MINUTE)
  })

  it("the stub after an overflow is no summary: later rounds keep 1 try", async () => {
    const { notices, turn } = setup("cut", { fits: 25 })
    for (let i = 0; i < 60; i++) {
      moveTo(now + MINUTE)
      await turn()
    }
    const cuts = notices.filter((kind) => kind === "context_cut_no_summary").length
    const failed = notices.filter((kind) => kind === "compaction_failed").length
    // The cuts and the notices are the same as with no limit: each cut ends the pause.
    expect([cuts, failed]).toEqual([6, 7])
    // 8 + 12 later rounds. With 8 tries in each round, this was 104.
    expect(requests).toBe(20)
  })
})

describe("an automatic compaction with no summary ends the pause, but keeps the limit of 1", () => {
  /** One turn each minute. `tail` tells in which turns the model asks for a `tail`. */
  async function minutes(count: number, tail: (i: number) => boolean) {
    const s = setup("503")
    for (let i = 0; i < count; i++) {
      moveTo(START + i * MINUTE)
      s.state.ask = { reason: "auto", mode: tail(i) ? "tail" : "local" }
      await s.turn()
    }
    return s.notices
  }

  it("one tail each hour for 24 hours: 103 requests", async () => {
    const notices = await minutes(DAY_TURNS, (i) => i % 60 === 59)
    // 8 + 3 in the first hour, then 4 in each hour. With 8 tries after each tail, this was 264.
    expect(requests).toBe(103)
    // The same as before: each tail ends the pause, and the next failure tells the user.
    expect(notices).toEqual(Array(24).fill("compaction_failed"))
  }, 60_000)

  it("local and tail in turn for 2 hours: 67 requests", async () => {
    const notices = await minutes(120, (i) => i % 2 === 1)
    // 8 + 59. With 8 tries after each tail, this was 480.
    expect(requests).toBe(67)
    expect(notices).toEqual(Array(60).fill("compaction_failed"))
  })

  it("the stub after a send deny: no request, and the next failed round has 1", async () => {
    const { agent, state, turn, laterRound } = setup("503")
    await turn()
    expect(requests).toBe(8)
    state.deny = true
    expect(await laterRound()).toBe(0)
    expect(agent.messages.length).toBeLessThan(16)
    state.deny = false
    expect(await laterRound()).toBe(1)
  })

  it("an overflow that got a remote summary clears the record: 8 again", async () => {
    const { agent, notices, turn, laterRound } = setup("503", { fits: 17 })
    let remotes = 0
    adapter.compact = async () => {
      remotes += 1
      return { kind: "remote", replacementMessages: [{ role: "user", content: "REMOTE" }] }
    }
    await turn()
    expect([requests, remotes]).toEqual([8, 0])
    // In the pause: no summary request, then the overflow and its remote summary.
    await turn()
    expect([requests, remotes]).toEqual([8, 1])
    expect(JSON.stringify(agent.messages[0])).toContain("REMOTE")
    expect(await laterRound()).toBe(8)
    expect(notices).toEqual(["compaction_failed", "compaction_failed"])
  })
})

describe("the user compacts in the pause", () => {
  it("8 tries, and the next automatic round has 8 again, with its notice", async () => {
    const { agent, notices, turn, laterRound } = setup("503")
    await turn()
    expect(await laterRound()).toBe(1)
    const before = requests
    await expect(agent.compact({ reason: "manual", mode: "local" })).rejects.toMatchObject({
      category: "request_failed",
    })
    // 8 is the same as in release 0.1.4, but there the history was lost.
    expect(requests - before).toBe(8)
    await turn()
    expect(requests - before).toBe(16)
    expect(notices).toEqual(["compaction_failed", "compaction_failed"])
    expect(await laterRound()).toBe(1)
  })

  it("a call with no reason is manual: also a tail gives the 8 tries back", async () => {
    const { agent, turn, laterRound } = setup("503")
    await turn()
    expect(await laterRound()).toBe(1)
    await agent.compact({ mode: "tail" })
    expect(await laterRound()).toBe(8)
  })

  it("an abort ends it after one request, and the history stays", async () => {
    const { agent, turn } = setup("503")
    await turn()
    const before = { requests, messages: agent.messages.slice() }
    globalThis.setTimeout = realSetTimeout
    const pending = agent.compact({ reason: "manual", mode: "local" })
    while (requests === before.requests) await Bun.sleep(1)
    expect(agent.abortCompact()).toBe(true)
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(requests - before.requests).toBe(1)
    expect(agent.messages).toEqual(before.messages)
  })
})
