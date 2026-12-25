/**
 * Read-as-media policy: decide what the `Read` tool should do with a file's
 * raw bytes for the CURRENT model.
 *
 * The `Read` tool historically decoded every file as UTF-8 text. That turns a
 * screenshot PNG into mojibake and makes a vision-capable model conclude it
 * "can't read images" — even though the provider accepts image input and the
 * canonical layer already carries images inside a `tool_result` (see
 * `llm/canonical-messages`' `ToolResultContentBlock`). This module
 * is the single, pure decision point that closes that gap:
 *
 *   - recognized image + model accepts images  → embed it as an
 *     {@link ImageBlock} (auto-shrunk under the per-item byte cap and the side
 *     limit first, because a 4K screenshot base64-encodes past Anthropic's 5 MB
 *     wall);
 *   - recognized image the model/limits reject → an honest, actionable message
 *     (modality off, or too large to fit) instead of bytes;
 *   - recognized non-image binary (PDF, …)     → a message: tool outputs can
 *     carry text + images, not documents, so steer the caller elsewhere;
 *   - everything else (text, unknown bytes)     → defer to the caller's normal
 *     UTF-8 text read (byte-identical to the old behavior).
 *
 * Pure + provider-neutral: the caller passes the active model's
 * {@link ModalitySupport} + {@link MediaLimits}; nothing here does I/O beyond the
 * in-memory image transform, and it never throws into the tool path.
 *
 * Design: `private/multimodality-ingestion/design/20-design-spec.md` (the same
 * verdict + fit-to-budget machinery the submit path uses, applied to tool
 * output).
 *
 * @module media/read-file
 */

import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { ImageBlock, ImageSource, MediaHints } from "../llm/canonical-messages.ts"
import type { ModalitySupport } from "../llm/capabilities.ts"

import { fitImageForModel, hasNoScale } from "./fit-for-model.ts"
import { type ScaleFacts, scaleFacts } from "./hints.ts"
import { base64EncodedSize, checkMedia, ingestLimits, type MediaLimits } from "./limits.ts"
import { imageDimensions, mimeToKind, sniffMime } from "./probe.ts"
import { type FitOptions, type FitResult, fitImageToBudget, fitOptionsFor } from "./transform.ts"
import type { MediaKind } from "./types.ts"

/** Image fitter signature (so tests can inject a deterministic stub). */
export type ImageFitter = (bytes: Uint8Array, opts: FitOptions) => Promise<FitResult | null>

/** Inputs to {@link decideReadFile}. */
export interface ReadFileMediaContext {
  /** Input modalities the active model accepts. */
  modalities: ModalitySupport
  /** Byte/format/dimension budget for the active (provider, model). */
  limits: MediaLimits
  /** Model id for human-readable messages. */
  modelId?: string
  /** Override the image fitter (default {@link fitImageToBudget}). Tests inject. */
  fit?: ImageFitter
}

/**
 * What {@link decideReadFile} concluded.
 *
 * - `text`: not embeddable media — caller reads the bytes as UTF-8 text
 *   exactly as before (no behavior change for source files, logs, etc.).
 * - `image`: embed `block` in the `tool_result`; `summary` is the
 *   model-facing one-liner to sit alongside it. `fitted` is the resize
 *   strategy string when the image was shrunk to fit, else `null`.
 * - `rejected`: recognized media the model/limits won't accept, or a binary
 *   tool outputs can't carry; `message` explains and is shown to the model.
 */
export type ReadFileDecision =
  | { kind: "text" }
  | {
      kind: "image"
      block: ImageBlock
      summary: string
      fitted: string | null
      bytesSent: number
      mimeType: string
      dimensions: { width: number; height: number } | null
    }
  | {
      kind: "rejected"
      code: "unsupported-modality" | "too-large" | "unsupported-type"
      message: string
    }

/**
 * Build the canonical inline-base64 image block for `bytes`. With hints, it
 * keeps the `pointSize`, and the fact that its text gives a proved scale.
 */
function imageBlock(
  mimeType: string,
  bytes: Uint8Array,
  hints?: MediaHints,
  scale?: ScaleFacts,
): ImageBlock {
  const source: ImageSource = {
    kind: "base64",
    mediaType: mimeType,
    data: Buffer.from(bytes).toString("base64"),
  }
  return {
    type: "image",
    source,
    ...(hints ? { pointSize: hints.pointSize } : {}),
    ...(scale?.proved ? { scaleProved: true } : {}),
  }
}

