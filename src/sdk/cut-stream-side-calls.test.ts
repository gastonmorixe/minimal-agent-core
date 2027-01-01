/**
 * A side call whose stream closed before its end. The provider sends the
 * canonical events of a cut OpenAI Responses stream, and the reply goes through
 * the real transport. The assembler keeps the partial text of such a reply for
 * the agent loop. A side call has no next round, so the part is an error there.
 *
 * @module sdk/cut-stream-side-calls.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { defaultAuthStore, resetDefaultAuthStoreForTests } from "../auth/auth-store.ts"
import type { CanonicalEvent, StopReason } from "../llm/canonical-events.ts"
import { assembleStreamedResponse } from "../llm/codec/stream-assembler.ts"
import { clearModelRegistry, clearProviderRegistry, findProvider } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import { buildPluginHost } from "../plugins/host/factory.ts"
import { createLlmSideRequest } from "../plugins/host/providers/llm-side.ts"
import { clearSessionTokens } from "../session/session-tokens.ts"

import { AgentCore } from "./agent-core.ts"

const PROV = "cut-prov"
const MODEL = "cut-model"
const SERVICE = "cut-api"
const CUT_TEXT = "the stream was cut before its end"
const PROVIDER_TEXT = "text of the provider"
const usage = { inputTokens: 5000, outputTokens: 2 }

const START: CanonicalEvent = {
  type: "message_start",
  messageId: "r",
  modelId: MODEL,
  initialUsage: usage,
}
const TEXT: CanonicalEvent[] = [
  { type: "text_start", index: 0 },
  { type: "text_delta", index: 0, text: "half an answer" },
]
const CALL: CanonicalEvent[] = [
  { type: "tool_use_start", index: 1, id: "call_1", name: "Probe" },
  { type: "tool_use_input_delta", index: 1, partialJson: "{}" },
  { type: "tool_use_stop", index: 1, input: {} },
]
const CUT: CanonicalEvent = {
  type: "stream_error",
  retryable: true,
  category: "api",
  upstreamType: "stream_closed_without_terminal",
  cause: new Error(PROVIDER_TEXT),
}
const end = (stopReason: StopReason): CanonicalEvent[] => [
  { type: "message_delta", stopReason, usage },
  { type: "message_stop" },
]

const CUTS: Array<[string, CanonicalEvent[]]> = [
  ["after text", [START, ...TEXT, CUT]],
  ["after a complete tool call", [START, ...TEXT, ...CALL, CUT]],
]
const NORMAL_ENDS: StopReason[] = ["end_turn", "max_tokens"]

let dir: string
let reply: CanonicalEvent[]
let requests: number
const saved = {
  MINIMAL_AGENT_AUTH_FILE: process.env.MINIMAL_AGENT_AUTH_FILE,
  MINIMAL_AGENT_TEST_AUTH: process.env.MINIMAL_AGENT_TEST_AUTH,
}

function clearAll(): void {
  resetDefaultAuthStoreForTests()
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-cut-side-"))
  process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
  delete process.env.MINIMAL_AGENT_TEST_AUTH
  clearAll()
  requests = 0
  const { adapter } = registerTestProvider({
    id: PROV,
    models: [
      {
        id: MODEL,
        pricing: { inputUSD: 0, outputUSD: 0 },
        capabilities: { caching: { minPrefixTokens: 1 } },
      },
    ],
    apiKeyAuth: {
      serviceId: SERVICE,
      displayName: "Cut Key",
      buildCredential: (apiKey) => ({
        serviceId: SERVICE,
        displayName: "Cut Key",
        secrets: { api_key: apiKey },
      }),
      readApiKey: (secrets) => (typeof secrets.api_key === "string" ? secrets.api_key : null),
    },
  })
  adapter.run = async function* () {
    requests++
    yield* reply
  }
  defaultAuthStore().set(SERVICE, "Cut Key", { api_key: "sk-test" })
})

afterEach(() => {
  clearAll()
  rmSync(dir, { recursive: true, force: true })
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

/** One live fork, after one complete live turn. */
async function fork(events: CanonicalEvent[]) {
  const core = new AgentCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "sk-test" } },
    model: MODEL,
    providerId: PROV,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
  })
  reply = [START, ...TEXT, ...end("end_turn")]
  const gen = core.run("hello")
  while (!(await gen.next()).done);
  reply = events
  requests = 0
  return core.liveForkPort().forkLive({ instruction: "Summarize.", purpose: "summary" })
}

