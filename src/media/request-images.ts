/**
 * The image limits of a whole request: make a copy of the history in which
 * each image is inside the limits, before the send.
 *
 * Only an image that breaks a limit changes. It becomes a smaller image and a
 * short text with the new size and factor, or a text when it cannot be made
 * smaller. The text stays in the same block list, so each `tool_use` keeps its
 * `tool_result`. The input is never changed, and with no broken limit the
 * same array comes back with no decode of an image.
 *
 * The result depends only on the history and the limits. So a resumed session
 * sends the same bytes again, and the prompt cache of the provider stays valid.
 *
 * @module media/request-images
 */

import type { MediaHints } from "../llm/canonical-messages.ts"
import type { ContentBlock, ImageBlock, Message } from "../llm/messages.ts"

import { fitImageForModel, type ModelImage } from "./fit-for-model.ts"
import { cleanMediaHints, fits, GENERAL_SIZE, type ScaleFacts, scaleFacts } from "./hints.ts"
import type { MediaLimits } from "./limits.ts"
import { type Dimensions, imageDimensions } from "./probe.ts"
import { type FitResult, fitImageToBudget, VISION_LONG_EDGE_PX } from "./transform.ts"

/** The limits of one request. An absent field is no limit. */
export interface RequestImageLimits {
  /** Maximum px of a side. */
  maxSide?: number
  /** Maximum px of a side when the request has more than `threshold` images. */
  manyImages?: { threshold: number; maxDimension: number }
  /** Maximum base64 size of one image. A larger image is made smaller. */
  maxEncodedBytes?: number
  /**
   * The base64 budget of an image that is made smaller for a different limit.
   * An image over it that breaks no limit does not change.
   */
  outputBytes?: number
  /** Maximum images in the request. The newest images stay. */
  maxImages?: number
  /** Replace an image whose sides cannot be read. */
  omitUnreadable?: boolean
  /**
   * The limits of the model. They apply only to an image with a valid
   * `pointSize` mark: it must also be inside `seen`, and it gets a new scale
   * when it changes. With no `seen`, an image whose text gives a proved scale
   * must be inside the general size, and a text says that the scale can be
   * wrong. Absent: the mark has no effect.
   */
  model?: MediaLimits
  /** True for an image to replace with text. */
  omit?: (image: ImageBlock) => boolean
}

/** One changed image: the original block, and its new size (`null`: replaced by text). */
export interface ImageChange {
  image: ImageBlock
  size: Dimensions | null
}

/** The wire copy and what changed in it. */
export interface FittedRequest {
  messages: Message[]
  changes: ImageChange[]
  /** Images in the wire copy. */
  count: number
  /** Differs when the images of the wire copy differ. */
  signature: string
}

interface Memo {
  dims?: Dimensions | null
  fits: Map<string, Promise<FitResult | null>>
  scaled: Map<string, Promise<ModelImage | null>>
}

/** Per history block: the blocks stay the same objects, so each fit runs one time. */
const memos = new WeakMap<ImageBlock, Memo>()

function memoOf(image: ImageBlock): Memo {
  let memo = memos.get(image)
  if (!memo) memos.set(image, (memo = { fits: new Map(), scaled: new Map() }))
  return memo
}

/** Base64 characters that hold the header of almost each image. */
const HEADER_CHARS = 64 * 1024

const dataOf = (image: ImageBlock): string | undefined =>
  image.source.type === "base64" ? image.source.data : undefined

/** The sides from the header, with no decode. `null`: no inline bytes, or not readable. */
function sidesOf(image: ImageBlock): Dimensions | null {
  const data = dataOf(image)
  if (data === undefined) return null
  const memo = memoOf(image)
  if (memo.dims === undefined) {
    const head = imageDimensions(Buffer.from(data.slice(0, HEADER_CHARS), "base64"))
    memo.dims =
      head ?? (data.length > HEADER_CHARS ? imageDimensions(Buffer.from(data, "base64")) : null)
  }
  return memo.dims
}

