/** `endIsSure` over the real Http2Transport and raw HTTP/2 frames. */

import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2"
import { type AddressInfo, createServer, type Server, type Socket } from "node:net"

import { afterAll, afterEach, beforeAll, expect, it, spyOn } from "bun:test"

import { NetworkClient } from "./client.ts"
import { Http2Transport } from "./http2-transport.ts"

const frame = (type: number, flags: number, id: number, body = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(9)
  head.writeUIntBE(body.length, 0, 3)
  head[3] = type
  head[4] = flags
  head.writeUInt32BE(id, 5)
  return Buffer.concat([head, body])
}
const code = (n: number) => Buffer.from([0, 0, 0, n])
const ENDS: Record<string, [boolean, (s: Socket) => void]> = {
  END_STREAM: [true, (s) => void s.write(frame(0, 1, 1))],
  "END_STREAM, then RST 0": [
    true,
    (s) => void s.write(Buffer.concat([frame(0, 1, 1), frame(3, 0, 1, code(0))])),
  ],
  "RST 0": [false, (s) => void s.write(frame(3, 0, 1, code(0)))],
  "RST 8": [false, (s) => void s.write(frame(3, 0, 1, code(8)))],
  FIN: [false, (s) => void s.end()],
  "destroyed socket": [false, (s) => void s.destroy()],
}
let server: Server
let end: (s: Socket) => void
let body = "x"

beforeAll(async () => {
  server = createServer((s) => {
    s.on("error", () => {})
    s.write(frame(4, 0, 0))
    s.once("data", () => {
      setTimeout(() => {
        s.write(
          Buffer.concat([frame(1, 4, 1, Buffer.from([0x88])), frame(0, 0, 1, Buffer.from(body))]),
        )
        setTimeout(() => end(s), 30)
      }, 30)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
})
afterAll(() => void server.close())

afterEach(() => {
  body = "x"
})

const open = (transport: Http2Transport) =>
  transport.request({
    id: "1",
    label: "t",
    method: "POST",
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    body: "{}",
  })

for (const [name, [sure, act]] of Object.entries(ENDS)) {
  it(`${name}: the body ends the same, sure end ${sure}`, async () => {
    end = act
    const transport = new Http2Transport()
    const res = await open(transport)
    expect(await res.text()).toBe("x")
    expect(res.transport.endIsSure === true).toBe(sure)
    void transport.close()
  })

  it(`${name}: a caller that is not a stream reads a complete JSON body`, async () => {
    end = act
    body = JSON.stringify({ access_token: "a", refresh_token: "new" })
    const transport = new Http2Transport()
    const client = new NetworkClient({ primary: { id: "raw", request: () => open(transport) } })
    const res = await client.request({ label: "t", method: "POST", url: "https://login.invalid/" })
    expect(await res.json()).toEqual({ access_token: "a", refresh_token: "new" })
    void transport.close()
  })
}

it("GOAWAY 2, then FIN: the body fails, and the end is not sure", async () => {
  end = (s) => {
    s.write(frame(7, 0, 0, Buffer.concat([code(1), code(2)])))
    s.end()
  }
  const transport = new Http2Transport()
  const res = await open(transport)
  expect(await res.text().catch(() => "failed")).toBe("failed")
  expect(res.transport.endIsSure).toBeUndefined()
  void transport.close()
})

it("a stream that our side destroys: the end is not sure", async () => {
  const transport = new Http2Transport()
  await transport.preconnect(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)
  const { sessions } = transport as unknown as {
    sessions: Map<string, { session: ClientHttp2Session }>
  }
  const [entry] = [...sessions.values()]
  const request = spyOn(entry?.session as ClientHttp2Session, "request")
  end = () => {
    const stream = request.mock.results[0]?.value as ClientHttp2Stream | undefined
    stream?.destroy()
  }
  const res = await open(transport)
  await res.text().catch(() => {})
  expect(request).toHaveBeenCalledTimes(1)
  expect(res.transport.endIsSure).toBeUndefined()
  void transport.close()
})
