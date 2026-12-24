/**
 * Target isolation tests for `withDeltaProxyTransport`: which upstream gets a
 * credential, and which conversation state a request can use.
 *
 * {@link FakeProxy} keeps one history for each tenant (upstream URL +
 * `Authorization`) and session id, as `minimal-agent-delta-proxy` does. A
 * request that names a prefix of a different tenant gets a real 409.
 *
 * @module network/delta-proxy-transport.scope.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  buildDeltaEnvelope,
  clearDeltaSessions,
  commitDeltaTurn,
  createEmptyDeltaSessionState,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_UPSTREAM_HEADER,
  type DeltaChatRequestBody,
  type DeltaDone,
  type DeltaEnvelope,
  DeltaProxyAuthError,
  getDeltaSession,
  type ProxySpeedupConfig,
  setDeltaSession,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"

import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"

import { NetworkClient } from "./client.ts"
import { withDeltaProxyTransport } from "./delta-proxy-transport.ts"
import { type NetworkRequest, NetworkResponse } from "./types.ts"

const ENDPOINT = "https://proxy.example.com"
const URL_A = "https://a.example.com/v1/chat/completions"
const URL_B = "https://b.example.com/v1/chat/completions"

type Msg = Record<string, unknown>

const USER_1: Msg = { role: "user", content: "q1" }
const USER_2: Msg = { role: "user", content: "q2" }
const USER_3: Msg = { role: "user", content: "q3" }
const REPLY: Msg = { role: "assistant", content: "ok" }
const TURN_1 = [USER_1]
const TURN_2 = [USER_1, REPLY, USER_2]
const TURN_3 = [...TURN_2, REPLY, USER_3]

const frame = (value: unknown): string =>
  `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`

function respond(status: number, body: string, headers: Record<string, string> = {}) {
  return new NetworkResponse({
    status,
    headers,
    body: new Response(body).body,
    transport: { id: "fake" },
  })
}

const errorReply = (status: number, error: unknown, headers: Record<string, string> = {}) =>
  respond(status, JSON.stringify({ error }), { "content-type": "application/json", ...headers })

interface SeenRequest {
  upstream: string | undefined
  auth: string | undefined
  env: DeltaEnvelope
  status: number
  /** The messages that the provider gets: the stored prefix and the tail. */
  forwarded: Msg[]
}

/** A proxy with the tenant rule of the real one. */
class FakeProxy {
  readonly seen: SeenRequest[] = []
  readonly stored = new Map<string, { hash: string; messages: Msg[] }>()
  /** Bearer values that the provider rejects. */
  readonly expired = new Set<string>()
  private turns = 0

  readonly client = new NetworkClient({
    primary: { id: "fake", request: async (req) => this.handle(req) },
  })

