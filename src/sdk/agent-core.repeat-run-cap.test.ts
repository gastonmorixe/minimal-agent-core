/**
 * D3: the run limit of the repeat breaker (8 equal failures in one run) when
 * one reply has a failed call and a good call of the same tool. The loop reads
 * the breaker after the whole batch, so a good call after the eighth failure
 * must not hide it. Real assembler, loop and tool round, fake transport.
 *
 * @module sdk/agent-core.repeat-run-cap.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../../plugin-api/src/llm/canonical-events.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { ToolExecutorAdapter } from "../loops/assemble.ts"
import { REPEAT_RUN_CAP, REPEAT_STOP_AT } from "../loops/repeat-breaker.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { AgentCore } from "./agent-core.ts"
import { REPEATED_TOOL_ERROR } from "./agent-core-runaway.ts"
import type { AgentEvent } from "./events.ts"
import { allowDecision } from "./lifecycle.ts"

const AUTH = { type: "api-key", token: "test-token" } as const
/** The fake model ends the turn after this many requests, so a missing limit ends the test too. */
const CEILING = 20

/** One tool call: the tool name and the argument text. */
type Call = readonly [name: string, args: string]

const GOOD: Call = ["Probe", '{"id":"good"}']
const FAILING: Call = ["Probe", '{"id":"bad"}']
const MALFORMED: Call = ["Probe", '{"id":']

