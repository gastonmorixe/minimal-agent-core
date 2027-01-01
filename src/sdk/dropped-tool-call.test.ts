/**
 * A reply that ended inside a tool call. Core drops the call, keeps the text
 * and continues the turn. The continuing notice then says `droppedToolCall`,
 * so a host knows that the text came before a tool call and is not a piece of
 * the final answer. The events go through the real assembler and agent loop.
 *
 * @module sdk/dropped-tool-call.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../../plugin-api/src/llm/canonical-events.ts"
import type { TurnNotice } from "../agent/turn-notice.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../llm/transport/stream-delta.ts"

import { AgentCore } from "./agent-core.ts"
import { continuingNotice } from "./continuation.ts"
import { toWireNotice } from "./wire-events.ts"

afterEach(() => resetStreamDeltaAccumulator())

const usage = { inputTokens: 1, outputTokens: 1 }
const TEXT: CanonicalEvent[] = [
  { type: "text_start", index: 0 },
  { type: "text_delta", index: 0, text: "I look." },
  { type: "text_stop", index: 0 },
]
const START: CanonicalEvent = { type: "tool_use_start", index: 1, id: "call_1", name: "Probe" }
const OPEN: CanonicalEvent[] = [
  START,
  { type: "tool_use_input_delta", index: 1, partialJson: '{"path":"/a' },
]
const CLOSED: CanonicalEvent[] = [START, { type: "tool_use_stop", index: 1, input: {} }]
const LIMIT: CanonicalEvent[] = [
  { type: "message_delta", stopReason: "max_tokens", usage },
  { type: "message_stop" },
]
const EOF: CanonicalEvent = {
  type: "stream_error",
  retryable: true,
  category: "api",
  upstreamType: "stream_closed_without_terminal",
}
const DONE: CanonicalEvent[] = [
  { type: "message_delta", stopReason: "end_turn", usage },
  { type: "message_stop" },
]

/** Run one turn: `first`, then a normal reply. Returns the continuing notices. */
async function continuing(first: readonly CanonicalEvent[]): Promise<TurnNotice[]> {
  const notices: TurnNotice[] = []
  let requests = 0
  const core = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    syntheticTextProviders: [
      { kinds: ["continue.max_tokens", "continue.stream_interrupted"], text: () => "go on" },
    ],
    eventSink: {
      emit: (e) => {
        if (e.type === "notice" && e.notice.kind.endsWith("_continuing")) notices.push(e.notice)
      },
    },
    sendFn: () => {
      const events = requests++ === 0 ? first : [...TEXT, ...DONE]
      return assembleStreamedResponse(
        (async function* () {
          yield* events
        })(),
      )
    },
  })
  const gen = core.run("go")
  while (!(await gen.next()).done) {
    // drain
  }
  expect(requests).toBe(2)
  // No call of the reply is in the history.
  expect(JSON.stringify(core.history())).not.toContain("tool_use")
  return notices
}

const limitNotice = { kind: "max_tokens_continuing", severity: "warn", attempt: 1, cap: 5 }
const cutNotice = { kind: "stream_interrupted_continuing", severity: "warn", attempt: 1, cap: 1 }

describe("droppedToolCall on the continuing notice", () => {
  it("output limit inside a tool call", async () => {
    const got = await continuing([...TEXT, ...OPEN, ...LIMIT])
    expect(got).toEqual([{ ...limitNotice, droppedToolCall: true } as TurnNotice])
  })

  it("cut stream inside a tool call", async () => {
    const got = await continuing([...TEXT, ...OPEN, EOF])
    expect(got).toEqual([{ ...cutNotice, droppedToolCall: true } as TurnNotice])
  })

  it("the events stop inside a tool call, with no error event", async () => {
    const got = await continuing([...TEXT, ...OPEN])
    expect(got).toEqual([{ ...cutNotice, droppedToolCall: true } as TurnNotice])
  })

  it("cut stream after a closed call that is not safe (lost data)", async () => {
    const lost: CanonicalEvent = {
      type: "message_delta",
      stopReason: null,
      lostToolData: true,
      usage,
    }
    const got = await continuing([...TEXT, ...CLOSED, lost, EOF])
    expect(got).toEqual([{ ...cutNotice, droppedToolCall: true } as TurnNotice])
  })

  it("control: a reply with only text has no such field", async () => {
    expect(await continuing([...TEXT, ...LIMIT])).toEqual([limitNotice as TurnNotice])
    expect(await continuing([...TEXT, EOF])).toEqual([cutNotice as TurnNotice])
  })
})

describe("continuingNotice", () => {
  const streaks = { maxTokens: 1, interrupted: 0 }

  it("no response, or a response with no drop: the notice is as before", () => {
    const decision = {
      row: 3,
      kind: "continue",
      reason: "max_tokens",
      attempt: 1,
      streaks,
    } as const
    expect(continuingNotice(decision)).toEqual(limitNotice as TurnNotice)
    expect(continuingNotice(decision, {})).toEqual(limitNotice as TurnNotice)
  })

  it("row 14 never has the field: that reply is complete", () => {
    const decision = {
      row: 14,
      kind: "continue",
      reason: "tool_calls_not_run",
      attempt: 1,
      notRunReason: "undeclared_parameter",
      streaks,
    } as const
    expect(continuingNotice(decision, { droppedToolCall: true })).not.toHaveProperty(
      "droppedToolCall",
    )
  })

  it("the wire event carries the field in its detail", () => {
    const notice = { ...limitNotice, droppedToolCall: true } as TurnNotice
    expect(toWireNotice(notice)).toMatchObject({
      code: "max_tokens_continuing",
      detail: { attempt: 1, cap: 5, droppedToolCall: true },
    })
  })
})
