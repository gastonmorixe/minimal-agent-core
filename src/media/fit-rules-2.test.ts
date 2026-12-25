/** Rules of the repair that no test of the change found (report 77). */
import { deflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel } from "./fit-for-model.ts"
import { isTurnedByExif } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { fitRequestImages } from "./request-images.ts"

const chunk = (type: string, data: Uint8Array): Buffer => {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
  return out
}
/** RGBA: the left quarter is clear, the rest is noise. */
function png(width: number, height: number, extra: Buffer[] = []): Uint8Array {
  const rows = Buffer.alloc(height * (width * 4 + 1))
  let n = 1
  for (let i = 0; i < rows.length; i++) {
    const x = i % (width * 4 + 1)
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    if (x > width) rows[i] = x % 4 === 0 ? 255 : n >>> 25
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 6
  const start = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const parts = [start, chunk("IHDR", head), ...extra, chunk("IDAT", deflateSync(rows))]
  return new Uint8Array(Buffer.concat([...parts, chunk("IEND", Buffer.alloc(0))]))
}
const tiff = (value: number, type = 3): Buffer => {
  const out = Buffer.from("4d4d002a000000080001011200030000000100000000000000000000", "hex")
  out.writeUInt16BE(type, 12)
  if (type === 3) out.writeUInt16BE(value, 18)
  else out.writeUInt32BE(value, 18)
  return out
}
const segment = (marker: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([0xff, marker, 0, body.length + 2]), body])
const exif = (value: number): Buffer =>
  segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff(value)]))
const jpeg = (...parts: Buffer[]): Uint8Array =>
  new Uint8Array(
    Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts, Buffer.from([0xff, 0xda, 0, 2])]),
  )
const eXIf = (value: number, type?: number): Buffer => chunk("eXIf", tiff(value, type))
const SEEN = { maxSide: 2576, patches: { size: 28, max: 4784 } }

describe("the EXIF orientation", () => {
  it("each block counts, not only the first one", () => {
    expect(isTurnedByExif(png(8, 8, [eXIf(1), eXIf(3)]))).toBe(true)
  })
  it("a value of a different type cannot be read", () => {
    expect(isTurnedByExif(png(8, 8, [eXIf(3, 4)]))).toBe(true)
  })
  it("a block with a wrong TIFF number cannot be read", () => {
    const bad = tiff(1)
    bad[3] = 43
    expect(isTurnedByExif(png(8, 8, [chunk("eXIf", bad)]))).toBe(true)
  })
  it("a JPEG with a JFIF part or fill bytes before the EXIF part", () => {
    const jfif = segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"))
    expect(isTurnedByExif(jpeg(jfif, exif(3)), "image/jpeg")).toBe(true)
    expect(isTurnedByExif(jpeg(Buffer.from([0xff, 0xff]), exif(3)), "image/jpeg")).toBe(true)
    expect(isTurnedByExif(jpeg(jfif, exif(1)), "image/jpeg")).toBe(false)
  })
  it("no mark also when no fitter can change the picture", async () => {
    const limits = { ...defaultMediaLimits(), maxDimension: 4 }
    const ctx = {
      modalities: { image: true, audio: false, pdf: false, video: false },
      limits: { ...limits, maxDimension: 40, manyImages: { threshold: 20, maxDimension: 10 } },
      fit: async () => null,
    }
    const cut = png(30, 30, [eXIf(3)]).slice(0, 80)
    const d = await decideReadFile(cut, ctx, undefined, { pointSize: { width: 15, height: 15 } })
    if (d.kind !== "image") throw new Error(d.kind)
    expect(d.block).not.toHaveProperty("pointSize")
  })
})

it("a damaged mark is no mark: no sentence about a number", async () => {
  const source = { type: "base64" as const, media_type: "image/png", data: "AAAA" }
  const block = { type: "image" as const, source, pointSize: { width: 0, height: 5 } }
  const r = await fitRequestImages([{ role: "user", content: [block] }], { maxImages: 0 })
  expect(r.messages[0]?.content).toEqual([
    { type: "text", text: "image not sent: it is over an image limit of this model" },
  ])
})

it("a model that takes only PNG gets the transparency too", async () => {
  const bytes = png(600, 500)
  const limits = {
    ...defaultMediaLimits(),
    seen: SEEN,
    acceptedMimeTypes: new Set(["image/png"]),
    maxBytesPerItem: Math.floor(bytes.length * 1.1),
  }
  const r = await fitImageForModel(
    bytes,
    { pointSize: { width: 600, height: 500 }, detail: "full" },
    limits,
  )
  expect(r?.mimeType).toBe("image/png")
  // Each clear pixel stays clear: the top left one has alpha 0 in the encoded picture.
  const { inflateSync } = await import("node:zlib")
  const view = Buffer.from(r?.bytes ?? [])
  const parts: Buffer[] = []
  for (let at = 8; at + 8 <= view.length; at += view.readUInt32BE(at) + 12) {
    if (view.toString("latin1", at + 4, at + 8) === "IDAT")
      parts.push(view.subarray(at + 8, at + 8 + view.readUInt32BE(at)))
  }
  expect(inflateSync(Buffer.concat(parts))[4]).toBe(0)
})
