/**
 * `AgentCore.liveForkPort()` (memory summary spec 5.3.3 to 5.3.6, phase 4):
 * a fork replays the bytes of the last live request, adds one tail, and runs
 * through the same transport. It never writes live history, emits no core
 * event, runs no tool and commits no snapshot.
 *
 * Offline tests 3 (core part), 4, 6, 7, 8 (core part), 9 (core part), 10,
 * 11 (core part), plus the stale guard and the prefix guard.
 *
 * @module sdk/live-fork.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { LlmForkRequest } from "@minimal-agent/core/plugin-api/types/host-capabilities"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { clearSessionTokens } from "../session/session-tokens.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { LivePrefixSnapshot, LiveSnapshotHolder } from "./live-snapshot.ts"
import type { ToolDefinition } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const PROV = "fork-prov"

/** A large cached prefix, so the default prefix guard passes. */
const USAGE = { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 }

function response(blocks: ContentBlock[], usage = USAGE): StreamedResponse {
  const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("")
  return { blocks, text, stopReason: "end_turn", usage }
}

const LIVE_REPLY = response([
  { type: "thinking", thinking: "plan", signature: "sig-live" },
  { type: "text", text: "done" },
])

const REQ: LlmForkRequest = { instruction: "Summarize. Do not call tools.", purpose: "summary" }

const json = (v: unknown): string => JSON.stringify(v)

type Reply = (opts: SendOptions) => AsyncGenerator<string, StreamedResponse, undefined>

const replyWith = (r: StreamedResponse): Reply =>
  async function* () {
    yield r.text
    return r
  }

interface Built {
  core: AgentCore
  sent: SendOptions[]
  events: AgentEvent[]
  calls: { contributors: number; tools: number }
  /** One-shot replies for the next fork sends, in order. Default: {@link LIVE_REPLY}. */
  queue: Reply[]
}

function build(): Built {
  const sent: SendOptions[] = []
  const events: AgentEvent[] = []
  const queue: Reply[] = []
  const calls = { contributors: 0, tools: 0 }
  const tools: ToolDefinition[] = [
    { name: "Read", description: "read", input_schema: { type: "object" } },
  ]
  const core = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: AUTH,
    model: "model-a",
    providerId: PROV,
    credentialName: "Work",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: {
      list: () => {
        calls.tools++
        return tools
      },
    },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    promptContributors: [
      {
        systemPromptBlocks: () => {
          calls.contributors++
          return [{ type: "text", text: "CTX" }]
        },
      },
    ],
    eventSink: { emit: (e) => events.push(e) },
    diagnostics: createDiagnostics({ emit: () => {} }, { sessionId: "sid-live" }),
    cacheAnchor: false,
    sendFn: (opts) => {
      sent.push(opts)
      const fork = json(opts.messages.at(-1)).includes(REQ.instruction)
      return ((fork ? queue.shift() : undefined) ?? replyWith(LIVE_REPLY))(opts)
    },
  })
  return { core, sent, events, calls, queue }
}

function snapshotOf(core: AgentCore): LivePrefixSnapshot | undefined {
  return (core as unknown as { liveSnapshot: LiveSnapshotHolder }).liveSnapshot.current()
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function afterTurn(): Promise<Built> {
  const built = build()
  expect((await drain(built.core.run("hello"))).outcome).toBe("completed")
  expect(snapshotOf(built.core)).toBeDefined()
  return built
}

const hasCacheControl = (m: Message): boolean => json(m).includes("cache_control")

beforeEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
  registerTestProvider({
    id: PROV,
    displayName: "Fork Prov",
    models: [
      { id: "model-a" },
      { id: "model-big-min", capabilities: { caching: { minPrefixTokens: 8000 } } },
    ],
  })
})

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
})

