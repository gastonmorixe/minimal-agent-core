/**
 * What the summary model gets. The input has a limit, and the summary replaces
 * the history, so nothing can go missing with no sign:
 * - no text to send: no request, a typed error, and the history stays.
 * - messages that do not fit: they are counted, but not when the kept tail has them.
 *   The messages outside the tail get the room first.
 * - a send hook that adds or removes messages does not make the count false.
 * - a message that fits only in part: its start, a mark, and its end.
 *
 * @module agent/run-compact-summary-input.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { CompactSummaryStreamError } from "../errors/compact.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import { type LifecyclePort, NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { agentCompact } from "./agent-compact-methods.ts"
import { flattenHistoryForSummary } from "./context-compact.ts"
import { runCompact } from "./run-compact.ts"

const MODEL = "input-model"
const PROVIDER = "input-prov"
const LIMIT = 120_000

/** The user text of each summary request. */
let requests: string[] = []

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  requests = []
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* (req) {
    requests.push(JSON.stringify(req.messages[0]?.content))
    yield { type: "text_delta", index: 0, text: "SUMMARY" }
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_delta", stopReason: "end_turn", usage }
    yield { type: "message_stop" }
  }
})
afterEach(clearAll)

/** `count` messages of `size` characters. Each one has its own start and end. */
function history(count: number, size: number): Message[] {
  return Array.from({ length: count }, (_, i) => {
    const [start, end] = [`<s${i}>`, `<e${i}>`]
    return {
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: start + "x".repeat(size - start.length - end.length) + end,
    }
  })
}

interface Opts {
  keepTail?: number
  lifecycle?: LifecyclePort
  transcriptPath?: string
}

async function compact(messages: Message[], opts: Opts = {}) {
  const before = messages.slice()
  const persisted: unknown[] = []
  const run = runCompact({
    text: COMPACT_TEST_TEXT,
    lifecycle: NOOP_LIFECYCLE,
    messages,
    model: MODEL,
    providerId: PROVIDER,
    auth: { type: "api-key", token: "x" },
    reason: "manual",
    mode: "local",
    sleep: async () => {},
    appendCompact: (r) => persisted.push(r),
    ...opts,
  })
  const [stats, error] = await run.then(
    (s) => [s, undefined] as const,
    (e: unknown) => [undefined, e] as const,
  )
  return { stats, error, before, persisted, checkpoint: JSON.stringify(messages[0]?.content) }
}

/** The numbers of the messages whose end mark is in the text of request 0. */
function sentEnds(): number[] {
  return Array.from(sentText().matchAll(/<e(\d+)>/g), (m) => Number(m[1]))
}

/** A send hook that changes the list of messages. */
function sendHook(change: (messages: Message[]) => Message[]): LifecyclePort {
  return {
    ...NOOP_LIFECYCLE,
    beforeSend: async (payload) => ({
      action: "allow",
      payload: { ...payload, messages: change(payload.messages as Message[]) },
    }),
  }
}

/** The text of request 0, with no JSON escapes. */
function sentText(): string {
  const blocks = JSON.parse(requests[0] ?? "[]") as Array<{ text: string }>
  return blocks.map((b) => b.text).join("")
}

describe("nothing to summarize", () => {
  const blank: Message[] = [
    { role: "user", content: "  " },
    { role: "assistant", content: [] },
    { role: "user", content: [{ type: "text", text: "\n" }] },
  ]
  const removesAll: LifecyclePort = {
    ...NOOP_LIFECYCLE,
    beforeSend: async (payload) => ({ action: "allow", payload: { ...payload, messages: [] } }),
  }

  for (const [name, messages, lifecycle] of [
    ["only blank messages", blank, NOOP_LIFECYCLE],
    ["a send hook removes each message", history(8, 100), removesAll],
  ] as const) {
    it(`${name}: no request, a typed error, and the history stays`, async () => {
      const live = messages.slice()
      const r = await compact(live, { lifecycle })
      expect(requests).toEqual([])
      expect(r.error).toBeInstanceOf(CompactSummaryStreamError)
      expect(r.error).toMatchObject({
        category: "incomplete_summary",
        upstreamType: "empty_input",
        retryable: false,
      })
      expect(live).toEqual(r.before)
      expect(r.persisted).toEqual([])
    })
  }
})

