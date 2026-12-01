/**
 * The provider lifecycle of `attachBackgroundProvider` (review 1b1 M3, M5,
 * t3), with a stub loader:
 *
 * - A factory that throws, or that takes longer than the time limit, leaves
 *   the core with no provider and a warning (also with no diagnostics in
 *   the deps: the process diagnostics get it).
 * - The dispose detaches `ctx.jobs` and calls `provider.dispose()` once.
 *   `openAgentCoreSession` calls it at session close, and `buildAgentCore`
 *   keeps it in the core.
 * - A second attach is refused, and the first provider stays.
 * - The production order: the restore runs before the factory, so a
 *   reconcile post from the factory of an id that the session already has
 *   is a duplicate. With no records in the deps, the session file of the
 *   store gives them.
 *
 * @module background/attach-provider.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type {
  BackgroundProvider,
  BackgroundProviderContext,
  JobsClient,
  PostAnswer,
} from "../../plugin-api/src/types/background.ts"
import type { AuthResult } from "../auth/auth.ts"
import { getDiagnosticBus } from "../bus/diagnostic-bus.ts"
import type { StreamedResponse } from "../client/types.ts"
import { openAgentCoreSession } from "../loops/assemble.ts"
import { LoaderBackground } from "../plugins/loader/background-provider.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import {
  attachBackgroundProvider,
  BACKGROUND_PROVIDER_FAILED,
  type BackgroundLoader,
} from "./attach-provider.ts"
import { BACKGROUND_ATTACH_TWICE, coreBackgroundOf } from "./core-background.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const JOBS: JobsClient = {
  start: async () => ({ jobId: "jx" }),
  status: async () => undefined,
  stop: async () => false,
  list: async () => [],
}

/** A provider that counts its `dispose` calls. */
function provider(): BackgroundProvider & { disposed: number } {
  const p = {
    disposed: 0,
    port: {
      adopt: async () => ({
        ok: true as const,
        jobId: "j1",
        logPath: "",
        handle: { content: "h", isError: false },
      }),
    },
    jobs: JOBS,
    dispose() {
      p.disposed++
    },
  }
  return p
}

type Factory = (ctx: BackgroundProviderContext) => BackgroundProvider | Promise<BackgroundProvider>

/** A stub loader with a provider factory and a real `LoaderBackground`. */
function loaderWith(factory: Factory) {
  const background = new LoaderBackground(() => undefined)
  background.provider = { pluginId: "stub", packageDir: "/tmp/stub", factory }
  const loader = {
    background,
    agentContext: () => undefined,
    getPromptBlocksAsync: async () => ({ afterInstructions: null, sessionContext: null }),
    getPromptBlock: () => null,
    getExtraTools: () => [],
    getToolAliases: () => new Map<string, string>(),
    hasTool: () => false,
  }
  return { loader, background }
}

const done = async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
  yield ""
  return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" } as never
}

async function bareCore() {
  return buildTestCore({ auth: AUTH, sendFn: done as never })
}

/** Collect the diagnostic sources of the process bus while `fn` runs. */
async function sources(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = []
  const off = getDiagnosticBus().on("*", (e) => seen.push(e.source))
  try {
    await fn()
  } finally {
    off()
  }
  return seen
}

describe("attachBackgroundProvider: the factory (review 1b1 M5)", () => {
  it("a factory that throws: no provider, a warning on the process diagnostics", async () => {
    const core = await bareCore()
    const { loader } = loaderWith(() => {
      throw new Error("factory bug")
    })
    let detach: unknown = "unset"
    const seen = await sources(async () => {
      detach = await attachBackgroundProvider(core, { loader: loader as BackgroundLoader })
    })
    expect(detach).toBeUndefined()
    expect(seen).toContain(BACKGROUND_PROVIDER_FAILED)
    expect(core.jobs()).toBeUndefined()
  })

  it("a factory that hangs: the attach ends at the time limit, with no provider", async () => {
    const core = await bareCore()
    let finish: (p: BackgroundProvider) => void = () => {}
    const late = provider()
    const { loader } = loaderWith(
      () =>
        new Promise<BackgroundProvider>((resolve) => {
          finish = resolve
        }),
    )
    const warns: string[] = []
    const detach = await attachBackgroundProvider(core, {
      loader: loader as BackgroundLoader,
      factoryTimeoutMs: 20,
      diagnostics: { warn: (id: string) => warns.push(id) } as never,
    })
    expect(detach).toBeUndefined()
    expect(warns).toEqual([BACKGROUND_PROVIDER_FAILED])
    expect(core.jobs()).toBeUndefined()
    // A provider that comes after the time limit is released, never attached.
    finish(late)
    await Promise.resolve()
    await Promise.resolve()
    expect(late.disposed).toBe(1)
    expect(core.jobs()).toBeUndefined()
  })
})

