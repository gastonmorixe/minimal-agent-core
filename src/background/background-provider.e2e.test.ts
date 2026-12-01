/**
 * The background provider through the real plugin loader (background
 * promotion design 7.4, 7.5, phase 1b part 1):
 *
 * - The loader rules: no provider gives no `ctx.jobs` and no job events;
 *   one provider per session, a second one gets a load warning and is
 *   ignored.
 * - End to end with a fixture plugin provider: a plugin tool call is
 *   promoted, the provider adopts it, the job ends, `post` answers
 *   `accepted`, core emits `job_settled`, and `hasPendingJobResults()` is
 *   true. The tool handler gets `ctx.jobs`.
 * - Review m9: the loader dispatch timeout does not abort a promoted call.
 * - Review m2: the resumed history equals the live one (the handle went
 *   through the post-run steps before it was persisted).
 *
 * The pairing check runs in throw mode on every request (core test preload).
 *
 * @module background/background-provider.e2e.test
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { Message, ToolUseBlock } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { createAgentContext } from "../plugins/agent-context.ts"
import { CORE_TOOLS } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import type { AgentCore } from "../sdk/agent-core.ts"
import type { AgentEvent } from "../sdk/events.ts"
import { findToolPairingViolations } from "../sdk/tool-pairing.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { until } from "../test-utils/until.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  delete (globalThis as Record<string, unknown>).__bgFixture
})

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

/** The shared state of the fixture modules (they run in this process). */
interface FixtureState {
  /** Resolve the run of the `Slow` tool. */
  finish?: (text: string) => void
  /** The `ctx.jobs` that the tool handler saw. */
  sawJobs?: unknown
  /** The abort of the tool handler signal (the dispatch timeout or the call). */
  aborted?: boolean
  /** The adopt requests and the sink. */
  adopted: {
    callId: string
    tool: string
    pending: Promise<{ content: string; isError: boolean }>
  }[]
  sink?: { post(c: unknown): string }
  answers: string[]
  factoryCalls: number
  /** The handle text of the fixture port. Default `moved <callId> to <jobId>`. */
  handleText?: string
}

function fixture(): FixtureState {
  const g = globalThis as Record<string, unknown>
  g.__bgFixture ??= { adopted: [], answers: [], factoryCalls: 0 }
  return g.__bgFixture as FixtureState
}

const TOOL_MODULE = `
export default async function (ctx) {
  const s = globalThis.__bgFixture
  s.sawJobs = ctx.jobs
  ctx.abort.addEventListener("abort", () => { s.aborted = true })
  return await new Promise((resolve) => {
    s.finish = (text) => resolve({ kind: "tool_result", content: text })
  })
}
`

const PROVIDER_MODULE = `
export default function (ctx) {
  const s = globalThis.__bgFixture
  s.factoryCalls++
  s.sink = ctx.agent.jobResults
  let n = 0
  return {
    port: {
      async adopt(req) {
        n++
        const jobId = "j" + n
        s.adopted.push(req)
        req.pending.then((result) => {
          s.answers.push(ctx.agent.jobResults.post({
            jobId, callId: req.callId, tool: req.tool, title: req.tool + " job",
            status: "done", result, startedAt: req.startedAt, settledAt: req.startedAt + 10,
          }))
        })
        return { ok: true, jobId, logPath: "/tmp/" + jobId + ".log",
          handle: { content: s.handleText ?? "moved " + req.callId + " to " + jobId, isError: false } }
      },
    },
    jobs: {
      start: async () => ({ jobId: "jx" }),
      status: async () => undefined,
      stop: async () => false,
      list: async () => [],
    },
  }
}
`

/** One plugin package with a `Slow` tool, and optionally a background provider. */
function writePlugin(root: string, id: string, opts: { provider?: boolean; tool?: boolean }) {
  const dir = join(root, "plugins", id)
  mkdirSync(dir, { recursive: true })
  const headless: Record<string, unknown> = {}
  if (opts.tool !== false) {
    headless.tools = [
      {
        id: "slow",
        trigger: {
          type: "tool",
          tool: {
            name: `Slow${id.replace(/[^a-z]/g, "")}`,
            description: "a slow tool",
            input_schema: { type: "object", properties: {} },
            explicitName: true,
            reason: "test fixture",
            background: { promotable: true },
          },
        },
        handler: { type: "module", path: "./tool.ts", export: "default" },
        interactive: false,
      },
    ]
  }
  if (opts.provider) headless.backgroundPort = { type: "module", path: "./provider.ts" }
  const manifest = { id, name: id, version: "0.1.0", description: "fixture", headless }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest))
  writeFileSync(join(dir, "tool.ts"), TOOL_MODULE)
  writeFileSync(join(dir, "provider.ts"), PROVIDER_MODULE)
  return dir
}

