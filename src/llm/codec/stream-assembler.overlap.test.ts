/**
 * Tool calls that overlap in one stream. Each delta and each stop must go to
 * the call of its own block index, or a tool runs with the arguments of a
 * different call. A call with no stop never runs, and the guard reads the
 * input that is really used.
 *
 * @module llm/codec/stream-assembler.overlap.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent, StopReason, ToolInputSource } from "../canonical-events.ts"
import { readAttemptProgress } from "../transport/attempt-progress.ts"
import { classifyError } from "../transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../transport/stream-delta.ts"

import { assembleStreamedResponse } from "./stream-assembler.ts"

const usage = { inputTokens: 1, outputTokens: 1 }

async function run(...events: CanonicalEvent[]) {
  async function* source(): AsyncIterable<CanonicalEvent> {
    yield { type: "message_start", messageId: "m", modelId: "test-model", initialUsage: usage }
    yield* events
  }
  const gen = assembleStreamedResponse(source())
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

/** The error of a run that must fail. */
async function failure(...events: CanonicalEvent[]): Promise<Error & Record<string, unknown>> {
  try {
    await run(...events)
  } catch (err) {
    return err as Error & Record<string, unknown>
  }
  throw new Error("the run did not fail")
}

const start = (index: number): CanonicalEvent => ({
  type: "tool_use_start",
  index,
  id: `call_${index}`,
  name: `Demo${index}`,
})
const delta = (index: number, partialJson: string): CanonicalEvent => ({
  type: "tool_use_input_delta",
  index,
  partialJson,
})
const stop = (index: number, input?: unknown, inputSource?: ToolInputSource): CanonicalEvent => ({
  type: "tool_use_stop",
  index,
  input,
  ...(inputSource ? { inputSource } : {}),
})
const end = (stopReason: StopReason | null = "tool_use"): CanonicalEvent[] => [
  { type: "message_delta", stopReason, usage },
  { type: "message_stop" },
]
const EOF: CanonicalEvent = {
  type: "stream_error",
  retryable: true,
  category: "api",
  upstreamType: "stream_closed_without_terminal",
  cause: new Error("truncated"),
}
const call = (index: number, input: Record<string, unknown>) => ({
  type: "tool_use" as const,
  id: `call_${index}`,
  name: `Demo${index}`,
  input,
})
const text = (value: string) => ({ type: "text" as const, text: value })

afterEach(() => resetStreamDeltaAccumulator())

describe("overlapping tool calls keep their own input", () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`input on the stop only, stop order ${order.join(", ")}`, async () => {
      const response = await run(start(0), start(1), ...order.map((n) => stop(n, { n })), ...end())
      expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 })])
      expect(response.truncatedToolBatch).toBeUndefined()
    })

    it(`interleaved deltas, stop order ${order.join(", ")}`, async () => {
      const response = await run(
        start(0),
        delta(0, '{"n":'),
        start(1),
        delta(1, '{"n"'),
        delta(0, "0}"),
        delta(1, ":1}"),
        ...order.map((n) => stop(n)),
        ...end(),
      )
      expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 })])
    })
  }

  it("three calls, stored in start order", async () => {
    const response = await run(
      start(0),
      start(1),
      delta(1, '{"n":1}'),
      start(2),
      delta(2, '{"n":'),
      stop(1),
      delta(0, '{"n":0}'),
      delta(2, "2}"),
      stop(2),
      stop(0),
      ...end(),
    )
    expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 }), call(2, { n: 2 })])
  })

  it("a call with no arguments does not get the input of a different call", async () => {
    // Chat Completions: all the stops come together at the finish reason.
    const response = await run(
      start(0),
      delta(0, '{"n":0}'),
      start(1),
      stop(0, { n: 0 }),
      stop(1, {}),
      ...end(),
    )
    expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, {})])
  })

  it("text and signed thinking between open calls", async () => {
    const response = await run(
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "before" },
      start(1),
      delta(1, '{"n":'),
      // The deferred stop of a text block that the call start already stored.
      { type: "text_stop", index: 0, finalText: "before" },
      { type: "text_start", index: 2 },
      { type: "text_delta", index: 2, text: "between" },
      start(3),
      { type: "text_stop", index: 2, finalText: "between" },
      { type: "thinking_start", index: 4 },
      { type: "thinking_delta", index: 4, text: "plan" },
      delta(1, "1}"),
      { type: "thinking_signature", index: 4, signature: "sig" },
      { type: "thinking_stop", index: 4 },
      stop(3, { n: 3 }),
      stop(1),
      ...end(),
    )
    expect(response.blocks).toEqual([
      text("before"),
      call(1, { n: 1 }),
      text("between"),
      call(3, { n: 3 }),
      { type: "thinking", thinking: "plan", signature: "sig" },
    ])
    expect(response.text).toBe("beforebetween")
  })

  it("one normal sequence", async () => {
    const response = await run(
      start(0),
      delta(0, '{"n":0}'),
      stop(0, { n: 0 }),
      start(1),
      stop(1, { n: 1 }),
      ...end(),
    )
    expect(response.stopReason).toBe("tool_use")
    expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 })])
  })
})

