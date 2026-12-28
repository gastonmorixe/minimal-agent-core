import { describe, expect, it } from "bun:test"
import { constants, createGzip } from "node:zlib"
import {
  anthropicReplyComplete,
  assertDecodableEncoding,
  CHAT_REPLY_GRACE_MS,
  chatReplyComplete,
  geminiHasParts,
  geminiHasUsage,
  geminiReplyComplete,
  parseSse,
  responsesReplyComplete,
  SSE_DONE,
  SSE_FRAME_LOST,
} from "./sse-parser.ts"

const chatHasUsage = (chunk: { usage?: unknown }) => chunk.usage != null

function enc(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>
}

function streamFrom(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
}

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of gen) out.push(item)
  return out
}

describe("parseSse", () => {
  it("parses a single data event into a JSON object", async () => {
    const stream = streamFrom([enc('data: {"type":"ping"}\n\n')])
    const result = await collect(parseSse<{ type: string }>(stream))
    expect(result).toEqual([{ type: "ping" }])
  })

  it("parses multiple events in one chunk", async () => {
    const stream = streamFrom([
      enc('data: {"seq":1}\n\ndata: {"seq":2}\n\ndata: {"seq":3}\n\n'),
    ])
    const result = await collect(parseSse<{ seq: number }>(stream))
    expect(result).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }])
  })

  it("handlines a line split across two reads", async () => {
    const stream = streamFrom([
      enc('data: {"lin'),
      enc('e":1}\n\n'),
    ])
    const result = await collect(parseSse<{ line: number }>(stream))
    expect(result).toEqual([{ line: 1 }])
  })

  it("handles an event spread across many tiny chunks", async () => {
    const stream = streamFrom([
      enc("d"),
      enc("ata"),
      enc(": "),
      enc('{"c":1}'),
      enc("\n"),
      enc("\n"),
    ])
    const result = await collect(parseSse<{ c: number }>(stream))
    expect(result).toEqual([{ c: 1 }])
  })

  it("stops at data: [DONE] and yields nothing after", async () => {
    const stream = streamFrom([
      enc('data: {"msg":"first"}\n\ndata: [DONE]\n\ndata: {"msg":"after"}\n\n'),
    ])
    const result = await collect(parseSse<{ msg: string }>(stream))
    expect(result).toEqual([{ msg: "first" }])
  })

  it("stops at data: [DONE] as the very first event", async () => {
    const stream = streamFrom([enc("data: [DONE]\n\n")])
    const result = await collect(parseSse(stream))
    expect(result).toEqual([])
  })

  it("skips event: lines, empty lines, and comments", async () => {
    const stream = streamFrom([
      enc("event: ping\ndata: {\"ok\":true}\n\n:comment\nevent: done\n\n"),
    ])
    const result = await collect(parseSse<{ ok: boolean }>(stream))
    expect(result).toEqual([{ ok: true }])
  })

  it("skips malformed data JSON without crashing", async () => {
    const stream = streamFrom([
      enc('data: {bad}\n\ndata: {"good":1}\n\ndata: not-json\n\n'),
    ])
    const result = await collect(parseSse<{ good?: number }>(stream))
    expect(result).toEqual([{ good: 1 }])
  })

  it("skips data lines with no value", async () => {
    const stream = streamFrom([enc('data:\n\ndata: {"x":1}\n\n')])
    const result = await collect(parseSse<{ x: number }>(stream))
    expect(result).toEqual([{ x: 1 }])
  })

  it("returns nothing from an empty stream", async () => {
    const stream = streamFrom([enc("")])
    const result = await collect(parseSse(stream))
    expect(result).toEqual([])
  })

  it("throws when buffer exceeds the max length", async () => {
    // Build a line well past 5 MB so it exceeds MAX_BUFFER_LENGTH
    // before the newline is reached.
    const buf = new Uint8Array(6 * 1024 * 1024)
    buf.fill(65) // fill with 'A'
    // Don't append a newline — the parser's line-buffer keeps growing
    const stream = streamFrom([buf])
    await expect(
      async () => await collect(parseSse(stream)),
    ).toThrow(/SSE line exceeded maximum length/)
  })
})