describe("a message that fits only in part", () => {
  it("the newest message alone is too large: its start, a mark with the number, its end", async () => {
    const r = await compact(history(1, 300_000), { keepTail: 0 })
    const text = sentText()
    expect(text.length).toBeLessThanOrEqual(LIMIT)
    expect(text.length).toBeGreaterThan(LIMIT - 200)
    expect(text).toContain("<s0>")
    expect(text).toContain("<e0>")
    const missing = Number(/(\d+) characters/.exec(text)?.[1])
    // Each character of the message is in the text or in the number.
    expect(text.match(/x/g)?.length).toBe(300_000 - 8 - missing)
    expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 0, missingChars: missing })
  })

  it("the kept tail has the whole message: the mark is in the text, and nothing is lost", async () => {
    const r = await compact(history(1, 300_000))
    expect(sentText()).toContain("characters")
    expect(r.stats?.summaryCut).toBeUndefined()
    expect(r.checkpoint).not.toContain("missingChars")
  })

  it("does not split a surrogate pair at any offset", async () => {
    for (const lead of ["", "a", "ab", "abc"]) {
      for (const tail of ["", "z"]) {
        requests = []
        await compact([{ role: "user", content: lead + "😀".repeat(100_000) + tail }])
        expect(sentText()).toContain("😀")
        expect(sentText().isWellFormed()).toBe(true)
        expect(sentText().length).toBeLessThanOrEqual(LIMIT)
      }
    }
  })
})

describe("older messages that do not fit", () => {
  it("counts each message that is in neither the text nor the tail", async () => {
    const r = await compact(history(20, 20_000), { keepTail: 2 })
    const text = sentText()
    const whole = Array.from({ length: 20 }, (_, i) => i).filter((i) => text.includes(`<e${i}>`))
    // The tail (18, 19) has a small part of each. Before it: 5 whole messages, and a part of 12.
    expect(whole).toEqual([12, 13, 14, 15, 16, 17, 18, 19])
    const missing = Number(/(\d+) characters/.exec(text)?.[1])
    expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 12, missingChars: missing })
    expect(text.length).toBeLessThanOrEqual(LIMIT)
  })

  it("a message in the kept tail is not lost, also when the text does not have it", async () => {
    // The tail has 20 to 59, and the text has a part of the 30 newest of them only.
    const r = await compact([...history(20, 20_000), ...history(60, 2_000).slice(20)], {
      keepTail: 40,
    })
    const kept = Array.from({ length: 30 }, (_, i) => 30 + i)
    expect(sentEnds()).toEqual([15, 16, 17, 18, 19, ...kept])
    expect(sentText().length).toBeLessThanOrEqual(LIMIT)
    expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 15 })
  })

  it("a tool result that the tail drops with its call is counted", async () => {
    const messages = history(8, 55_000)
    // Message 2 is the first of the tail, and its call is not in the tail.
    messages[1] = {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }],
    }
    messages[2] = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }],
    }
    const r = await compact(messages, {
      lifecycle: sendHook((all) => all.filter((_, i) => i !== 2)),
    })
    expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 1, missingChars: 0 })
  })

  it("the checkpoint gets the facts, and the path only when there is a file", async () => {
    const saved = await compact(history(12, 55_000), { transcriptPath: "/s/a.jsonl" })
    expect(saved.checkpoint).toContain(String.raw`\"omittedMessages\":3`)
    expect(saved.checkpoint).toContain(String.raw`\"transcriptPath\":\"/s/a.jsonl\"`)
    const memory = await compact(history(12, 55_000))
    expect(memory.checkpoint).toContain(String.raw`\"omittedMessages\":3`)
    expect(memory.checkpoint).not.toContain("transcriptPath")
  })

  it("agentCompact: the checkpoint gets the path of the store", async () => {
    const run = async (path?: string) => {
      const messages = history(12, 55_000)
      const store = path === undefined ? null : ({ path, appendCompact: () => {} } as never)
      const auth = { type: "api-key", token: "x" } as const
      const base = { model: MODEL, providerId: PROVIDER, auth, text: COMPACT_TEST_TEXT }
      await agentCompact({ ...base, messages, store, appendNote: () => {} }, { mode: "local" })
      return JSON.stringify(messages[0]?.content)
    }
    expect(await run("/s/old.jsonl")).toContain(String.raw`\"transcriptPath\":\"/s/old.jsonl\"`)
    expect(await run()).not.toContain("transcriptPath")
  })

  it("all fits: the text and the facts are the same as before", async () => {
    const r = await compact(history(4, 10), { transcriptPath: "/s/a.jsonl" })
    expect(sentText()).toBe(
      "USER:\n<s0>xx<e0>\n\nASSISTANT:\n<s1>xx<e1>\n\nUSER:\n<s2>xx<e2>\n\nASSISTANT:\n<s3>xx<e3>\n\n",
    )
    expect(r.stats).not.toHaveProperty("summaryCut")
    expect(r.checkpoint).toContain(String.raw`compact.local_checkpoint {\"summary\":\"SUMMARY\"}`)
  })
})

