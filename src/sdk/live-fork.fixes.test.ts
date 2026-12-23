/**
 * `AgentCore.liveForkPort()`: the phase 4 review fixes (memory summary
 * notes/phase4-review-fixes.md, "Must fix before the push"), and the
 * `forkUnsupported` flag of a provider adapter.
 *
 * 1. `busy` holds until the inner send settles.
 * 2. A 401 in any shape gives reason `auth`.
 * 3. A bad request gives `tail-invalid` with nothing sent.
 * 4. `maxTokens` is lowered near the context window.
 * 5. One wire test through the real canonical transport.
 *
 * @module sdk/live-fork.fixes.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { LlmForkRequest } from "@minimal-agent/core/plugin-api/types/host-capabilities"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { CanonicalEvent } from "../llm/canonical-events.ts"
import type { CanonicalRequest } from "../llm/canonical-request.ts"
import type { ContentBlock } from "../llm/messages.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  findProvider,
  registerProvider,
} from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { transportSessionId } from "../llm/transport/canonical-send.ts"
import { preStreamStreakKey, preStreamStreaks } from "../llm/transport/pre-stream-streak.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { NetworkClient, NetworkResponse } from "../network/index.ts"
import {
  clearSessionTokens,
  getAuxUsageTotals,
  getSessionTokens,
} from "../session/session-tokens.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const PROV = "fork-fix-prov"
const USAGE = { input_tokens: 10, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 }
const REQ: LlmForkRequest = { instruction: "Summarize. Do not call tools.", purpose: "summary" }

type Reply = (opts: SendOptions) => AsyncGenerator<string, StreamedResponse, undefined>

const LIVE: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }] as ContentBlock[],
  text: "done",
  stopReason: "end_turn",
  usage: USAGE,
}

const replyWith = (r: StreamedResponse): Reply =>
  async function* () {
    yield r.text
    return r
  }

interface Built {
  core: AgentCore
  sent: SendOptions[]
  queue: Reply[]
}

function build(model = "model-a"): Built {
  const sent: SendOptions[] = []
  const queue: Reply[] = []
  const core = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: AUTH,
    model,
    providerId: PROV,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
    diagnostics: createDiagnostics({ emit: () => {} }, { sessionId: "sid-live" }),
    cacheAnchor: false,
    sendFn: (opts) => {
      sent.push(opts)
      const fork = JSON.stringify(opts.messages.at(-1)).includes(REQ.instruction)
      return ((fork ? queue.shift() : undefined) ?? replyWith(LIVE))(opts)
    },
  })
  return { core, sent, queue }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function afterTurn(model = "model-a"): Promise<Built> {
  const built = build(model)
  expect((await drain(built.core.run("hello"))).outcome).toBe("completed")
  return built
}

beforeEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
  preStreamStreaks.reset()
  registerTestProvider({
    id: PROV,
    models: [
      { id: "model-a" },
      { id: "model-small", capabilities: { contextWindow: 9000 } },
      { id: "model-f", capabilities: { caching: { minPrefixTokens: 1 } } },
    ],
  })
})

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
  preStreamStreaks.reset()
})

describe("fix 1: busy holds until the inner send settles", () => {
  it("an abandoned send that never settles keeps the next fork busy", async () => {
    const { core, queue } = await afterTurn()
    let started!: () => void
    const inFlight = new Promise<void>((r) => (started = r))
    queue.push(async function* () {
      started()
      // Ignores the signal and never settles.
      await new Promise<never>(() => {})
      return LIVE
    })
    const ctrl = new AbortController()
    const pending = core.liveForkPort().forkLive({ ...REQ, signal: ctrl.signal })
    // Abort after the send starts: the privacy pass runs first (phase 5d).
    await inFlight
    ctrl.abort()
    expect((await pending).kind).toBe("aborted")
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("busy")
  })

  it("an abandoned send that settles later frees the port", async () => {
    const { core, queue } = await afterTurn()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let started!: () => void
    const inFlight = new Promise<void>((r) => (started = r))
    queue.push(async function* () {
      started()
      await gate
      return LIVE
    })
    const ctrl = new AbortController()
    const pending = core.liveForkPort().forkLive({ ...REQ, signal: ctrl.signal })
    // Abort after the send starts: the privacy pass runs first (phase 5d).
    await inFlight
    ctrl.abort()
    expect((await pending).kind).toBe("aborted")
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("busy")
    release()
    await gate
    await new Promise((r) => setTimeout(r, 0))
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
  })
})

describe("fix 2: a 401 gives reason auth", () => {
  it("a rethrown 401 with the status on opts gives auth", async () => {
    const { core, queue } = await afterTurn()
    queue.push(async function* () {
      throw Object.assign(new Error("upstream said no"), { opts: { status: 401 } })
    })
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("error")
    expect(result.reason).toBe("auth")
  })

  it("a 401 in the message gives auth", async () => {
    const { core, queue } = await afterTurn()
    queue.push(async function* () {
      throw new Error("HTTP 401: unauthorized")
    })
    expect((await core.liveForkPort().forkLive(REQ)).reason).toBe("auth")
  })
})

describe("schema_enforcement_failed: the fork does not accept the response", () => {
  const failed = (extra: Partial<StreamedResponse>): StreamedResponse => ({
    blocks: [
      { type: "text", text: "bad" },
      { type: "tool_use", id: "t1", name: "Read", input: {} },
    ] as ContentBlock[],
    text: "bad",
    stopReason: "end_turn",
    usage: USAGE,
    ...extra,
  })

  it("the stop reason gives an error with the tag and no text", async () => {
    const { core, queue } = await afterTurn()
    queue.push(replyWith(failed({ stopReason: "schema_enforcement_failed" })))
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("error")
    expect(result.ok).toBe(false)
    expect(result.reason).toBe("other")
    expect(result.detail).toBe("schema_enforcement_failed")
    expect(result.text).toBe("")
  })

  it("stopDetails.type alone gives the same error", async () => {
    const { core, queue } = await afterTurn()
    queue.push(replyWith(failed({ stopDetails: { type: "schema_enforcement_failed" } })))
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("error")
    expect(result.detail).toBe("schema_enforcement_failed")
    expect(result.text).toBe("")
  })
})

describe("fix 3: request checks", () => {
  const bad: Array<[string, unknown]> = [
    ["a non-string instruction", { ...REQ, instruction: 42 }],
    ["an empty instruction", { ...REQ, instruction: "" }],
    ["an unknown tail", { ...REQ, tail: "sideways" }],
    ["a null request", null],
  ]
  for (const [name, req] of bad) {
    it(`${name} gives tail-invalid with nothing sent`, async () => {
      const { core, sent } = await afterTurn()
      const before = sent.length
      const result = await core.liveForkPort().forkLive(req as LlmForkRequest)
      expect(result.kind).toBe("tail-invalid")
      expect(sent).toHaveLength(before)
    })
  }
})

describe("fix 4: maxTokens clamp", () => {
  it("near the context window, the fork sends a lower maxTokens", async () => {
    const { core, sent } = await afterTurn("model-small")
    const live = sent.at(-1)!
    expect(live.maxTokens).toBeGreaterThan(4000)
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
    const fork = sent.at(-1)!
    expect(fork.maxTokens).toBeLessThan(live.maxTokens!)
    expect(fork.maxTokens).toBeGreaterThan(0)
    // input (5010 live) + maxTokens stays under the window.
    expect(5010 + fork.maxTokens!).toBeLessThan(9000)
    expect(JSON.stringify(fork.system)).toBe(JSON.stringify(live.system))
  })

  it("far from the context window, maxTokens does not change", async () => {
    const { core, sent } = await afterTurn()
    const live = sent.at(-1)!
    expect((await core.liveForkPort().forkLive(REQ)).kind).toBe("ok")
    expect(sent.at(-1)!.maxTokens).toBe(live.maxTokens)
  })
})

describe("part B: forkUnsupported", () => {
  it("a provider with forkUnsupported gives unsupported with nothing sent", async () => {
    const { core, sent } = await afterTurn()
    registerProvider({ ...findProvider(PROV)!, forkUnsupported: true })
    const before = sent.length
    const result = await core.liveForkPort().forkLive(REQ)
    expect(result.kind).toBe("unsupported")
    expect(result.ok).toBe(false)
    expect(sent).toHaveLength(before)
  })
})

describe("fix 5: wire test through the canonical transport", () => {
  function answer(): NetworkResponse {
    const events: CanonicalEvent[] = [
      {
        type: "message_start",
        messageId: "m1",
        modelId: "model-f",
        initialUsage: { inputTokens: 3000, outputTokens: 0 },
      },
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text: "sum" },
      { type: "text_stop", index: 0 },
      {
        type: "message_delta",
        stopReason: "end_turn",
        usage: { inputTokens: 3000, outputTokens: 2 },
      },
      { type: "message_stop" },
    ]
    return new NetworkResponse({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      transport: { id: "fake", protocol: "h2" },
      body: sseBodyFromEvents(events),
    })
  }

  it("the fork wire request keeps the prefix markers, adds none on the tail, and counts as aux", async () => {
    // A fake provider that records the request it gets, then runs the test provider.
    const base = findProvider(PROV)!
    const wire: CanonicalRequest[] = []
    registerProvider({
      ...base,
      run: (req, model, ctx) => {
        wire.push(structuredClone({ ...req, signal: undefined }) as CanonicalRequest)
        return base.run(req, model, ctx)
      },
    })
    const bodies: string[] = []
    const networkClient = new NetworkClient({
      primary: {
        id: "fake",
        request: async (r) => {
          bodies.push(String(r.body ?? ""))
          return answer()
        },
      },
    })
    const core = new AgentCore({
      syntheticTextResolver: COMPACT_TEST_TEXT,
      auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
      model: "model-f",
      providerId: PROV,
      systemPrompt: "SYS",
      maxTokens: 1024,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      eventSink: { emit: () => {} },
      diagnostics: createDiagnostics({ emit: () => {} }, { sessionId: "sid-wire" }),
      networkClient,
    })
    expect((await drain(core.run("hello"))).outcome).toBe("completed")
    expect(wire).toHaveLength(1)
    const turnsBefore = getSessionTokens().turns
    const auxBefore = getAuxUsageTotals().calls
    const liveKey = preStreamStreakKey(transportSessionId(), PROV, "model-f")
    preStreamStreaks.stalled(liveKey)

    const result = await core.liveForkPort().forkLive({ ...REQ, minPrefixTokens: 1 })
    expect(result.kind).toBe("ok")
    expect(result.text).toBe("sum")
    expect(wire).toHaveLength(2)
    expect(bodies).toHaveLength(2)

    const live = wire[0]!
    const fork = wire[1]!
    const n = live.messages.length
    const markers = (v: unknown): number => (JSON.stringify(v) ?? "").split('"cache":').length - 1
    // The live send has markers, so the counts below mean something.
    expect(markers(live.messages) + markers(live.system)).toBeGreaterThan(0)
    // The prefix bytes and markers are the live ones.
    expect(JSON.stringify(fork.messages.slice(0, n))).toBe(JSON.stringify(live.messages))
    expect(JSON.stringify(fork.system)).toBe(JSON.stringify(live.system))
    expect(markers(fork.messages.slice(0, n))).toBe(markers(live.messages))
    expect(markers(fork.system)).toBe(markers(live.system))
    // The tail has no marker.
    expect(fork.messages.length).toBeGreaterThan(n)
    expect(markers(fork.messages.slice(n))).toBe(0)
    expect(JSON.stringify(fork.messages.slice(n))).not.toContain("cache_control")
    expect(JSON.stringify(fork.messages.at(-1))).toContain(REQ.instruction)
    // The fork has its own streak key: the live streak stays.
    expect(preStreamStreaks.get(liveKey)).toBe(1)
    expect(preStreamStreaks.get(`${liveKey}\0fork`)).toBe(0)
    // The fork usage is aux usage, not turn usage.
    expect(getSessionTokens().turns).toBe(turnsBefore)
    expect(getAuxUsageTotals().calls).toBe(auxBefore + 1)
  })
})