async function loadFixture(
  plugins: { id: string; provider?: boolean; tool?: boolean }[],
  timeoutMs?: number,
) {
  const home = tempDir("ma-bg-home-")
  for (const p of plugins) writePlugin(home, p.id, p)
  const logs: string[] = []
  const loader = await PluginLoader.load({
    userDir: home,
    roots: { project: [join(home, "nope", ".agents", "plugins")] },
    coreToolNames: CORE_TOOLS,
    logger: (m) => logs.push(m),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    agent: createAgentContext({
      sessionId: "bg-e2e",
      pid: process.pid,
      model: "test-model",
      version: "t",
    }),
  })
  return { loader, logs }
}

function modelPort(script: ToolUseBlock[][]) {
  const requests: Message[][] = []
  let call = 0
  const sendFn = async function* (opts: SendOptions) {
    const copy = JSON.parse(JSON.stringify(opts.messages)) as Message[]
    requests.push(copy)
    expect(findToolPairingViolations(copy)).toEqual([])
    const blocks = script[call++] ?? []
    yield ""
    return (
      blocks.length > 0
        ? { blocks, text: "", stopReason: "tool_use" }
        : { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    ) as StreamedResponse
  }
  return { sendFn, requests }
}

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<void> {
  for (;;) if ((await gen.next()).done) return
}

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

const slow = (id: string, name = "Slowalpha"): ToolUseBlock => ({
  type: "tool_use",
  id,
  name,
  input: {},
})

async function coreWith(
  loader: PluginLoader,
  script: ToolUseBlock[][],
  store: SessionStore | null = null,
  sessionId?: string,
): Promise<{ core: AgentCore; events: AgentEvent[]; port: ReturnType<typeof modelPort> }> {
  const events: AgentEvent[] = []
  const port = modelPort(script)
  const core = await buildTestCore({
    auth: AUTH,
    sendFn: port.sendFn as never,
    loader,
    store,
    eventSink: { emit: (e) => events.push(e) },
    ...(sessionId !== undefined ? { sessionId } : {}),
  })
  return { core, events, port }
}

describe("background provider: loader rules", () => {
  it("no provider: no ctx.jobs, no promote, no job events, no job records", async () => {
    fixture()
    const { loader } = await loadFixture([{ id: "alpha" }])
    expect(loader.background.provider).toBeUndefined()
    const dir = tempDir("ma-bg-none-")
    const { core, events } = await coreWith(loader, [[slow("c1")]], openStore(dir, "none"))
    expect(core.jobs()).toBeUndefined()
    const run = drain(core.run("go"))
    await until(() => core.runningCalls().length === 1)
    expect(core.runningCalls()[0]?.promotable).toBe(false)
    expect(await core.promoteToolCall("c1")).toEqual({ ok: false, why: "no-background-port" })
    expect(fixture().sawJobs).toBeUndefined()
    fixture().finish?.("result")
    await run
    expect(core.hasPendingJobResults()).toBe(false)
    expect(events.some((e) => e.type.startsWith("job_") || e.type === "tool_call_promoted")).toBe(
      false,
    )
    const kinds = loadSession("none", dir).records.map((r) => r.kind)
    expect(kinds).not.toContain("job_settled")
  })

  it("one provider per session: a second provider gets a load warning and is ignored", async () => {
    fixture()
    const { loader, logs } = await loadFixture([
      { id: "alpha", provider: true },
      { id: "beta", provider: true, tool: false },
    ])
    expect(loader.background.provider?.pluginId).toBe("alpha")
    expect(logs.some((l) => l.includes("backgroundPort ignored") && l.includes("alpha"))).toBe(true)
    await coreWith(loader, [])
    // One factory call: the session uses the first provider only.
    expect(fixture().factoryCalls).toBe(1)
  })
})

describe("background provider: end to end", () => {
  it("promote a plugin call, adopt, the job ends, post accepted, job_settled, pending", async () => {
    const s = fixture()
    const { loader } = await loadFixture([{ id: "alpha", provider: true }])
    const dir = tempDir("ma-bg-e2e-")
    const store = openStore(dir, "bg-e2e")
    const { core, events, port } = await coreWith(loader, [[slow("c1")]], store)
    expect(core.jobs()).toBeDefined()
    const run = drain(core.run("go"))
    await until(() => core.runningCalls().length === 1)
    expect(core.runningCalls()[0]?.promotable).toBe(true)
    expect(s.sawJobs).toBe(core.jobs())
    expect(await core.promoteToolCall("c1")).toEqual({ ok: true, jobId: "j1" })
    await run
    // The turn went on with the handle.
    const sent = port.requests.at(-1) as Message[]
    expect(JSON.stringify(sent)).toContain("moved c1 to j1")
    const promoted = events.find((e) => e.type === "tool_call_promoted")
    expect(promoted).toEqual({
      type: "tool_call_promoted",
      id: "c1",
      tool: "Slowalpha",
      jobId: "j1",
      trigger: "user",
    })
    const result = events.find((e) => e.type === "tool_result" && e.id === "c1")
    expect(result).toMatchObject({
      annotations: expect.arrayContaining([
        { kind: "promoted", attrs: { jobId: "j1", trigger: "user" } },
      ]),
    })
    expect(core.hasPendingJobResults()).toBe(false)
    // The job ends: the provider posts, core accepts.
    s.finish?.("the real result")
    await until(() => s.answers.length === 1)
    expect(s.answers).toEqual(["accepted"])
    // The pending promise of adopt resolved with the RAW result.
    expect(await s.adopted[0]?.pending).toEqual({ content: "the real result", isError: false })
    expect(events.filter((e) => e.type === "job_settled")).toEqual([
      {
        type: "job_settled",
        jobId: "j1",
        callId: "c1",
        tool: "Slowalpha",
        title: "Slowalpha job",
        status: "done",
        durationMs: 10,
      },
    ])
    expect(core.hasPendingJobResults()).toBe(true)
    // A second post of the same job is a duplicate; a post for an unknown call is an orphan.
    const c = {
      jobId: "j1",
      callId: "c1",
      tool: "Slowalpha",
      title: "t",
      status: "done",
      result: { content: "x", isError: false },
      startedAt: 0,
      settledAt: 1,
    }
    expect(s.sink?.post(c)).toBe("duplicate")
    expect(s.sink?.post({ ...c, jobId: "j9", callId: "zz" })).toBe("orphan")
    // On disk: the handle with its mark, then job_settled, and the body file.
    const records = loadSession("bg-e2e", dir).records
    const handle = records.find((r) => r.kind === "tool_result" && r.tool_use_id === "c1")
    expect(handle).toMatchObject({ promoted: { jobId: "j1", trigger: "user" } })
    expect(records.filter((r) => r.kind === "job_settled")).toHaveLength(1)
    // A resumed core re-queues the settled-not-delivered result. Review M3:
    // the production boot reads the records from the session file itself.
    const again = await coreWith(loader, [], openStore(dir, "bg-e2e"))
    expect(again.core.hasPendingJobResults()).toBe(true)
  })

  it("review 1b1 m1: ctx.jobs reaches the tool when the session id differs from the loader sid", async () => {
    const s = fixture()
    const { loader } = await loadFixture([{ id: "alpha", provider: true }])
    // The loader agent sid is "bg-e2e". The core attaches under "other-sid".
    const { core } = await coreWith(loader, [[slow("c1")]], null, "other-sid")
    expect(core.jobs()).toBeDefined()
    const run = drain(core.run("go"))
    await until(() => core.runningCalls().length === 1)
    expect(s.sawJobs).toBe(core.jobs())
    s.finish?.("result")
    await run
  })

  it("review m9: the loader dispatch timeout does not abort a promoted plugin call", async () => {
    const s = fixture()
    // Review t1: a 2 s timeout and a promote at once, so CI load cannot
    // fire the timer before the promote.
    const { loader } = await loadFixture([{ id: "alpha", provider: true }], 2_000)
    const { core } = await coreWith(loader, [[slow("c1")]])
    const run = drain(core.run("go"))
    await until(() => core.runningCalls()[0]?.promotable === true)
    expect(await core.promoteToolCall("c1")).toEqual({ ok: true, jobId: "j1" })
    await run
    // Past the dispatch timeout: the promoted call still runs.
    await Bun.sleep(2_200)
    expect(s.aborted).toBeUndefined()
    s.finish?.("late result")
    await until(() => s.answers.length === 1)
    expect(s.answers).toEqual(["accepted"])
    expect(await s.adopted[0]?.pending).toEqual({ content: "late result", isError: false })
  })

  it("review m9 control: an unpromoted call still gets the dispatch timeout", async () => {
    const s = fixture()
    const { loader } = await loadFixture([{ id: "alpha", provider: true }], 100)
    const { core } = await coreWith(loader, [[slow("c1")]])
    const run = drain(core.run("go"))
    await until(() => s.aborted === true)
    s.finish?.("after abort")
    await run
    expect(core.hasPendingJobResults()).toBe(false)
  })

  it("review m2: the resumed history equals the live one", async () => {
    const s = fixture()
    // A handle that the clamp cuts: the persisted handle must be the clamped one.
    s.handleText = Array.from({ length: 1_500 }, (_, i) => `line ${i}`).join("\n")
    const { loader } = await loadFixture([{ id: "alpha", provider: true }])
    const dir = tempDir("ma-bg-m2-")
    const { core } = await coreWith(loader, [[slow("c1")]], openStore(dir, "m2"))
    const run = drain(core.run("go"))
    await until(() => core.runningCalls().length === 1)
    await core.promoteToolCall("c1", { trigger: "policy" })
    await run
    s.finish?.("done later")
    const live = core.history()
    const loaded = loadSession("m2", dir).messages
    expect(findToolPairingViolations(loaded)).toEqual([])
    const handle = JSON.stringify(live[2]?.content)
    expect(handle).toContain("line 0")
    expect(handle).not.toContain("line 1499")
    const strip = (m: Message[]) =>
      JSON.parse(JSON.stringify(m.map(({ role, content }) => ({ role, content }))))
    expect(strip(loaded)).toEqual(strip(live))
  })
})
