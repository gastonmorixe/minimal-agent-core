/**
 * An image that enters the history (Read, tool attachments, user attachments)
 * is resized to the smallest side limit that can apply later.
 */

import { describe, expect, it } from "bun:test"

import type { ToolAttachment } from "../../plugin-api/src/types/plugin.ts"
import type { ModalitySupport } from "../llm/capabilities.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import type { MediaLimits } from "./limits.ts"
import { imageDimensions } from "./probe.ts"
import { decideReadFile } from "./read-file.ts"
import { createMediaRegistry } from "./registry.ts"
import { resolveMediaTurn } from "./resolve.ts"
import { formatMediaToken } from "./token.ts"
import { processToolAttachments } from "./tool-attachment.ts"
import { canTransformImages, fitImageToBudget } from "./transform.ts"

const withBackend = it.skipIf(!canTransformImages())
const modalities: ModalitySupport = { image: true, audio: false, pdf: true, video: false }
const PLAIN = defaultMediaLimits()
const MANY: MediaLimits = { ...PLAIN, manyImages: { threshold: 20, maxDimension: 3000 } }
/** Gives the facts of a text as JSON. */
const FACTS = {
  resolve: (kind: string, facts: Record<string, unknown>) => JSON.stringify({ kind, ...facts }),
} as unknown as NonNullable<Parameters<typeof decideReadFile>[2]>

interface TestImage {
  resize(w: number, h: number, o: { fit: "fill" }): TestImage
  png(): TestImage
  jpeg(o: { quality: number }): TestImage
  bytes(): Promise<Uint8Array>
}

async function picture(w: number, h: number, type: "png" | "jpeg"): Promise<Uint8Array> {
  const Image = (Bun as unknown as { Image: new (b: Uint8Array) => TestImage }).Image
  const seed = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  )
  const sized = new Image(seed).resize(w, h, { fit: "fill" })
  return type === "png" ? sized.png().bytes() : sized.jpeg({ quality: 60 }).bytes()
}

/** A PNG header with these sides and no pixel data. */
function header(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(32)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}

const sides = (b: Uint8Array) => imageDimensions(b)
const inline = (block: unknown): Buffer =>
  Buffer.from((block as { source: { data: string } }).source.data, "base64")

describe("fitImageToBudget: both sides", () => {
  withBackend("a portrait image fits on its height, and the size is the real one", async () => {
    const r = await fitImageToBudget(await picture(1000, 4000, "jpeg"), {
      maxEncodedBytes: 5_000_000,
      maxLongEdge: 3000,
    })
    expect(sides(r!.bytes)).toEqual({ width: 750, height: 3000 })
    expect([r!.width, r!.height]).toEqual([750, 3000])
    expect(r!.strategy).toContain("factor 0.75")
  })

  withBackend("keepPng keeps the format, and the same input gives the same bytes", async () => {
    const png = await picture(3600, 2338, "png")
    const opts = { maxEncodedBytes: 5_000_000, maxLongEdge: 3000, keepPng: true }
    const [a, b] = [await fitImageToBudget(png, opts), await fitImageToBudget(png, opts)]
    expect(a!.mimeType).toBe("image/png")
    expect(Buffer.compare(a!.bytes, b!.bytes)).toBe(0)
  })
})

describe("Read", () => {
  withBackend("resizes an image over the many-image side and tells the new size", async () => {
    const d = await decideReadFile(
      await picture(3600, 2338, "png"),
      { modalities, limits: MANY },
      FACTS,
    )
    if (d.kind !== "image") throw new Error(`expected an image, got ${d.kind}`)
    expect(sides(inline(d.block))).toEqual({ width: 3000, height: 1948 })
    expect(JSON.parse(d.summary)).toMatchObject({
      width: 3000,
      height: 1948,
      fittedStrategy: "3600×2338→3000×1948 png, factor 0.8333",
    })
  })

  withBackend("an image inside the limit stays byte-identical", async () => {
    const bytes = await picture(3000, 2000, "jpeg")
    const d = await decideReadFile(bytes, { modalities, limits: MANY }, FACTS)
    if (d.kind !== "image") throw new Error(`expected an image, got ${d.kind}`)
    expect(Buffer.compare(inline(d.block), bytes)).toBe(0)
    expect(d.fitted).toBeNull()
  })

  withBackend("a provider with no many-image rule keeps the large image", async () => {
    const bytes = await picture(3600, 2338, "jpeg")
    const d = await decideReadFile(bytes, { modalities, limits: PLAIN }, FACTS)
    if (d.kind !== "image") throw new Error(`expected an image, got ${d.kind}`)
    expect(Buffer.compare(inline(d.block), bytes)).toBe(0)
  })

  it("refuses a decode bomb from its header", async () => {
    const d = await decideReadFile(header(60_000, 60_000), { modalities, limits: MANY }, FACTS)
    expect(d.kind).toBe("rejected")
    if (d.kind === "rejected") expect(d.message).toContain('"maxDimension":8000')
  })

  it("an image that cannot be resized stays when a request with few images permits it", async () => {
    const bytes = header(8000, 7000)
    const d = await decideReadFile(bytes, { modalities, limits: MANY }, FACTS)
    if (d.kind !== "image") throw new Error(`expected an image, got ${d.kind}`)
    expect(Buffer.compare(inline(d.block), bytes)).toBe(0)
  })
})

describe("tool attachments", () => {
  withBackend("the text next to a screenshot gives the new size and the factor", async () => {
    const attachments: ToolAttachment[] = [{ bytes: await picture(3600, 2338, "png") }]
    const r = await processToolAttachments({
      attachments,
      toolName: "Shot",
      toolUseId: "t1",
      store: null,
      media: { modalities, limits: MANY },
      text: FACTS,
      sb: { render: () => "" } as unknown as Parameters<typeof processToolAttachments>[0]["sb"],
    })
    expect(sides(inline(r.media[0]))).toEqual({ width: 3000, height: 1948 })
    expect(r.textLines.join()).toContain("3600×2338→3000×1948 png, factor 0.8333")
  })
})

describe("user attachments", () => {
  const send = async (bytes: Uint8Array, limits: MediaLimits) => {
    const registry = createMediaRegistry()
    const item = await registry.registerBytes(bytes, "clipboard", "image/png")
    return resolveMediaTurn({ text: formatMediaToken(item), registry, limits, modalities })
  }

  withBackend("a large image fits the many-image side, a small one does not change", async () => {
    const big = await send(await picture(2338, 3600, "png"), MANY)
    expect(sides(inline(big.content[0]))).toEqual({ width: 1948, height: 3000 })
    expect(big.fitted[0]?.strategy).toContain("factor 0.8333")
    const bytes = await picture(800, 600, "png")
    const small = await send(bytes, MANY)
    expect(Buffer.compare(inline(small.content[0]), bytes)).toBe(0)
    expect(small.fitted).toEqual([])
  })

  it("an image that cannot be resized stays when a request with few images permits it", async () => {
    const bytes = header(8000, 7000)
    const r = await send(bytes, MANY)
    expect(Buffer.compare(inline(r.content[0]), bytes)).toBe(0)
    expect(r.rejected).toEqual([])
  })

  withBackend("a provider with no many-image rule keeps the large image", async () => {
    const bytes = await picture(3600, 2338, "png")
    const r = await send(bytes, PLAIN)
    expect(Buffer.compare(inline(r.content[0]), bytes)).toBe(0)
  })
})
