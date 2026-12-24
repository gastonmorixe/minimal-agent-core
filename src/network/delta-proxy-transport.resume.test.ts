/**
 * The native overlay after a failed turn: the next request continues from the
 * last committed prefix, and sends the full history only when that prefix can
 * be the cause, or when the target changed.
 *
 * {@link FakeProxy} has the rules of `prepare` and `commit` in
 * `minimal-agent-delta-proxy`: one history for each upstream, `Authorization`
 * and session id. It checks the hash of the prefix, and it stores a turn (with
 * the reasoning of the reply) only after a complete reply.
 *
 * @module network/delta-proxy-transport.resume.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  canonicalJson,
  clearDeltaSessions,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_UPSTREAM_HEADER,
  type DeltaEnvelope,
  DeltaProxyAuthError,
  getDeltaSession,
  sha256Hex,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"

import { createDiagnostics } from "../diagnostics/hub.ts"
import type { ProviderAuth } from "../llm/provider.ts"
import { withAuthRefresh } from "../llm/transport/auth-refresh.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import { NetworkClient } from "./client.ts"
import { withDeltaProxyTransport } from "./delta-proxy-transport.ts"
import { type NetworkRequest, NetworkResponse } from "./types.ts"

type Msg = Record<string, unknown>

const URL_A = "https://a.example.com/v1/chat/completions"
const URL_B = "https://b.example.com/v1/chat/completions"
const MARK = { [DELTA_PROXY_RESPONSE_HEADER]: "1" }

const user = (content: unknown): Msg => ({ role: "user", content })
const assistant = (content: string): Msg => ({ role: "assistant", content })
const image = (text: string): Msg =>
  user([
    { type: "text", text },
    { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
  ])

const sse = (...values: unknown[]): string =>
  values.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`).join("")
const chunk = (delta: Msg, finish: string | null = null): Msg => ({
  choices: [{ index: 0, delta, finish_reason: finish }],
})
const PARTIAL = sse(chunk({ content: "par" }))

function respond(
  status: number,
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = MARK,
): NetworkResponse {
  const stream = typeof body === "string" ? new Response(body).body : body
  return new NetworkResponse({ status, headers, body: stream, transport: { id: "fake" } })
}

/** A body that sends `text` and stays open, or fails with `fault`. */
function openBody(text: string, opts: { signal?: AbortSignal; fault?: Error }) {
  let sent = false
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const { signal } = opts
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
    },
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(new TextEncoder().encode(text))
      } else if (opts.fault) {
        controller.error(opts.fault)
      }
    },
  })
}

/** The answer of the provider, relayed by the proxy. */
const upstreamError = (status: number, code = "upstream_error"): NetworkResponse =>
  respond(
    status,
    JSON.stringify({ error: { code, type: "upstream_error", upstream_status: status } }),
  )
/** An error that the proxy makes itself. */
const proxyError = (status: number, code: string): NetworkResponse =>
  respond(status, JSON.stringify({ error: { code, message: "no" } }), {})
/** An SSE error frame. A proxy after 0.2.3 adds the fields of the provider. */
const frame = (provider: Msg = {}, code = "upstream_error"): NetworkResponse =>
  respond(200, PARTIAL + sse({ error: { ...provider, code, message: "upstream stream failed" } }))

type Outcome =
  | "ok"
  /** The proxy stores the turn, but `delta.done` does not arrive. */
  | "lost"
  | ((req: NetworkRequest) => NetworkResponse)

class FakeProxy {
  readonly sent: DeltaEnvelope[] = []
  /** The full history that reached the provider in each accepted request. */
  readonly upstream: Msg[][] = []
  readonly conflicts: string[] = []
  outcome: Outcome = "ok"
  /** The rule of the provider: an answer for a history that it does not accept. */
  rule: (history: Msg[]) => NetworkResponse | undefined = () => undefined
  readonly stored = new Map<string, Msg[]>()
  /** False for a model with no reasoning. */
  reasons = true

  readonly client = new NetworkClient({
    primary: { id: "fake", request: async (req) => this.handle(req) },
  })

