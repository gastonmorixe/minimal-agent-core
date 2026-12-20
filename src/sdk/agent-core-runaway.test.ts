/**
 * D3: the repeat breaker stop in the agent loop. Four identical failures of
 * one tool call stop the turn (row 12, `repeated_tool_error`) with a host
 * error event, and the run stays resumable. A success of the tool resets
 * the counts.
 *
 * @module sdk/agent-core-runaway.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type { Message } from "../llm/messages.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { REPEAT_RUN_CAP, REPEAT_STOP_AT } from "../loops/repeat-breaker.ts"
import { CORE_TOOLS, toolManifest, writePackage } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import { REPEATED_TOOL_ERROR, resetRepeatBreakerAtRunStart } from "./agent-core-runaway.ts"
import type { AgentEvent } from "./events.ts"
import type { LifecyclePort } from "./lifecycle.ts"

let root: string
let loader: PluginLoader

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true })
  root = mkdtempSync(resolve("tmp/repeat-breaker-"))
  const manifest = toolManifest("repeat", "Lookup", "./handler.ts")
  writePackage(root, manifest.id, manifest, {
    "handler.ts": `
      export default async function handler(ctx) {
        const bad = ctx.trigger.input.fail === true
        return { kind: "tool_result", content: bad ? "no such id" : "ok", is_error: bad }
      }
    `,
  })
  loader = await PluginLoader.load({
    userDir: root,
    roots: { project: [] },
    coreToolNames: CORE_TOOLS,
  })
  expect(loader.hasTool("Lookup")).toBe(true)
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

const done: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

/** A step of a script: a failing call, a good call, `done`, or a permanent error. */
type Step = boolean | "done" | "permanent"

