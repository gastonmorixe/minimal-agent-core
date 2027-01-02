/**
 * The events of an error frame inside a Chat Completions stream.
 *
 * @module llm/openai-chat.stream-error.test
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "./canonical-events.ts"
import { type OpenAIChatChunk, translateOpenAIChatStream } from "./openai-chat.ts"

const chunk = (fields: object): OpenAIChatChunk =>
  ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", ...fields }) as never
const text = chunk({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })
const stop = chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
const finish = (finish_reason: string) =>
  chunk({ choices: [{ index: 0, delta: {}, finish_reason }] })
const failed = (error: unknown) => ({ error }) as unknown as OpenAIChatChunk

async function events(...chunks: OpenAIChatChunk[]): Promise<CanonicalEvent[]> {
  async function* source() {
    yield* chunks
  }
  return Array.fromAsync(translateOpenAIChatStream(source()))
}

describe("translateOpenAIChatStream error frame", () => {
  for (const [name, error, category, fields] of [
    [
      "a rate limit",
      { code: "rate_limit_exceeded", type: "rate_limit_error" },
      "rate_limit",
      { errorClass: "transient", streamErrorType: "rate_limit_error" },
    ],
    ["a 429", { code: 429 }, "rate_limit", { errorClass: "transient" }],
    ["a type and no code", { code: null, type: "server_error" }, "overloaded", { errorClass: "transient" }],
    ["a 502 as digits", { code: "502" }, "overloaded", { errorClass: "transient" }],
    ["overloaded_error", { code: "overloaded_error" }, "overloaded", { errorClass: "transient" }],
    [
      "engine_overloaded_error",
      { code: null, type: "engine_overloaded_error" },
      "overloaded",
      { errorClass: "transient" },
    ],
    [
      "service_unavailable_error",
      { code: "service_unavailable_error" },
      "overloaded",
      { errorClass: "transient" },
    ],
    [
      "server_is_overloaded",
      { code: "server_is_overloaded" },
      "overloaded",
      { errorClass: "transient" },
    ],
    ["engine_overloaded", { code: "engine_overloaded" }, "overloaded", { errorClass: "transient" }],
    [
      "a quota next to an overload word",
      { code: "engine_overloaded", type: "insufficient_quota" },
      "billing",
      { errorClass: "permanent" },
    ],
    ["slow_down", { code: "slow_down" }, "rate_limit", { errorClass: "transient" }],
    ["a quota", { code: "insufficient_quota" }, "billing", { errorClass: "permanent" }],
    [
      "a quota with the code 429",
      { code: 429, type: "insufficient_quota" },
      "billing",
      { errorClass: "permanent" },
    ],
    [
      "an auth error",
      { code: "invalid_api_key", type: "invalid_request_error" },
      "auth",
      { errorClass: "recoverable", recovery: "refresh_credential" },
    ],
    [
      "a context overflow",
      { code: "context_length_exceeded" },
      "api",
      { errorClass: "recoverable", recovery: "compact" },
    ],
    ["a 402", { code: 402 }, "billing", { errorClass: "permanent" }],
    ["a 402 as digits", { code: "402", type: "x" }, "billing", { errorClass: "permanent" }],
    ["too_many_requests", { code: "too_many_requests" }, "rate_limit", { errorClass: "transient" }],
    ["a bad request", { code: 400 }, "api", { errorClass: "permanent" }],
    [
      "an unknown code",
      { code: "brand_new_code" },
      "api",
      { errorClass: "transient", unknownProviderCode: "brand_new_code" },
    ],
    [
      "no code",
      { message: "x" },
      "api",
      { errorClass: "transient", unknownProviderCode: "unknown_error" },
    ],
  ] as const) {
    it(`${name}: one stream_error with its class, and nothing after it`, async () => {
      const list = await events(text, failed(error), text, stop)
      expect(list.map((e) => e.type)).toEqual([
        "message_start",
        "text_start",
        "text_delta",
        "stream_error",
      ])
      const last = list.at(-1)
      if (last?.type !== "stream_error") throw new Error("no stream_error")
      expect(last.category).toBe(category)
      expect(last.retryable).toBe(fields.errorClass === "transient")
      expect(last.cause).toMatchObject(fields)
      if (!("unknownProviderCode" in fields)) {
        expect(last.cause).not.toHaveProperty("unknownProviderCode")
      }
    })
  }

  it("after a finish_reason, the frame gives only a ping", async () => {
    const late = await events(text, stop, failed({ code: "rate_limit_exceeded" }))
    const plain = await events(text, stop)
    const kept: CanonicalEvent[] = late.filter((e) => e.type !== "ping")
    expect(kept).toEqual(plain)
  })

  it("an error of any JSON shape gives one stream_error with an unknown code", async () => {
    for (const error of ["it broke", true, [429], { code: { toString: 1 }, type: [] }]) {
      const list = await events(failed(error))
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({
        type: "stream_error",
        cause: { errorClass: "transient", unknownProviderCode: "unknown_error" },
      })
    }
  })

  it("a null or empty error is no error", async () => {
    for (const error of [null, "", {}, []]) {
      const list = await events({ ...text, error }, stop)
      expect(list.at(-1)?.type).toBe("message_stop")
    }
  })

  it("finish_reason error, then an error frame: the class of the frame", async () => {
    const list = await events(text, finish("error"), failed({ code: 502 }))
    expect(list.at(-1)).toMatchObject({ type: "stream_error", category: "overloaded" })
    expect(list.map((e) => e.type)).not.toContain("message_stop")
  })

  it("finish_reason error with no frame: a stream_error with a limit, after the usage", async () => {
    const list = await events(text, finish("error"))
    expect(list.slice(-2)).toMatchObject([
      { type: "message_delta", stopReason: "error" },
      { type: "stream_error", cause: { unknownProviderCode: "finish_reason_error" } },
    ])
  })

  it("finish_reason network_error, then an error frame: the class of the frame", async () => {
    const list = await events(text, finish("network_error"), failed({ code: 502 }))
    expect(list.at(-1)).toMatchObject({ type: "stream_error", category: "overloaded" })
    expect(list.map((e) => e.type)).not.toContain("message_stop")
  })

  it("finish_reason network_error with no frame: the same events as error", async () => {
    const list = await events(text, finish("network_error"))
    expect(list).toEqual(await events(text, finish("error")))
    expect(list.at(-1)).toMatchObject({ cause: { unknownProviderCode: "finish_reason_error" } })
  })

  it("a different unknown finish_reason still ends the reply", async () => {
    const list = await events(text, finish("eos_token"))
    expect(list.at(-1)?.type).toBe("message_stop")
  })

  it("shows a code only when it has the form of a code", async () => {
    const shown = async (error: unknown) => {
      const last = (await events(failed(error))).at(-1)
      if (last?.type !== "stream_error") throw new Error("no stream_error")
      return (last.cause as Error).message.split(": ").at(-1)
    }
    for (const [error, name] of [
      [{ code: "model_not_ready" }, "model_not_ready"],
      [{ code: "RESOURCE_EXHAUSTED" }, "RESOURCE_EXHAUSTED"],
      [{ code: 1113 }, "code_1113"],
      ["rate_limit_exceeded", "rate_limit_exceeded"],
      // A string error is text. With no known class it is not shown.
      ["model_not_ready", "unknown_error"],
      [{ code: 12345678 }, "unknown_error"],
      [{ code: "a".repeat(40) }, "unknown_error"],
      [{ code: "AbCdEfGhIjKl" }, "unknown_error"],
      [{ code: "k9f2x8q1" }, "unknown_error"],
      [{ code: "sk-only-letters" }, "unknown_error"],
      // A secret can hold a word that has a class.
      ["sk-canary-rate_limit-key", "unknown_error"],
      [{ code: "billing-0123456789" }, "unknown_error"],
    ] as const) {
      expect([error, await shown(error)]).toEqual([error, name])
    }
  })

  it("shows no key that has the form of a code", async () => {
    for (const key of [
      "hf_abcdefghijklmnopqr",
      "HF_ABCDEFGHIJKLMNOPQR",
      "rk_live_canary",
      "glpat-abcdefgh",
      "xox-fake-b-canary-word",
      "sk.canary.word",
      "AKIA-FAKE-ABCDEFGHIJKLMNOP",
      "akiaabcdefghijklmnop",
      "ASIA-FAKE-ABCDEFGHIJKLMNOP",
      "asiaabcdefghijklmnop",
      "nvapi-canary-word",
      "pplx-canary-word",
      "tgp_canary_word",
      "TGP_CANARY_WORD",
    ]) {
      for (const error of [{ code: key }, { code: null, type: key }, { code: 1113, type: key }]) {
        const last = (await events(failed(error))).at(-1)
        expect(last?.type).toBe("stream_error")
        expect(Bun.inspect(last)).not.toContain(key)
      }
    }
  })

  it("shows a string error only when it is a known code, and keeps its class", async () => {
    for (const [error, category, name] of [
      ["my-billing-canary", "billing", "unknown_error"],
      ["canary_rate_limit_word", "rate_limit", "unknown_error"],
      ["invalid_request_canary", "api", "unknown_error"],
      ["insufficient_quota", "billing", "insufficient_quota"],
      ["engine_overloaded", "overloaded", "engine_overloaded"],
      ["invalid_api_key", "auth", "invalid_api_key"],
    ] as const) {
      const last = (await events(failed(error))).at(-1)
      if (last?.type !== "stream_error") throw new Error("no stream_error")
      expect(last.category).toBe(category)
      expect(last.cause).not.toHaveProperty("unknownProviderCode")
      expect((last.cause as Error).message).toBe(`The provider sent an error in the stream: ${name}`)
    }
  })

  it("an error with only empty values is no error", async () => {
    const plain = await events(text, stop)
    for (const error of [
      {},
      { code: null, message: null },
      { code: 0, message: "" },
      { code: false, type: null, param: "" },
    ]) {
      expect(await events({ ...text, error }, { ...stop, error })).toEqual(plain)
    }
  })

  it("an error with one useful value is an error", async () => {
    for (const error of [
      { code: 502, message: "" },
      { code: 0, message: "x" },
      { code: null, type: "server_error" },
    ]) {
      expect((await events({ ...text, error }, stop)).map((e) => e.type)).toEqual(["stream_error"])
    }
  })

  it("after an unknown finish_reason, a late error frame does not drop the answer", async () => {
    const plain = await events(text, finish("eos_token"))
    const late = await events(text, finish("eos_token"), failed({ code: 502 }))
    const kept: CanonicalEvent[] = late.filter((e) => e.type !== "ping")
    expect(kept).toEqual(plain)
  })
})