  private conflict(code: string): NetworkResponse {
    this.conflicts.push(code)
    return respond(409, JSON.stringify({ error: { code, type: "delta_conflict" } }), {})
  }

  private handle(req: NetworkRequest): NetworkResponse {
    const env = JSON.parse(String(req.body)) as DeltaEnvelope
    this.sent.push(env)
    const tenant = [req.headers?.[DELTA_UPSTREAM_HEADER], req.headers?.authorization]
    const key = JSON.stringify([...tenant, env.session_id])
    let prefix: Msg[] = []
    if (env.prefix_len > 0) {
      const stored = this.stored.get(key)
      if (!stored) return this.conflict("session_unknown")
      prefix = stored.slice(0, env.prefix_len)
      if (prefix.length < env.prefix_len || hash(prefix) !== env.prefix_hash) {
        return this.conflict("prefix_mismatch")
      }
    }
    const history = [...prefix, ...(env.messages as Msg[])]
    this.upstream.push(history)
    if (typeof this.outcome === "function") return this.outcome(req)
    const rejected = this.rule(history)
    if (rejected) return rejected

    const n = this.upstream.length
    const think = this.reasons ? { reasoning_content: `think${n}` } : {}
    const all = [...history, { ...assistant(`r${n}`), ...think }]
    this.stored.set(key, all)
    const reply = sse(
      chunk({ reasoning_content: `think${n}` }),
      chunk({ content: `r${n}` }, "stop"),
      "[DONE]",
    )
    if (this.outcome === "lost") return respond(200, reply)
    const done = {
      type: "delta.done",
      turn_id: env.turn_id,
      prefix_hash: hash(all),
      prefix_len: all.length,
    }
    return respond(200, reply + sse(done))
  }
}

const hash = (messages: Msg[]): string => sha256Hex(canonicalJson(messages))
const reasoning = (history: Msg[] | undefined) =>
  history?.flatMap((m) => (m.reasoning_content ? [m.reasoning_content] : []))

interface TurnOptions {
  provider?: string
  url?: string
  auth?: string
  model?: string
  /** The upstream override of the user (`--proxy-speedup-upstream`). */
  upstream?: string
  signal?: AbortSignal
  isFork?: boolean
}

let proxy: FakeProxy

const overlay = (o: TurnOptions = {}): NetworkClient =>
  withDeltaProxyTransport(proxy.client, {
    proxy: { endpoint: "https://proxy.example.com", upstream: o.upstream },
    sessionId: "s",
    providerId: o.provider ?? "prov-a",
    isFork: o.isFork,
    sleep: async () => {},
  })

const requestOf = (messages: Msg[], o: TurnOptions = {}) => ({
  label: "native.chat",
  method: "POST" as const,
  url: o.url ?? URL_A,
  headers: { authorization: o.auth ?? "Bearer a" },
  body: JSON.stringify({ model: o.model ?? "m", stream: true, messages }),
  signal: o.signal,
})

/** Run one turn as a native adapter does. Gives its prefixes, status and error. */
async function turn(messages: Msg[], outcome: Outcome = "ok", o: TurnOptions = {}) {
  const from = proxy.sent.length
  proxy.outcome = outcome
  let status = 0
  let error: unknown
  try {
    const res = await overlay(o).request(requestOf(messages, o))
    status = res.status
    await res.text()
  } catch (err) {
    error = err
  }
  proxy.outcome = "ok"
  const sent = proxy.sent.slice(from)
  return { sent, prefixes: sent.map((e) => e.prefix_len), status, error }
}

const session = () => getDeltaSession("native\0s")

/** A user stop in the middle of a reply. */
async function abortedTurn(messages: Msg[]) {
  const ac = new AbortController()
  proxy.outcome = (req) => respond(200, openBody(PARTIAL, { signal: req.signal }))
  const res = await overlay().request(requestOf(messages, { signal: ac.signal }))
  proxy.outcome = "ok"
  const reader = res.body.getReader()
  await reader.read()
  ac.abort(new DOMException("User stopped", "AbortError"))
  const read = async () => {
    while (!(await reader.read()).done);
  }
  await expect(read()).rejects.toThrow("User stopped")
}

