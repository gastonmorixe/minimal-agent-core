/**
 * Tests of the `ws` transport against local servers on 127.0.0.1.
 *
 * `serve` is a normal WebSocket server. `rawServer` speaks TCP, for a refused
 * handshake, a handshake with no answer, and a socket that does not answer a
 * ping.
 *
 * @module network/ws-transport.test
 */

import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { NetworkClient as PluginNetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import { processDiagnostics } from "../diagnostics/hub.ts"
import { classifyError } from "../llm/transport/retry-policy.ts"
import { _resetNetDbgSessionDirForTest } from "../logging/net-dbg.ts"

import { createDefaultNetworkClient, NetworkClient, withRequestDiagnostics } from "./client.ts"
import { createNetDebugObserver } from "./net-dbg-observer.ts"
import type { NetworkRequest, NetworkResponse, WebSocketVerdict } from "./types.ts"
import { WebSocketTransport, type WebSocketTransportOptions } from "./ws-transport.ts"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Set an environment variable until the test ends. */
function setEnv(name: string, value: string | undefined): void {
  const previous = process.env[name]
  const apply = (v: string | undefined): void => {
    if (v === undefined) delete process.env[name]
    else process.env[name] = v
  }
  apply(value)
  cleanups.push(() => apply(previous))
}

type Reply = { send(message: unknown): void; close(code?: number): void; terminate(): void }
type ServerSeen = {
  url: string
  messages: string[]
  headers: Headers[]
  closed: number
  opened: number
  sockets: Reply[]
}

/** A WebSocket server. `onMessage` answers each client message. */
function serve(onMessage: (reply: Reply, text: string, n: number) => void): ServerSeen {
  const seen: ServerSeen = {
    url: "",
    messages: [],
    headers: [],
    closed: 0,
    opened: 0,
    sockets: [],
  }
  const server = Bun.serve<Reply>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      seen.headers.push(request.headers)
      const ok = srv.upgrade(request, {
        data: {} as Reply,
        headers: { "x-quota": String(seen.headers.length) },
      })
      return ok ? undefined : new Response("no upgrade", { status: 400 })
    },
    websocket: {
      open(ws) {
        seen.opened++
        ws.data.send = (message) => {
          ws.send(typeof message === "string" ? message : JSON.stringify(message))
        }
        ws.data.close = (code) => ws.close(code)
        ws.data.terminate = () => ws.terminate()
        seen.sockets.push(ws.data)
      },
      message(ws, message) {
        const text = String(message)
        seen.messages.push(text)
        onMessage(ws.data, text, seen.messages.length)
      },
      close() {
        seen.closed++
      },
    },
  })
  seen.url = `http://127.0.0.1:${server.port}/v1/responses`
  cleanups.push(() => server.stop(true))
  return seen
}

/**
 * A TCP server. `answer` gets the handshake text and gives the raw answer. The
 * server ends the socket after a refusal, but not with `hold`.
 */
function rawServer(
  answer: (request: string) => string | undefined,
  frames: string[] = [],
  hold = false,
) {
  const seen = {
    url: "",
    opened: 0,
    closed: 0,
    handshakes: 0,
    frames: 0,
    sockets: [] as { end(): void; terminate(): void }[],
  }
  const upgraded = new WeakSet<object>()
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        seen.opened++
        seen.sockets.push(socket)
      },
      data(socket, chunk) {
        if (upgraded.has(socket)) {
          seen.frames++
          const text = frames.shift()
          if (text)
            socket.write(Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]))
          return
        }
        seen.handshakes++
        const out = answer(chunk.toString())
        if (!out) return
        socket.write(out)
        if (out.startsWith("HTTP/1.1 101")) upgraded.add(socket)
        else if (!hold) socket.end()
      },
      close() {
        seen.closed++
      },
    },
  })
  seen.url = `http://127.0.0.1:${server.port}/v1/responses`
  cleanups.push(() => server.stop(true))
  return seen
}

function accept(request: string): string {
  const key = /sec-websocket-key: (.*)\r/i.exec(request)?.[1] ?? ""
  const hash = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
  return `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash.digest("base64")}\r\n\r\n`
}