describe("attachBackgroundProvider: dispose and the second attach (review 1b1 M5)", () => {
  it("the dispose detaches ctx.jobs and calls provider.dispose once", async () => {
    const core = await bareCore()
    const p = provider()
    const { loader, background } = loaderWith(() => p)
    const dispose = await attachBackgroundProvider(core, {
      loader: loader as BackgroundLoader,
      sessionId: "s1",
    })
    expect(core.jobs()).toBe(JOBS)
    expect(background.jobsFor("s1")).toBe(JOBS)
    dispose?.()
    dispose?.()
    expect(p.disposed).toBe(1)
    expect(background.attachedSessions).toBe(0)
    expect(core.jobs()).toBeUndefined()
    expect(core.runningCalls()).toEqual([])
  })

  it("buildAgentCore keeps the dispose in the core", async () => {
    const p = provider()
    const { loader, background } = loaderWith(() => p)
    const core = await buildTestCore({
      auth: AUTH,
      sendFn: done as never,
      loader: loader as unknown as PluginLoader,
      sessionId: "s2",
    })
    expect(background.attachedSessions).toBe(1)
    coreBackgroundOf(core).dispose()
    expect(background.attachedSessions).toBe(0)
    expect(p.disposed).toBe(1)
  })

  it("openAgentCoreSession calls the dispose at session close", async () => {
    const p = provider()
    const { loader, background } = loaderWith(() => p)
    const session = await openAgentCoreSession({
      auth: AUTH,
      model: "test-model",
      sendFn: done as never,
      loader: loader as unknown as PluginLoader,
      modeManager: null,
      store: null,
      blobStore: null,
      saveEcho: null,
      turnAttachments: [],
    })
    expect(background.attachedSessions).toBe(1)
    session.close()
    expect(p.disposed).toBe(1)
    expect(background.attachedSessions).toBe(0)
  })

  it("a second attach is refused with a warning, and the first provider stays", async () => {
    const core = await bareCore()
    const first = provider()
    const second = provider()
    const bg = coreBackgroundOf(core)
    expect(bg.attach({ provider: first, sessionId: "s" })).toBe(true)
    let ok = true
    const seen = await sources(async () => {
      ok = bg.attach({ provider: second, sessionId: "s" })
    })
    expect(ok).toBe(false)
    expect(seen).toContain(BACKGROUND_ATTACH_TWICE)
    expect(core.jobs()).toBe(first.jobs)
  })
})

describe("attachBackgroundProvider: the records (review 1b1 M3, t3)", () => {
  function openStore(dir: string, sid: string) {
    return SessionStore.open({
      sid,
      model: "test-model",
      cwd: "/tmp",
      systemHash: "h",
      toolsHash: "h",
      agentVersion: "test",
      dir,
      existsOk: true,
    })
  }

  it("restore runs before the factory, from the session file of the store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-attach-"))
    dirs.push(dir)
    const store = openStore(dir, "att")
    store.appendToolResult(
      { type: "tool_result", tool_use_id: "c1", content: "moved" },
      new Date(),
      undefined,
      undefined,
      { jobId: "j1", trigger: "user" },
    )
    store.appendJobSettled({
      jobId: "j1",
      callId: "c1",
      tool: "Look",
      title: "t",
      status: "done",
      durationMs: 1,
      bodyRef: "att.jobresults/1.json",
      bytes: 2,
      settledAt: 1,
      seq: 1,
      at: 1,
    })
    store.appendToolResult(
      { type: "tool_result", tool_use_id: "c2", content: "moved" },
      new Date(),
      undefined,
      undefined,
      { jobId: "j2", trigger: "user" },
    )
    // The factory reconciles at start: j1 again (settled), and j2 (running).
    const answers: PostAnswer[] = []
    const { loader } = loaderWith((ctx) => {
      for (const [jobId, callId] of [
        ["j1", "c1"],
        ["j2", "c2"],
      ] as const) {
        answers.push(
          ctx.agent.jobResults.post({
            jobId,
            callId,
            tool: "Look",
            title: "t",
            status: "lost",
            result: { content: "lost", isError: true },
            startedAt: 0,
            settledAt: 2,
          }),
        )
      }
      return provider()
    })
    const core = await buildTestCore({
      auth: AUTH,
      sendFn: done as never,
      loader: loader as unknown as PluginLoader,
      store: openStore(dir, "att"),
    })
    expect(answers).toEqual(["duplicate", "accepted"])
    const refs = coreBackgroundOf(core).ledger()?.pendingRefs() ?? []
    expect(refs.map((r) => r.jobId)).toEqual(["j1", "j2"])
    expect(core.hasPendingJobResults()).toBe(true)
  })
})