  handle(req: NetworkRequest): NetworkResponse {
    const env = JSON.parse(String(req.body)) as DeltaEnvelope
    const upstream = req.headers?.[DELTA_UPSTREAM_HEADER]
    const auth = req.headers?.authorization
    const entry: SeenRequest = { upstream, auth, env, status: 200, forwarded: [] }
    this.seen.push(entry)
    const conflict = (code: string): NetworkResponse => {
      entry.status = 409
      return errorReply(409, { code, type: "delta_conflict" })
    }

    const key = JSON.stringify([upstream, auth, env.session_id])
    const prior = this.stored.get(key)
    if (env.prefix_len > 0) {
      if (!prior) return conflict("session_unknown")
      if (prior.hash !== env.prefix_hash || prior.messages.length !== env.prefix_len) {
        return conflict("prefix_mismatch")
      }
    }
    const prefix = env.prefix_len > 0 ? (prior?.messages ?? []) : []
    entry.forwarded = [...prefix, ...(env.messages as Msg[])]
    if (auth !== undefined && this.expired.has(auth)) {
      entry.status = 401
      return errorReply(
        401,
        { code: "invalid_token", type: "upstream_error", message: "expired", upstream_status: 401 },
        { [DELTA_PROXY_RESPONSE_HEADER]: "1" },
      )
    }

    const hash = `h${++this.turns}`
    const reasoning = `reasoning of ${env.model}`
    const messages = [...entry.forwarded, { ...REPLY, reasoning_content: reasoning }]
    this.stored.set(key, { hash, messages })
    return respond(
      200,
      frame({
        choices: [
          { delta: { content: "ok", reasoning_content: reasoning }, finish_reason: "stop" },
        ],
      }) +
        frame("[DONE]") +
        frame({
          type: "delta.done",
          turn_id: env.turn_id,
          prefix_hash: hash,
          prefix_len: messages.length,
        }),
      { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
    )
  }

  last(): SeenRequest {
    const entry = this.seen.at(-1)
    if (!entry) throw new Error("no request")
    return entry
  }
}

interface Turn {
  sid?: string
  provider?: string
  url?: string
  auth?: string
  model?: string
  messages: Msg[]
  proxy?: Partial<ProxySpeedupConfig>
  headers?: Record<string, string>
}

/** One native turn through the overlay. */
async function native(client: NetworkClient, t: Turn): Promise<NetworkResponse> {
  const wrapped = withDeltaProxyTransport(client, {
    proxy: { endpoint: ENDPOINT, ...t.proxy },
    sessionId: t.sid ?? "s",
    providerId: t.provider ?? "prov-a",
  })
  return wrapped.request({
    label: "native.chat",
    method: "POST",
    url: t.url ?? URL_A,
    headers: { authorization: t.auth ?? "Bearer a", ...t.headers },
    body: JSON.stringify({ model: t.model ?? "m", stream: true, messages: t.messages }),
  })
}

async function nativeText(client: NetworkClient, t: Turn): Promise<string> {
  return (await native(client, t)).text()
}

/** One generic turn: the same calls on the store as the generic codec makes. */
async function generic(proxy: FakeProxy, sid: string, messages: Msg[]): Promise<DeltaEnvelope> {
  const existing = getDeltaSession(sid)
  const isFork = existing?.inFlight === true
  const state = isFork ? undefined : (existing ?? createEmptyDeltaSessionState())
  if (state) {
    setDeltaSession(sid, state)
    state.inFlight = true
  }
  const env = buildDeltaEnvelope(
    { model: "g", stream: true, messages } as unknown as DeltaChatRequestBody,
    isFork ? `${sid}:fork:t` : sid,
    "t",
    state,
  )
  const res = proxy.handle({
    id: "g",
    label: "generic.chat",
    method: "POST",
    url: ENDPOINT,
    headers: { authorization: "Bearer b", [DELTA_UPSTREAM_HEADER]: URL_B },
    body: JSON.stringify(env),
  })
  const doneLine = (await res.text()).split("\n").find((l) => l.includes('"delta.done"'))
  if (!isFork && doneLine) {
    commitDeltaTurn(sid, messages, JSON.parse(doneLine.slice(5)) as DeltaDone, {
      matchedPrefixLen: env.prefix_len,
      expectedAssistantText: "ok",
      expectedToolCalls: [],
    })
  }
  return env
}

async function caughtFrom(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (err) {
    return err
  }
  return undefined
}

afterEach(() => {
  clearDeltaSessions()
})

describe("upstream of a request (F1, F2)", () => {
  const bound = { upstream: "https://gateway-a.example.com/v1", upstreamProviderId: "prov-a" }

  it("uses the override only for the provider that it is bound to", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, { messages: TURN_1, proxy: bound })
    await nativeText(proxy.client, {
      provider: "prov-b",
      url: URL_B,
      auth: "Bearer b",
      messages: TURN_1,
      proxy: bound,
    })
    await nativeText(proxy.client, { messages: TURN_1, proxy: bound })
    expect(proxy.seen.map((r) => [r.auth, r.upstream])).toEqual([
      ["Bearer a", bound.upstream],
      ["Bearer b", URL_B],
      ["Bearer a", bound.upstream],
    ])
  })

  for (const upstream of ["", "   "]) {
    it(`treats the override ${JSON.stringify(upstream)} as no value`, async () => {
      const proxy = new FakeProxy()
      await nativeText(proxy.client, { messages: TURN_1, proxy: { upstream } })
      expect(proxy.last().upstream).toBe(URL_A)
    })
  }

