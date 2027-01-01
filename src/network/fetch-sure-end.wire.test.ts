/** `endIsSure` of the HTTP/1.1 transport, for each form of a body, over a raw TCP server. */

import { type AddressInfo, createServer } from "node:net"

import { expect, it } from "bun:test"

import { FetchTransport } from "./fetch-transport.ts"

for (const [name, sure, head, body] of [
  ["content-length", true, "content-length: 1\r\n", "x"],
  ["chunked", true, "transfer-encoding: chunked\r\n", "1\r\nx\r\n0\r\n\r\n"],
  ["no length and no chunks", false, "connection: close\r\n", "x"],
] as const) {
  it(`${name}: sure end ${sure}`, async () => {
    const server = createServer((socket) => {
      socket.once("data", () => socket.end(`HTTP/1.1 200 OK\r\n${head}\r\n${body}`))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const res = await new FetchTransport().request({ id: "1", label: "t", method: "GET", url })
    expect(await res.text()).toBe("x")
    expect(res.transport.endIsSure === true).toBe(sure)
    server.close()
  })
}
