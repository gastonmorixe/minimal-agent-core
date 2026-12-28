/**
 * Tests for an image with `hints` and an EXIF orientation. A wrong scale sends
 * a click to a wrong place, so the scale must be true or absent.
 *
 * @module media/exif-turn.test
 */

import { deflateSync, inflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import type { MediaHints } from "../llm/canonical-messages.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel } from "./fit-for-model.ts"
import { type Dimensions, imageDimensions, sniffMime } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { canTransformImages, encodeAtSize } from "./transform.ts"

const LIMITS = {
  ...defaultMediaLimits(),
  seen: { maxSide: 1568, patches: { size: 28, max: 1568 } },
}
const MODALITIES = { image: true, audio: false, pdf: true, video: false }
// LARGE has more patches than `LIMITS.seen` permits, so core must make it
// smaller (to 1344x896). SMALL is inside the limits and keeps its bytes. More
// pixels in LARGE prove nothing more: they only add decode time to each fit.
const LARGE = { width: 1800, height: 1200 }
const SMALL = { width: 1200, height: 800 }

const full = ({ width, height }: Dimensions): MediaHints => ({
  pointSize: { width: width / 2, height: height / 2 },
  detail: "full",
})

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
  return out
}

/** A PNG that is white, with a black part at the top left. */
function png({ width, height }: Dimensions): Buffer {
  const rows = Buffer.alloc(height * (width + 1), 255)
  for (let y = 0; y < height; y++) {
    rows[y * (width + 1)] = 0
    if (y < height / 2) rows.fill(0, y * (width + 1), y * (width + 1) + 1 + width / 2)
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** A TIFF block with one tag: the orientation, or `tag`. */
function tiff(value: number, little = false, tag = 0x0112): Buffer {
  const out = Buffer.alloc(26)
  const u16 = (v: number, at: number) =>
    little ? out.writeUInt16LE(v, at) : out.writeUInt16BE(v, at)
  const u32 = (v: number, at: number) =>
    little ? out.writeUInt32LE(v, at) : out.writeUInt32BE(v, at)
  out.write(little ? "II" : "MM", 0, "latin1")
  u16(42, 2)
  u32(8, 4)
  u16(1, 8)
  u16(tag, 10)
  u16(3, 12)
  u32(1, 14)
  u16(value, 18)
  return out
}

/** Put an `eXIf` chunk in a PNG, before the pixels or after them. */
function pngWith(source: Buffer, exif: Buffer, last = false): Uint8Array {
  const at = last ? source.length - 12 : 33
  return new Uint8Array(
    Buffer.concat([source.subarray(0, at), chunk("eXIf", exif), source.subarray(at)]),
  )
}

/** Put an `EXIF` chunk in a WebP, after a chunk with an odd size. */
function webpWith(source: Uint8Array, exif: Buffer): Uint8Array {
  const { width, height } = imageDimensions(source) ?? { width: 0, height: 0 }
  const riff = (type: string, data: Uint8Array): Buffer => {
    const head = Buffer.alloc(8)
    head.write(type, 0, "latin1")
    head.writeUInt32LE(data.length, 4)
    return Buffer.concat([head, data, Buffer.alloc(data.length % 2)])
  }
  const canvas = Buffer.alloc(10)
  canvas[0] = 8
  canvas.writeUIntLE(width - 1, 4, 3)
  canvas.writeUIntLE(height - 1, 7, 3)
  const body = Buffer.concat([
    Buffer.from("WEBP"),
    riff("VP8X", canvas),
    source.subarray(12),
    riff("XXXX", Buffer.alloc(3)),
    riff("EXIF", exif),
  ])
  return new Uint8Array(riff("RIFF", body))
}

function jpegWith(source: Uint8Array, exif: Buffer): Uint8Array {
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exif])
  const head = Buffer.from([0xff, 0xe1, 0, body.length + 2])
  return new Uint8Array(Buffer.concat([source.subarray(0, 2), head, body, source.subarray(2)]))
}