/** Make one image smaller. The result is kept for the life of the block. */
function shrink(image: ImageBlock, data: string, side: number, bytes: number) {
  const { fits } = memoOf(image)
  const key = `${side}:${bytes}`
  let fit = fits.get(key)
  if (!fit) {
    const raw = Buffer.from(data, "base64")
    const at = (maxLongEdge: number) =>
      fitImageToBudget(raw, { maxEncodedBytes: bytes, maxLongEdge, keepPng: true })
    fit = at(side).then((r) => r ?? (side > VISION_LONG_EDGE_PX ? at(VISION_LONG_EDGE_PX) : null))
    fits.set(key, fit)
  }
  return fit
}

/** The hints of an image with a valid `pointSize` mark. The mark can come from a session file. */
const hintsOf = (image: ImageBlock): MediaHints | undefined =>
  image.pointSize && cleanMediaHints({ pointSize: image.pointSize, detail: "full" })

/** Fit an image with a mark. The result is kept for the life of the block. */
function rescale(image: ImageBlock, data: string, hints: MediaHints, limits: MediaLimits) {
  const { scaled } = memoOf(image)
  const { seen, maxDimension, maxBytesPerItem, acceptedMimeTypes } = limits
  const key = JSON.stringify([seen, maxDimension, maxBytesPerItem, [...acceptedMimeTypes]])
  let fit = scaled.get(key)
  if (!fit) scaled.set(key, (fit = fitImageForModel(Buffer.from(data, "base64"), hints, limits)))
  return fit
}

/** Each image block of the history, in order, also in tool results. */
export function imagesOf(messages: readonly Message[]): ImageBlock[] {
  const out: ImageBlock[] = []
  const walk = (blocks: readonly ContentBlock[]): void => {
    for (const b of blocks) {
      if (b.type === "image") out.push(b)
      else if (b.type === "tool_result" && Array.isArray(b.content)) walk(b.content)
    }
  }
  for (const m of messages) if (typeof m.content !== "string") walk(m.content)
  return out
}

const px = (d: Dimensions): string => `${d.width}x${d.height}`

/** The blocks for a smaller image: the image, then the text with its new size. */
function resizedBlocks(image: ImageBlock, fit: FitResult): ContentBlock[] {
  const from = fit.source ?? { width: fit.width, height: fit.height }
  const factor = Math.max(fit.width, fit.height) / Math.max(from.width, from.height)
  const data = Buffer.from(fit.bytes).toString("base64")
  return [
    { ...image, source: { type: "base64", media_type: fit.mimeType, data } },
    {
      type: "text",
      text: `Image resized for this request: ${px(from)} to ${px(fit)} px, factor ${Number(factor.toFixed(4))}. Other text about this image uses the size ${px(from)}.`,
    },
  ]
}

/** The text after an image with a mark. `resized` is its new size, if it has one. */
function scaleText({ scale, proved }: ScaleFacts, resized?: Dimensions): string {
  if (scale === undefined) {
    return "No scale for this model: do not calculate click positions from the image before this text. Do not use the number above."
  }
  const doubt = proved ? "" : " (can be wrong for this model: check the first click)"
  const rule = `To get points, multiply each pixel position by ${scale}${doubt}. Pixel positions and points start at the top left corner of this image.`
  return resized
    ? `Image resized for this model to ${px(resized)} px. ${rule} Use this number for the image before this text, not the one above.`
    : `Image not resized for this model. ${rule}`
}

/** The blocks for an image with a mark: the image, then the scale that counts now. */
function rescaledBlocks(image: ImageBlock, fit: ModelImage): ContentBlock[] {
  const data = Buffer.from(fit.bytes).toString("base64")
  return [
    { ...image, source: { type: "base64", media_type: fit.mimeType, data } },
    { type: "text", text: scaleText(fit, fit) },
  ]
}

const OMITTED: ContentBlock = {
  type: "text",
  text: "image not sent: it is over an image limit of this model",
}

/** The same for an image with a mark: its text can give a scale. */
const OMITTED_WITH_MARK: ContentBlock = {
  type: "text",
  text: "image not sent: it is over an image limit of this model. Do not use the number above.",
}