describe("the messages outside the kept tail get the room first", () => {
  it("a huge newest message in the tail does not push out the small ones", async () => {
    const messages = history(20, 500)
    messages[19] = { role: "assistant", content: `<s19>${"x".repeat(300_000)}<e19>` }
    const r = await compact(messages)
    expect(sentEnds()).toEqual(Array.from({ length: 20 }, (_, i) => i))
    expect(r.stats?.summaryCut).toBeUndefined()
    // The room that is left goes to the huge one.
    expect(sentText().length).toBeGreaterThan(LIMIT - 200)
    expect(sentText().length).toBeLessThanOrEqual(LIMIT)
  })

  it("the tail has all messages: the newest are whole, as many as fit", async () => {
    const r = await compact(history(8, 55_000), { keepTail: 100 })
    expect(sentEnds()).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(sentText()).toContain(history(8, 55_000)[7]?.content as string)
    expect(sentText().length).toBeGreaterThan(LIMIT - 200)
    expect(sentText().length).toBeLessThanOrEqual(LIMIT)
    expect(r.stats?.summaryCut).toBeUndefined()
  })
})

describe("the exact limits of the text", () => {
  /** A message whose piece in the text has `size` characters ("USER:", 2 line ends, 1 more). */
  const piece = (size: number, char: string): Message => ({
    role: "user",
    content: char.repeat(size - 8),
  })

  it("a message that fills the room exactly is whole", () => {
    const old = piece(5_000, "a")
    const r = flattenHistoryForSummary([old, piece(4_000, "b"), piece(6_000, "c")], 10_000)
    expect(r).toMatchObject({ omittedMessages: 1, missingChars: 0 })
    expect(r.text).toHaveLength(10_000)
    expect(r.text).not.toContain("missing")
  })

  it("all messages fill the limit exactly: also the blank one is in the text", () => {
    const r = flattenHistoryForSummary([piece(9_990, "a"), { role: "user", content: "  " }], 10_000)
    expect(r.text).toBe(`USER:\n${"a".repeat(9_982)}\n\nUSER:\n  \n\n`)
  })

  it("a part of a message needs room for 1,000 characters", () => {
    const messages = [piece(5_000, "a"), piece(9_000, "b")]
    const part = flattenHistoryForSummary(messages, 10_000)
    expect(part.omittedMessages).toBe(0)
    expect(part.missingChars).toBeGreaterThan(4_000)
    expect(part.text).toContain("aaa")
    const none = flattenHistoryForSummary(messages, 9_999)
    expect(none).toMatchObject({ omittedMessages: 1, missingChars: 0 })
    expect(none.text).not.toContain("aaa")
  })

  it("after a message that does not fit, an older small one is left out too", () => {
    const r = flattenHistoryForSummary(
      [piece(100, "a"), piece(5_000, "b"), piece(9_500, "c")],
      10_000,
    )
    expect(r).toMatchObject({ omittedMessages: 2, missingChars: 0 })
    expect(r.text).toHaveLength(9_500)
  })

  it("a kept message with no part gets none when less than that is left", () => {
    const messages = [piece(9_500, "a"), piece(5_000, "b")]
    const kept = new Set(messages.slice(1))
    // The part for the kept one is more than a quarter of the limit here.
    const at = (limit: number) =>
      flattenHistoryForSummary(messages, limit, { history: messages, kept })
    expect(at(3_999).text).not.toContain("bbb")
    expect(at(4_000).text).toContain("bbb")
    for (const limit of [3_999, 4_000]) expect(at(limit).text.length).toBeLessThanOrEqual(limit)
  })
})

