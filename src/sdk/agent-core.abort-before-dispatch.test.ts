/**
 * A user abort at each wait between the model reply and the start of a tool:
 * the `tool.willInvoke` hook, the admission gate, the `started` event of the
 * host view, and the queue of the plugin dispatch. No tool starts after the
 * abort. Each call keeps one result, in call order, also after a reload of the
 * session. The host gets one `outcome` event for the call, and no `started`
 * event when an approval or the admission stopped it.
 *
 * The turns go through `AgentCore` with the real tool round, serial and in waves.
 *
 * @module sdk/agent-core.abort-before-dispatch.test
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { SyntheticTextProvider } from "../../plugin-api/src/types/synthetic-text.ts"
import type { ToolViewEvent } from "../agent/tool-view-port.ts"
import type { Message, ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"
import { ToolExecutorAdapter } from "../loops/assemble.ts"
import { Hooks } from "../plugins/hooks/hooks.ts"
import {
  type DispatchLifecycleInput,
  dispatchHandlerWithLifecycle,
} from "../plugins/loader/dispatch-lifecycle.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

const TEXT: SyntheticTextProvider = {
  kinds: ["tool_result.aborted", "tool_result.policy_denied"],
  text: (kind) => (kind === "tool_result.aborted" ? "tool aborted by user" : "denied"),
}
const ABORTED = "tool aborted by user"

const dirs: string[] = []
const original = ToolExecutorAdapter.prototype.execute
afterEach(() => {
  ToolExecutorAdapter.prototype.execute = original
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Point = "none" | "reply" | "hook" | "after hook" | "admit" | "started" | "queue"
/** The last wait before the dispatch, where the host already saw `started`. */
const AFTER_START: Point = "started"
interface Case {
  tool: "Probe" | "Write"
  waves?: boolean
  at: Point
  /** The call whose wait gets the abort. */
  call?: number
  calls?: number
  /** What the hook does at its end. */
  hook?: "allow" | "deny" | "throw"
}

