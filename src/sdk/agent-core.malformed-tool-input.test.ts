/**
 * A tool call whose arguments are not a JSON object: the tool does not run,
 * the model gets an error result for that call, and the other calls of the
 * reply run. The canonical events go through the real assembler, loop and tool
 * round. The wire formats are in the plugins repo (`tests/malformed-tool-input`).
 *
 * @module sdk/agent-core.malformed-tool-input.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent, StopReason } from "../../plugin-api/src/llm/canonical-events.ts"
import type { SyntheticTextProvider } from "../../plugin-api/src/types/synthetic-text.ts"
import type { AuthResult } from "../auth/auth.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import { EMPTY_ERROR_RESULT_TEXT } from "../llm/error-result-text.ts"
import type { Message, ToolResultBlock } from "../llm/messages.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import type { AgentCore } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { ToolExecutor } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const SECRET = "private-text"
const BROKEN = `{"x":"${SECRET}`
const TEXT: SyntheticTextProvider = {
  kinds: ["tool_result.invalid_input", "continue.max_tokens", "assistant.placeholder"],
  text: (kind, facts) => (kind === "tool_result.invalid_input" ? JSON.stringify(facts) : "GO ON"),
}
const FACTS = {
  tool: "Probe",
  count: 1,
  "path.0": "",
  "rule.0": "type",
  "expected.0": "object",
  "got.0": "invalid JSON",
  malformed: true,
}

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One reply: a call for each entry of `args`, or a text with no entry. */
async function* reply(args: readonly string[], stop: StopReason): AsyncIterable<CanonicalEvent> {
  const usage = { inputTokens: 1, outputTokens: 1 }
  yield { type: "message_start", messageId: "m", modelId: "m", initialUsage: usage }
  for (const [index, partialJson] of args.entries()) {
    yield { type: "tool_use_start", index, id: `call_${index}`, name: "Probe" }
    yield { type: "tool_use_input_delta", index, partialJson }
    yield { type: "tool_use_stop", index }
  }
  if (args.length === 0) {
    yield { type: "text_start", index: 0 }
    yield { type: "text_delta", index: 0, text: "done" }
    yield { type: "text_stop", index: 0 }
  }
  yield { type: "message_delta", stopReason: stop, usage }
  yield { type: "message_stop" }
}

/** A transport that gives `replies` in order. The last one repeats. */
function transport(replies: ReadonlyArray<readonly [args: readonly string[], finish: StopReason]>) {
  const requests: Message[][] = []
  const sendFn: TransportFn = async function* (opts) {
    const [args, finish] = replies[Math.min(requests.length, replies.length - 1)] ?? [
      [],
      "end_turn",
    ]
    requests.push(structuredClone(opts.messages))
    if (requests.length > 30) throw new Error("no limit")
    return yield* assembleStreamedResponse(reply(args, finish))
  }
  return { requests, sendFn }
}

/** A loader with the plugin tool `Probe`, which records its inputs. */
function probe(inputs: unknown[]): PluginLoader {
  return {
    hasTool: (name: string) => name === "Probe",
    getExtraTools: () => [{ name: "Probe", input_schema: { type: "object", properties: {} } }],
    dispatch: async (trigger: { input: unknown }) => {
      inputs.push(trigger.input)
      return { kind: "tool_result", content: "ran" }
    },
  } as unknown as PluginLoader
}

async function turn(core: AgentCore) {
  const gen = core.run("go")
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  return step.value
}

const results = (messages: readonly Message[] | undefined) =>
  (messages ?? []).flatMap((m) =>
    typeof m.content === "string"
      ? []
      : m.content.filter((b): b is ToolResultBlock => b.type === "tool_result"),
  )

/** Each tool_use has an object input and exactly one result in the next message. */
function expectValidHistory(messages: readonly Message[] | undefined): void {
  for (const [i, message] of (messages ?? []).entries()) {
    if (typeof message.content === "string") continue
    for (const block of message.content) {
      if (block.type !== "tool_use") continue
      expect(Object.prototype.toString.call(block.input)).toBe("[object Object]")
      const next = results(messages?.slice(i + 1, i + 2))
      expect(next.filter((r) => r.tool_use_id === block.id)).toHaveLength(1)
    }
  }
}

