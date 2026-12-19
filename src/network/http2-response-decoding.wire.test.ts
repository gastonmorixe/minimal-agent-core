/**
 * Wire-level check that `Http2Transport` hands callers a DECODED response
 * body, the same as Bun `fetch` (`FetchTransport`) does.
 *
 * node:http2 never decodes `content-encoding`. Before this fix a gzip error
 * body (OpenCode Go 403 "subscription ended", 2026-12-19) reached
 * `NetworkResponse.text()` as raw gzip bytes and the user saw binary garbage.
 *
 * Real h2c server on 127.0.0.1. No credentials, no public network.
 *
 * @module network/http2-response-decoding.wire.test
 */

import { createServer, type Http2Server } from "node:http2"
import { brotliCompressSync, deflateSync, zstdCompressSync } from "node:zlib"

import { afterEach, describe, expect, it } from "bun:test"

import { NetworkClient } from "./client.ts"
import { FetchTransport } from "./fetch-transport.ts"
import { Http2Transport } from "./http2-transport.ts"
import type { NetworkResponse } from "./types.ts"

const ERROR_JSON = JSON.stringify({
  error: {
    type: "permission_error",
    message: "Your OpenCode Go subscription has ended. héllo 世界",
  },
})

interface Reply {
  status: number
  headers: Record<string, string>
  /** Chunks written one by one, to cover a split gzip header. */
  chunks: Uint8Array[]
}

describe("Http2Transport decodes response content-encoding", () => {
  let server: Http2Server | undefined
  let h2: Http2Transport | undefined

  afterEach(async () => {
    await h2?.close()
    h2 = undefined
    if (server) await new Promise<void>((r) => server!.close(() => r()))
    server = undefined
  })

  async function serve(reply: Reply): Promise<NetworkResponse> {
    server = createServer((req, res) => {
      req.resume()
      req.on("end", () => {
        res.writeHead(reply.status, reply.headers)
        for (const chunk of reply.chunks) res.write(chunk)
        res.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject)
      server!.listen(0, "127.0.0.1", () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === "string") throw new Error("no addr")
    h2 = new Http2Transport({ connectTimeoutMs: 5_000 })
    const client = new NetworkClient({ primary: h2 })
    return client.request({
      label: "h2-decode-wire",
      method: "POST",
      url: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
      headers: { "content-type": "application/json", "accept-encoding": "gzip" },
      body: "{}",
    })
  }

  it("decodes a gzip 403 error body (the OpenCode Go bug)", async () => {
    const res = await serve({
      status: 403,
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      chunks: [Bun.gzipSync(ERROR_JSON)],
    })
    expect(res.status).toBe(403)
    expect(await res.text()).toBe(ERROR_JSON)
  })

  it("decodes gzip split across chunks, header bytes included", async () => {
    const gz = Bun.gzipSync(ERROR_JSON)
    const res = await serve({
      status: 403,
      headers: { "content-encoding": "gzip" },
      chunks: [gz.subarray(0, 1), gz.subarray(1, 7), gz.subarray(7)],
    })
    expect(await res.text()).toBe(ERROR_JSON)
  })

  it("decodes a gzip SSE stream chunk by chunk", async () => {
    const events = ['data: {"a":1}\n\n', 'data: {"b":2}\n\n', "data: [DONE]\n\n"]
    const gz = Bun.gzipSync(events.join(""))
    const res = await serve({
      status: 200,
      headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
      chunks: [gz],
    })
    expect(await res.text()).toBe(events.join(""))
  })

  it("decodes deflate, br and zstd", async () => {
    const cases: Array<[string, Uint8Array]> = [
      ["deflate", new Uint8Array(deflateSync(ERROR_JSON))],
      ["br", new Uint8Array(brotliCompressSync(ERROR_JSON))],
      ["zstd", new Uint8Array(zstdCompressSync(ERROR_JSON))],
    ]
    for (const [encoding, bytes] of cases) {
      const res = await serve({
        status: 500,
        headers: { "content-encoding": encoding },
        chunks: [bytes],
      })
      expect(`${encoding}: ${await res.text()}`).toBe(`${encoding}: ${ERROR_JSON}`)
      await h2?.close()
      await new Promise<void>((r) => server!.close(() => r()))
      server = undefined
      h2 = undefined
    }
  })

  it("keeps an identity body byte for byte", async () => {
    const res = await serve({
      status: 400,
      headers: { "content-type": "application/json" },
      chunks: [new TextEncoder().encode(ERROR_JSON)],
    })
    expect(await res.text()).toBe(ERROR_JSON)
  })

  it("returns an empty body for an empty gzip response, no throw", async () => {
    const res = await serve({ status: 204, headers: { "content-encoding": "gzip" }, chunks: [] })
    expect(await res.text()).toBe("")
  })

  it("passes through a plain body that lies about gzip", async () => {
    const res = await serve({
      status: 502,
      headers: { "content-encoding": "gzip" },
      chunks: [new TextEncoder().encode("Bad Gateway")],
    })
    expect(await res.text()).toBe("Bad Gateway")
  })

  it("leaves an unknown encoding as is", async () => {
    const raw = new Uint8Array([1, 2, 3, 4])
    const res = await serve({
      status: 200,
      headers: { "content-encoding": "x-custom" },
      chunks: [raw],
    })
    expect(new Uint8Array(await new Response(res.body).arrayBuffer())).toEqual(raw)
    expect(res.headers.get("content-encoding")).toBe("x-custom")
  })

  it("matches FetchTransport on the same gzip error body", async () => {
    const bun = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(Bun.gzipSync(ERROR_JSON), {
          status: 403,
          headers: { "content-encoding": "gzip", "content-type": "application/json" },
        }),
    })
    try {
      const client = new NetworkClient({ primary: new FetchTransport() })
      const res = await client.request({
        label: "fetch-decode-wire",
        method: "POST",
        url: `http://127.0.0.1:${bun.port}/`,
        headers: { "accept-encoding": "gzip" },
        body: "{}",
      })
      expect(await res.text()).toBe(ERROR_JSON)
    } finally {
      await bun.stop(true)
    }
  })
})
