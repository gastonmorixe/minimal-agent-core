/**
 * The end of a turn whose last reply has no tool call and a stop reason that
 * is not a good end: incomplete replies end `truncated`, and an unknown reason
 * stays `completed` with a warning.
 *
 * @module sdk/reply-end-reason.test
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import { allowDecision, denyDecision, type LifecyclePort, NOOP_LIFECYCLE } from "./lifecycle.ts"
import type { AgentCoreConfig } from "./ports.ts"
import { deriveStopCause } from "./wire-events.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

type Reply = StreamedResponse | Error

function reply(
  stopReason: string | null,
  stopDetails: StreamedResponse["stopDetails"] = null,
): StreamedResponse {
  return { blocks: [{ type: "text", text: "part" }], text: "part", stopReason, stopDetails }
}

function setup(replies: Reply[], over: Partial<AgentCoreConfig> = {}) {
  let requests = 0
  const events: AgentEvent[] = []
  const core = new AgentCore({
    auth: AUTH,
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    sendFn: async function* () {
      const next = replies[Math.min(requests++, replies.length - 1)] as Reply
      if (next instanceof Error) throw next
      yield next.text
      return next
    },
    eventSink: { emit: (e) => events.push(e) },
    retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0 },
    ...over,
  })
  const run = async (text = "go") => {
    const gen = core.run(text)
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    return step.value
  }
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  const finished = () => events.flatMap((e) => (e.type === "run_finished" ? [e.outcome] : []))
  return { core, run, events, notices, finished, requests: () => requests }
}

const incomplete = (message?: string) =>
  reply("error", { type: "response_incomplete", ...(message !== undefined ? { message } : {}) })

describe("an incomplete reply ends the turn as truncated", () => {
  for (const [name, last, reason, detail] of [
    ["context_window_exceeded", reply("context_window_exceeded"), "context_window_exceeded", null],
    ["pause_turn", reply("pause_turn"), "pause_turn", null],
    ["incomplete, new reason", incomplete("new_limit"), "response_incomplete", "new_limit"],
    ["incomplete, no details", incomplete(), "response_incomplete", null],
    // Free text of a provider is not a code: do not show it.
    ["incomplete, free text", incomplete("key sk 123"), "response_incomplete", null],
  ] as const) {
    it(name, async () => {
      const t = setup([last])
      const result = await t.run()
      expect(result.outcome).toBe("truncated")
      expect(result.text).toBe("part")
      expect(t.finished()).toEqual(["truncated"])
      expect(t.requests()).toBe(1)
      const notice = { kind: "reply_incomplete", severity: "warn", reason, detail } as const
      expect(t.notices()).toEqual([notice])
      expect(deriveStopCause({ outcome: "truncated", lastNotice: notice })).toEqual({
        kind: "truncated",
        reason,
      })
    })
  }
})

describe("an unknown stop reason stays completed, with a warning", () => {
  // `tool_use` with no tool call: the server says that it called a tool.
  for (const stopReason of ["error", "brand_new_reason", null, "tool_use"]) {
    it(String(stopReason), async () => {
      const t = setup([reply(stopReason)])
      expect((await t.run()).outcome).toBe("completed")
      expect(t.finished()).toEqual(["completed"])
      const notice = { kind: "stop_reason_unknown", severity: "warn", stopReason } as const
      expect(t.notices()).toEqual([notice])
      expect(deriveStopCause({ outcome: "completed", lastNotice: notice })).toEqual({
        kind: "completed",
      })
    })
  }
})

describe("control: the other stop reasons do not change", () => {
  for (const stopReason of ["end_turn", "stop_sequence"]) {
    it(`${stopReason}: completed, no notice`, async () => {
      const t = setup([reply(stopReason)])
      expect((await t.run()).outcome).toBe("completed")
      expect(t.notices()).toEqual([])
    })
  }

  it("tool_use with a tool call that a hook stopped: failed, no notice", async () => {
    const call = { type: "tool_use" as const, id: "a", name: "Demo", input: {} }
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      afterToolBatch: async (payload) => denyDecision("stop", payload),
    }
    const t = setup([{ ...reply("tool_use"), blocks: [call] }], { lifecycle })
    expect((await t.run()).outcome).toBe("failed")
    expect(t.notices()).toEqual([])
  })

  for (const stopReason of ["refusal", "content_filter"] as const) {
    it(`${stopReason}: completed, only its own notice`, async () => {
      const t = setup([reply(stopReason)])
      expect((await t.run()).outcome).toBe("completed")
      expect(t.notices().map((n) => n.kind)).toEqual([stopReason])
    })
  }
})

describe("the hooks and the recovery still run", () => {
  it("a stop hook can continue the turn after an incomplete reply", async () => {
    let stops = 0
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      beforeTurnStop: async (payload) =>
        stops++ === 0 ? denyDecision("go on", payload) : allowDecision(payload),
    }
    const t = setup([reply("pause_turn"), reply("end_turn")], { lifecycle })
    expect((await t.run()).outcome).toBe("completed")
    expect(t.requests()).toBe(2)
    // The turn did not end on the incomplete reply.
    expect(t.notices()).toEqual([])
  })

  it("a context overflow error still compacts, then the reply decides the end", async () => {
    const overflow = Object.assign(new Error("prompt too long"), {
      errorClass: "recoverable",
      recovery: "compact",
    })
    const t = setup([overflow, reply("context_window_exceeded"), overflow, reply("end_turn")])
    const reasons: unknown[] = []
    t.core.compact = async (opts) => {
      reasons.push(opts?.reason)
      return {
        reason: "exceeded",
        kind: "local",
        messagesBefore: 10,
        messagesAfter: 7,
        bytesSaved: 1000,
      }
    }
    expect((await t.run()).outcome).toBe("truncated")
    expect(reasons).toEqual(["exceeded"])
    // The next prompt works on the same history, and its overflow compacts too.
    expect((await t.run("next")).outcome).toBe("completed")
    expect(reasons).toEqual(["exceeded", "exceeded"])
    expect(t.requests()).toBe(4)
  })

  it("a compact that a plugin queued runs before the next request", async () => {
    let queued = false
    const t = setup([reply("context_window_exceeded"), reply("end_turn")], {
      ports: {
        compactSource: {
          take: () => {
            const pending = queued ? { reason: "manual" as const } : null
            queued = false
            return pending
          },
        },
      },
    })
    let compacts = 0
    t.core.compact = async () => {
      compacts++
      return { kind: "local" } as Awaited<ReturnType<AgentCore["compact"]>>
    }
    expect((await t.run()).outcome).toBe("truncated")
    queued = true
    expect((await t.run("next")).outcome).toBe("completed")
    expect(compacts).toBe(1)
  })
})
