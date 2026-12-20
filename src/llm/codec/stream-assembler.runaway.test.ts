/**
 * The stream assembler stops a runaway tool argument: streamed deltas trip
 * the guard, a one-shot `tool_use_stop.input` trips it, and the error has
 * the `tool_args_runaway` tag, the `transient` class and attempt progress.
 *
 * @module llm/codec/stream-assembler.runaway.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../canonical-events.ts"
import { readAttemptProgress } from "../transport/attempt-progress.ts"
import { classifyError } from "../transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../transport/stream-delta.ts"

import { assembleStreamedResponse, type StreamAssemblerHooks } from "./stream-assembler.ts"
import { toolArgLimitsFor } from "./tool-arg-guard.ts"

const ZWSP = String.fromCodePoint(0x200b)
const BOM = String.fromCodePoint(0xfeff)
const RAW_CF = /\p{Cf}/u

type Tagged = Error & Record<string, unknown>

/** Run the assembler. Gives the error (if any) and the number of events it pulled. */
async function run(
  events: CanonicalEvent[],
  hooks: StreamAssemblerHooks = {},
): Promise<{ err: Tagged | undefined; pulled: number; blocks: unknown[] }> {
  let pulled = 0
  async function* source(): AsyncIterable<CanonicalEvent> {
    for (const e of events) {
      pulled++
      yield e
    }
  }
  try {
    const gen = assembleStreamedResponse(source(), hooks)
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return { err: undefined, pulled, blocks: next.value.blocks }
  } catch (err) {
    return { err: err as Tagged, pulled, blocks: [] }
  }
}

const usage = { inputTokens: 1, outputTokens: 1 }
const head: CanonicalEvent[] = [
  { type: "message_start", messageId: "msg_1", modelId: "m", initialUsage: usage },
  { type: "tool_use_start", index: 0, id: "call_1", name: "Task" },
]
const tail: CanonicalEvent[] = [
  { type: "message_delta", stopReason: "tool_use", usage },
  { type: "message_stop" },
]

/** 2000 deltas of `U+200B U+FEFF`: far more than the guard lets through. */
function runawayDeltas(): CanonicalEvent[] {
  const out: CanonicalEvent[] = [
    { type: "tool_use_input_delta", index: 0, partialJson: '{"action":"start","id":"1a' },
  ]
  for (let i = 0; i < 2000; i++) {
    out.push({ type: "tool_use_input_delta", index: 0, partialJson: ZWSP + BOM })
  }
  return out
}

/** Varied text of `bytes` length, with no long run and no short repeated window. */
function variedText(bytes: number): string {
  const parts: string[] = []
  for (let i = 0, size = 0; size < bytes; i++) {
    const s = `${i.toString(36)}-abcdefghij;`
    parts.push(s)
    size += s.length
  }
  return parts.join("").slice(0, bytes)
}

afterEach(() => resetStreamDeltaAccumulator())

describe("assembleStreamedResponse tool-argument guard", () => {
  it("streamed deltas trip the guard and stop the stream early", async () => {
    const { err, pulled } = await run([...head, ...runawayDeltas(), ...tail])
    expect(err?.streamErrorType).toBe("tool_args_runaway")
    expect(err?.errorClass).toBe("transient")
    expect(err?.tool).toBe("Task")
    expect(err?.field).toBe("id")
    expect(err?.codePoints).toEqual(["U+200B", "U+FEFF"])
    expect(RAW_CF.test(String(err?.message))).toBe(false)
    // The guard trips within 64 code points: the provider stream is not drained.
    expect(pulled).toBeLessThan(100)
    expect(readAttemptProgress(err)).toMatchObject({ lastEventType: "tool_use_input_delta" })
  })

  it("a one-shot tool_use_stop.input trips the guard", async () => {
    const input = { action: "start", id: ZWSP.repeat(300) }
    const { err } = await run([...head, { type: "tool_use_stop", index: 0, input }, ...tail])
    expect(err?.streamErrorType).toBe("tool_args_runaway")
    expect(err?.field).toBe("id")
    expect(readAttemptProgress(err)).toBeDefined()
  })

  it("the retry policy classifies the error as transient with its tag", async () => {
    const { err } = await run([...head, ...runawayDeltas(), ...tail])
    const c = classifyError(err)
    expect(c?.errorClass).toBe("transient")
    expect(c?.cause).toBe("tool_args_runaway")
  })

  it("the per-tool limit hook raises the byte cap for one tool", async () => {
    const input = { content: variedText(300 * 1024) }
    const events = [...head, { type: "tool_use_stop", index: 0, input } as CanonicalEvent, ...tail]
    const capped = await run(events)
    expect(capped.err?.streamErrorType).toBe("tool_args_runaway")
    const raised = await run(events, { toolArgLimits: () => ({ maxBytes: 1024 * 1024 }) })
    expect(raised.err).toBeUndefined()
  })

  it("visible repeated text in a Write call passes the core limits", async () => {
    const content = `\n${" ".repeat(80)}${"-".repeat(300)}${"A".repeat(400)}${"ab".repeat(300)}`
    const json = JSON.stringify({ file_path: "/x.txt", content })
    const { err } = await run(
      [
        head[0] as CanonicalEvent,
        { type: "tool_use_start", index: 0, id: "call_1", name: "Write" },
        { type: "tool_use_input_delta", index: 0, partialJson: json },
        { type: "tool_use_stop", index: 0 },
        ...tail,
      ],
      { toolArgLimits: toolArgLimitsFor },
    )
    expect(err).toBeUndefined()
  })

  it("a clean call passes", async () => {
    const { err, blocks } = await run([
      ...head,
      { type: "tool_use_input_delta", index: 0, partialJson: '{"action":"start","id":"1a"}' },
      { type: "tool_use_stop", index: 0 },
      ...tail,
    ])
    expect(err).toBeUndefined()
    expect(blocks).toEqual([
      { type: "tool_use", id: "call_1", name: "Task", input: { action: "start", id: "1a" } },
    ])
  })
})
