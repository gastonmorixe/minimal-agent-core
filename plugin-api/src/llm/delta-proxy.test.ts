/**
 * Unit tests for `@minimal-agent/core/plugin-api/llm/delta-proxy`.
 *
 * Covers endpoint normalization, header building/stripping/redaction, proxy
 * vs upstream 401 classification, envelope fingerprinting/media/checkpoints,
 * and decoupled SSE stream splitting.
 *
 * @module llm/delta-proxy.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  buildDeltaEnvelope,
  clearDeltaSessions,
  commitDeltaTurn,
  conflictCode,
  createEmptyDeltaSessionState,
  DELTA_COMPATIBLE_SURFACE_ID,
  DELTA_DEFAULT_PATH,
  DELTA_PROXY_KEY_HEADER,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_SURFACE_ID,
  DELTA_UPSTREAM_HEADER,
  type DeltaChatRequestBody,
  type DeltaDone,
  DeltaProxyAuthError,
  deltaFrameError,
  deltaProxyHeaders,
  getDeltaSession,
  inspectProxyAuthError,
  isDeltaConflict,
  isRetryableDeltaConflict,
  markDeltaDirty,
  normalizeDeltaEndpoint,
  redactDeltaProxyHeaders,
  redactDeltaUpstreamUrl,
  resetDeltaSession,
  setDeltaSession,
  splitDeltaSseStream,
  stripDeltaHeaders,
  TERMINAL_LESS_TAG,
} from "./delta-proxy.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function streamFromChunks(chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk)
      }
      controller.close()
    },
  })
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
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

async function gzipBytes(text: string): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip")
  const writer = cs.writable.getWriter()
  await writer.write(encoder.encode(text))
  await writer.close()
  const parts: Uint8Array[] = []
  const reader = cs.readable.getReader()
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    total += value.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

afterEach(() => {
  clearDeltaSessions()
})

describe("delta-proxy headers and endpoint normalization", () => {
  it("exports expected wire constants", () => {
    expect(DELTA_COMPATIBLE_SURFACE_ID).toBe("openai-chat-completions")
    expect(DELTA_SURFACE_ID).toBe("openai-chat-delta")
    expect(DELTA_DEFAULT_PATH).toBe("/v1/delta/chat/completions")
    expect(DELTA_PROXY_KEY_HEADER).toBe("X-Delta-Proxy-Key")
    expect(DELTA_UPSTREAM_HEADER).toBe("X-Delta-Upstream")
    expect(DELTA_PROXY_RESPONSE_HEADER).toBe("x-delta-proxy")
  })

  it("normalizes bare host, trailing slash, path prefix, and already-normalized paths", () => {
    expect(normalizeDeltaEndpoint("https://proxy.example.com")).toBe(
      "https://proxy.example.com/v1/delta/chat/completions",
    )
    expect(normalizeDeltaEndpoint("  https://proxy.example.com///  ")).toBe(
      "https://proxy.example.com/v1/delta/chat/completions",
    )
    expect(normalizeDeltaEndpoint("https://proxy.example.com/prefix/")).toBe(
      "https://proxy.example.com/prefix/v1/delta/chat/completions",
    )
    expect(normalizeDeltaEndpoint("https://proxy.example.com/v1/delta/chat/completions")).toBe(
      "https://proxy.example.com/v1/delta/chat/completions",
    )
    expect(normalizeDeltaEndpoint("http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787/v1/delta/chat/completions",
    )
  })

  it("rejects empty, malformed, and non-http(s) endpoint URLs", () => {
    expect(() => normalizeDeltaEndpoint("")).toThrow(/empty/i)
    expect(() => normalizeDeltaEndpoint("   ")).toThrow(/empty/i)
    expect(() => normalizeDeltaEndpoint("not-a-url")).toThrow(/invalid/i)
    expect(() => normalizeDeltaEndpoint("ftp://proxy.example.com")).toThrow(/http:\/\/ or https:\/\//)
  })

  it("permits plain http only for a loopback host", () => {
    for (const [host, normal] of [
      ["localhost:8080", "localhost:8080"],
      ["LOCALHOST", "localhost"],
      ["proxy.localhost", "proxy.localhost"],
      ["a.b.localhost:9", "a.b.localhost:9"],
      ["127.0.0.1:8080", "127.0.0.1:8080"],
      ["127.255.0.9", "127.255.0.9"],
      ["127.1", "127.0.0.1"],
      ["0x7f.1", "127.0.0.1"],
      ["2130706433", "127.0.0.1"],
      ["[::1]:8080", "[::1]:8080"],
      ["[0:0:0:0:0:0:0:1]", "[::1]"],
    ]) {
      expect(normalizeDeltaEndpoint(`http://${host}`)).toBe(`http://${normal}${DELTA_DEFAULT_PATH}`)
    }
  })

  for (const host of [
    "proxy.example.com",
    "localhost.example.com",
    "localhostx",
    "notlocalhost",
    "127.0.0.1.example.com",
    "127.example.com",
    "0.0.0.0",
    "128.0.0.1",
    "10.0.0.2",
    "192.168.1.5",
    "100.64.0.1",
    "169.254.1.1",
    "[::]",
    "[::2]",
    "[2001:db8::1]",
    "[::ffff:127.0.0.1]",
    "[::127.0.0.1]",
  ]) {
    it(`refuses plain http for ${host} and permits https`, () => {
      expect(() => normalizeDeltaEndpoint(`http://${host}`)).toThrow(/must use https/)
      expect(normalizeDeltaEndpoint(`https://${host}`)).toStartWith("https://")
    })
  }

  it("tells what to use in place of plain http, and shows no part of the URL", () => {
    for (const endpoint of [
      "http://proxy.example.com/path-secret?key=pw-secret#frag-secret",
      "https://user:pw-secret@proxy.example.com".replace("https", "http"),
    ]) {
      let message = ""
      try {
        normalizeDeltaEndpoint(endpoint)
      } catch (err) {
        message = String(err)
      }
      expect(message).toContain("must use https")
      expect(message).toContain("local tunnel")
      expect(message).not.toContain("secret")
      expect(message).not.toContain("proxy.example.com")
    }
  })

  it("puts the path before the query of the endpoint and drops the fragment", () => {
    expect(normalizeDeltaEndpoint("https://proxy.example.com/p/?k=v#frag")).toBe(
      "https://proxy.example.com/p/v1/delta/chat/completions?k=v",
    )
    expect(normalizeDeltaEndpoint("https://proxy.example.com?k=v/")).toBe(
      "https://proxy.example.com/v1/delta/chat/completions?k=v/",
    )
    expect(
      normalizeDeltaEndpoint("https://proxy.example.com/v1/delta/chat/completions/?k=v"),
    ).toBe("https://proxy.example.com/v1/delta/chat/completions?k=v")
  })

  it("shows no part of the endpoint in an error", () => {
    for (const endpoint of [
      "https://user:pw-secret@",
      "https://user:pw-secret@proxy.example.com:bad/",
      "//user:pw-secret@proxy.example.com",
      "pw-secret:x@proxy.example.com",
      "ftp://user:pw-secret@proxy.example.com",
    ]) {
      let message = ""
      try {
        normalizeDeltaEndpoint(endpoint)
      } catch (err) {
        message = String(err)
      }
      expect(message).toContain("endpoint URL")
      expect(message).not.toContain("pw-secret")
    }
  })

  it("strips x-delta-* headers case-insensitively and preserves all others", () => {
    expect(stripDeltaHeaders(undefined)).toEqual({})
    expect(
      stripDeltaHeaders({
        Authorization: "Bearer tok",
        "X-Delta-Proxy-Key": "spoof",
        "x-delta-upstream": "https://evil.test",
        "X-Delta-Custom": "1",
        "x-org-id": "org_1",
      }),
    ).toEqual({
      Authorization: "Bearer tok",
      "x-org-id": "org_1",
    })
  })

  it("builds delta proxy headers only for present fields", () => {
    expect(deltaProxyHeaders(undefined)).toEqual({})
    expect(deltaProxyHeaders({})).toEqual({})
    expect(deltaProxyHeaders({ key: "k1" })).toEqual({ "X-Delta-Proxy-Key": "k1" })
    expect(deltaProxyHeaders({ key: "k1", upstream: "https://up.test/v1/chat/completions" })).toEqual(
      {
        "X-Delta-Proxy-Key": "k1",
        "X-Delta-Upstream": "https://up.test/v1/chat/completions",
      },
    )
  })

  it("redacts proxy keys and strips userinfo, query, and fragment from upstream URLs", () => {
    expect(
      redactDeltaUpstreamUrl("https://user:secret@api.example.com:8443/v1/chat?api_key=abc#frag"),
    ).toBe("https://api.example.com:8443/v1/chat")
    expect(redactDeltaUpstreamUrl("not a url")).toBe("[REDACTED]")

    expect(
      redactDeltaProxyHeaders({
        "X-Delta-Proxy-Key": "top-secret-key",
        "x-delta-upstream": "https://u:p@up.example.com/v1/chat?token=123#hash",
        "content-type": "application/json",
      }),
    ).toEqual({
      "X-Delta-Proxy-Key": "[REDACTED]",
      "x-delta-upstream": "https://up.example.com/v1/chat",
      "content-type": "application/json",
    })
  })
})

describe("delta-proxy error classification", () => {
  it("identifies delta-proxy's own 401 unauthorized gate vs upstream 401", () => {
    const proxyBody = JSON.stringify({
      error: { code: "unauthorized", message: "missing or invalid X-Delta-Proxy-Key" },
    })
    expect(inspectProxyAuthError(401, proxyBody)).toEqual({
      isProxyAuth: true,
      message: "missing or invalid X-Delta-Proxy-Key",
    })

    const upstreamBody = JSON.stringify({
      error: {
        code: "unauthorized",
        type: "upstream_error",
        message: "token expired",
        upstream_status: 401,
      },
    })
    expect(inspectProxyAuthError(401, upstreamBody).isProxyAuth).toBe(false)
    expect(
      inspectProxyAuthError(401, proxyBody, new Headers({ [DELTA_PROXY_RESPONSE_HEADER]: "1" }))
        .isProxyAuth,
    ).toBe(false)
    expect(inspectProxyAuthError(403, proxyBody).isProxyAuth).toBe(false)
    expect(inspectProxyAuthError(401, "not json").isProxyAuth).toBe(false)
  })

  it("marks DeltaProxyAuthError as permanent with skipAuthRefresh=true", () => {
    const err = new DeltaProxyAuthError("bad key", "test-prov")
    expect(err.skipAuthRefresh).toBe(true)
    expect(err.errorClass).toBe("permanent")
    expect(err.opts.status).toBe(401)
    expect(err.opts.retryable).toBe(false)
    expect(err.name).toBe("DeltaProxyAuthError")
  })

  it("classifies retryable 409 and 422 conflicts", () => {
    expect(isDeltaConflict(409)).toBe(true)
    expect(isDeltaConflict(422)).toBe(true)
    expect(isDeltaConflict(400)).toBe(false)
    expect(conflictCode(409, "not-json")).toBe("http_409")

    expect(isRetryableDeltaConflict(409, '{"error":{"code":"session_unknown"}}')).toEqual({
      retryable: true,
      code: "session_unknown",
    })
    expect(isRetryableDeltaConflict(409, '{"error":{"code":"prefix_mismatch"}}')).toEqual({
      retryable: true,
      code: "prefix_mismatch",
    })
    expect(isRetryableDeltaConflict(409, '{"error":{"code":"turn_in_flight"}}')).toEqual({
      retryable: true,
      code: "turn_in_flight",
    })
    expect(isRetryableDeltaConflict(422, '{"error":{"code":"media_missing"}}')).toEqual({
      retryable: true,
      code: "media_missing",
    })
    expect(isRetryableDeltaConflict(400, '{"error":{"code":"bad_upstream"}}')).toEqual({
      retryable: false,
      code: "bad_upstream",
    })
  })

  it("builds classified ProviderError for mid-stream SSE error frames", () => {
    const transient = deltaFrameError({ code: "upstream_timeout", message: "timed out" })
    expect(transient.errorClass).toBe("transient")
    expect((transient as { streamErrorType?: string }).streamErrorType).toBe(TERMINAL_LESS_TAG)
    expect((transient as { unknownProviderCode?: string }).unknownProviderCode).toBeUndefined()

    const unknown = deltaFrameError({ code: "weird_vendor_fault", message: "boom" })
    expect(unknown.errorClass).toBe("transient")
    expect((unknown as { unknownProviderCode?: string }).unknownProviderCode).toBe(
      "weird_vendor_fault",
    )
  })

  /** The class, the retry tag, the limited code and the error code of a frame. */
  const outcome = (frame: unknown) => {
    const err = deltaFrameError(frame) as ReturnType<typeof deltaFrameError> & {
      streamErrorType?: string
      unknownProviderCode?: string
    }
    return [err.errorClass, err.streamErrorType, err.unknownProviderCode, err.code]
  }
  /** A frame of a proxy that relays the provider fields. */
  const relayed = (fields: Record<string, unknown>) => ({
    code: "upstream_error",
    message: "upstream stream failed",
    ...fields,
  })

  it("stops on a billing or quota error in any provider field", () => {
    for (const [fields, code] of [
      [{ type: "billing_error", provider_code: 402 }, "billing_error"],
      [{ type: "insufficient_quota", provider_code: "insufficient_quota" }, "insufficient_quota"],
      [{ type: "weird", provider_code: "weird", provider_type: "billing_error" }, "weird"],
      [
        { type: "rate_limit_error", provider_code: 429, provider_type: "insufficient_quota" },
        "rate_limit_error",
      ],
    ] as const) {
      expect(outcome(relayed(fields))).toEqual(["permanent", undefined, undefined, code])
    }
  })

  it("limits the retries of a provider code that is not known", () => {
    for (const [fields, code] of [
      [{ type: "weird", provider_code: "weird" }, "weird"],
      [{ type: "odd_type", provider_type: "odd_type" }, "odd_type"],
      // A vendor number is not an HTTP status.
      [{ type: "x", provider_code: 1113, provider_type: "x" }, "1113"],
    ] as const) {
      expect(outcome(relayed(fields))).toEqual(["transient", TERMINAL_LESS_TAG, code, code])
    }
  })

  it("retries a transient provider error with no limit", () => {
    for (const [fields, tag] of [
      [{ type: "rate_limit_error", provider_code: 429 }, "rate_limit_error"],
      [
        { type: "rate_limit_error", provider_code: "429", provider_type: "requests" },
        "rate_limit_error",
      ],
      [{ type: "api_error", provider_code: 503 }, TERMINAL_LESS_TAG],
      [{ type: "overloaded_error", provider_type: "overloaded_error" }, TERMINAL_LESS_TAG],
      [
        { type: "weird", provider_code: "weird", provider_type: "server_error" },
        TERMINAL_LESS_TAG,
      ],
    ] as const) {
      const [errorClass, streamErrorType, limited] = outcome(relayed(fields))
      expect([errorClass, streamErrorType, limited]).toEqual(["transient", tag, undefined])
    }
  })

  for (const [word, tag] of [
    ["server_is_overloaded", TERMINAL_LESS_TAG],
    ["service_unavailable_error", TERMINAL_LESS_TAG],
    ["engine_overloaded_error", TERMINAL_LESS_TAG],
    ["engine_overloaded", TERMINAL_LESS_TAG],
    // OpenAI sends it with the status 429, so it waits as a rate limit.
    ["slow_down", "rate_limit_error"],
    ["too_many_requests", "rate_limit_error"],
  ] as const) {
    it(`retries the overload word ${word} with no limit in each field`, () => {
      for (const frame of [
        relayed({ type: word, provider_code: word }),
        relayed({ type: word, provider_type: word }),
        relayed({ type: "weird", provider_code: "weird", provider_type: word }),
        // The code is more exact than a general type.
        relayed({ type: word, provider_code: word, provider_type: "invalid_request_error" }),
        { code: word, message: "busy" },
      ]) {
        expect(outcome(frame).slice(0, 3)).toEqual(["transient", tag, undefined])
      }
    })

    it(`stops on a billing or quota class next to the overload word ${word}`, () => {
      for (const billing of ["insufficient_quota", "billing_error"]) {
        for (const frame of [
          relayed({ type: word, provider_code: word, provider_type: billing }),
          relayed({ type: billing, provider_code: billing, provider_type: word }),
          { code: word, type: billing },
        ]) {
          expect(outcome(frame).slice(0, 3)).toEqual(["permanent", undefined, undefined])
        }
      }
    })
  }

  it("does not put a provider 401 in the message, where the auth refresh would replay the reply", () => {
    const err = deltaFrameError(relayed({ type: "authentication_error", provider_code: 401 }))
    expect(err).toMatchObject({ errorClass: "recoverable", recovery: "refresh_credential" })
    expect(err.message).not.toMatch(/\b401\b/)
  })

  it("applies the same status rule to a text status in the type fields", () => {
    for (const fields of [
      { type: "401", provider_type: "401" },
      { type: "401", provider_code: "401", provider_type: "401" },
    ]) {
      const err = deltaFrameError(relayed(fields))
      expect(err).toMatchObject({ errorClass: "recoverable", recovery: "refresh_credential" })
      expect(err.code).toBe("http_error")
      expect(err.message).not.toMatch(/\b401\b/)
    }
    // Core has no class for a bare 402, so the retry limit stops it.
    expect(outcome(relayed({ type: "402", provider_type: "402" }))).toEqual([
      "transient",
      TERMINAL_LESS_TAG,
      "http_error",
      "http_error",
    ])
  })

  it("gives the same result as before for a frame with no provider fields", () => {
    expect(outcome(relayed({}))).toEqual([
      "transient",
      TERMINAL_LESS_TAG,
      undefined,
      "upstream_error",
    ])
    expect(outcome({ code: 1113 })).toEqual(["transient", TERMINAL_LESS_TAG, undefined, "1113"])
    expect(outcome({ code: "rate_limit_exceeded", type: "insufficient_quota" })).toEqual([
      "transient",
      "rate_limit_error",
      undefined,
      "rate_limit_exceeded",
    ])
  })
})

