/**
 * The token estimate of a live snapshot (`approxTokens`): it counts what a
 * provider request can contain. The metadata of a `tool_result` block
 * (`outcome`, `sideband`) is in `json`, but no encoder sends it, so it must
 * not change `maxTokens` of a fork or the prefix minimum.
 *
 * @module sdk/live-snapshot.estimate.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { LlmForkResult } from "@minimal-agent/core/plugin-api/types/host-capabilities"

import type { ContentBlock, Message, ToolResultBlock } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import { makeCharClassEstimator } from "../llm/token-estimate.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"

import { liveForkPortOf } from "./live-fork.ts"
import {
  LIVE_SNAPSHOT_MAX_CHARS,
  type LivePrefixSnapshot,
  LiveSnapshotHolder,
  withLiveSnapshot,
} from "./live-snapshot.ts"

const PROV = "estimate-prov"
/** One model with no estimator (length / 4), one with an estimator. */
const MODELS = ["plain", "estimated"] as const
const USAGE = { input_tokens: 10, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 0 }

type Meta = Pick<ToolResultBlock, "outcome" | "sideband">

const META: Meta = {
  outcome: { v: 1, bodyEnd: 2, annotations: [], data: { rows: "word 12, ".repeat(1_700) } },
  sideband: { kind: "note", origin: "a-plugin" },
}

