/**
 * Promote inside the tool round (background promotion design 7.1): the race
 * after admission, the promote channel before the adopter, the settle race,
 * the stream drop after a promote, no count limit, and an adopter that
 * throws, a run that rejects, and a host executor that never races. The
 * round runs a fake built-in tool through the `executeTool` test seam. A
 * fake adopter takes the run. The test waits for states with `until`.
 *
 * @module loops/tool-round.promote.test
 */

import { describe, expect, test } from "bun:test"

import type { ToolViewEvent } from "../agent/tool-view-port.ts"
import type { ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import { allowDecision, type LifecyclePort, NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import {
  type CallAdopter,
  type CallControl,
  CallRegistry,
  registerCallSignal,
} from "../sdk/tool-call-control.ts"
import type { SessionStore } from "../session/session-store.ts"
import { until } from "../test-utils/until.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"
import type { executeTool } from "../tools/tools.ts"

import { executeToolRound, type ToolRoundContext } from "./tool-round.ts"

type RunFn = typeof executeTool

const bash = (id: string): ToolUseBlock => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command: `echo ${id}` },
})

/** A fake run that the test ends, with access to its stream callbacks. */
function fakeRun() {
  let finish: (text: string) => void = () => {}
  let fail: (error: Error) => void = () => {}
  let stdout: ((s: string) => void) | undefined
  let started = false
  const run: RunFn = (_name, _input, opts) => {
    started = true
    stdout = opts?.onStdout
    return new Promise((res, rej) => {
      finish = (text) => res({ content: text, is_error: false } as never)
      fail = rej
    })
  }
  return {
    run,
    started: () => started,
    finish: (t: string) => finish(t),
    fail: (e: Error) => fail(e),
    write: (s: string) => stdout?.(s),
  }
}

function setup(opts: { adopter?: CallAdopter; lifecycle?: LifecyclePort } = {}) {
  const records: string[] = []
  const events: ToolViewEvent[] = []
  const calls = new CallRegistry()
  calls.adopter = opts.adopter
  calls.promotableTool = () => true
  calls.beginBatch({
    now: () => 0,
    persistence: {
      appendToolResult: (r: ToolResultBlock) => records.push(`result:${r.tool_use_id}`),
      appendSyntheticToolResult: (r: ToolResultBlock, p?: { jobId: string; trigger: string }) =>
        records.push(`handle:${r.tool_use_id}${p ? `:${p.jobId}:${p.trigger}` : ""}`),
    } as never,
  })
  const store = {
    appendToolResult: (
      r: ToolResultBlock,
      _now?: unknown,
      _raw?: unknown,
      _rec?: unknown,
      p?: { jobId: string; trigger: string },
    ) => records.push(`store:${r.tool_use_id}${p ? `:${p.jobId}:${p.trigger}` : ""}`),
  } as unknown as SessionStore
  const ctx = (control: CallControl, run: RunFn): ToolRoundContext => ({
    loader: null,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store,
    lifecycle: opts.lifecycle ?? NOOP_LIFECYCLE,
    signal: registerCallSignal(control),
    toolView: { onToolEvent: (e) => void events.push(e) },
    executeTool: run,
  })
  return { calls, records, events, ctx }
}

/** A fake adopter that records the order of what it sees. */
function recordingAdopter(log: string[], opts: { throws?: boolean } = {}): CallAdopter {
  let n = 0
  return {
    async adopt(req) {
      log.push(`adopt:${req.callId}:${req.trigger}`)
      if (opts.throws) throw new Error("adopter bug")
      n++
      return {
        jobId: `j${n}`,
        logPath: `/tmp/j${n}.log`,
        handle: { content: `moved ${req.callId} to j${n}`, isError: false },
      }
    },
  }
}