async function request(events: CanonicalEvent[]) {
  reply = events
  return createLlmSideRequest({
    resolveAuth: async () => ({ type: "api-key", token: "sk-test" }),
    sessionProviderId: () => PROV,
  })({ purpose: "summary", model: MODEL, system: "s", userText: "u" })
}

async function complete(events: CanonicalEvent[]) {
  reply = events
  const host = buildPluginHost({ capabilities: ["llm:complete"] })
  return host.llm?.complete({ model: MODEL, system: "s", userText: "u" })
}

describe("a side call whose stream was cut is an error", () => {
  for (const [name, events] of CUTS) {
    it(`llmFork.forkLive ${name}`, async () => {
      const r = await fork(events)
      expect(r).toMatchObject({ kind: "error", ok: false, reason: "transport", detail: CUT_TEXT })
      expect(r.text).toBe("")
      expect(requests).toBe(1)
    })

    it(`llm.request ${name}`, async () => {
      const r = await request(events)
      expect(r).toMatchObject({ stopReason: "error", reason: "transport", detail: CUT_TEXT })
      expect(r.text).toBe("")
      expect(requests).toBe(1)
    })

    it(`llm.complete ${name}`, async () => {
      const error = await complete(events).then(
        (text) => `resolved: ${text}`,
        (err: unknown) => String(err),
      )
      expect(error).toContain(CUT_TEXT)
      expect(error).not.toContain(PROVIDER_TEXT)
      expect(requests).toBe(1)
    })
  }
})

describe("partialText has the text before the cut", () => {
  const text = "half an answer"

  it("llm.request: the text is there, and the old fields do not change", async () => {
    const { latencyMs, ...r } = await request([START, ...TEXT, CUT])
    expect(latencyMs).toBeGreaterThanOrEqual(0)
    expect(r).toEqual({
      text: "",
      stopReason: "error",
      model: MODEL,
      provider: PROV,
      usage: { inputTokens: 0, outputTokens: 0 },
      reason: "transport",
      detail: CUT_TEXT,
      partialText: text,
    })
  })

  it("llmFork.forkLive: the text is there", async () => {
    const r = await fork([START, ...TEXT, CUT])
    expect(r).toMatchObject({ kind: "error", ok: false, text: "", partialText: text })
  })

  const FAILED: CanonicalEvent = { ...CUT, upstreamType: "server_error", retryable: false }
  for (const use of ["request", "fork", "both"] as const) {
    it(`an error after the text, usable for ${use}`, async () => {
      for (const [error, before] of [
        [FAILED, TEXT],
        [CUT, [...TEXT, ...CALL]],
      ] as const) {
        const events = [START, ...before, { ...error, partialTextFor: use }]
        const side = await request(events)
        expect(side).toMatchObject({ text: "", stopReason: "error", reason: "transport" })
        expect(side.partialText).toBe(use === "fork" ? undefined : text)
        const live = await fork(events)
        expect(live).toMatchObject({ kind: "error", ok: false, text: "", reason: "transport" })
        expect(live.partialText).toBe(use === "request" ? undefined : text)
        // All other callers get the same error as before.
        expect(await complete(events).catch((e: unknown) => e)).toBeInstanceOf(Error)
      }
    })
  }

  it("the error of the send does not show the text of the reply", async () => {
    const send = assembleStreamedResponse(
      (async function* () {
        yield* [START, ...TEXT, { ...FAILED, partialTextFor: "both" as const }]
      })(),
    )
    const error = await send
      .next()
      .then(() => send.next())
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(Bun.inspect(error) + JSON.stringify(error)).not.toContain(text)
  })

  it("a marked reply that ended keeps its text and its stop reason", async () => {
    const reply = (mark: object): CanonicalEvent[] => [
      START,
      ...TEXT,
      { type: "message_delta", stopReason: "error", usage, ...mark },
      { type: "message_stop" },
    ]
    const marked = await request(reply({ partialTextFor: "request" }))
    expect(marked).toMatchObject({ text, stopReason: "error", partialText: text })
    for (const mark of [{}, { partialTextFor: "fork" }]) {
      const r = await request(reply(mark))
      expect(r).toMatchObject({ text, stopReason: "error" })
      expect(r).not.toHaveProperty("partialText")
    }
  })

  const BLANK: CanonicalEvent[] = [
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text: " \n" },
  ]
  const WITHOUT: Array<[string, CanonicalEvent[]]> = [
    ["a cut that permits no use of its text", [START, ...TEXT, { ...CUT, noPartialText: true }]],
    ["a cut after a complete tool call", [START, ...TEXT, ...CALL, CUT]],
    ["a cut with no text", [START, CUT]],
    ["a cut with only white space", [START, ...BLANK, CUT]],
    ["a normal end", [START, ...TEXT, ...end("end_turn")]],
  ]
  for (const [name, events] of WITHOUT) {
    it(`${name}: the field is absent`, async () => {
      expect(await request(events)).not.toHaveProperty("partialText")
      expect(await fork(events)).not.toHaveProperty("partialText")
    })
  }
})

