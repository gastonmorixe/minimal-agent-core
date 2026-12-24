/**
 * Direct tests of the shared delta-proxy reader, the late-content tracker and
 * the hash helpers. The generic codec uses them through the public subpath.
 *
 * @module llm/delta-proxy.sse.test
 */

import { describe, expect, it } from "bun:test"

import {
  canonicalJson,
  type DeltaDone,
  LateContent,
  messageFingerprint,
  REPLY_END,
  readDeltaSse,
  sha256Hex,
  type StreamedToolCall,
} from "./delta-proxy.ts"
import type { OpenAIChatChunk } from "./openai-chat.ts"

const DONE: DeltaDone = { type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 }

const line = (value: unknown): string =>
  `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`

const chunk = (
  delta: Record<string, unknown>,
  finish: string | null = null,
  extra: Record<string, unknown> = {},
): OpenAIChatChunk =>
  ({
    id: "c1",
    object: "chat.completion.chunk",
    created: 7,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  }) as OpenAIChatChunk

function bodyOf(parts: readonly string[], close = true): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part))
      if (close) controller.close()
    },
  })
}

type Reader = ReturnType<typeof readDeltaSse>

async function readAll(reader: Reader) {
  const frames: Array<OpenAIChatChunk | typeof REPLY_END> = []
  let step = await reader.next()
  for (; !step.done; step = await reader.next()) frames.push(step.value)
  return { frames, expired: step.value }
}

describe("readDeltaSse", () => {
  it("yields the chunks and one REPLY_END, reports delta.done, and stops there", async () => {
    const seen: DeltaDone[] = []
    const a = chunk({ content: "a" })
    const b = chunk({ content: "b" }, "stop")
    // The second chunk is cut in the middle of a line.
    const text = `: ping\n\n${line(a)}${line(b)}${line("[DONE]")}${line(DONE)}${line(a)}`
    const body = bodyOf([text.slice(0, 40), text.slice(40)])
    const { frames, expired } = await readAll(readDeltaSse(body, null, (d) => seen.push(d)))
    expect(frames).toEqual([a, b, REPLY_END])
    expect(seen).toEqual([DONE])
    expect(expired).toBe(false)
  })

  it("returns true when the grace ends the wait for delta.done", async () => {
    const waits: number[] = []
    const body = bodyOf([line(chunk({ content: "a" })), line("[DONE]")], false)
    const { frames, expired } = await readAll(
      readDeltaSse(body, null, () => {}, {
        graceMs: 40,
        timeout: (ms) => {
          waits.push(ms)
          return AbortSignal.abort()
        },
      }),
    )
    expect(frames.at(-1)).toBe(REPLY_END)
    expect(expired).toBe(true)
    expect(waits).toEqual([40])
  })

  it("throws on an error frame before the reply is complete", async () => {
    const body = bodyOf([line({ error: { code: "upstream_timeout", message: "slow" } })])
    await expect(readAll(readDeltaSse(body, null, () => {}))).rejects.toThrow("upstream_timeout")
  })
})

describe("LateContent", () => {
  const call = (index: number, args: string): [number, StreamedToolCall] => [
    index,
    { index, id: `call_${index}`, name: "read", arguments: args },
  ]
  const lateTool = chunk({ tool_calls: [{ index: 0, id: "call_0", function: { name: "read" } }] })

  it("is complete at the finish reason and gives no closing chunk with nothing late", () => {
    const late = new LateContent()
    late.observe(chunk({ content: "a" }))
    expect(late.complete).toBe(false)
    late.observe(chunk({}, "stop"))
    expect([late.complete, late.changed]).toEqual([true, false])
    expect(late.closingChunk(new Map(), true)).toBeUndefined()
  })

  it("closes a late tool call as tool_calls, or as length when its JSON is cut", () => {
    for (const [args, reason] of [
      ['{"p":1}', "tool_calls"],
      ['{"p":', "length"],
    ] as const) {
      const late = new LateContent()
      late.observe(chunk({}, "stop"))
      late.observe(lateTool)
      expect(late.changed).toBe(true)
      const close = late.closingChunk(new Map([call(0, args)]), true)
      expect(close).toMatchObject({ id: "c1", model: "m", created: 7 })
      expect(close?.choices?.[0]?.finish_reason).toBe(reason)
    }
  })

  it("gives the stop reason and the usage of the reply up to now", async () => {
    const late = new LateContent()
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
    late.observe(chunk({ content: "a" }, "stop", { usage }))
    const event = await late.messageDelta(new Map())
    expect(event).toMatchObject({
      type: "message_delta",
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 2 },
    })
  })
})

describe("canonicalJson and messageFingerprint", () => {
  it("sorts the keys at each level, skips undefined and keeps the array order", () => {
    expect(canonicalJson({ b: [2, { d: 1, c: null }], a: "x", z: undefined })).toBe(
      '{"a":"x","b":[2,{"c":null,"d":1}]}',
    )
    expect(canonicalJson(undefined)).toBe("null")
  })

  it("gives one fingerprint for each content, with any key order", () => {
    const a = messageFingerprint({ role: "user", content: "hi" })
    expect(a).toBe(messageFingerprint({ content: "hi", role: "user" }))
    expect(a).toBe(sha256Hex('{"content":"hi","role":"user"}'))
    expect(a).not.toBe(messageFingerprint({ role: "user", content: "hi " }))
  })

  it("hashes an image by its bytes and media type, and does not change the message", () => {
    const image = (type: string, data: string) => ({
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:${type};base64,${data}` } }],
    })
    const message = image("image/png", "aGk=")
    const before = structuredClone(message)
    const print = messageFingerprint(message)
    expect(message).toEqual(before)
    // The same bytes with no padding.
    expect(messageFingerprint(image("image/png", "aGk"))).toBe(print)
    expect(messageFingerprint(image("image/jpeg", "aGk="))).not.toBe(print)
    expect(messageFingerprint(image("image/png", "aGo="))).not.toBe(print)
  })
})
