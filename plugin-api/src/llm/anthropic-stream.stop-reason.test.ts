/**
 * Anthropic `stop_reason` to the canonical StopReason. A known reason maps to
 * its canonical name. An unknown reason maps to "error".
 */

import { describe, expect, it } from "bun:test"

import { type AnthropicStreamEvent, translateAnthropicStream } from "./anthropic-stream.ts"

async function* fromArray(events: AnthropicStreamEvent[]): AsyncIterable<AnthropicStreamEvent> {
  for (const ev of events) yield ev
}

async function stopReasonOf(raw: string): Promise<string | null | undefined> {
  const events: AnthropicStreamEvent[] = [
    { type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 1 } } },
    { type: "message_delta", delta: { stop_reason: raw }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
  let out: string | null | undefined
  for await (const ev of translateAnthropicStream(fromArray(events))) {
    if (ev.type === "message_delta") out = ev.stopReason
  }
  return out
}

describe("translateAnthropicStream stop reason", () => {
  it("maps schema_enforcement_failed to its canonical name", async () => {
    expect(await stopReasonOf("schema_enforcement_failed")).toBe("schema_enforcement_failed")
  })

  it("maps model_context_window_exceeded to context_window_exceeded", async () => {
    expect(await stopReasonOf("model_context_window_exceeded")).toBe("context_window_exceeded")
  })

  it("maps an unknown reason to error", async () => {
    expect(await stopReasonOf("some_new_reason")).toBe("error")
  })
})