describe("forkLive: replay (tests 3 and 8, core part)", () => {
  it("replays the snapshot bytes, then the last reply and the instruction", async () => {
    const { core, sent } = await afterTurn()
    const live = sent.at(-1)!
    const snap = snapshotOf(core)!
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("ok")
    const fork = sent.at(-1)!
    expect(fork).not.toBe(live)
    const frozen = JSON.parse(snap.json) as { messages: Message[] }
    const n = frozen.messages.length
    expect(json(fork.messages.slice(0, n))).toBe(json(frozen.messages))
    expect(json(fork.system)).toBe(json(live.system))
    expect(json(fork.tools)).toBe(json(live.tools))
    for (const k of ["maxTokens", "thinking", "outputConfig", "temperature", "speed"] as const) {
      expect(json(fork[k])).toBe(json(live[k]))
    }
    expect(fork.requestType).toBe(live.requestType)
    expect(fork.model).toBe("model-a")
    expect(fork.selectedProviderId).toBe(PROV)
    expect(fork.credentialName).toBe("Work")
    expect(fork.sideband).toBe(live.sideband)
    // with-last-reply: the live reply (thinking signature kept), then the instruction.
    expect(fork.messages).toHaveLength(n + 2)
    expect(fork.messages[n]).toEqual(core.history()[snap.liveMessageCount])
    expect(json(fork.messages[n])).toContain("sig-live")
    expect(fork.messages[n + 1]).toEqual({
      role: "user",
      content: [{ type: "text", text: REQ.instruction }],
    })
    expect(fork.messages.slice(n).some(hasCacheControl)).toBe(false)
    // The marker count is the live count.
    expect(json(fork.messages).split("cache_control").length).toBe(
      json(live.messages).split("cache_control").length,
    )
    expect(result.kind === "ok" && result.text).toBe("done")
    expect(result.kind === "ok" && result.prefixHash).toBe(snap.hash.all)
  })

  it("prefix appends the instruction as a second user message", async () => {
    const { core, sent } = await afterTurn()
    const n = snapshotOf(core)!.messageCount
    expect((await core.liveForkPort().forkLive({ ...REQ, tail: "prefix" })).kind).toBe("ok")
    const fork = sent.at(-1)!
    expect(fork.messages).toHaveLength(n + 1)
    expect(fork.messages[n]?.role).toBe("user")
  })

  it("merge appends the instruction as the last block of the last user message", async () => {
    const { core, sent } = await afterTurn()
    const live = sent.at(-1)!
    const n = snapshotOf(core)!.messageCount
    expect((await core.liveForkPort().forkLive({ ...REQ, tail: "merge" })).kind).toBe("ok")
    const fork = sent.at(-1)!
    expect(fork.messages).toHaveLength(n)
    const last = fork.messages[n - 1]!.content as ContentBlock[]
    const liveLast = live.messages[n - 1]!.content as ContentBlock[]
    expect(json(last.slice(0, liveLast.length))).toBe(json(liveLast))
    expect(last.at(-1)).toEqual({ type: "text", text: REQ.instruction })
  })

  it("a final reply with tool_use gives tail-invalid, with nothing sent", async () => {
    const { core } = await afterTurn()
    const snap = snapshotOf(core)!
    core.messages[snap.liveMessageCount] = {
      role: "assistant",
      content: [{ type: "tool_use", id: "tu_x", name: "Read", input: {} }],
    }
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("tail-invalid")
    expect(result.reason).toBeUndefined()
    expect(result.usage).toBeUndefined()
  })
})

describe("forkLive: guards", () => {
  it("no snapshot gives no-snapshot", async () => {
    const { core } = build()
    expect(core.liveForkPort().available().ok).toBe(false)
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("no-snapshot")
  })

  it("an in-place edit of live history gives stale-snapshot", async () => {
    const { core, sent } = await afterTurn()
    expect(core.liveForkPort().available().ok).toBe(true)
    const before = sent.length
    const first = core.messages[0]!
    core.messages[0] = { ...first, content: "edited in place" }
    expect(core.liveForkPort().available().ok).toBe(false)
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("stale-snapshot")
    expect(sent).toHaveLength(before)
  })

  it("an appended message keeps the snapshot fresh", async () => {
    const { core } = await afterTurn()
    core.messages.push({ role: "user", content: "later" })
    expect(core.liveForkPort().available().ok).toBe(true)
  })

  it("a prefix below minPrefixTokens gives prefix-too-small", async () => {
    const { core, sent } = await afterTurn()
    const before = sent.length
    const result = await core.liveForkPort().forkLive({ ...REQ, minPrefixTokens: 10_000 })
    expect(result.kind).toBe("prefix-too-small")
    expect(result.usage).toBeUndefined()
    expect(sent).toHaveLength(before)
  })

  it("the default minimum is the model min cache size", async () => {
    const built = build()
    built.core.setModel("model-big-min")
    await drain(built.core.run("hello"))
    expect((await built.core.liveForkPort().forkLive(REQ)).kind).toBe("prefix-too-small")
  })
})

