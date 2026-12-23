/**
 * Unit tests for {@link assembleStreamedResponse} signal propagation.
 *
 * @module llm/codec/stream-assembler.test
 */
import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../canonical-events.ts"
import { resetStreamDeltaAccumulator } from "../transport/stream-delta.ts"

import { assembleStreamedResponse } from "./stream-assembler.ts"

async function* fromArray(events: CanonicalEvent[]): AsyncIterable<CanonicalEvent> {
  for (const e of events) yield e
}

async function drain(events: CanonicalEvent[]) {
  const gen = assembleStreamedResponse(fromArray(events))
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

afterEach(() => resetStreamDeltaAccumulator())

const usage = { inputTokens: 1, outputTokens: 1 }

describe("assembleStreamedResponse thinkingStripped", () => {
  it("propagates MessageStartEvent.thinkingStripped = true to StreamedResponse", async () => {
    const res = await drain([
      {
        type: "message_start",
        messageId: "msg_1",
        modelId: "test-model",
        initialUsage: usage,
        thinkingStripped: true,
      },
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "ok" },
      { type: "text_stop", index: 0 },
      { type: "message_delta", stopReason: "end_turn", usage },
      { type: "message_stop" },
    ])
    expect(res.thinkingStripped).toBe(true)
  })

  it("omits thinkingStripped when absent on MessageStartEvent", async () => {
    const res = await drain([
      {
        type: "message_start",
        messageId: "msg_2",
        modelId: "test-model",
        initialUsage: usage,
      },
      { type: "message_delta", stopReason: "end_turn", usage },
      { type: "message_stop" },
    ])
    expect(res.thinkingStripped).toBeUndefined()
    expect("thinkingStripped" in res).toBe(false)
  })

  it("omits thinkingStripped when false on MessageStartEvent", async () => {
    const res = await drain([
      {
        type: "message_start",
        messageId: "msg_3",
        modelId: "test-model",
        initialUsage: usage,
        thinkingStripped: false,
      },
      { type: "message_delta", stopReason: "end_turn", usage },
      { type: "message_stop" },
    ])
    expect(res.thinkingStripped).toBeUndefined()
    expect("thinkingStripped" in res).toBe(false)
  })
})
