/**
 * The settle race of a promote (background promotion design 13, review 1b1
 * B1 and M1), through the production build (`buildTestCore`), a real
 * session store, and a fake provider that posts when `pending` settles:
 *
 * - The adopter waits on a deferred, the tool ends first, then the adopter
 *   answers. The post comes while the call is promoted but not committed:
 *   it is parked, answered `accepted` once, and its `job_settled` record
 *   comes after the handle record. The result is in the queue.
 * - A crash between the post and the commit: the session file has neither
 *   record, and a resume re-queues nothing.
 * - An adopter that throws after the post: the parked post is dropped with
 *   a diagnostic, and the call gets its foreground result.
 *
 * @module background/promote-settle-race.test
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AdoptRequest } from "../../plugin-api/src/types/background.ts"
import type { AuthResult } from "../auth/auth.ts"
import { getDiagnosticBus } from "../bus/diagnostic-bus.ts"
import type { Message, ToolUseBlock } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import type { AgentCore } from "../sdk/agent-core.ts"
import { findToolPairingViolations } from "../sdk/tool-pairing.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore, sessionFilePath } from "../session/session-store.ts"
import { attachFakeBackground, fakeBackground } from "../test-utils/fake-background.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { until } from "../test-utils/until.ts"

import { coreBackgroundOf } from "./core-background.ts"
import { fileJobResultStore, JOB_RESULT_PARKED_DROPPED } from "./job-results.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ma-settle-race-"))
  dirs.push(d)
  return d
}

/** A loader stub with one plugin tool `Look`. The test ends each run. */
function lookLoader() {
  const ends = new Map<string, (text: string) => void>()
  const loader = {
    getPromptBlocksAsync: async () => ({ afterInstructions: null, sessionContext: null }),
    getPromptBlock: () => null,
    getExtraTools: () => [
      { name: "Look", description: "look", input_schema: { type: "object", properties: {} } },
    ],
    getToolAliases: () => new Map<string, string>(),
    hasTool: (name: string) => name === "Look",
    dispatch: (trigger: { tool_use_id: string }) =>
      new Promise((resolve) => {
        ends.set(trigger.tool_use_id, (content) => resolve({ kind: "tool_result", content }))
      }),
  } as unknown as PluginLoader
  const end = (id: string, text: string) => {
    const f = ends.get(id)
    if (!f) throw new Error(`no run ${id}`)
    f(text)
  }
  return { loader, end, started: (id: string) => ends.has(id) }
}