/**
 * Decide how the `Read` tool should treat `bytes` (already loaded from disk).
 *
 * The decision is content-addressed: the real mime is sniffed from magic bytes,
 * never the file extension, so a `.png` that actually holds text stays on the
 * text path and a screenshot with no extension is still recognized as an image.
 *
 * `hints` come only from a plugin attachment. With hints, core fits the image
 * to the model, and the summary has a true scale or says that there is none.
 * With no hints, the result is the same as before the hints.
 */
export async function decideReadFile(
  bytes: Uint8Array,
  ctx: ReadFileMediaContext,
  text: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
  hints?: MediaHints,
): Promise<ReadFileDecision> {
  const mimeType = sniffMime(bytes)

  // Unrecognized bytes → defer to the caller's UTF-8 text read. This is the
  // common case (source files, logs, JSON) and is byte-identical to the old
  // Read behavior. A `.png` whose contents are actually text lands here too.
  if (mimeType === "application/octet-stream") return { kind: "text" }

  const kind: MediaKind = mimeToKind(mimeType)
  const modelId = ctx.modelId ?? "this model"

  if (kind === "image") {
    return decideImage(bytes, mimeType, ctx, modelId, text, hints)
  }

  // Recognized non-image binary (PDF today). Tool outputs can carry text +
  // images, not documents (the wire `tool_result` content is text|image only),
  // so we can't embed it. Be honest and actionable instead of returning bytes.
  const facts = { mimeType, sizeBytes: bytes.length }
  if (kind === "document") {
    return {
      kind: "rejected",
      code: "unsupported-type",
      message: binaryRejectedText(text, facts),
    }
  }

  // audio/video read off disk: not embeddable via a tool_result.
  return {
    kind: "rejected",
    code: "unsupported-type",
    message: unsupportedEmbeddingText(text, facts),
  }
}

/** Image branch of {@link decideReadFile}. */
async function decideImage(
  bytes: Uint8Array,
  mimeType: string,
  ctx: ReadFileMediaContext,
  modelId: string,
  text: SyntheticTextResolver,
  hints: MediaHints | undefined,
): Promise<ReadFileDecision> {
  if (!ctx.modalities.image) {
    const facts = { modelId, mimeType, sizeBytes: bytes.length }
    return {
      kind: "rejected",
      code: "unsupported-modality",
      message: unsupportedImageModalityText(text, facts),
    }
  }

  // With no mark, a later resize of this image gives no scale.
  const marks = hints && !hasNoScale(bytes, mimeType) ? hints : undefined
  const small = hints && (await fitImageForModel(bytes, hints, ctx.limits))
  if (small) {
    const size = { width: small.width, height: small.height }
    return {
      kind: "image",
      block: imageBlock(small.mimeType, small.bytes, marks, small),
      summary: imageSummary(small.mimeType, small.bytes.length, size, null, text, small),
      fitted: null,
      bytesSent: small.bytes.length,
      mimeType: small.mimeType,
      dimensions: size,
    }
  }
  const dimensions = imageDimensions(bytes, mimeType)
  const limits = ingestLimits(ctx.limits)
  const verdict = checkMedia(
    { kind: "image", mimeType, sizeBytes: bytes.length, dimensions },
    limits,
    ctx.modalities,
    modelId,
    text,
  )

  const noScale: ScaleFacts | undefined = hints && { proved: false }
  const unchanged = (): ReadFileDecision => ({
    kind: "image",
    block: imageBlock(mimeType, bytes, marks),
    // `fitImageForModel` refused these bytes, so the header size proves no scale.
    summary: imageSummary(mimeType, bytes.length, dimensions, null, text, noScale),
    fitted: null,
    bytesSent: bytes.length,
    mimeType,
    dimensions,
  })
  if (verdict.ok) return unchanged()

  // A resize can repair the byte size and the sides. Unsupported-type (e.g. a
  // future heic) can't be fixed by resizing. A tiny, highly-compressed file can
  // declare e.g. 60000x60000 px: fitImageToBudget reads the size from the
  // header and refuses it before a decode (MAX_DECODE_PIXELS).
  if (verdict.code !== "too-large" && verdict.code !== "dimensions") {
    return { kind: "rejected", code: "unsupported-type", message: verdict.message }
  }

  const fit = ctx.fit ?? fitImageToBudget
  const result = await fit(bytes, fitOptionsFor(limits, verdict.code))
  // This fitter can give a JPEG to a model that accepts only PNG. An image with
  // hints is then refused. With no hints, the old behavior stays.
  const accepted = !hints || !result || limits.acceptedMimeTypes.has(result.mimeType)
  const fitted = accepted ? result : null
  if (!fitted && verdict.code === "dimensions") {
    // No resize is possible (no image backend, or too many pixels to decode).
    // An image inside the limit of a request with few images still goes in.
    const item = { kind: "image" as const, mimeType, sizeBytes: bytes.length, dimensions }
    const few = checkMedia(item, ctx.limits, ctx.modalities, modelId, text)
    if (few.ok) return unchanged()
    return { kind: "rejected", code: "unsupported-type", message: few.message }
  }
  if (!fitted) {
    const facts = { sizeBytes: bytes.length, limitBytes: ctx.limits.maxBytesPerItem, modelId }
    return {
      kind: "rejected",
      code: "too-large",
      message: imageTooLargeText(text, facts),
    }
  }

  const fittedDims = { width: fitted.width, height: fitted.height }
  const scale = marks ? scaleFacts(fittedDims, marks, ctx.limits) : noScale
  return {
    kind: "image",
    block: imageBlock(fitted.mimeType, fitted.bytes, marks, scale),
    summary: imageSummary(
      fitted.mimeType,
      fitted.bytes.length,
      fittedDims,
      // The strategy has a factor. With hints, the scale is the only number.
      hints ? null : fitted.strategy,
      text,
      scale,
    ),
    fitted: fitted.strategy,
    bytesSent: fitted.bytes.length,
    mimeType: fitted.mimeType,
    dimensions: fittedDims,
  }
}