/** Replace the changed images. An unchanged list, message or history stays the same object. */
function rebuild(
  messages: Message[],
  replaced: ReadonlyMap<ImageBlock, ContentBlock[]>,
): Message[] {
  const blocks = (list: ContentBlock[]): ContentBlock[] => {
    let changed = false
    const out = list.flatMap((b): ContentBlock[] => {
      const next = b.type === "image" ? replaced.get(b) : undefined
      if (next) {
        changed = true
        return next
      }
      if (b.type !== "tool_result" || !Array.isArray(b.content)) return [b]
      const inner = blocks(b.content)
      if (inner === b.content) return [b]
      changed = true
      return [{ ...b, content: inner }]
    })
    return changed ? out : list
  }
  return messages.map((m) => {
    if (typeof m.content === "string") return m
    const content = blocks(m.content)
    return content === m.content ? m : { ...m, content }
  })
}

/**
 * Make a wire copy of the history with each image inside the limits.
 *
 * @param messages - The history. It is not changed.
 * @param limits - The limits of the request.
 * @returns The wire copy (the same array when no image changed) and the changes.
 */
export async function fitRequestImages(
  messages: Message[],
  limits: RequestImageLimits,
): Promise<FittedRequest> {
  const images = imagesOf(messages)
  const kept = images.filter((image) => limits.omit?.(image) !== true)
  const firstKept = Math.max(0, kept.length - (limits.maxImages ?? Infinity))
  const sent = new Set(kept.slice(firstKept))
  const many = limits.manyImages
  const manySide = many && kept.length - firstKept > many.threshold ? many.maxDimension : Infinity
  const maxSide = Math.min(limits.maxSide ?? Infinity, manySide)
  const maxBytes = limits.maxEncodedBytes ?? Infinity
  const budget = Math.min(maxBytes, limits.outputBytes ?? Infinity)

  const replaced = new Map<ImageBlock, ContentBlock[]>()
  const changes: ImageChange[] = []
  const parts: string[] = []
  const omit = (image: ImageBlock): void => {
    replaced.set(image, [hintsOf(image) ? OMITTED_WITH_MARK : OMITTED])
    changes.push({ image, size: null })
    parts.push("-")
  }
  for (const image of images) {
    if (!sent.has(image)) {
      omit(image)
      continue
    }
    const data = dataOf(image)
    const { model } = limits
    const hints = model && hintsOf(image)
    // The text of the image gives a proved scale, and this model proves none.
    const doubtful = hints && !model.seen && image.scaleProved === true
    const seen = hints && (model.seen ?? (doubtful ? GENERAL_SIZE : undefined))
    const sides = Number.isFinite(maxSide) || limits.omitUnreadable || seen ? sidesOf(image) : null
    const longEdge = sides ? Math.max(sides.width, sides.height) : 0
    const isSeen = !seen || !sides || fits(sides, seen)
    if (isSeen && longEdge <= maxSide && (data?.length ?? 0) <= maxBytes) {
      if (limits.omitUnreadable && !sides) omit(image)
      else {
        if (doubtful) {
          const text = scaleText(scaleFacts(sides, hints, model))
          replaced.set(image, [image, { type: "text", text }])
        }
        parts.push("=")
      }
      continue
    }
    if (hints && data !== undefined) {
      const maxDimension = Math.min(maxSide, model.maxDimension ?? Infinity)
      const fit = await rescale(image, data, hints, {
        ...model,
        maxDimension: Number.isFinite(maxDimension) ? maxDimension : null,
        maxBytesPerItem: Math.min(maxBytes, model.maxBytesPerItem),
      })
      if (!fit) {
        omit(image)
        continue
      }
      const blocks = rescaledBlocks(image, fit)
      replaced.set(image, blocks)
      const size = { width: fit.width, height: fit.height }
      // The same bytes: only the text is new, so there is no change to report.
      if (blocks[0]?.type === "image" && dataOf(blocks[0]) !== data) changes.push({ image, size })
      parts.push(`${px(size)}:${fit.bytes.length}`)
      continue
    }
    const side = Number.isFinite(maxSide) ? maxSide : VISION_LONG_EDGE_PX
    const fit = data === undefined ? null : await shrink(image, data, side, budget)
    if (!fit) {
      omit(image)
      continue
    }
    replaced.set(image, resizedBlocks(image, fit))
    changes.push({ image, size: { width: fit.width, height: fit.height } })
    parts.push(`${fit.width}x${fit.height}:${fit.bytes.length}`)
  }
  return {
    messages: replaced.size > 0 ? rebuild(messages, replaced) : messages,
    changes,
    count: images.length - changes.filter((c) => c.size === null).length,
    signature: parts.join(","),
  }
}
