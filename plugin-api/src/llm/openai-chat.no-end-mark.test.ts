/**
 * The last events of a Chat stream that has no `finish_reason`. The other end
 * mark is `data: [DONE]` ({@link SSE_DONE}).
 *
 * @module llm/openai-chat.no-end-mark.test
 */

import { describe, expect, it } from "bun:test"

import { SSE_DONE, SSE_FRAME_LOST, type SseEnd } from "../utils/sse-parser.ts"

import type { CanonicalEvent } from "./canonical-events.ts"
import { LateContent } from "./delta-proxy.ts"
import {
  type OpenAIChatChunk,
  type TranslateOpenAIChatOptions,
  translateOpenAIChatStream,
} from "./openai-chat.ts"

type Delta = NonNullable<OpenAIChatChunk["choices"]>[number]["delta"]

const chunk = (
  delta: Delta | undefined,
  finish_reason: string | null = null,
  usage?: OpenAIChatChunk["usage"],
): OpenAIChatChunk => ({
  id: "c",
  object: "chat.completion.chunk",
  created: 0,
  model: "m",
  choices: delta ? [{ index: 0, delta, finish_reason }] : [],
  ...(usage ? { usage } : {}),
})
const TEXT = chunk({ content: "hi" })
const THINK = chunk({ reasoning_content: "hmm" })
const COUNTS = { prompt_tokens: 5, completion_tokens: 7 }
const USAGE = chunk(undefined, null, COUNTS)
const OPTIONAL = { endMarkOptional: true }

/** The last two events for `chunks` and the end that the reader reports. */
async function tail(
  chunks: OpenAIChatChunk[],
  end?: SseEnd,
  opts?: TranslateOpenAIChatOptions,
): Promise<CanonicalEvent[]> {
  async function* source(): AsyncGenerator<OpenAIChatChunk, SseEnd> {
    yield* chunks
    return end
  }
  return (await Array.fromAsync(translateOpenAIChatStream(source(), opts))).slice(-2)
}

const COMPLETE = [{ type: "message_delta", stopReason: null }, { type: "message_stop" }]
const CUT = [
  { type: "message_delta", stopReason: null },
  { type: "stream_error", retryable: true, upstreamType: "stream_closed_without_terminal" },
]

/** The error at the end. `unknownProviderCode` limits the retries. */
const errorOf = async (chunks: OpenAIChatChunk[], opts?: TranslateOpenAIChatOptions) => {
  const last = (await tail(chunks, undefined, opts)).at(-1)
  const cause = last?.type === "stream_error" ? last.cause : undefined
  return cause as Error & { unknownProviderCode?: string; hint?: string }
}

