/**
 * `ctx.run.target` of a hook context: the live target at dispatch time. The
 * session scope wins over the loader target source. With no source, the field
 * is absent and `ctx.run` keeps its other facts.
 */

import { describe, expect, test } from "bun:test"

import type {
  HookHandlerContext,
  ResolvedHookSub,
  RunModeFact,
  TargetSnapshot,
} from "@minimal-agent/core/plugin-api/types/plugin"

import { runInSessionScope, type SessionScope } from "../../infra/session-scope.ts"
import { Hooks } from "../hooks/hooks.ts"

import { registerHookSub } from "./event-subs.ts"

const REPL: RunModeFact = { mode: "repl", interactive: true }
const NO_ENV: NodeJS.ProcessEnv = {}

function capture(): { sub: ResolvedHookSub; seen: (RunModeFact | undefined)[] } {
  const seen: (RunModeFact | undefined)[] = []
  const sub: ResolvedHookSub = {
    definition: {
      id: "probe",
      channel: "tool.willInvoke",
      handler: { type: "module", path: "./probe.ts" },
    },
    entryAbsolute: "/pkg/probe.ts",
    invoke: (_payload: unknown, ctx: HookHandlerContext) => {
      seen.push(ctx.run)
      return undefined
    },
  }
  return { sub, seen }
}

const payload = { tool: "Bash", toolUseId: "1", input: {}, cwd: "/" }

function scopeWith(target: () => TargetSnapshot): SessionScope {
  return { agent: () => undefined, queryTarget: target } as unknown as SessionScope
}

describe("ctx.run.target", () => {
  test("a hook context reads the current target", async () => {
    const hooks = new Hooks({ logger: () => {} })
    const { sub, seen } = capture()
    const target = (): TargetSnapshot => ({ providerId: "p", model: "m1", effort: "high" })
    registerHookSub(
      hooks,
      "/pkg",
      sub,
      () => {},
      "probe",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        runMode: () => REPL,
        target,
        env: NO_ENV,
      },
    )
    await hooks.emitChain("tool.willInvoke", payload)
    expect(seen[0]).toEqual({ ...REPL, target: { providerId: "p", model: "m1", effort: "high" } })
  })

  test("the next dispatch shows a new model after a switch", async () => {
    const hooks = new Hooks({ logger: () => {} })
    const { sub, seen } = capture()
    let model = "m1"
    registerHookSub(
      hooks,
      "/pkg",
      sub,
      () => {},
      "probe",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        runMode: () => REPL,
        target: () => ({ model }),
        env: NO_ENV,
      },
    )
    await hooks.emitChain("tool.willInvoke", payload)
    model = "m2"
    await hooks.emitChain("tool.willInvoke", payload)
    expect(seen.map((r) => r?.target?.model)).toEqual(["m1", "m2"])
  })

  test("the session scope target wins over the loader source", async () => {
    const hooks = new Hooks({ logger: () => {} })
    const { sub, seen } = capture()
    registerHookSub(
      hooks,
      "/pkg",
      sub,
      () => {},
      "probe",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        runMode: () => REPL,
        target: () => ({ model: "boot" }),
        env: NO_ENV,
      },
    )
    let model = "s1"
    const scope = scopeWith(() => ({ model }))
    await runInSessionScope(scope, () => hooks.emitChain("tool.willInvoke", payload))
    model = "s2"
    await runInSessionScope(scope, () => hooks.emitChain("tool.willInvoke", payload))
    expect(seen.map((r) => r?.target?.model)).toEqual(["s1", "s2"])
  })

  test("no target source: target is absent and ctx.run still works", async () => {
    const hooks = new Hooks({ logger: () => {} })
    const { sub, seen } = capture()
    registerHookSub(
      hooks,
      "/pkg",
      sub,
      () => {},
      "probe",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        runMode: () => REPL,
        env: NO_ENV,
      },
    )
    await hooks.emitChain("tool.willInvoke", payload)
    expect(seen[0]).toEqual(REPL)
    expect(seen[0]?.target).toBeUndefined()
  })

  test("a target source that throws gives no target", async () => {
    const hooks = new Hooks({ logger: () => {} })
    const { sub, seen } = capture()
    registerHookSub(
      hooks,
      "/pkg",
      sub,
      () => {},
      "probe",
      undefined,
      undefined,
      undefined,
      undefined,
      {
        runMode: () => REPL,
        target: () => {
          throw new Error("no target")
        },
        env: NO_ENV,
      },
    )
    await hooks.emitChain("tool.willInvoke", payload)
    expect(seen[0]).toEqual(REPL)
  })
})