function transportWith(options: WebSocketTransportOptions = {}): WebSocketTransport {
  const transport = new WebSocketTransport(options)
  cleanups.push(() => transport.close())
  return transport
}

/** The test protocol: the message `type` is the verdict. */
function classify(text: string): WebSocketVerdict {
  const m = JSON.parse(text) as { type: string; keep?: boolean; status?: number }
  if (m.type === "meta" || m.type === "event") return { kind: m.type }
  if (m.type === "last") return { kind: "last", keep: m.keep !== false }
  return { kind: "reject", status: m.status ?? 400, headers: { "x-quota-used": "100" } }
}

function wsRequest(
  url: string,
  extra: Partial<NetworkRequest> & { expect?: string; key?: string } = {},
) {
  const { expect: expectConnectionId, key: connectionKey = "k", ...rest } = extra
  return {
    id: "r1",
    label: "test.ws",
    method: "POST" as const,
    url,
    headers: { authorization: "Bearer secret-token", "x-custom": "yes" },
    body: '{"type":"response.create"}',
    protocol: "ws" as const,
    webSocket: {
      connectionKey,
      classify,
      ...(expectConnectionId ? { expectConnectionId } : {}),
    },
    ...rest,
  }
}

async function until(check: () => boolean): Promise<void> {
  const end = performance.now() + 3_000
  while (!check()) {
    if (performance.now() > end) throw new Error("timeout: the condition did not become true")
    await Bun.sleep(2)
  }
}

/** The rejection of `promise`. Fails when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  const settled = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  if (settled === undefined) throw new Error("the promise did not reject")
  return settled as Error & { code?: string }
}

/** Send one request, read it to its end, and give the id of its socket. */
async function complete(transport: WebSocketTransport, url: string): Promise<string> {
  const response = await transport.request(wsRequest(url))
  await response.text()
  return response.transport.connectionId!
}

const lastOnly = (reply: Reply): void => reply.send({ type: "last" })
const eventOnly = (reply: Reply): void => reply.send({ type: "event" })

describe("WebSocketTransport: a normal reply", () => {
  it("gives the messages as SSE frames in sequence, and sends the headers and the body", async () => {
    const server = serve((reply) => {
      reply.send({ type: "meta", n: 1 })
      reply.send('{"type":"event",\r\n"n":2}')
      reply.send({ type: "meta", n: 3 })
      reply.send({ type: "last", n: 4 })
    })
    const response = await transportWith().request(wsRequest(server.url))

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    expect(response.headers.get("x-quota")).toBe("1")
    expect(response.transport).toMatchObject({ id: "ws", protocol: "ws", reused: false })
    expect(await response.text()).toBe(
      'data: {"type":"meta","n":1}\n\n' +
        'data: {"type":"event",  "n":2}\n\n' +
        'data: {"type":"meta","n":3}\n\n' +
        'data: {"type":"last","n":4}\n\n',
    )
    expect(server.messages).toEqual(['{"type":"response.create"}'])
    expect(server.headers[0]!.get("authorization")).toBe("Bearer secret-token")
    expect(server.headers[0]!.get("x-custom")).toBe("yes")
  })

  it("does not start the response on a `meta` message", async () => {
    const server = serve((reply) => reply.send({ type: "meta" }))
    let resolved = false
    const pending = transportWith()
      .request(wsRequest(server.url))
      .then((r) => {
        resolved = true
        return r
      })
    await until(() => server.messages.length === 1)
    await Bun.sleep(30)
    expect(resolved).toBe(false)
    server.sockets[0]!.send({ type: "last" })
    expect(await (await pending).text()).toBe('data: {"type":"meta"}\n\ndata: {"type":"last"}\n\n')
  })

  it("uses the same socket again, with the same id and no old handshake headers", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    const id = await complete(transport, server.url)
    expect(transport.status("k")).toEqual({ connectionId: id, busy: false })

    const second = await transport.request(wsRequest(server.url, { expect: id }))
    await second.text()
    expect(second.transport).toMatchObject({ connectionId: id, reused: true })
    expect(second.headers.get("x-quota")).toBeNull()
    expect(server.opened).toBe(1)
    expect(server.messages).toHaveLength(2)
  })

  it("closes the socket after a `last` with `keep: false`", async () => {
    const server = serve((reply) => reply.send({ type: "last", keep: false }))
    const transport = transportWith()
    await complete(transport, server.url)
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  it("keeps one socket for each key", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    await complete(transport, server.url)
    await (await transport.request(wsRequest(server.url, { key: "other" }))).text()
    expect(server.opened).toBe(2)
    expect(transport.status("k")!.connectionId).not.toBe(transport.status("other")!.connectionId)
  })

  it("refuses a request with no `webSocket` options or with a binary body", async () => {
    const { webSocket: _, ...bare } = wsRequest("http://127.0.0.1:1/")
    expect((await rejection(transportWith().request(bare))).message).toContain("webSocket")
    const binary = { ...wsRequest("http://127.0.0.1:1/"), body: new Uint8Array(1) }
    expect((await rejection(transportWith().request(binary))).message).toContain("body")
  })
})