describe("delta-proxy envelope, media dedup, checkpoints, and scopeKey", () => {
  const pngB64 = Buffer.from("fake-png-bytes").toString("base64")
  const imgDataUrl = `data:image/png;base64,${pngB64}`

  it("builds full turn 1 envelope, commits turn 1, and sends delta tail on turn 2", () => {
    const sid = "sess-delta-1"
    const turn1Messages = [
      { role: "system", content: "You are concise." },
      {
        role: "user",
        content: [
          { type: "text", text: "Describe image" },
          { type: "image_url", image_url: { url: imgDataUrl, detail: "high" } },
        ],
      },
    ]
    const body1: DeltaChatRequestBody = {
      model: "test-model",
      stream: true,
      messages: turn1Messages as DeltaChatRequestBody["messages"],
    }

    const state = createEmptyDeltaSessionState()
    state.scopeKey = "prov-a\0https://up.test/v1/chat/completions"
    setDeltaSession(sid, state)

    const env1 = buildDeltaEnvelope(body1, sid, "turn-1", state)
    expect(env1.canon).toBe(1)
    expect(env1.prefix_len).toBe(0)
    expect(env1.prefix_hash).toBe("")
    expect(env1.messages).toHaveLength(2)
    expect(env1.media).toHaveLength(1)
    expect(env1.media[0]?.media_type).toBe("image/png")
    const refPart = (env1.messages[1] as { content: Array<{ type: string; detail?: string }> })
      .content[1]
    expect(refPart?.type).toBe("image_ref")
    expect(refPart?.detail).toBe("high")

    const uploadedMedia = new Map(env1.media.map((m) => [m.sha256, m.media_type]))
    const done1: DeltaDone = {
      type: "delta.done",
      turn_id: "turn-1",
      prefix_hash: "hash-t1",
      prefix_len: 3,
      cache_durable: true,
    }
    commitDeltaTurn(sid, turn1Messages, done1, {
      uploadedMedia,
      matchedPrefixLen: 0,
      expectedAssistantText: "It is a test image.",
      expectedToolCalls: [],
    })

    const committed = getDeltaSession(sid)
    expect(committed?.scopeKey).toBe("prov-a\0https://up.test/v1/chat/completions")
    expect(committed?.serverPrefixHash).toBe("hash-t1")
    expect(committed?.serverPrefixLen).toBe(3)

    // Turn 2 appends assistant + new user message reusing the same image.
    const turn2Messages = [
      ...turn1Messages,
      { role: "assistant", content: "It is a test image." },
      {
        role: "user",
        content: [
          { type: "text", text: "Look again" },
          { type: "image_url", image_url: { url: imgDataUrl } },
        ],
      },
    ]
    const body2: DeltaChatRequestBody = {
      model: "test-model",
      stream: true,
      messages: turn2Messages as DeltaChatRequestBody["messages"],
    }
    const env2 = buildDeltaEnvelope(body2, sid, "turn-2", committed)
    expect(env2.prefix_len).toBe(3)
    expect(env2.prefix_hash).toBe("hash-t1")
    expect(env2.messages).toHaveLength(1)
    // Image was already uploaded in Turn 1, so media[] is empty.
    expect(env2.media).toHaveLength(0)

    // forceResendMedia re-uploads the tail image while keeping the prefix.
    const env2ResendMedia = buildDeltaEnvelope(body2, sid, "turn-2b", committed, {
      forceResendMedia: true,
    })
    expect(env2ResendMedia.prefix_len).toBe(3)
    expect(env2ResendMedia.media).toHaveLength(1)

    // Commit Turn 2 then rewind to Turn 1's checkpoint (length 3).
    commitDeltaTurn(
      sid,
      turn2Messages,
      { type: "delta.done", turn_id: "turn-2", prefix_hash: "hash-t2", prefix_len: 5 },
      { matchedPrefixLen: 3, expectedAssistantText: "Sure." },
    )
    const afterT2 = getDeltaSession(sid)
    const rewoundMessages = [
      ...turn1Messages,
      { role: "assistant", content: "It is a test image." },
      { role: "user", content: "Different follow-up" },
    ]
    const envRewind = buildDeltaEnvelope(
      {
        model: "test-model",
        stream: true,
        messages: rewoundMessages as DeltaChatRequestBody["messages"],
      },
      sid,
      "turn-3",
      afterT2,
    )
    expect(envRewind.prefix_len).toBe(3)
    expect(envRewind.prefix_hash).toBe("hash-t1")
    expect(envRewind.messages).toHaveLength(1)

    // markDeltaDirty keeps the committed prefix. resetDeltaSession forces a full resend.
    markDeltaDirty(sid)
    const envDirty = buildDeltaEnvelope(body2, sid, "turn-4", getDeltaSession(sid))
    expect(envDirty).toMatchObject({ prefix_len: 3, prefix_hash: "hash-t1" })

    if (afterT2) {
      resetDeltaSession(afterT2)
      expect(buildDeltaEnvelope(body2, sid, "turn-5", afterT2).prefix_len).toBe(0)
      expect(afterT2.serverPrefixLen).toBe(0)
      expect(afterT2.sentMedia.size).toBe(0)
    }
  })
})