describe("tool round: promote", () => {
  test("a call on approval answers not-running", async () => {
    let approve: () => void = () => {}
    let inHook = false
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      beforeTool: (payload) =>
        new Promise((res) => {
          inHook = true
          approve = () => res(allowDecision(payload))
        }),
    }
    const s = setup({ adopter: recordingAdopter([]), lifecycle })
    const tool = bash("t1")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    // Wait until the round is in the approval hook.
    await until(() => inHook)
    expect(control.phase).toBe("waiting")
    expect(s.calls.running()).toMatchObject([{ callId: "t1", phase: "waiting", promotable: false }])
    expect(await s.calls.promote("t1")).toEqual({ ok: false, why: "not-running" })
    approve()
    await until(() => r.started())
    expect(control.phase).toBe("running")
    r.finish("done")
    expect((await round).content).toContain("done")
  })

  test("promoted resolves before the adopter runs, and the handle is the result", async () => {
    const log: string[] = []
    const s = setup({ adopter: recordingAdopter(log) })
    const tool = bash("t2")
    const control = s.calls.open(tool, undefined)
    void control.promoted.then((req) => log.push(`promoted:${req.trigger}`))
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    const outcome = await s.calls.promote("t2", { trigger: "policy" })
    expect(outcome).toEqual({ ok: true, jobId: "j1" })
    expect(log).toEqual(["promoted:policy", "adopt:t2:policy"])
    const block = await round
    expect(block.content).toBe("moved t2 to j1")
    // Persisted by the round's store after the post-run steps (review m2),
    // as ONE record with its mark, never a second time.
    expect(s.records).toEqual(["store:t2:j1:policy"])
    expect(control.handle?.content).toBe("moved t2 to j1")
    r.finish("late")
  })

  test("the settle race: the real result wins and the trigger gets already-settled", async () => {
    const s = setup({ adopter: recordingAdopter([]) })
    const tool = bash("t3")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    r.finish("real")
    const outcome = await s.calls.promote("t3")
    expect(outcome).toEqual({ ok: false, why: "already-settled" })
    expect((await round).content).toContain("real")
    expect(s.records).toEqual(["store:t3"])
    expect(await s.calls.promote("t3")).toEqual({ ok: false, why: "already-settled" })
  })

  test("stream calls after a promote are dropped", async () => {
    const s = setup({ adopter: recordingAdopter([]) })
    const tool = bash("t4")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    r.write("before\n")
    await s.calls.promote("t4")
    r.write("after\n")
    await round
    const chunks = s.events.flatMap((e) => (e.type === "output" ? [e.chunk] : []))
    expect(chunks).toEqual(["before\n"])
    r.finish("x")
  })

  test("many promotes in one session are never refused for a count", async () => {
    const s = setup({ adopter: recordingAdopter([]) })
    const outcomes: unknown[] = []
    for (let i = 0; i < 60; i++) {
      const tool = bash(`m${i}`)
      const control = s.calls.open(tool, undefined)
      const r = fakeRun()
      const round = executeToolRound(tool, s.ctx(control, r.run))
      await until(() => r.started())
      outcomes.push(await s.calls.promote(tool.id))
      await round
      r.finish("x")
    }
    expect(outcomes.every((o) => (o as { ok: boolean }).ok)).toBe(true)
    expect(s.calls.handles.size).toBe(60)
  })

  test("an adopter that throws: the call stays in the foreground and gets its real result", async () => {
    const log: string[] = []
    const s = setup({ adopter: recordingAdopter(log, { throws: true }) })
    const tool = bash("t5")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    expect(await s.calls.promote("t5")).toEqual({ ok: false, why: "no-background-port" })
    expect(control.promotable).toBe(false)
    r.write("still live\n")
    r.finish("foreground")
    expect((await round).content).toContain("foreground")
    expect(s.records).toEqual(["store:t5"])
    expect(s.events.some((e) => e.type === "output" && e.chunk === "still live\n")).toBe(true)
  })

  test("with no adopter the answer is no-background-port", async () => {
    const s = setup()
    const tool = bash("t6")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    expect(s.calls.running()).toMatchObject([{ callId: "t6", phase: "running", promotable: false }])
    expect(await s.calls.promote("t6")).toEqual({ ok: false, why: "no-background-port" })
    expect(await s.calls.promote("nope")).toEqual({ ok: false, why: "unknown-call" })
    r.finish("ok")
    await round
  })

  test("a turn abort reaches a running call, not a promoted one", async () => {
    const s = setup({ adopter: recordingAdopter([]) })
    const turn = new AbortController()
    const a = s.calls.open(bash("ta"), turn.signal)
    const b = s.calls.open(bash("tb"), turn.signal)
    const ra = fakeRun()
    const rb = fakeRun()
    const roundA = executeToolRound(bash("ta"), s.ctx(a, ra.run))
    void executeToolRound(bash("tb"), s.ctx(b, rb.run))
    await until(() => ra.started() && rb.started())
    await s.calls.promote("ta")
    await roundA
    turn.abort()
    expect(a.signal.aborted).toBe(false)
    expect(b.signal.aborted).toBe(true)
    // The job can still be stopped through its own channel.
    a.abort("job stop")
    expect(a.signal.aborted).toBe(true)
    ra.finish("x")
    rb.finish("y")
  })

  test("a run that rejects settles the call: a later promote gets already-settled", async () => {
    const s = setup({ adopter: recordingAdopter([]) })
    const tool = bash("t7")
    const control = s.calls.open(tool, undefined)
    const r = fakeRun()
    const round = executeToolRound(tool, s.ctx(control, r.run))
    await until(() => r.started())
    r.fail(new Error("tool crashed"))
    await round.catch(() => {})
    expect(control.phase).toBe("settled")
    expect(s.calls.running()).toEqual([])
    expect(await s.calls.promote("t7")).toEqual({ ok: false, why: "already-settled" })
  })

  test("a call that no executor marked running is not promotable", () => {
    const s = setup({ adopter: recordingAdopter([]) })
    // A host executor gets the per-call signal but never races the run.
    s.calls.open(bash("h1"), undefined)
    expect(s.calls.running()).toMatchObject([{ callId: "h1", phase: "waiting", promotable: false }])
  })
})
