/**
 * `AgentCore` with `proxySpeedup.upstream` and a target switch: the
 * credential of a provider goes only to an upstream of that provider.
 *
 * The core sends through the real transport. Only the network is a fake.
 *
 * @module sdk/agent-core.delta-proxy.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  clearDeltaSessions,
  DELTA_COMPATIBLE_SURFACE_ID,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_UPSTREAM_HEADER,
  type DeltaEnvelope,
  getDeltaSession,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { AuthResult } from "../auth/auth.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerModel,
  registerProvider,
} from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { NetworkClient, NetworkResponse } from "../network/index.ts"
import { clearSessionTokens } from "../session/session-tokens.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentCoreConfig } from "./ports.ts"

const OVERRIDE = "https://gateway-a.example.test/v1"
const urlOf = (id: string): string => `https://${id}.example.test/v1/chat/completions`
const authOf = (id: string): AuthResult => ({
  type: "provider",
  auth: { kind: "api-key", key: `key-${id}` },
})

function registerChat(id: string): void {
  registerProvider({
    id,
    displayName: id,
    surfaces: [DELTA_COMPATIBLE_SURFACE_ID],
    validate: () => ({ ok: true, errors: [] }),
    async *run(req, _model, ctx) {
      const key = ctx.auth.kind === "api-key" ? ctx.auth.key : ""
      const res = await (ctx.networkClient as NetworkClient).request({
        label: `${id}.chat`,
        method: "POST",
        url: urlOf(id),
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: req.modelId,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: req.signal,
      })
      await res.text()
      const usage = { inputTokens: 1, outputTokens: 1 }
      yield { type: "message_start", messageId: "m", modelId: req.modelId, initialUsage: usage }
      yield { type: "text_start", index: 0 }
      yield { type: "text_delta", index: 0, text: "ok" }
      yield { type: "text_stop", index: 0 }
      yield { type: "message_delta", stopReason: "end_turn", usage }
      yield { type: "message_stop" }
    },
  })
  registerModel({
    id: `${id}-model`,
    providerId: id,
    surfaceId: DELTA_COMPATIBLE_SURFACE_ID,
    displayName: id,
    capabilities: defaultCapabilities(),
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
}

/** A core on provider `start`, and the credential and upstream of each request. */
function coreOn(start: string, over: Partial<AgentCoreConfig>) {
  const sent: Array<[string | undefined, string | undefined]> = []
  const requests: Array<{ url: string; sessionId: string; prefixLen: number }> = []
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req) => {
        sent.push([req.headers?.authorization, req.headers?.[DELTA_UPSTREAM_HEADER]])
        const env = JSON.parse(String(req.body)) as DeltaEnvelope
        requests.push({ url: req.url, sessionId: env.session_id, prefixLen: env.prefix_len })
        const done = { type: "delta.done", turn_id: env.turn_id, prefix_hash: "h", prefix_len: 2 }
        const sse = [
          '{"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
          "[DONE]",
          JSON.stringify(done),
        ]
        return new NetworkResponse({
          status: 200,
          headers: { [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: new Response(sse.map((data) => `data: ${data}\n\n`).join("")).body,
          transport: { id: "fake" },
        })
      },
    },
  })
  const core = new AgentCore({
    auth: authOf(start),
    model: `${start}-model`,
    providerId: start,
    systemPrompt: "",
    maxTokens: 1024,
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async () => {
        throw new Error("not used in this test")
      },
    },
    networkClient,
    ...over,
  })
  return { core, sent, requests }
}

/** The store key of a native turn. */
const nativeDeltaSessionKey = (sessionId: string): string => `native\0${sessionId}`

async function turn(core: AgentCore, opts?: Parameters<AgentCore["run"]>[1]): Promise<void> {
  const gen = core.run("hi", opts)
  while (!(await gen.next()).done) {
    // drain
  }
}

const switchTo = (core: AgentCore, id: string): void => {
  core.switchTarget({ providerId: id, model: `${id}-model`, auth: authOf(id) })
}

describe("AgentCore proxySpeedup.upstream", () => {
  const proxySpeedup = { endpoint: "https://proxy.example.test", upstream: OVERRIDE }

  beforeEach(() => {
    registerChat("prov-a")
    registerChat("prov-b")
  })

  afterEach(() => {
    clearDeltaSessions()
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    clearSessionTokens()
  })

  for (const [name, over] of [
    ["a named start provider", {}],
    ["a start provider that comes from the model", { providerId: undefined }],
  ] as const) {
    it(`stays with ${name} after a switch, and applies again after a switch back`, async () => {
      const { core, sent } = coreOn("prov-a", { proxySpeedup, ...over })
      await turn(core)
      switchTo(core, "prov-b")
      await turn(core)
      switchTo(core, "prov-a")
      await turn(core)
      expect(sent).toEqual([
        ["Bearer key-prov-a", OVERRIDE],
        ["Bearer key-prov-b", urlOf("prov-b")],
        ["Bearer key-prov-a", OVERRIDE],
      ])
    })
  }

  it("keeps the binding that the host gives, for a session that starts on another provider", async () => {
    const { core, sent } = coreOn("prov-b", {
      proxySpeedup: { ...proxySpeedup, upstreamProviderId: "prov-a" },
    })
    await turn(core)
    expect(sent).toEqual([["Bearer key-prov-b", urlOf("prov-b")]])
  })

  it("does not change the config object of the host", () => {
    const config = Object.freeze({ ...proxySpeedup })
    coreOn("prov-a", { proxySpeedup: config })
    expect(config).toEqual(proxySpeedup)
  })

  it("binds the override of one run to the provider at the start of that run", async () => {
    const { core, sent } = coreOn("prov-a", {
      // The switch occurs after the run started, before its first request.
      promptContributors: [
        {
          systemPromptBlocks: () => {
            if (core.getProviderId() === "prov-a") switchTo(core, "prov-b")
            return []
          },
        },
      ],
    })
    await turn(core, { proxySpeedup })
    expect(sent).toEqual([["Bearer key-prov-b", urlOf("prov-b")]])
  })

  it("sends a live fork through the proxy, and does not use or change the state of the parent", async () => {
    const { core, sent, requests } = coreOn("prov-a", { proxySpeedup })
    await turn(core)
    switchTo(core, "prov-b")
    await turn(core)
    const parentId = requests[1]?.sessionId ?? ""
    const parent = structuredClone(getDeltaSession(nativeDeltaSessionKey(parentId)))
    expect(parent?.serverPrefixLen).toBe(2)

    const fork = await core.liveForkPort().forkLive({
      purpose: "aux",
      instruction: "summarize",
      minPrefixTokens: 0,
    })
    expect(fork.kind).toBe("ok")
    expect(requests[2]?.url).toBe("https://proxy.example.test/v1/delta/chat/completions")
    expect(sent[2]).toEqual(["Bearer key-prov-b", urlOf("prov-b")])
    expect(requests[2]?.sessionId).toStartWith(`${parentId}:fork:`)
    expect(requests[2]?.prefixLen).toBe(0)
    expect(getDeltaSession(nativeDeltaSessionKey(parentId))).toEqual(parent)
  })
})