describe("translateOpenAIChatStream with no finish_reason", () => {
  it("no mark and no final usage: a cut reply, with its usage first", async () => {
    for (const chunks of [[TEXT], [THINK], [THINK, TEXT], [], [USAGE], [USAGE, TEXT]]) {
      for (const end of [undefined, SSE_FRAME_LOST] as const) {
        expect(await tail(chunks, end)).toMatchObject(CUT)
      }
    }
    const running = [chunk({ content: "a" }, null, COUNTS), chunk({ content: "b" }, null, COUNTS)]
    expect((await tail(running))[0]).toMatchObject({ usage: { inputTokens: 5, outputTokens: 7 } })
    expect(await tail(running)).toMatchObject(CUT)
  })

  it("only an answer with no text has a provider code", async () => {
    const other = (delta: object) => chunk(delta as Delta)
    const empty = { role: "assistant", content: "", reasoning: null, details: [{ text: "" }] }
    for (const chunks of [[THINK], [USAGE], [other({ reasoning: "hmm" })], [other({ x: [1] })]]) {
      expect((await errorOf(chunks)).unknownProviderCode).toBe("no_answer")
    }
    expect((await errorOf([other(empty)])).unknownProviderCode).toBeUndefined()
    expect((await errorOf([THINK, TEXT])).unknownProviderCode).toBeUndefined()
  })

  it("a report of refused tool calls is an answer", async () => {
    const refused = { ...chunk({ content: "" }), mtplx_stats: { tool_calls_dropped: 1 } }
    expect((await errorOf([refused])).unknownProviderCode).toBe("no_answer")
  })

  it("choices that are not a list do not stop a good reply", async () => {
    for (const choices of [{}, { a: 1 }, "text"]) {
      const bad = { ...chunk(undefined), choices } as unknown as OpenAIChatChunk
      expect(await tail([bad, TEXT], SSE_DONE)).toMatchObject(COMPLETE)
    }
  })

  it("a value that is nested too deep is not read", async () => {
    let deep: unknown = "x"
    for (let i = 0; i < 100_000; i++) deep = [deep]
    const bad = chunk({ x: deep } as Delta)
    expect((await errorOf([bad])).unknownProviderCode).toBeUndefined()
    expect(await tail([bad, TEXT], SSE_DONE)).toMatchObject(COMPLETE)
  })

  it("nothing from the server: no provider code, and the message says so", async () => {
    const prompt = chunk(undefined, null, { prompt_tokens: 5, completion_tokens: 0 })
    for (const chunks of [[], [prompt], [chunk({ role: "assistant", content: "" })]]) {
      for (const opts of [undefined, OPTIONAL]) {
        const error = await errorOf(chunks, opts)
        expect(error.unknownProviderCode).toBeUndefined()
        expect(error.message).toBe("The server sent an empty reply")
        expect(error.hint).toContain("The server sent an empty reply")
      }
    }
  })

  it("a final usage frame, or [DONE]: the reply ends with no stop reason", async () => {
    expect(await tail([TEXT, USAGE])).toMatchObject(COMPLETE)
    expect(await tail([THINK, chunk({ content: "" }, null, COUNTS)])).toMatchObject(COMPLETE)
    for (const chunks of [[TEXT], [THINK], []]) {
      expect(await tail(chunks, SSE_DONE)).toMatchObject(COMPLETE)
    }
  })

  it("endMarkOptional accepts a text, and nothing less", async () => {
    expect(await tail([TEXT], undefined, OPTIONAL)).toMatchObject(COMPLETE)
    expect(await tail([TEXT], SSE_FRAME_LOST, OPTIONAL)).toMatchObject(COMPLETE)
    for (const chunks of [[], [THINK], [USAGE], [chunk({ content: " \n" })]]) {
      expect(await tail(chunks, undefined, OPTIONAL)).toMatchObject(CUT)
    }
  })

  it("a refusal and an unfinished tool call do not change", async () => {
    expect(await tail([chunk({ refusal: "no" })])).toMatchObject(COMPLETE)
    const call = chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "T" } }] })
    expect(await tail([call])).toMatchObject(COMPLETE)
  })

  it("finish_reason tool_calls with no tool call is lost tool data", async () => {
    for (const end of [undefined, SSE_DONE] as const) {
      const [last] = await tail([chunk({}, "tool_calls")], end)
      expect(last).toMatchObject({ stopReason: "tool_use", lostToolData: true })
    }
    const call = chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "T" } }] })
    expect((await tail([call, chunk({}, "tool_calls")]))[0]).not.toHaveProperty("lostToolData")
  })
})

describe("LateContent.messageDelta before the end of the stream", () => {
  it("still gives the message_delta of a reply with no finish_reason", async () => {
    const open = new LateContent()
    open.observe(TEXT)
    expect(await open.messageDelta(new Map())).toMatchObject({ stopReason: null })
  })

  it("does not report a lost call: it can come later", async () => {
    const late = new LateContent()
    late.observe(chunk({}, "tool_calls"))
    const event = await late.messageDelta(new Map())
    expect(event.stopReason).toBe("tool_use")
    expect(event.lostToolData).toBeUndefined()
  })
})
