/**
 * Replies that the consumer cancels, reads late or never reads (todo 016).
 *
 * A reply with no reader yet can be a live one. So a new turn never cancels it
 * and never uses its prefix: it is a fork, and a debug line tells about it.
 *
 * @module network/delta-proxy-transport.abandoned.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  clearDeltaSessions,
  commitDeltaTurn,
  createEmptyDeltaSessionState,
  DELTA_PROXY_RESPONSE_HEADER,
  type DeltaEnvelope,
  getDeltaSession,
  markDeltaDirty,
  openPlaintextDeltaReader,
  setDeltaSession,
  splitDeltaSseStream,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"

import { NetworkClient } from "./client.ts"
import { withDeltaProxyTransport } from "./delta-proxy-transport.ts"
import { NetworkResponse } from "./types.ts"

const SID = "s"
const FORK_LINE = "delta-proxy.fork-in-flight"
const ENCODINGS = [null, "gzip"] as const
const Q1 = [{ role: "user", content: "q1" }]
const Q2 = [...Q1, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }]
const Q3 = [...Q2, { role: "assistant", content: "a2" }, { role: "user", content: "q3" }]

const line = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
const text = (content: string, finish: string | null = null): string =>
  line({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })
/** The end of a reply, with the commit of the proxy. */
const end = (content: string, hash: string, len: number): string =>
  `${text(content, "stop")}data: [DONE]\n\n${line({ type: "delta.done", turn_id: "t", prefix_hash: hash, prefix_len: len })}`

const session = () => getDeltaSession(`native\0${SID}`)

/** An upstream body that the test controls. */
function openBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const state = { canceled: false }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      state.canceled = true
    },
  })
  const send = (part: string): void => controller.enqueue(new TextEncoder().encode(part))
  return { body, state, send, close: () => controller.close() }
}

type Body = string | ReadableStream<Uint8Array>

/** The overlay on a fake proxy that gives one body for each request, in order. */
function setup(
  bodies: ReadonlyArray<Body | Promise<Body>>,
  encoding: string | null = null,
  sseTimeout?: () => AbortSignal,
) {
  const sent: DeltaEnvelope[] = []
  const events: LogEvent[] = []
  const network = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req) => {
        const index = sent.push(JSON.parse(String(req.body)) as DeltaEnvelope) - 1
        const body = await bodies[index]
        if (body === undefined) throw new Error(`no body for request ${index}`)
        return new NetworkResponse({
          status: 200,
          headers: {
            [DELTA_PROXY_RESPONSE_HEADER]: "1",
            ...(encoding ? { "content-encoding": encoding } : {}),
          },
          body: typeof body === "string" ? new Response(body).body : body,
          transport: { id: "fake" },
        })
      },
    },
  })
  const client = withDeltaProxyTransport(network, {
    proxy: { endpoint: "https://proxy.example.com" },
    sessionId: SID,
    providerId: "p",
    diagnostics: createDiagnostics({ emit: (e) => events.push(e) }, { sessionId: SID }),
    ...(sseTimeout ? { sseTimeout } : {}),
  })
  const turn = (messages: unknown[]) =>
    client.request({
      label: "native.chat",
      method: "POST",
      url: "https://up.example.com/v1/chat/completions",
      body: JSON.stringify({ model: "m", stream: true, messages }),
    })
  /** One turn that the consumer reads to its end, with its commit. */
  const complete = async (messages: unknown[]): Promise<string> => {
    const reply = await (await turn(messages)).text()
    await session()?.pendingCommit
    return reply
  }
  const forkLines = () => events.filter((e) => e.source === FORK_LINE).length
  return { sent, turn, complete, forkLines }
}

afterEach(() => {
  clearDeltaSessions()
})

describe("a cancel before the first byte", () => {
  for (const encoding of ENCODINGS) {
    it(`frees the session, and the next turn is a delta (${encoding ?? "no encoding"})`, async () => {
      const open = openBody()
      const { sent, turn, complete, forkLines } = setup(
        [end("a1", "h1", 2), open.body, end("a2", "h2", 4)],
        encoding,
      )
      await complete(Q1)
      const res = await turn(Q2)
      const pump = session()?.pendingCommit
      await res.body.cancel()
      await pump
      expect(open.state.canceled).toBe(true)
      expect(session()?.inFlight).toBe(false)

      await complete(Q2)
      expect(sent[2]).toMatchObject({ session_id: SID, prefix_len: 2, prefix_hash: "h1" })
      expect(forkLines()).toBe(0)
    })
  }

  it("stops the wait for the gzip mark, also after its first byte", async () => {
    for (const first of [undefined, "\x1f"]) {
      const open = openBody()
      if (first) open.send(first)
      let completed = 0
      const split = splitDeltaSseStream({
        rawBody: open.body,
        contentEncoding: "gzip",
        isProxyResponse: true,
        onComplete: () => {
          completed++
        },
      })
      await split.downstreamBody.cancel()
      await split.done
      expect([open.state.canceled, completed]).toEqual([true, 1])
    }
  })

  it("openPlaintextDeltaReader rejects on the abort signal and cancels the body", async () => {
    const open = openBody()
    const abort = new AbortController()
    const pending = openPlaintextDeltaReader(open.body, "gzip", abort.signal)
    abort.abort(new DOMException("stop", "AbortError"))
    await expect(pending).rejects.toThrow("stop")
    expect(open.state.canceled).toBe(true)
  })
})