/** A history with `count` tool calls, each with one result. */
function history(meta: Meta = {}, count = 10): Message[] {
  const out: Message[] = [{ role: "user", content: "hi" }]
  for (let i = 0; i < count; i++) {
    out.push(
      { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${i}`, content: `result ${i}`, ...meta }],
      },
    )
  }
  return out
}

function request(messages: Message[], model: string): SendOptions {
  return {
    auth: { type: "api-key", token: "t" },
    messages,
    model,
    selectedProviderId: PROV,
    credentialName: "Work",
    system: [{ type: "text", text: "SYS" }],
    tools: [{ name: "Read", description: "read", input_schema: { type: "object" } }],
    maxTokens: 20_000,
  }
}

async function drain(gen: AsyncGenerator<string, StreamedResponse, undefined>): Promise<void> {
  while (!(await gen.next()).done) {
    /* drain */
  }
}

interface Live {
  holder: LiveSnapshotHolder
  snap: LivePrefixSnapshot
  sent: SendOptions[]
}

/** Commit one live call. No `usage`: the fork must use the estimate. */
async function live(
  messages: Message[],
  model: string,
  usage?: StreamedResponse["usage"],
): Promise<Live> {
  const sent: SendOptions[] = []
  const holder = new LiveSnapshotHolder()
  const send = withLiveSnapshot(async function* (opts) {
    sent.push(opts)
    yield "ok"
    return {
      blocks: [{ type: "text", text: "ok" }],
      text: "ok",
      stopReason: "end_turn",
      ...(usage ? { usage } : {}),
    } as StreamedResponse
  }, holder)
  await drain(send(request(messages, model)))
  const snap = holder.current()
  if (!snap) throw new Error("no snapshot")
  return { holder, snap, sent }
}

const approx = async (messages: Message[], model: string): Promise<number> =>
  (await live(messages, model)).snap.approxTokens

async function fork(l: Live, minPrefixTokens = 1): Promise<LlmForkResult> {
  const req = { instruction: "Sum.", purpose: "summary", tail: "prefix", minPrefixTokens } as const
  return await liveForkPortOf(l.holder)().forkLive(req)
}

const oneResult = (content: ToolResultBlock["content"], meta: Meta = {}): Message[] => [
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content, ...meta }] },
]

const clear = (): void => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}

beforeEach(() => {
  clear()
  const estimateTokens = makeCharClassEstimator({
    wordCharsPerToken: 6,
    shortWordMaxChars: 4,
    digitCharsPerToken: 3,
    punctCharsPerToken: 2,
    whitespaceCharsPerToken: 4,
    cjkCharsPerToken: 1,
    otherCharsPerToken: 2,
  })
  const capabilities = { contextWindow: 30_000 }
  registerTestProvider({
    id: PROV,
    models: [
      { id: "plain", capabilities },
      { id: "estimated", capabilities, estimateTokens },
    ],
  })
})

afterEach(clear)

for (const model of MODELS) {
  describe(`approxTokens, model "${model}": tool result metadata does not count`, () => {
    it("the estimate is the same with and without metadata", async () => {
      const bare = await approx(history(), model)
      expect(await approx(history(META), model)).toBe(bare)
      expect(await approx(history({ outcome: META.outcome }), model)).toBe(bare)
      expect(await approx(history({ sideband: META.sideband }), model)).toBe(bare)
    })

    it("a message text with a replacement pattern counts as it is", async () => {
      // `$&` and the others have a meaning in a replacement string.
      const text = "$& $$ $` $' ".repeat(50)
      const estimate = (meta: Meta) =>
        approx([{ role: "user", content: text }, ...history(meta)], model)
      expect(await estimate(META)).toBe(await estimate({}))
    })

    it("with no usage, the fork has the same maxTokens", async () => {
      const bare = await live(history(), model)
      const meta = await live(history(META), model)
      expect((await fork(bare)).kind).toBe("ok")
      expect((await fork(meta)).kind).toBe("ok")
      expect(bare.sent.at(-1)!.maxTokens).toBeGreaterThan(10_000)
      expect(meta.sent.at(-1)!.maxTokens).toBe(bare.sent.at(-1)!.maxTokens)
    })

    it("with no usage, minPrefixTokens gives the same decision", async () => {
      const bare = await live(history(), model)
      const meta = await live(history(META), model)
      const min = bare.snap.approxTokens
      for (const l of [bare, meta]) {
        expect((await fork(l, min)).kind).toBe("ok")
        expect((await fork(l, min + 1)).kind).toBe("prefix-too-small")
        expect(l.sent).toHaveLength(2)
      }
    })

    it("with usage, the usage decides", async () => {
      const bare = await live(history(), model, USAGE)
      const meta = await live(history(META), model, USAGE)
      for (const l of [bare, meta]) {
        expect(l.snap.liveInputTokens).toBe(20_010)
        expect((await fork(l, 20_011)).kind).toBe("prefix-too-small")
        expect((await fork(l, 20_010)).kind).toBe("ok")
      }
      expect(bare.sent.at(-1)!.maxTokens).toBeLessThan(10_000)
      expect(meta.sent.at(-1)!.maxTokens).toBe(bare.sent.at(-1)!.maxTokens)
    })
  })

  describe(`approxTokens, model "${model}": request content counts`, () => {
    const big = "word 12, ".repeat(1_000)
    /** `big` alone is more than this count of tokens in both models. */
    const BIG_TOKENS = 2_000

    it("tool result text, also when it looks like metadata", async () => {
      const base = await approx(oneResult("", META), model)
      const looksLike = JSON.stringify({ type: "tool_result", outcome: { data: big } })
      const contents: ToolResultBlock["content"][] = [
        big,
        [{ type: "text", text: big }],
        looksLike,
        [{ type: "text", text: looksLike }],
      ]
      for (const content of contents) {
        const count = await approx(oneResult(content, META), model)
        expect(count - base).toBeGreaterThan(BIG_TOKENS)
        expect(count).toBe(await approx(oneResult(content), model))
      }
    })

    it("an image block, in a tool result and in a message", async () => {
      const image: ContentBlock = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "QUJD".repeat(5_000) },
      }
      const base = await approx(oneResult([], META), model)
      expect((await approx(oneResult([image], META), model)) - base).toBeGreaterThan(BIG_TOKENS)
      const inMessage: Message[] = [...oneResult([], META), { role: "user", content: [image] }]
      expect((await approx(inMessage, model)) - base).toBeGreaterThan(BIG_TOKENS)
    })

    it("a tool input with the keys outcome and sideband, also shaped as a tool_result", async () => {
      const call = (input: Record<string, unknown>): Message[] => [
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input }] },
        ...oneResult("ok", META),
      ]
      const base = await approx(call({}), model)
      for (const input of [
        { outcome: big },
        { sideband: big },
        { content: [{ type: "tool_result", tool_use_id: "x", content: "", outcome: big }] },
      ]) {
        expect((await approx(call(input), model)) - base).toBeGreaterThan(BIG_TOKENS)
      }
    })

    it("the system and the tools", async () => {
      const { snap } = await live(oneResult("ok", META), model)
      const holder = new LiveSnapshotHolder()
      const opts = request(oneResult("ok", META), model)
      opts.system = [{ type: "text", text: big }]
      opts.tools = [{ name: "Read", description: big, input_schema: { type: "object" } }]
      const send = withLiveSnapshot(async function* () {
        yield "ok"
        return { blocks: [], text: "ok", stopReason: "end_turn" } as StreamedResponse
      }, holder)
      await drain(send(opts))
      const count = holder.current()!.approxTokens
      expect(count - snap.approxTokens).toBeGreaterThan(2 * BIG_TOKENS)
    })
  })
}