describe("WebSocketTransport: busy and gone", () => {
  it("throws `ws_busy` while the socket connects and while a reply is open", async () => {
    const server = serve(eventOnly)
    const transport = transportWith()
    const first = transport.request(wsRequest(server.url))
    expect(transport.status("k")?.busy).toBe(true)
    expect((await rejection(transport.request(wsRequest(server.url)))).code).toBe("ws_busy")

    const open = await first
    expect(transport.status("k")?.busy).toBe(true)
    expect((await rejection(transport.request(wsRequest(server.url)))).code).toBe("ws_busy")
    expect(server.messages).toHaveLength(1)

    server.sockets[0]!.send({ type: "last" })
    await open.text()
    expect(transport.status("k")?.busy).toBe(false)
  })

  it("throws `ws_connection_gone` for a different id, and nothing goes out", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    const id = await complete(transport, server.url)
    const error = await rejection(transport.request(wsRequest(server.url, { expect: "old" })))
    expect(error.code).toBe("ws_connection_gone")
    await Bun.sleep(30)
    expect(server.messages).toHaveLength(1)
    expect(server.opened).toBe(1)
    // The open socket stays usable.
    expect(transport.status("k")).toEqual({ connectionId: id, busy: false })
  })

  it("throws `ws_connection_gone` with no socket at all, and does not connect", async () => {
    const server = serve(lastOnly)
    const error = await rejection(transportWith().request(wsRequest(server.url, { expect: "x" })))
    expect(error.code).toBe("ws_connection_gone")
    await Bun.sleep(30)
    expect(server.opened).toBe(0)
  })

  it("forgets an idle socket that the server closed", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    const id = await complete(transport, server.url)
    server.sockets[0]!.close(1000)
    await until(() => transport.status("k") === undefined)
    const error = await rejection(transport.request(wsRequest(server.url, { expect: id })))
    expect(error.code).toBe("ws_connection_gone")
    expect(await complete(transport, server.url)).not.toBe(id)
  })

  it("closes an idle socket when a message comes that belongs to no request", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    const id = await complete(transport, server.url)
    server.sockets[0]!.send({ type: "event", late: true })
    await until(() => server.closed === 1)
    expect(transport.status("k")).toBeUndefined()

    const next = await transport.request(wsRequest(server.url))
    expect(await next.text()).toBe('data: {"type":"last"}\n\n')
    expect(next.transport.connectionId).not.toBe(id)
    expect(server.opened).toBe(2)
  })

  it("rejects when an old message comes before the new request is sent", async () => {
    // The server answers the ping with a message and not with a pong.
    const server = rawServer(accept, ['{"type":"last"}', '{"type":"event"}'])
    let clock = 0
    const transport = transportWith({ now: () => clock, pongTimeoutMs: 60_000 })
    await complete(transport, server.url)
    clock = 31_000
    const error = await rejection(transport.request(wsRequest(server.url)))
    expect(error.code).toBe("ws_connection_gone")
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
    // Frame 1 is the first body, frame 2 is the ping. The new body did not go out.
    expect(server.frames).toBe(2)
  })

  it("the late close of an old socket keeps the new socket of the same key", async () => {
    // Frame 2 is the close frame. The server does not answer it.
    const server = rawServer(accept, ['{"type":"last"}', "", '{"type":"last"}'])
    const transport = transportWith()
    const old = await complete(transport, server.url)
    transport.close("k")
    await until(() => server.frames === 2)
    const id = await complete(transport, server.url)
    expect(id).not.toBe(old)

    server.sockets[0]!.end()
    await until(() => server.closed === 1)
    await Bun.sleep(50)
    expect(transport.status("k")).toEqual({ connectionId: id, busy: false })
  })

  it("tags its errors so that core sees a transient error", async () => {
    const error = await rejection(transportWith().request(wsRequest("http://127.0.0.1:1/")))
    expect(error.code).toBe("ws_connect_failed")
    expect(classifyError(error)?.errorClass).toBe("transient")
  })
})