/** Each end that is not `max_tokens` and gives no reason for an early end. */
const NORMAL_ENDS = [null, "tool_use", "end_turn"] as const

describe("an event for an index that never started rejects the batch", () => {
  const orphans: Array<[string, CanonicalEvent]> = [
    ["delta", delta(7, '{"n":7}')],
    ["stop", stop(7, { n: 7 })],
  ]
  for (const [kind, orphan] of orphans) {
    it(`${kind}, max_tokens: marks the batch as truncated`, async () => {
      const response = await run(start(0), stop(0, { n: 0 }), orphan, ...end("max_tokens"))
      expect(response.truncatedToolBatch).toBe(true)
      expect(response.stopReason).toBe("max_tokens")
    })

    for (const reason of NORMAL_ENDS) {
      it(`${kind}, stop reason ${reason}: no closed call is salvaged, and a retry is safe`, async () => {
        const err = await failure(start(0), stop(0, { n: 0 }), orphan, ...end(reason))
        expect(classifyError(err)).toMatchObject({
          errorClass: "transient",
          unknownProviderCode: "unfinished_tool_call",
        })
        expect(readAttemptProgress(err)).toMatchObject({ completedToolCalls: 0 })
      })
    }

    it(`${kind}, before the start of an other call`, async () => {
      const err = await failure(orphan, start(0), stop(0, { n: 0 }), ...end())
      expect(err.streamErrorType).toBe("stream_closed_without_terminal")
    })

    it(`${kind}, stream cut: no closed call is salvaged`, async () => {
      const err = await failure(start(0), stop(0, { n: 0 }), orphan, EOF)
      expect(classifyError(err)?.errorClass).toBe("transient")
      expect(classifyError(err)?.unknownProviderCode).toBeUndefined()
    })
  }

  it("keeps the text and removes the calls", async () => {
    const response = await run(
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "hello" },
      start(1),
      stop(1, { n: 1 }),
      delta(7, "{"),
      ...end(),
    )
    expect(response.blocks).toEqual([text("hello")])
    expect(response.stopReason).toBe("end_turn")
    expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
  })
})

describe("a late event for a closed index changes no call", () => {
  it("second stop, and a delta after the stop", async () => {
    const response = await run(
      start(0),
      start(1),
      stop(0, { n: 0 }),
      stop(0, { n: 9 }),
      delta(0, '{"n":9}'),
      stop(1, { n: 1 }),
      ...end(),
    )
    expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 })])
  })

  it("a second stop does not count as a completed call", async () => {
    const err = await failure(start(0), start(1), stop(0, { n: 0 }), stop(0, { n: 0 }), {
      type: "stream_error",
      retryable: true,
      category: "overloaded",
    })
    expect(readAttemptProgress(err)).toMatchObject({ completedToolCalls: 1 })
  })

  it("a second start for an open index fails", async () => {
    const err = await failure(start(0), start(0), stop(0, { n: 0 }), ...end())
    expect(err.message).toContain("same index")
  })

  it("an index can be used again after its stop", async () => {
    const response = await run(
      start(0),
      stop(0, { n: 0 }),
      { type: "tool_use_start", index: 0, id: "call_1", name: "Demo1" },
      stop(0, { n: 1 }),
      ...end(),
    )
    expect(response.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 })])
  })
})