async function run(c: Case) {
  const dir = mkdtempSync(join(tmpdir(), "ma-abort-"))
  dirs.push(dir)
  const n = c.calls ?? 1
  const file = (i: number) => join(dir, `f${i}`)
  const blocks = Array.from({ length: n }, (_, i): ToolUseBlock => {
    const input = c.tool === "Write" ? { file_path: file(i), content: "x" } : { n: i }
    return { type: "tool_use", id: `c${i}`, name: c.tool, input }
  })
  const ac = new AbortController()
  const abortAt = (point: Point, id: string) => {
    if (c.at === point && id === `c${c.call ?? 0}`) ac.abort(new Error("user stop"))
  }
  const hooks = new Hooks({ logger: () => {} })
  hooks.hookBus.on("tool.willInvoke", async (payload) => {
    const id = String((payload as { toolUseId?: string }).toolUseId)
    await Bun.sleep(1)
    abortAt("hook", id)
    // The hook ends first, and the abort comes in the next promise jobs.
    if (c.at === "after hook") queueMicrotask(() => abortAt("after hook", id))
    else await Bun.sleep(1)
    if (c.hook === "deny") return { halt: true, reason: "not allowed" }
    if (c.hook === "throw") throw new Error("hook failed")
    return undefined
  })
  const started: string[] = []
  const invoked: string[] = []
  hooks.hookBus.on("tool.didInvoke", async () => {
    invoked.push(c.tool)
    return undefined
  })
  const loader = {
    hooks: () => hooks,
    hasTool: (name: string) => name === "Probe",
    getExtraTools: () => [{ name: "Probe", input_schema: { type: "object", properties: {} } }],
    getToolAliases: () => new Map<string, string>(),
    toolConcurrency: () => (c.waves ? { flag: true, perInput: () => true } : undefined),
    // The real plugin dispatch, with a handler that records its start.
    dispatch: (trigger: { tool_use_id: string }, agentCwd: string, externalSignal: AbortSignal) => {
      const result = dispatchHandlerWithLifecycle({
        handler: {
          definition: { trigger: { type: "tool", tool: { name: "Probe" } } },
          invoke: async () => {
            started.push(trigger.tool_use_id)
            return { kind: "tool_result", content: "ran" }
          },
        },
        trigger,
        agentCwd,
        externalSignal,
        pluginId: "probe",
        packageDir: dir,
        defaultTimeoutMs: 5000,
        contextDeps: { identity: {}, hooksFacade: hooks },
        syntheticText: () => ({ resolve: () => "" }),
        relay: {},
        infraFailures: new Map(),
      } as unknown as DispatchLifecycleInput)
      // The handler is in the queue, and it did not start.
      abortAt("queue", trigger.tool_use_id)
      return result
    },
  } as unknown as PluginLoader
  // The admission gate of the scheduler, with an abort when it opens.
  if (c.at === "admit") {
    ToolExecutorAdapter.prototype.execute = function (tool, signal, context) {
      const gates = context?.gates ?? {
        admitted: async () => false,
        ran: async () => {},
        inCallOrder: async () => {},
      }
      const admitted: typeof gates.admitted = async (input) => {
        const safe = await gates.admitted(input)
        if (input !== null) abortAt("admit", tool.id)
        return safe
      }
      return original.call(this, tool, signal, {
        ...context,
        gates: { ...gates, admitted },
      } as never)
    }
  }
  const view: Array<[type: string, id: string, aborted?: boolean]> = []
  const replies: StreamedResponse[] = [
    { blocks, text: "", stopReason: "tool_use" },
    { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" },
  ]
  const store = SessionStore.open({
    sid: "abort",
    model: "test-model",
    cwd: dir,
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
    dir,
  })
  let sends = 0
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test-token" },
    loader,
    store,
    syntheticTextProviders: [TEXT],
    toolView: {
      async onToolEvent(e: ToolViewEvent) {
        if (e.type === "outcome") view.push([e.type, e.tool.id, e.outcome.aborted])
        else view.push([e.type, e.tool.id])
        if (e.type !== "started") return
        await Bun.sleep(1)
        abortAt("started", e.tool.id)
      },
    },
    sendFn: async function* () {
      const reply = replies[sends++]
      if (!reply) throw new Error("too many requests")
      if (c.at === "reply") ac.abort(new Error("user stop"))
      return reply
    },
  })
  const outcome = await (async () => {
    const gen = core.run("go", { signal: ac.signal })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    return step.value.outcome
  })().catch((e: Error) => (e.name === "AbortError" ? "aborted" : e))
  const resultsOf = (messages: readonly Message[]) =>
    messages
      .flatMap((m) => (typeof m.content === "string" ? [] : m.content))
      .filter((b): b is ToolResultBlock => b.type === "tool_result")
      .map((b) => [b.tool_use_id, b.is_error === true, b.content])
  const results = resultsOf(core.history())
  // The saved session has the same results, so the next request is valid.
  expect(resultsOf(loadSession("abort", dir).messages)).toEqual(results)
  const ran =
    c.tool === "Probe" ? started : blocks.filter((_, i) => existsSync(file(i))).map((b) => b.id)
  return {
    outcome,
    sends,
    ran: [...ran].sort(),
    results,
    invoked,
    view,
  }
}

type Run = Awaited<ReturnType<typeof run>>

/** Each call has at most one `started` event, and then one `outcome` event. No output is live. */
function expectClosed(r: Run): void {
  const ids = (type: string) => r.view.filter(([t]) => t === type).map(([, id]) => id)
  const ended = ids("outcome")
  expect(new Set(ended).size).toBe(ended.length)
  for (const id of ids("started")) expect(ended).toContain(id)
  expect(new Set(ids("started")).size).toBe(ids("started").length)
  expect(ids("output")).toEqual([])
}

