/**
 * Tests for an image with `hints`: the size, the format and the scale that the
 * model gets.
 *
 * @module media/fit-for-model.test
 */

import { deflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import type { MediaHints } from "../llm/canonical-messages.ts"
import { decodeWireEntry } from "../plugins/loader/attachment-wire.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel, formatFor } from "./fit-for-model.ts"
import { cleanMediaHints, type SeenLimits, scaleFacts, sizeForModel } from "./hints.ts"
import type { MediaLimits } from "./limits.ts"
import { imageDimensions } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { processToolAttachments } from "./tool-attachment.ts"
import { canTransformImages, encodeAtSize } from "./transform.ts"

const HIGH: SeenLimits = { maxSide: 2576, patches: { size: 28, max: 4784 } }
const STANDARD: SeenLimits = { maxSide: 1568, patches: { size: 28, max: 1568 } }

/** A gray PNG. `noise` is the number of random bits of each pixel. */
function png(width: number, height: number, noise = 0): Uint8Array {
  const rows = Buffer.alloc(height * (width + 1))
  let n = 1
  if (noise > 0) {
    for (let i = 0; i < rows.length; i++) {
      n = (Math.imul(n, 1664525) + 1013904223) >>> 0
      if (i % (width + 1) !== 0) rows[i] = n >>> (32 - noise)
    }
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
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

const limitsOf = (seen?: SeenLimits, over: Partial<MediaLimits> = {}): MediaLimits => ({
  ...defaultMediaLimits(),
  ...(seen ? { seen } : {}),
  ...over,
})
const points = (width: number, height: number): MediaHints => ({ pointSize: { width, height } })
const full = (width: number, height: number): MediaHints => ({
  ...points(width, height),
  detail: "full",
})

const MODALITIES = { image: true, audio: false, pdf: true, video: false }
const text = textFixturesPresent() ? fixtureSyntheticTextResolver() : undefined

/** The image that `decideReadFile` sends, and its text. */
async function read(bytes: Uint8Array, limits: MediaLimits, hints?: MediaHints) {
  const d = await decideReadFile(bytes, { modalities: MODALITIES, limits }, text, hints)
  if (d.kind !== "image" || d.block.source.kind !== "base64") throw new Error(`got ${d.kind}`)
  const sent = new Uint8Array(Buffer.from(d.block.source.data, "base64"))
  return { sent, size: imageDimensions(sent), summary: d.summary }
}

describe("cleanMediaHints", () => {
  it("keeps valid values and drops all others", () => {
    const good = { ...full(10, 20), minPixelsPerPoint: 1 }
    expect(cleanMediaHints({ ...good, other: 1 })).toEqual(good)
    expect(cleanMediaHints({ ...points(1, 2), detail: "x", minPixelsPerPoint: 0 })).toEqual(
      points(1, 2),
    )
    for (const bad of [
      undefined,
      null,
      "x",
      {},
      { pointSize: null },
      points(0, 10),
      points(Number.NaN, 10),
      points(10, Infinity),
      { pointSize: { width: "10", height: 10 } },
      { detail: "full" },
    ]) {
      expect(cleanMediaHints(bad)).toBeUndefined()
    }
  })

  it("the JSON form of an attachment keeps valid hints", () => {
    const base64 = Buffer.from("abc").toString("base64")
    expect(decodeWireEntry({ base64, hints: full(10, 20) })).toMatchObject({ hints: full(10, 20) })
    expect(decodeWireEntry({ base64, hints: points(0, 20) })).not.toHaveProperty("hints")
  })
})

describe("sizeForModel", () => {
  const size = (w: number, h: number, hints: MediaHints, seen?: SeenLimits): string => {
    const s = sizeForModel({ width: w, height: h }, hints, limitsOf(seen))
    return `${s.width}x${s.height}`
  }

  // https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
  it("agrees with each documented example, for both tiers", () => {
    expect(size(1920, 1080, full(1920, 1080), STANDARD)).toBe("1456x819")
    expect(size(1920, 1080, full(1920, 1080), HIGH)).toBe("1920x1080")
    expect(size(1075, 1520, full(1075, 1520), STANDARD)).toBe("924x1307")
    expect(size(1075, 1520, full(1075, 1520), HIGH)).toBe("1075x1520")
  })

  it("detail full: no reduction below the limits of the model", () => {
    expect(size(2000, 1400, full(1000, 700), HIGH)).toBe("2000x1400")
    const small = sizeForModel({ width: 2000, height: 1400 }, full(1000, 700), limitsOf(STANDARD))
    expect(small.width).toBeLessThan(1568)
    // With no wish, core takes the general size.
    expect(size(2000, 1400, points(1000, 700), HIGH)).toBe("1568x1098")
    // An unknown limit: the wish has no effect.
    expect(size(2000, 1400, full(1000, 700))).toBe(size(2000, 1400, points(1000, 700)))
  })

  it("a wide screen gets more pixels when small text needs them", () => {
    expect(size(3600, 2338, points(1800, 1169), HIGH)).toBe("1867x1213")
    expect(size(3600, 2338, points(1800, 1169))).toBe("1372x891")
  })

  it("never enlarges an image", () => {
    expect(size(640, 960, points(320, 480), HIGH)).toBe("640x960")
    expect(size(800, 500, points(1600, 1000))).toBe("800x500")
  })

  it("a provider with only a pixel limit", () => {
    const seen = { maxSide: 4000, maxPixels: 1_000_000 }
    for (const [w, h] of [
      [3000, 2000],
      [1000, 3000],
    ] as const) {
      const s = sizeForModel({ width: w, height: h }, full(w, h), limitsOf(seen))
      expect(s.width * s.height).toBeLessThanOrEqual(1_000_000)
      expect(s.width * s.height).toBeGreaterThan(990_000)
    }
  })

  it("a side limit of the request applies too", () => {
    const limits = limitsOf(HIGH, { manyImages: { threshold: 20, maxDimension: 1000 } })
    expect(sizeForModel({ width: 2000, height: 1000 }, full(2000, 1000), limits)).toEqual({
      width: 1000,
      height: 500,
    })
  })
})

describe("scaleFacts", () => {
  it("no scale when the shape of the area is not the shape of the image", () => {
    const image = { width: 1000, height: 500 }
    expect(scaleFacts(image, points(500, 250), limitsOf(HIGH))).toEqual({
      scale: 0.5,
      proved: true,
    })
    expect(scaleFacts(image, points(500, 500), limitsOf(HIGH))).toEqual({ proved: false })
    expect(scaleFacts(null, points(500, 250), limitsOf(HIGH))).toEqual({ proved: false })
  })
})

describe("formatFor", () => {
  const large = { width: 2000, height: 1400 }
  const small = { width: 1100, height: 1000 }

  it("PNG up to 2,000,000 bytes, then JPEG", () => {
    expect(formatFor(2_000_000, large, limitsOf(HIGH))).toBe("png")
    expect(formatFor(2_000_001, large, limitsOf(HIGH))).toBe("jpeg")
  })

  it("1.1 million pixels or less: PNG, also over 2,000,000 bytes", () => {
    expect(formatFor(2_440_000, small, limitsOf(HIGH))).toBe("png")
    expect(formatFor(2_440_000, { width: 1101, height: 1000 }, limitsOf(HIGH))).toBe("jpeg")
  })

  it("the byte limit of the provider wins, and it counts base64", () => {
    const limits = limitsOf(HIGH, { maxBytesPerItem: 4000 })
    expect(formatFor(3000, small, limits)).toBe("png")
    expect(formatFor(3001, small, limits)).toBe("jpeg")
  })

  it("a model that accepts only one of the formats gets that one", () => {
    const only = (type: string) => limitsOf(HIGH, { acceptedMimeTypes: new Set([type]) })
    expect(formatFor(100, small, only("image/jpeg"))).toBe("jpeg")
    expect(formatFor(9_000_000, large, only("image/png"))).toBe("png")
  })
})

describe.skipIf(!canTransformImages())("fitImageForModel", () => {
  const CORNERS: [name: string, w: number, h: number, pw: number, ph: number][] = [
    ["full screen", 3024, 1964, 1512, 982],
    ["large full screen", 3600, 2338, 1800, 1169],
    ["small window", 820, 620, 410, 310],
    ["tall window", 900, 2200, 450, 1100],
    ["area", 400, 300, 200, 150],
    ["smaller than the limit", 1200, 800, 1200, 800],
  ]
  for (const [name, w, h, pw, ph] of CORNERS) {
    it(`${name}: the last pixel gives the last point`, async () => {
      const bytes = png(w, h)
      for (const seen of [STANDARD, HIGH, undefined]) {
        for (const hints of [points(pw, ph), full(pw, ph)]) {
          const r = await fitImageForModel(bytes, hints, limitsOf(seen))
          if (r?.scale === undefined) throw new Error("no scale")
          expect(imageDimensions(r.bytes)).toEqual({ width: r.width, height: r.height })
          expect(Math.abs(r.width * r.scale - pw)).toBeLessThan(1)
          expect(Math.abs(r.height * r.scale - ph)).toBeLessThan(1)
          expect(r.proved).toBe(seen !== undefined)
        }
      }
    })
  }

  it("no resize: the same bytes", async () => {
    const bytes = png(2000, 1400)
    const r = await fitImageForModel(bytes, full(1000, 700), limitsOf(HIGH))
    expect(r?.bytes).toBe(bytes)
    expect(r?.scale).toBe(0.5)
  })

  it("a resized PNG is PNG inside the byte limit, and JPEG above it", async () => {
    const bytes = png(1920, 1080, 6)
    const hints = points(960, 540)
    const a = await fitImageForModel(bytes, hints, limitsOf(STANDARD))
    expect([a?.mimeType, a?.width, a?.height]).toEqual(["image/png", 1456, 819])
    const over = Math.ceil((a?.bytes.length ?? 0) / 3) * 4 - 1
    const b = await fitImageForModel(bytes, hints, limitsOf(STANDARD, { maxBytesPerItem: over }))
    expect([b?.mimeType, b?.width, b?.height]).toEqual(["image/jpeg", 1456, 819])
  })

  it("a PNG over 2,000,000 bytes becomes a JPEG of quality 95, also with no resize", async () => {
    const bytes = png(1600, 1400, 8)
    expect(bytes.length).toBeGreaterThan(2_000_000)
    const size = { width: 1600, height: 1400 }
    const r = await fitImageForModel(bytes, full(800, 700), limitsOf(HIGH))
    expect(r).toMatchObject({ mimeType: "image/jpeg", ...size, scale: 0.5, proved: true })
    const best = await encodeAtSize(bytes, size, "jpeg", 95)
    expect(r?.bytes).toEqual(best as Uint8Array)

    // JPEG 95 over the provider limit: first a lower quality at the same size.
    const maxBytesPerItem = Math.ceil((best?.length ?? 0) / 3) * 4 - 1
    const lower = await fitImageForModel(bytes, full(800, 700), limitsOf(HIGH, { maxBytesPerItem }))
    expect(lower).toMatchObject({ mimeType: "image/jpeg", ...size, scale: 0.5 })
    expect(lower?.bytes).toEqual((await encodeAtSize(bytes, size, "jpeg", 90)) as Uint8Array)
  })

  it("a JPEG source: the same bytes at the correct size, else a JPEG", async () => {
    const jpeg = await encodeAtSize(png(1920, 1080), { width: 1920, height: 1080 }, "jpeg", 80)
    if (!jpeg) throw new Error("no encoder")
    expect((await fitImageForModel(jpeg, full(960, 540), limitsOf(HIGH)))?.bytes).toBe(jpeg)
    const r = await fitImageForModel(jpeg, full(960, 540), limitsOf(STANDARD))
    expect(r).toMatchObject({ mimeType: "image/jpeg", width: 1456, height: 819, scale: 0.65934 })
  })

  it("the same source gives the same bytes, so a cached prefix stays valid", async () => {
    const bytes = png(1920, 1080, 6)
    const run = () => fitImageForModel(bytes, points(960, 540), limitsOf(STANDARD))
    expect(await run()).toEqual(await run())
  })
})

describe.skipIf(!canTransformImages() || !textFixturesPresent())(
  "each path of a hinted image",
  () => {
    it("known model: a true scale", async () => {
      const r = await read(png(1920, 1080), limitsOf(STANDARD), points(960, 540))
      expect(r.size).toEqual({ width: 1456, height: 819 })
      expect(r.summary).toEndWith(
        " attached below. To get points, multiply each pixel position by 0.65934. Pixel positions and points start at the top left corner of this image.]",
      )
    })

    it("unknown model: the text says that the scale is not proved", async () => {
      const r = await read(png(3600, 2338), limitsOf(), points(1800, 1169))
      expect(r.size).toEqual({ width: 1372, height: 891 })
      expect(r.summary).toEndWith(
        ". To get points, multiply each pixel position by 1.312 (can be wrong for this model: check the first click). Pixel positions and points start at the top left corner of this image.]",
      )
    })

    it("JPEG over the byte limit: a smaller image with its own true scale", async () => {
      const limits = limitsOf(STANDARD, { maxBytesPerItem: 150_000 })
      const r = await read(png(1920, 1080, 8), limits, points(960, 540))
      const width = r.size?.width ?? 0
      expect(width).toBeLessThan(1456)
      expect(r.sent.length).toBeLessThan(150_000)
      const scale = Number(
        /multiply each pixel position by (\d+\.\d+)\. Pixel/.exec(r.summary)?.[1],
      )
      expect(Math.abs(width * scale - 960)).toBeLessThan(1)
      expect(Math.abs((r.size?.height ?? 0) * scale - 540)).toBeLessThan(1)
    })

    it("core cannot encode: a scale only when the model sees the image at its size", async () => {
      // The header is good and the pixels are absent.
      const broken = (w: number, h: number) => png(w, h).slice(0, 40)
      const small = broken(800, 600)
      const a = await read(small, limitsOf(STANDARD), points(400, 300))
      expect(Buffer.from(a.sent).equals(Buffer.from(small))).toBe(true)
      expect(a.summary).toContain("multiply each pixel position by 0.5. Pixel")
      for (const seen of [STANDARD, undefined]) {
        const b = await read(broken(3024, 1964), limitsOf(seen), points(1512, 982))
        expect(b.size).toEqual({ width: 3024, height: 1964 })
        expect(b.summary).toEndWith(
          ". No scale: do not calculate click positions from this image.]",
        )
        expect(b.summary).not.toContain("multiply")
      }
      // Over the side limit of a request with many images.
      const many = limitsOf(HIGH, { manyImages: { threshold: 20, maxDimension: 3000 } })
      const c = await read(broken(3024, 1964), many, points(1512, 982))
      expect(c.summary).toEndWith(". No scale: do not calculate click positions from this image.]")
    })

    it("the old fitter sends the image: one number, the scale", async () => {
      const small = await encodeAtSize(png(1920, 1080), { width: 960, height: 540 }, "jpeg")
      if (!small) throw new Error("no encoder")
      const strategy = "1920x1080 to 960x540 jpeg q85, factor 0.5"
      const fit = async () => ({
        bytes: small,
        mimeType: "image/jpeg",
        width: 960,
        height: 540,
        strategy,
      })
      const limits = limitsOf(STANDARD, { maxBytesPerItem: 100 })
      const ctx = { modalities: MODALITIES, limits, fit }
      const source = png(1920, 1080)
      const hinted = await decideReadFile(source, ctx, text, points(960, 540))
      expect(hinted).toMatchObject({ kind: "image", fitted: strategy })
      const line = hinted.kind === "image" ? hinted.summary : ""
      expect(line).toContain("attached below. To get points, multiply each pixel position by 1.")
      expect(line).not.toContain("factor")
      const plain = await decideReadFile(source, ctx, text)
      expect(plain.kind === "image" && plain.summary).toContain(strategy)
    })

    it("no hints: the source bytes and no word about a scale", async () => {
      const bytes = png(3024, 1964)
      const r = await read(bytes, limitsOf(STANDARD))
      expect(Buffer.from(r.sent).equals(Buffer.from(bytes))).toBe(true)
      expect(r.summary).not.toContain("scale")
    })

    it("an attachment: each image has its own scale", async () => {
      const r = await processToolAttachments({
        attachments: [
          { bytes: png(1920, 1080), hints: points(960, 540) },
          { bytes: png(400, 300), hints: points(200, 150) },
        ],
        toolName: "Shot",
        toolUseId: "toolu_1",
        store: null,
        media: { modalities: MODALITIES, limits: limitsOf(STANDARD) },
        ...(text ? { text } : {}),
        sb: { render: () => "" },
      })
      expect(r.textLines[0]).toContain("pixel position by 0.65934.")
      expect(r.textLines[1]).toContain("pixel position by 0.5.")
      expect(r.media).toHaveLength(2)
    })
  },
)
