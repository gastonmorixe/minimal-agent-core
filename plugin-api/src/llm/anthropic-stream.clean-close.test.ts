/**
 * The end of an Anthropic stream that closes with no `message_stop`. A cut
 * reply gives one `stream_error`, so the consumer can recover. A reply that
 * already has its end gives none.
 */

import { describe, expect, it } from "bun:test"

import {
  type AnthropicStreamEvent,
  type TranslateAnthropicOptions,
  translateAnthropicStream,
} from "./anthropic-stream.ts"
import type { CanonicalEvent } from "./canonical-events.ts"

const START: AnthropicStreamEvent = { type: "message_start", message: { id: "m", model: "m" } }
const TEXT: AnthropicStreamEvent[] = [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "part" } },
]
const THINKING: AnthropicStreamEvent[] = [
  { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
]
const OPEN_CALL: AnthropicStreamEvent[] = [
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "call_1", name: "Probe", input: {} },
  },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } },
]
const TEXT_STOP: AnthropicStreamEvent = { type: "content_block_stop", index: 0 }
const stop = (stop_reason: string | null): AnthropicStreamEvent => ({
  type: "message_delta",
  delta: { stop_reason },
})
/** A `message_delta` whose `stop_reason` field is absent, not null. */
const NO_STOP_REASON = { type: "message_delta", delta: {} } as AnthropicStreamEvent

async function translate(
  wire: AnthropicStreamEvent[],
  opts?: TranslateAnthropicOptions,
): Promise<CanonicalEvent[]> {
  async function* source(): AsyncIterable<AnthropicStreamEvent> {
    yield* wire
  }
  const out: CanonicalEvent[] = []
  for await (const ev of translateAnthropicStream(source(), opts)) out.push(ev)
  return out
}

const errors = (events: CanonicalEvent[]) => events.filter((ev) => ev.type === "stream_error")
const stops = (events: CanonicalEvent[]) => events.filter((ev) => ev.type === "message_stop")

describe("translateAnthropicStream: a clean close with no message_stop", () => {
  const cuts: Array<[string, AnthropicStreamEvent[]]> = [
    ["after text", [START, ...TEXT]],
    ["in thinking", [START, ...THINKING]],
    ["in a tool call", [START, ...OPEN_CALL]],
    ["with no output", [START]],
    ["with no event", []],
    ["after a message_delta with no stop reason", [START, ...TEXT, stop(null)]],
  ]
  for (const [name, wire] of cuts) {
    it(`${name}: one error, as the last event`, async () => {
      const events = await translate(wire)
      expect(errors(events)).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({
        type: "stream_error",
        retryable: true,
        category: "api",
        upstreamType: "stream_closed_without_terminal",
        noPartialText: true,
        cause: {
          message:
            wire.length === 0
              ? "The server sent an empty reply"
              : "Anthropic stream closed without message_stop",
        },
      })
    })
  }

  it("a lost frame with no tool call does not hide the cut", async () => {
    expect(errors(await translate([START, ...TEXT], { frameLost: () => true }))).toHaveLength(1)
  })
})

describe("translateAnthropicStream: no second end", () => {
  it("after message_stop", async () => {
    const stopped = await translate([START, ...TEXT, stop("end_turn"), { type: "message_stop" }])
    expect(stopped.at(-1)).toEqual({ type: "message_stop" })
    expect(errors(stopped)).toEqual([])
    // The end is `message_stop`, not the stop reason.
    expect(errors(await translate([START, ...TEXT, { type: "message_stop" }]))).toEqual([])
  })

  it("after an error event: only the error of the provider", async () => {
    const overloaded: AnthropicStreamEvent = {
      type: "error",
      error: { type: "overloaded_error", message: "busy" },
    }
    expect(errors(await translate([START, ...TEXT, overloaded]))).toMatchObject([
      { upstreamType: "overloaded_error", category: "overloaded" },
    ])
  })

  it("after a stop reason, with each block closed: the reply is complete", async () => {
    const events = await translate([START, ...TEXT, TEXT_STOP, stop("end_turn")])
    expect(events.at(-2)).toMatchObject({ type: "message_delta", stopReason: "end_turn" })
    expect(events.at(-1)).toEqual({ type: "message_stop" })
    expect(stops(events)).toHaveLength(1)
    expect(errors(events)).toEqual([])
  })
})