describe("the guard is per open call", () => {
  const hidden = String.fromCodePoint(0x200b).repeat(40)

  it("a trip names its own call and carries the progress", async () => {
    const err = await failure(
      start(0),
      stop(0, { n: 0 }),
      start(1),
      start(2),
      delta(1, '{"id":"'),
      delta(2, '{"n":2}'),
      ...Array.from({ length: 20 }, () => delta(1, hidden)),
      stop(2),
      ...end(),
    )
    expect(err.streamErrorType).toBe("tool_args_runaway")
    expect(err.tool).toBe("Demo1")
    expect(readAttemptProgress(err)).toMatchObject({
      completedToolCalls: 1,
      lastEventType: "tool_use_input_delta",
    })
  })

  it("a one-shot input trips the guard of its own call", async () => {
    const err = await failure(start(0), start(1), stop(0, { id: hidden.repeat(20) }), ...end())
    expect(err.streamErrorType).toBe("tool_args_runaway")
    expect(err.tool).toBe("Demo0")
  })

  // The guard must read the input that is used, also when the deltas are not valid.
  for (const first of [undefined, "", "{"]) {
    for (const interleaved of [false, true]) {
      it(`checks the stop input after delta ${first}, interleaved ${interleaved}`, async () => {
        const err = await failure(
          start(0),
          ...(interleaved ? [start(1)] : []),
          ...(first === undefined ? [] : [delta(0, first)]),
          ...(interleaved ? [delta(1, "{}"), stop(1)] : []),
          stop(0, { value: "A".repeat(65_536) }, "final"),
          ...end(),
        )
        expect(err.streamErrorType).toBe("tool_args_runaway")
        expect(err.tool).toBe("Demo0")
      })
    }
  }
})

describe("a call with no stop never runs, also after message_stop", () => {
  for (const reason of NORMAL_ENDS) {
    for (const json of ['{"n":0}', '{"n":', ""]) {
      it(`stop reason ${reason}, arguments ${json || "(empty)"}: retry`, async () => {
        const err = await failure(start(0), delta(0, json), ...end(reason))
        expect(classifyError(err)).toMatchObject({
          errorClass: "transient",
          cause: "stream_closed_without_terminal",
        })
        expect(readAttemptProgress(err)).toMatchObject({ completedToolCalls: 0 })
      })
    }

    it(`stop reason ${reason}: only the finished call runs`, async () => {
      const response = await run(
        start(0),
        delta(0, '{"n":9}'),
        start(1),
        stop(1, { n: 1 }),
        ...end(reason),
      )
      expect(response.blocks).toEqual([call(1, { n: 1 })])
      expect(response.stopReason).toBe("tool_use")
      expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
      // A salvaged reply gets no history id.
      expect(response.providerMessageId).toBeUndefined()
    })
  }

  it("keeps the text and drops the call", async () => {
    const response = await run(
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "hello" },
      start(1),
      delta(1, '{"n":1}'),
      ...end(null),
    )
    expect(response.blocks).toEqual([text("hello")])
    expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
  })

  it("the retry limit applies only after message_stop", async () => {
    const ended = await failure(start(0), ...end(null))
    expect(classifyError(ended)?.unknownProviderCode).toBe("unfinished_tool_call")
    // Anthropic at a real cut: no message_delta and no message_stop.
    const cut = await failure(start(0), delta(0, '{"n":0}'))
    expect(classifyError(cut)).toMatchObject({ errorClass: "transient" })
    expect(classifyError(cut)?.unknownProviderCode).toBeUndefined()
  })
})

describe("an early end with an incomplete batch keeps no tool call", () => {
  for (const reason of [
    "refusal",
    "content_filter",
    "pause_turn",
    "context_window_exceeded",
    "schema_enforcement_failed",
  ] as const) {
    const incomplete: Array<[string, CanonicalEvent[]]> = [
      ["the last call open", [start(1), stop(1, { n: 1 }), start(2), delta(2, '{"n":2}')]],
      ["the first call open", [start(1), start(2), stop(2, { n: 2 })]],
      ["an orphan", [start(1), stop(1, { n: 1 }), delta(7, "{")]],
    ]
    for (const [name, calls] of incomplete) {
      it(`${reason}, ${name}`, async () => {
        const response = await run(
          { type: "thinking_start", index: 9 },
          { type: "thinking_delta", index: 9, text: "plan" },
          { type: "thinking_signature", index: 9, signature: "sig" },
          { type: "thinking_stop", index: 9 },
          { type: "text_start", index: 0 },
          { type: "text_delta", index: 0, text: "hello" },
          ...calls,
          ...end(reason),
        )
        expect(response.stopReason).toBe(reason)
        expect(response.stopDetails).toBeNull()
        expect(response.blocks).toEqual([
          { type: "thinking", thinking: "plan", signature: "sig" },
          text("hello"),
        ])
      })
    }

    it(`${reason}, a complete batch does not change`, async () => {
      const response = await run(start(0), start(1), stop(1, { n: 1 }), stop(0), ...end(reason))
      expect(response.stopReason).toBe(reason)
      expect(response.blocks).toEqual([call(0, {}), call(1, { n: 1 })])
    })
  }
})

