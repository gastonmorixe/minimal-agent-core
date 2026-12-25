/**
 * Tests for rules of the image fit that no other test finds when they break
 * (review 55 of 2026-12-25).
 *
 * @module media/fit-rules.test
 */

import { deflateSync } from "node:zlib"

import { describe, expect, it } from "bun:test"

import { messageFromCanonical } from "../llm/codec/message-codec.ts"
import type { ContentBlock, ImageBlock } from "../llm/messages.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { fitImageForModel } from "./fit-for-model.ts"
import { largestFit } from "./hints.ts"
import { imageDimensions } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { fitRequestImages } from "./request-images.ts"
import { canTransformImages } from "./transform.ts"

const HIGH = { maxSide: 2576, patches: { size: 28, max: 4784 } }
const STANDARD = { maxSide: 1568, patches: { size: 28, max: 1568 } }

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
  return out
}

/** An RGB PNG with random pixels, and with a tRNS chunk if `trns`. */
function rgb(width: number, height: number, trns: boolean): Uint8Array {
  const rows = Buffer.alloc(height * (width * 3 + 1))
  let n = 1
  for (let i = 0; i < rows.length; i++) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    if (i % (width * 3 + 1) !== 0) rows[i] = n >>> 25
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 2
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", head),
      ...(trns ? [chunk("tRNS", Buffer.alloc(6))] : []),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

describe("largestFit", () => {
  it("an exact half goes to the even number, as on the page of the provider", () => {
    // `Math.round` gives 1103x1092.
    const size = largestFit({ width: 1152, height: 1140 }, STANDARD)
    expect(size).toEqual({ width: 1104, height: 1092 })
  })
})

describe.skipIf(!canTransformImages())("the format and the cache", () => {
  it("a PNG with a tRNS chunk stays PNG, one with none becomes JPEG", async () => {
    const limits = { ...defaultMediaLimits(), seen: HIGH }
    const hints = { pointSize: { width: 600, height: 500 }, detail: "full" as const }
    const kinds = []
    for (const trns of [true, false]) {
      const bytes = rgb(1200, 1000, trns)
      expect(bytes.length).toBeGreaterThan(2_000_000)
      kinds.push((await fitImageForModel(bytes, hints, limits))?.mimeType)
    }
    expect(kinds).toEqual(["image/png", "image/jpeg"])
  })

  it("a second learned side limit makes the same picture smaller again", async () => {
    const data = Buffer.from(rgb(1200, 1000, false)).toString("base64")
    const image: ImageBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
      pointSize: { width: 600, height: 500 },
      scaleProved: true,
    }
    const model = { ...defaultMediaLimits(), seen: HIGH }
    for (const maxSide of [1000, 700]) {
      const r = await fitRequestImages([{ role: "user", content: [image] }], { maxSide, model })
      const [sent, line] = (r.messages[0]?.content ?? []) as [ImageBlock, { text: string }]
      const out = sent.source.type === "base64" ? sent.source.data : ""
      expect(imageDimensions(Buffer.from(out, "base64"))?.width).toBe(maxSide)
      const scale = Number((600 / maxSide).toPrecision(5))
      expect(line.text).toContain(`multiply each pixel position by ${scale}.`)
    }
  })
})

describe("the marks and the text", () => {
  it("a canonical image keeps both marks in the history", () => {
    const pointSize = { width: 600, height: 500 }
    const source = { kind: "base64" as const, mediaType: "image/png", data: "AA==" }
    const message = messageFromCanonical({
      role: "user",
      content: [{ type: "image", source, pointSize, scaleProved: true }],
    })
    const stored: ContentBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AA==" },
      pointSize,
      scaleProved: true,
    }
    expect(message.content).toEqual([stored])
  })

  it.skipIf(!textFixturesPresent())("a size that cannot be read: no scale", async () => {
    const modalities = { image: true, audio: false, pdf: false, video: false }
    const d = await decideReadFile(
      rgb(10, 10, false).slice(0, 12),
      { modalities, limits: { ...defaultMediaLimits(), seen: HIGH } },
      fixtureSyntheticTextResolver(),
      { pointSize: { width: 5, height: 5 } },
    )
    expect(d.kind === "image" && d.summary).toContain("No scale: do not calculate click positions")
  })
})