const dir = mkdtempSync(join(tmpdir(), "ma-run-cap-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function* reply(calls: readonly Call[], request: number): AsyncIterable<CanonicalEvent> {
  const usage = { inputTokens: 1, outputTokens: 1 }
  yield { type: "message_start", messageId: "m", modelId: "m", initialUsage: usage }
  for (const [index, [name, partialJson]] of calls.entries()) {
    yield { type: "tool_use_start", index, id: `call_${request}_${index}`, name }
    yield { type: "tool_use_input_delta", index, partialJson }
    yield { type: "tool_use_stop", index }
  }
  if (calls.length === 0) {
    yield { type: "text_start", index: 0 }
    yield { type: "text_delta", index: 0, text: "done" }
    yield { type: "text_stop", index: 0 }
  }
  const stopReason = calls.length > 0 ? "tool_use" : "end_turn"
  yield { type: "message_delta", stopReason, usage }
  yield { type: "message_stop" }
}

/** The plugin tool `Probe`: it fails for the id "bad". */
const loader = {
  hasTool: (name: string) => name === "Probe",
  getExtraTools: () => [{ name: "Probe", input_schema: { type: "object", properties: {} } }],
  dispatch: async ({ input }: { input: { id?: string } }) => {
    const bad = input.id === "bad"
    return { kind: "tool_result", content: bad ? "no such id" : "ok", is_error: bad }
  },
} as unknown as PluginLoader

/** A fake model. `play` sets its replies: `calls(n)` is the reply to request `n` of the turn. */
function fakeModel() {
  let calls: (n: number) => readonly Call[] = () => []
  let requests = 0
  let total = 0
  const events: AgentEvent[] = []
  const sendFn: TransportFn = async function* () {
    requests++
    total++
    return yield* assembleStreamedResponse(reply(requests > CEILING ? [] : calls(requests), total))
  }
  const play = async (core: AgentCore, next: typeof calls, resume = false) => {
    calls = next
    requests = 0
    events.length = 0
    const gen = core.run(resume ? "" : "go", { resume })
    let outcome: string
    try {
      let step = await gen.next()
      while (!step.done) step = await gen.next()
      outcome = step.value.outcome
    } catch {
      outcome = "threw"
    }
    const stops = events.filter((e) => e.type === "error" && e.code === REPEATED_TOOL_ERROR).length
    return { requests, outcome, stops }
  }
  return { sendFn, play, eventSink: { emit: (e: AgentEvent) => void events.push(e) } }
}

async function setup() {
  const { play, ...ports } = fakeModel()
  const core = await buildTestCore({ auth: AUTH, loader, ...ports })
  return (calls: (n: number) => readonly Call[], resume?: boolean) => play(core, calls, resume)
}

const STOPPED = { requests: REPEAT_RUN_CAP, outcome: "failed", stops: 1 }

describe("the run limit with a good call of the same tool in each reply", () => {
  for (const [name, bad] of [
    ["malformed", MALFORMED],
    ["failing", FAILING],
  ] as const) {
    it(`${name} call last: stops at the 8th failure`, async () => {
      const turn = await setup()
      expect(await turn(() => [GOOD, bad])).toEqual(STOPPED)
    })

    it(`${name} call first: stops at the 8th failure`, async () => {
      const turn = await setup()
      expect(await turn(() => [bad, GOOD])).toEqual(STOPPED)
    })
  }

  it("a wave of concurrency-safe calls stops at the 8th failure, in both orders", async () => {
    const file = join(dir, "a.txt")
    writeFileSync(file, "text\n")
    const good: Call = ["Read", JSON.stringify({ file_path: file })]
    const bad: Call = ["Read", JSON.stringify({ file_path: join(dir, "absent.txt") })]
    for (const calls of [
      [bad, good],
      [good, bad],
    ]) {
      const turn = await setup()
      expect(await turn(() => calls)).toEqual(STOPPED)
    }
  })

  it("four failures and then a good call in one reply: the run limit stops the 2nd reply", async () => {
    const turn = await setup()
    const calls = [FAILING, FAILING, FAILING, FAILING, GOOD]
    expect(await turn(() => calls)).toEqual({ ...STOPPED, requests: 2 })
  })

  it("7 failures do not stop the turn", async () => {
    const turn = await setup()
    const result = await turn((n) => (n < REPEAT_RUN_CAP ? [FAILING, GOOD] : []))
    expect(result).toEqual({ requests: REPEAT_RUN_CAP, outcome: "completed", stops: 0 })
  })
})

describe("the run limit does not reach the next prompt", () => {
  it("after a stop, a new prompt and a resume start with no counts", async () => {
    const turn = await setup()
    const seven = (n: number) => (n < REPEAT_RUN_CAP ? [FAILING, GOOD] : [])
    const completed = { requests: REPEAT_RUN_CAP, outcome: "completed", stops: 0 }
    expect(await turn(() => [FAILING, GOOD])).toEqual(STOPPED)
    expect(await turn(seven)).toEqual(completed)
    expect(await turn(() => [FAILING, GOOD])).toEqual(STOPPED)
    expect(await turn(seven, true)).toEqual(completed)
  })

  it("a trip that no one read (a hook ended the round first) does not stop the next prompt", async () => {
    const { play, ...ports } = fakeModel()
    let deny = true
    const toolExecutor = new ToolExecutorAdapter({
      loader,
      modeManager: null,
      blobStore: null,
      blobSkipTools: new Set(),
      feedbackTracker: new ToolFeedbackTracker(),
      model: "test-model",
    })
    const core = new AgentCore({
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor,
      lifecycle: {
        afterToolBatch: async (payload) =>
          deny && payload.round === REPEAT_RUN_CAP
            ? { action: "deny", reason: "hook" }
            : allowDecision(payload),
      },
      ...ports,
    })
    const denied = await play(core, () => [FAILING, GOOD])
    expect(denied).toEqual({ requests: REPEAT_RUN_CAP, outcome: "failed", stops: 0 })
    expect(toolExecutor.repeatBreaker.tripped()).toEqual({ tool: "Probe", count: REPEAT_RUN_CAP })
    deny = false
    const next = await play(core, (n) => (n === 1 ? [FAILING, GOOD] : []))
    expect(next).toEqual({ requests: 2, outcome: "completed", stops: 0 })
  })
})

/**
 * The write of the failed result that trips the breaker throws (a full disk),
 * so the round ends before the loop reads the trip. The checkpoint of the round
 * before it stays, so the turn can resume. A resume is not always a user action:
 * the text "/continue" of a scheduled prompt resumes too. So a resume must not
 * drop the trip and send again.
 */
describe("a trip that an exception kept from the loop stops the resumed turn", () => {
  async function cut(calls: readonly Call[], failures: number) {
    const { play, ...ports } = fakeModel()
    const rounds: number[] = []
    let failed = 0
    const nothing = () => {}
    const core = new AgentCore({
      auth: AUTH,
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: new ToolExecutorAdapter({
        loader,
        modeManager: null,
        blobStore: null,
        blobSkipTools: new Set(),
        feedbackTracker: new ToolFeedbackTracker(),
        model: "test-model",
      }),
      sessionPersistence: {
        appendUser: () => "id",
        appendAssistant: nothing,
        appendToolResult: (result) => {
          if (result.is_error && ++failed === failures) throw new Error("ENOSPC")
        },
        appendSyntheticToolResult: nothing,
        appendNote: nothing,
        appendRewind: nothing,
        appendRoundCheckpoint: ({ round }) => void rounds.push(round),
      },
      ...ports,
    })
    const first = await play(core, () => calls)
    expect(first).toEqual({ requests: failures, outcome: "threw", stops: 0 })
    // The checkpoint of the round before the exception stays.
    expect(rounds.at(-1)).toBe(failures - 1)
    return { core, play }
  }

  for (const [name, calls, failures] of [
    ["8 failures in the run", [FAILING, GOOD], REPEAT_RUN_CAP],
    ["4 failures in a row", [FAILING], REPEAT_STOP_AT],
  ] as const) {
    it(`${name}: the resume sends nothing`, async () => {
      const { core, play } = await cut(calls, failures)
      expect(await play(core, () => calls, true)).toEqual({
        requests: 0,
        outcome: "threw",
        stops: 1,
      })
    })

    it(`${name}: /continue sends nothing`, async () => {
      const { core, play } = await cut(calls, failures)
      core.noteSessionResumed()
      expect(await play(core, () => calls)).toEqual({ requests: 0, outcome: "threw", stops: 1 })
    })

    it(`${name}: a new prompt starts clean, also after the stopped resume`, async () => {
      for (const resumeFirst of [false, true]) {
        const { core, play } = await cut(calls, failures)
        if (resumeFirst) await play(core, () => calls, true)
        const next = await play(core, (n) => (n < failures ? calls : []))
        expect(next).toEqual({ requests: failures, outcome: "completed", stops: 0 })
      }
    })
  }

  it("the stop is reported one time: the next resume continues the turn", async () => {
    const { core, play } = await cut([FAILING, GOOD], REPEAT_RUN_CAP)
    await play(core, () => [FAILING, GOOD], true)
    const next = await play(core, (n) => (n === 1 ? [GOOD] : []), true)
    expect(next).toEqual({ requests: 2, outcome: "completed", stops: 0 })
  })
})