describe("a stream that ends with an open call", () => {
  it("max_tokens marks the batch when an earlier call stays open", async () => {
    const response = await run(
      start(0),
      delta(0, '{"n":'),
      start(1),
      stop(1, { n: 1 }),
      ...end("max_tokens"),
    )
    expect(response.truncatedToolBatch).toBe(true)
    expect(response.blocks).toEqual([call(0, {}), call(1, { n: 1 })])
  })

  it("max_tokens does not mark a batch in which all calls closed", async () => {
    const response = await run(
      start(0),
      start(1),
      stop(1, { n: 1 }),
      stop(0, { n: 0 }),
      ...end("max_tokens"),
    )
    expect(response.truncatedToolBatch).toBeUndefined()
  })

  for (const [open, closed] of [
    [0, 1],
    [1, 0],
  ] as const) {
    it(`EOF runs only the closed call, call ${open} open`, async () => {
      // The JSON of the open call is valid. That does not prove that it is complete.
      const response = await run(
        start(0),
        start(1),
        delta(open, '{"n":9}'),
        stop(closed, { n: closed }),
        EOF,
      )
      expect(response.stopReason).toBe("tool_use")
      expect(response.blocks).toEqual([call(closed, { n: closed })])
    })
  }

  it("EOF with only open calls runs nothing", async () => {
    const err = await failure(start(0), delta(0, '{"n":0}'), start(1), EOF)
    expect(err.streamErrorType).toBe("stream_closed_without_terminal")
    expect(readAttemptProgress(err)).toMatchObject({ completedToolCalls: 0 })
  })

  it("EOF with text and open calls keeps only the text", async () => {
    const response = await run(
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "hello" },
      start(1),
      delta(1, '{"n":1}'),
      start(2),
      EOF,
    )
    expect(response.stopReason).toBe("end_turn")
    expect(response.blocks).toEqual([text("hello")])
  })
})

describe("a stop reason that arrived before the stream was lost", () => {
  const delta0 = (stopReason: StopReason | null): CanonicalEvent => ({
    type: "message_delta",
    stopReason,
    usage,
  })
  const words: CanonicalEvent[] = [
    { type: "text_start", index: 2 },
    { type: "text_delta", index: 2, text: "hello" },
    { type: "text_stop", index: 2 },
  ]
  const oneOpen = [start(0), start(1), ...words, stop(1, { n: 1 })]
  const allClosed = [...oneOpen, stop(0, { n: 0 })]

  it("max_tokens, one call open: the batch is truncated", async () => {
    const response = await run(...oneOpen, delta0("max_tokens"), EOF)
    expect(response.stopReason).toBe("max_tokens")
    expect(response.truncatedToolBatch).toBe(true)
    expect(response.text).toBe("hello")
  })

  it("max_tokens, all calls closed: the same as with no loss", async () => {
    const lost = await run(...allClosed, delta0("max_tokens"), EOF)
    const normal = await run(...allClosed, delta0("max_tokens"))
    expect(lost).toEqual(normal)
    expect(lost.stopReason).toBe("max_tokens")
  })

  for (const reason of [
    "refusal",
    "content_filter",
    "pause_turn",
    "context_window_exceeded",
    "schema_enforcement_failed",
  ] as const) {
    for (const [name, events] of [
      ["one call open", oneOpen],
      ["all calls closed", allClosed],
    ] as const) {
      it(`${reason}, ${name}: keeps the reason and no call`, async () => {
        const response = await run(...events, delta0(reason), EOF)
        expect(response.stopReason).toBe(reason)
        expect(response.stopDetails).toBeNull()
        expect(response.blocks).toEqual([text("hello")])
        expect(response.providerMessageId).toBeUndefined()
      })
    }
  }

  for (const reason of ["tool_use", null] as const) {
    it(`${reason}: the closed calls are salvaged`, async () => {
      const open = await run(...oneOpen, delta0(reason), EOF)
      expect(open.stopReason).toBe("tool_use")
      expect(open.blocks).toEqual([call(1, { n: 1 }), text("hello")])
      const closed = await run(...allClosed, delta0(reason), EOF)
      expect(closed.stopReason).toBe("tool_use")
      expect(closed.blocks).toEqual([call(0, { n: 0 }), call(1, { n: 1 }), text("hello")])
    })
  }

  it("a different stream error still fails", async () => {
    const err = await failure(...oneOpen, delta0("max_tokens"), {
      type: "stream_error",
      retryable: true,
      category: "overloaded",
    })
    expect(err.streamErrorType).toBe("overloaded_error")
  })
})
