/**
 * An abort between the dispatch of a plugin handler and its start. The handler
 * starts in a queued callback, so the abort can come first.
 *
 * @module plugins/loader/dispatch-lifecycle.abort.test
 */

import { describe, expect, it } from "bun:test"

import type { ToolTrigger } from "../types.ts"

import { type DispatchLifecycleInput, dispatchHandlerWithLifecycle } from "./dispatch-lifecycle.ts"

const TOOL = { type: "tool", name: "Probe", input: {}, tool_use_id: "c0" } as ToolTrigger
const TAG = { type: "tag", name: "probe", attrs: {}, body: "" } as unknown as ToolTrigger

function setup(trigger: ToolTrigger) {
  const ac = new AbortController()
  let starts = 0
  const input = {
    handler: {
      definition: { trigger: { type: trigger.type, tool: { name: "Probe" } } },
      invoke: async () => {
        starts++
        return trigger.type === "tool"
          ? { kind: "tool_result", content: "ran" }
          : { kind: "rendered", ansi: "drawn" }
      },
    },
    trigger,
    agentCwd: "/",
    pluginId: "probe",
    packageDir: "/",
    defaultTimeoutMs: 5000,
    externalSignal: ac.signal,
    contextDeps: { identity: {}, hooksFacade: {} },
    syntheticText: () => ({ resolve: () => "" }),
    relay: {},
    infraFailures: new Map(),
  } as unknown as DispatchLifecycleInput
  return { ac, starts: () => starts, dispatch: () => dispatchHandlerWithLifecycle(input) }
}

describe("an abort before the queued handler starts", () => {
  it("no abort: the handler starts one time", async () => {
    const t = setup(TOOL)
    expect(await t.dispatch()).toEqual({ kind: "tool_result", content: "ran" })
    expect(t.starts()).toBe(1)
  })

  it("directly after the dispatch: no start, and the canceled result", async () => {
    const t = setup(TOOL)
    const result = t.dispatch()
    expect(t.starts()).toBe(0)
    t.ac.abort()
    expect(await result).toEqual({ kind: "tool_result", content: "canceled", is_error: true })
    expect(t.starts()).toBe(0)
  })

  it("in a microtask that was queued before: no start, and the canceled result", async () => {
    const t = setup(TOOL)
    queueMicrotask(() => t.ac.abort())
    expect(await t.dispatch()).toEqual({
      kind: "tool_result",
      content: "canceled",
      is_error: true,
    })
    expect(t.starts()).toBe(0)
  })

  it("a tag handler is not a tool call: it starts, as before", async () => {
    const t = setup(TAG)
    const result = t.dispatch()
    t.ac.abort()
    expect(await result).toEqual({ kind: "rendered", ansi: "drawn" })
    expect(t.starts()).toBe(1)
  })
})
