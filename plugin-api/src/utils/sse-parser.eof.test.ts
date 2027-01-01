/**
 * The end of an SSE body: a last line with no newline, and the hard limit of
 * the wait after a complete reply.
 *
 * @module utils/sse-parser.eof.test
 */

import { describe, expect, it } from "bun:test"

import { anthropicReplyComplete, parseSse, SSE_DONE, SSE_FRAME_LOST } from "./sse-parser.ts"

const enc = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>

/** Read a body in `size` byte chunks: the chunks, the return value, and the `onMalformed` calls. */
async function read(bytes: Uint8Array<ArrayBuffer>, size = bytes.length || 1) {
  const lost: unknown[] = []
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size))
      c.close()
    },
  })
  const gen = parseSse<{ type?: string }>(body, {
    stopAfter: anthropicReplyComplete,
    onMalformed: (frame) => lost.push(frame),
  })
  const chunks: unknown[] = []
  let step = await gen.next()
  for (; !step.done; step = await gen.next()) chunks.push(step.value)
  return { chunks, end: step.value, lost }
}

const FIRST = 'data: {"a":1}'
const BEFORE = [{ afterStop: false }]

describe("a JSON body in place of a stream", () => {
  const BODY = { error: { code: "x" }, list: [1] }
  it("is the return value, for each form and each chunk size", async () => {
    for (const text of [JSON.stringify(BODY), JSON.stringify(BODY, null, 2)]) {
      for (const form of [text, `${text}\n`, `\r\n: wait\r\n\r\n${text.replaceAll("\n", "\r\n")}`]) {
        for (const size of [undefined, 1]) {
          expect(await read(enc(form), size)).toEqual({ chunks: [], end: { jsonBody: BODY }, lost: [] })
        }
      }
    }
  })

  it("can be a list, and can start with spaces", async () => {
    expect((await read(enc("  [1,\n2]"))).end).toEqual({ jsonBody: [1, 2] })
  })

  it("is not read above 5 MB", async () => {
    const line = `"${"x".repeat(1024 * 1024)}",\n`
    expect((await read(enc(`[${line.repeat(2)}1]`))).end).toHaveProperty("jsonBody")
    expect((await read(enc(`[${line.repeat(6)}1]`), 65_536)).end).toBeUndefined()
  })

  it("does not hide a lost frame", async () => {
    for (const text of ["data: {bad}\n\n{}", "{}\ndata: {bad}\n\n"]) {
      expect((await read(enc(text))).end).toBe(SSE_FRAME_LOST)
    }
  })

  it("is not a cut body, a stream or another text", async () => {
    for (const text of ['{"a":', "", ": wait\n\n", "<html>\n{}", `${FIRST}\n\n{}`, `{}\n${FIRST}\n\n`, "event: x\n{}"]) {
      expect((await read(enc(text))).end).toBeUndefined()
    }
  })
})

for (const [name, eol] of [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
] as const) {
  describe(`a last line with no newline, ${name}`, () => {
    const last = (line: string, size?: number) => read(enc(FIRST + eol + eol + line), size)

    it("complete JSON is a normal frame", async () => {
      for (const size of [undefined, 1]) {
        const expected = { chunks: [{ a: 1 }, { b: "é" }], end: undefined, lost: [] }
        expect(await last('data: {"b":"é"}', size)).toEqual(expected)
      }
    })

    it("[DONE] is a clean end", async () => {
      expect(await last("data: [DONE]")).toEqual({ chunks: [{ a: 1 }], end: SSE_DONE, lost: [] })
    })

    for (const cut of ['data: {"type":"content_block_delta"', "data:  ", "data:\t", "data: ", "data:", "data", "dat", "d"]) {
      it(`${JSON.stringify(cut)} is a lost frame`, async () => {
        const expected = { chunks: [{ a: 1 }], end: SSE_FRAME_LOST, lost: BEFORE }
        expect(await last(cut)).toEqual(expected)
      })
    }

    it("a cut in a multibyte character is a lost frame", async () => {
      const bytes = enc(`${FIRST}${eol}${eol}data: {"b":"é`)
      const r = await read(bytes.slice(0, -1))
      expect(r).toEqual({ chunks: [{ a: 1 }], end: SSE_FRAME_LOST, lost: BEFORE })
    })

    it("a different field or a comment is not a lost frame", async () => {
      for (const line of ["data:\r", "data: \r", "event: content_bl", "eve", ": keep", "database: 1", ""]) {
        expect((await last(line)).lost).toEqual([])
      }
    })
  })
}

describe("a malformed frame after the end of the reply", () => {
  const STOP = 'data: {"type":"message_stop"}'

  it("says that the reply was complete", async () => {
    const after = [{ afterStop: true }]
    expect((await read(enc(`${STOP}\n\ndata: {bad}\n\n`))).lost).toEqual(after)
    expect((await read(enc(`${STOP}\n\ndata: {"x`))).lost).toEqual(after)
    expect((await read(enc(`data: {bad}\n\n${STOP}\n\n`))).lost).toEqual(BEFORE)
  })

  it("the end event itself can have no newline", async () => {
    expect(await read(enc(STOP))).toEqual({
      chunks: [{ type: "message_stop" }],
      end: undefined,
      lost: [],
    })
  })
})

