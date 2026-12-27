/**
 * Runaway text, refusal, reasoning and tool-argument loops through the real
 * stream assembler and the agent loop: one retry with a note, then the turn
 * stops. A completed tool call of a stopped response never runs.
 *
 * @module sdk/agent-core.output-runaway.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type { SyntheticKind } from "../../plugin-api/src/types/synthetic-text.ts"
import type { CanonicalEvent } from "../llm/canonical-events.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import { toolArgLimitsFor } from "../llm/codec/tool-arg-guard.ts"
import { readAttemptProgress } from "../llm/transport/attempt-progress.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { CORE_TOOLS, toolManifest, writePackage } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import type { TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"

const usage = { inputTokens: 1, outputTokens: 1 }
const LOOP = "again ".repeat(4000)
/** Longer than the higher limit for tool arguments. */
const ARG_LOOP = "again ".repeat(6000)

const start: CanonicalEvent = {
  type: "message_start",
  messageId: "msg_1",
  modelId: "m",
  initialUsage: usage,
}
const end = (stopReason: "end_turn" | "tool_use"): CanonicalEvent[] => [
  { type: "message_delta", stopReason, usage },
  { type: "message_stop" },
]

/** `text` as deltas of 100 characters. */
const pieces = (text: string) => text.match(/[\s\S]{1,100}/g) ?? []

const textBlock = (text: string): CanonicalEvent[] => [
  { type: "text_start", index: 0 },
  ...pieces(text).map((t): CanonicalEvent => ({ type: "text_delta", index: 0, text: t })),
  { type: "text_stop", index: 0 },
]
const thinkingBlock = (text: string): CanonicalEvent[] => [
  { type: "thinking_start", index: 0 },
  ...pieces(text).map((t): CanonicalEvent => ({ type: "thinking_delta", index: 0, text: t })),
  { type: "thinking_stop", index: 0 },
]
const refusal = (text: string): CanonicalEvent[] =>
  pieces(text).map((t) => ({ type: "refusal_delta", text: t }))
const toolCall = (id: string, input: unknown): CanonicalEvent[] => [
  { type: "tool_use_start", index: 1, id, name: "Lookup" },
  ...pieces(JSON.stringify(input)).map(
    (partialJson): CanonicalEvent => ({ type: "tool_use_input_delta", index: 1, partialJson }),
  ),
  { type: "tool_use_stop", index: 1 },
]
const good = [start, ...textBlock("done"), ...end("end_turn")]

let root: string
let loader: PluginLoader

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true })
  root = mkdtempSync(resolve("tmp/output-runaway-"))
  const manifest = toolManifest("lookup", "Lookup", "./handler.ts")
  writePackage(root, manifest.id, manifest, {
    "handler.ts": `
      export default async function handler(ctx) {
        return { kind: "tool_result", content: "ran " + ctx.trigger.input.id, is_error: false }
      }
    `,
  })
  loader = await PluginLoader.load({
    userDir: root,
    roots: { project: [] },
    coreToolNames: CORE_TOOLS,
  })
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Run one turn. Reply `n` is `replies[n]`, and then the last one again. */
async function turn(replies: CanonicalEvent[][], opts: { note?: boolean } = {}) {
  let sends = 0
  const pulled: number[] = []
  const facts: Array<{ kind: SyntheticKind; facts: unknown }> = []
  const events: AgentEvent[] = []
  let now = 1_000_000
  const sendFn: TransportFn = (o) => {
    const reply = replies[Math.min(sends, replies.length - 1)] ?? []
    const n = sends++
    async function* wire() {
      for (const ev of reply) {
        pulled[n] = (pulled[n] ?? 0) + 1
        yield ev
      }
    }
    return assembleStreamedResponse(wire(), {
      toolArgLimits: toolArgLimitsFor,
      ...(o.onThinkingDelta ? { onThinkingDelta: o.onThinkingDelta } : {}),
    })
  }
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test" },
    loader,
    sendFn,
    syntheticTextProviders:
      opts.note === false
        ? []
        : [
            {
              kinds: ["runtime.output_runaway", "runtime.tool_args_runaway"],
              text: (kind, f) => {
                facts.push({ kind, facts: f })
                return "NOTE"
              },
            },
          ],
    eventSink: { emit: (e) => events.push(e) },
    retry: { clock: { now: () => now, sleep: async (ms) => void (now += ms) }, random: () => 0 },
  })
  const gen = core.run("go", { emitDeltas: true })
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  const result: TurnResult = step.value
  return { result, sends, pulled, facts, events, history: JSON.stringify(core.history()) }
}