describe("a new turn while a reply is open", () => {
  for (const encoding of ENCODINGS) {
    it(`keeps a reply that has its headers and no reader yet (${encoding ?? "no encoding"})`, async () => {
      const open = openBody()
      const { sent, turn, complete, forkLines } = setup(
        [end("a1", "h1", 2), open.body, end("b2", "h-fork", 4), end("a3", "h3", 6)],
        encoding,
      )
      await complete(Q1)

      // Turn 1 has its headers, and its adapter did not start to read.
      const first = await turn(Q2)
      expect(first.body.locked).toBe(false)
      expect(await (await turn(Q2)).text()).toContain("b2")
      expect(open.state.canceled).toBe(false)
      expect(forkLines()).toBe(1)

      // Now turn 1 is read, and it gives its complete reply.
      const reading = first.text()
      open.send(text("a"))
      open.send(end("2", "h2", 4))
      open.close()
      expect(await reading).toBe(`${text("a")}${text("2", "stop")}data: [DONE]\n\n`)
      await session()?.pendingCommit

      // The two turns shared no prefix and no wire session.
      expect(sent[1]).toMatchObject({ session_id: SID, prefix_len: 2, prefix_hash: "h1" })
      expect(sent[2]).toMatchObject({ prefix_len: 0, prefix_hash: "" })
      expect(sent[2]?.session_id).toStartWith(`${SID}:fork:`)
      expect(sent[2]?.messages).toHaveLength(3)

      // The commit of turn 1 is the state of the session.
      await complete(Q3)
      expect(sent[3]).toMatchObject({ session_id: SID, prefix_len: 4, prefix_hash: "h2" })
    })
  }

  it("keeps the bytes that arrived before the first read", async () => {
    const open = openBody()
    const { sent, turn } = setup([open.body, end("b", "h-fork", 2)])
    const first = await turn(Q1)
    open.send(text("early "))
    await Bun.sleep(0)
    await (await turn(Q1)).text()
    open.send(end("late", "h1", 2))
    open.close()
    expect(await first.text()).toBe(`${text("early ")}${text("late", "stop")}data: [DONE]\n\n`)
    expect(sent[1]?.session_id).toStartWith(`${SID}:fork:`)
  })

  it("is a fork while a slow reply is read, and before the headers", async () => {
    const open = openBody()
    let giveHeaders!: (body: Body) => void
    const late = new Promise<Body>((resolve) => {
      giveHeaders = resolve
    })
    const { sent, turn, complete, forkLines } = setup([
      open.body,
      end("b", "h-fork", 2),
      late,
      end("c", "h-fork", 4),
    ])
    const reading = (await turn(Q1)).text()
    await (await turn(Q1)).text()
    expect(open.state.canceled).toBe(false)
    open.send(end("a1", "h1", 2))
    open.close()
    expect(await reading).toContain("a1")
    await session()?.pendingCommit

    const waiting = complete(Q2)
    await (await turn(Q2)).text()
    giveHeaders(end("a2", "h2", 4))
    expect(await waiting).toContain("a2")

    expect(sent.map((e) => [e.session_id === SID, e.prefix_len])).toEqual([
      [true, 0],
      [false, 0],
      [true, 2],
      [false, 0],
    ])
    expect(forkLines()).toBe(2)
    expect(session()?.serverPrefixHash).toBe("h2")
  })

  // Known limit, open in todo 016: nothing tells such a reply from a live one.
  it("forks each turn with a debug line while nobody reads or cancels a reply", async () => {
    const open = openBody()
    const { sent, turn, complete, forkLines } = setup([
      end("a1", "h1", 2),
      open.body,
      end("b", "h-fork", 4),
      end("c", "h-fork", 4),
      end("a2", "h2", 4),
    ])
    await complete(Q1)
    const left = await turn(Q2)
    const pump = session()?.pendingCommit
    for (const count of [1, 2]) {
      await (await turn(Q2)).text()
      expect(sent.at(-1)?.session_id).toStartWith(`${SID}:fork:`)
      expect(forkLines()).toBe(count)
    }
    expect(session()?.inFlight).toBe(true)

    // A late cancel frees the session, and the prefix is still there.
    await left.body.cancel()
    await pump
    await complete(Q2)
    expect(sent[4]).toMatchObject({ session_id: SID, prefix_len: 2, prefix_hash: "h1" })
  })
})

