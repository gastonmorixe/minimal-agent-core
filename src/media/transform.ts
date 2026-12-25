/**
 * Image fit-to-budget: shrink an oversize image until it fits a byte budget,
 * using Bun's native image pipeline (zero dependencies, no native-addon build).
 *
 * The problem this solves: a 4 MB macOS screenshot base64-encodes to ~5.6 MB,
 * which blows Anthropic's 5 MB-per-image wall and earns a deterministic 400.
 * Rather than just rejecting it, we downscale + re-encode it under the cap so
 * the user's "what is this?" still works. Vision models gain nothing from more
 * than ~1568px on the long edge (Anthropic's own guidance), so the downscale is
 * lossless in practice — it throws away pixels the model would have ignored.
 *
 * The engine is {@link https://bun.com/docs/runtime/image | Bun.Image}, a
 * Sharp-shaped pipeline added in Bun 1.3.14 (`.resize().jpeg().bytes()`). It is
 * feature-detected: on a runtime without `Bun.Image` (or when every attempt
 * fails) the functions return `null` and the caller falls back to rejecting the
 * item — nothing here ever throws into the submit path.
 *
 * @module media/transform
 */

import { base64EncodedSize, type MediaLimits } from "./limits.ts"
import { type Dimensions, imageDimensions } from "./probe.ts"

/** The pixel ceiling worth sending to a vision model; larger just burns tokens. */
export const VISION_LONG_EDGE_PX = 1568

/**
 * Hard ceiling on total pixels (width × height) we will ever DECODE.
 *
 * `metadata()` is a cheap header read, but `.resize()` triggers a full decode
 * that allocates roughly `width × height × 4` bytes of raw bitmap. A tiny,
 * highly-compressed file can declare an enormous canvas (e.g. 60000×60000 =
 * 3.6 gigapixels ≈ 14 GB decoded) — a classic decompression bomb that OOMs the
 * process. 50 megapixels is generous (an 8K display is ~33 MP, a 50 MP photo
 * comes off high-end phone sensors) yet blocks any bomb by orders of magnitude.
 * This is the single chokepoint: every decode path funnels through
 * {@link fitImageToBudget}, so this guard covers them all.
 */
export const MAX_DECODE_PIXELS = 50_000_000

/** Quality ladder walked (high → low) when re-encoding a lossy format. */
const QUALITY_LADDER = [85, 75, 65, 55, 45] as const

/** Dimension ladder (fractions of the first target) walked when quality alone won't fit. */
const SCALE_LADDER = [1, 0.75, 0.5] as const

/** A Bun.Image-like handle. Declared structurally so this module doesn't hard-depend on Bun types. */
interface BunImageLike {
  metadata(): Promise<{ width: number; height: number; format: string }>
  resize(
    width: number,
    height?: number,
    opts?: { fit?: "inside" | "fill"; withoutEnlargement?: boolean },
  ): BunImageLike
  jpeg(opts?: { quality?: number }): BunImageLike
  png(opts?: { palette?: boolean; colors?: number; dither?: boolean }): BunImageLike
  bytes(): Promise<Uint8Array>
}

interface BunImageCtor {
  new (input: Uint8Array): BunImageLike
}

/** The live `Bun.Image` constructor, or `null` on a runtime that lacks it. */
function bunImage(): BunImageCtor | null {
  const ctor = (globalThis as { Bun?: { Image?: unknown } }).Bun?.Image
  return typeof ctor === "function" ? (ctor as BunImageCtor) : null
}

/** True when this runtime can transform images (i.e. `Bun.Image` exists). */
export function canTransformImages(): boolean {
  return bunImage() !== null
}

/** What {@link fitImageToBudget} produced. */
export interface FitResult {
  /** The re-encoded, under-budget bytes. */
  bytes: Uint8Array
  /** Mime type of {@link bytes} (the output format may differ from the input). */
  mimeType: string
  /** Output dimensions in pixels. */
  width: number
  height: number
  /**
   * Human-readable summary of what was done, with the size factor, e.g.
   * `"3600×2338→1568×1018 jpeg q75, factor 0.4356"`.
   */
  strategy: string
  /** Dimensions of the input in pixels, as displayed. */
  source?: { width: number; height: number }
}

/**
 * The size of an image as a decoder shows it. For a JPEG with an EXIF
 * orientation of 5 to 8, the sides are not in the order of the header.
 *
 * @param bytes - The image.
 * @returns The size, or `null` when this runtime cannot read the image.
 */
export async function shownSize(bytes: Uint8Array): Promise<Dimensions | null> {
  const Image = bunImage()
  if (!Image) return null
  try {
    const { width, height } = await new Image(bytes).metadata()
    return { width, height }
  } catch {
    return null
  }
}

/** The formats that {@link encodeAtSize} can write. */
export type ImageFormat = "png" | "jpeg"

/**
 * Encode an image one time at an exact size.
 *
 * @param bytes - The source image.
 * @param size - The output size. Both sides go to `resize`.
 * @param format - The output format.
 * @param quality - The JPEG quality. PNG does not use it.
 * @returns The new bytes, or `null` when this runtime cannot decode the image.
 */
export async function encodeAtSize(
  bytes: Uint8Array,
  size: Dimensions,
  format: ImageFormat,
  quality = 95,
): Promise<Uint8Array | null> {
  const Image = bunImage()
  if (!Image) return null
  try {
    const { width, height } = await new Image(bytes).metadata()
    if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) return null
    const image = new Image(bytes).resize(size.width, size.height, { fit: "fill" })
    const out = format === "png" ? image.png() : image.jpeg({ quality })
    return await out.bytes()
  } catch {
    return null
  }
}

