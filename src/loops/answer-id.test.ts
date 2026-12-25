/**
 * `answer_id` of a tool trigger: the same value for each tool call of one
 * answer of the model, a different value for each other answer. The tests
 * run the production core (`buildTestCore`) with a fake transport. The fake
 * provider gives the SAME message id and the SAME tool call ids in each
 * answer, so an id made from them fails here.
 *
 * @module loops/answer-id.test
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { TUIContext, TUITrigger } from "../../plugin-api/src/types/plugin.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { toolManifest, writePackage } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import { WRAP_UP_REASON } from "../sdk/wrap-up.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore, sessionFilePath } from "../session/session-store.ts"
import { buildTestCore, type TestCoreDeps } from "../test-utils/test-core.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { executeToolRound } from "./tool-round.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const REPO = resolve(import.meta.dirname, "../..")

/** The time a run waits for the other run before it gives up. */
const OVERLAP_WAIT_MS = 300

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-answer-id-"))
  dirs.push(dir)
  return dir
}

type Seen = Extract<TUITrigger, { type: "tool" }>

/** `Look` is concurrency-safe, `Act` is a serial tool. */
function stubLoader(seen: Seen[], onCall?: (t: Seen) => Promise<void> | void): PluginLoader {
  const tools = ["Look", "Act"]
  return {
    getPromptBlocksAsync: async () => ({ afterInstructions: null, sessionContext: null }),
    getPromptBlock: () => null,
    getExtraTools: () =>
      tools.map((name) => ({
        name,
        description: name,
        input_schema: { type: "object", properties: {} },
      })),
    getToolAliases: () => new Map<string, string>(),
    hasTool: (name: string) => tools.includes(name),
    toolConcurrency: (name: string) => (name === "Look" ? { flag: true } : undefined),
    dispatch: async (trigger: Seen) => {
      seen.push(trigger)
      await onCall?.(trigger)
      return { kind: "tool_result" as const, content: "ok", is_error: false }
    },
  } as unknown as PluginLoader
}

/** One answer with these tool calls. The ids repeat in each answer. */
function answer(...names: string[]): StreamedResponse {
  return {
    blocks: names.map((name, i) => ({ type: "tool_use" as const, id: `tu_${i}`, name, input: {} })),
    text: "",
    stopReason: "tool_use",
    providerMessageId: "msg_same",
  } as StreamedResponse
}
const DONE = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
} as StreamedResponse

/** A transport that plays `steps` in order. `sent` gets the JSON of each request. */
function play(steps: (StreamedResponse | Error)[], sent: string[] = []): TransportFn {
  let n = 0
  return async function* (opts: SendOptions) {
    sent.push(JSON.stringify(opts))
    yield ""
    const step = steps[n++] ?? DONE
    if (step instanceof Error) throw step
    return step
  }
}

async function newCore(steps: (StreamedResponse | Error)[], over: Partial<TestCoreDeps> = {}) {
  return buildTestCore({ auth: AUTH, sendFn: play(steps), ...over })
}

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<void> {
  for (;;) {
    if ((await gen.next()).done) return
  }
}

const ids = (seen: Seen[]) => seen.map((t) => t.answer_id)

/** Each group has one id, and no two groups have the same id. */
function expectGroups(all: (string | undefined)[], sizes: number[]): void {
  expect(all).toHaveLength(sizes.reduce((a, b) => a + b, 0))
  const heads: string[] = []
  let at = 0
  for (const size of sizes) {
    const group = all.slice(at, at + size)
    at += size
    expect(typeof group[0]).toBe("string")
    expect(group[0]).not.toBe("")
    expect(new Set(group).size).toBe(1)
    heads.push(group[0] as string)
  }
  expect(new Set(heads).size).toBe(sizes.length)
}

