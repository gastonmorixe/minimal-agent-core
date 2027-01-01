/**
 * The two parts of the canonical transport that a WebSocket provider needs:
 *
 * - A stream request that throws frees its reservation, so the HTTP request
 *   that comes next gets the activity row and the watchdog hooks.
 * - A live fork sets `RunContext.fork`.
 *
 * @module llm/transport/canonical-send.ws.test
 */

import { beforeAll, describe, expect, it } from "bun:test"

import type { AuthResult } from "../../auth/auth.ts"
import { StatusBus } from "../../bus/status.ts"
import {
  NetworkClient,
  type NetworkRequest,
  NetworkResponse,
  networkActivityObserver,
} from "../../network/index.ts"
import type { RunContext } from "../provider.ts"
import { registerTestProvider } from "../test-fixtures.ts"

import { bindPrimaryStreamRequest, canonicalAttemptFn } from "./canonical-send.ts"
import { runAsForkSend } from "./fork-send.ts"

const POST = { method: "POST", url: "https://example.test/v1/responses", body: "{}" } as const

function sse(): NetworkResponse {
  return new NetworkResponse({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    transport: { id: "fake" },
    body: new Blob(['data: {"x":1}\n\n']).stream(),
  })
}

/** Bind a client whose requests go to `handler`, and record the hook calls. */
function bind(handler: (req: NetworkRequest) => Promise<NetworkResponse>) {
  const calls: string[] = []
  const bus = new StatusBus()
  const handle = bus.create("Sending request")
  const bound = bindPrimaryStreamRequest(
    new NetworkClient({
      primary: { id: "fake", request: handler },
      observers: [networkActivityObserver],
    }),
    {
      statusHandle: handle,
      onRequest: (input) => calls.push(`request ${input.label}`),
      onHeaders: () => calls.push("headers"),
      onBodyChunk: () => calls.push("chunk"),
    },
  )
  const end = (): void => {
    bound.detach()
    handle.clear()
  }
  return { client: bound.client, calls, end }
}

describe("bindPrimaryStreamRequest: the request before the fallback throws", () => {
  it("gives the hooks and the activity row to the next POST", async () => {
    const before = networkActivityObserver.size()
    const { client, calls, end } = bind(async (req) => {
      if (req.label === "ws") throw new Error("the socket is gone")
      return sse()
    })
    const errors: unknown[] = []
    const lifecycle = { onError: (error: unknown) => errors.push(error) }
    const failed = client.request({ ...POST, label: "ws", lifecycle })
    expect(networkActivityObserver.size()).toBe(before + 1)
    expect(await failed.catch((e: Error) => e.message)).toBe("the socket is gone")
    expect(networkActivityObserver.size()).toBe(before)
    // The hook of the caller still runs, one time.
    expect(errors).toHaveLength(1)

    await (await client.request({ ...POST, label: "http" })).text()
    expect(calls).toEqual(["request ws", "request http", "headers", "chunk"])
    expect(networkActivityObserver.size()).toBe(before + 1)
    end()
    expect(networkActivityObserver.size()).toBe(before)
  })

  it("keeps the claim when the body of the stream fails", async () => {
    const { client, calls, end } = bind(async (req) => {
      if (req.label !== "first") return sse()
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("cut"))
        },
      })
      return new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        transport: { id: "fake" },
        body,
      })
    })
    const response = await client.request({ ...POST, label: "first" })
    expect(await response.text().catch((e: Error) => e.message)).toBe("cut")
    await (await client.request({ ...POST, label: "second" })).text()
    expect(calls).toEqual(["request first", "headers"])
    end()
  })
})

describe("RunContext.fork", () => {
  const seen: RunContext[] = []
  const auth: AuthResult = { type: "provider", auth: { kind: "api-key", key: "k" } }
  const usage = { inputTokens: 1, outputTokens: 1 }

  beforeAll(() => {
    const { adapter } = registerTestProvider({ id: "ws-prov", models: [{ id: "ws-model" }] })
    adapter.run = async function* (_req, _model, ctx) {
      seen.push(ctx)
      yield { type: "message_start", messageId: "m", modelId: "ws-model", initialUsage: usage }
      yield { type: "text_start", index: 0 }
      yield { type: "text_delta", index: 0, text: "hi" }
      yield { type: "text_stop", index: 0 }
      yield { type: "message_delta", stopReason: "end_turn", usage }
      yield { type: "message_stop" }
    }
  })

  async function send(): Promise<RunContext> {
    seen.length = 0
    const attempt = canonicalAttemptFn({
      auth,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      model: "ws-model",
      selectedProviderId: "ws-prov",
      stream: true,
    })
    while (!(await attempt.next()).done) {
      // drain
    }
    expect(seen).toHaveLength(1)
    return seen[0]!
  }

  it("is true for a live fork", async () => {
    const ctx = await runAsForkSend({ purpose: "summary" }, send)
    expect(ctx.fork).toBe(true)
  })

  it("is absent for a live send", async () => {
    expect("fork" in (await send())).toBe(false)
  })
})