const HISTORY = [user("a"), assistant("r1"), user("b"), assistant("r2"), user("c")]

beforeEach(async () => {
  clearDeltaSessions()
  proxy = new FakeProxy()
  await turn(HISTORY.slice(0, 1))
  await turn(HISTORY.slice(0, 3))
  expect(session()).toMatchObject({ dirty: false, serverPrefixLen: 4 })
})

afterEach(() => {
  clearDeltaSessions()
})

/** The next turn continues from the head, and the reasoning of the proxy stays. */
async function expectResume(): Promise<void> {
  expect(session()).toMatchObject({ inFlight: false, replyComplete: false })
  const next = await turn(HISTORY)
  expect(next.prefixes).toEqual([4])
  expect(next.sent[0]?.messages).toHaveLength(1)
  // Not a fork: the failed turn released the session.
  expect(next.sent[0]?.session_id).toBe("s")
  expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
  expect(session()).toMatchObject({ dirty: false, serverPrefixLen: 6 })
}

describe("native overlay: resume after a failed turn", () => {
  it("a user abort in the middle of a reply, with an immediate next turn", async () => {
    await abortedTurn(HISTORY)
    await expectResume()
  })

  it("a user abort before the headers", async () => {
    const ac = new AbortController()
    const stop = () => {
      ac.abort(new DOMException("User stopped", "AbortError"))
      throw ac.signal.reason
    }
    expect((await turn(HISTORY, stop, { signal: ac.signal })).error).toBeDefined()
    await expectResume()
  })

  it("an adapter that stops to read before the end of the reply", async () => {
    proxy.outcome = () => respond(200, openBody(PARTIAL, {}))
    const res = await overlay().request(requestOf(HISTORY))
    proxy.outcome = "ok"
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel()
    await expectResume()
  })

  const FAILURES: Array<[string, Outcome]> = [
    [
      "a network error before the headers",
      () => {
        throw new Error("connection refused")
      },
    ],
    ["a cut stream", () => respond(200, PARTIAL)],
    ["an empty stream", () => respond(200, "")],
    ["a reset", () => respond(200, openBody(PARTIAL, { fault: new Error("reset") }))],
    ["an upstream_timeout frame", () => frame({}, "upstream_timeout")],
    ["one upstream_error frame", () => frame()],
    ["one upstream 500", () => upstreamError(500)],
    ["an upstream 429", () => upstreamError(429)],
    ["an upstream 503", () => upstreamError(503)],
    ["an upstream 400 with a quota code", () => upstreamError(400, "insufficient_quota")],
    ["a proxy 413 (max_body_mb)", () => respond(413, "length limit exceeded", {})],
    ["a proxy 400 bad_headers", () => proxyError(400, "bad_headers")],
    ["a proxy 400 bad_upstream", () => proxyError(400, "bad_upstream")],
    ["a proxy 400 bad_envelope", () => proxyError(400, "bad_envelope")],
  ]
  for (const [name, outcome] of FAILURES) {
    it(name, async () => {
      expect((await turn(HISTORY, outcome)).prefixes).toEqual([4])
      await expectResume()
    })
  }

  it("a lost delta.done: only the reasoning of that reply is lost, with no double message", async () => {
    await turn(HISTORY, "lost")
    const next = await turn([...HISTORY, assistant("r3"), user("d")])
    expect(next.prefixes).toEqual([4])
    const full = proxy.upstream.at(-1)
    expect(full?.map((m) => m.content)).toEqual(["a", "r1", "b", "r2", "c", "r3", "d"])
    expect(reasoning(full)).toEqual(["think1", "think2"])
    expect(proxy.conflicts).toEqual([])
  })

  it("the media of a failed turn are uploaded again", async () => {
    const withImage = [...HISTORY.slice(0, -1), image("look")]
    const uploads = async (outcome: Outcome) =>
      (await turn(withImage, outcome)).sent.map((e) => [e.prefix_len, e.media.length])
    expect(await uploads(() => frame())).toEqual([[4, 1]])
    expect(session()?.sentMedia.size).toBe(0)
    expect(await uploads("ok")).toEqual([[4, 1]])
    expect(session()?.sentMedia.size).toBe(1)
  })

  it("a failed fork does not change the session", async () => {
    const before = structuredClone(session())
    const fork = await turn([user("side")], () => upstreamError(400), { isFork: true })
    expect(fork.sent[0]?.session_id).toStartWith("s:fork:")
    expect(session()).toEqual(before)
  })
})

