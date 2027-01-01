/**
 * Unit tests for `withDeltaProxyTransport` (`src/network/delta-proxy-transport.ts`).
 *
 * Covers URL rewriting, automatic/override `X-Delta-Upstream`, header
 * preservation and stripping, `pendingCommit` wait across fast turns, inline
 * 409/422 retries, proxy 401 vs upstream 401 separation, bypass guards, live
 * fork isolation, and `scopeKey` resets.
 *
 * @module network/delta-proxy-transport.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  clearDeltaSessions,
  DELTA_PROXY_KEY_HEADER,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_UPSTREAM_HEADER,
  type DeltaDone,
  type DeltaEnvelope,
  DeltaProxyAuthError,
  getDeltaSession,
  TURN_IN_FLIGHT_RETRY_MS,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { StatusBus } from "../bus/status.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { bindPrimaryStreamRequest } from "../llm/transport/canonical-send.ts"

import { NetworkClient } from "./client.ts"
import { isNonStreamSideProbeLabel, withDeltaProxyTransport } from "./delta-proxy-transport.ts"
import { type NetworkRequest, NetworkResponse, type NetworkTransport } from "./types.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text.length > 0) controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  let out = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  out += decoder.decode()
  return out
}

function makeClient(handler: (req: NetworkRequest) => NetworkResponse | Promise<NetworkResponse>): {
  client: NetworkClient
  seen: NetworkRequest[]
} {
  const seen: NetworkRequest[] = []
  const transport: NetworkTransport = {
    id: "fake",
    request: async (req) => {
      seen.push(req)
      return handler(req)
    },
  }
  return { client: new NetworkClient({ primary: transport }), seen }
}

function chatSse(text: string, done: DeltaDone): string {
  const chunk = JSON.stringify({
    id: "chatcmpl-test",
    choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
  })
  return `data: ${chunk}\n\ndata: [DONE]\n\ndata: ${JSON.stringify(done)}\n\n`
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): NetworkResponse {
  return new NetworkResponse({
    status,
    headers: { "content-type": "application/json", ...headers },
    body: streamOf(JSON.stringify(body)),
    transport: { id: "fake" },
  })
}

/** The state of the overlay for a session id. */
const nativeSession = (sessionId: string) => getDeltaSession(`native\0${sessionId}`)

afterEach(() => {
  clearDeltaSessions()
})

describe("isNonStreamSideProbeLabel: file uploads", () => {
  it("matches an upload label and no model request label", () => {
    for (const l of ["files.upload", "prov.files.upload", "Prov.Files.Upload"]) {
      expect(isNonStreamSideProbeLabel(l)).toBe(true)
    }
    for (const l of ["messages.send", "prov.responses", "myfiles.upload", "files.upload.x"]) {
      expect(isNonStreamSideProbeLabel(l)).toBe(false)
    }
  })

  for (const upload of ["files.upload", "prov.files.upload"]) {
    for (const outcome of ["ok", "http error", "transport error"]) {
      it(`${upload} (${outcome}) does not take the primary stream position`, async () => {
        const { client: base } = makeClient((r) => {
          if (r.label !== upload) {
            return new NetworkResponse({
              status: 200,
              headers: { "content-type": "text/event-stream" },
              body: streamOf("data: {}\n\n"),
              transport: { id: "fake" },
            })
          }
          if (outcome === "transport error") throw new Error("ECONNRESET")
          return jsonResponse(outcome === "ok" ? 200 : 500, {})
        })
        const handle = new StatusBus().create("Sending request")
        const log: string[] = []
        const { client, detach } = bindPrimaryStreamRequest(base, {
          statusHandle: handle,
          onRequest: (r) => log.push(r.label),
          onHeaders: () => log.push("headers"),
          onBodyChunk: () => log.push("chunk"),
        })
        const post = (label: string) =>
          client.request({ label, method: "POST", url: "https://up.example.com/v1", body: "{}" })
        await post(upload).then(
          (r) => r.text(),
          () => "",
        )
        expect(log).toEqual([])
        await (await post("llm.stream")).text()
        expect(log).toEqual(["llm.stream", "headers", "chunk"])
        detach()
        handle.clear()
      })
    }
  }
})