describe("a send hook that changes the list", () => {
  const extra: Message = { role: "user", content: "extra" }
  const without = (n: number) => (all: Message[]) => all.filter((_, i) => i !== n)
  const cases: Array<[string, (all: Message[]) => Message[]]> = [
    ["removes the last", (all) => all.slice(0, -1)],
    ["removes the last 2", (all) => all.slice(0, -2)],
    ["removes the first", (all) => all.slice(1)],
    ["removes one in the middle, outside the tail", without(1)],
    ["removes one in the tail", without(4)],
    ["adds one at the end", (all) => [...all, extra]],
    ["adds one at the start", (all) => [extra, ...all]],
    ["removes the first and adds one at the end", (all) => [...all.slice(1), extra]],
    ["replaces each object", (all) => structuredClone(all)],
    [
      "moves one to the start and puts its own there",
      (all) => all.map((m, i) => (i === 0 ? (all[4] ?? m) : i === 4 ? extra : m)),
    ],
    ["makes one blank", (all) => all.map((m, i) => (i === 1 ? { role: m.role, content: " " } : m))],
    [
      "puts one of its own in the place of another",
      (all) => all.map((m, i) => (i === 1 ? extra : m)),
    ],
  ]
  for (const [name, change] of cases) {
    it(`${name}: the count is the messages that the model can see in no place`, async () => {
      for (const [count, size] of [
        [6, 55_000],
        [7, 55_000],
        [8, 55_000],
        [12, 55_000],
        [10, 100],
      ] as const) {
        requests = []
        const live = history(count, size)
        const r = await compact(live, { lifecycle: sendHook(change) })
        const ends = sentEnds()
        const lost = r.before.filter((m, i) => !live.includes(m) && !ends.includes(i))
        expect([count, r.stats?.summaryCut?.omittedMessages ?? 0]).toEqual([count, lost.length])
      }
    })
  }

  it("a part of a message that only the hook added is not a loss", async () => {
    const huge: Message = { role: "user", content: "y".repeat(300_000) }
    const r = await compact(history(6, 100), { lifecycle: sendHook((all) => [huge, ...all]) })
    expect(sentText()).toContain("characters are missing here")
    expect(r.stats?.summaryCut).toBeUndefined()
  })

  it("replaces each object and changes the length: it never says that nothing is lost", async () => {
    // No match is possible, so each message outside the tail (0 to 3) counts.
    for (const removed of [1, 2]) {
      const r = await compact(history(10, 100), {
        lifecycle: sendHook((all) => structuredClone(all).slice(removed)),
      })
      expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 4, missingChars: 0 })
    }
  })
})