describe("native overlay: the full resend", () => {
  for (const status of [400, 413, 422]) {
    it(`an upstream ${status} gives a full resend at once, and goes to the adapter`, async () => {
      const failed = await turn(HISTORY, () => upstreamError(status))
      expect(failed).toMatchObject({ prefixes: [4], status })
      expect((await turn(HISTORY)).prefixes).toEqual([0])
      expect((await turn([...HISTORY, assistant("r4"), user("d")])).prefixes).toEqual([6])
    })
  }

  const UNKNOWN: Array<[string, Outcome]> = [
    ["an upstream 500", () => upstreamError(500)],
    ["an upstream_error frame of the live proxy", () => frame()],
    ["a frame with an unknown provider code", () => frame({ type: "x", provider_code: "x" })],
  ]
  for (const [name, outcome] of UNKNOWN) {
    it(`${name}, two times with an abort between them`, async () => {
      expect((await turn(HISTORY, outcome)).prefixes).toEqual([4])
      await abortedTurn(HISTORY)
      expect((await turn(HISTORY, outcome)).prefixes).toEqual([4])
      expect((await turn(HISTORY)).prefixes).toEqual([0])
    })
  }

  it("a 507, three times", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await turn(HISTORY, () => upstreamError(507))).prefixes).toEqual([4])
    }
    expect((await turn(HISTORY)).prefixes).toEqual([0])
  })

  it("a rejected request in a frame with the provider fields, at once", async () => {
    const rejected = { type: "invalid_request_error", provider_code: 400 }
    expect((await turn(HISTORY, () => frame(rejected))).prefixes).toEqual([4])
    expect((await turn(HISTORY)).prefixes).toEqual([0])
  })

  it("a server that is not a delta proxy", async () => {
    const plain = sse(chunk({ content: "x" }, "stop"), "[DONE]")
    await turn(HISTORY, () => respond(200, plain, {}))
    expect((await turn([...HISTORY, assistant("x"), user("d")])).prefixes).toEqual([0])
  })

  it("user aborts are never counted", async () => {
    for (let i = 0; i < 4; i++) await abortedTurn(HISTORY)
    await expectResume()
  })
})

/** DeepSeek with `tools` gives this 400: https://api-docs.deepseek.com/guides/thinking_mode/ */
const requiresReasoning =
  (reject = () => upstreamError(400, "invalid_request_error")) =>
  (history: Msg[]) =>
    history.some((m) => m.role === "assistant" && !m.reasoning_content) ? reject() : undefined

