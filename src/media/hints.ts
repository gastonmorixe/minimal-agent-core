/**
 * The size of a hinted image for the model, and its scale (`MediaHints`).
 *
 * A tool that shows an area of the screen gives the size of that area in
 * points. Core selects the size of the image and tells the model how many
 * points one pixel has. The scale is true only when the provider does not
 * resize the image again, so the image must fit in `MediaLimits.seen`.
 *
 * @module media/hints
 */

import type { MediaHints } from "../llm/canonical-messages.ts"

import { ingestLimits, type MediaLimits } from "./limits.ts"
import type { Dimensions } from "./probe.ts"
import { VISION_LONG_EDGE_PX } from "./transform.ts"

/** The size facts of a model that core knows. */
export type SeenLimits = NonNullable<MediaLimits["seen"]>

/** At 1.037 pixels for each point, no digit of 10 to 14 pt text was lost. At 0.92, some were. */
const DEFAULT_MIN_PIXELS_PER_POINT = 1.037

/**
 * The size for a model with no `seen` fact. It is small enough for most
 * providers and for the smaller tier of Claude, but it proves nothing: the
 * scale is then "not proved".
 */
export const GENERAL_SIZE: SeenLimits = {
  maxSide: VISION_LONG_EDGE_PX,
  maxPixels: 1_600_000,
  patches: { size: 28, max: 1568 },
}

const isPositive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0

/**
 * The valid part of the hints that a plugin gave. Undefined with no valid
 * `pointSize`. Never throws, also not for a getter of the plugin that throws.
 */
export function cleanMediaHints(value: unknown): MediaHints | undefined {
  try {
    return validHints(value)
  } catch {
    return undefined
  }
}

function validHints(value: unknown): MediaHints | undefined {
  if (value === null || typeof value !== "object") return undefined
  const { pointSize, minPixelsPerPoint, detail } = value as Record<string, unknown>
  const { width, height } = (pointSize ?? {}) as Record<string, unknown>
  if (!isPositive(width) || !isPositive(height)) return undefined
  return {
    pointSize: { width, height },
    ...(isPositive(minPixelsPerPoint) ? { minPixelsPerPoint } : {}),
    ...(detail === "full" ? { detail } : {}),
  }
}

/** True when the model sees an image of this size with no resize by the provider. */
export function fits({ width, height }: Dimensions, seen: SeenLimits): boolean {
  const { maxSide, maxPixels = Infinity, patches = { size: 1, max: Infinity } } = seen
  const columns = Math.ceil(width / patches.size)
  const rows = Math.ceil(height / patches.size)
  return (
    Math.max(columns, rows) * patches.size <= maxSide &&
    width * height <= maxPixels &&
    columns * rows <= patches.max
  )
}

/** Round, and an exact half goes to the even number, as the provider does. */
function roundHalfToEven(value: number): number {
  const floor = Math.floor(value)
  if (value - floor !== 0.5) return Math.round(value)
  return floor % 2 === 0 ? floor : floor + 1
}

/**
 * The largest size with the same shape that fits. This is the reference
 * search of https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
 *
 * @param source - The size of the image in pixels.
 * @param all - The limits. All of them apply.
 */
export function largestFit(source: Dimensions, ...all: SeenLimits[]): Dimensions {
  const ok = (size: Dimensions): boolean => all.every((one) => fits(size, one))
  if (ok(source)) return source
  const { width, height } = source
  if (height > width) {
    const turned = largestFit({ width: height, height: width }, ...all)
    return { width: turned.height, height: turned.width }
  }
  const at = (long: number): Dimensions => ({
    width: long,
    height: Math.max(roundHalfToEven(long / (width / height)), 1),
  })
  let low = 1
  let high = width
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (ok(at(middle))) low = middle
    else high = middle
  }
  return at(low)
}

/** What the model sees, and the side limit of a request, which has no patches. */
function limitsFor(limits: MediaLimits): SeenLimits[] {
  const side = ingestLimits(limits).maxDimension
  return [limits.seen ?? GENERAL_SIZE, ...(side === null ? [] : [{ maxSide: side }])]
}

/** The long side in pixels below which small text in the image can be lost. */
export function readableEdge({ pointSize, minPixelsPerPoint }: MediaHints): number {
  const density = minPixelsPerPoint ?? DEFAULT_MIN_PIXELS_PER_POINT
  return Math.ceil(density * Math.max(pointSize.width, pointSize.height))
}

/**
 * The size to send. With `detail: "full"` and a known limit, it is the largest
 * size that the model sees. Else the long edge is 1,568 px, or more when small
 * text needs it. The limits always win, and the image is never enlarged.
 *
 * @param source - The size of the image in pixels.
 * @param hints - The hints of the image.
 * @param limits - The limits of the model.
 */
export function sizeForModel(
  source: Dimensions,
  hints: MediaHints,
  limits: MediaLimits,
): Dimensions {
  const largest = largestFit(source, ...limitsFor(limits))
  if (limits.seen && hints.detail === "full") return largest
  const edge = Math.max(VISION_LONG_EDGE_PX, readableEdge(hints))
  return Math.max(largest.width, largest.height) <= edge
    ? largest
    : largestFit(source, { maxSide: edge })
}

/** The scale of a sent image, and if the model surely sees the image at that size. */
export interface ScaleFacts {
  /** Points for each image pixel. Absent: core has no scale that can be true. */
  scale?: number
  /** True when the `seen` limits of the model prove that the provider does not resize. */
  proved: boolean
}

/**
 * The scale of an image that goes to the model.
 *
 * There is no scale when the size is unknown or 0, when the provider will probably
 * resize the image, or when the area does not have the shape of the image.
 *
 * @param image - The size, read from the bytes that are sent.
 * @param hints - The hints of the image.
 * @param limits - The limits of the model.
 */
export function scaleFacts(
  image: Dimensions | null,
  hints: MediaHints,
  limits: MediaLimits,
): ScaleFacts {
  const { pointSize } = hints
  if (!image || !limitsFor(limits).every((one) => fits(image, one))) return { proved: false }
  // The long side: its rounding error is the smallest.
  const wide = image.width >= image.height
  const scale = wide ? pointSize.width / image.width : pointSize.height / image.height
  if (Math.min(image.width, image.height) <= 0 || !isPositive(scale)) return { proved: false }
  const error = wide
    ? image.height * scale - pointSize.height
    : image.width * scale - pointSize.width
  // Each side can be wrong by the rounding of one pixel and of one point.
  if (Math.abs(error) > 1 + scale) return { proved: false }
  return { scale: Number(scale.toPrecision(5)), proved: limits.seen !== undefined }
}