describe("the owner of a turn", () => {
  for (const how of ["commits", "fails"] as const) {
    it(`an old turn that ${how} late does not change a newer turn`, async () => {
      const old = openBody()
      const open = openBody()
      const { turn } = setup([old.body, open.body])
      const first = await turn(Q1)
      const oldPump = session()?.pendingCommit
      // The store can remove a state (LRU) while its turn is open.
      clearDeltaSessions()
      const second = await turn(Q1)
      const owner = session()?.inFlightOwner
      expect(owner).toBeDefined()

      if (how === "commits") old.send(end("old", "h-old", 2))
      old.close()
      await first.text()
      await oldPump
      expect(session()).toMatchObject({
        inFlight: true,
        inFlightOwner: owner,
        replyComplete: false,
        dirty: false,
        serverPrefixHash: "",
      })

      open.send(end("new", "h-new", 2))
      open.close()
      await second.text()
      await session()?.pendingCommit
      expect(session()).toMatchObject({ inFlight: false, serverPrefixHash: "h-new" })
    })
  }

  it("the grace of an old turn that ends late does not set noDeltaDone on a newer turn", async () => {
    const old = openBody()
    const open = openBody()
    const grace = new AbortController()
    const { turn } = setup([old.body, open.body], null, () => grace.signal)
    const first = await turn(Q1)
    const oldPump = session()?.pendingCommit
    // A complete reply with no `delta.done`: only the grace ends it.
    old.send(`${text("old", "stop")}data: [DONE]\n\n`)
    await first.text()
    clearDeltaSessions()
    await turn(Q1)
    const owner = session()?.inFlightOwner

    grace.abort()
    await oldPump
    expect(old.state.canceled).toBe(true)
    expect(session()?.noDeltaDone).toBeUndefined()
    expect(session()).toMatchObject({ inFlight: true, inFlightOwner: owner, dirty: false })
  })

  it("late headers of an old turn do not replace the pending commit of a newer turn", async () => {
    const old = Promise.withResolvers<Body>()
    const { turn } = setup([old.promise, openBody().body])
    const first = turn(Q1)
    clearDeltaSessions()
    await turn(Q1)
    const pump = session()?.pendingCommit
    expect(pump).toBeDefined()

    old.resolve(openBody().body)
    await first
    expect(session()?.pendingCommit).toBe(pump)
  })

  it("a late network error of an old turn does not end a newer turn", async () => {
    const old = Promise.withResolvers<Body>()
    const { turn } = setup([old.promise, openBody().body])
    const first = turn(Q1)
    clearDeltaSessions()
    await turn(Q1)
    const owner = session()?.inFlightOwner

    old.reject(new Error("socket closed"))
    await expect(first).rejects.toThrow("socket closed")
    expect(session()).toMatchObject({ inFlight: true, inFlightOwner: owner, dirty: false })
  })

  it("commitDeltaTurn and markDeltaDirty ignore an owner that is not the present one", () => {
    const done = { type: "delta.done", turn_id: "t", prefix_hash: "h-new", prefix_len: 2 } as const
    const state = createEmptyDeltaSessionState()
    Object.assign(state, { inFlight: true, inFlightOwner: "new", serverPrefixHash: "h" })
    setDeltaSession("o", state)
    commitDeltaTurn("o", Q1, done, { ownerId: "old" })
    commitDeltaTurn("o", Q1, { ...done, prefix_hash: "", prefix_len: 0 }, { ownerId: "old" })
    markDeltaDirty("o", { ownerId: "old", notProxy: true })
    expect(getDeltaSession("o")).toMatchObject({
      inFlight: true,
      inFlightOwner: "new",
      serverPrefixHash: "h",
      dirty: false,
    })
    commitDeltaTurn("o", Q1, done, { ownerId: "new" })
    markDeltaDirty("o", { ownerId: "new", notProxy: true })
    expect(getDeltaSession("o")).toMatchObject({
      inFlight: false,
      serverPrefixHash: "h-new",
      dirty: false,
    })
  })
})
