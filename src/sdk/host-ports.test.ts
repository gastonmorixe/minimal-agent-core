/**
 * The optional host ports (spec v2 section 2.6, S17) through `AgentCore.run`.
 *
 * - With no ports, a plain turn works (headless).
 * - A fake `askUser` port: exactly one `ask_user` event, and the answer
 *   reaches the model.
 * - With no `askUser` port but a provider-raised issue, the ask is denied
 *   once with an `ask_denied` notice and the request goes out unchanged.
 * - `inputQueue` and `compactSource` each reach the loop
 *   at their seam.
 *
 * @module sdk/host-ports.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { ContentBlock, Message } from "../client/types.ts"
import type { CanonicalRequest } from "../llm/canonical-request.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  type ModelEntry,
  registerModel,
  registerProvider,
} from "../llm/model-registry.ts"
import type {
  PreflightIssue,
  PreflightResolution,
  ProviderAdapter,
  ValidationResult,
} from "../llm/provider.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import type { AgentEvent } from "./events.ts"
import type { AgentCoreConfig } from "./ports.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

const ok: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function core(sendFn: TransportFn, over: Partial<AgentCoreConfig> = {}) {
  const events: AgentEvent[] = []
  const agent = new AgentCore({
    auth: AUTH,
    model: "test-model-1",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    eventSink: { emit: (e) => events.push(e) },
    sendFn,
    ...over,
  })
  return { agent, events }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe("AgentCore host ports (S17): headless default", () => {
  it("runs a plain turn with no ports at all", async () => {
    const calls: SendOptions[] = []
    const sendFn: TransportFn = async function* (opts) {
      calls.push(opts)
      yield "done"
      return ok
    }
    const { agent, events } = core(sendFn)
    const result = await drain(agent.run("hi"))
    expect(result.outcome).toBe("completed")
    expect(calls).toHaveLength(1)
    expect(events.some((e) => e.type === "ask_user")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// askUser (preflight ask) — reuses the synthetic provider from
// agent/preflight-pipeline.test.ts (a thinking-signature mismatch issue).
// ---------------------------------------------------------------------------

const ISSUE_STALE_SIGNATURE = "test.thinking-signature-mismatch"
const OPTION_SWITCH = "switch:test-model-2"
const STALE_SIGNATURE = "sig-from-another-model"

function fakeModel(id: string): ModelEntry {
  return {
    id,
    providerId: "test-prov",
    surfaceId: "custom",
    displayName: id,
    capabilities: defaultCapabilities(),
    pricing: {
      inputUSD: 1,
      outputUSD: 1,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  }
}

function registerFakePreflightProvider(): void {
  registerModel(fakeModel("test-model-1"))
  registerModel(fakeModel("test-model-2"))
  const adapter: ProviderAdapter = {
    id: "test-prov",
    displayName: "Test Provider",
    surfaces: ["custom"],
    validate(): ValidationResult {
      return { ok: true, errors: [] }
    },
    async *run() {
      throw new Error("not exercised")
    },
    preflight(req: CanonicalRequest): PreflightIssue[] {
      const stale = req.messages.some(
        (m) =>
          m.role === "assistant" &&
          Array.isArray(m.content) &&
          m.content.some((b) => b.type === "thinking" && b.signature === STALE_SIGNATURE),
      )
      if (!stale) return []
      return [
        {
          code: ISSUE_STALE_SIGNATURE,
          title: "Stale reasoning from a different model",
          detail: "History contains thinking signed by another model.",
          options: [{ id: OPTION_SWITCH, label: "Switch" }],
        },
      ]
    },
    applyResolution(
      req: CanonicalRequest,
      issueCode: string,
      optionId: string,
    ): PreflightResolution {
      if (issueCode !== ISSUE_STALE_SIGNATURE) throw new Error(`unknown issue: ${issueCode}`)
      if (optionId === OPTION_SWITCH)
        return { kind: "modify-request", request: req, adoptModelId: "test-model-2" }
      throw new Error(`unknown option: ${optionId}`)
    },
  }
  registerProvider(adapter)
}

const mismatchHistory: Message[] = [
  { role: "user", content: [{ type: "text", text: "hi" }] },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "old reasoning", signature: STALE_SIGNATURE },
      { type: "text", text: "ok" },
    ],
  },
]

describe("AgentCore host ports (S17): askUser", () => {
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
  })

  it("asks exactly once through the port, and the answer reaches the model", async () => {
    registerFakePreflightProvider()
    const calls: SendOptions[] = []
    const sendFn: TransportFn = async function* (opts) {
      calls.push(opts)
      yield "done"
      return ok
    }
    let askCalls = 0
    const { agent, events } = core(sendFn, {
      initialMessages: mismatchHistory,
      ports: {
        askUser: {
          ask: async () => {
            askCalls++
            return OPTION_SWITCH
          },
        },
      },
    })
    const result = await drain(agent.run(""))
    expect(result.outcome).toBe("completed")
    expect(askCalls).toBe(1)
    const asks = events.filter((e) => e.type === "ask_user")
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ code: ISSUE_STALE_SIGNATURE, options: [{ id: OPTION_SWITCH }] })
    // The model switch from applyResolution reached the next send.
    expect(calls[0]?.model).toBe("test-model-2")
    expect(agent.getModel()).toBe("test-model-2")
  })

  it("denies the ask once with a notice when the host supplies no port", async () => {
    registerFakePreflightProvider()
    const calls: SendOptions[] = []
    const sendFn: TransportFn = async function* (opts) {
      calls.push(opts)
      yield "done"
      return ok
    }
    const { agent, events } = core(sendFn, { initialMessages: mismatchHistory })
    const result = await drain(agent.run(""))
    expect(result.outcome).toBe("completed")
    // The request went out unchanged: original model, mismatched thinking kept.
    expect(calls[0]?.model).toBe("test-model-1")
    expect(agent.getModel()).toBe("test-model-1")
    const notices = events.filter((e) => e.type === "notice")
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      notice: { kind: "ask_denied", code: ISSUE_STALE_SIGNATURE },
    })
  })
})

// ---------------------------------------------------------------------------
// inputQueue, compactSource
// ---------------------------------------------------------------------------

describe("AgentCore host ports (S17): inputQueue / compactSource", () => {
  it("joins queued host text into the next round's request, and calls injected()", async () => {
    let round = 0
    const sendFn: TransportFn = async function* () {
      round++
      if (round === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      yield "done"
      return ok
    }
    const captured: { injected: string | null } = { injected: null }
    const { agent } = core(sendFn, {
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      ports: {
        inputQueue: {
          take: () => (round === 1 ? "queued while the tool ran" : null),
          injected: (text) => {
            captured.injected = text
          },
        },
      },
    })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(captured.injected).toBe("queued while the tool ran")
    const lastUser = agent
      .history()
      .filter((m) => m.role === "user")
      .at(-1)
    expect(JSON.stringify(lastUser)).toContain("queued while the tool ran")
  })

  it("the queued text is in the one round `user` record, not a second record (S2 4.1)", async () => {
    let round = 0
    const sendFn: TransportFn = async function* () {
      round++
      if (round === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      yield "done"
      return ok
    }
    const records: unknown[][] = []
    const { agent } = core(sendFn, {
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      sessionPersistence: {
        appendUser: (content: string | ContentBlock[]) => {
          records.push(Array.isArray(content) ? content : [])
          return "id"
        },
        appendAssistant: () => {},
        appendToolResult: () => {},
        appendNote: () => {},
        appendRewind: () => {},
      } as unknown as import("./ports.ts").SessionPersistence,
      ports: {
        inputQueue: {
          take: () => (round === 1 ? "queued while the tool ran" : null),
        },
      },
    })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    // The first user message, then ONE record for the round: tool results
    // are absent (core wrote them as `tool_result` records) and the queued
    // text is there.
    expect(records).toHaveLength(2)
    const roundRecord = JSON.stringify(records[1])
    expect(roundRecord).toContain("queued while the tool ran")
    expect(roundRecord).not.toContain("tool_result")
  })

  it("resolves media tokens in queued host text, the same as in the turn's own text", async () => {
    // Bug: an image pasted while a tool ran reached the model as the bare
    // token text. The queued text skipped the media resolver. This fake
    // resolver reads one marker word; `runtime/session.test.ts` has the
    // same case with the real resolver and a real media token.
    const TOKEN = "MEDIA_TOKEN_5bf2a434"
    const IMAGE = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
    } as const
    const sent: Message[][] = []
    let round = 0
    const sendFn: TransportFn = async function* (opts) {
      round++
      sent.push(structuredClone(opts.messages))
      if (round === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      yield "done"
      return ok
    }
    const resolved: string[] = []
    const persisted: unknown[] = []
    const { agent } = core(sendFn, {
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      mediaResolver: {
        resolveUserContent: async (text) => {
          resolved.push(text)
          if (!text.includes(TOKEN)) return [{ type: "text", text }]
          return [IMAGE, { type: "text", text: text.replace(TOKEN, "").trim() }]
        },
      },
      sessionPersistence: {
        appendUser: (content) => {
          persisted.push(content)
          return "id"
        },
        appendAssistant: () => {},
        appendToolResult: () => {},
        appendNote: () => {},
        appendRewind: () => {},
      },
      ports: {
        inputQueue: { take: () => (round === 1 ? `${TOKEN}\n\nlook at this` : null) },
      },
    })
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(resolved).toEqual(["go", `${TOKEN}\n\nlook at this`])
    const lastUser = sent[1]?.at(-1)
    expect(lastUser?.role).toBe("user")
    const blocks = lastUser?.content as { type: string; text?: string }[]
    expect(blocks.map((b) => b.type)).toEqual(["tool_result", "image", "text"])
    expect(blocks.at(-1)?.text).toBe("look at this")
    expect(JSON.stringify(persisted.at(-1))).toContain('"type":"image"')
  })

  async function runQueuedPrompt(queued: string | null, lifecycle: AgentCoreConfig["lifecycle"]) {
    const sent: Message[][] = []
    const resolved: string[] = []
    const persisted: unknown[] = []
    const injected: string[] = []
    const sendFn: TransportFn = async function* (opts) {
      sent.push(structuredClone(opts.messages))
      if (sent.length === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      yield "done"
      return ok
    }
    const { agent, events } = core(sendFn, {
      lifecycle,
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      ports: { inputQueue: { take: () => queued, injected: (text) => injected.push(text) } },
      mediaResolver: {
        resolveUserContent: async (text) => {
          resolved.push(text)
          return [{ type: "text", text }]
        },
      },
      sessionPersistence: {
        appendUser: (content) => {
          persisted.push(content)
          return "id"
        },
        appendAssistant: () => {},
        appendToolResult: () => {},
        appendNote: () => {},
        appendRewind: () => {},
      },
    })
    expect((await drain(agent.run("go"))).outcome).toBe("completed")
    const queuedEvents = events.filter((e) => e.type === "user_message" && e.queued)
    return { content: sent[1]?.at(-1)?.content, resolved, persisted, injected, queuedEvents }
  }

  it("resolves and persists the rewrite but reports the raw queued prompt", async () => {
    const seen: string[] = []
    const result = await runQueuedPrompt("raw", {
      beforeQueuedPrompt: async ({ text }) => {
        seen.push(text)
        return { action: "allow", payload: { text: "rewritten" } }
      },
    })
    expect(seen).toEqual(["raw"])
    expect(result.resolved).toEqual(["go", "rewritten"])
    const rewrite = { type: "text", text: "rewritten" }
    expect(result.content).toMatchObject([{ type: "tool_result" }, rewrite])
    expect(result.persisted.at(-1)).toEqual([rewrite])
    expect(result.injected).toEqual(["raw"])
    expect(result.queuedEvents).toMatchObject([{ text: "raw" }])
  })

  for (const queued of ["denied", "  ", null]) {
    it(`keeps only tool results for queue input ${JSON.stringify(queued)}`, async () => {
      const seen: string[] = []
      const result = await runQueuedPrompt(queued, {
        beforeQueuedPrompt: async ({ text }) => {
          seen.push(text)
          return { action: "deny", reason: "blocked" }
        },
      })
      expect(seen).toEqual(queued === "denied" ? [queued] : [])
      expect(result.resolved).toEqual(["go"])
      expect(result.content).toHaveLength(1)
      expect(result.content?.[0]).toMatchObject({ type: "tool_result", content: "ok" })
      expect(result.persisted).toHaveLength(1)
      expect(result.injected).toEqual([])
      expect(result.queuedEvents).toEqual([])
    })
  }

  it("drains one compactSource request between rounds, never mid-round", async () => {
    let round = 0
    const sendFn: TransportFn = async function* () {
      round++
      if (round === 1) {
        return {
          blocks: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      yield "done"
      return ok
    }
    let took = 0
    const { agent } = core(sendFn, {
      toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
      ports: {
        compactSource: {
          take: () => {
            took++
            // Only round 2's pre-send drain finds something queued.
            return took === 2 ? { reason: "manual" } : null
          },
        },
      },
    })
    let compacted = 0
    agent.compact = async () => {
      compacted++
      return { kind: "local" } as Awaited<ReturnType<AgentCore["compact"]>>
    }
    const result = await drain(agent.run("go"))
    expect(result.outcome).toBe("completed")
    expect(compacted).toBe(1)
    // Drained once per round (before each send): round 1 and round 2.
    expect(took).toBe(2)
  })
})
