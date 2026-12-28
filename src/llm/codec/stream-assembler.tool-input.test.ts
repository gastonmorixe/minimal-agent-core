/**
 * Tool arguments that are not a JSON object, through the
 * assembler. The wire formats are in the plugins repo
 * (`tests/malformed-tool-input`). The block gets `{}` as its input (the next
 * request needs an object), and `toolInputFaults` names the call, so the loop
 * does not run it.
 *
 * @module llm/codec/stream-assembler.tool-input.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent, StopReason, ToolInputSource } from "../canonical-events.ts"
import { classifyError } from "../transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../transport/stream-delta.ts"

import { assembleStreamedResponse } from "./stream-assembler.ts"

afterEach(() => resetStreamDeltaAccumulator())

/** The end of a reply: the calls are complete, or the output limit cut it. */
type End = "tools" | "limit"
/** Canonical events of a reply with one call for each entry of `args`. */
type Format = (args: readonly string[], end: End) => AsyncIterable<CanonicalEvent>

async function* list<T>(items: readonly T[]): AsyncIterable<T> {
  yield* items
}

const deltas: Format = (args, end) =>
  list<CanonicalEvent>([
    ...args.flatMap((partialJson, index): CanonicalEvent[] => [
      { type: "tool_use_start", index, id: `call_${index}`, name: "Probe" },
      { type: "tool_use_input_delta", index, partialJson },
      // The output limit cuts the last call: it has no stop.
      ...(end === "limit" && index === args.length - 1
        ? []
        : [{ type: "tool_use_stop" as const, index }]),
    ]),
    {
      type: "message_delta",
      stopReason: end === "tools" ? "tool_use" : "max_tokens",
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    { type: "message_stop" },
  ])

/** An adapter that reports the arguments only on the stop, as text or as a value. */
const stopOnly =
  (read: (raw: string) => unknown): Format =>
  (args, end) =>
    list<CanonicalEvent>([
      ...args.flatMap((raw, index): CanonicalEvent[] => [
        { type: "tool_use_start", index, id: `call_${index}`, name: "Probe" },
        { type: "tool_use_stop", index, input: read(raw) },
      ]),
      {
        type: "message_delta",
        stopReason: end === "tools" ? "tool_use" : "max_tokens",
        ...(end === "limit" ? { truncatedToolBatch: true } : {}),
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      { type: "message_stop" },
    ])

async function assemble(events: AsyncIterable<CanonicalEvent>) {
  const gen = assembleStreamedResponse(events)
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

const call = (index: number, input: Record<string, unknown>) => ({
  type: "tool_use" as const,
  id: `call_${index}`,
  name: "Probe",
  input,
})

const BROKEN = [
  ['{"x":', "invalid JSON"],
  ['{"x":1}}', "invalid JSON"],
  ["{x:1}", "invalid JSON"],
  ["null", "null"],
  ["[1]", "array"],
  ['"text"', "string"],
  ["3", "number"],
  ["true", "boolean"],
] as const

describe("arguments in the deltas", () => {
  for (const [raw, fault] of BROKEN) {
    it(`${raw}: the call is marked, and a valid call of the reply is not`, async () => {
      const response = await assemble(deltas([raw, '{"n":1}'], "tools"))
      expect(response.stopReason).toBe("tool_use")
      expect(response.blocks).toEqual([call(0, {}), call(1, { n: 1 })])
      expect(response.toolInputFaults).toEqual([{ id: "call_0", got: fault }])
    })

    it(`${raw} at the output limit: the batch stays truncated`, async () => {
      const response = await assemble(deltas(['{"n":1}', raw], "limit"))
      expect(response.stopReason).toBe("max_tokens")
      expect(response.truncatedToolBatch).toBe(true)
    })
  }

  for (const raw of ["", " ", "\n\t", "{}"]) {
    it(`${JSON.stringify(raw)} is a call with no arguments`, async () => {
      const response = await assemble(deltas([raw], "tools"))
      expect(response.blocks).toEqual([call(0, {})])
      expect(response.toolInputFaults).toBeUndefined()
    })
  }
})

describe("arguments only on the stop event", () => {
  it("the value of the provider is checked too", async () => {
    for (const [raw, fault] of BROKEN) {
      if (fault === "invalid JSON") continue
      const response = await assemble(stopOnly(JSON.parse)([raw], "tools"))
      expect(response.blocks).toEqual([call(0, {})])
      expect(response.toolInputFaults).toEqual([{ id: "call_0", got: fault }])
    }
  })

  it("a `_raw` marker of an older translator is a fault, and its text is not in the input", async () => {
    const marker = stopOnly((_raw) => ({ _raw }))
    const response = await assemble(marker(['{"x":', "", "[1]"], "tools"))
    expect(response.blocks).toEqual([call(0, {}), call(1, {}), call(2, {})])
    expect(response.toolInputFaults).toEqual([
      { id: "call_0", got: "invalid JSON" },
      { id: "call_2", got: "invalid JSON" },
    ])
  })
})

describe("the output limit cuts a call, and the provider still sends its stop", () => {
  it("the batch is truncated, so no call of it runs", async () => {
    const cut = (partialJson: string) =>
      assemble(
        list<CanonicalEvent>([
          { type: "tool_use_start", index: 0, id: "call_0", name: "Probe" },
          { type: "tool_use_input_delta", index: 0, partialJson },
          { type: "tool_use_stop", index: 0 },
          {
            type: "message_delta",
            stopReason: "max_tokens",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
          { type: "message_stop" },
        ]),
      )
    expect((await cut('{"x":')).truncatedToolBatch).toBe(true)
    // A complete call before the limit still runs.
    expect((await cut('{"x":1}')).truncatedToolBatch).toBeUndefined()
  })
})

describe("a reply that lost a part of its data", () => {
  const events = (stopReason: StopReason | null, text = false): CanonicalEvent[] => [
    ...(text
      ? ([
          { type: "text_start", index: 9 },
          { type: "text_delta", index: 9, text: "hi" },
          { type: "text_stop", index: 9 },
        ] as const)
      : []),
    { type: "tool_use_start", index: 0, id: "call_0", name: "Probe" },
    { type: "tool_use_stop", index: 0, input: { n: 1 } },
    {
      type: "message_delta",
      stopReason,
      lostToolData: true,
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    { type: "message_stop" },
  ]

  it("runs no closed call, and the retry of the error is limited", async () => {
    for (const reason of ["tool_use", "end_turn", null] as const) {
      const err = await assemble(list(events(reason))).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(classifyError(err)).toMatchObject({
        errorClass: "transient",
        unknownProviderCode: "unfinished_tool_call",
      })
    }
  })

  it("keeps the text, and the recovery of the output limit", async () => {
    const kept = await assemble(list(events("tool_use", true)))
    expect(kept.blocks).toEqual([{ type: "text", text: "hi" }])
    expect(kept.stopDetails?.type).toBe("stream_closed_without_terminal")
    expect((await assemble(list(events("max_tokens")))).truncatedToolBatch).toBe(true)
    const refused = await assemble(list(events("refusal")))
    expect([refused.stopReason, refused.blocks]).toEqual(["refusal", []])
  })
})

describe("broken deltas and a value on the stop event", () => {
  const events = (input: unknown, inputSource?: ToolInputSource): CanonicalEvent[] => [
    { type: "tool_use_start", index: 0, id: "call_0", name: "Probe" },
    { type: "tool_use_input_delta", index: 0, partialJson: '{"x":' },
    { type: "tool_use_stop", index: 0, input, ...(inputSource ? { inputSource } : {}) },
    { type: "message_delta", stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1 } },
    { type: "message_stop" },
  ]

  it("the final value of the server replaces the deltas", async () => {
    const response = await assemble(list(events({ x: 1 }, "final")))
    expect(response.blocks).toEqual([call(0, { x: 1 })])
    expect(response.toolInputFaults).toBeUndefined()
  })

  it("an empty object does not hide the fault", async () => {
    for (const input of [{}, { x: 1 }, undefined, null, { _raw: '{"x":' }]) {
      const response = await assemble(list(events(input)))
      expect(response.blocks).toEqual([call(0, {})])
      expect(response.toolInputFaults).toEqual([{ id: "call_0", got: "invalid JSON" }])
    }
  })
})
