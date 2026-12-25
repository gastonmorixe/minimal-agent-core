/**
 * Tests for an image with transparency over the byte limit: a smaller PNG
 * first, then a JPEG on a white ground.
 *
 * @module media/white-ground.test
 */

import { deflateSync, inflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import type { MediaHints } from "../llm/canonical-messages.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel } from "./fit-for-model.ts"
import { base64EncodedSize } from "./limits.ts"
import type { Dimensions } from "./probe.ts"
import { canTransformImages, encodeAtSize } from "./transform.ts"
import { onWhite } from "./white-ground.ts"

const SEEN = { maxSide: 2576, patches: { size: 28, max: 4784 } }
const limitsOf = (maxBytesPerItem: number) => ({
  ...defaultMediaLimits(),
  seen: SEEN,
  maxBytesPerItem,
})
const full = (width: number, height: number): MediaHints => ({
  pointSize: { width, height },
  detail: "full",
})

type Pixel = readonly [r: number, g: number, b: number, a: number]

function png({ width, height }: Dimensions, at: (x: number, y: number) => Pixel): Uint8Array {
  const rows = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(at(x, y), y * (width * 4 + 1) + 1 + x * 4)
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 6
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

/** Left quarter: a black shadow of this alpha. The rest: opaque noise, so that the PNG is large. */
function shadow(size: Dimensions, alpha: number): Uint8Array {
  let n = 1
  return png(size, (x) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    const v = 100 + (n >>> 25)
    return x < size.width / 4 ? [0, 0, 0, alpha] : [v, v, v, 255]
  })
}

/** The first pixels of the RGB PNG of `onWhite`, which has no filter. */
function firstPixels(image: Uint8Array | null, count: number): number[] {
  if (!image) return []
  const view = Buffer.from(image)
  const rows = inflateSync(view.subarray(41, 41 + view.readUInt32BE(33)))
  return [...rows.subarray(1, 1 + count * 3)]
}

/** The mean red value of the left tenth of an image. */
async function pixelOf(bytes: Uint8Array): Promise<number> {
  const small = await encodeAtSize(bytes, { width: 10, height: 1 }, "png")
  const raw = Buffer.from(small ?? [])
  const rows = inflateSync(raw.subarray(41, 41 + raw.readUInt32BE(33)))
  return rows[1] ?? -1
}

describe.skipIf(!canTransformImages())("onWhite", () => {
  it("blends each pixel with white, for each row filter of the encoder", async () => {
    const row: Pixel[] = [
      [0, 0, 0, 0],
      [0, 0, 0, 128],
      [200, 100, 50, 255],
      [255, 0, 0, 51],
    ]
    const size = { width: 4, height: 3 }
    const made = await encodeAtSize(
      png(size, (x) => row[x] ?? [0, 0, 0, 0]),
      size,
      "png",
    )
    const ground = onWhite(made ?? new Uint8Array())
    expect(ground?.share).toBe(0.75)
    expect(firstPixels(ground?.png ?? null, 4)).toEqual([
      255, 255, 255, 127, 127, 127, 200, 100, 50, 255, 204, 204,
    ])

    // Noise uses the filters 1 to 4. A second encode reads the same pixels.
    const large = { width: 90, height: 60 }
    let n = 1
    const values: number[] = []
    const noisy = png(large, (x, y) => {
      n = (Math.imul(n, 1664525) + 1013904223) >>> 0
      const pixel: Pixel = [x * 2, y * 3, n >>> 24, 255 - ((x * y) % 256)]
      for (const c of [pixel[0], pixel[1], pixel[2]]) {
        values.push(Math.round((c * pixel[3] + 255 * (255 - pixel[3])) / 255))
      }
      return pixel
    })
    const again = await encodeAtSize(noisy, large, "png")
    const flat = Buffer.from(onWhite(again ?? new Uint8Array())?.png ?? [])
    const rows = inflateSync(flat.subarray(41, 41 + flat.readUInt32BE(33)))
    const got = [...rows].filter((_, i) => i % (large.width * 3 + 1) !== 0)
    expect(got).toEqual(values)
  })

  it("an opaque image, and bytes that are not such a PNG: null", async () => {
    const size = { width: 9, height: 9 }
    const opaque = await encodeAtSize(
      png(size, () => [1, 2, 3, 255]),
      size,
      "png",
    )
    expect(onWhite(opaque ?? new Uint8Array())).toBeNull()
    expect(onWhite(new Uint8Array(5))).toBeNull()
    expect(onWhite((opaque ?? new Uint8Array()).slice(0, 50))).toBeNull()
  })
})

describe.skipIf(!canTransformImages())("transparency over the byte limit", () => {
  const size = { width: 1600, height: 1400 }

  it("a smaller PNG, as large as the limit permits, with a true scale", async () => {
    const bytes = shadow(size, 40)
    const limits = limitsOf(Math.floor(base64EncodedSize(bytes.length) * 0.7))
    const r = await fitImageForModel(bytes, full(800, 700), limits)
    expect(r).toMatchObject({ mimeType: "image/png", proved: true })
    if (r?.scale === undefined) throw new Error("no scale")
    expect(r.width).toBeGreaterThan(1100)
    expect(r.width).toBeLessThan(1600)
    expect(Math.abs(r.width * r.scale - 800)).toBeLessThan(1)
    expect(base64EncodedSize(r.bytes.length)).toBeLessThanOrEqual(limits.maxBytesPerItem)
  })

  it("no PNG that keeps small text: a JPEG at the full size on white", async () => {
    // 1 pixel for each point: each smaller PNG has less than 1.037.
    for (const [alpha, color] of [
      [0, 255],
      [40, 215],
      [128, 127],
    ] as const) {
      const bytes = shadow(size, alpha)
      const limits = limitsOf(Math.floor(base64EncodedSize(bytes.length) * 0.7))
      const r = await fitImageForModel(bytes, full(1600, 1400), limits)
      expect(r).toMatchObject({ mimeType: "image/jpeg", ...size, scale: 1, proved: true })
      const seen = await pixelOf(r?.bytes ?? bytes)
      expect(Math.abs(seen - color)).toBeLessThan(6)
    }
  })

  /** Opaque noise, and clear pixels in the first `share` of the rows, as in window corners. */
  function corners(share: number): Uint8Array {
    let n = 1
    return png(size, (_x, y) => {
      n = (Math.imul(n, 1664525) + 1013904223) >>> 0
      const v = 100 + (n >>> 25)
      return y < size.height * share ? [0, 0, 0, 0] : [v, v, v, 255]
    })
  }

  it("only some clear pixels, as in round window corners: a JPEG at the full size on white", async () => {
    const bytes = corners(0.005)
    const limits = limitsOf(Math.floor(base64EncodedSize(bytes.length) * 0.7))
    const r = await fitImageForModel(bytes, full(800, 700), limits)
    expect(r).toMatchObject({ mimeType: "image/jpeg", ...size, scale: 0.5, proved: true })
    const again = await encodeAtSize(r?.bytes ?? bytes, { width: 1, height: 700 }, "png")
    const raw = Buffer.from(again ?? [])
    const rows = inflateSync(raw.subarray(41, 41 + raw.readUInt32BE(33)))
    expect(rows[1]).toBeGreaterThan(245)
  })

  it("a larger clear part: a smaller PNG", async () => {
    const bytes = corners(0.015)
    const limits = limitsOf(Math.floor(base64EncodedSize(bytes.length) * 0.7))
    const r = await fitImageForModel(bytes, full(800, 700), limits)
    expect(r?.mimeType).toBe("image/png")
    expect(r?.width).toBeLessThan(1600)
  })

  it("an RGBA image with only opaque pixels: a JPEG at the full size, as before", async () => {
    const bytes = shadow(size, 255)
    const limits = limitsOf(Math.floor(base64EncodedSize(bytes.length) * 0.7))
    const r = await fitImageForModel(bytes, full(800, 700), limits)
    expect(r).toMatchObject({ mimeType: "image/jpeg", ...size, scale: 0.5 })
    expect(r?.bytes).toEqual((await encodeAtSize(bytes, size, "jpeg", 95)) as Uint8Array)
  })
})