describe("a tool call with arguments that are not a JSON object", () => {
  const setup = async (
    replies: Parameters<typeof transport>[0],
    over: Partial<Parameters<typeof buildTestCore>[0]> = {},
  ) => {
    const inputs: unknown[] = []
    const events: AgentEvent[] = []
    const { requests, sendFn } = transport(replies)
    const core = await buildTestCore({
      auth: AUTH,
      sendFn,
      loader: probe(inputs),
      syntheticTextProviders: [TEXT],
      eventSink: { emit: (e) => events.push(e) },
      ...over,
    })
    return { core, inputs, requests, events }
  }

  for (const [raw, got] of [
    [BROKEN, "invalid JSON"],
    ["null", "null"],
    ["[1]", "array"],
    ['"a"', "string"],
    ["3", "number"],
  ] as const) {
    it(`${got}: no run, and the next request has the error`, async () => {
      const t = await setup([
        [[raw], "tool_use"],
        [['{"x":1}'], "tool_use"],
        [[], "end_turn"],
      ])
      expect((await turn(t.core)).outcome).toBe("completed")
      expect(t.inputs).toEqual([{ x: 1 }])
      const [failed] = results(t.requests[1])
      expect(failed?.is_error).toBe(true)
      expect(JSON.parse(String(failed?.content))).toEqual({ ...FACTS, "got.0": got })
      for (const request of t.requests) expectValidHistory(request)
      expect(JSON.stringify([t.requests, t.events])).not.toContain(SECRET)
    })
  }

  it("the valid calls of the same reply run, each result has its own call", async () => {
    const t = await setup([
      [['{"n":0}', BROKEN, '{"n":2}'], "tool_use"],
      [[], "end_turn"],
    ])
    await turn(t.core)
    expect(t.inputs).toEqual([{ n: 0 }, { n: 2 }])
    expect(results(t.requests[1]).map((r) => [r.tool_use_id, r.is_error === true])).toEqual([
      ["call_0", false],
      ["call_1", true],
      ["call_2", false],
    ])
    expectValidHistory(t.requests[1])
  })

  it("empty arguments run the tool with {}", async () => {
    const t = await setup([
      [["", " "], "tool_use"],
      [[], "end_turn"],
    ])
    await turn(t.core)
    expect(t.inputs).toEqual([{}, {}])
  })

  it("the output limit drops the batch, as before", async () => {
    const t = await setup([
      [['{"n":0}', BROKEN], "max_tokens"],
      [[], "end_turn"],
    ])
    await turn(t.core)
    expect(t.inputs).toEqual([])
    expect(JSON.stringify(t.requests[1])).not.toContain("tool_use")
    expect(JSON.stringify(t.requests[1])).toContain("GO ON")
  })

  it("the repeat breaker stops a model that never repairs the call", async () => {
    const t = await setup([[[BROKEN], "tool_use"]])
    expect((await turn(t.core)).outcome).toBe("failed")
    expect(t.requests).toHaveLength(4)
    expect(t.inputs).toEqual([])
    expect(t.events).toContainEqual(expect.objectContaining({ code: "repeated_tool_error" }))
  })

  it("a valid call in each reply does not hide the repeated error", async () => {
    const t = await setup([[['{"n":0}', BROKEN], "tool_use"]])
    expect((await turn(t.core)).outcome).toBe("failed")
    expect(t.requests).toHaveLength(8)
  })

  it("the session file has one result for the call, and a resume is valid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-malformed-"))
    roots.push(dir)
    const store = SessionStore.open({
      sid: "malformed",
      model: "test-model",
      cwd: dir,
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
      dir,
    })
    const t = await setup(
      [
        [[BROKEN], "tool_use"],
        [[], "end_turn"],
      ],
      { store },
    )
    await turn(t.core)
    const { messages } = loadSession("malformed", dir)
    expect(results(messages)).toHaveLength(1)
    expectValidHistory(messages)
  })
})

describe("a host tool executor that does not know the fault", () => {
  const run = async (concurrency?: ToolExecutor["concurrency"], text = [TEXT]) => {
    const { AgentCore } = await import("./agent-core.ts")
    const inputs: unknown[] = []
    const { requests, sendFn } = transport([
      [['{"n":0}', BROKEN, '{"n":2}'], "tool_use"],
      [[], "end_turn"],
    ])
    const core = new AgentCore({
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: {
        ...(concurrency ? { concurrency } : {}),
        execute: async ({ input }) => {
          inputs.push(input)
          return { content: "ran", isError: false }
        },
      },
      eventSink: { emit: () => {} },
      syntheticTextProviders: text,
      sendFn,
    })
    await turn(core)
    return { inputs, requests }
  }

  it("does not get the call, on the serial path and in a wave", async () => {
    const wave = { toolFlag: () => ({ flag: true }), isCallConcurrencySafe: () => true }
    for (const concurrency of [undefined, wave]) {
      const { inputs, requests } = await run(concurrency)
      expect(inputs).toEqual([{ n: 0 }, { n: 2 }])
      const failed = results(requests[1])[1]
      expect(failed?.is_error).toBe(true)
      expect(JSON.parse(String(failed?.content))).toEqual(FACTS)
      expectValidHistory(requests[1])
    }
  })

  it("with no text provider the error result is not empty", async () => {
    const { requests } = await run(undefined, [])
    expect(results(requests[1])[1]?.content).toBe(EMPTY_ERROR_RESULT_TEXT)
  })
})
