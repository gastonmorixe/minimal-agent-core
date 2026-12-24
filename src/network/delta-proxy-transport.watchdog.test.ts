/**
 * The native overlay with the real stream watchdog. A turn that the watchdog
 * stops is a failed turn: two of them for full resends bring the stored prefix
 * back. A user stop is not a failed turn.
 *
 * The watchdog checks its limits each second, so each stop takes one second.
 *
 * @module network/delta-proxy-transport.watchdog.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  clearDeltaSessions,
  DELTA_PROXY_RESPONSE_HEADER,
  type DeltaEnvelope,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { CanonicalEvent } from "../llm/canonical-events.ts"
import { type WatchdogOptions, withStreamWatchdog } from "../llm/transport/watchdog.ts"

import { NetworkClient } from "./client.ts"
import { withDeltaProxyTransport } from "./delta-proxy-transport.ts"
import { type NetworkRequest, NetworkResponse } from "./types.ts"

const HISTORY = [
  { role: "user", content: "a" },
  { role: "assistant", content: "r" },
  { role: "user", content: "b" },
]
const line = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
const PARTIAL = line({ choices: [{ index: 0, delta: { content: "par" }, finish_reason: null }] })
const COMPLETE =
  line({ choices: [{ index: 0, delta: { content: "r" }, finish_reason: "stop" }] }) +
  "data: [DONE]\n\n" +
  line({ type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 })

type Reply = (req: NetworkRequest) => NetworkResponse | Promise<NetworkResponse>

const respond = (status: number, body: string | ReadableStream<Uint8Array>): NetworkResponse =>
  new NetworkResponse({
    status,
    headers: { [DELTA_PROXY_RESPONSE_HEADER]: "1" },
    body: typeof body === "string" ? new Response(body).body : body,
    transport: { id: "fake" },
  })
const ok: Reply = () => respond(200, COMPLETE)
const rejected: Reply = () =>
  respond(400, JSON.stringify({ error: { type: "upstream_error", upstream_status: 400 } }))
/** No headers until the abort, as in the HTTP/2 transport. */
const noHeaders: Reply = (req) =>
  new Promise((_, reject) => {
    req.signal?.addEventListener("abort", () => reject(req.signal?.reason), { once: true })
  })

let closed = 0
/** A body that stays open, and that does not react to the abort by itself. */
const openBody: Reply = () =>
  respond(
    200,
    new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(PARTIAL)),
      cancel: () => {
        closed++
      },
    }),
  )

let sent: number[] = []

/** One turn of a small native adapter under the watchdog. Gives the prefix and the error. */
async function turn(reply: Reply, limits: WatchdogOptions = {}, messages: unknown[] = HISTORY) {
  const network = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req) => {
        sent.push((JSON.parse(String(req.body)) as DeltaEnvelope).prefix_len)
        return reply(req)
      },
    },
  })
  const client = withDeltaProxyTransport(network, {
    proxy: { endpoint: "https://proxy.example.com" },
    sessionId: "s",
    providerId: "p",
  })
  async function* adapter(signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const res = await client.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({ model: "m", stream: true, messages }),
      signal,
    })
    if (!res.ok) throw new Error(`status ${res.status}`)
    const reader = res.body.getReader()
    while (!(await reader.read()).done) yield { type: "ping" }
    yield { type: "message_stop" }
  }
  let error: { name?: string; streamErrorType?: string } | undefined
  try {
    for await (const _ of withStreamWatchdog(adapter, limits));
  } catch (err) {
    error = err as typeof error
  }
  return { prefix: sent.at(-1), error }
}

beforeEach(async () => {
  clearDeltaSessions()
  sent = []
  closed = 0
  await turn(ok, {}, HISTORY.slice(0, 1))
  // The full resends start here.
  expect((await turn(rejected)).prefix).toBe(2)
})

afterEach(() => {
  clearDeltaSessions()
})

describe("native overlay under the stream watchdog", () => {
  const IDLE = { responseHeadersTimeoutMs: 20, streamIdleTimeoutMs: 20 }
  const HARD = { attemptHardTimeoutMs: 20 }
  for (const [name, limits, streamErrorType] of [
    ["stream_idle", IDLE, "stream_idle"],
    ["attempt_too_long", HARD, "attempt_too_long"],
  ] as const) {
    it(`${name} before the headers and in the reply: the prefix comes back`, async () => {
      expect(await turn(noHeaders, limits)).toMatchObject({ prefix: 0, error: { streamErrorType } })
      expect(await turn(openBody, limits)).toMatchObject({ prefix: 0, error: { streamErrorType } })
      expect(closed).toBe(1)
      expect(await turn(ok)).toEqual({ prefix: 2, error: undefined })
    })
  }

  it("a user stop is not counted, and closes the body", async () => {
    for (const reply of [noHeaders, openBody, noHeaders, openBody]) {
      const { prefix, error } = await turn(reply, { signal: AbortSignal.timeout(5) })
      expect([prefix, error?.name]).toEqual([0, "AbortError"])
    }
    expect(closed).toBe(2)
    expect((await turn(ok)).prefix).toBe(0)
  })
})