describe("a normal end of a side call does not change", () => {
  for (const stopReason of NORMAL_ENDS) {
    it(`${stopReason} gives the text`, async () => {
      const events = [START, ...TEXT, ...end(stopReason)]
      const text = "half an answer"
      expect(await fork(events)).toMatchObject({ kind: "ok", ok: true, text, stopReason })
      const side = await request(events)
      expect(side).toMatchObject({ text, stopReason })
      expect(side.reason).toBeUndefined()
      expect(await complete(events)).toBe(text)
    })
  }
})

describe("llm.complete does not send requests with no end", () => {
  const OVERLOADED: CanonicalEvent = {
    type: "stream_error",
    retryable: true,
    category: "overloaded",
    upstreamType: "overloaded_error",
    cause: new Error("busy"),
  }
  // The text of the Anthropic translator. Core reads "stream closed" as a network error.
  const EMPTY_CUT: CanonicalEvent = {
    ...CUT,
    cause: new Error("Provider stream closed without message_stop"),
  }
  const { random } = Math

  beforeEach(() => {
    // Backoff of the fast curve: 10 ms, 20 ms, 40 ms, 80 ms.
    Math.random = () => 0.05
  })
  afterEach(() => {
    Math.random = random
  })

  /** Send `events` for the first `failures` requests, then a complete reply. */
  function start(events: CanonicalEvent[], failures: number, timeoutMs?: number) {
    findProvider(PROV)!.run = async function* () {
      yield* ++requests > failures ? [START, ...TEXT, ...end("end_turn")] : events
    }
    const host = buildPluginHost({ capabilities: ["llm:complete"] })
    const run = host.llm!.complete({
      model: MODEL,
      system: "s",
      userText: "u",
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
    return run.then(
      (text) => `resolved: ${text}`,
      (err: unknown) => String(err),
    )
  }

  for (const timeoutMs of [undefined, 5_000]) {
    it(`an empty cut is an error after one request (timeoutMs: ${timeoutMs})`, async () => {
      expect(await start([START, EMPTY_CUT], 3, timeoutMs)).toBe(`Error: llm.complete: ${CUT_TEXT}`)
      expect(requests).toBe(1)
    })
  }

  it("a different transient error is still sent again", async () => {
    expect(await start([START, OVERLOADED], 2)).toBe("resolved: half an answer")
    expect(requests).toBe(3)
  })

  it("no request starts after the timeout", async () => {
    // A limit that no fixed build reaches, so that a failure of this test ends.
    const error = await start([START, OVERLOADED], 6, 50)
    expect(error).toBe("Error: llm.complete timed out after 50ms")
    const sent = requests
    expect(sent).toBeGreaterThan(1)
    await Bun.sleep(300)
    expect(requests).toBe(sent)
  })

  it("the timeout aborts the request that is open", async () => {
    let signal: AbortSignal | undefined
    const run = start([], 0, 30)
    findProvider(PROV)!.run = async function* (req) {
      requests++
      signal = req.signal
      yield START
      await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))
    }
    expect(await run).toBe("Error: llm.complete timed out after 30ms")
    await Bun.sleep(20)
    expect(signal?.aborted).toBe(true)
    expect(requests).toBe(1)
  })
})