describe("the snapshot with metadata", () => {
  const small: Meta = {
    outcome: { v: 1, bodyEnd: 2, annotations: [], data: { n: 1 } },
    sideband: { kind: "note", origin: "a-plugin" },
  }

  it("json, messageCount and each hash are the values from before the estimate change", async () => {
    const messages = history(small, 1)
    const holder = new LiveSnapshotHolder(() => messages)
    const send = withLiveSnapshot(async function* () {
      yield "ok"
      return { blocks: [], text: "ok", stopReason: "end_turn" } as StreamedResponse
    }, holder)
    await drain(send(request(messages, "plain")))
    const { json, hash, historyHash, messageCount, liveMessageCount } = holder.current()!
    expect({ json, hash, historyHash, messageCount, liveMessageCount }).toEqual(GOLDEN)
  })

  it("the send options and the history do not change", async () => {
    const messages = history(META)
    const before = JSON.stringify(messages)
    const blocks = messages.map((m) => m.content)
    const { sent } = await live(messages, "plain")
    expect(JSON.stringify(messages)).toBe(before)
    expect(sent[0]!.messages).toBe(messages)
    expect(messages.every((m, i) => m.content === blocks[i])).toBe(true)
    expect((messages[2]!.content as ToolResultBlock[])[0]!.outcome).toBe(META.outcome)
  })

  it("the size guard still reads the full json", async () => {
    const data = "x".repeat(LIVE_SNAPSHOT_MAX_CHARS)
    const outcome: Meta["outcome"] = { v: 1, bodyEnd: 0, annotations: [], data }
    await expect(live(oneResult("ok", { outcome }), "plain")).rejects.toThrow("no snapshot")
  })
})

/** Printed by the code from before the estimate change, for the same input. */
const GOLDEN = {
  json: '{"system":[{"type":"text","text":"SYS"}],"tools":[{"name":"Read","description":"read","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"tool_use","id":"t0","name":"Read","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"t0","content":"result 0","outcome":{"v":1,"bodyEnd":2,"annotations":[],"data":{"n":1}},"sideband":{"kind":"note","origin":"a-plugin"}}]}],"maxTokens":20000}',
  hash: {
    system: "1faa8ed853c8bfdcaaa27b793c3ffb9505e5e88698bdeabdba068d4a95415d63",
    tools: "5a4b81aa318d630c81b0253fafb01481d7d2e058793ea89b0a62451828b0740b",
    messages: "b4256ccd306c7317fe3864351f0ea0619e9c001b3d5fb57147b7993867ee0b2d",
    all: "5f8a9bb8faaa26aaec2f4cefb58316478c802467d3385259648f853ed40cb381",
  },
  historyHash: "b4256ccd306c7317fe3864351f0ea0619e9c001b3d5fb57147b7993867ee0b2d",
  messageCount: 3,
  liveMessageCount: 3,
}