function modelPort(script: ToolUseBlock[][]) {
  let call = 0
  const sendFn = async function* (opts: SendOptions) {
    expect(findToolPairingViolations(opts.messages as Message[])).toEqual([])
    const blocks = script[call++] ?? []
    yield ""
    return (
      blocks.length > 0
        ? { blocks, text: "", stopReason: "tool_use" }
        : { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    ) as StreamedResponse
  }
  return { sendFn }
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

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<void> {
  for (;;) if ((await gen.next()).done) return
}

const look = (id: string): ToolUseBlock => ({ type: "tool_use", id, name: "Look", input: {} })

/** A deferred: the adopter waits on `wait`, the test calls `open` or `fail`. */
function gate() {
  let open: () => void = () => {}
  let fail: (e: Error) => void = () => {}
  let entered = false
  const wait = (_req: AdoptRequest) => {
    entered = true
    return new Promise<void>((res, rej) => {
      open = res
      fail = rej
    })
  }
  return { wait, open: () => open(), fail: (e: Error) => fail(e), entered: () => entered }
}

async function setup(sid: string, adoptGate: ReturnType<typeof gate>) {
  const dir = tempDir()
  const store = openStore(dir, sid)
  const tools = lookLoader()
  const core: AgentCore = await buildTestCore({
    auth: AUTH,
    sendFn: modelPort([[look("a")]]).sendFn as never,
    loader: tools.loader,
    store,
  })
  // The ledger writes its records to the session file (the host boot path).
  coreBackgroundOf(core).prepare({
    store: fileJobResultStore(dir, sid, (rec) => store.appendJobSettled(rec)),
  })
  const fake = attachFakeBackground(
    core,
    fakeBackground({ autoPost: true, adoptGate: adoptGate.wait }),
  )
  return { core, fake, tools, dir }
}

describe("the settle race of a promote (review 1b1 B1, M1)", () => {
  it("a post while adopt waits is parked: one accepted, the record after the handle", async () => {
    const g = gate()
    const s = await setup("race-1", g)
    const run = drain(s.core.run("go"))
    await until(() => s.core.runningCalls()[0]?.promotable === true)
    const outcome = s.core.promoteToolCall("a")
    await until(() => g.entered())
    // The tool ends first: the provider posts while adopt still waits.
    s.tools.end("a", "the real result")
    await until(() => s.fake.answers.length === 1)
    expect(s.fake.answers).toEqual(["accepted"])
    // Parked: nothing on disk and nothing queued yet.
    const early = loadSession("race-1", s.dir).records.map((r) => r.kind)
    expect(early).not.toContain("job_settled")
    expect(s.core.hasPendingJobResults()).toBe(false)
    // The adopter answers: the round commits the handle, then the job result.
    g.open()
    expect(await outcome).toEqual({ ok: true, jobId: "j1" })
    await run
    const records = loadSession("race-1", s.dir).records
    const kinds = records.flatMap((r) =>
      r.kind === "tool_result"
        ? [`result:${r.tool_use_id}${r.promoted ? ":promoted" : ""}`]
        : r.kind === "job_settled"
          ? [`job_settled:${r.jobId}`]
          : [],
    )
    expect(kinds).toEqual(["result:a:promoted", "job_settled:j1"])
    expect(s.fake.answers).toEqual(["accepted"])
    expect(s.core.hasPendingJobResults()).toBe(true)
    const ledger = coreBackgroundOf(s.core).ledger()
    const ref = ledger?.pendingRefs()[0]
    expect(ref?.jobId).toBe("j1")
    await ref?.ready
    expect(ref ? ledger?.readBody(ref)?.text : undefined).toBe("the real result")
  })

  it("a crash between the post and the commit: a resume re-queues nothing", async () => {
    const g = gate()
    const s = await setup("race-2", g)
    const run = drain(s.core.run("go"))
    await until(() => s.core.runningCalls()[0]?.promotable === true)
    void s.core.promoteToolCall("a")
    await until(() => g.entered())
    s.tools.end("a", "the real result")
    await until(() => s.fake.answers.length === 1)
    // The "crash": the session file as it is now, in a new dir.
    const crashDir = tempDir()
    writeFileSync(
      sessionFilePath("race-2", crashDir),
      readFileSync(sessionFilePath("race-2", s.dir), "utf-8"),
    )
    g.open()
    await run
    const crashed = loadSession("race-2", crashDir).records.map((r) => r.kind)
    expect(crashed).not.toContain("job_settled")
    // The resumed process reads the session file and has nothing to deliver.
    const resumed = await buildTestCore({
      auth: AUTH,
      sendFn: modelPort([]).sendFn as never,
      loader: lookLoader().loader,
      store: openStore(crashDir, "race-2"),
    })
    const background = coreBackgroundOf(resumed)
    background.restore(loadSession("race-2", crashDir).records)
    expect(resumed.hasPendingJobResults()).toBe(false)
  })

  it("an adopter that throws after the post: the parked post is dropped", async () => {
    const g = gate()
    const s = await setup("race-3", g)
    const seen: string[] = []
    const off = getDiagnosticBus().on("*", (e) => seen.push(e.source))
    try {
      const run = drain(s.core.run("go"))
      await until(() => s.core.runningCalls()[0]?.promotable === true)
      const outcome = s.core.promoteToolCall("a")
      await until(() => g.entered())
      s.tools.end("a", "the real result")
      await until(() => s.fake.answers.length === 1)
      g.fail(new Error("adopter bug"))
      expect(await outcome).toEqual({ ok: false, why: "no-background-port" })
      await run
    } finally {
      off()
    }
    expect(seen).toContain(JOB_RESULT_PARKED_DROPPED)
    expect(s.core.hasPendingJobResults()).toBe(false)
    const records = loadSession("race-3", s.dir).records
    expect(records.map((r) => r.kind)).not.toContain("job_settled")
    const a = records.find((r) => r.kind === "tool_result" && r.tool_use_id === "a")
    expect(a).toMatchObject({ content: expect.stringContaining("the real result") })
    expect(a).not.toHaveProperty("promoted")
  })
})