describe("parseSse line forms and the end mark", () => {
  /** The chunks and the return value, which `for await` drops. */
  async function read(text: string) {
    const gen = parseSse<unknown>(streamFrom([enc(text)]))
    const chunks: unknown[] = []
    let step = await gen.next()
    for (; !step.done; step = await gen.next()) chunks.push(step.value)
    return { chunks, end: step.value }
  }

  it("reads data: with no space the same as with one space", async () => {
    for (const eol of ["\n", "\r\n"]) {
      const spaced = `data: {"a":1}${eol}${eol}data: {"error":{"message":"x"}}${eol}${eol}data: [DONE]${eol}`
      const expected = { chunks: [{ a: 1 }, { error: { message: "x" } }], end: SSE_DONE }
      expect(await read(spaced)).toEqual(expected)
      expect(await read(spaced.replaceAll("data: ", "data:"))).toEqual(expected)
    }
  })

  it("does not read a different field that starts with data", async () => {
    expect(await read('database: {"a":1}\n\ndata\n\ndata: [DONE]\n\n')).toEqual({
      chunks: [],
      end: SSE_DONE,
    })
  })

  it("does not return SSE_DONE after a malformed data frame", async () => {
    for (const bad of ["data: {bad}\n\n", "data:{bad}\n\n"]) {
      for (const text of [`${bad}data: {"a":1}\n\n`, `data: {"a":1}\n\n${bad}`]) {
        expect(await read(`${text}data: [DONE]\n\n`)).toEqual({
          chunks: [{ a: 1 }],
          end: SSE_FRAME_LOST,
        })
      }
    }
  })

  it("an empty data line is not malformed", async () => {
    expect(await read('data:\n\ndata: \n\ndata: {"a":1}\n\ndata:[DONE]\n\n')).toEqual({
      chunks: [{ a: 1 }],
      end: SSE_DONE,
    })
  })
})

describe("assertDecodableEncoding", () => {
  it("accepts an absent header", () => {
    expect(() => assertDecodableEncoding(null)).not.toThrow()
    expect(() => assertDecodableEncoding(undefined)).not.toThrow()
  })

  it("accepts identity", () => {
    expect(() => assertDecodableEncoding("identity")).not.toThrow()
    expect(() => assertDecodableEncoding("IDENTITY")).not.toThrow()
  })

  it("accepts gzip", () => {
    expect(() => assertDecodableEncoding("gzip")).not.toThrow()
    expect(() => assertDecodableEncoding("GZip")).not.toThrow()
  })

  it("accepts an identity/gzip list", () => {
    expect(() => assertDecodableEncoding("identity, gzip")).not.toThrow()
  })

  it("rejects brotli and names the encoding", () => {
    expect(() => assertDecodableEncoding("br")).toThrow(/sse_unsupported_content_encoding/)
    expect(() => assertDecodableEncoding("br")).toThrow(/"br"/)
  })

  it("rejects zstd and deflate, listing every offender", () => {
    expect(() => assertDecodableEncoding("zstd, deflate")).toThrow(/"zstd, deflate"/)
  })

  it("rejects br inside a list that also has gzip", () => {
    expect(() => assertDecodableEncoding("gzip, br")).toThrow(/"br"/)
  })

  it("tells the caller what to do", () => {
    expect(() => assertDecodableEncoding("zstd")).toThrow(/accept-encoding: gzip/)
  })
})

