/**
 * Phase 5 (memory summary spec, fork API contract 3 and 4): the run source
 * and the main-turn usage, cost and duration on every `turnEnd`, also on an
 * abort and an error. `turn.willStart` through the core port gets the source.
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import { clearModelRegistry, registerModel } from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { createRuntime } from "../runtime/runtime.ts"

import { AgentCore } from "./agent-core.ts"
import type { LifecyclePort, TurnEndPayload, TurnWillStartPayload } from "./lifecycle.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

const reply = (text: string, input: number, output: number): StreamedResponse =>
  ({
    blocks: [{ type: "text", text }],
    text,
    stopReason: "end_turn",
    usage: { input_tokens: input, output_tokens: output },
  }) as StreamedResponse

const TOOL: StreamedResponse = {
  blocks: [{ type: "tool_use", id: "t1", name: "Nope", input: {} }],
  text: "",
  stopReason: "tool_use",
  usage: { input_tokens: 10, output_tokens: 5 },
} as StreamedResponse

function registerPriced(id: string): void {
  registerModel({
    id,
    providerId: "facts-prov",
    surfaceId: "custom",
    displayName: id,
    capabilities: defaultCapabilities(),
    pricing: {
      inputUSD: 1,
      outputUSD: 2,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
}

function core(sendFn: TransportFn, lifecycle: LifecyclePort, model = "facts-model"): AgentCore {
  return new AgentCore({
    auth: AUTH,
    model,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "x", isError: false }) },
    sendFn,
    lifecycle,
  })
}

async function drive(c: AgentCore, opts?: Parameters<AgentCore["run"]>[1]): Promise<unknown> {
  try {
    const gen = c.run("go", opts)
    let r = await gen.next()
    while (!r.done) r = await gen.next()
    return r.value
  } catch (err) {
    return err
  }
}

afterEach(() => clearModelRegistry())

describe("TurnEndPayload facts", () => {
  it("a settled turn: source, summed main usage, cost and duration", async () => {
    registerPriced("facts-model")
    let n = 0
    const sendFn: TransportFn = async function* () {
      n++
      return n === 1 ? TOOL : reply("done", 100, 20)
    }
    const ends: TurnEndPayload[] = []
    await drive(core(sendFn, { turnEnd: (p) => void ends.push(p) }), { source: "memory-summary" })
    expect(ends).toHaveLength(1)
    const end = ends[0]!
    expect(end.ok).toBe(true)
    expect(end.source).toBe("memory-summary")
    expect(end.usage).toEqual({ inputTokens: 110, outputTokens: 25 })
    // 110 input at 1 USD/MTok + 25 output at 2 USD/MTok.
    expect(end.costUsd).toBeCloseTo((110 * 1 + 25 * 2) / 1_000_000, 12)
    expect(typeof end.durationMs).toBe("number")
    expect(end.durationMs).toBeGreaterThanOrEqual(0)
  })

  it("a new run starts the usage at zero, and no source gives no source", async () => {
    const ends: TurnEndPayload[] = []
    const c = core(
      async function* () {
        return reply("done", 7, 3)
      },
      { turnEnd: (p) => void ends.push(p) },
      "unpriced-model",
    )
    await drive(c, { source: "first" })
    await drive(c)
    expect(ends[1]?.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(ends[1]?.source).toBeUndefined()
    // No registry entry: no price.
    expect(ends[1]?.costUsd).toBeUndefined()
  })

  it("an abort still ends the turn: aborted, with source and duration", async () => {
    const ac = new AbortController()
    const sendFn: TransportFn = async function* (opts: SendOptions) {
      ac.abort()
      throw Object.assign(new Error("aborted"), { name: "AbortError", signal: opts.signal })
    }
    const ends: TurnEndPayload[] = []
    await drive(core(sendFn, { turnEnd: (p) => void ends.push(p) }), {
      signal: ac.signal,
      source: "cron:abc",
    })
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({ ok: false, aborted: true, source: "cron:abc" })
    expect(typeof ends[0]?.durationMs).toBe("number")
  })

  it("an error that ends the run is a failed turn (turnFailed), with source", async () => {
    const sendFn: TransportFn = async function* () {
      throw new TypeError("boom: not a wire error")
    }
    const ends: TurnEndPayload[] = []
    const failed: TurnEndPayload[] = []
    const lifecycle: LifecyclePort = {
      turnEnd: (p) => void ends.push(p),
      turnFailed: (p) => void failed.push(p),
    }
    const out = await drive(core(sendFn, lifecycle), { source: "s1" })
    expect(out).toBeInstanceOf(TypeError)
    // turnFailed reaches `turn.aborted`, never `turn.didEnd` (contract 3.5).
    expect(ends).toHaveLength(0)
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ ok: false, source: "s1" })
    expect(failed[0]?.aborted).toBeUndefined()
    expect(failed[0]?.error).toContain("boom")
  })

  it("the source does not reach the transport options", async () => {
    const seen: SendOptions[] = []
    const sendFn: TransportFn = async function* (opts: SendOptions) {
      seen.push(opts)
      return reply("ok", 1, 1)
    }
    await drive(core(sendFn, {}), { source: "memory-summary" })
    expect(seen).toHaveLength(1)
    expect("source" in seen[0]!).toBe(false)
  })
})

describe("run source on turn.willStart", () => {
  it("the core port fills TurnWillStartPayload.source from the run option", async () => {
    const seen: TurnWillStartPayload[] = []
    const lifecycle: LifecyclePort = {
      beforeTurn: async (p) => {
        seen.push(p)
        return { action: "allow", payload: p }
      },
    }
    let c: AgentCore | undefined
    const sendFn: TransportFn = async function* () {
      // A host emits turn.willStart through the port of the core while the run lasts.
      const port = (c as unknown as { lifecycle: LifecyclePort } | undefined)?.lifecycle
      await port?.beforeTurn?.({ text: "go" })
      return reply("ok", 1, 1)
    }
    c = core(sendFn, lifecycle)
    await drive(c, { source: "memory-summary" })
    expect(seen).toEqual([{ text: "go", source: "memory-summary" }])
  })
})

describe("SessionRunOptions.source", () => {
  it("is forwarded to AgentCore.run and reaches turnEnd", async () => {
    const ends: TurnEndPayload[] = []
    const runtime = createRuntime()
    const session = runtime.openSession({
      auth: AUTH,
      model: "m",
      sendFn: async function* () {
        return reply("ok", 1, 1)
      },
      lifecycle: { turnEnd: (p) => void ends.push(p) },
    })
    const run = session.run("go", { source: "memory-summary" })
    await run.result
    expect(ends[0]?.source).toBe("memory-summary")
  })
})
