/**
 * Todo 035: the server refused each tool call of a reply and ended it
 * normally. The loop continues the turn one time, then ends it with a warning.
 *
 * @module sdk/agent-core.tool-calls-not-run.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import type { SyntheticTextProvider } from "../../plugin-api/src/types/synthetic-text.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { Message } from "../llm/messages.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"
import { lastTurnRoundCheckpoint, loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import { allowDecision, denyDecision, type LifecyclePort } from "./lifecycle.ts"
import type { AgentCoreConfig } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const NUDGE = "SEND-AGAIN"
const TEXT: SyntheticTextProvider = {
  kinds: ["continue.tool_calls_not_run"],
  text: () => NUDGE,
}

function refused(reason = "undeclared_parameter"): StreamedResponse {
  return {
    blocks: [{ type: "text", text: "notice" }],
    text: "notice",
    stopReason: "end_turn",
    stopDetails: { type: "tool_calls_not_run", message: reason },
  }
}

function plain(text = "ok"): StreamedResponse {
  return { blocks: [{ type: "text", text }], text, stopReason: "end_turn" }
}

function goodCall(id: string): StreamedResponse {
  return {
    blocks: [{ type: "tool_use", id, name: "Bash", input: {} }],
    text: "",
    stopReason: "tool_use",
  }
}

/** A core whose server gives `replies` in order. After the last one it repeats it. */
function setup(replies: StreamedResponse[], over: Partial<AgentCoreConfig> = {}) {
  const requests: Message[][] = []
  const events: AgentEvent[] = []
  const core = new AgentCore({
    auth: AUTH,
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    sendFn: async function* (opts: { messages: Message[] }) {
      requests.push(structuredClone(opts.messages))
      return replies[Math.min(requests.length, replies.length) - 1] as StreamedResponse
    } as never,
    eventSink: { emit: (e) => events.push(e) },
    syntheticTextProviders: [TEXT],
    ...over,
  })
  const run = async (text: string, opts?: { resume: boolean }) => {
    const gen = core.run(text, opts)
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    return step.value
  }
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  const completed = () => events.filter((e) => e.type === "turn_completed").length
  return { core, run, requests, notices, completed }
}

const CONTINUING = {
  kind: "tool_calls_not_run_continuing",
  severity: "warn",
  reason: "undeclared_parameter",
  attempt: 1,
  cap: 1,
} as const
const STOPPED = {
  kind: "tool_calls_not_run_stopped",
  severity: "warn",
  reason: "undeclared_parameter",
  attempts: 1,
} as const

describe("AgentCore: the server refused each tool call of a reply", () => {
  it("a server that always refuses gets exactly one more request, then a warning", async () => {
    const t = setup([refused()])
    expect((await t.run("go")).outcome).toBe("completed")
    expect(t.requests).toHaveLength(2)
    expect(t.requests[1]?.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    expect(t.requests[1]?.[2]?.content).toMatchObject([
      { type: "text", text: NUDGE, sideband: { kind: "tool-calls-not-run" } },
    ])
    expect(t.notices()).toEqual([CONTINUING, STOPPED])
    expect(t.completed()).toBe(2)
  })

  it("a correct call after the note runs, and the turn ends with no warning", async () => {
    const t = setup([refused(), goodCall("t1"), plain()])
    await t.run("go")
    expect(t.requests).toHaveLength(3)
    expect(t.notices()).toEqual([CONTINUING])
  })

  it("a good call does not give a second continuation in the turn", async () => {
    const t = setup([refused(), goodCall("t1"), refused(), goodCall("t2")])
    await t.run("go")
    expect(t.requests).toHaveLength(3)
    expect(t.notices()).toEqual([CONTINUING, STOPPED])
  })

  it("the next user turn can continue one time again", async () => {
    const t = setup([refused()])
    await t.run("one")
    await t.run("two")
    expect(t.requests).toHaveLength(4)
    expect(t.notices()).toEqual([CONTINUING, STOPPED, CONTINUING, STOPPED])
  })

  it("an excluded reason ends the turn as before", async () => {
    for (const reason of ["text_behind_call", "cut_off_in_thinking", "left_in_reasoning"]) {
      const t = setup([refused(reason)])
      expect((await t.run("go")).outcome).toBe("completed")
      expect(t.requests).toHaveLength(1)
      expect(t.notices()).toEqual([])
    }
  })

  it("with no text to send, the turn ends as completed, with the warning", async () => {
    const t = setup([refused()], { syntheticTextProviders: [] })
    expect((await t.run("go")).outcome).toBe("completed")
    expect(t.requests).toHaveLength(1)
    expect(t.notices()).toEqual([{ ...STOPPED, attempts: 0 }])
  })

  it("a stop hook that continues the turn does not give a second continuation", async () => {
    let halts = 0
    const lifecycle: LifecyclePort = {
      beforeTurnStop: async (payload) =>
        halts++ === 0 ? denyDecision("go on") : allowDecision(payload),
    }
    const t = setup([refused()], { lifecycle })
    await t.run("go")
    const kinds = t.notices().map((n) => n.kind)
    expect(kinds.filter((k) => k === "tool_calls_not_run_continuing")).toHaveLength(1)
    expect(kinds.at(-1)).toBe("tool_calls_not_run_stopped")
  })

  it("a resume after a crash keeps the count of the turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-not-run-"))
    try {
      const store = SessionStore.open({
        sid: "nr",
        model: "test-model",
        cwd: dir,
        systemHash: "h",
        toolsHash: "h",
        agentVersion: "test",
        dir,
      })
      const live = setup([refused()], {
        sessionPersistence: new SessionStorePersistence(store),
        sendFn: (() => {
          let n = 0
          return async function* () {
            if (++n > 1) throw new Error("crash")
            return refused()
          }
        })() as never,
      })
      await live.run("go").catch(() => {})
      const loaded = loadSession("nr", dir)
      const checkpoint = lastTurnRoundCheckpoint(loaded.records)
      expect(checkpoint).toEqual({ round: 1, streaks: { maxTokens: 0, interrupted: 0, notRun: 1 } })
      const t = setup([refused()], {
        initialMessages: loaded.messages,
        ...(checkpoint ? { initialCheckpoint: checkpoint } : {}),
      })
      await t.run("", { resume: true })
      expect(t.requests).toHaveLength(1)
      expect(t.notices()).toEqual([STOPPED])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
