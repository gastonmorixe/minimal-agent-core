/**
 * Make a hinted image small enough for the model, with one true scale.
 *
 * @module media/fit-for-model
 */

import type { MediaHints } from "../llm/canonical-messages.ts"

import { largestFit, type ScaleFacts, scaleFacts, sizeForModel } from "./hints.ts"
import { base64EncodedSize, checkMedia, type MediaLimits } from "./limits.ts"
import { type Dimensions, imageDimensions, sniffMime } from "./probe.ts"
import { encodeAtSize, type ImageFormat, shownSize } from "./transform.ts"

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
 *   stays PNG while the provider accepts its bytes.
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
 * Fit an image with hints to the limits of the model.
 *
 * 1. An image that has the correct size and format already keeps its bytes.
 * 2. Else core encodes the source at the size of `sizeForModel`, in the format
 *    of {@link formatFor}. Over the byte limit, core goes down {@link STEPS}.
 *    A JPEG source becomes JPEG: it has losses already.
 * 3. When core cannot encode it, the source goes out if the limits permit it.
 *    Then there is a scale only if the model sees the source at its own size.
 * 4. A JPEG that its EXIF tag turns by 90 degrees is always encoded again: the
 *    output is upright and has no tag. If core cannot do it, there is no scale.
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
  const checked = (out: Uint8Array): ModelImage | null => {
    const mimeType = sniffMime(out)
    const dimensions = imageDimensions(out, mimeType)
    if (!dimensions) return null
    const item = { kind: "image" as const, mimeType, sizeBytes: out.length, dimensions }
    const image = { image: true, audio: false, pdf: false, video: false }
    if (!checkMedia(item, limits, image).ok) return null
    return { bytes: out, mimeType, ...dimensions, ...scaleFacts(dimensions, hints, limits) }
  }

  const sourceType = sniffMime(bytes)
  const header = imageDimensions(bytes, sourceType)
  if (!header) return null
  const isJpeg = sourceType === "image/jpeg"
  const source = isJpeg ? await shownSize(bytes) : header
  const turned = source?.width !== header.width || source.height !== header.height
  const asIs = checked(bytes)
  // The provider can turn the image or not: its header proves no scale.
  const unchanged = asIs && turned ? { ...asIs, scale: undefined, proved: false } : asIs
  if (!source) return unchanged
  const size = sizeForModel(source, hints, limits)
  const sameSize = !turned && size.width === source.width && size.height === source.height
  const isPng = sourceType === "image/png"

  if (sameSize && unchanged && !isPng) return unchanged
  if (!isJpeg) {
    const png = sameSize && isPng ? bytes : await encodeAtSize(bytes, size, "png")
    if (!png) return unchanged
    const alpha = canHaveAlpha(bytes, sourceType)
    const image = formatFor(png.length, size, limits, alpha) === "png" ? checked(png) : null
    if (image) return image
  }

  const format = limits.acceptedMimeTypes.has("image/jpeg") ? "jpeg" : "png"
  const edge = Math.max(size.width, size.height)
  for (const { part, quality } of STEPS) {
    const target =
      part === 1 ? size : largestFit(source, { maxSide: Math.max(1, Math.round(edge * part)) })
    const out = await encodeAtSize(bytes, target, format, quality)
    if (!out) return unchanged
    const image = checked(out)
    if (image) return image
  }
  return unchanged
}