/** One reply for each item of `plan` (`true`: a failing call), then `done`. */
function scripted(plan: readonly Step[]): { sendFn: TransportFn; sent: Message[][] } {
  const sent: Message[][] = []
  const sendFn: TransportFn = async function* (opts) {
    sent.push(structuredClone(opts.messages ?? []))
    const fail = plan[sent.length - 1]
    if (fail === "permanent") {
      throw Object.assign(new Error("bad request"), { errorClass: "permanent" })
    }
    if (fail === undefined || fail === "done") return done
    const id = `call-${sent.length}`
    return {
      blocks: [{ type: "tool_use", name: "Lookup", id, input: { id: "x", fail } }],
      text: "",
      stopReason: "tool_use",
    }
  }
  return { sendFn, sent }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe("AgentCore: repeat breaker stop (D3)", () => {
  it("stops the turn on the 4th identical failure, and the run can resume", async () => {
    const events: AgentEvent[] = []
    const { sendFn, sent } = scripted([true, true, true, true])
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
    })
    const result = await drain(core.run("look up"))
    expect(result.outcome).toBe("failed")
    // Four rounds ran the failing call. No fifth request went out.
    expect(sent).toHaveLength(REPEAT_STOP_AT)
    const stop = events.filter((e) => e.type === "error" && e.code === REPEATED_TOOL_ERROR)
    expect(stop).toEqual([
      expect.objectContaining({
        recoverable: true,
        error: { kind: REPEATED_TOOL_ERROR, fields: { tool: "Lookup", count: REPEAT_STOP_AT } },
      }),
    ])
    // The history ends with the 4th tool result, ready for the next round.
    const last = core.history().at(-1)
    expect(last?.role).toBe("user")
    expect(JSON.stringify(last?.content)).toContain("tool_result")

    // Resume: the next round sends that history again, with no new user text.
    const stoppedLength = core.history().length
    const resumed = await drain(core.run("", { resume: true }))
    expect(sent).toHaveLength(REPEAT_STOP_AT + 1)
    expect(sent.at(-1)).toHaveLength(stoppedLength)
    expect(resumed.outcome).toBe("completed")
  })

  it("a success of the tool resets the count", async () => {
    const events: AgentEvent[] = []
    const { sendFn, sent } = scripted([true, true, true, false, true, true, true])
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
    })
    const result = await drain(core.run("look up"))
    expect(result.outcome).toBe("completed")
    expect(sent).toHaveLength(8)
    expect(events.some((e) => e.type === "error")).toBe(false)
  })

  it("a new user run starts with no counts: 3 failures in each of 2 runs do not stop", async () => {
    const events: AgentEvent[] = []
    const plan: Step[] = [true, true, true, "done", true, true, true, "done"]
    const { sendFn, sent } = scripted(plan)
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
    })
    expect((await drain(core.run("look up"))).outcome).toBe("completed")
    expect((await drain(core.run("again"))).outcome).toBe("completed")
    expect(sent).toHaveLength(plan.length)
    expect(events.some((e) => e.type === "error" && e.code === REPEATED_TOOL_ERROR)).toBe(false)
  })

  it("stops on the 8th failure of one call in a run, with a success after each failure", async () => {
    const events: AgentEvent[] = []
    const plan: Step[] = Array.from({ length: REPEAT_RUN_CAP }, () => [true, false]).flat()
    const { sendFn, sent } = scripted(plan)
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
    })
    const result = await drain(core.run("look up"))
    expect(result.outcome).toBe("failed")
    // The 8th failure is request 15. No success request goes out after it.
    expect(sent).toHaveLength(2 * REPEAT_RUN_CAP - 1)
    const stop = events.filter((e) => e.type === "error" && e.code === REPEATED_TOOL_ERROR)
    expect(stop).toEqual([
      expect.objectContaining({
        recoverable: true,
        error: { kind: REPEATED_TOOL_ERROR, fields: { tool: "Lookup", count: REPEAT_RUN_CAP } },
      }),
    ])
  })

  it("a repeat stop ends the turn with a failed turnEnd", async () => {
    const turnEnds: unknown[] = []
    const lifecycle: LifecyclePort = { turnEnd: (p) => void turnEnds.push(p) }
    let sends = 0
    const sendFn: TransportFn = async function* () {
      sends++
      if (sends > 1) return done
      return {
        blocks: [{ type: "tool_use", name: "Lookup", id: "c1", input: { id: "x" } }],
        text: "",
        stopReason: "tool_use",
      }
    }
    const core = new AgentCore({
      auth: { type: "api-key", token: "test" },
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: {
        execute: async () => ({ content: "no such id", isError: true }),
        repeatBreaker: { tripped: () => ({ tool: "Lookup", count: 4 }), reset: () => {} },
      } as ConstructorParameters<typeof AgentCore>[0]["toolExecutor"],
      sendFn,
      lifecycle,
    })
    const result = await drain(core.run("look up"))
    expect(result.outcome).toBe("failed")
    expect(turnEnds[0]).toMatchObject({ ok: false, error: REPEATED_TOOL_ERROR })
  })

  it("a resume of a paused run keeps the counts of that run", async () => {
    const events: AgentEvent[] = []
    // Run 1: 2 failures, then a permanent error pauses the run (`waiting`).
    // The resume adds 2 more failures: 4 in one run, so the breaker stops.
    const { sendFn, sent } = scripted([true, true, "permanent", true, true, "done"])
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
    })
    expect((await drain(core.run("look up"))).outcome).toBe("waiting")
    const resumed = await drain(core.run("", { resume: true }))
    expect(resumed.outcome).toBe("failed")
    expect(sent).toHaveLength(5)
    const stop = events.filter((e) => e.type === "error" && e.code === REPEATED_TOOL_ERROR)
    expect(stop).toHaveLength(1)
  })
})

describe("resetRepeatBreakerAtRunStart", () => {
  function stubExecutor(trip: { tool: string; count: number } | null) {
    const calls = { reset: 0 }
    const executor = {
      repeatBreaker: { tripped: () => trip, reset: () => void calls.reset++ },
    }
    return { executor, calls }
  }

  it("a new user run resets the breaker", () => {
    const { executor, calls } = stubExecutor(null)
    resetRepeatBreakerAtRunStart(executor, false)
    expect(calls.reset).toBe(1)
  })

  it("a resume keeps the counts when there is no unread trip", () => {
    const { executor, calls } = stubExecutor(null)
    resetRepeatBreakerAtRunStart(executor, true)
    expect(calls.reset).toBe(0)
  })

  it("a resume clears an unread trip", () => {
    const { executor, calls } = stubExecutor({ tool: "Lookup", count: 4 })
    resetRepeatBreakerAtRunStart(executor, true)
    expect(calls.reset).toBe(1)
  })

  it("an executor with no breaker is a no-op", () => {
    expect(() => resetRepeatBreakerAtRunStart({}, false)).not.toThrow()
  })
})