const cases: ReadonlyArray<[string, CanonicalEvent[], Record<string, unknown>]> = [
  ["text", textBlock(LOOP), { where: "text", rule: "loop", limit: 8192, tool: "", field: "" }],
  ["refusal", refusal(LOOP), { where: "text", rule: "loop", limit: 8192, tool: "", field: "" }],
  [
    "reasoning",
    thinkingBlock(LOOP),
    { where: "thinking", rule: "loop", limit: 8192, tool: "", field: "" },
  ],
  [
    "white space text",
    textBlock(`a${" ".repeat(9000)}`),
    { where: "text", rule: "space", limit: 4096, tool: "", field: "" },
  ],
  [
    "a tool argument",
    toolCall("c1", { id: ARG_LOOP }),
    { where: "tool_input", rule: "loop", limit: 32_768, tool: "Lookup", field: "id" },
  ],
]

describe("AgentCore: runaway output, one retry", () => {
  for (const [name, bad, facts] of cases) {
    const reply = [start, ...bad, ...end("end_turn")]

    it(`${name}: stops the stream early, retries once with the note, then completes`, async () => {
      const r = await turn([reply, good])
      expect(r.result.outcome).toBe("completed")
      expect(r.sends).toBe(2)
      expect(r.pulled[0]).toBeLessThan(reply.length - 5)
      expect(r.facts).toEqual([{ kind: "runtime.output_runaway", facts }])
      expect(r.history).toContain("NOTE")
      expect(r.history).not.toContain("again again")
    })

    it(`${name}: a second runaway stops \`waiting\` with a clear error`, async () => {
      const r = await turn([reply])
      expect(r.result.outcome).toBe("waiting")
      expect(r.sends).toBe(2)
      const errors = r.events.filter((e) => e.type === "error")
      expect(errors).toHaveLength(1)
      expect(JSON.stringify(errors)).toContain(`${String(facts.rule)} rule`)
      expect(JSON.stringify(errors)).not.toContain("again again")
    })

    it(`${name}: with no note text the same request does not go again`, async () => {
      const r = await turn([reply], { note: false })
      expect(r.result.outcome).toBe("waiting")
      expect(r.sends).toBe(1)
    })
  }

  it("arguments and text share the one retry of a round", async () => {
    const r = await turn([
      [start, ...toolCall("c1", { id: ARG_LOOP })],
      [start, ...textBlock(LOOP)],
    ])
    expect(r.result.outcome).toBe("waiting")
    expect(r.sends).toBe(2)
  })

  it("text the user saw: a retry-boundary comes after it, and it is not in history", async () => {
    const r = await turn([[start, ...textBlock(`Hello. ${LOOP}`)], good])
    const types = r.events.map((e) => e.type)
    const boundary = types.indexOf("retry-boundary")
    expect(types.indexOf("text_delta")).toBeLessThan(boundary)
    expect(types.lastIndexOf("text_delta")).toBeGreaterThan(boundary)
    expect(r.history).not.toContain("Hello.")
  })

  it("a completed tool call before the runaway text runs only from the retry", async () => {
    const call = toolCall("c1", { id: "A" })
    const r = await turn([
      [start, ...call, ...textBlock(LOOP), ...end("tool_use")],
      [start, ...toolCall("c2", { id: "A" }), ...end("tool_use")],
      good,
    ])
    expect(r.result.outcome).toBe("completed")
    expect(r.sends).toBe(3)
    expect(r.history.match(/ran A/g)).toHaveLength(1)
    expect(r.history).not.toContain('"c1"')
  })

  it("a completed tool call does not run when the turn stops", async () => {
    const r = await turn([[start, ...toolCall("c1", { id: "A" }), ...textBlock(LOOP)]])
    expect(r.result.outcome).toBe("waiting")
    expect(r.history).not.toContain("ran A")
    expect(readAttemptProgress(r.result.error)?.completedToolCalls).toBe(1)
  })
})

describe("stream assembler: runaway output edges", () => {
  const drain = async (events: CanonicalEvent[]) => {
    async function* wire() {
      yield* events
    }
    const gen = assembleStreamedResponse(wire())
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    return step.value
  }

  it("scans a one-shot text_stop.finalText", async () => {
    const events: CanonicalEvent[] = [start, { type: "text_stop", index: 0, finalText: LOOP }]
    await expect(drain(events)).rejects.toThrow("output_runaway")
  })

  it("does not join two text blocks", async () => {
    const half = "a".repeat(8000)
    const r = await drain([start, ...textBlock(half), ...textBlock(half), ...end("end_turn")])
    expect(r.blocks).toHaveLength(2)
  })
})