export interface FitOptions {
  /** The hard ceiling on the BASE64-ENCODED size (what the API actually weighs). */
  maxEncodedBytes: number
  /** Longest-edge ceiling in px. Default {@link VISION_LONG_EDGE_PX}. */
  maxLongEdge?: number
  /**
   * Keep a PNG as PNG when the resized PNG fits the budget. This keeps sharp
   * text and transparency (JPEG makes transparent pixels black).
   */
  keepPng?: boolean
}

/**
 * The fit options for an image that broke a limit of {@link MediaLimits}.
 *
 * An image that is only over the side limit of a provider with a many-image
 * rule keeps the largest permitted size and its PNG format. Each other image
 * goes down to {@link VISION_LONG_EDGE_PX}, or to a smaller side limit.
 *
 * @param limits - The limits from `ingestLimits`.
 * @param code - The rejection code of `checkMedia`.
 * @returns The options for {@link fitImageToBudget}.
 */
export function fitOptionsFor(limits: MediaLimits, code: string): FitOptions {
  const maxEncodedBytes = limits.maxBytesPerItem
  const side = limits.maxDimension
  if (side === null) return { maxEncodedBytes }
  if (code === "dimensions" && limits.manyImages) {
    return { maxEncodedBytes, maxLongEdge: side, keepPng: true }
  }
  return side < VISION_LONG_EDGE_PX ? { maxEncodedBytes, maxLongEdge: side } : { maxEncodedBytes }
}

/**
 * Shrink `bytes` until its base64 encoding fits `maxEncodedBytes`, or return
 * `null` if even the most aggressive attempt can't (or this runtime has no
 * image backend).
 *
 * Strategy, cheapest-effective first:
 *   1. Cap both sides at `maxLongEdge` (a 4K screenshot → 1568px is a huge
 *      win on its own and costs the model nothing).
 *   2. Re-encode as JPEG, walking the quality ladder down.
 *   3. If quality alone won't fit, step the dimensions down too.
 *
 * JPEG is the output: it is the universal lossy format every provider accepts,
 * and screenshots/photos shrink dramatically with imperceptible loss at q75+.
 * (PNG palette mode is great for flat UI art but unreliable for photos; we keep
 * this function predictable.)
 *
 * Pure-ish: reads no globals beyond `Bun.Image`, does no I/O, never throws.
 */
export async function fitImageToBudget(
  bytes: Uint8Array,
  opts: FitOptions,
): Promise<FitResult | null> {
  const Image = bunImage()
  if (!Image) return null

  const maxLongEdge = opts.maxLongEdge ?? VISION_LONG_EDGE_PX

  let srcW: number
  let srcH: number
  let isPng: boolean
  try {
    const meta = await new Image(bytes).metadata()
    srcW = meta.width
    srcH = meta.height
    isPng = meta.format === "png"
  } catch {
    return null // undecodable / unsupported format
  }
  if (srcW <= 0 || srcH <= 0) return null

  // Decompression-bomb chokepoint: metadata() (above) is a cheap header read,
  // but the .resize() below fully DECODES the image into a raw bitmap sized by
  // these declared dimensions. A crafted file can claim a multi-gigapixel canvas
  // from a few KB on disk. Reject over-cap images here, BEFORE any decode, using
  // the same `null` "can't fit" signal callers already treat as a clean
  // rejection. metadata() reports real width/height even when the cheap header
  // parser (imageDimensions) desynced to null, so this also closes that path.
  if (srcW * srcH > MAX_DECODE_PIXELS) return null

  const longEdge = Math.max(srcW, srcH)
  // The first target never enlarges: min(source, ceiling).
  const baseTarget = Math.min(longEdge, maxLongEdge)

  const resized = (target: number): BunImageLike =>
    // Both sides: with a width only, a portrait image keeps its height.
    new Image(bytes).resize(target, target, { fit: "inside", withoutEnlargement: true })
  const result = (out: Uint8Array, mimeType: string, how: string, target: number): FitResult => {
    const factor = Math.min(1, target / longEdge)
    const { width, height } = imageDimensions(out, mimeType) ?? {
      width: Math.max(1, Math.round(srcW * factor)),
      height: Math.max(1, Math.round(srcH * factor)),
    }
    return {
      bytes: out,
      mimeType,
      width,
      height,
      strategy: `${srcW}×${srcH}→${width}×${height} ${how}, factor ${Number(factor.toFixed(4))}`,
      source: { width: srcW, height: srcH },
    }
  }

  if (opts.keepPng === true && isPng) {
    try {
      const out = await resized(baseTarget).png().bytes()
      if (base64EncodedSize(out.length) <= opts.maxEncodedBytes) {
        return result(out, "image/png", "png", baseTarget)
      }
    } catch {
      return null // backend rejected the op (e.g. unsupported decode)
    }
  }

  for (const scale of SCALE_LADDER) {
    const target = Math.max(1, Math.round(baseTarget * scale))
    for (const quality of QUALITY_LADDER) {
      let out: Uint8Array
      try {
        out = await resized(target).jpeg({ quality }).bytes()
      } catch {
        return null // backend rejected the op (e.g. unsupported decode)
      }
      if (base64EncodedSize(out.length) <= opts.maxEncodedBytes) {
        return result(out, "image/jpeg", `jpeg q${quality}`, target)
      }
    }
  }
  return null
}