describe("answer_id of the tool trigger", () => {
  it("is equal in one answer, different between answers and between turns", async () => {
    const seen: Seen[] = []
    const core = await newCore([answer("Act", "Act"), answer("Act", "Act"), DONE, answer("Act")], {
      loader: stubLoader(seen),
    })
    await drain(core.run("one"))
    await drain(core.run("two"))
    expectGroups(ids(seen), [2, 2, 1])
  })

  it("is equal for overlapping calls and the serial call of the same answer", async () => {
    const seen: Seen[] = []
    let running = 0
    let peak = 0
    let open = () => {}
    const both = new Promise<void>((res) => {
      open = res
    })
    const loader = stubLoader(seen, async (t) => {
      if (t.name !== "Look") return
      peak = Math.max(peak, ++running)
      if (running >= 2) open()
      await Promise.race([both, Bun.sleep(OVERLAP_WAIT_MS)])
      running--
    })
    const steps = [answer("Look", "Look", "Act"), answer("Look", "Look")]
    const core = await newCore(steps, { loader, maxConcurrentToolCalls: 4 })
    await drain(core.run("go"))
    expect(peak).toBe(2)
    expectGroups(ids(seen), [3, 2])
  })

  it("does not repeat after a retry of the request or with a shorter history", async () => {
    const seen: Seen[] = []
    const overloaded = Object.assign(new Error("overloaded"), {
      streamErrorType: "overloaded_error",
    })
    const steps = [answer("Act"), overloaded, answer("Act", "Act"), DONE, answer("Act")]
    const core = await newCore(steps, {
      loader: stubLoader(seen),
      retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0.5 },
    })
    await drain(core.run("one"))
    // A compaction makes the history shorter. The next answer has a new id.
    core.messages.length = 0
    await drain(core.run("two"))
    expectGroups(ids(seen), [1, 2, 1])
  })

  it("is new for the answer of the final wrap-up turn", async () => {
    const seen: Seen[] = []
    const ac = new AbortController()
    const loader = stubLoader(seen, () => {
      if (seen.length === 1) ac.abort(WRAP_UP_REASON)
    })
    const core = await newCore([answer("Act"), answer("Act", "Act")], { loader })
    await drain(core.run("go", { signal: ac.signal }))
    expectGroups(ids(seen), [1, 2])
  })

  it("is new after a resume, and is not in the request or in the session file", async () => {
    const dir = tempDir()
    const sid = "answer-id-session"
    const seen: Seen[] = []
    const sent: string[] = []
    const open = (existsOk: boolean) =>
      SessionStore.open({
        sid,
        model: "test-model",
        cwd: "/",
        systemHash: "x",
        toolsHash: "y",
        agentVersion: "0",
        dir,
        existsOk,
      })
    const turn = async (store: SessionStore, over: Partial<TestCoreDeps>) => {
      const sendFn = play([answer("Act", "Act"), DONE], sent)
      const core = await newCore([], { loader: stubLoader(seen), store, sendFn, ...over })
      await drain(core.run("go"))
    }
    await turn(open(false), {})
    const { messages } = loadSession(sid, dir)
    expect(messages.length).toBeGreaterThan(0)
    await turn(open(true), { initialMessages: messages })

    expectGroups(ids(seen), [2, 2])
    const out = sent.join("\n") + readFileSync(sessionFilePath(sid, dir), "utf-8")
    expect(out).toContain("tu_1")
    expect(out).not.toContain("answer_id")
    expect(out).not.toContain("answerId")
    for (const id of new Set(ids(seen))) expect(out).not.toContain(id as string)
  })

  it("does not repeat in another process (a restart, a sub-agent)", async () => {
    // A sub-agent is a process of its own. It can also have the session id of
    // an earlier process. A counter in memory gives the same id in the two.
    const code = `
      const { buildTestCore } = await import(${JSON.stringify(join(REPO, "src/test-utils/test-core.ts"))})
      const seen = []
      const use = (id) => ({ type: "tool_use", id, name: "Act", input: {} })
      let n = 0
      const core = await buildTestCore({
        auth: { type: "api-key", token: "t" },
        loader: {
          getPromptBlocksAsync: async () => ({ afterInstructions: null, sessionContext: null }),
          getPromptBlock: () => null,
          getExtraTools: () => [{ name: "Act", description: "a", input_schema: { type: "object" } }],
          getToolAliases: () => new Map(),
          hasTool: () => true,
          dispatch: async (t) => (seen.push(t.answer_id ?? null), { kind: "tool_result", content: "ok" }),
        },
        sendFn: async function* () {
          yield ""
          return n++ === 0
            ? { blocks: [use("a"), use("b")], text: "", stopReason: "tool_use" }
            : { blocks: [{ type: "text", text: "d" }], text: "d", stopReason: "end_turn" }
        },
      })
      for await (const _ of core.run("go")) {}
      process.stdout.write("IDS" + JSON.stringify(seen))
      process.exit(0)
    `
    const child = async () => {
      const proc = Bun.spawn([process.execPath, "-e", code], {
        cwd: REPO,
        env: {
          ...process.env,
          MINIMAL_AGENT_SUBAGENT_ID: "A1",
          MINIMAL_AGENT_SUBAGENT_LEAD: "lead",
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect({ code: await proc.exited, err }).toEqual({ code: 0, err: "" })
      return JSON.parse(out.slice(out.indexOf("IDS") + 3)) as string[]
    }
    const [one, two] = await Promise.all([child(), child()])
    expectGroups([...(one ?? []), ...(two ?? [])], [2, 2])
  })

  it("stays the same when core recovers and runs the call again", async () => {
    const home = tempDir()
    writePackage(home, "flaky", toolManifest("flaky", "flaky_tool", "./h.ts"), {
      "h.ts": `
        const seen = (globalThis.__ma_answer_ids__ ??= [])
        export default async function (ctx) {
          seen.push(ctx.trigger.answer_id)
          return seen.length === 1
            ? { kind: "tool_result", content: "down", is_error: true, infraError: "x" }
            : { kind: "tool_result", content: "ok" }
        }
        export async function recover(ctx) {
          seen.push(ctx.trigger.answer_id)
          return { recovered: true }
        }
      `,
    })
    const loader = await PluginLoader.load({
      userDir: home,
      roots: { project: [join(home, "none")] },
      coreToolNames: new Set(),
    })
    const g = globalThis as { __ma_answer_ids__?: string[] }
    try {
      const core = await newCore([answer("flaky_tool", "flaky_tool"), answer("flaky_tool")], {
        loader,
      })
      await drain(core.run("go"))
      // Run, recover, run again, then the second call. Then the next answer.
      expectGroups(g.__ma_answer_ids__ ?? [], [4, 1])
    } finally {
      delete g.__ma_answer_ids__
      await loader.dispose()
    }
  })

  it("reaches a subprocess handler on stdin", async () => {
    const home = tempDir()
    const manifest = toolManifest("sub", "sub_tool", "./h.sh")
    const tool = manifest.headless.tools[0]
    if (tool) tool.handler = { type: "subprocess", command: ["./h.sh"] }
    const dir = writePackage(home, "sub", manifest, {
      "h.sh": '#!/bin/sh\ncat >> "$TUI_PLUGIN_DIR/seen.jsonl"\necho ok\n',
    })
    chmodSync(join(dir, "h.sh"), 0o755)
    const loader = await PluginLoader.load({
      userDir: home,
      roots: { project: [join(home, "none")] },
      coreToolNames: new Set(),
    })
    try {
      const core = await newCore([answer("sub_tool", "sub_tool"), answer("sub_tool")], { loader })
      await drain(core.run("go"))
    } finally {
      await loader.dispose()
    }
    const lines = readFileSync(join(dir, "seen.jsonl"), "utf-8").trim().split("\n")
    const triggers = lines.map((l) => (JSON.parse(l) as { trigger: Seen }).trigger)
    expectGroups(ids(triggers), [2, 1])
  })

  it("is absent when the caller of the tool round gives none", async () => {
    const seen: Seen[] = []
    await executeToolRound(
      { type: "tool_use", id: "tu_0", name: "Act", input: {} },
      {
        loader: stubLoader(seen),
        modeManager: null,
        blobStore: null,
        blobSkipTools: new Set(),
        feedbackTracker: new ToolFeedbackTracker(),
        model: "test-model",
        store: null,
      },
    )
    expect(seen).toHaveLength(1)
    expect("answer_id" in (seen[0] as Seen)).toBe(false)
  })

  it("compiles with a handler and a host that use the old trigger type", () => {
    type OldTrigger =
      | { type: "tool"; name: string; input: Record<string, unknown>; tool_use_id: string }
      | Extract<TUITrigger, { type: "inline_tag" }>
    const oldHandler = (ctx: { trigger: OldTrigger }): string => ctx.trigger.name
    const asNew: (ctx: TUIContext) => string = oldHandler
    const oldHost: OldTrigger = { type: "tool", name: "Act", input: {}, tool_use_id: "t" }
    const trigger: TUITrigger = oldHost
    expect(asNew({ trigger } as TUIContext)).toBe("Act")
  })
})
