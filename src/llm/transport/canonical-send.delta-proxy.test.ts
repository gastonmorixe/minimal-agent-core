/**
 * Integration tests for `canonicalAttemptFn` native delta-proxy speedup.
 *
 * Kept in a sibling file alongside `canonical-send.lifecycle.test.ts` and
 * `canonical-send.timeouts.test.ts` so `canonical-send.test.ts` stays under
 * the 810-line oxlint budget.
 *
 * @module llm/transport/canonical-send.delta-proxy.test
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import {
  clearDeltaSessions,
  DELTA_COMPATIBLE_SURFACE_ID,
  DELTA_PROXY_KEY_HEADER,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_UPSTREAM_HEADER,
  type DeltaEnvelope,
  DeltaProxyAuthError,
  getDeltaSession,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import type { StatusActivity } from "../../bus/status.ts"
import type { StatusFields, StatusPort } from "../../bus/status-port.ts"
import {
  NetworkClient,
  type NetworkRequest,
  NetworkResponse,
  type NetworkTransport,
} from "../../network/index.ts"
import { clearSessionTokens } from "../../session/session-tokens.ts"
import { defaultCapabilities } from "../capabilities.ts"
import type { Message } from "../messages.ts"
import { registerModel, registerProvider } from "../model-registry.ts"
import type { ProviderAdapter } from "../provider.ts"

import { canonicalAttemptFn, transportSessionId } from "./canonical-send.ts"
import type { StreamedResponse } from "./types.ts"

const enc = new TextEncoder()
const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }]

function fakeNetworkClient(
  handler: (req: NetworkRequest) => NetworkResponse | Promise<NetworkResponse>,
): NetworkClient {
  const transport: NetworkTransport = { id: "fake", request: async (req) => handler(req) }
  return new NetworkClient({ primary: transport })
}

async function drainAttempt(
  gen: AsyncGenerator<string, StreamedResponse, undefined>,
): Promise<StreamedResponse> {
  let r: IteratorResult<string, StreamedResponse>
  // biome-ignore lint/suspicious/noAssignInExpressions: drain pattern
  while (!(r = await gen.next()).done) {
    // drain
  }
  return r.value
}

function makeChatAdapter(id: string, url: string, surfaceId: string): ProviderAdapter {
  return {
    id,
    displayName: id,
    surfaces: [surfaceId],
    validate: () => ({ ok: true, errors: [] }),
    async *run(req, _model, ctx) {
      const net = ctx.networkClient as NetworkClient | undefined
      if (!net) throw new Error("missing networkClient")
      const bearer =
        ctx.auth.kind === "oauth" ? ctx.auth.token : ctx.auth.kind === "api-key" ? ctx.auth.key : ""
      const res = await net.request({
        label: `${id}.chat`,
        method: "POST",
        url,
        headers: {
          Authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: req.modelId,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: req.signal,
      })
      if (!res.ok) {
        const text = await res.text()
        throw new ProviderError(`${id} HTTP ${res.status}: ${text}`, id, { status: res.status })
      }
      yield {
        type: "message_start",
        messageId: "msg_delta",
        modelId: req.modelId,
        initialUsage: { inputTokens: 1, outputTokens: 0 },
      }
      yield { type: "text_start", index: 0 }
      for await (const frame of parseSse(res.body)) {
        const parsed = frame as {
          choices?: Array<{ delta?: { content?: string } }>
        }
        const content = parsed.choices?.[0]?.delta?.content
        if (content) yield { type: "text_delta", index: 0, text: content }
      }
      yield { type: "text_stop", index: 0 }
      yield {
        type: "message_delta",
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      }
      yield { type: "message_stop" }
    },
  }
}

function proxyChatSse(text: string, turnId: string): NetworkResponse {
  const body =
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\n` +
    `data: [DONE]\n\n` +
    `data: ${JSON.stringify({ type: "delta.done", turn_id: turnId, prefix_hash: "h1", prefix_len: 2 })}\n\n`
  return new NetworkResponse({
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      [DELTA_PROXY_RESPONSE_HEADER]: "1",
    },
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(body))
        c.close()
      },
    }),
    transport: { id: "fake" },
  })
}

const ZERO_PRICING = {
  inputUSD: 0,
  outputUSD: 0,
  cacheWriteUSD: 0,
  cacheReadUSD: 0,
  webSearchPerCallUSD: 0,
}

describe("canonicalAttemptFn — native delta-proxy speedup", () => {
  const CHAT_PROVIDER_ID = "delta-chat-prov"
  const CHAT_MODEL_ID = "delta-chat-model"
  const NON_CHAT_PROVIDER_ID = "delta-nonchat-prov"
  const NON_CHAT_MODEL_ID = "delta-nonchat-model"
  const CHAT_UPSTREAM_URL = "https://native-chat.example.test/v1/chat/completions"
  const GENERIC_UPSTREAM_URL = "https://generic-direct.example.test/v1/delta/chat/completions"
  const PROXY_ENDPOINT = "https://delta-proxy.example.test"

  beforeAll(() => {
    registerProvider(
      makeChatAdapter(CHAT_PROVIDER_ID, CHAT_UPSTREAM_URL, DELTA_COMPATIBLE_SURFACE_ID),
    )
    registerModel({
      id: CHAT_MODEL_ID,
      providerId: CHAT_PROVIDER_ID,
      surfaceId: DELTA_COMPATIBLE_SURFACE_ID,
      displayName: CHAT_MODEL_ID,
      capabilities: defaultCapabilities(),
      pricing: ZERO_PRICING,
    })
    registerProvider(makeChatAdapter(NON_CHAT_PROVIDER_ID, CHAT_UPSTREAM_URL, "non-chat-surface"))
    registerModel({
      id: NON_CHAT_MODEL_ID,
      providerId: NON_CHAT_PROVIDER_ID,
      surfaceId: "non-chat-surface",
      displayName: NON_CHAT_MODEL_ID,
      capabilities: defaultCapabilities(),
      pricing: ZERO_PRICING,
    })
    registerProvider(
      makeChatAdapter("generic-endpoint", GENERIC_UPSTREAM_URL, DELTA_COMPATIBLE_SURFACE_ID),
    )
    registerModel({
      id: "generic-chat-model",
      providerId: "generic-endpoint",
      surfaceId: DELTA_COMPATIBLE_SURFACE_ID,
      displayName: "generic-chat-model",
      capabilities: defaultCapabilities(),
      pricing: ZERO_PRICING,
    })
  })

  afterEach(() => {
    clearDeltaSessions()
  })

  afterAll(() => {
    clearSessionTokens()
  })

  it("wraps native Chat provider and preserves bindPrimaryStreamRequest activity across 409 inline retry", async () => {
    const seen: NetworkRequest[] = []
    let attempt = 0
    const networkClient = fakeNetworkClient((req) => {
      seen.push(req)
      attempt++
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      if (attempt === 1) {
        return new NetworkResponse({
          status: 409,
          headers: { "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode(JSON.stringify({ error: { code: "session_unknown" } })))
              c.close()
            },
          }),
          transport: { id: "fake" },
        })
      }
      return proxyChatSse("recovered-ok", env.turn_id)
    })

    const phases: string[] = []
    const activities: StatusActivity[] = []
    const statusPort: StatusPort = {
      open: (initial) => {
        if (initial.phase) phases.push(initial.phase)
        return {
          update: (p: StatusFields) => {
            if (p.phase) phases.push(p.phase)
          },
          updateActivity: (a: Partial<StatusActivity>) => {
            activities.push(a as StatusActivity)
          },
          clear: () => {},
        }
      },
    }

    const res = await drainAttempt(
      canonicalAttemptFn({
        auth: { type: "provider", auth: { kind: "api-key", key: "k-native" } },
        messages,
        model: CHAT_MODEL_ID,
        selectedProviderId: CHAT_PROVIDER_ID,
        networkClient,
        statusPort,
        proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-1" },
      }),
    )

    expect(res.text).toBe("recovered-ok")
    expect(seen).toHaveLength(2)
    expect(seen[0]?.url).toBe(`${PROXY_ENDPOINT}/v1/delta/chat/completions`)
    expect(seen[0]?.headers?.[DELTA_PROXY_KEY_HEADER]).toBe("pk-1")
    expect(seen[0]?.headers?.[DELTA_UPSTREAM_HEADER]).toBe(CHAT_UPSTREAM_URL)
    expect(phases).toContain("receiving")
    expect(activities.length).toBeGreaterThan(0)
  })

  it("bypasses generic-endpoint and bypasses quota/title request types", async () => {
    const seen: NetworkRequest[] = []
    const networkClient = fakeNetworkClient((req) => {
      seen.push(req)
      return proxyChatSse("direct", "t")
    })

    await drainAttempt(
      canonicalAttemptFn({
        auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
        messages,
        model: "generic-chat-model",
        selectedProviderId: "generic-endpoint",
        networkClient,
        proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-1" },
      }),
    )
    await drainAttempt(
      canonicalAttemptFn({
        auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
        messages,
        model: CHAT_MODEL_ID,
        selectedProviderId: CHAT_PROVIDER_ID,
        requestType: "quota",
        networkClient,
        proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-1" },
      }),
    )
    await drainAttempt(
      canonicalAttemptFn({
        auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
        messages,
        model: CHAT_MODEL_ID,
        selectedProviderId: CHAT_PROVIDER_ID,
        requestType: "title",
        networkClient,
        proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-1" },
      }),
    )

    expect(seen.map((r) => r.url)).toEqual([
      GENERIC_UPSTREAM_URL,
      CHAT_UPSTREAM_URL,
      CHAT_UPSTREAM_URL,
    ])
    for (const r of seen) {
      expect(r.headers?.[DELTA_PROXY_KEY_HEADER]).toBeUndefined()
    }
  })

  it("fails fast with permanent ProviderError on non-Chat surfaceId", async () => {
    let called = false
    const networkClient = fakeNetworkClient(() => {
      called = true
      return proxyChatSse("never", "t")
    })

    let caught: unknown
    try {
      await drainAttempt(
        canonicalAttemptFn({
          auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
          messages,
          model: NON_CHAT_MODEL_ID,
          selectedProviderId: NON_CHAT_PROVIDER_ID,
          networkClient,
          proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-1" },
        }),
      )
    } catch (err) {
      caught = err
    }
    expect(called).toBe(false)
    expect(caught).toBeInstanceOf(ProviderError)
    expect((caught as ProviderError).errorClass).toBe("permanent")
  })

  it("refreshes OAuth on upstream 401 and NEVER refreshes on proxy 401", async () => {
    let refreshCount = 0
    const seenAuths: string[] = []
    const upstreamClient = fakeNetworkClient((req) => {
      const authHeader = req.headers?.Authorization ?? ""
      seenAuths.push(authHeader)
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      if (authHeader === "Bearer stale-tok") {
        return new NetworkResponse({
          status: 401,
          headers: {
            "content-type": "application/json",
            [DELTA_PROXY_RESPONSE_HEADER]: "1",
          },
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    error: {
                      code: "invalid_token",
                      type: "upstream_error",
                      message: "expired",
                      upstream_status: 401,
                    },
                  }),
                ),
              )
              c.close()
            },
          }),
          transport: { id: "fake" },
        })
      }
      return proxyChatSse("after-refresh", env.turn_id)
    })

    const res = await drainAttempt(
      canonicalAttemptFn({
        auth: {
          type: "provider",
          auth: {
            kind: "oauth",
            token: "stale-tok",
            refresh: async () => {
              refreshCount++
              return { token: "fresh-tok" }
            },
          },
        },
        messages,
        model: CHAT_MODEL_ID,
        selectedProviderId: CHAT_PROVIDER_ID,
        networkClient: upstreamClient,
        proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-ok" },
      }),
    )
    expect(res.text).toBe("after-refresh")
    expect(refreshCount).toBe(1)
    expect(seenAuths).toEqual(["Bearer stale-tok", "Bearer fresh-tok"])

    let proxyRefreshCount = 0
    const proxyRejectClient = fakeNetworkClient(
      () =>
        new NetworkResponse({
          status: 401,
          headers: { "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    error: {
                      code: "unauthorized",
                      message: "missing or invalid X-Delta-Proxy-Key",
                    },
                  }),
                ),
              )
              c.close()
            },
          }),
          transport: { id: "fake" },
        }),
    )

    let caught: unknown
    try {
      await drainAttempt(
        canonicalAttemptFn({
          auth: {
            type: "provider",
            auth: {
              kind: "oauth",
              token: "valid-tok",
              refresh: async () => {
                proxyRefreshCount++
                return { token: "never" }
              },
            },
          },
          messages,
          model: CHAT_MODEL_ID,
          selectedProviderId: CHAT_PROVIDER_ID,
          networkClient: proxyRejectClient,
          proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-bad" },
        }),
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DeltaProxyAuthError)
    expect(proxyRefreshCount).toBe(0)
  })

  // The second case is a known limit (A4): the token is really expired, but an
  // older proxy does not mark the reply, so nothing says that it is not the proxy key.
  for (const [name, contentType, body] of [
    ["an HTML 401 of a gateway in front of the proxy", "text/html", "<html>Sign in</html>"],
    [
      "a provider 401 that an older proxy does not mark",
      "application/json",
      JSON.stringify({ error: { code: "invalid_token", message: "token expired" } }),
    ],
  ] as const) {
    it(`does not refresh OAuth on ${name}`, async () => {
      let refreshCount = 0
      let requests = 0
      const networkClient = fakeNetworkClient(() => {
        requests++
        return new NetworkResponse({
          status: 401,
          headers: { "content-type": contentType },
          body: new Response(body).body,
          transport: { id: "fake" },
        })
      })
      const attempt = drainAttempt(
        canonicalAttemptFn({
          auth: {
            type: "provider",
            auth: {
              kind: "oauth",
              token: "valid-tok",
              refresh: async () => {
                refreshCount++
                return { token: "never" }
              },
            },
          },
          messages,
          model: CHAT_MODEL_ID,
          selectedProviderId: CHAT_PROVIDER_ID,
          networkClient,
          proxySpeedup: { endpoint: PROXY_ENDPOINT, key: "pk-ok" },
        }),
      )
      await expect(attempt).rejects.toBeInstanceOf(DeltaProxyAuthError)
      expect([requests, refreshCount]).toEqual([1, 0])
    })
  }

  /** A proxy reply with one chunk of text, no end mark, and an open socket. */
  function openReply(): { networkClient: NetworkClient; cancelled: () => boolean } {
    let cancelled = false
    const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "a" } }] })}\n\n`
    const networkClient = fakeNetworkClient(
      () =>
        new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: new ReadableStream<Uint8Array>({
            start: (c) => c.enqueue(enc.encode(chunk)),
            cancel: () => {
              cancelled = true
            },
          }),
          transport: { id: "fake" },
        }),
    )
    return { networkClient, cancelled: () => cancelled }
  }

  for (const how of ["stops reading", "aborts", "hits the watchdog limit"] as const) {
    it(`frees the conversation when the consumer ${how} in an open reply (A3)`, async () => {
      const { networkClient, cancelled } = openReply()
      const abort = new AbortController()
      const gen = canonicalAttemptFn({
        auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
        messages,
        model: CHAT_MODEL_ID,
        selectedProviderId: CHAT_PROVIDER_ID,
        networkClient,
        signal: abort.signal,
        ...(how === "hits the watchdog limit" ? { attemptHardTimeoutMs: 1 } : {}),
        proxySpeedup: { endpoint: PROXY_ENDPOINT },
      })
      expect((await gen.next()).value).toBe("a")
      const state = getDeltaSession(`native\0${transportSessionId()}`)
      expect(state?.inFlight).toBe(true)
      const pump = state?.pendingCommit
      if (how === "stops reading") await gen.return(undefined as never)
      if (how === "aborts") abort.abort()
      // With the watchdog, nobody reads or closes the generator any more.
      await pump
      expect(state?.inFlight).toBe(false)
      expect(cancelled()).toBe(true)
      await gen.return(undefined as never).catch(() => {})
    })
  }
})