describe("parseSse content-encoding guard", () => {
  it("still parses a plain body when no encoding option is passed", async () => {
    const stream = streamFrom([enc('data: {"type":"ping"}\n\n')])
    expect(await collect(parseSse<{ type: string }>(stream))).toEqual([{ type: "ping" }])
  })

  it("parses a plain body declared identity", async () => {
    const stream = streamFrom([enc('data: {"type":"ping"}\n\n')])
    const result = await collect(
      parseSse<{ type: string }>(stream, { contentEncoding: "identity" }),
    )
    expect(result).toEqual([{ type: "ping" }])
  })

  it("parses a plain body declared with an absent header", async () => {
    const stream = streamFrom([enc('data: {"type":"ping"}\n\n')])
    const result = await collect(parseSse<{ type: string }>(stream, { contentEncoding: null }))
    expect(result).toEqual([{ type: "ping" }])
  })

  it("throws a named, actionable error for a body declared brotli instead of hanging", async () => {
    // Brotli magic-looking bytes: the old parser decoded these without error
    // and yielded zero events, which looked like a silent hang.
    const stream = streamFrom([new Uint8Array([0x1b, 0x9e, 0x00, 0x8f, 0x01, 0x00])])
    await expect(async () =>
      await collect(parseSse<unknown>(stream, { contentEncoding: "br" })),
    ).toThrow(/sse_unsupported_content_encoding.*"br"/)
  })

  it("throws for a real gzip body declared brotli, naming brotli", async () => {
    const gz = new Uint8Array(Bun.gzipSync(enc('data: {"type":"ping"}\n\n')))
    const stream = streamFrom([gz])
    await expect(async () =>
      await collect(parseSse<unknown>(stream, { contentEncoding: "br" })),
    ).toThrow(/"br"/)
  })

  it("inflates a gzip body declared gzip (http2 transport case)", async () => {
    const gz = new Uint8Array(Bun.gzipSync(enc('data: {"a":1}\n\ndata: {"a":2}\n\n')))
    // Split across chunks to prove the inflater streams.
    const stream = streamFrom([gz.slice(0, 5), gz.slice(5)])
    const result = await collect(parseSse<{ a: number }>(stream, { contentEncoding: "gzip" }))
    expect(result).toEqual([{ a: 1 }, { a: 2 }])
  })

  it("passes through a body declared gzip that a transport already inflated", async () => {
    // Bun fetch auto-decompresses but keeps content-encoding: gzip. Re-inflating
    // that plaintext would throw, so the parser sniffs the magic bytes.
    const stream = streamFrom([enc('data: {"a":1}\n\n')])
    const result = await collect(parseSse<{ a: number }>(stream, { contentEncoding: "gzip" }))
    expect(result).toEqual([{ a: 1 }])
  })

  it("returns nothing from an empty body declared gzip", async () => {
    const stream = streamFrom([])
    const result = await collect(parseSse(stream, { contentEncoding: "gzip" }))
    expect(result).toEqual([])
  })
})

