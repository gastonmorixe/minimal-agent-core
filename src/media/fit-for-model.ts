/**
 * Make a hinted image small enough for the model, with one true scale.
 *
 * @module media/fit-for-model
 */

import type { MediaHints } from "../llm/canonical-messages.ts"

import { largestFit, readableEdge, type ScaleFacts, scaleFacts, sizeForModel } from "./hints.ts"
import { base64EncodedSize, checkMedia, type MediaLimits } from "./limits.ts"
import { type Dimensions, imageDimensions, isTurnedByExif, sniffMime } from "./probe.ts"
import { encodeAtSize, type ImageFormat, shownSize } from "./transform.ts"
import { onWhite } from "./white-ground.ts"

/** The image to send. All values are read from {@link bytes}. */
export interface ModelImage extends ScaleFacts {
  bytes: Uint8Array
  mimeType: string
  width: number
  height: number
}

/** A larger PNG costs too much upload time. A judgment, not a measured optimum. */
const MAX_PNG_BYTES = 2_000_000

/** An image with this number of pixels or less stays PNG: JPEG can hide thin color lines. */
const ALWAYS_PNG_PIXELS = 1_100_000

/**
 * The number of smaller PNG images to try for an image with transparency. The
 * second one is for an image whose bytes do not go down as fast as its pixels.
 */
const SMALLER_PNGS = 2

/**
 * With fewer pixels that are not opaque, an image does not need its transparency:
 * for example the round corners of a window. Then a JPEG on white keeps more
 * pixels than a smaller PNG. Start value: 4 corners with a radius of 52 pixels are
 * 1% of a picture with 232,000 pixels, and less of a larger one.
 */
const MIN_CLEAR_SHARE = 0.01

/**
 * The steps when the image is not sent as PNG. The first one inside the byte
 * limit wins: first a lower quality, then a smaller part of the target size.
 */
const STEPS = [
  { part: 1, quality: 95 },
  { part: 1, quality: 90 },
  { part: 1, quality: 80 },
  { part: 0.75, quality: 80 },
  { part: 0.5, quality: 80 },
  { part: 0.25, quality: 80 },
] as const

/**
 * PNG or JPEG for an image that exists as PNG at its final size. This is the
 * one place for the format decision.
 *
 * @param pngBytes - The number of bytes of that PNG.
 * @param size - The final size in pixels.
 * @param limits - The limits of the model.
 * @param alpha - The source can have transparency. The JPEG encoder drops alpha
 *   and does not blend, so a soft shadow becomes solid black. Such an image
 *   stays PNG while the provider accepts its bytes. Over that limit, see
 *   {@link smallerPng}.
 */
export function formatFor(
  pngBytes: number,
  size: Dimensions,
  limits: MediaLimits,
  alpha = false,
): ImageFormat {
  if (!limits.acceptedMimeTypes.has("image/jpeg")) return "png"
  if (!limits.acceptedMimeTypes.has("image/png")) return "jpeg"
  if (base64EncodedSize(pngBytes) > limits.maxBytesPerItem) return "jpeg"
  if (alpha || size.width * size.height <= ALWAYS_PNG_PIXELS) return "png"
  return pngBytes <= MAX_PNG_BYTES ? "png" : "jpeg"
}

/**
 * True when the header of the image permits transparency. It does not read the
 * pixels, so an opaque PNG with an alpha channel gives true.
 */
function canHaveAlpha(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType !== "image/png") return mimeType !== "image/jpeg"
  // Byte 25 is the color type: 4 and 6 have an alpha channel.
  if (((bytes[25] ?? 0) & 4) !== 0) return true
  // Else a tRNS chunk before the pixels can make a color transparent.
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 8; at + 8 <= view.length; at += view.readUInt32BE(at) + 12) {
    const type = view.toString("latin1", at + 4, at + 8)
    if (type === "tRNS") return true
    if (type === "IDAT") return false
  }
  return false
}

/**
 * A PNG with fewer pixels that is inside the byte limit, for an image with
 * transparency. It keeps the pixels for each point that small text needs. The
 * result is `null` when no such PNG is inside the limit.
 */
async function smallerPng(
  bytes: Uint8Array,
  source: Dimensions,
  first: { width: number; height: number; sizeBytes: number },
  lowestEdge: number,
  { maxBytesPerItem }: MediaLimits,
): Promise<Uint8Array | null> {
  let edge = Math.max(first.width, first.height)
  let encoded = base64EncodedSize(first.sizeBytes)
  for (let i = 0; i < SMALLER_PNGS; i++) {
    // The bytes go down about as the pixels do. 0.95: a small reserve.
    edge = Math.floor(edge * 0.95 * Math.sqrt(maxBytesPerItem / encoded))
    if (edge < Math.max(1, lowestEdge)) return null
    const png = await encodeAtSize(bytes, largestFit(source, { maxSide: edge }), "png")
    if (!png) return null
    encoded = base64EncodedSize(png.length)
    if (encoded <= maxBytesPerItem) return png
  }
  return null
}