  for (const [name, over] of [
    ["an empty request URL", { url: "" }],
    ["a relative request URL", { url: "/v1/chat/completions" }],
    ["an override that is not a URL", { proxy: { upstream: "user:pw-secret@a.example.com" } }],
  ] as const) {
    it(`stops with a permanent error and sends nothing for ${name}`, async () => {
      const proxy = new FakeProxy()
      const err = await caughtFrom(() => native(proxy.client, { messages: TURN_1, ...over }))
      expect(err).toMatchObject({ errorClass: "permanent", code: "delta_proxy.no_upstream" })
      expect(String(err)).not.toContain("pw-secret")
      expect(proxy.seen).toHaveLength(0)
      // The failed send holds no lock: the next one is a normal turn.
      await nativeText(proxy.client, { messages: TURN_1 })
      expect(proxy.last().env.session_id).toBe("s")
    })
  }
})

describe("endpoint of the proxy (A1, A2)", () => {
  for (const [name, endpoint] of [
    ["plain http to a remote host", "http://proxy.example.com/?key=pw-secret"],
    ["a scheme that is not http(s)", "ftp://proxy.example.com/?key=pw-secret"],
    ["a value that is not a URL", "pw-secret"],
    ["an empty value", " "],
  ] as const) {
    it(`stops with a permanent error and sends nothing for ${name}`, async () => {
      const proxy = new FakeProxy()
      const err = await caughtFrom(() =>
        native(proxy.client, { messages: TURN_1, proxy: { endpoint } }),
      )
      expect(err).toBeInstanceOf(ProviderError)
      expect(err).toMatchObject({
        errorClass: "permanent",
        opts: { retryable: false },
        code: "delta_proxy.bad_endpoint",
        providerId: "prov-a",
      })
      expect(`${String(err)} ${(err as ProviderError).hint}`).not.toContain("pw-secret")
      expect(proxy.seen).toHaveLength(0)
      // The failed send holds no lock: the next one is a normal turn.
      await nativeText(proxy.client, { messages: TURN_1 })
      expect(proxy.last().env.session_id).toBe("s")
    })
  }

  it("sends to a proxy with plain http on a loopback host", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, {
      messages: TURN_1,
      proxy: { endpoint: "http://127.0.0.1:8080" },
    })
    expect(proxy.seen).toHaveLength(1)
  })
})

describe("conversation state of a target (F3, F7)", () => {
  it("still sends a delta when the target does not change", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, { messages: TURN_1 })
    await nativeText(proxy.client, { messages: TURN_2 })
    expect(proxy.seen.map((r) => [r.status, r.env.prefix_len])).toEqual([
      [200, 0],
      [200, 2],
    ])
  })

  it("never sends the reasoning of model A to model B", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, { model: "A", messages: TURN_1 })
    await nativeText(proxy.client, { model: "B", messages: TURN_2 })
    expect(proxy.last().env.prefix_len).toBe(0)
    expect(JSON.stringify(proxy.last().forwarded)).not.toContain("reasoning of A")
  })

  for (const [name, change] of [
    ["credential", { auth: "Bearer a2" }],
    ["organization header", { headers: { "X-Org-Id": "org-2" } }],
    ["API key header", { headers: { "X-Api-Key": "key-2" } }],
    ["cf-aig-authorization header", { headers: { "cf-aig-authorization": "k" } }],
    ["Helicone-Auth header", { headers: { "Helicone-Auth": "k" } }],
    ["Ocp-Apim-Subscription-Key header", { headers: { "Ocp-Apim-Subscription-Key": "k" } }],
    ["x-litellm-api-key header", { headers: { "x-litellm-api-key": "k" } }],
    ["x-portkey-api-key header", { headers: { "x-portkey-api-key": "k" } }],
  ] as const) {
    it(`sends the full history with no 409 after a change of the ${name}`, async () => {
      const proxy = new FakeProxy()
      await nativeText(proxy.client, { messages: TURN_1 })
      await nativeText(proxy.client, { messages: TURN_2, ...change })
      expect(proxy.seen.map((r) => [r.status, r.env.prefix_len])).toEqual([
        [200, 0],
        [200, 0],
      ])
    })
  }

  it("sends the full history one time after an OAuth refresh in the middle of a session", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, { auth: "Bearer old", messages: TURN_1 })
    proxy.expired.add("Bearer old")
    const rejected = await native(proxy.client, { auth: "Bearer old", messages: TURN_2 })
    expect(rejected.status).toBe(401)
    await nativeText(proxy.client, { auth: "Bearer new", messages: TURN_2 })
    expect(proxy.seen.map((r) => [r.status, r.env.prefix_len])).toEqual([
      [200, 0],
      [401, 2],
      [200, 0],
    ])
    await nativeText(proxy.client, { auth: "Bearer new", messages: TURN_3 })
    expect(proxy.last().env.prefix_len).toBe(4)
  })

  it("keeps no credential and no URL secret in the state", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, {
      auth: "Bearer top-secret",
      url: `${URL_A}?key=url-secret`,
      messages: TURN_1,
    })
    const state = getDeltaSession("native\0s")
    expect(state?.scopeKey).toBeString()
    expect(JSON.stringify(state)).not.toContain("secret")
  })
})

