/**
 * Promote in the wave scheduler (background promotion design 7.1, ADR 0001
 * amend): a promote releases the run slot of the call at once, the later
 * `ran()` releases nothing, and the handle keeps its place in call order.
 * A fake executor calls the gates as the tool round does and races its run
 * against the promote channel with `raceWithPromote`. A fake adopter takes
 * the run. No timers: each run ends when the test resolves it, and the test
 * waits for states with `until`, never for a fixed count of turns.
 *
 * The slot check counts slot holders in the executor: +1 after `admitted`,
 * -1 at `ran` or when the promote frees the slot (the adopter starts), +1
 * again when the adopter fails (the call takes its slot back).
 *
 * @module sdk/tool-call-waves.promote.test
 */

import { describe, expect, test } from "bun:test"

import type { ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import { until } from "../test-utils/until.ts"

import type { AgentEvent } from "./events.ts"
import type { ToolConcurrencyPolicy, ToolExecContext, ToolExecutor } from "./ports.ts"
import {
  type CallAdopter,
  CallRegistry,
  callControlOf,
  raceWithPromote,
} from "./tool-call-control.ts"
// Static: `runToolCalls` imports the scheduler lazily. Load it before the
// first batch, so the first batch does not wait for a module load.
import * as waves from "./tool-call-waves.ts"
import { runToolCalls, type ToolCallHost } from "./tool-calls.ts"

/** Tools named `S*` have the tool flag. All other names (`Lone`) are serial. */
const POLICY: ToolConcurrencyPolicy = {
  toolFlag: (name) => ({ flag: name.startsWith("S") }),
  isCallConcurrencySafe: (name) => name.startsWith("S"),
}

const call = (id: string, name = "Safe"): ToolUseBlock => ({
  type: "tool_use",
  id,
  name,
  input: {},
})

function gate(): { promise: Promise<void>; open(): void } {
  let open = () => {}
  const promise = new Promise<void>((res) => {
    open = res
  })
  return { promise, open }
}

/** One macrotask: every pending microtask has run. */
const tick = () => new Promise<void>((res) => setTimeout(res, 0))

/** A fake adopter: it records each adopt and gives a handle text. */
function adopter(opts: { throws?: boolean } = {}) {
  const adopted: string[] = []
  const pendings = new Map<string, Promise<unknown>>()
  const a: CallAdopter = {
    async adopt(req) {
      if (opts.throws) throw new Error("adopter bug")
      adopted.push(req.callId)
      pendings.set(req.callId, req.pending)
      return {
        jobId: `j-${req.callId}`,
        logPath: `/tmp/${req.callId}.log`,
        handle: { content: `handle ${req.callId}`, isError: false },
      }
    },
  }
  return { adopter: a, adopted, pendings }
}

function harness(cap: number, inner?: CallAdopter) {
  const events: AgentEvent[] = []
  const saved: { id: string; content: unknown; synthetic: boolean; promoted?: unknown }[] = []
  /** Calls that asked for a slot (in or after `beforeAdmission`). */
  const asked = new Set<string>()
  const started: string[] = []
  /** Calls that hold a run slot now (see the module doc). */
  const holding = new Set<string>()
  const gates = new Map<string, ReturnType<typeof gate>>()
  let peak = 0
  const hold = (id: string) => {
    holding.add(id)
    peak = Math.max(peak, holding.size)
  }
  const runGate = (id: string) => {
    let g = gates.get(id)
    if (!g) {
      g = gate()
      gates.set(id, g)
    }
    return g
  }
  const executor: ToolExecutor = {
    concurrency: POLICY,
    async execute(tool, signal, ctx?: ToolExecContext) {
      asked.add(tool.id)
      await ctx?.gates?.beforeAdmission?.()
      await ctx?.gates?.admitted({})
      hold(tool.id)
      const control = callControlOf(signal)
      control?.markRunning()
      started.push(tool.id)
      const run = runGate(tool.id).promise.then(() => ({
        content: `ok ${tool.id}`,
        isError: false,
      }))
      const r = await raceWithPromote(control, run, (v) => v, {})
      const result =
        r.kind === "done"
          ? r.value
          : { content: r.handle.content as string, isError: r.handle.is_error === true }
      holding.delete(tool.id)
      await ctx?.gates?.ran()
      await ctx?.gates?.inCallOrder()
      return result
    },
  }
  const calls = new CallRegistry()
  // The promote frees the slot right before the adopter starts (sync), and
  // a failed adopt takes it back.
  calls.adopter = inner && {
    async adopt(req) {
      holding.delete(req.callId)
      try {
        return await inner.adopt(req)
      } catch (error) {
        hold(req.callId)
        throw error
      }
    },
  }
  calls.promotableTool = () => true
  const host: ToolCallHost = {
    executor,
    persistence: {
      appendToolResult: (r: ToolResultBlock) =>
        saved.push({ id: r.tool_use_id, content: r.content, synthetic: false }),
      appendSyntheticToolResult: (r: ToolResultBlock, promoted?: unknown) =>
        saved.push({ id: r.tool_use_id, content: r.content, synthetic: true, promoted }),
    } as never,
    emit: (e) => events.push(e),
    wantsToolOutput: false,
    now: () => 0,
    maxConcurrentToolCalls: cap,
    calls,
  }
  return {
    host,
    calls,
    events,
    saved,
    asked,
    started,
    holding,
    peak: () => peak,
    resetPeak: () => {
      peak = holding.size
    },
    release: (id: string) => runGate(id).open(),
  }
}

describe("wave scheduler: promote", () => {
  test("the scheduler module is loaded before the first batch", () => {
    expect(typeof waves.runToolCallsInWaves).toBe("function")
  })

  test("promote call 1 of 3 with cap 2 admits call 3 at once", async () => {
    const a = adopter()
    const h = harness(2, a.adopter)
    const batch = runToolCalls(h.host, [call("a"), call("b"), call("c")], undefined)
    await until(() => h.started.length === 2)
    expect(h.started).toEqual(["a", "b"])
    expect(await h.calls.promote("a", { trigger: "user" })).toEqual({ ok: true, jobId: "j-a" })
    // The slot of `a` went to `c`, and `a` still runs as a job.
    await until(() => h.started.length === 3)
    expect(h.started).toEqual(["a", "b", "c"])
    expect(h.peak()).toBeLessThanOrEqual(2)
    h.release("b")
    h.release("c")
    const results = await batch
    expect(results.map((r) => r.tool_use_id)).toEqual(["a", "b", "c"])
    expect(results[0]?.content).toBe("handle a")
    // The handle record went out at promote, before `b` and `c` saved theirs,
    // as ONE record with its `promoted` mark.
    expect(h.saved.map((s) => `${s.id}:${s.synthetic}`)).toEqual(["a:true", "b:false", "c:false"])
    expect(h.saved[0]?.promoted).toEqual({ jobId: "j-a", trigger: "user" })
    expect(h.saved[1]?.promoted).toBeUndefined()
    // The adopted run still ends later, with its real result for the job.
    h.release("a")
    expect(await a.pendings.get("a")).toEqual({ content: "ok a", isError: false })
  })

  test("two promotes: later calls start, and the slot holders never pass the cap", async () => {
    const a = adopter()
    const h = harness(2, a.adopter)
    const batch = runToolCalls(h.host, [call("a"), call("b"), call("c"), call("d")], undefined)
    await until(() => h.started.length === 2)
    await h.calls.promote("b")
    await until(() => h.started.length === 3)
    // `b` released its slot: `c` started, cap 2 holds (a, c run; b is a job).
    expect(h.started).toEqual(["a", "b", "c"])
    expect([...h.holding].sort()).toEqual(["a", "c"])
    // Persist at promote: the handle of `b` is on disk before `a` has a result.
    expect(h.saved.map((x) => `${x.id}:${x.synthetic}`)).toEqual(["b:true"])
    await h.calls.promote("a")
    await until(() => h.started.length === 4)
    expect(h.started).toEqual(["a", "b", "c", "d"])
    expect([...h.holding].sort()).toEqual(["c", "d"])
    h.release("c")
    h.release("d")
    const results = await batch
    expect(results.map((r) => r.content)).toEqual(["handle a", "handle b", "ok c", "ok d"])
    expect(h.peak()).toBeLessThanOrEqual(2)
    expect(h.holding.size).toBe(0)
    h.release("a")
    h.release("b")
  })

  test("a serial call (barrier) releases the barrier when promoted", async () => {
    const a = adopter()
    const h = harness(2, a.adopter)
    const batch = runToolCalls(
      h.host,
      [call("s1", "Safe"), call("s2", "Safe"), call("x", "Lone")],
      undefined,
    )
    await until(() => h.started.length === 2)
    h.release("s1")
    h.release("s2")
    await until(() => h.started.length === 3)
    expect(h.started).toEqual(["s1", "s2", "x"])
    await h.calls.promote("x")
    const results = await batch
    expect(results.map((r) => r.content)).toEqual(["ok s1", "ok s2", "handle x"])
    h.release("x")
  })

  test("a serial call that fails its adopt does not force a slot it never held", async () => {
    const a = adopter({ throws: true })
    const h = harness(2, a.adopter)
    const batch = runToolCalls(
      h.host,
      [call("s1", "Safe"), call("x", "Lone"), call("s2", "Safe"), call("s3", "Safe")],
      undefined,
    )
    await until(() => h.started.length === 1)
    h.release("s1")
    await until(() => h.started.includes("x"))
    // `x` gave its slot back at admission. A failed adopt takes none back.
    expect(await h.calls.promote("x")).toEqual({ ok: false, why: "no-background-port" })
    h.release("x")
    // After `x`, the wave of s2 and s3 runs 2 at once: no slot was forced.
    await until(() => h.started.length === 4)
    expect(h.started).toEqual(["s1", "x", "s2", "s3"])
    h.release("s2")
    h.release("s3")
    const results = await batch
    expect(results.map((r) => r.content)).toEqual(["ok s1", "ok x", "ok s2", "ok s3"])
  })

  test("a failed adopt retakes a slot only when the promote freed one", async () => {
    for (const held of [true, false]) {
      const calls = new CallRegistry()
      calls.adopter = adopter({ throws: true }).adopter
      calls.promotableTool = () => true
      calls.beginBatch({ now: () => 0, persistence: null })
      const control = calls.open(call(`r-${held}`), undefined)
      const log: string[] = []
      control.bindSlot({
        release: () => {
          log.push("release")
          return held
        },
        retake: () => void log.push("retake"),
      })
      control.markRunning()
      // A run that never ends: only the promote can settle the race.
      const run = new Promise<{ content: string; isError: boolean }>(() => {})
      void raceWithPromote(control, run, (v) => v, {})
      expect(await calls.promote(control.callId)).toEqual({ ok: false, why: "no-background-port" })
      expect(log).toEqual(held ? ["release", "retake"] : ["release"])
    }
  })

  test("a serial batch (cap 1) promotes the running call and goes on", async () => {
    const a = adopter()
    const h = harness(1, a.adopter)
    const batch = runToolCalls(h.host, [call("a", "Lone"), call("b", "Lone")], undefined)
    await until(() => h.started.length === 1)
    expect(h.calls.running().map((c) => `${c.callId}:${c.phase}`)).toEqual(["a:running"])
    await h.calls.promote("a")
    await until(() => h.started.length === 2)
    expect(h.started).toEqual(["a", "b"])
    h.release("b")
    const results = await batch
    expect(results.map((r) => r.content)).toEqual(["handle a", "ok b"])
    h.release("a")
  })

  test("an adopter that throws: the call takes its slot back above the cap, then the wave drains to the cap", async () => {
    const a = adopter({ throws: true })
    const h = harness(2, a.adopter)
    const ids = ["a", "b", "c", "d"]
    const batch = runToolCalls(
      h.host,
      ids.map((id) => call(id)),
      undefined,
    )
    await until(() => h.started.length === 2)
    expect(await h.calls.promote("a")).toEqual({ ok: false, why: "no-background-port" })
    // The slot went to `c` at promote (before adopt). `a` took a slot back
    // above the cap, so it still runs in the foreground: cap + 1 holders.
    await until(() => h.started.length === 3 && h.asked.has("d"))
    await tick()
    expect(h.started).toEqual(["a", "b", "c"])
    expect(h.peak()).toBeLessThanOrEqual(3)
    expect([...h.holding].sort()).toEqual(["a", "b", "c"])
    // `d` waits for a slot. The first release only brings the count back
    // to the cap: `d` does not start yet.
    h.release("b")
    await until(() => !h.holding.has("b"))
    h.resetPeak()
    await tick()
    expect(h.started).toEqual(["a", "b", "c"])
    expect(h.holding.size).toBeLessThanOrEqual(2)
    // The next release hands the slot to `d`.
    h.release("c")
    await until(() => h.started.length === 4)
    expect(h.peak()).toBeLessThanOrEqual(2)
    h.release("a")
    h.release("d")
    const results = await batch
    expect(results.map((r) => r.content)).toEqual(["ok a", "ok b", "ok c", "ok d"])
    expect(h.peak()).toBeLessThanOrEqual(2)
    expect(h.saved.every((s) => !s.synthetic)).toBe(true)
  })

  test("a user abort after a promote keeps the handle and aborts the rest", async () => {
    const a = adopter()
    const h = harness(2, a.adopter)
    const ac = new AbortController()
    const batch = runToolCalls(h.host, [call("a"), call("b")], ac.signal)
    await until(() => h.started.length === 2)
    await h.calls.promote("a")
    const jobSignal = h.calls.get("a")?.signal
    ac.abort()
    h.release("b")
    const results = await batch
    expect(results[0]?.content).toBe("handle a")
    // The turn abort reached `b`, not the promoted `a`.
    expect(h.calls.get("b")?.signal.aborted).toBe(true)
    expect(jobSignal?.aborted).toBe(false)
    h.release("a")
  })
})