describe("parseSse early stop (todo 005)", () => {
  const CHAT =
    'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
  type ChatChunk = {
    choices?: ReadonlyArray<{ finish_reason?: string | null }>
    usage?: { prompt_tokens?: number }
  }
  const STOP = { stopAfter: chatReplyComplete, stopGraceMs: CHAT_REPLY_GRACE_MS }

  /** A source that tracks its cancel, and (with `hold`) never closes. */
  function source(
    bytes: Uint8Array,
    hold: boolean,
    cancel?: () => void | Promise<void> | Promise<never>,
  ): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
      },
      async pull() {
        if (hold) await new Promise<void>(() => {})
      },
      cancel() {
        cancelled = true
        return cancel?.()
      },
    })
    return { stream, cancelled: () => cancelled }
  }

  /** gzip with a sync flush and no trailer: what a live server sends on an open stream. */
  async function openGzip(text: string): Promise<Uint8Array<ArrayBuffer>> {
    const gz = createGzip()
    const parts: Buffer[] = []
    gz.on("data", (d) => parts.push(d))
    await new Promise<void>((resolve) => {
      gz.write(text, () => gz.flush(constants.Z_SYNC_FLUSH, resolve))
    })
    // No gz.end(): the trailer never comes on an open stream.
    return new Uint8Array(Buffer.concat(parts)) as Uint8Array<ArrayBuffer>
  }

  /** Three encodings of the same chat bytes: no [DONE], socket open. */
  async function openBytes(): Promise<Array<[string, string | null, Uint8Array]>> {
    return [
      ["identity", null, enc(CHAT)],
      ["gzip header, inflated body", "gzip", enc(CHAT)],
      ["gzip, sync flush, open", "gzip", await openGzip(CHAT)],
    ]
  }

  it("stops at finish_reason with no [DONE] and an open socket, and cancels the source", async () => {
    for (const [name, encoding, bytes] of await openBytes()) {
      const rejections: unknown[] = []
      const onRejection = (e: unknown) => rejections.push(e)
      process.on("unhandledRejection", onRejection)
      try {
        const src = source(bytes, true)
        const t = Date.now()
        const out = await collect(
          parseSse<ChatChunk>(src.stream, { contentEncoding: encoding, ...STOP }),
        )
        expect(out, name).toHaveLength(2)
        expect(Date.now() - t, name).toBeLessThan(1000)
        expect(src.cancelled(), name).toBe(true)
        await Bun.sleep(20)
        expect(rejections, name).toEqual([])
      } finally {
        process.off("unhandledRejection", onRejection)
      }
    }
  }, 10_000)

  for (const [name, bytes] of [
    ["identity", enc(CHAT + "data: [DONE]\n\n")],
    ["gzip header, inflated body", enc(CHAT + "data: [DONE]\n\n")],
    [
      "gzip header, compressed body",
      new Uint8Array(Bun.gzipSync(enc(CHAT + "data: [DONE]\n\n"))),
    ],
  ] as const) {
    const encoding = name === "identity" ? null : "gzip"

    it(`${name}: [DONE] cancels the source and gives no unhandled rejection`, async () => {
      const rejections: unknown[] = []
      const onRejection = (e: unknown) => rejections.push(e)
      process.on("unhandledRejection", onRejection)
      try {
        const src = source(bytes, true)
        const out = await collect(
          parseSse<ChatChunk>(src.stream, { contentEncoding: encoding, ...STOP }),
        )
        expect(out).toHaveLength(2)
        expect(src.cancelled()).toBe(true)
        await Bun.sleep(20)
        expect(rejections).toEqual([])
      } finally {
        process.off("unhandledRejection", onRejection)
      }
    })

    it(`${name}: a consumer that stops early cancels the source`, async () => {
      const rejections: unknown[] = []
      const onRejection = (e: unknown) => rejections.push(e)
      process.on("unhandledRejection", onRejection)
      try {
        const src = source(bytes, true)
        for await (const _ of parseSse<ChatChunk>(src.stream, { contentEncoding: encoding })) break
        await Bun.sleep(20)
        expect(src.cancelled()).toBe(true)
        expect(rejections).toEqual([])
      } finally {
        process.off("unhandledRejection", onRejection)
      }
    })
  }

  it("takes a trailing usage chunk inside the short grace", async () => {
    const usage = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n'
    const stream = streamFrom([enc(CHAT + usage)])
    const out = await collect(parseSse<ChatChunk>(stream, STOP))
    expect(out).toHaveLength(3)
    expect(out[2]).toMatchObject({ usage: { prompt_tokens: 1 } })
  })

  it("waits up to usageGraceMs for a usage chunk that comes after the short grace", async () => {
    const usage = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n'
    let sent = 0
    const src = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 0) {
          sent = 1
          controller.enqueue(enc(CHAT))
          return
        }
        if (sent === 1) {
          sent = 2
          // 150 ms after finish_reason: past the short grace, inside the usage grace.
          await Bun.sleep(150)
          controller.enqueue(enc(usage))
          return
        }
        await new Promise<void>(() => {})
      },
    })
    const opts = {
      stopAfter: chatReplyComplete,
      stopGraceMs: 60,
      usageGraceMs: 600,
      hasUsage: chatHasUsage,
    }
    const out = await collect(parseSse<ChatChunk>(src, opts))
    expect(out).toHaveLength(3)
    expect(out[2]).toMatchObject({ usage: { prompt_tokens: 1 } })
  }, 5_000)

  it("ends right after the usage chunk when no more frames come", async () => {
    const usage = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n'
    let sent = 0
    const src = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 0) {
          sent = 1
          controller.enqueue(enc(CHAT))
          return
        }
        if (sent === 1) {
          sent = 2
          await Bun.sleep(20)
          controller.enqueue(enc(usage))
          return
        }
        await new Promise<void>(() => {})
      },
    })
    const t = Date.now()
    const out = await collect(
      parseSse<ChatChunk>(src, {
        stopAfter: chatReplyComplete,
        stopGraceMs: 60,
        usageGraceMs: 3000,
        hasUsage: chatHasUsage,
      }),
    )
    expect(out).toHaveLength(3)
    expect(Date.now() - t).toBeLessThan(300)
  }, 5_000)

  it("a source whose cancel never settles does not hold the reply", async () => {
    const src = source(enc(CHAT), true, () => new Promise<never>(() => {}))
    const t = Date.now()
    const out = await collect(
      parseSse<ChatChunk>(src.stream, {
        stopAfter: chatReplyComplete,
        stopGraceMs: 60,
        usageGraceMs: 0,
      }),
    )
    expect(out).toHaveLength(2)
    expect(Date.now() - t).toBeLessThan(1000)
    expect(src.cancelled()).toBe(true)
  }, 5_000)

  it("a cancel that rejects is swallowed", async () => {
    const rejections: unknown[] = []
    const onRejection = (e: unknown) => rejections.push(e)
    process.on("unhandledRejection", onRejection)
    try {
      const src = source(enc(CHAT), true, () => Promise.reject(new Error("cancel failed")))
      const out = await collect(
        parseSse<ChatChunk>(src.stream, { stopAfter: chatReplyComplete, stopGraceMs: 60 }),
      )
      expect(out).toHaveLength(2)
      await Bun.sleep(20)
      expect(rejections).toEqual([])
    } finally {
      process.off("unhandledRejection", onRejection)
    }
  }, 5_000)
})