interface Encoder {
  webp(opts: { lossless: boolean }): { bytes(): Promise<Uint8Array> }
}
const webp = (size: Dimensions): Promise<Uint8Array> => {
  const Image = (Bun as unknown as { Image: new (b: Uint8Array) => Encoder }).Image
  return new Image(png(size)).webp({ lossless: true }).bytes()
}

async function jpeg(size: Dimensions): Promise<Uint8Array> {
  const out = await encodeAtSize(png(size), size, "jpeg", 90)
  if (!out) throw new Error("no encoder")
  return out
}

/** Blocks that are not good TIFF data. */
const BROKEN: Record<string, Buffer> = {
  empty: Buffer.alloc(0),
  short: Buffer.from("MM"),
  "a bad byte order": Buffer.concat([Buffer.from("XX"), tiff(6).subarray(2)]),
  "a directory after the end": Buffer.concat([
    tiff(6).subarray(0, 4),
    Buffer.alloc(4, 255),
    tiff(6).subarray(8),
  ]),
  "more tags than data": Buffer.concat([
    tiff(1, false, 0x0100).subarray(0, 8),
    Buffer.alloc(2, 255),
    tiff(1, false, 0x0100).subarray(10),
  ]),
}

describe.skipIf(!canTransformImages())("a PNG or a WebP with an EXIF orientation", () => {
  for (const size of [LARGE, SMALL]) {
    it(`${size.width}x${size.height}: a scale only for orientation 1`, async () => {
      const plain = png(size)
      const web = await webp(size)
      for (let orientation = 1; orientation <= 8; orientation++) {
        for (const little of [false, true]) {
          const exif = tiff(orientation, little)
          const sources = [
            pngWith(plain, exif),
            pngWith(plain, exif, true),
            webpWith(web, exif),
            webpWith(web, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), exif])),
          ]
          // The 4 fits run at the same time: each one is a decode and an encode
          // of the full picture, and 64 of them in sequence are slow.
          const fits = await Promise.all(
            sources.map((bytes) => fitImageForModel(bytes, full(size), LIMITS)),
          )
          for (const [i, r] of fits.entries()) {
            if (!r) throw new Error("no image")
            const name = `${sniffMime(sources[i] ?? new Uint8Array())} ${i} ${orientation} ${little}`
            expect([name, r.scale !== undefined, r.proved]).toEqual([
              name,
              orientation === 1,
              orientation === 1,
            ])
          }
        }
      }
    })
  }

  it("a block with no orientation keeps its scale, as a normal screenshot", async () => {
    const bytes = pngWith(png(SMALL), tiff(1200, false, 0x0100))
    expect(await fitImageForModel(bytes, full(SMALL), LIMITS)).toMatchObject({
      bytes,
      scale: 0.5,
      proved: true,
    })
  })

  it("a broken block: no error and no scale", async () => {
    const web = await webp(SMALL)
    for (const exif of Object.values(BROKEN)) {
      for (const bytes of [pngWith(png(SMALL), exif), webpWith(web, exif)]) {
        const r = await fitImageForModel(bytes, full(SMALL), LIMITS)
        expect(r).toMatchObject({ width: 1200, height: 800, proved: false })
        expect(r?.scale).toBeUndefined()
      }
    }
    // The size of the chunk is larger than the file.
    const cut = pngWith(png(SMALL), tiff(6)).slice(0, 33 + 8 + 10)
    expect((await fitImageForModel(cut, full(SMALL), LIMITS))?.scale).toBeUndefined()
  })

  it.skipIf(!textFixturesPresent())("the block gets no mark, so no later scale", async () => {
    const text = fixtureSyntheticTextResolver()
    const bytes = pngWith(png(LARGE), tiff(3))
    const small = await jpeg(SMALL)
    const fit = async () => ({ ...SMALL, bytes: small, mimeType: "image/jpeg", strategy: "s" })
    // Also when `fitImageForModel` refuses the picture and the old fitter sends it.
    for (const limits of [LIMITS, { ...LIMITS, maxBytesPerItem: 100 }]) {
      const ctx = { modalities: MODALITIES, limits, fit }
      const d = await decideReadFile(bytes, ctx, text, full(LARGE))
      if (d.kind !== "image") throw new Error(`got ${d.kind}`)
      expect(d.block).not.toHaveProperty("pointSize")
      expect(d.block).not.toHaveProperty("scaleProved")
      expect(d.summary).toContain("No scale: do not calculate click positions")
    }
  })
})