/**
 * True for a PNG or a WebP that its EXIF tag turns or mirrors. Core cannot make
 * it upright, because `Bun.Image` does not read the tag of these formats. So no
 * scale is true for it, now and after each later resize.
 */
export function hasNoScale(bytes: Uint8Array, mimeType = sniffMime(bytes)): boolean {
  return mimeType !== "image/jpeg" && isTurnedByExif(bytes, mimeType)
}

/**
 * Fit an image with hints to the limits of the model.
 *
 * 1. An image that has the correct size and format already keeps its bytes.
 * 2. Else core encodes the source at the size of `sizeForModel`, in the format
 *    of {@link formatFor}. Over the byte limit, core goes down {@link STEPS}.
 *    A JPEG source becomes JPEG: it has losses already. An image with
 *    more than some transparent pixels first becomes a smaller PNG, while small
 *    text stays readable. Else its JPEG has a white ground.
 * 3. When core cannot encode it, the source goes out if the limits permit it.
 *    Then there is a scale only if the model sees the source at its own size.
 * 4. A JPEG that its EXIF tag turns or mirrors is always encoded again: the
 *    output is upright and has no tag. If core cannot do it, there is no scale.
 *    A PNG or a WebP with such a tag gets no scale ({@link hasNoScale}).
 *
 * @param bytes - The source image.
 * @param hints - The hints of the tool.
 * @param limits - The limits of the model.
 * @returns The image, or `null` when no form of it is inside the limits.
 */
export async function fitImageForModel(
  bytes: Uint8Array,
  hints: MediaHints,
  limits: MediaLimits,
): Promise<ModelImage | null> {
  const sourceType = sniffMime(bytes)
  const noScale = hasNoScale(bytes, sourceType)
  const checked = (out: Uint8Array): ModelImage | null => {
    const mimeType = sniffMime(out)
    const dimensions = imageDimensions(out, mimeType)
    if (!dimensions) return null
    const item = { kind: "image" as const, mimeType, sizeBytes: out.length, dimensions }
    const image = { image: true, audio: false, pdf: false, video: false }
    if (!checkMedia(item, limits, image).ok) return null
    const facts = noScale ? { proved: false } : scaleFacts(dimensions, hints, limits)
    return { bytes: out, mimeType, ...dimensions, ...facts }
  }

  const header = imageDimensions(bytes, sourceType)
  if (!header) return null
  const isJpeg = sourceType === "image/jpeg"
  const source = isJpeg ? await shownSize(bytes) : header
  const turned =
    source?.width !== header.width ||
    source.height !== header.height ||
    (isJpeg && isTurnedByExif(bytes, sourceType))
  const asIs = checked(bytes)
  // The provider can turn the image or not: its header proves no scale.
  const unchanged = asIs && turned ? { ...asIs, scale: undefined, proved: false } : asIs
  if (!source) return unchanged
  const size = sizeForModel(source, hints, limits)
  const sameSize = !turned && size.width === source.width && size.height === source.height
  const isPng = sourceType === "image/png"

  if (sameSize && unchanged && !isPng) return unchanged
  const format = limits.acceptedMimeTypes.has("image/jpeg") ? "jpeg" : "png"
  let picture = bytes
  if (!isJpeg) {
    const png = sameSize && isPng ? bytes : await encodeAtSize(bytes, size, "png")
    if (!png) return unchanged
    const alpha = canHaveAlpha(bytes, sourceType)
    const image = formatFor(png.length, size, limits, alpha) === "png" ? checked(png) : null
    if (image) return image
    if (alpha && format === "jpeg") {
      // A new encode gives the PNG form that `onWhite` reads.
      const own = png === bytes ? await encodeAtSize(bytes, size, "png") : png
      const ground = own && onWhite(own)
      if (ground) {
        if (limits.acceptedMimeTypes.has("image/png") && ground.share >= MIN_CLEAR_SHARE) {
          const first = { ...size, sizeBytes: png.length }
          const small = await smallerPng(bytes, source, first, readableEdge(hints), limits)
          const fitted = small && checked(small)
          if (fitted) return fitted
        }
        picture = ground.png
      }
    }
  }

  const edge = Math.max(size.width, size.height)
  for (const { part, quality } of STEPS) {
    const target =
      part === 1 ? size : largestFit(source, { maxSide: Math.max(1, Math.round(edge * part)) })
    const out = await encodeAtSize(picture, target, format, quality)
    if (!out) return unchanged
    const image = checked(out)
    if (image) return image
  }
  return unchanged
}
