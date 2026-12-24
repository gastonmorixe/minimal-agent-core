/**
 * Todo 005: a plain chat reply that completed, on a connection the provider
 * kept open. `finish_reason` ends the reply: the parser reads at most a short
 * grace for a trailing frame, then cancels the wire, so the translator yields
 * `message_stop`. A stream cut before `finish_reason` still throws, so the
 * transport tags it transient and retries.
 */

import { describe, expect, it } from "bun:test"

import {
  CHAT_REPLY_GRACE_MS,
  chatReplyComplete,
  parseSse,
} from "../utils/sse-parser.ts"
import { type OpenAIChatChunk, translateOpenAIChatStream } from "./openai-chat.ts"

const enc = new TextEncoder()
const servers: Array<{ stop: (force?: boolean) => void }> = []

function chunk(delta: Record<string, unknown>, finish: string | null): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
}

/** Frames then a socket that never closes (`cut` errors the body instead). */
function openServer(frames: string[], cut = false): { url: string } {
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch() {
      let i = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (i < frames.length) {
            c.enqueue(enc.encode(frames[i] ?? ""))
            i++
            return
          }
          if (cut) {
            c.error(new Error("socket closed"))
            return
          }
          await new Promise<void>(() => {})
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}/v1/chat/completions` }
}

async function run(url: string): Promise<string[]> {
  const res = await fetch(url, { method: "POST", body: "{}" })
  const types: string[] = []
  try {
    for await (const ev of translateOpenAIChatStream(
      parseSse<OpenAIChatChunk>(res.body!, {
        stopAfter: chatReplyComplete,
        stopGraceMs: CHAT_REPLY_GRACE_MS,
      }),
    )) {
      types.push(ev.type)
    }
  } finally {
    await res.body?.cancel().catch(() => {})
  }
  return types
}

const COMPLETE = [
  `data: ${chunk({ role: "assistant", content: "hi" }, null)}\n\n`,
  `data: ${chunk({}, "stop")}\n\n`,
  "data: [DONE]\n\n",
]

describe("005: plain chat reply complete on an open connection", () => {
  it("ends at finish_reason with [DONE] and an open socket", async () => {
    const srv = openServer(COMPLETE)
    try {
      expect(await run(srv.url)).toContain("message_stop")
    } finally {
      servers.splice(0).forEach((s) => s.stop(true))
    }
  }, 10_000)

  it("ends at finish_reason with no [DONE] and an open socket", async () => {
    const srv = openServer(COMPLETE.slice(0, 2))
    try {
      expect(await run(srv.url)).toContain("message_stop")
    } finally {
      servers.splice(0).forEach((s) => s.stop(true))
    }
  }, 10_000)

  it("throws on a stream cut before finish_reason (no message_stop)", async () => {
    const srv = openServer(COMPLETE.slice(0, 1), true)
    try {
      await expect(run(srv.url)).rejects.toThrow()
    } finally {
      servers.splice(0).forEach((s) => s.stop(true))
    }
  }, 10_000)
})