describe("the wait after a complete reply has a hard limit", () => {
  const STOP_FRAME = 'data: {"type":"message_stop"}\n\n'
  const GRACE = 100

  /** Send `text` each 6 ms after the end event. The time from that event to the end, in ms. */
  async function waited(text: string, signal?: AbortSignal) {
    let closed = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc(STOP_FRAME))
        void (async () => {
          for (let i = 0; i < 300 && !closed; i++) {
            await Bun.sleep(6)
            if (!closed) c.enqueue(enc(text))
          }
        })()
      },
      cancel() {
        closed = true
      },
    })
    let from = 0
    const opts = { stopAfter: anthropicReplyComplete, stopGraceMs: GRACE, ...(signal ? { signal } : {}) }
    for await (const _ of parseSse<{ type: string }>(body, opts)) from ||= performance.now()
    return performance.now() - from
  }

  for (const [name, text] of [
    ["comments", ": keepalive\n\n"],
    ["empty lines", "\n"],
    ["stray events", 'data: {"type":"ping"}\n\n'],
  ] as const) {
    it(`${name} do not extend it`, async () => {
      const ms = await waited(text)
      if (process.env.SHOW_MS) console.log(`${name}: ${Math.round(ms)} ms`)
      expect(ms).toBeGreaterThanOrEqual(GRACE - 5)
      expect(ms).toBeLessThan(GRACE + 100)
    })
  }

  it("a change of the wall clock does not extend it", async () => {
    const real = Date.now
    let skew = 0
    Date.now = () => real() - skew
    setTimeout(() => {
      skew = 60_000
    }, 20)
    try {
      expect(await waited(": keepalive\n\n")).toBeLessThan(GRACE + 100)
    } finally {
      Date.now = real
    }
  })

  it("a user abort in the wait is thrown, also when comments come", async () => {
    const ac = new AbortController()
    const reason = new Error("user stop")
    setTimeout(() => ac.abort(reason), 30)
    await expect(waited(": keepalive\n\n", ac.signal)).rejects.toBe(reason)
  })
})

describe("a frame that is cut by the end of the wait", () => {
  it("is not a lost frame: the reply is complete", async () => {
    let lost = 0
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc('data: {"type":"message_stop"}\n\ndata: {"usa'))
      },
    })
    const gen = parseSse<{ type: string }>(body, {
      stopAfter: anthropicReplyComplete,
      onMalformed: () => lost++,
    })
    await gen.next()
    expect(await gen.next()).toEqual({ done: true, value: undefined })
    expect(lost).toBe(0)
  })
})

describe("frames that are already in the buffer after a complete reply", () => {
  interface Chunk {
    type?: string
    usage?: number
  }
  const STOP = 'data: {"type":"message_stop"}\n\n'
  const STRAY = 'data: {"type":"ping"}\n\n'
  const USAGE = 'data: {"usage":9}\n\n'
  const GRACE = 50

  /** A body whose chunks are all ready, each below the 5 MB line limit. The chunks, and the time after the end event in ms. */
  async function drain(text: string, onChunk?: (n: number) => unknown, signal?: AbortSignal) {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < text.length; i += 4_000_000) c.enqueue(enc(text.slice(i, i + 4_000_000)))
      },
    })
    let from = 0
    let count = 0
    let usage: number | undefined
    for await (const chunk of parseSse<Chunk>(body, {
      stopAfter: anthropicReplyComplete,
      stopGraceMs: GRACE,
      hasUsage: (c) => c.usage !== undefined,
      ...(signal ? { signal } : {}),
    })) {
      if (chunk.type === "message_stop") from = performance.now()
      usage ??= chunk.usage
      await onChunk?.(count)
      count++
    }
    return { count, usage, ms: performance.now() - from }
  }

  for (const n of [125_001, 625_001]) {
    it(`${n} stray frames do not extend the wait`, async () => {
      const { ms } = await drain(STOP + STRAY.repeat(n))
      if (process.env.SHOW_MS) console.log(`${n} buffered: ${Math.round(ms)} ms`)
      expect(ms).toBeLessThan(GRACE + 100)
    }, 20_000)
  }

  it("a usage chunk arrives, directly after the end or after some stray frames", async () => {
    for (const stray of [0, 20]) {
      // The wait starts when the consumer comes back from the end event. It is slow
      // at the next frame, so the deadline passes before the late usage.
      const slow = (n: number) => (n === 1 ? Bun.sleep(GRACE + 30) : undefined)
      const r = await drain(STOP + STRAY.repeat(stray) + USAGE + STRAY.repeat(5000), slow)
      expect(r.usage).toBe(9)
      expect(r.count).toBeLessThan(300)
    }
  })

  it("a large reply is not cut", async () => {
    const r = await drain(STRAY.repeat(200_000) + STOP + USAGE)
    expect([r.count, r.usage]).toEqual([200_002, 9])
  }, 20_000)

  it("a user abort is thrown", async () => {
    const ac = new AbortController()
    const reason = new Error("user stop")
    const stop = (n: number) => (n === 3 ? ac.abort(reason) : undefined)
    await expect(drain(STOP + STRAY.repeat(625_001), stop, ac.signal)).rejects.toBe(reason)
  }, 20_000)
})