describe("parseSse stop predicates for the other surfaces (todo 005 review B)", () => {
  it("stops a Responses stream at response.completed on an open socket", async () => {
    const ev = (type: string) => `data: {"type":"${type}"}\n\n`
    const bytes = new TextEncoder().encode(ev("response.output_text.delta") + ev("response.completed"))
    let cancelled = false
    const src = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes)
      },
      pull() {
        return new Promise<void>(() => {})
      },
      cancel() {
        cancelled = true
      },
    })
    const out = await collect(
      parseSse<{ type: string }>(src, {
        stopAfter: responsesReplyComplete,
        stopGraceMs: 60,
      }),
    )
    expect(out.map((e) => e.type)).toEqual(["response.output_text.delta", "response.completed"])
    expect(cancelled).toBe(true)
  }, 5_000)

  it("stops a Responses stream at response.failed and at response.incomplete", async () => {
    for (const type of ["response.failed", "response.incomplete"]) {
      const bytes = new TextEncoder().encode(`data: {"type":"${type}"}\n\n`)
      const stream = streamFrom([bytes])
      const out = await collect(
        parseSse<{ type: string }>(stream, { stopAfter: responsesReplyComplete, stopGraceMs: 60 }),
      )
      expect(out.map((e) => e.type)).toEqual([type])
    }
  })

  it("stops a Gemini stream at the frame with finishReason", async () => {
    const bytes = new TextEncoder().encode(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}}\n\n',
    )
    const stream = streamFrom([bytes])
    const out = await collect(
      parseSse<{ response?: { candidates?: Array<{ finishReason?: string }> } }>(stream, {
        stopAfter: geminiReplyComplete,
        stopGraceMs: 60,
      }),
    )
    expect(out).toHaveLength(1)
  })
})