describe("native overlay: a provider that requires the reasoning", () => {
  const bad = [...HISTORY.slice(0, -1), user("bad")]
  const CASES: Array<[string, Msg[], Outcome, number]> = [
    ["one bad message", bad, () => upstreamError(400), 1],
    ["two 500", HISTORY, () => upstreamError(500), 2],
    ["two upstream_error frames", HISTORY, () => frame(), 2],
  ]
  for (const [name, messages, outcome, times] of CASES) {
    it(`${name}: one 400 for the full send, then the stored prefix again`, async () => {
      proxy.rule = requiresReasoning()
      for (let i = 0; i < times; i++) {
        expect((await turn(messages, outcome)).prefixes).toEqual([4])
      }
      expect(await turn(HISTORY)).toMatchObject({ prefixes: [0], status: 400 })
      expect(await turn(HISTORY)).toMatchObject({ prefixes: [4], status: 200 })
      expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
      const reply = assistant(`r${proxy.upstream.length}`)
      expect(await turn([...HISTORY, reply, user("d")])).toMatchObject({
        prefixes: [6],
        status: 200,
      })
      expect(proxy.conflicts).toEqual([])
    })
  }

  it("a proxy that hides the cause in a frame: two full sends, then the prefix", async () => {
    proxy.rule = requiresReasoning(() => frame())
    await turn(bad, () => upstreamError(400))
    expect((await turn(HISTORY)).prefixes).toEqual([0])
    expect((await turn(HISTORY)).prefixes).toEqual([0])
    expect((await turn(HISTORY)).prefixes).toEqual([4])
    expect(session()).toMatchObject({ dirty: false, serverPrefixLen: 6 })
  })

  it("a prefix that is really bad recovers with one full send", async () => {
    proxy.rule = (history) =>
      reasoning(history)?.includes("think2") ? upstreamError(400) : undefined
    expect(await turn(HISTORY)).toMatchObject({ prefixes: [4], status: 400 })
    expect(await turn(HISTORY)).toMatchObject({ prefixes: [0], status: 200 })
    expect(session()).toMatchObject({ dirty: false, serverPrefixLen: 6 })
  })

  it("a message that always fails: one request for each turn, never more", async () => {
    const prefixes: number[][] = []
    for (let i = 0; i < 6; i++) {
      prefixes.push((await turn(bad, () => upstreamError(400))).prefixes)
    }
    expect(prefixes).toEqual([[4], [0], [4], [0], [4], [0]])
  })

  it("after the way back, an edited history still gets no prefix", async () => {
    for (let i = 0; i < 2; i++) await turn(bad, () => upstreamError(400))
    expect((await turn([user("changed"), ...HISTORY.slice(1)])).prefixes).toEqual([0])
  })

  it("after the way back, a 409 session_unknown gives a full send with all images", async () => {
    const images = [image("a"), assistant("r3"), image("b")]
    await turn(images.slice(0, 1))
    for (let i = 0; i < 2; i++) await turn(images, () => upstreamError(400))
    proxy.stored.clear()
    const next = await turn(images)
    expect(next.sent.map((e) => [e.prefix_len, e.messages.length, e.media.length])).toEqual([
      [2, 1, 1],
      [0, 3, 1],
    ])
    expect(next.status).toBe(200)
  })

  it("a 422 media_missing of the full send gives one more full send with all images", async () => {
    const withImage = [...HISTORY.slice(0, -1), image("look")]
    await turn(withImage, () => upstreamError(400))
    let first = true
    const missing: Outcome = () => {
      if (!first) return upstreamError(503)
      first = false
      return proxyError(422, "media_missing")
    }
    const { sent } = await turn(withImage, missing)
    expect(sent.map((e) => [e.prefix_len, e.media.length])).toEqual([
      [0, 1],
      [0, 1],
    ])
  })
})