describe("withDeltaProxyTransport", () => {
  it("rewrites streaming chat POST, derives X-Delta-Upstream, preserves headers, strips content-encoding", async () => {
    const { client, seen } = makeClient((req) => {
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      return new NetworkResponse({
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "content-encoding": "gzip",
          "content-length": "999",
          [DELTA_PROXY_RESPONSE_HEADER]: "1",
        },
        body: streamOf(
          chatSse("hi", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "h1",
            prefix_len: 2,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const wrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com", key: "pk-secret" },
      sessionId: "sess-1",
      providerId: "native-prov",
    })

    const res = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://upstream.example.com/v1/chat/completions",
      headers: {
        Authorization: "Bearer oauth-tok",
        "x-session-affinity": "aff-1",
        "user-agent": "custom-ua/1.0",
        "x-org-id": "org-42",
        "X-Delta-Proxy-Key": "spoofed",
        "x-delta-upstream": "https://spoofed.invalid",
        "Content-Length": "123",
        "Content-Encoding": "gzip",
      },
      body: JSON.stringify({
        model: "chat-model",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe("https://proxy.example.com/v1/delta/chat/completions")
    const reqHeaders = seen[0]?.headers ?? {}
    expect(reqHeaders[DELTA_PROXY_KEY_HEADER]).toBe("pk-secret")
    expect(reqHeaders[DELTA_UPSTREAM_HEADER]).toBe(
      "https://upstream.example.com/v1/chat/completions",
    )
    expect(reqHeaders.Authorization).toBe("Bearer oauth-tok")
    expect(reqHeaders["x-session-affinity"]).toBe("aff-1")
    expect(reqHeaders["user-agent"]).toBe("custom-ua/1.0")
    expect(reqHeaders["x-org-id"]).toBe("org-42")
    expect(reqHeaders["Content-Length"]).toBeUndefined()
    expect(reqHeaders["Content-Encoding"]).toBeUndefined()
    expect(reqHeaders["content-type"]).toBe("application/json")

    expect(res.headers.get("content-encoding")).toBeNull()
    expect(res.headers.get("content-length")).toBeNull()
    const bodyText = await readText(res.body)
    expect(bodyText).toContain('"content":"hi"')
    expect(bodyText).not.toContain("delta.done")
  })

  it("honors explicit proxy.upstream override over input.url", async () => {
    const { client, seen } = makeClient((req) => {
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("ok", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "h1",
            prefix_len: 2,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const wrapped = withDeltaProxyTransport(client, {
      proxy: {
        endpoint: "https://proxy.example.com",
        upstream: "https://override.example.com/v1/chat/completions",
      },
      sessionId: "sess-override",
    })

    const res = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://default.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "chat-model",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    await readText(res.body)
    expect(seen[0]?.headers?.[DELTA_UPSTREAM_HEADER]).toBe(
      "https://override.example.com/v1/chat/completions",
    )
  })

  it("waits for Turn 1 pendingCommit before building Turn 2 so fast local tool calls still get a delta hit", async () => {
    let t1Controller!: ReadableStreamDefaultController<Uint8Array>
    const envelopes: DeltaEnvelope[] = []

    const { client } = makeClient((req) => {
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      envelopes.push(env)
      if (envelopes.length === 1) {
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: new ReadableStream<Uint8Array>({
            start(c) {
              t1Controller = c
              c.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "turn1" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
                ),
              )
            },
          }),
          transport: { id: "fake" },
        })
      }
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("turn2", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "h2",
            prefix_len: 4,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const wrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-fast-turn2",
      providerId: "native-prov",
    })

    const res1 = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "q1" }],
      }),
    })
    await readText(res1.body)

    // Turn 1 downstream finished at [DONE], while delta.done is still pending.
    const stateBeforeCommit = nativeSession("sess-fast-turn2")
    expect(stateBeforeCommit?.inFlight).toBe(true)
    expect(stateBeforeCommit?.replyComplete).toBe(true)

    const turn2Promise = wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          { role: "user", content: "q1" },
          { role: "assistant", content: "turn1" },
          { role: "user", content: "q2" },
        ],
      }),
    })

    // Deliver delayed Turn 1 delta.done now.
    t1Controller.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          type: "delta.done",
          turn_id: envelopes[0]?.turn_id,
          prefix_hash: "h1",
          prefix_len: 2,
        })}\n\n`,
      ),
    )
    t1Controller.close()

    const res2 = await turn2Promise
    await readText(res2.body)
    expect(envelopes).toHaveLength(2)
    expect(envelopes[1]?.prefix_len).toBe(2)
    expect(envelopes[1]?.prefix_hash).toBe("h1")
    expect(envelopes[1]?.messages).toHaveLength(1)
  })

  it("recovers inline on 409 turn_in_flight, then session_unknown, and on 422 media_missing", async () => {
    const sleeps: number[] = []
    const imgB64 = Buffer.from("img-payload").toString("base64")
    const imgUrl = `data:image/png;base64,${imgB64}`

    // Seed warm state via Turn 1 first.
    let call = 0
    const seenEnvelopes: DeltaEnvelope[] = []
    const { client } = makeClient((req) => {
      call++
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      seenEnvelopes.push(env)
      if (call === 1) {
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: streamOf(
            chatSse("a1", {
              type: "delta.done",
              turn_id: env.turn_id,
              prefix_hash: "h1",
              prefix_len: 2,
            }),
          ),
          transport: { id: "fake" },
        })
      }
      if (call === 2) {
        return jsonResponse(409, { error: { code: "turn_in_flight", message: "busy" } })
      }
      if (call === 3) {
        return jsonResponse(409, { error: { code: "session_unknown", message: "restarted" } })
      }
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("a2", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "h2",
            prefix_len: 4,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const wrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-retry",
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    const r1 = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "see" },
              { type: "image_url", image_url: { url: imgUrl } },
            ],
          },
        ],
      }),
    })
    await readText(r1.body)
    await nativeSession("sess-retry")?.pendingCommit

    const r2 = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "see" },
              { type: "image_url", image_url: { url: imgUrl } },
            ],
          },
          { role: "assistant", content: "a1" },
          { role: "user", content: "next" },
        ],
      }),
    })
    expect(await readText(r2.body)).toContain("a2")
    expect(sleeps).toEqual([TURN_IN_FLIGHT_RETRY_MS])
    // Attempt 0 (call 2) and attempt 1 (call 3) sent delta prefix_len=2; attempt 2 (call 4) reset to full prefix_len=0.
    expect(seenEnvelopes[1]?.prefix_len).toBe(2)
    expect(seenEnvelopes[2]?.prefix_len).toBe(2)
    expect(seenEnvelopes[3]?.prefix_len).toBe(0)

    // Verify 422 media_missing: attempt 0 keeps prefix & resends tail media; attempt 1 falls back to full resend.
    let mCall = 0
    const mEnvelopes: DeltaEnvelope[] = []
    const { client: mClient } = makeClient((req) => {
      mCall++
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      mEnvelopes.push(env)
      if (mCall === 1) {
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: streamOf(
            chatSse("ok", {
              type: "delta.done",
              turn_id: env.turn_id,
              prefix_hash: "hm1",
              prefix_len: 2,
            }),
          ),
          transport: { id: "fake" },
        })
      }
      if (mCall === 2 || mCall === 3) {
        return jsonResponse(422, { error: { code: "media_missing", message: "evicted" } })
      }
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("recovered", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "hm2",
            prefix_len: 4,
          }),
        ),
        transport: { id: "fake" },
      })
    })
    const mWrapped = withDeltaProxyTransport(mClient, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-422",
    })
    const mr1 = await mWrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: imgUrl } }],
          },
        ],
      }),
    })
    await readText(mr1.body)
    await nativeSession("sess-422")?.pendingCommit

    const mr2 = await mWrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          { role: "user", content: [{ type: "image_url", image_url: { url: imgUrl } }] },
          { role: "assistant", content: "ok" },
          { role: "user", content: [{ type: "image_url", image_url: { url: imgUrl } }] },
        ],
      }),
    })
    expect(await readText(mr2.body)).toContain("recovered")
    // Call 2 (attempt 0): delta with deduped empty media.
    expect(mEnvelopes[1]?.prefix_len).toBe(2)
    expect(mEnvelopes[1]?.media).toHaveLength(0)
    // Call 3 (attempt 1): keeps prefix_len=2 and re-uploads tail media.
    expect(mEnvelopes[2]?.prefix_len).toBe(2)
    expect(mEnvelopes[2]?.media).toHaveLength(1)
    // Call 4 (attempt 2): resets to full resend with prefix_len=0 and uploads media.
    expect(mEnvelopes[3]?.prefix_len).toBe(0)
    expect(mEnvelopes[3]?.media).toHaveLength(1)
  })

  it("throws DeltaProxyAuthError on proxy 401 and returns 401 response on upstream 401 preserving prefix", async () => {
    let call = 0
    const { client } = makeClient((req) => {
      call++
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      if (call === 1) {
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: streamOf(
            chatSse("ok", {
              type: "delta.done",
              turn_id: env.turn_id,
              prefix_hash: "h-keep",
              prefix_len: 2,
            }),
          ),
          transport: { id: "fake" },
        })
      }
      if (call === 2) {
        return jsonResponse(401, {
          error: { code: "unauthorized", message: "missing or invalid X-Delta-Proxy-Key" },
        })
      }
      return jsonResponse(
        401,
        {
          error: {
            code: "invalid_token",
            type: "upstream_error",
            message: "token expired",
            upstream_status: 401,
          },
        },
        { [DELTA_PROXY_RESPONSE_HEADER]: "1" },
      )
    })

    const wrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com", key: "bad" },
      sessionId: "sess-auth",
      providerId: "native-prov",
    })

    const r1 = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    await readText(r1.body)
    await nativeSession("sess-auth")?.pendingCommit

    let caught: unknown
    try {
      await wrapped.request({
        label: "native.chat",
        method: "POST",
        url: "https://up.example.com/v1/chat/completions",
        body: JSON.stringify({
          model: "m",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DeltaProxyAuthError)
    expect((caught as DeltaProxyAuthError).skipAuthRefresh).toBe(true)
    expect((caught as DeltaProxyAuthError).errorClass).toBe("permanent")
    expect(nativeSession("sess-auth")?.inFlight).toBe(false)
    expect(nativeSession("sess-auth")?.serverPrefixHash).toBe("h-keep")

    const upstream401 = await wrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    expect(upstream401.status).toBe(401)
    expect(await upstream401.text()).toContain("token expired")
    expect(nativeSession("sess-auth")?.inFlight).toBe(false)
    expect(nativeSession("sess-auth")?.serverPrefixHash).toBe("h-keep")
  })

  it("bypasses GET, side-probe labels, binary/non-chat payloads, and stream:false", async () => {
    const diagEvents: LogEvent[] = []
    const diagnostics = createDiagnostics({ emit: (e) => diagEvents.push(e) }, { sessionId: "s" })
    const { client, seen } = makeClient(() => jsonResponse(200, { ok: true }))
    const wrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com", key: "pk" },
      sessionId: "sess-bypass",
      diagnostics,
    })

    const cases: Array<Parameters<NetworkClient["request"]>[0]> = [
      { label: "prov.models", method: "GET", url: "https://up.example.com/v1/models" },
      {
        label: "prov.billing",
        method: "POST",
        url: "https://up.example.com/billing",
        body: JSON.stringify({ model: "m", stream: true, messages: [] }),
      },
      {
        label: "prov.oauth.refresh",
        method: "POST",
        url: "https://up.example.com/oauth/token",
        body: JSON.stringify({ model: "m", stream: true, messages: [] }),
      },
      {
        label: "prov.quota.probe",
        method: "POST",
        url: "https://up.example.com/quota",
        body: JSON.stringify({ model: "m", stream: true, messages: [] }),
      },
      ...["files.upload", "prov.files.upload"].map((label) => ({
        label,
        method: "POST" as const,
        url: "https://up.example.com/v1/files",
        body: JSON.stringify({ model: "m", stream: true, messages: [] }),
      })),
      {
        label: "prov.binary",
        method: "POST",
        url: "https://up.example.com/v1/chat",
        body: new Uint8Array([1, 2, 3]),
      },
      {
        label: "prov.responses",
        method: "POST",
        url: "https://up.example.com/v1/responses",
        body: JSON.stringify({ model: "m", stream: true, input: [] }),
      },
      {
        label: "prov.nonstream",
        method: "POST",
        url: "https://up.example.com/v1/chat/completions",
        body: JSON.stringify({
          model: "m",
          stream: false,
          messages: [{ role: "user", content: "x" }],
        }),
      },
    ]

    for (const req of cases) {
      const res = await wrapped.request(req)
      await res.text()
    }

    expect(seen).toHaveLength(cases.length)
    for (const s of seen) {
      expect(s.url).not.toContain("proxy.example.com")
      expect(s.headers?.[DELTA_PROXY_KEY_HEADER]).toBeUndefined()
    }
    expect(diagEvents.some((e) => e.source === "delta-proxy.bypass-non-stream")).toBe(true)
  })

  it("runs live forks with :fork:<turnId> and forceFull without blocking on Turn 1 or mutating live state", async () => {
    let t1Controller!: ReadableStreamDefaultController<Uint8Array>
    const seenEnvelopes: DeltaEnvelope[] = []

    const { client } = makeClient((req) => {
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      seenEnvelopes.push(env)
      if (seenEnvelopes.length === 1) {
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
          body: new ReadableStream<Uint8Array>({
            start(c) {
              t1Controller = c
            },
          }),
          transport: { id: "fake" },
        })
      }
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("fork-reply", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: "h-fork",
            prefix_len: 2,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const mainWrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-fork",
      providerId: "native-prov",
    })
    const forkWrapped = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-fork",
      providerId: "native-prov",
      isFork: true,
    })

    const mainRes = await mainWrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "main" }],
      }),
    })

    // Fork runs while main Turn 1 is actively streaming (inFlight=true, replyComplete=false).
    const forkRes = await forkWrapped.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "fork" }],
      }),
    })
    expect(await readText(forkRes.body)).toContain("fork-reply")
    expect(seenEnvelopes[1]?.session_id).toStartWith("sess-fork:fork:")
    expect(seenEnvelopes[1]?.prefix_len).toBe(0)
    // Main session state is still in-flight and untouched by the fork's delta.done.
    expect(nativeSession("sess-fork")?.inFlight).toBe(true)
    expect(nativeSession("sess-fork")?.serverPrefixHash).toBe("")

    t1Controller.enqueue(
      encoder.encode(
        chatSse("main-reply", {
          type: "delta.done",
          turn_id: seenEnvelopes[0]?.turn_id ?? "",
          prefix_hash: "h-main",
          prefix_len: 2,
        }),
      ),
    )
    t1Controller.close()
    await readText(mainRes.body)
    await nativeSession("sess-fork")?.pendingCommit
    expect(nativeSession("sess-fork")?.serverPrefixHash).toBe("h-main")
  })

  it("resets prefix cleanly when scopeKey (providerId or upstream URL) changes", async () => {
    const envelopes: DeltaEnvelope[] = []
    const { client } = makeClient((req) => {
      const env = JSON.parse(String(req.body)) as DeltaEnvelope
      envelopes.push(env)
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream", [DELTA_PROXY_RESPONSE_HEADER]: "1" },
        body: streamOf(
          chatSse("ok", {
            type: "delta.done",
            turn_id: env.turn_id,
            prefix_hash: `h-${envelopes.length}`,
            prefix_len: 2,
          }),
        ),
        transport: { id: "fake" },
      })
    })

    const w1 = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-scope",
      providerId: "prov-a",
    })
    const r1 = await w1.request({
      label: "a.chat",
      method: "POST",
      url: "https://a.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    })
    await readText(r1.body)
    await nativeSession("sess-scope")?.pendingCommit

    const w2 = withDeltaProxyTransport(client, {
      proxy: { endpoint: "https://proxy.example.com" },
      sessionId: "sess-scope",
      providerId: "prov-b",
    })
    const r2 = await w2.request({
      label: "b.chat",
      method: "POST",
      url: "https://b.example.com/v1/chat/completions",
      body: JSON.stringify({
        model: "m",
        stream: true,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "next" },
        ],
      }),
    })
    await readText(r2.body)
    await nativeSession("sess-scope")?.pendingCommit

    expect(envelopes[1]?.prefix_len).toBe(0)
    expect(envelopes[1]?.messages).toHaveLength(3)
    expect(nativeSession("sess-scope")?.scopeKey).toStartWith(
      "prov-b\0https://b.example.com/v1/chat/completions\0m\0",
    )
  })
})