describe("parseSse after a complete reply (todo 005 review B)", () => {
  interface Chunk {
    choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>
    usage?: { completion_tokens: number }
  }
  /** A wait in ms, a body frame (or `CLOSE`), or a read error. */
  type Step = number | string | { error: unknown }

  const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
  const text = (content: string, usage?: Chunk["usage"]) =>
    frame({ choices: [{ delta: { content }, finish_reason: null }], usage })
  const FINISH = frame({ choices: [{ delta: {}, finish_reason: "stop" }] })
  const usage = (n: number) => frame({ choices: [], usage: { completion_tokens: n } })
  const CHAT = {
    stopAfter: chatReplyComplete,
    stopGraceMs: 60,
    usageGraceMs: 500,
    hasUsage: chatHasUsage,
  }

  /** Plays the steps by time, not by demand. A number is a wait in ms. */
  function timed(steps: Step[]): ReadableStream<Uint8Array> {
    let cancelled = false
    return new ReadableStream<Uint8Array>({
      start(c) {
        void (async () => {
          for (const step of steps) {
            if (typeof step === "number") await Bun.sleep(step)
            if (cancelled) return
            if (step === "CLOSE") return c.close()
            if (typeof step === "string") c.enqueue(enc(step))
            else if (typeof step === "object") return c.error(step.error)
          }
        })()
      },
      cancel() {
        cancelled = true
      },
    })
  }

  const reset = () => Object.assign(new Error("socket reset"), { code: "ECONNRESET" })

  it("keeps the reply when the socket resets in the short grace or the usage grace", async () => {
    for (const at of [20, 200]) {
      const body = timed([text("hi"), FINISH, at, { error: reset() }])
      expect(await collect(parseSse<Chunk>(body, CHAT)), `reset at ${at}`).toHaveLength(2)
    }
  })

  it("throws a reset that comes before the end event", async () => {
    const body = timed([text("hi"), 20, { error: reset() }])
    await expect(collect(parseSse<Chunk>(body, CHAT))).rejects.toThrow("socket reset")
  })

  it("throws an abort in the grace, for each shape the read can give it", async () => {
    const custom = new Error("user stop")
    const shapes: Array<[string, unknown, Step]> = [
      ["AbortError", undefined, { error: new DOMException("aborted", "AbortError") }],
      ["custom reason", custom, { error: custom }],
      ["clean end (HTTP/2)", custom, "CLOSE"],
      ["silence", custom, 1000],
    ]
    for (const [name, reason, end] of shapes) {
      const ac = new AbortController()
      const body = timed([text("hi"), FINISH, 20, end])
      setTimeout(() => ac.abort(reason), 10)
      let thrown: unknown
      try {
        await collect(parseSse<Chunk>(body, { ...CHAT, signal: ac.signal }))
      } catch (err) {
        thrown = err
      }
      if (reason) expect(thrown, name).toBe(reason)
      else expect((thrown as Error | undefined)?.name, name).toBe("AbortError")
    }
  })

  it("with a signal that is not aborted, an AbortError is a lost socket", async () => {
    const error = new DOMException("aborted by the peer", "AbortError")
    const body = timed([text("hi"), FINISH, 20, { error }])
    const signal = new AbortController().signal
    expect(await collect(parseSse<Chunk>(body, { ...CHAT, signal }))).toHaveLength(2)
  })

  it("with no signal, an AbortError is an abort", async () => {
    const error = new DOMException("aborted", "AbortError")
    const body = timed([text("hi"), FINISH, 20, { error }])
    await expect(collect(parseSse<Chunk>(body, CHAT))).rejects.toThrow("aborted")
  })

  it("keeps the reply when the watchdog closes the wire of a complete message", async () => {
    const ac = new AbortController()
    const error = Object.assign(new Error("closed"), {
      name: "AbortError",
      kind: "post_stop_close",
    })
    setTimeout(() => ac.abort(error), 10)
    const body = timed([text("hi"), FINISH, 20, { error }])
    expect(await collect(parseSse<Chunk>(body, { ...CHAT, signal: ac.signal }))).toHaveLength(2)
  })

  it("waits for the final usage when a running usage came before finish_reason", async () => {
    const body = timed([text("hi", { completion_tokens: 1 }), FINISH, 200, usage(99)])
    const out = await collect(parseSse<Chunk>(body, CHAT))
    expect(out.at(-1)?.usage).toEqual({ completion_tokens: 99 })
  })

  it("does not wait for more usage when the finish chunk has it", async () => {
    const finish = frame({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { completion_tokens: 5 },
    })
    const t = Date.now()
    expect(await collect(parseSse<Chunk>(timed([text("hi"), finish]), CHAT))).toHaveLength(2)
    expect(Date.now() - t).toBeLessThan(300)
  })

  it("gives a slow consumer the usage chunk that is already queued", async () => {
    const body = timed([text("hi"), FINISH, 10, text(" late"), 10, usage(9)])
    const out: Chunk[] = []
    for await (const chunk of parseSse<Chunk>(body, CHAT)) {
      out.push(chunk)
      // Longer than the usage grace.
      if (chunk.choices?.[0]?.delta?.content === " late") await Bun.sleep(700)
    }
    expect(out).toHaveLength(4)
    expect(out.at(-1)?.usage).toEqual({ completion_tokens: 9 })
  }, 5_000)

  it("stops a server that sends without end after the reply", async () => {
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(enc(sent++ === 0 ? FINISH : text("x")))
      },
    })
    const t = Date.now()
    for await (const _ of parseSse<Chunk>(body, { ...CHAT, usageGraceMs: 100 })) {
      if (Date.now() - t > 3000) throw new Error("the stream did not stop")
    }
    expect(Date.now() - t).toBeLessThan(1500)
  }, 5_000)

  it("swallows an onGraceExpired that throws or rejects", async () => {
    const rejections: unknown[] = []
    const onRejection = (e: unknown) => rejections.push(e)
    process.on("unhandledRejection", onRejection)
    try {
      for (const onGraceExpired of [
        () => Promise.reject(new Error("log failed")),
        () => {
          throw new Error("log failed")
        },
      ]) {
        const opts = { ...CHAT, usageGraceMs: 0, onGraceExpired }
        expect(await collect(parseSse<Chunk>(timed([FINISH]), opts))).toHaveLength(1)
      }
      await Bun.sleep(20)
      expect(rejections).toEqual([])
    } finally {
      process.off("unhandledRejection", onRejection)
    }
  })

  it("starts the grace again for more content, up to one total limit", async () => {
    // Real sleeps: a slow CI runner makes them longer (todo 017). Each wait is
    // 500 ms or more below the grace, and their sum is as far below the limit.
    // The sum is longer than one grace, so the grace must start again.
    const more = {
      ...CHAT,
      usageGraceMs: 800,
      continuesReply: (c: Chunk) => !!c.choices?.[0]?.delta?.content,
      continueLimitMs: 1600,
    }
    const content = ["a", "b", "c", "d"].flatMap((s) => [250, text(s)])
    const out = await collect(parseSse<Chunk>(timed([FINISH, ...content, 20, usage(9)]), more))
    expect(out).toHaveLength(6)
    expect(out.at(-1)?.usage).toEqual({ completion_tokens: 9 })

    const endless = [FINISH, ...Array.from({ length: 80 }, () => [50, text("x")]).flat()]
    const t = Date.now()
    await collect(parseSse<Chunk>(timed(endless), more))
    expect(Date.now() - t).toBeGreaterThanOrEqual(1500)
    expect(Date.now() - t).toBeLessThan(2800)
  }, 10_000)

  it("yields message_stop before a short wait for a clean end", async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc(frame({ type: "message_stop" })))
        setTimeout(() => cancelled || c.close(), 20)
      },
      cancel() {
        cancelled = true
      },
    })
    const it = parseSse<{ type: string }>(body, { stopAfter: anthropicReplyComplete })[
      Symbol.asyncIterator
    ]()
    const t = Date.now()
    expect((await it.next()).value).toEqual({ type: "message_stop" })
    expect(Date.now() - t).toBeLessThan(15)
    expect((await it.next()).done).toBe(true)
    expect(cancelled).toBe(false)
  })

  it("stops an Anthropic stream at message_stop on a held socket, and yields it", async () => {
    const body = timed([frame({ type: "message_delta" }), frame({ type: "message_stop" })])
    const t = Date.now()
    const out = await collect(
      parseSse<{ type: string }>(body, { stopAfter: anthropicReplyComplete }),
    )
    expect(out.map((e) => e.type)).toEqual(["message_delta", "message_stop"])
    expect(Date.now() - t).toBeLessThan(200)
  })

  it("reads the end from the first choice and from a real Gemini reason only", () => {
    const second = { choices: [{ finish_reason: null }, { finish_reason: "stop" }] }
    expect(chatReplyComplete(second)).toBe(false)
    expect(chatReplyComplete({ choices: [] })).toBe(false)
    const gemini = (finishReason: string) => ({ response: { candidates: [{ finishReason }] } })
    expect(geminiReplyComplete(gemini("FINISH_REASON_UNSPECIFIED"))).toBe(false)
    expect(geminiReplyComplete(gemini("MAX_TOKENS"))).toBe(true)
    expect(geminiHasUsage({ response: { usageMetadata: {} } })).toBe(true)
    expect(geminiHasUsage({ response: {} })).toBe(false)
    const parts = (text: string) => ({
      response: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: {} },
    })
    expect(geminiHasParts(parts("a"))).toBe(true)
    expect(geminiHasParts(parts(""))).toBe(false)
    expect(geminiHasUsage(parts("a"))).toBe(false)
  })
})