describe("forkLive: no live side effects (tests 4, 6, 7)", () => {
  it("does not rebuild the prompt or the tools, and calls no Date.now", async () => {
    const { core, calls } = await afterTurn()
    const before = { ...calls }
    const realNow = Date.now
    let nowCalls = 0
    Date.now = () => {
      nowCalls++
      return realNow()
    }
    try {
      expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
    } finally {
      Date.now = realNow
    }
    expect(calls).toEqual(before)
    expect(nowCalls).toBe(0)
  })

  it("writes no history, emits no event and keeps the snapshot", async () => {
    const { core, events } = await afterTurn()
    const history = json(core.history())
    const snap = snapshotOf(core)
    const eventCount = events.length
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
    expect(json(core.history())).toBe(history)
    expect(events).toHaveLength(eventCount)
    expect(snapshotOf(core)).toBe(snap)
  })

  it("a tool_use block gives tool-call with the text so far, and runs no tool", async () => {
    const { core, queue } = await afterTurn()
    let executed = 0
    ;(core as unknown as { toolExecutor: { execute: () => unknown } }).toolExecutor.execute =
      () => {
        executed++
        return { content: "ok", isError: false }
      }
    queue.push(
      replyWith(
        response([
          { type: "text", text: "partial" },
          { type: "tool_use", id: "tu_f", name: "Read", input: {} },
        ]),
      ),
    )
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("tool-call")
    expect(result.text).toBe("partial")
    expect(executed).toBe(0)
  })

  it("maps the usage, the price and the live input tokens", async () => {
    const { core } = await afterTurn()
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("ok")
    expect(result.usage?.cacheReadTokens).toBe(5000)
    expect(result.usage?.inputTokens).toBe(10)
    expect(result.liveInputTokens).toBe(5010)
    expect(result.model).toBe("model-a")
    expect(result.provider).toBe(PROV)
    expect(typeof result.costUsd).toBe("number")
  })
})

describe("forkLive: concurrency and abort (tests 9, 10, 11, core part)", () => {
  it("a second fork in flight gives busy", async () => {
    const { core, queue } = await afterTurn()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    queue.push(async function* () {
      await gate
      return LIVE_REPLY
    })
    const first = core.liveForkPort().forkLive(REQ)
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("busy")
    release()
    expect((await first).kind).toBe("ok")
    // Free again after the first ends.
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
  })

  it("runs in parallel with a live turn and never touches its history", async () => {
    const { core, queue, sent } = await afterTurn()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    queue.push(async function* () {
      await gate
      return response([{ type: "text", text: "summary" }])
    })
    const fork = core.liveForkPort().forkLive(REQ)
    const liveTurn = drain(core.run("second"))
    expect((await liveTurn).outcome).toBe("completed")
    release()
    const result = await fork
    expect(result.kind === "ok" && result.text).toBe("summary")
    expect(json(core.history())).not.toContain("summary")
    expect(sent.length).toBeGreaterThanOrEqual(3)
  })

  it("an abort signal ends the fork with aborted and keeps the snapshot", async () => {
    const { core, queue } = await afterTurn()
    const snap = snapshotOf(core)
    queue.push(async function* (opts) {
      await new Promise<void>((r) => opts.signal?.addEventListener("abort", () => r()))
      throw new Error("aborted by signal")
    })
    const ctrl = new AbortController()
    const pending = core.liveForkPort().forkLive({ ...REQ, signal: ctrl.signal })
    ctrl.abort()
    const aborted = await pending
    expect(aborted.kind).toBe("aborted")
    expect(aborted.reason).toBeUndefined()
    expect(snapshotOf(core)).toBe(snap)
  })

  it("the timeout ends the fork with error reason timeout", async () => {
    const { core, queue } = await afterTurn()
    queue.push(async function* (opts) {
      await new Promise<void>((r) => opts.signal?.addEventListener("abort", () => r()))
      throw new Error("aborted by signal")
    })
    const result = await core.liveForkPort().forkLive({ ...REQ, timeoutMs: 5 })
    expect(result.kind).toBe("error")
    expect(result.reason).toBe("timeout")
    expect(result.detail).toBe("timeout")
  })

  it("a transport error gives error with a transport detail", async () => {
    const { core, queue } = await afterTurn()
    queue.push(async function* () {
      throw new Error("boom")
    })
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("error")
    expect(result.reason).toBe("transport")
    expect(result.detail).toBe("boom")
  })
})

describe("forkLive: snapshot integrity", () => {
  it("a snapshot hash mismatch gives error reason transport, with nothing sent", async () => {
    const { core, sent } = await afterTurn()
    const holder = (core as unknown as { liveSnapshot: { snapshot: LivePrefixSnapshot } })
      .liveSnapshot
    holder.snapshot = { ...holder.snapshot, json: holder.snapshot.json.replace("hello", "HELLO") }
    const before = sent.length
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("error")
    expect(result.reason).toBe("transport")
    expect(sent).toHaveLength(before)
  })
})