describe("WebSocketTransport: the handshake", () => {
  for (const status of [401, 426, 429, 503]) {
    it(`gives the status, the headers and the body of a refusal with ${status}`, async () => {
      const server = rawServer(
        () =>
          `HTTP/1.1 ${status} No\r\ncontent-type: application/json\r\nretry-after: 7\r\ncontent-length: 15\r\n\r\n{"error":"lim"}`,
      )
      const transport = transportWith()
      const response = await transport.request(wsRequest(server.url))
      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("7")
      expect(response.headers.get("content-type")).toBe("application/json")
      expect(response.transport).toMatchObject({ id: "ws", handshakeRefused: true })
      expect(await response.text()).toBe('{"error":"lim"}')
      expect(transport.status("k")).toBeUndefined()
      await until(() => server.closed === 1)
    })
  }

  it("keeps at most 64 KB of the body of a refusal", async () => {
    const size = 200_000
    const server = rawServer(
      () => `HTTP/1.1 500 No\r\ncontent-length: ${size}\r\n\r\n${"x".repeat(size)}`,
    )
    const response = await transportWith().request(wsRequest(server.url))
    expect(response.status).toBe(500)
    expect((await response.text()).length).toBe(64 * 1024)
  })

  it("throws `ws_connect_failed` when the server answers 200 and not 101", async () => {
    const server = rawServer(() => "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi")
    const transport = transportWith()
    const error = await rejection(transport.request(wsRequest(server.url)))
    expect(error.code).toBe("ws_connect_failed")
    expect(error.message).toContain("200")
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  const partBody = "HTTP/1.1 401 No\r\nretry-after: 7\r\ncontent-length: 99\r\n\r\npart"

  it("keeps the status of a refusal when its body ends with a reset", async () => {
    const server = rawServer(() => partBody, [], true)
    const pending = transportWith().request(wsRequest(server.url))
    await until(() => server.handshakes === 1)
    await Bun.sleep(200)
    server.sockets[0]!.terminate()
    const response = await pending
    expect(response.status).toBe(401)
    expect(response.headers.get("retry-after")).toBe("7")
    expect(response.transport.handshakeRefused).toBe(true)
    expect(await response.text()).toBe("part")
  })

  it("gives the refusal when its body does not end in the time limit", async () => {
    const server = rawServer(() => partBody, [], true)
    const response = await transportWith({ connectTimeoutMs: 2_000 }).request(wsRequest(server.url))
    expect(response.status).toBe(401)
    expect(await response.text()).toBe("part")
  })

  it("throws `ws_connect_timeout` when the server does not answer", async () => {
    const server = rawServer(() => undefined)
    const transport = transportWith({ connectTimeoutMs: 300 })
    const error = await rejection(transport.request(wsRequest(server.url)))
    expect(error.code).toBe("ws_connect_timeout")
    expect(transport.status("k")).toBeUndefined()
    // On a slow machine the limit can end before the server has the connection.
    await until(() => server.closed === server.opened)
  })
})

describe("WebSocketTransport: reject and close", () => {
  it("gives the status and the message of a `reject` before the first event", async () => {
    const server = serve((reply) => {
      reply.send({ type: "meta" })
      reply.send({ type: "error", status: 429 })
    })
    const transport = transportWith()
    const response = await transport.request(wsRequest(server.url))
    expect(response.status).toBe(429)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(response.headers.get("x-quota-used")).toBe("100")
    expect(response.transport.handshakeRefused).toBeUndefined()
    expect(await response.json()).toEqual({ type: "error", status: 429 })
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  it("puts a `reject` after the first event in the body, then ends the body", async () => {
    const server = serve((reply) => {
      reply.send({ type: "event" })
      reply.send({ type: "error", status: 500 })
    })
    const transport = transportWith()
    const response = await transport.request(wsRequest(server.url))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(
      'data: {"type":"event"}\n\ndata: {"type":"error","status":500}\n\n',
    )
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  it("throws `ws_closed_before_event` when the socket closes before the first event", async () => {
    const server = serve((reply) => {
      reply.send({ type: "meta" })
      reply.close(1009)
    })
    const error = await rejection(transportWith().request(wsRequest(server.url)))
    expect(error.code).toBe("ws_closed_before_event")
    expect(error.message).toContain("1009")
  })

  it("ends the body with no error when the socket closes after the first event", async () => {
    const server = serve((reply) => {
      reply.send({ type: "event" })
      reply.terminate()
    })
    const transport = transportWith()
    const response = await transport.request(wsRequest(server.url))
    expect(await response.text()).toBe('data: {"type":"event"}\n\n')
    expect(transport.status("k")).toBeUndefined()
  })

  it("closes the socket and rejects when `classify` throws", async () => {
    const server = serve((reply) => reply.send("not json"))
    const error = await rejection(transportWith().request(wsRequest(server.url)))
    expect(error).toBeInstanceOf(SyntaxError)
    await until(() => server.closed === 1)
  })
})

describe("WebSocketTransport: abort and cancel", () => {
  const reason = new Error("stopped by the user")

  it("sends nothing when the signal is already aborted", async () => {
    const server = serve(lastOnly)
    const request = wsRequest(server.url, { signal: AbortSignal.abort(reason) })
    expect(await rejection(transportWith().request(request))).toBe(reason)
    expect(server.opened).toBe(0)
  })

  it("aborts while it connects", async () => {
    const server = rawServer(() => undefined)
    const transport = transportWith()
    const abort = new AbortController()
    const pending = rejection(transport.request(wsRequest(server.url, { signal: abort.signal })))
    await until(() => server.handshakes === 1)
    abort.abort(reason)
    expect(await pending).toBe(reason)
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  it("aborts before the first event", async () => {
    const server = serve(() => {})
    const transport = transportWith()
    const abort = new AbortController()
    const pending = rejection(transport.request(wsRequest(server.url, { signal: abort.signal })))
    await until(() => server.messages.length === 1)
    abort.abort(reason)
    expect(await pending).toBe(reason)
    await until(() => server.closed === 1)
    expect(transport.status("k")).toBeUndefined()
  })

  it("aborts in the stream: the body fails with the reason", async () => {
    const server = serve(eventOnly)
    const transport = transportWith()
    const abort = new AbortController()
    const response = await transport.request(wsRequest(server.url, { signal: abort.signal }))
    const reader = response.body.getReader()
    await reader.read()
    abort.abort(reason)
    expect(await rejection(reader.read())).toBe(reason)
    await until(() => server.closed === 1)
    expect(transport.status("k")).toBeUndefined()
  })

  it("does not close an idle socket when an old signal aborts", async () => {
    const server = serve(lastOnly)
    const transport = transportWith()
    const abort = new AbortController()
    const response = await transport.request(wsRequest(server.url, { signal: abort.signal }))
    await response.text()
    abort.abort(reason)
    await Bun.sleep(20)
    expect(transport.status("k")?.busy).toBe(false)
  })

  it("obeys `timeoutMs`, alone and together with the signal of the caller", async () => {
    const server = serve(() => {})
    const transport = transportWith()
    for (const signal of [undefined, new AbortController().signal]) {
      const limited = transport.request(wsRequest(server.url, { signal, timeoutMs: 300 }))
      expect((await rejection(limited)).name).toBe("TimeoutError")
      // On a slow machine the limit can end before the server has the socket.
      await until(() => server.closed === server.opened)
    }

    const abort = new AbortController()
    const request = wsRequest(server.url, { signal: abort.signal, timeoutMs: 60_000 })
    const pending = rejection(transport.request(request))
    abort.abort(reason)
    expect(await pending).toBe(reason)
  })

  it("closes the socket when the consumer cancels the body", async () => {
    const server = serve(eventOnly)
    const transport = transportWith()
    const response = await transport.request(wsRequest(server.url))
    await response.body.cancel()
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })
})

describe("WebSocketTransport: the life of an idle socket", () => {
  it("sends a ping after a long idle time, and uses the socket when the pong comes", async () => {
    const server = serve(lastOnly)
    let clock = 0
    const transport = transportWith({ now: () => clock })
    const id = await complete(transport, server.url)
    clock = 31_000
    const response = await transport.request(wsRequest(server.url, { expect: id }))
    await response.text()
    expect(response.transport.connectionId).toBe(id)
    expect(server.opened).toBe(1)
  })

  it("throws `ws_connection_gone` when no pong comes, and does not send the body", async () => {
    const server = rawServer(accept, ['{"type":"last"}'])
    let clock = 0
    const transport = transportWith({ now: () => clock, pongTimeoutMs: 40 })
    await complete(transport, server.url)
    expect(server.frames).toBe(1)
    clock = 31_000
    const error = await rejection(transport.request(wsRequest(server.url)))
    expect(error.code).toBe("ws_connection_gone")
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
    // Frame 1 is the first body, frame 2 is the ping.
    expect(server.frames).toBe(2)
  })

  it("aborts while it waits for the pong", async () => {
    const server = rawServer(accept, ['{"type":"last"}'])
    let clock = 0
    const transport = transportWith({ now: () => clock })
    await complete(transport, server.url)
    clock = 31_000
    const abort = new AbortController()
    const pending = rejection(transport.request(wsRequest(server.url, { signal: abort.signal })))
    await until(() => server.frames === 2)
    abort.abort(new Error("stop"))
    expect((await pending).message).toBe("stop")
    await until(() => server.closed === 1)
  })

  it("closes an idle socket after `idleCloseMs`", async () => {
    const server = serve(lastOnly)
    const transport = transportWith({ idleCloseMs: 250 })
    await complete(transport, server.url)
    expect(transport.status("k")).toBeDefined()
    await until(() => server.closed === 1)
    expect(transport.status("k")).toBeUndefined()
  })

  it("an old idle limit does not close a socket that is busy again", async () => {
    const server = serve((reply, _text, n) => reply.send({ type: n === 1 ? "last" : "event" }))
    const transport = transportWith({ idleCloseMs: 300 })
    await complete(transport, server.url)
    const response = await transport.request(wsRequest(server.url))
    await Bun.sleep(400)
    expect(transport.status("k")?.busy).toBe(true)
    server.sockets[0]!.send({ type: "last" })
    expect(await response.text()).toContain('"last"')
  })

  it("does not use a socket near the 60-minute limit of the server", async () => {
    const server = serve(lastOnly)
    let clock = 0
    const transport = transportWith({ now: () => clock })
    const id = await complete(transport, server.url)
    clock = 55 * 60_000 - 1
    expect(transport.status("k")?.connectionId).toBe(id)
    clock = 55 * 60_000
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
    const error = await rejection(transport.request(wsRequest(server.url, { expect: id })))
    expect(error.code).toBe("ws_connection_gone")
    expect(await complete(transport, server.url)).not.toBe(id)
  })

  it("lets a busy socket finish after the age limit, then closes it", async () => {
    const server = serve(eventOnly)
    let clock = 0
    const transport = transportWith({ now: () => clock })
    const response = await transport.request(wsRequest(server.url))
    clock = 56 * 60_000
    expect(transport.status("k")?.busy).toBe(true)
    server.sockets[0]!.send({ type: "last" })
    expect(await response.text()).toContain('"last"')
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  it("closes the oldest idle socket at `maxSockets`, and is busy when none is idle", async () => {
    const server = serve((reply, text) => reply.send({ type: text === "hold" ? "event" : "last" }))
    let clock = 0
    const transport = transportWith({ maxSockets: 2, now: () => clock })
    const send = async (key: string, body = "x") => {
      const response = await transport.request(wsRequest(server.url, { body, key }))
      if (body !== "hold") await response.text()
    }
    await send("a")
    clock = 10
    await send("b")
    clock = 20
    await send("c")
    expect(transport.status("a")).toBeUndefined()
    expect(transport.status("b")).toBeDefined()
    await send("b", "hold")
    await send("c", "hold")
    expect((await rejection(send("d"))).code).toBe("ws_busy")
  })

  it("`close(key)` closes an idle socket and ends a busy one", async () => {
    const server = serve((reply, _text, n) => reply.send({ type: n === 1 ? "last" : "event" }))
    const transport = transportWith()
    await complete(transport, server.url)
    transport.close("k")
    expect(transport.status("k")).toBeUndefined()
    await until(() => server.closed === 1)

    const busy = await transport.request(wsRequest(server.url))
    transport.close("k")
    expect(await busy.text()).toBe('data: {"type":"event"}\n\n')
    await until(() => server.closed === 2)
  })
})

describe("WebSocketTransport: process exit", () => {
  /** Run `script` in a child. It fails when the child is alive after 5 s. */
  async function runChild(url: string, script: string): Promise<string> {
    const source = `
      import { WebSocketTransport } from ${JSON.stringify(join(import.meta.dir, "ws-transport.ts"))}
      const transport = new WebSocketTransport()
      const response = await transport.request({
        id: "r", label: "t", method: "POST", url: ${JSON.stringify(url)}, body: "x",
        webSocket: {
          connectionKey: "k",
          classify: (t) => (t.includes("last") ? { kind: "last", keep: true } : { kind: "event" }),
        },
      })
      ${script}
      console.log("done")
    `
    const child = Bun.spawn([process.execPath, "-e", source], {
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
      killSignal: "SIGKILL",
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, signal: child.signalCode, err }).toEqual({ code: 0, signal: null, err: "" })
    return out
  }

  it("an idle socket does not keep the process alive", async () => {
    const server = serve(lastOnly)
    expect(await runChild(server.url, "await response.text()")).toBe("done\n")
  }, 10_000)

  it("`close()` with an open reply leaves no handle, also when the server does not answer", async () => {
    const server = rawServer(accept, ['{"type":"event"}'])
    expect(await runChild(server.url, "await transport.close()")).toBe("done\n")
  }, 10_000)

  // A close frame with no answer keeps the process alive for 2 s.
  const timer = `const start = performance.now()
      process.on("exit", () => console.log(performance.now() - start < 1500 ? "fast" : "slow"))`

  for (const [name, script] of [
    ["an idle socket", "await transport.close()"],
    ["a socket that waits for a close frame", 'transport.close("k"); await transport.close()'],
  ] as const) {
    it(`\`close()\` with ${name} leaves no handle, also when the server does not answer`, async () => {
      const server = rawServer(accept, ['{"type":"last"}'])
      const out = await runChild(server.url, `await response.text(); ${script}; ${timer}`)
      expect(out).toBe("done\nfast\n")
    }, 10_000)
  }
})

describe("NetworkClient with the `ws` transport", () => {
  const h2 = {
    id: "http2",
    request: async (): Promise<NetworkResponse> => {
      throw new Error("the primary transport got the request")
    },
  }

  const withWs = () => ({ primary: h2, transports: new Map([["ws" as const, transportWith()]]) })

  it("gives the request and each chunk to the observers", async () => {
    const server = serve((reply) => {
      reply.send({ type: "event" })
      reply.send({ type: "last" })
    })
    const calls: string[] = []
    const client = new NetworkClient({
      ...withWs(),
      observers: [
        {
          onRequest: (req) => calls.push(`request ${req.transportHint} ${String(req.body)}`),
          onResponse: (_req, res) => calls.push(`response ${res.status}`),
          onChunk: (_req, chunk) => calls.push(new TextDecoder().decode(chunk)),
          onEnd: () => calls.push("end"),
        },
      ],
    })
    await (await client.request(wsRequest(server.url))).text()
    expect(calls).toEqual([
      'request ws {"type":"response.create"}',
      "response 200",
      'data: {"type":"event"}\n\n',
      'data: {"type":"last"}\n\n',
      "end",
    ])
  })

  it("does not use the fetch fallback when the `ws` transport throws", async () => {
    const client = new NetworkClient({
      primary: h2,
      fallback: h2,
      allowFetchFallback: true,
      transports: new Map([["ws", transportWith()]]),
    })
    const error = await rejection(client.request(wsRequest("http://127.0.0.1:1/")))
    expect(error.code).toBe("ws_connect_failed")
  })

  it("writes a net-dbg record with a redacted `Authorization` header", async () => {
    const base = join(import.meta.dir, "../../tmp")
    mkdirSync(base, { recursive: true })
    const home = mkdtempSync(join(base, "ws-netdbg-"))
    setEnv("MINIMAL_AGENT_HOME", home)
    _resetNetDbgSessionDirForTest()
    cleanups.push(() => {
      _resetNetDbgSessionDirForTest()
      rmSync(home, { recursive: true, force: true })
    })

    const server = serve(lastOnly)
    const client = new NetworkClient({
      ...withWs(),
      observers: [createNetDebugObserver({ enabled: true })],
    })
    await (await client.request(wsRequest(server.url))).text()

    const root = join(home, "net-dbg")
    const folder = join(root, readdirSync(root)[0]!)
    const files = readdirSync(folder, { recursive: true }).map(String)
    const text = (suffix: string): string => {
      const file = files.find((f) => f.endsWith(suffix))
      if (!file) throw new Error(`no ${suffix} in ${files.join(", ")}`)
      return readFileSync(join(folder, file), "utf8")
    }
    const requestMeta = text("req-meta.json")
    expect(requestMeta).not.toContain("secret-token")
    expect(requestMeta.toLowerCase()).toContain('"authorization"')
    expect(requestMeta).toContain("REDACTED")
    expect(text("req-body.txt")).toBe('{"type":"response.create"}')
    expect(text("res-body.txt")).toBe('data: {"type":"last"}\n\n')
    expect(text("res-meta.json")).toContain('"ws"')
    // The capture must not contain the pool key: a caller can put a hash in it.
    expect(requestMeta + text("res-meta.json")).not.toContain("connectionKey")
  })

  function defaultClient(transport: string | undefined): NetworkClient {
    setEnv("MINIMAL_AGENT_TRANSPORT", transport)
    // The default client reads the user config. Do not write captures from a test.
    setEnv("MINIMAL_AGENT_NET_DBG", "0")
    const client = createDefaultNetworkClient()
    cleanups.push(() => client.close())
    return client
  }

  it("the default client has `webSockets`, and its views have it too", async () => {
    const server = serve(lastOnly)
    const client = defaultClient(undefined)
    // The plugin contract accepts the real client with no cast.
    const view: PluginNetworkClient = withRequestDiagnostics(client, processDiagnostics())
    expect(view.webSockets).toBe(client.webSockets!)

    const response = await view.request(wsRequest(server.url))
    await response.text()
    expect(response.transport.id).toBe("ws")
    expect(view.webSockets!.status("k")).toEqual({
      connectionId: response.transport.connectionId!,
      busy: false,
    })
    await client.close()
    expect(view.webSockets!.status("k")).toBeUndefined()
    await until(() => server.closed === 1)
  })

  for (const value of ["fetch", "test"]) {
    it(`has no \`webSockets\` with MINIMAL_AGENT_TRANSPORT=${value}`, () => {
      expect(defaultClient(value).webSockets).toBeUndefined()
    })
  }
})
