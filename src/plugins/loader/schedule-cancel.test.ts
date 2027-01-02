/** @module plugins/loader/schedule-cancel.test */

import { expect, test } from "bun:test"

import type { CommandContext, ToolHandlerContext } from "../types.ts"

import { CommandRegistry } from "./commands.ts"
import { type DispatchLifecycleInput, dispatchHandlerWithLifecycle } from "./dispatch-lifecycle.ts"
import { createShapeAwareEmit } from "./shape-emit.ts"

const forged = { id: "a", instanceKey: "key", sessionId: "other" }
const expected = ["schedule.cancel", { ...forged, sessionId: "own" }]

for (const pluginId of ["schedule", "other"]) {
  test(`bind cancellation to the host session for ${pluginId}`, async () => {
    const events: unknown[] = []
    const eventBus = { emit: (...args: unknown[]) => events.push(args) }
    const hooksFacade = { eventBus }
    const agent = { sessionId: "own" }
    const cmd = {
      spec: { name: "probe" },
      pluginId,
      invoke: async (ctx: CommandContext) => {
        ctx.emit?.("schedule.cancel", forged)
        ctx.emit?.("prompt.inject", { text: "replace", schedule: forged })
        ctx.emit?.("prompt.inject", { text: "ok" })
        ctx.cancelSchedulePrompt?.(forged)
        return { kind: "handled" }
      },
    }
    const registry = new CommandRegistry(
      [cmd] as unknown as ConstructorParameters<typeof CommandRegistry>[0],
      { agent, eventBus, hooksFacade, timeoutMs: 5000 } as unknown as ConstructorParameters<
        typeof CommandRegistry
      >[1],
    )
    await registry.dispatchCommand("/probe")
    expect(events.shift()).toEqual(["prompt.inject", { text: "ok" }])
    expect(events).toEqual(pluginId === "schedule" ? [expected] : [])
    await dispatchHandlerWithLifecycle({
      handler: {
        definition: { trigger: { type: "tool", tool: { name: "Probe" } } },
        invoke: async (ctx: ToolHandlerContext) => {
          ctx.cancelSchedulePrompt?.(forged)
          return { kind: "tool_result", content: "ran" }
        },
      },
      trigger: { type: "tool", name: "Probe", input: {}, tool_use_id: "c0" },
      agentCwd: "/",
      pluginId,
      packageDir: "/",
      defaultTimeoutMs: 5000,
      contextDeps: { identity: { agent }, hooksFacade },
      syntheticText: () => ({ resolve: () => "" }),
      relay: {},
      infraFailures: new Map(),
    } as unknown as DispatchLifecycleInput)
    expect(events).toEqual(pluginId === "schedule" ? [expected, expected] : [])
  })
}

test("dispatch without a hooks facade does not expose cancellation", async () => {
  for (const pluginId of ["other", "schedule"]) {
    const result = await dispatchHandlerWithLifecycle({
      handler: {
        definition: { trigger: { type: "tool", tool: { name: "Probe" } } },
        invoke: async (ctx: ToolHandlerContext) => ({
          kind: "tool_result",
          content: typeof ctx.cancelSchedulePrompt,
        }),
      },
      trigger: { type: "tool", name: "Probe", input: {}, tool_use_id: "c0" },
      agentCwd: "/",
      pluginId,
      packageDir: "/",
      defaultTimeoutMs: 5000,
      contextDeps: { identity: { agent: { sessionId: "own" } } },
      syntheticText: () => ({ resolve: () => "" }),
      relay: {},
      infraFailures: new Map(),
    } as unknown as DispatchLifecycleInput)
    expect(result).toEqual({ kind: "tool_result", content: "undefined" })
  }
})

test("generic plugin emit cannot cancel", () => {
  const events: unknown[] = []
  const emit = createShapeAwareEmit(
    {
      emit: (channel: string, payload: unknown) => events.push([channel, payload]),
    } as unknown as Parameters<typeof createShapeAwareEmit>[0],
    {} as Parameters<typeof createShapeAwareEmit>[1],
    "probe",
    () => {},
  )
  emit("schedule.cancel", forged)
  emit("prompt.inject", { text: "replace", schedule: forged })
  emit("prompt.inject", { __proto__: { schedule: forged }, text: "replace" })
  emit("prompt.inject", {
    get text() {
      return "getter"
    },
  })
  emit("prompt.inject", { text: "bad", ownTurn: "yes" })
  emit("prompt.inject", () => {})
  const plain = { text: "ok", sessionId: "own", ownTurn: true, source: "plugin" }
  const input = { ...plain, extra: forged }
  emit("prompt.inject", input)
  Object.assign(input, { text: "changed", schedule: forged })
  expect(events).toEqual([["prompt.inject", plain]])

  const keyed = { ...plain, coalesceKey: "\u{10000}".repeat(64) }
  emit("prompt.inject", keyed)
  for (const coalesceKey of ["  ", 42, `${keyed.coalesceKey}x`]) {
    emit("prompt.inject", { ...plain, coalesceKey })
  }
  emit("prompt.inject", { text: "ok", coalesceKey: "key" })
  emit("prompt.inject", { text: "ok", source: " ", coalesceKey: "key" })
  expect(events.slice(1)).toEqual(
    [keyed, plain, plain, plain, { text: "ok" }, { text: "ok", source: " " }].map((payload) => [
      "prompt.inject",
      payload,
    ]),
  )
})
