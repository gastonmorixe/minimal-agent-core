/**
 * Tests for the sources of an image with `hints` that are not a plain PNG:
 * a turned JPEG, transparency, GIF and WebP, and values that are not valid.
 *
 * @module media/fit-sources.test
 */

import { deflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import type { MediaHints } from "../llm/canonical-messages.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel, formatFor } from "./fit-for-model.ts"
import { cleanMediaHints, type SeenLimits, scaleFacts, sizeForModel } from "./hints.ts"
import type { MediaLimits } from "./limits.ts"
import { type Dimensions, imageDimensions, sniffMime } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { canTransformImages, encodeAtSize } from "./transform.ts"

const HIGH: SeenLimits = { maxSide: 2576, patches: { size: 28, max: 4784 } }
const STANDARD: SeenLimits = { maxSide: 1568, patches: { size: 28, max: 1568 } }
const MODALITIES = { image: true, audio: false, pdf: true, video: false }

type Pixel = readonly [r: number, g: number, b: number, a: number]

/** An RGBA PNG. */
function png(width: number, height: number, at: (x: number, y: number) => Pixel): Uint8Array {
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

const GRAY = (): Pixel => [128, 128, 128, 255]

/** Random gray pixels, so that the PNG is large. */
function noise(alpha: (x: number) => number): (x: number, y: number) => Pixel {
  let n = 1
  return (x) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    const v = n >>> 24
    return [v, v, v, alpha(x)]
  }
}

const limitsOf = (seen?: SeenLimits, over: Partial<MediaLimits> = {}): MediaLimits => ({
  ...defaultMediaLimits(),
  ...(seen ? { seen } : {}),
  ...over,
})
const full = (width: number, height: number): MediaHints => ({
  pointSize: { width, height },
  detail: "full",
})

/** Put an EXIF segment with this orientation in a JPEG. */
function turned(jpeg: Uint8Array, orientation: number): Uint8Array {
  const exif = Buffer.from(
    "4578696600004d4d002a00000008000101120003000000010000000000000000",
    "hex",
  )
  exif[25] = orientation
  const head = Buffer.from([0xff, 0xe1, 0, exif.length + 2])
  return new Uint8Array(Buffer.concat([jpeg.slice(0, 2), head, exif, jpeg.slice(2)]))
}

async function jpegOf(size: Dimensions): Promise<Uint8Array> {
  const out = await encodeAtSize(png(size.width, size.height, GRAY), size, "jpeg", 80)
  if (!out) throw new Error("no encoder")
  return out
}

describe.skipIf(!canTransformImages())("a JPEG with an EXIF orientation", () => {
  for (const stored of [
    { width: 3000, height: 2000 },
    { width: 1200, height: 800 },
  ]) {
    for (let orientation = 1; orientation <= 8; orientation++) {
      it(`${stored.width}x${stored.height}, orientation ${orientation}`, async () => {
        const bytes = turned(await jpegOf(stored), orientation)
        const swap = orientation >= 5
        const w = stored.width / 2
        const h = stored.height / 2
        const upright = swap ? full(h, w) : full(w, h)
        const r = await fitImageForModel(bytes, upright, limitsOf(STANDARD))
        if (r?.scale === undefined) throw new Error("no scale")
        expect(r.proved).toBe(true)
        expect(r.width > r.height).toBe(!swap)
        expect(imageDimensions(r.bytes)).toEqual({ width: r.width, height: r.height })
        expect(Math.abs(r.width * r.scale - upright.pointSize.width)).toBeLessThan(1)
        expect(Math.abs(r.height * r.scale - upright.pointSize.height)).toBeLessThan(1)
        if (!swap) return
        // The output has no tag, so no decoder turns it again.
        expect(Buffer.from(r.bytes).includes("Exif")).toBe(false)
        // Points of the stored shape: the area is not the picture.
        const other = await fitImageForModel(bytes, full(w, h), limitsOf(STANDARD))
        expect(other?.scale).toBeUndefined()
        expect(other?.proved).toBe(false)
        expect((other?.width ?? 0) < (other?.height ?? 0)).toBe(true)
      })
    }
  }

  it("core cannot decode it: no scale", async () => {
    const cut = turned(await jpegOf({ width: 1200, height: 800 }), 6).slice(0, 400)
    expect(imageDimensions(cut)).toEqual({ width: 1200, height: 800 })
    for (const hints of [full(600, 400), full(400, 600)]) {
      const r = await fitImageForModel(cut, hints, limitsOf(STANDARD))
      expect(r?.scale).toBeUndefined()
      expect(r?.proved).not.toBe(true)
    }
  })
})

describe.skipIf(!canTransformImages())("transparency", () => {
  it("a window with a soft shadow stays PNG inside the byte limit", async () => {
    const shadow = [0, 40, 128]
    const bytes = png(
      1600,
      1400,
      noise((x) => shadow[Math.floor(x / 10)] ?? 255),
    )
    expect(bytes.length).toBeGreaterThan(2_000_000)
    const same = await fitImageForModel(bytes, full(800, 700), limitsOf(HIGH))
    expect(same?.bytes).toBe(bytes)
    const small = await fitImageForModel(bytes, full(800, 700), limitsOf(STANDARD))
    expect(small?.mimeType).toBe("image/png")
    // Over the byte limit of the provider: a smaller PNG. JPEG is the last way out.
    const over = (maxBytesPerItem: number) =>
      fitImageForModel(bytes, full(800, 700), limitsOf(HIGH, { maxBytesPerItem }))
    expect((await over(2_000_000))?.mimeType).toBe("image/png")
    expect((await over(1_000_000))?.mimeType).toBe("image/jpeg")
  })

  it("formatFor: alpha wins over the 2,000,000 bytes, not over the provider", () => {
    const size = { width: 2000, height: 1400 }
    expect(formatFor(2_500_000, size, limitsOf(HIGH), true)).toBe("png")
    expect(formatFor(2_500_000, size, limitsOf(HIGH), false)).toBe("jpeg")
    expect(formatFor(2_500_000, size, limitsOf(HIGH, { maxBytesPerItem: 9 }), true)).toBe("jpeg")
  })
})

describe.skipIf(!canTransformImages())("the output format", () => {
  it("a WebP that needs a resize becomes PNG, as a PNG source does", async () => {
    const Image = (Bun as unknown as { Image: new (b: Uint8Array) => WebpEncoder }).Image
    const webp = await new Image(png(1920, 1080, GRAY)).webp({ lossless: true }).bytes()
    expect(sniffMime(webp)).toBe("image/webp")
    const r = await fitImageForModel(webp, full(960, 540), limitsOf(STANDARD))
    expect(r).toMatchObject({ mimeType: "image/png", width: 1456, height: 819, scale: 0.65934 })
    const same = await fitImageForModel(webp, full(960, 540), limitsOf(HIGH))
    expect(same?.bytes).toBe(webp)
  })

  it("a model that accepts only PNG gets no JPEG", async () => {
    const bytes = png(
      1600,
      1400,
      noise(() => 255),
    )
    const limits = limitsOf(HIGH, {
      acceptedMimeTypes: new Set(["image/png"]),
      maxBytesPerItem: 200_000,
    })
    const ctx = { modalities: MODALITIES, limits }
    const d = await decideReadFile(bytes, ctx, undefined, full(800, 700))
    expect(d).toMatchObject({ kind: "rejected", code: "too-large" })
  })
})

interface WebpEncoder {
  webp(opts: { lossless: boolean }): { bytes(): Promise<Uint8Array> }
}

describe("values that are not valid", () => {
  it("a getter that throws gives no hints", () => {
    const bad = {
      get pointSize(): never {
        throw new Error("boom")
      },
    }
    expect(cleanMediaHints(bad)).toBeUndefined()
  })

  it("a side of 0, or a scale that is not finite: no scale", () => {
    const none = { proved: false }
    expect(scaleFacts({ width: 0, height: 0 }, full(10, 10), limitsOf(HIGH))).toEqual(none)
    expect(scaleFacts({ width: 10, height: 0 }, full(10, 1), limitsOf(HIGH))).toEqual(none)
    const tiny = full(Number.MIN_VALUE, Number.MIN_VALUE)
    expect(scaleFacts({ width: 9, height: 9 }, tiny, limitsOf(HIGH))).toEqual(none)
  })
})

describe("the general size", () => {
  it("an unknown model gets a size that the tier of 1568 patches sees", () => {
    for (const [width, height] of [
      [3600, 2338],
      [3024, 1964],
      [1920, 1080],
      [1000, 3000],
    ] as const) {
      const source = { width, height }
      const hints = full(width, height)
      const general = sizeForModel(source, hints, limitsOf())
      expect(general).toEqual(sizeForModel(source, hints, limitsOf(STANDARD)))
      expect(scaleFacts(general, hints, limitsOf()).proved).toBe(false)
    }
  })
})