describe("native and generic turns with one session id (F5)", () => {
  it("generic, then native: the native turn does not use the generic prefix", async () => {
    const proxy = new FakeProxy()
    await generic(proxy, "s", TURN_1)
    await nativeText(proxy.client, { messages: TURN_2 })
    expect(proxy.seen.map((r) => [r.status, r.env.prefix_len])).toEqual([
      [200, 0],
      [200, 0],
    ])
    expect(proxy.last().env.session_id).toBe("s")
  })

  it("native A, generic B, native A: no turn uses the hash of the other one", async () => {
    const proxy = new FakeProxy()
    await nativeText(proxy.client, { messages: TURN_1 })
    const turn2 = await generic(proxy, "s", TURN_2)
    expect(turn2.prefix_len).toBe(0)
    await nativeText(proxy.client, { messages: TURN_3 })
    expect(proxy.seen.map((r) => r.status)).toEqual([200, 200, 200])
    const hashOfB = getDeltaSession("s")?.serverPrefixHash
    expect(hashOfB).toBe("h2")
    expect(proxy.last().env.prefix_hash).not.toBe(hashOfB)
    // The prefix of A itself is still valid.
    expect(proxy.last().env).toMatchObject({ prefix_len: 2, prefix_hash: "h1" })
  })

  /** A native reply that ends at `[DONE]` with the socket open. */
  function openReply() {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        const sse =
          frame({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) +
          frame("[DONE]")
        c.enqueue(new TextEncoder().encode(sse))
      },
    })
    const response = new NetworkResponse({
      status: 200,
      headers: { [DELTA_PROXY_RESPONSE_HEADER]: "1" },
      body,
      transport: { id: "fake" },
    })
    const client = new NetworkClient({ primary: { id: "fake", request: async () => response } })
    return { client, close: () => controller.close() }
  }

  it("a generic turn that starts while the native delta.done is open is not a fork", async () => {
    const reply = openReply()
    await nativeText(reply.client, { messages: TURN_1 })
    const env = await generic(new FakeProxy(), "s", TURN_2)
    reply.close()
    expect(env.session_id).toBe("s")
    expect(getDeltaSession("s")?.serverPrefixLen).toBe(4)
  })

  it("a native turn with no delta.done does not make the generic wait short", async () => {
    const reply = openReply()
    const grace = new AbortController()
    const wrapped = withDeltaProxyTransport(reply.client, {
      proxy: { endpoint: ENDPOINT },
      sessionId: "s",
      providerId: "prov-a",
      sseTimeout: () => grace.signal,
    })
    const res = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: URL_A,
      body: JSON.stringify({ model: "m", stream: true, messages: TURN_1 }),
    })
    await res.text()
    const pending = (getDeltaSession("native\0s") ?? getDeltaSession("s"))?.pendingCommit
    grace.abort()
    await pending
    // The generic codec reads this field to select its wait.
    expect(getDeltaSession("s")?.noDeltaDone).not.toBe(true)
    expect(getDeltaSession("native\0s")?.noDeltaDone).toBe(true)
  })
})