describe("native overlay: a full send that fails for a cause that is not the prefix", () => {
  const timeout = () => {
    throw new DOMException("too slow", "TimeoutError")
  }
  const TOO_LARGE_OR_SLOW: Array<[string, Outcome]> = [
    ["a 503", () => upstreamError(503)],
    ["a 504", () => upstreamError(504)],
    ["a 524", () => upstreamError(524)],
    ["a proxy 413", () => respond(413, "length limit exceeded", {})],
    ["a timeout before the headers", timeout],
    ["an empty stream", () => respond(200, "")],
    ["a cut stream", () => respond(200, PARTIAL)],
  ]
  for (const [name, outcome] of TOO_LARGE_OR_SLOW) {
    it(`${name}, two times: the prefix comes back`, async () => {
      expect((await turn(HISTORY, () => upstreamError(400))).prefixes).toEqual([4])
      expect((await turn(HISTORY, outcome)).prefixes).toEqual([0])
      expect((await turn(HISTORY, outcome)).prefixes).toEqual([0])
      expect(await turn(HISTORY)).toMatchObject({ prefixes: [4], status: 200 })
      expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
    })

    it(`${name} for a request with the prefix never drops it`, async () => {
      for (let i = 0; i < 6; i++) expect((await turn(HISTORY, outcome)).prefixes).toEqual([4])
      await expectResume()
    })
  }

  it("a user abort is not counted, in the reply and before the headers", async () => {
    await turn(HISTORY, () => upstreamError(400))
    for (let i = 0; i < 3; i++) await abortedTurn(HISTORY)
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController()
      const stop = () => {
        ac.abort(new DOMException("User stopped", "AbortError"))
        throw ac.signal.reason
      }
      expect((await turn(HISTORY, stop, { signal: ac.signal })).prefixes).toEqual([0])
    }
    expect((await turn(HISTORY)).prefixes).toEqual([0])
  })

  it("a complete reply with no delta.done is not counted: the full send works", async () => {
    await turn(HISTORY, () => upstreamError(400))
    for (let i = 0; i < 4; i++) expect((await turn(HISTORY, "lost")).prefixes).toEqual([0])
  })

  // The proxy now holds the history of the full send, and the client has only the old hash.
  for (const [name, reasons, prefixes] of [
    ["one 409, then one full send", true, [4, 0]],
    ["a delta, when the model has no reasoning and so the hash is the same", false, [4]],
  ] as const) {
    it(`a lost delta.done of a full send, then the old prefix: ${name}`, async () => {
      clearDeltaSessions()
      proxy = new FakeProxy()
      proxy.reasons = reasons
      await turn(HISTORY.slice(0, 1))
      await turn(HISTORY.slice(0, 3))
      await turn(HISTORY, () => upstreamError(400))
      expect((await turn(HISTORY, "lost")).prefixes).toEqual([0])
      const next = [...HISTORY, assistant("r4"), user("d")]
      expect((await turn(next, () => upstreamError(400))).prefixes).toEqual([0])

      expect(await turn(next)).toMatchObject({ prefixes, status: 200 })
      expect(proxy.conflicts).toEqual(reasons ? ["prefix_mismatch"] : [])
      expect(proxy.upstream.at(-1)).toEqual(next)
      expect((await turn([...next, assistant("r6"), user("e")])).prefixes).toEqual([8])
    })
  }

  it("a 507 with the prefix and for the full send: three of each, one request for each turn", async () => {
    const seen: number[][] = []
    for (let i = 0; i < 6; i++) {
      seen.push((await turn(HISTORY, () => upstreamError(507))).prefixes)
    }
    expect(seen).toEqual([[4], [4], [4], [0], [0], [0]])
    await expectResume()
  })

  it("a bad prefix and two 429: one more failed request, then it recovers", async () => {
    proxy.rule = (history) =>
      reasoning(history)?.includes("think2") ? upstreamError(400) : undefined
    const seen: Array<[number[], number]> = []
    for (const outcome of ["ok", () => upstreamError(429), () => upstreamError(429), "ok", "ok"]) {
      const { prefixes, status } = await turn(HISTORY, outcome as Outcome)
      seen.push([prefixes, status])
    }
    expect(seen).toEqual([
      [[4], 400],
      [[0], 429],
      [[0], 429],
      [[4], 400],
      [[0], 200],
    ])
  })
})

describe("native overlay: a failure after a compaction", () => {
  const COMPACTED = [user("summary"), user("c")]

  it("the old prefix is never used for the new history", async () => {
    for (const outcome of [() => upstreamError(500), () => upstreamError(400), () => frame()]) {
      expect((await turn(COMPACTED, outcome)).prefixes).toEqual([0])
    }
    const ok = await turn(COMPACTED)
    expect(ok.prefixes).toEqual([0])
    const reply = assistant(`r${proxy.upstream.length}`)
    expect((await turn([...COMPACTED, reply, user("d")])).prefixes).toEqual([3])
    expect(proxy.conflicts).toEqual([])
  })

  it("also when a context overflow of the old history comes first", async () => {
    const overflow = () => upstreamError(400, "context_length_exceeded")
    expect((await turn(HISTORY, overflow)).prefixes).toEqual([4])
    expect((await turn(COMPACTED, () => upstreamError(400))).prefixes).toEqual([0])
    expect((await turn(COMPACTED)).prefixes).toEqual([0])
    expect(reasoning(proxy.upstream.at(-1))).toEqual([])
  })
})