describe("splitDeltaSseStream", () => {
  it("closes downstream at [DONE] while keeping pump alive for delayed delta.done", async () => {
    let rawController!: ReadableStreamDefaultController<Uint8Array>
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        rawController = controller
      },
    })

    let replyCompleted = false
    let completedResult: Parameters<Parameters<typeof splitDeltaSseStream>[0]["onComplete"]>[0] | undefined

    const split = splitDeltaSseStream({
      rawBody,
      contentEncoding: null,
      isProxyResponse: true,
      onReplyComplete: () => {
        replyCompleted = true
      },
      onComplete: (res) => {
        completedResult = res
      },
    })

    const chunk1 = JSON.stringify({
      id: "chatcmpl-1",
      choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }],
    })
    const chunk2 = JSON.stringify({
      id: "chatcmpl-1",
      choices: [
        {
          index: 0,
          delta: {
            content: "world",
            tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"p":1}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
    rawController.enqueue(encoder.encode(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`))

    // Downstream closes immediately at [DONE], before delta.done is sent!
    const downstreamText = await readStreamText(split.downstreamBody)
    expect(downstreamText).toContain(chunk1)
    expect(downstreamText).toContain(chunk2)
    expect(downstreamText).toContain("data: [DONE]")
    expect(downstreamText).not.toContain("delta.done")
    expect(replyCompleted).toBe(true)
    expect(completedResult).toBeUndefined()

    // Delayed delta.done arrives after disk commit.
    const doneFrame: DeltaDone = {
      type: "delta.done",
      turn_id: "t1",
      prefix_hash: "abc123",
      prefix_len: 4,
      cache_durable: true,
    }
    rawController.enqueue(encoder.encode(`data: ${JSON.stringify(doneFrame)}\n\n`))
    rawController.close()

    await split.done
    expect(completedResult?.deltaDone).toEqual(doneFrame)
    expect(completedResult?.streamedText).toBe("Hello world")
    expect(completedResult?.streamedToolCalls).toEqual([
      { index: 0, id: "call_1", name: "read", arguments: '{"p":1}' },
    ])
    expect(completedResult?.replyComplete).toBe(true)
    expect(completedResult?.graceExpired).toBe(false)
    expect(completedResult?.abortedByUser).toBe(false)
  })

  it("cancels upstream immediately on mid-stream user abort", async () => {
    let upstreamCancelled = false
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] })}\n\n`,
          ),
        )
      },
      cancel() {
        upstreamCancelled = true
      },
    })

    const ac = new AbortController()
    let result: Parameters<Parameters<typeof splitDeltaSseStream>[0]["onComplete"]>[0] | undefined
    const split = splitDeltaSseStream({
      rawBody,
      contentEncoding: null,
      isProxyResponse: true,
      signal: ac.signal,
      onComplete: (r) => {
        result = r
      },
    })

    const reader = split.downstreamBody.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    ac.abort(new DOMException("User stopped", "AbortError"))
    await reader.cancel().catch(() => {})
    await split.done

    expect(upstreamCancelled).toBe(true)
    expect(result?.abortedByUser).toBe(true)
    expect(result?.deltaDone).toBeUndefined()
  })

  it("stops the pump and errors downstream on the abort signal alone", async () => {
    let cancelled = false
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = { choices: [{ delta: { content: "x" }, finish_reason: null }] }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      },
      cancel() {
        cancelled = true
      },
    })
    const ac = new AbortController()
    const split = splitDeltaSseStream({
      rawBody,
      contentEncoding: null,
      isProxyResponse: true,
      signal: ac.signal,
      onComplete: () => {},
    })
    // The consumer never cancels: it only waits in a read.
    const reading = readStreamText(split.downstreamBody)
    ac.abort(new DOMException("User stopped", "AbortError"))
    await expect(reading).rejects.toThrow("User stopped")
    await split.done
    expect(cancelled).toBe(true)
  })

  it("inflates gzipped SSE responses via magic-byte sniff and strips delta.done", async () => {
    const sse =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "zipped" }, finish_reason: "stop" }] })}\n\n` +
      `data: [DONE]\n\n` +
      `data: ${JSON.stringify({ type: "delta.done", turn_id: "tz", prefix_hash: "h-zip", prefix_len: 2 })}\n\n`
    const gz = await gzipBytes(sse)

    let deltaDone: DeltaDone | undefined
    const split = splitDeltaSseStream({
      rawBody: streamFromChunks([gz]),
      contentEncoding: "gzip",
      isProxyResponse: true,
      onComplete: (r) => {
        deltaDone = r.deltaDone
      },
    })

    const text = await readStreamText(split.downstreamBody)
    await split.done
    expect(text).toContain("zipped")
    expect(text).not.toContain("delta.done")
    expect(deltaDone?.prefix_hash).toBe("h-zip")
  })

  it("errors downstream on pre-complete SSE error frame and swallows post-complete error frame", async () => {
    const preErr = streamFromChunks([
      `data: ${JSON.stringify({ error: { code: "upstream_timeout", message: "boom" } })}\n\n`,
    ])
    const splitPre = splitDeltaSseStream({
      rawBody: preErr,
      contentEncoding: null,
      isProxyResponse: true,
      onComplete: () => {},
    })
    await expect(readStreamText(splitPre.downstreamBody)).rejects.toThrow(/upstream_timeout/)
    await splitPre.done

    let postResult: Parameters<Parameters<typeof splitDeltaSseStream>[0]["onComplete"]>[0] | undefined
    const postErr = streamFromChunks([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
      `data: ${JSON.stringify({ error: { code: "disk_commit_failed", message: "late" } })}\n\n`,
    ])
    const splitPost = splitDeltaSseStream({
      rawBody: postErr,
      contentEncoding: null,
      isProxyResponse: true,
      onComplete: (r) => {
        postResult = r
      },
    })
    const postText = await readStreamText(splitPost.downstreamBody)
    await splitPost.done
    expect(postText).toContain("done")
    expect(postResult?.replyComplete).toBe(true)
    expect(postResult?.deltaDone).toBeUndefined()
  })

  it("expires cleanly when proxy omits delta.done and holds the socket open", async () => {
    let rawController!: ReadableStreamDefaultController<Uint8Array>
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        rawController = controller
      },
    })
    const timeoutController = new AbortController()
    let result: Parameters<Parameters<typeof splitDeltaSseStream>[0]["onComplete"]>[0] | undefined

    const split = splitDeltaSseStream({
      rawBody,
      contentEncoding: null,
      isProxyResponse: true,
      graceOpts: {
        graceMs: 25,
        timeout: () => timeoutController.signal,
      },
      onComplete: (r) => {
        result = r
      },
    })

    rawController.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      ),
    )

    const text = await readStreamText(split.downstreamBody)
    expect(text).toContain("ok")
    timeoutController.abort(new DOMException("timeout", "TimeoutError"))
    await split.done
    expect(result?.graceExpired).toBe(true)
    expect(result?.deltaDone).toBeUndefined()
  })
})
