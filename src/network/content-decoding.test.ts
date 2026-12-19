import { deflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import { decodeContentEncoding, decodeSteps } from "./content-decoding.ts"

const TEXT = "data: héllo 世界\n\n".repeat(200)

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

describe("decodeSteps", () => {
  it("maps absent and identity to no steps", () => {
    expect(decodeSteps(null)).toEqual([])
    expect(decodeSteps(undefined)).toEqual([])
    expect(decodeSteps("")).toEqual([])
    expect(decodeSteps("identity")).toEqual([])
  })

  it("maps known tokens, case and space tolerant", () => {
    expect(decodeSteps(" GZIP ")).toEqual(["gzip"])
    expect(decodeSteps("x-gzip")).toEqual(["gzip"])
    expect(decodeSteps("br")).toEqual(["brotli" as CompressionFormat])
    expect(decodeSteps("zstd")).toEqual(["zstd" as CompressionFormat])
  })

  it("reverses a stacked list: the last coding applied decodes first", () => {
    expect(decodeSteps("deflate, gzip")).toEqual(["gzip", "deflate"])
  })

  it("returns null when one token is unknown", () => {
    expect(decodeSteps("gzip, x-custom")).toBeNull()
  })
})

describe("decodeContentEncoding", () => {
  it("returns the same stream for identity", () => {
    const body = streamOf(new Uint8Array([1]))
    expect(decodeContentEncoding(body, null)).toBe(body)
    expect(decodeContentEncoding(body, "x-custom")).toBe(body)
  })

  it("decodes gzip delivered one byte at a time", async () => {
    const gz = Bun.gzipSync(TEXT)
    const chunks = Array.from(gz, (byte) => new Uint8Array([byte]))
    expect(await readAll(decodeContentEncoding(streamOf(...chunks), "gzip"))).toBe(TEXT)
  })

  it("decodes a stacked deflate, gzip body", async () => {
    // HTTP "deflate" is the zlib format. Bun.deflateSync makes raw deflate.
    const bytes = Bun.gzipSync(new Uint8Array(deflateSync(TEXT)))
    expect(await readAll(decodeContentEncoding(streamOf(bytes), "deflate, gzip"))).toBe(TEXT)
  })

  it("keeps a plain body under a gzip header (Bun fetch keeps the header)", async () => {
    const plain = new TextEncoder().encode(TEXT)
    expect(await readAll(decodeContentEncoding(streamOf(plain), "gzip"))).toBe(TEXT)
  })

  it("keeps a 1-byte plain body under a gzip header", async () => {
    expect(await readAll(decodeContentEncoding(streamOf(new Uint8Array([0x41])), "gzip"))).toBe("A")
  })

  it("rejects a corrupt gzip body instead of returning garbage", async () => {
    const gz = Bun.gzipSync(TEXT)
    const cut = gz.subarray(0, gz.length - 12)
    await expect(readAll(decodeContentEncoding(streamOf(cut), "gzip"))).rejects.toThrow()
  })

  it("streams: the first decoded chunk comes before the source ends", async () => {
    const gz = Bun.gzipSync(TEXT)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const half = Math.floor(gz.length / 2)
    const source = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(gz.subarray(0, half))
        await gate
        controller.enqueue(gz.subarray(half))
        controller.close()
      },
    })
    const reader = decodeContentEncoding(source, "gzip").getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value?.length ?? 0).toBeGreaterThan(0)
    release()
    while (!(await reader.read()).done) {}
  })

  it("cancel reaches the source", async () => {
    let canceled: unknown
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Bun.gzipSync("x"))
      },
      cancel(reason) {
        canceled = reason
      },
    })
    const reader = decodeContentEncoding(source, "gzip").getReader()
    await reader.read()
    await reader.cancel("stop")
    expect(canceled).toBe("stop")
  })
})