/** Model-facing one-liner that rides alongside the embedded image. */
export function imageSummary(
  mimeType: string,
  sizeBytes: number,
  dimensions: { width: number; height: number } | null,
  fittedStrategy: string | null,
  text: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
  scale?: ScaleFacts,
): string {
  const sub = mimeType.split("/")[1]?.toUpperCase() ?? "IMAGE"
  return imageSummaryText(text, { subtype: sub, sizeBytes, dimensions, fittedStrategy, scale })
}

/** `tool_text.Read.binary_rejected`. Facts `mimeType`, `sizeBytes`. */
export function binaryRejectedText(
  text: SyntheticTextResolver,
  facts: { mimeType: string; sizeBytes: number },
): string {
  return text.resolve("tool_text.Read.binary_rejected", { ...facts })
}

/** `tool_text.Read.unsupported_embedding`. Facts `mimeType`, `sizeBytes`. */
export function unsupportedEmbeddingText(
  text: SyntheticTextResolver,
  facts: { mimeType: string; sizeBytes: number },
): string {
  return text.resolve("tool_text.Read.unsupported_embedding", { ...facts })
}

/** `tool_text.Read.unsupported_image_modality`. Facts `modelId`, `mimeType`, `sizeBytes`. */
export function unsupportedImageModalityText(
  text: SyntheticTextResolver,
  facts: { modelId: string; mimeType: string; sizeBytes: number },
): string {
  return text.resolve("tool_text.Read.unsupported_image_modality", { ...facts })
}

/** `tool_text.Read.image_too_large`. Facts `sizeBytes`, `limitBytes`, `modelId`. */
export function imageTooLargeText(
  text: SyntheticTextResolver,
  facts: { sizeBytes: number; limitBytes: number; modelId: string },
): string {
  return text.resolve("tool_text.Read.image_too_large", { ...facts })
}

/**
 * `tool_text.Read.image_summary`. Facts `subtype`, `sizeBytes`, `width?`,
 * `height?`, `fittedStrategy?`, `scale?`, `scaleProved?` (only with hints).
 */
export function imageSummaryText(
  text: SyntheticTextResolver,
  args: {
    subtype: string
    sizeBytes: number
    dimensions: { width: number; height: number } | null
    fittedStrategy: string | null
    scale?: ScaleFacts | undefined
  },
): string {
  const { subtype, sizeBytes, dimensions, fittedStrategy, scale } = args
  const facts = {
    subtype,
    sizeBytes,
    ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    ...(fittedStrategy ? { fittedStrategy } : {}),
    ...(scale?.scale === undefined ? {} : { scale: scale.scale }),
    ...(scale ? { scaleProved: scale.proved } : {}),
  }
  return text.resolve("tool_text.Read.image_summary", facts)
}

/** Re-export so callers don't reach past this module for the budget math. */
export { base64EncodedSize }