describe.skipIf(!canTransformImages())("a JPEG with an EXIF orientation", () => {
  it("2 to 8: encoded again, upright and with no tag", async () => {
    // The black part of the stored picture is at the top left.
    const corner = ["", "tl", "tr", "br", "bl", "tl", "tr", "br", "bl"]
    const source = await jpeg(SMALL)
    for (let orientation = 1; orientation <= 8; orientation++) {
      const bytes = jpegWith(source, tiff(orientation))
      const turned = { width: SMALL.height, height: SMALL.width }
      const shown = orientation >= 5 ? turned : SMALL
      const r = await fitImageForModel(bytes, full(shown), LIMITS)
      expect(r).toMatchObject({ ...shown, scale: 0.5, proved: true })
      if (!r) throw new Error("no image")
      if (orientation === 1) {
        expect(r.bytes).toBe(bytes)
        continue
      }
      expect(Buffer.from(r.bytes).includes("Exif")).toBe(false)
      expect([orientation, await darkCorner(r.bytes)]).toEqual([
        orientation,
        corner[orientation] ?? "",
      ])
    }
  })

  it("a broken block: encoded again. Core cannot decode it: no scale", async () => {
    const source = await jpeg(SMALL)
    for (const exif of Object.values(BROKEN)) {
      const bytes = jpegWith(source, exif)
      const r = await fitImageForModel(bytes, full(SMALL), LIMITS)
      expect(r).toMatchObject({ ...SMALL, scale: 0.5 })
      expect(Buffer.from(r?.bytes ?? []).includes("Exif")).toBe(false)
    }
    const cut = jpegWith(source, tiff(3)).slice(0, 400)
    expect(imageDimensions(cut)).toEqual(SMALL)
    expect((await fitImageForModel(cut, full(SMALL), LIMITS))?.scale).toBeUndefined()
  })

  it("no hints: the bytes and the tag stay", async () => {
    const bytes = jpegWith(await jpeg(SMALL), tiff(3))
    const d = await decideReadFile(bytes, { modalities: MODALITIES, limits: LIMITS })
    const data = d.kind === "image" && d.block.source.kind === "base64" ? d.block.source.data : ""
    expect(data).toBe(Buffer.from(bytes).toString("base64"))
  })
})

/** The corner with the black part, read from a PNG of 2x2 pixels. */
async function darkCorner(bytes: Uint8Array): Promise<string> {
  const small = Buffer.from((await encodeAtSize(bytes, { width: 2, height: 2 }, "png")) ?? [])
  const parts: Buffer[] = []
  for (let at = 8; at + 8 <= small.length; at += small.readUInt32BE(at) + 12) {
    if (small.toString("latin1", at + 4, at + 8) !== "IDAT") continue
    parts.push(small.subarray(at + 8, at + 8 + small.readUInt32BE(at)))
  }
  const raw = inflateSync(Buffer.concat(parts))
  const red: number[] = []
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      const left = x === 0 ? 0 : (red[y * 2] ?? 0)
      const above = y === 0 ? 0 : (red[x] ?? 0)
      const corner = x === 0 || y === 0 ? 0 : (red[0] ?? 0)
      const value = raw[y * 9 + 1 + x * 4] ?? 0
      const filter = raw[y * 9] ?? 0
      const guess = [0, left, above, (left + above) >> 1][filter] ?? paeth(left, above, corner)
      red.push((value + guess) & 255)
    }
  }
  return ["tl", "tr", "bl", "br"][red.indexOf(Math.min(...red))] ?? ""
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const [da, db, dc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
  return da <= db && da <= dc ? a : db <= dc ? b : c
}