const KINDS = [
  { tool: "Probe", waves: false },
  { tool: "Probe", waves: true },
  { tool: "Write", waves: false },
] as const
const nameOf = (k: (typeof KINDS)[number]) =>
  `${k.tool === "Probe" ? "plugin tool" : "built-in tool"}${k.waves ? " in waves" : ""}`
const WAITS = ["hook", "after hook", "admit", "started"] as const

for (const kind of KINDS) {
  describe(nameOf(kind), () => {
    it("no abort: each call runs one time", async () => {
      const r = await run({ ...kind, at: "none", calls: 2 })
      expect(r.outcome).toBe("completed")
      expect(r.ran).toEqual(["c0", "c1"])
      expect(r.results.map(([id, isError]) => [id, isError])).toEqual([
        ["c0", false],
        ["c1", false],
      ])
      expectClosed(r)
    })

    it("an abort before the round: no hook and no call", async () => {
      const r = await run({ ...kind, at: "reply", calls: 2 })
      expect([r.outcome, r.ran, r.view]).toEqual(["aborted", [], []])
    })

    for (const at of WAITS) {
      it(`${at}, one call: it does not start, and the turn is aborted`, async () => {
        const r = await run({ ...kind, at })
        expect([r.outcome, r.sends, r.ran]).toEqual(["aborted", 1, []])
        expect(r.results).toEqual([["c0", true, ABORTED]])
        expectClosed(r)
        expect(r.invoked).toEqual([])
        // The host sees a start only when the abort came after it.
        const seen = r.view.filter(([type]) => type === "started" || type === "outcome")
        expect(seen.map(([type, , aborted]) => [type, aborted])).toEqual([
          ...(at === AFTER_START ? [["started", undefined]] : []),
          ["outcome", true],
        ] as Array<[string, boolean | undefined]>)
      })

      it(`${at}, the first of two calls: none starts`, async () => {
        const r = await run({ ...kind, at, calls: 2 })
        expect([r.outcome, r.ran]).toEqual(["aborted", []])
        expect(r.results).toEqual([
          ["c0", true, ABORTED],
          ["c1", true, ABORTED],
        ])
        expectClosed(r)
      })

      it(`${at}, the second of two calls: it does not start`, async () => {
        const r = await run({ ...kind, at, calls: 2, call: 1 })
        expect(r.outcome).toBe("aborted")
        expect(r.ran).toEqual(["c0"])
        expect(r.results.map(([id]) => id)).toEqual(["c0", "c1"])
        expect(r.results[1]).toEqual(["c1", true, ABORTED])
        expectClosed(r)
      })
    }

    it("a hook that denies keeps its result, with and with no abort", async () => {
      for (const at of ["none", "hook"] as const) {
        const r = await run({ ...kind, at, hook: "deny" })
        expect([r.ran, r.results]).toEqual([[], [["c0", true, "not allowed"]]])
        expect(r.outcome).toBe(at === "none" ? "completed" : "aborted")
      }
    })

    it("a hook that throws does not stop the call, but an abort does", async () => {
      const ok = await run({ ...kind, at: "none", hook: "throw" })
      expect([ok.outcome, ok.ran]).toEqual(["completed", ["c0"]])
      const stopped = await run({ ...kind, at: "hook", hook: "throw" })
      expect([stopped.outcome, stopped.ran]).toEqual(["aborted", []])
      expect(stopped.results).toEqual([["c0", true, ABORTED]])
    })
  })
}

describe("the queue of the plugin dispatch", () => {
  for (const waves of [false, true]) {
    it(`an abort before the handler starts gives a canceled result, waves ${waves}`, async () => {
      const r = await run({ tool: "Probe", waves, at: "queue" })
      expect([r.outcome, r.sends, r.ran]).toEqual(["aborted", 1, []])
      expect(r.results).toHaveLength(1)
      expect(r.results[0]?.slice(0, 2)).toEqual(["c0", true])
      expect(String(r.results[0]?.[2])).not.toBe("")
      expect(String(r.results[0]?.[2])).not.toContain("ran")
      expectClosed(r)
    })
  }
})
