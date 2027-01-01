/**
 * `endIsSure` of the WebSocket transport, over a local server. Only a message
 * that the caller classifies as the end makes the end sure. The loss of the
 * socket never does, with any close code.
 */

import { afterEach, expect, it } from "bun:test"

import { NetworkClient } from "./client.ts"
import type { NetworkResponse, WebSocketVerdict } from "./types.ts"
import { WebSocketTransport } from "./ws-transport.ts"

type Socket = { send(text: string): unknown; close(code?: number): void; terminate(): void }

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const EVENT = '{"type":"event"}'
const LAST = '{"type":"last"}'
const REJECT = '{"type":"reject"}'

function classify(text: string): WebSocketVerdict {
  const { type } = JSON.parse(text) as { type: string }
  if (type === "last") return { kind: "last", keep: true }
  if (type === "reject") return { kind: "reject", status: 429 }
  return { kind: "event" }
}

/** Send one request through the client. `answer` is the action of the server. */
async function open(
  answer: (socket: Socket) => void,
  extra: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("no")),
    websocket: { message: (socket) => answer(socket) },
  })
  const transport = new WebSocketTransport()
  cleanups.push(
    () => server.stop(true),
    () => transport.close(),
  )
  const client = new NetworkClient({ primary: transport, transports: new Map([["ws", transport]]) })
  const response = await client.request({
    label: "t",
    method: "POST",
    url: `http://127.0.0.1:${server.port}/`,
    body: "{}",
    protocol: "ws",
    webSocket: { connectionKey: "k", classify },
    ...extra,
  })
  return { response, transport }
}

/** Read the body to its end. Gives `failed` when the body has an error. */
const read = (response: NetworkResponse) => response.text().catch(() => "failed")

it("the terminal message: the end is sure, but not before that message", async () => {
  let socket: Socket | undefined
  const { response } = await open((s) => {
    socket = s
    s.send(EVENT)
  })
  expect(response.transport.endIsSure).toBeUndefined()
  socket!.send(LAST)
  expect(await read(response)).toBe(`data: ${EVENT}\n\ndata: ${LAST}\n\n`)
  expect(response.transport.endIsSure).toBe(true)
})

it("the terminal message is the first message: the end is sure", async () => {
  const { response } = await open((s) => void s.send(LAST))
  await read(response)
  expect(response.transport.endIsSure).toBe(true)
})

it("the terminal message, then a lost socket: the end stays sure", async () => {
  const { response } = await open((s) => {
    s.send(LAST)
    setTimeout(() => s.terminate(), 10)
  })
  await read(response)
  await Bun.sleep(30)
  expect(response.transport.endIsSure).toBe(true)
})

it("a complete error answer: the end is sure, as with END_STREAM of HTTP/2", async () => {
  const { response } = await open((s) => void s.send(REJECT))
  expect(response.status).toBe(429)
  expect(await read(response)).toBe(REJECT)
  expect(response.transport.endIsSure).toBe(true)
})

it("a `reject` after the first event: not sure, it can be a frame of a different reply", async () => {
  const { response } = await open((s) => {
    s.send(EVENT)
    s.send(REJECT)
  })
  expect(await read(response)).toBe(`data: ${EVENT}\n\ndata: ${REJECT}\n\n`)
  expect(response.transport.endIsSure).toBeUndefined()
})

for (const code of [1000, 1001, 1011, 4000]) {
  it(`close ${code} after an event: the body ends, and the end is not sure`, async () => {
    const { response } = await open((s) => {
      s.send(EVENT)
      s.close(code)
    })
    expect(await read(response)).toBe(`data: ${EVENT}\n\n`)
    expect(response.transport.endIsSure).toBeUndefined()
  })
}

it("a lost socket (1006): the body ends, and the end is not sure", async () => {
  const { response } = await open((s) => {
    s.send(EVENT)
    setTimeout(() => s.terminate(), 20)
  })
  expect(await read(response)).toBe(`data: ${EVENT}\n\n`)
  expect(response.transport.endIsSure).toBeUndefined()
})

it("the host closes the socket: the end is not sure", async () => {
  const { response, transport } = await open((s) => void s.send(EVENT))
  transport.close("k")
  expect(await read(response)).toBe(`data: ${EVENT}\n\n`)
  expect(response.transport.endIsSure).toBeUndefined()
})

it("an abort: the end is not sure", async () => {
  const abort = new AbortController()
  const { response } = await open((s) => void s.send(EVENT), { signal: abort.signal })
  abort.abort()
  expect(await read(response)).toBe("failed")
  expect(response.transport.endIsSure).toBeUndefined()
})

it("a timeout: the end is not sure", async () => {
  const { response } = await open((s) => void s.send(EVENT), { timeoutMs: 200 })
  expect(await read(response)).toBe("failed")
  expect(response.transport.endIsSure).toBeUndefined()
})