describe("replies of the proxy (F4, conflicts)", () => {
  const replyWith = (make: () => NetworkResponse) =>
    new NetworkClient({ primary: { id: "fake", request: async () => make() } })

  for (const [name, make] of [
    ["HTML", () => respond(401, "<html>Sign in</html>", { "content-type": "text/html" })],
    ["an empty body", () => respond(401, "")],
    ["JSON of a gateway", () => errorReply(401, { code: "access_denied", message: "no" })],
  ] as const) {
    it(`a 401 with ${name} and no proxy mark cannot start an OAuth refresh`, async () => {
      const err = await caughtFrom(() => native(replyWith(make), { messages: TURN_1 }))
      expect(err).toBeInstanceOf(DeltaProxyAuthError)
      expect(err).toMatchObject({ skipAuthRefresh: true, errorClass: "permanent" })
    })
  }

  for (const [name, make] of [
    ["the header", () => respond(401, "x", { [DELTA_PROXY_RESPONSE_HEADER]: "1" })],
    ["the error type", () => errorReply(401, { code: "bad", type: "upstream_error" })],
    ["the upstream status", () => errorReply(401, { code: "bad", upstream_status: 401 })],
  ] as const) {
    it(`a 401 that the proxy marks with ${name} goes to the adapter`, async () => {
      expect((await native(replyWith(make), { messages: TURN_1 })).status).toBe(401)
    })
  }

  it("writes a debug line when a second 409 turn_in_flight goes to the adapter", async () => {
    const events: LogEvent[] = []
    const diagnostics = createDiagnostics({ emit: (e) => events.push(e) }, { sessionId: "s" })
    const busy = () => events.filter((e) => e.source === "delta-proxy.turn-in-flight")
    const linesAtSleep: number[] = []
    const send = (client: NetworkClient) =>
      withDeltaProxyTransport(client, {
        proxy: { endpoint: ENDPOINT },
        sessionId: "s",
        providerId: "prov-a",
        diagnostics,
        sleep: async () => {
          linesAtSleep.push(busy().length)
        },
      }).request({
        label: "native.chat",
        method: "POST",
        url: URL_A,
        body: JSON.stringify({ model: "m", stream: true, messages: TURN_1 }),
      })
    const res = await send(replyWith(() => errorReply(409, { code: "turn_in_flight" })))
    expect(res.status).toBe(409)
    // The first 409 has one normal retry and no line.
    expect(linesAtSleep).toEqual([0])
    expect(busy()).toHaveLength(1)
    expect(busy()[0]?.message).toContain("native.chat")
  })

  for (const [code, damage] of [
    ["session_unknown", (p: FakeProxy) => p.stored.clear()],
    [
      "prefix_mismatch",
      (p: FakeProxy) => {
        for (const entry of p.stored.values()) entry.hash = "other"
      },
    ],
  ] as const) {
    it(`recovers from a 409 ${code} with one full resend`, async () => {
      const proxy = new FakeProxy()
      const codes: string[] = []
      const client = new NetworkClient({
        primary: {
          id: "fake",
          request: async (req) => {
            const res = proxy.handle(req)
            if (res.status !== 409) return res
            const text = await res.text()
            codes.push((JSON.parse(text) as { error: { code: string } }).error.code)
            return respond(409, text)
          },
        },
      })
      await nativeText(client, { messages: TURN_1 })
      damage(proxy)
      expect(await nativeText(client, { messages: TURN_2 })).toContain('"content":"ok"')
      expect(codes).toEqual([code])
      expect(proxy.seen.map((r) => [r.status, r.env.prefix_len])).toEqual([
        [200, 0],
        [409, 2],
        [200, 0],
      ])
      expect(proxy.last().forwarded).toHaveLength(3)
    })
  }
})