describe("native overlay: the target after a failure", () => {
  // One failure keeps the prefix. A 400 selects the full send, a second one the prefix again.
  const FAILED: Array<[string, () => Promise<unknown>]> = [
    ["an abort", () => abortedTurn(HISTORY)],
    ["one 400", () => turn(HISTORY, () => upstreamError(400))],
    [
      "two 400",
      async () => {
        for (let i = 0; i < 2; i++) await turn(HISTORY, () => upstreamError(400))
      },
    ],
  ]
  const CHANGES: Array<[string, TurnOptions]> = [
    ["model", { model: "m2" }],
    ["upstream", { upstream: URL_B }],
  ]
  for (const [failure, fail] of FAILED) {
    for (const [name, change] of CHANGES) {
      it(`${failure}, then a change of only the ${name}: no old prefix, also on the way back`, async () => {
        await fail()
        for (let i = 0; i < 2; i++) {
          expect((await turn(HISTORY, () => upstreamError(400), change)).prefixes).toEqual([0])
        }
        expect((await turn(HISTORY, "ok", change)).prefixes).toEqual([0])
        expect(reasoning(proxy.upstream.at(-1))).toEqual([])
        expect((await turn(HISTORY)).prefixes).toEqual([0])
        expect(proxy.conflicts).toEqual([])
      })
    }
  }

  it("a provider switch after a failure resets the state, also on the way back", async () => {
    await abortedTurn(HISTORY)
    const b = { provider: "prov-b", url: URL_B, auth: "Bearer b" }
    expect((await turn(HISTORY, "ok", b)).prefixes).toEqual([0])
    // The history of B has no reasoning of A.
    expect(reasoning(proxy.upstream.at(-1))).toEqual([])
    expect((await turn(HISTORY)).prefixes).toEqual([0])
    expect(proxy.conflicts).toEqual([])
  })

  it("a failure of the new provider does not bring back the old prefix", async () => {
    const b = { provider: "prov-b", url: URL_B, auth: "Bearer b" }
    expect((await turn(HISTORY, () => upstreamError(503), b)).prefixes).toEqual([0])
    expect((await turn(HISTORY, "ok", b)).prefixes).toEqual([0])
    expect(proxy.conflicts).toEqual([])
  })

  it("a 401 with an OAuth refresh: one full resend for the new token, then a delta", async () => {
    await turn(HISTORY, () => frame())
    const auth = {
      kind: "oauth",
      token: "a",
      refresh: async () => ({ token: "a2" }),
    } as ProviderAuth & { token: string }
    const from = proxy.sent.length
    const expired: Outcome = () => upstreamError(401, "invalid_token")
    async function* attempt(): AsyncGenerator<string, StreamedResponse, undefined> {
      const { status, error } = await turn(HISTORY, auth.token === "a" ? expired : "ok", {
        auth: `Bearer ${auth.token}`,
      })
      if (error) throw error
      if (status !== 200) throw new ProviderError("rejected", "prov-a", { status })
      yield "ok"
      return {} as StreamedResponse
    }
    const diagnostics = createDiagnostics({ emit: () => {} }, { sessionId: "s" })
    const run = withAuthRefresh(attempt, { auth }, { diagnostics })
    while (!(await run.next()).done);
    expect(proxy.sent.slice(from).map((e) => e.prefix_len)).toEqual([4, 0])
    expect(proxy.conflicts).toEqual([])
    const next = [...HISTORY, assistant("r5"), user("d")]
    expect((await turn(next, "ok", { auth: "Bearer a2" })).prefixes).toEqual([6])
  })

  it("a 401 of the proxy key keeps the prefix, and is not a reply for the adapter", async () => {
    const failed = await turn(HISTORY, () => proxyError(401, "unauthorized"))
    expect(failed.error).toBeInstanceOf(DeltaProxyAuthError)
    await expectResume()
  })
})