describe("translateAnthropicStream: an unknown stop reason", () => {
  it("is still an end with the reason error", async () => {
    const events = await translate([START, ...TEXT, TEXT_STOP, stop("new_reason")])
    expect(events.at(-2)).toMatchObject({ type: "message_delta", stopReason: "error" })
    expect(events.at(-1)).toEqual({ type: "message_stop" })
  })
})

describe("translateAnthropicStream: a stop reason does not hide a cut", () => {
  const frameLost = () => true
  const cuts: Array<[string, AnthropicStreamEvent[], TranslateAnthropicOptions]> = [
    ["a lost frame", [START, ...TEXT, TEXT_STOP, stop("end_turn")], { frameLost }],
    ["no stop_reason field", [START, ...TEXT, TEXT_STOP, NO_STOP_REASON], {}],
    ["an open text block", [START, ...TEXT, stop("end_turn")], {}],
    ["an open tool call", [START, ...OPEN_CALL, stop("tool_use")], {}],
  ]
  for (const [name, wire, opts] of cuts) {
    it(`${name}: one error and no message_stop`, async () => {
      const events = await translate(wire, opts)
      expect(stops(events)).toEqual([])
      expect(errors(events)).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ upstreamType: "stream_closed_without_terminal" })
    })
  }
})

describe("translateAnthropicStream: the retry limit of a cut", () => {
  const PING: AnthropicStreamEvent = { type: "ping" }
  const code = "no_answer"

  for (const [name, wire] of [
    ["only message_start", [START]],
    ["a ping and message_start", [PING, START]],
    ["in thinking", [START, ...THINKING]],
    ["in an empty text block", [START, ...TEXT.slice(0, 1)]],
    ["in thinking, with no message_start", THINKING],
    ["in a tool call", [START, ...OPEN_CALL]],
  ] as const) {
    it(`${name}: no answer came, so the retries have a limit`, async () => {
      const [error] = errors(await translate([...wire]))
      expect(error).toMatchObject({
        noPartialText: true,
        cause: {
          code,
          unknownProviderCode: code,
          hint: expect.stringContaining("closed the stream with no answer"),
        },
      })
    })
  }

  for (const [name, wire] of [
    ["no event", []],
    ["only pings", [PING, PING]],
    ["text", [START, ...TEXT]],
    ["text, then a tool call", [START, ...TEXT, TEXT_STOP, ...OPEN_CALL]],
  ] as const) {
    it(`${name}: no limit`, async () => {
      const [error] = errors(await translate([...wire]))
      expect(error).toMatchObject({ noPartialText: true })
      expect(error).not.toHaveProperty("cause.unknownProviderCode")
      if (wire[0]?.type === "message_start") expect(error).not.toHaveProperty("cause.retryDetail")
      else expect(error).toHaveProperty("cause.retryDetail", "empty_reply")
    })
  }
})

describe("translateAnthropicStream: a cut with lost tool data", () => {
  const code = "unfinished_tool_call"

  for (const [name, wire] of [
    ["in a tool call", [START, ...OPEN_CALL]],
    ["after the stop reason", [START, ...OPEN_CALL, stop("tool_use")]],
  ] as const) {
    it(`${name}: the loss, then one error with a retry limit`, async () => {
      const events = await translate([...wire], { frameLost: () => true })
      expect(events.at(-2)).toMatchObject({ type: "message_delta", lostToolData: true })
      expect(events.at(-1)).toMatchObject({
        type: "stream_error",
        upstreamType: "stream_closed_without_terminal",
        cause: { code, unknownProviderCode: code },
      })
      expect(errors(events)).toHaveLength(1)
      expect(stops(events)).toEqual([])
      expect(events.some((ev) => ev.type === "tool_use_stop")).toBe(false)
    })
  }

  it("with text before the call: the retry limit stays", async () => {
    const wire = [START, ...TEXT, TEXT_STOP, ...OPEN_CALL]
    const [error] = errors(await translate(wire, { frameLost: () => true }))
    expect(error).toMatchObject({ cause: { code, unknownProviderCode: code } })
  })
})
