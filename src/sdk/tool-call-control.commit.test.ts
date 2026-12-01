/**
 * The commit of a promoted handle (review 1b1 m3) and the dispatch timeout
 * of a plugin call around a promote (review 1b1 m2):
 *
 * - A handle write that throws leaves the call not committed: no
 *   `onCommitted`, the promote outcome waits, and `endBatch` tries again.
 * - When the last try fails too, a diagnostic, and the promote stays in
 *   memory (`onCommitted` once, outcome `ok`).
 * - The dispatch timeout pauses when the promote wins the race, and arms
 *   the rest of the time again when the adopter throws.
 *
 * @module sdk/tool-call-control.commit.test
 */

import { describe, expect, it } from "bun:test"

import type { ToolPromotion } from "../../plugin-api/src/types/background.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import { type ArmTimer, linkDispatchAbort } from "../plugins/loader/background-provider.ts"

import {
  type CallAdopter,
  type CallControl,
  CallRegistry,
  registerCallSignal,
  TOOL_CALL_HANDLE_WRITE_FAILED,
} from "./tool-call-control.ts"

const tool = (id: string): ToolUseBlock => ({ type: "tool_use", id, name: "Look", input: {} })

const okAdopter: CallAdopter = {
  adopt: async (req) => ({
    jobId: "j1",
    logPath: "/tmp/j1.log",
    handle: { content: `moved ${req.callId}`, isError: false },
  }),
}

/** A registry whose host persistence fails `failures` times, then works. */
function registry(failures: number, adopter: CallAdopter = okAdopter) {
  const written: string[] = []
  const committed: string[] = []
  const warns: string[] = []
  let left = failures
  const calls = new CallRegistry()
  calls.adopter = adopter
  calls.promotableTool = () => true
  calls.onCommitted = (callId: string, p: ToolPromotion) => committed.push(`${callId}:${p.jobId}`)
  calls.beginBatch({
    now: () => 0,
    diagnostics: { warn: (id: string) => warns.push(id) } as unknown as Diagnostics,
    persistence: {
      appendToolResult: () => {},
      appendSyntheticToolResult: (r: ToolResultBlock) => {
        if (left-- > 0) throw new Error("EIO")
        written.push(r.tool_use_id)
      },
    } as never,
  })
  return { calls, written, committed, warns }
}

/** Promote one running call and adopt it with a deferred persist. */
async function adopted(calls: CallRegistry, id: string): Promise<CallControl> {
  const control = calls.open(tool(id), undefined)
  control.markRunning()
  void calls.promote(id)
  const handle = await control.adopt(new Promise(() => {}), {}, { deferPersist: true })
  if (!handle) throw new Error("not adopted")
  return control
}

describe("commit of a promoted handle (review 1b1 m3)", () => {
  it("a write that throws leaves the call not committed, and endBatch tries again", async () => {
    const s = registry(1)
    const control = await adopted(s.calls, "c1")
    let outcome: unknown
    void control.promote({ trigger: "user" }).then((o) => {
      outcome = o
    })
    expect(() => control.commit(control.handle as ToolResultBlock)).toThrow("EIO")
    expect(control.isCommitted).toBe(false)
    expect(s.committed).toEqual([])
    await Promise.resolve()
    expect(outcome).toBeUndefined()
    s.calls.endBatch()
    expect(control.isCommitted).toBe(true)
    expect(s.written).toEqual(["c1"])
    expect(s.committed).toEqual(["c1:j1"])
    await Promise.resolve()
    expect(outcome).toEqual({ ok: true, jobId: "j1" })
    expect(s.warns).toEqual([])
  })

  it("when the last try fails too: a diagnostic, and the promote stays in memory", async () => {
    const s = registry(2)
    const control = await adopted(s.calls, "c1")
    expect(() => control.commit(control.handle as ToolResultBlock)).toThrow("EIO")
    s.calls.endBatch()
    expect(s.warns).toEqual([TOOL_CALL_HANDLE_WRITE_FAILED])
    expect(s.written).toEqual([])
    expect(s.committed).toEqual(["c1:j1"])
    expect(control.isCommitted).toBe(true)
    // The handle stays known for orphan repair.
    expect(s.calls.handles.get("c1")?.content).toBe("moved c1")
  })

  it("a good write commits once: endBatch writes nothing again", async () => {
    const s = registry(0)
    const control = await adopted(s.calls, "c1")
    control.commit(control.handle as ToolResultBlock)
    s.calls.endBatch()
    expect(s.written).toEqual(["c1"])
    expect(s.committed).toEqual(["c1:j1"])
  })
})

/** A fake clock and timer: `advance` fires the timers that are due. */
function fakeTimer() {
  let now = 0
  let next = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const armed: number[] = []
  const arm: ArmTimer = (fn, ms) => {
    armed.push(ms)
    const id = next++
    timers.set(id, { at: now + ms, fn })
    return () => {
      timers.delete(id)
    }
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id)
        t.fn()
      }
    }
  }
  return { arm, now: () => now, armed, advance, live: () => timers.size }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("dispatch timeout around a promote (review 1b1 m2)", () => {
  it("pauses at the promote: a slow adopt past the timeout does not abort the call", async () => {
    let release: () => void = () => {}
    const slow: CallAdopter = {
      adopt: async (req) => {
        await new Promise<void>((r) => {
          release = r
        })
        return okAdopter.adopt(req)
      },
    }
    const s = registry(0, slow)
    const control = s.calls.open(tool("c1"), undefined)
    control.markRunning()
    const t = fakeTimer()
    const ctrl = new AbortController()
    linkDispatchAbort(ctrl, 1_000, registerCallSignal(control), t.arm, t.now)
    t.advance(400)
    void s.calls.promote("c1")
    const adopting = control.adopt(new Promise(() => {}), {}, { deferPersist: true })
    await flush()
    expect(t.live()).toBe(0)
    t.advance(5_000)
    expect(ctrl.signal.aborted).toBe(false)
    release()
    expect(await adopting).toBeDefined()
    await flush()
    expect(t.armed).toEqual([1_000])
    expect(ctrl.signal.aborted).toBe(false)
  })

  it("a failed adopt arms the rest of the time again", async () => {
    const throws: CallAdopter = {
      adopt: async () => {
        throw new Error("adopter bug")
      },
    }
    const s = registry(0, throws)
    const control = s.calls.open(tool("c1"), undefined)
    control.markRunning()
    const t = fakeTimer()
    const ctrl = new AbortController()
    linkDispatchAbort(ctrl, 1_000, registerCallSignal(control), t.arm, t.now)
    t.advance(400)
    void s.calls.promote("c1")
    expect(await control.adopt(new Promise(() => {}), {})).toBeUndefined()
    await flush()
    expect(t.armed).toEqual([1_000, 600])
    t.advance(599)
    expect(ctrl.signal.aborted).toBe(false)
    t.advance(1)
    expect(ctrl.signal.aborted).toBe(true)
  })

  it("with no promote, the timeout fires as before", () => {
    const s = registry(0)
    const control = s.calls.open(tool("c1"), undefined)
    const t = fakeTimer()
    const ctrl = new AbortController()
    linkDispatchAbort(ctrl, 1_000, registerCallSignal(control), t.arm, t.now)
    t.advance(1_000)
    expect(ctrl.signal.aborted).toBe(true)
  })
})
