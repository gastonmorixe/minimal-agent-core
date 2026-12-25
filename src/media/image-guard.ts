/**
 * Keeps the images of each request of one session inside the limits of its
 * target, before a send and after an image limit error.
 *
 * Before a send, the limits come from the provider (`mediaLimits`), but only
 * when it declares `manyImages`, and from what this session learned. So the
 * request of each other provider stays the same. The declared byte value of an
 * image is only the budget of a resized image: an image that is only over that
 * value does not change, because the provider can accept it. A learned byte
 * limit applies to each image.
 *
 * An image with a `pointSize` mark has a scale in its text. Such an image also
 * stays inside `MediaLimits.seen` of the target, for each provider, and gets a
 * new scale when it changes.
 *
 * After an image limit error there are at most {@link IMAGE_RECOVERY_STEPS}
 * steps, and each one gives a different request:
 * 1. The limit of the error (a safe value when it gives none, and half of the
 *    images for a count).
 * 2. A small safe size for all images. For a count, only the newest image.
 * 3. No image: each one becomes a text.
 *
 * The history and the session file keep the originals.
 *
 * @module media/image-guard
 */

import type { Diagnostics } from "../diagnostics/hub.ts"
import { type ImageLimitError, imageLimitError } from "../llm/image-limit-error.ts"
import type { ImageBlock, Message } from "../llm/messages.ts"
import { findModel, findModelForProvider, findProvider } from "../llm/model-registry.ts"
import { normalizeModelForAPI } from "../llm/transport/types.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import {
  type FittedRequest,
  fitRequestImages,
  imagesOf,
  type RequestImageLimits,
} from "./request-images.ts"
import { resolveModelMediaContext } from "./tool-context.ts"
import { VISION_LONG_EDGE_PX } from "./transform.ts"

/** The maximum number of recovery steps, and so of extra sends, for one call. */
export const IMAGE_RECOVERY_STEPS = 3

/** The base64 size of one image that each known provider accepts. */
const SAFE_ENCODED_BYTES = 1_000_000

/** The target of a request. */
export interface ImageTarget {
  model: string
  providerId: string | undefined
}

/** What the session learned about one target. */
interface Learned {
  limits: RequestImageLimits
  /** The images that the last step replaced. A later image is tried again. */
  dropped: WeakSet<ImageBlock>
  refused: boolean
  /** The limits before the first step of the current recovery. */
  before: RequestImageLimits
}

/** The limits that the provider of the target declares for a whole request. */
function declaredLimits({ model: id, providerId }: ImageTarget): RequestImageLimits {
  const model = normalizeModelForAPI(id)
  const entry =
    (providerId ? findModelForProvider(model, providerId) : undefined) ?? findModel(model)
  const limits = entry && findProvider(entry.providerId)?.mediaLimits?.(entry)
  if (!limits?.manyImages) return {}
  return {
    manyImages: limits.manyImages,
    outputBytes: limits.maxBytesPerItem,
    ...(limits.maxDimension === null ? {} : { maxSide: limits.maxDimension }),
  }
}

const lower = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b)

/** The stricter value of each limit. */
function merge(a: RequestImageLimits, b: RequestImageLimits): RequestImageLimits {
  const maxSide = lower(a.maxSide, b.maxSide)
  const maxEncodedBytes = lower(a.maxEncodedBytes, b.maxEncodedBytes)
  const outputBytes = lower(a.outputBytes, b.outputBytes)
  const maxImages = lower(a.maxImages, b.maxImages)
  const manyImages = a.manyImages ?? b.manyImages
  return {
    ...(maxSide === undefined ? {} : { maxSide }),
    ...(maxEncodedBytes === undefined ? {} : { maxEncodedBytes }),
    ...(outputBytes === undefined ? {} : { outputBytes }),
    ...(maxImages === undefined ? {} : { maxImages }),
    ...(manyImages ? { manyImages } : {}),
    ...(a.omitUnreadable || b.omitUnreadable ? { omitUnreadable: true } : {}),
  }
}

/** The small safe size of step 2. */
const SAFE_SIZE: RequestImageLimits = {
  maxSide: VISION_LONG_EDGE_PX,
  maxEncodedBytes: SAFE_ENCODED_BYTES,
  omitUnreadable: true,
}

/** The limit of step 1 or 2 for an error, when the request had `sent` images. */
function limitOf({ kind, value }: ImageLimitError, sent: number, step: number): RequestImageLimits {
  switch (kind) {
    case "side": {
      const limit = { maxSide: value ?? VISION_LONG_EDGE_PX }
      return step === 1 ? limit : merge(limit, SAFE_SIZE)
    }
    case "bytes": {
      const limit = { maxEncodedBytes: value ?? SAFE_ENCODED_BYTES }
      return step === 1 ? limit : merge(limit, SAFE_SIZE)
    }
    case "count": {
      // The value of the error, when it is lower than the count that failed.
      if (value !== undefined && value < sent) return { maxImages: value }
      return { maxImages: step === 1 ? Math.max(1, Math.floor(sent / 2)) : 1 }
    }
    default: {
      const _exhaustive: never = kind
      throw new Error(`unhandled image limit: ${String(_exhaustive)}`)
    }
  }
}

/** The image limits of one session. One send at a time uses it. */
export class ImageGuard {
  private readonly learned = new Map<string, Learned>()
  /** The last size that the user got a warning for (`null`: replaced by text). */
  private readonly warned = new WeakMap<ImageBlock, string>()
  private last: FittedRequest | undefined

  /**
   * Make a guard with nothing learned.
   *
   * @param diagnostics - Gets one `media.image-limit` warning for new changes.
   */
  constructor(private readonly diagnostics: Pick<Diagnostics, "warn">) {}

  /**
   * The messages to send to a target.
   *
   * @param target - The live target.
   * @param messages - The history. It is not changed.
   * @returns The same array, or a copy in which each image is inside the limits.
   */
  async prepare(target: ImageTarget, messages: Message[]): Promise<Message[]> {
    this.last = await this.fit(target, messages)
    this.warn(target, this.last)
    return this.last.messages
  }

  /**
   * Learn from an error, so that the next {@link prepare} gives a different
   * request.
   *
   * @param target - The target that gave the error.
   * @param messages - The history of the failed send.
   * @param err - The thrown value.
   * @param done - The last step of this call that already ran (0: none).
   * @returns The step that ran, or 0: not an image limit, or nothing is left to change.
   */
  async recover(
    target: ImageTarget,
    messages: Message[],
    err: unknown,
    done: number,
  ): Promise<number> {
    const error = imageLimitError(err)
    if (!error) return 0
    const learned = this.learnedFor(target)
    if (done === 0) learned.before = learned.limits
    const sent = this.last?.count ?? imagesOf(messages).length
    for (let step = done + 1; step <= IMAGE_RECOVERY_STEPS; step++) {
      if (step < IMAGE_RECOVERY_STEPS) {
        learned.limits = merge(learned.limits, limitOf(error, sent, step))
      } else {
        for (const image of imagesOf(messages)) learned.dropped.add(image)
      }
      const next = await this.fit(target, messages)
      if (next.signature !== this.last?.signature) {
        learned.refused = true
        return step
      }
    }
    // The request with no image failed too: the images are not the cause.
    // Forget what this recovery learned.
    learned.dropped = new WeakSet()
    learned.limits = learned.before
    return 0
  }

  private learnedFor({ model, providerId }: ImageTarget): Learned {
    const key = JSON.stringify([providerId ?? null, model])
    let learned = this.learned.get(key)
    if (!learned) {
      this.learned.set(
        key,
        (learned = { limits: {}, before: {}, dropped: new WeakSet(), refused: false }),
      )
    }
    return learned
  }

  private fit(target: ImageTarget, messages: Message[]): Promise<FittedRequest> {
    const { limits, dropped } = this.learnedFor(target)
    const gate = resolveModelMediaContext(target.model, target.providerId)
    return fitRequestImages(messages, {
      ...merge(declaredLimits(target), limits),
      model: gate?.limits ?? defaultMediaLimits(),
      omit: (image) => dropped.has(image),
    })
  }

  /** One warning for the changes that the user did not see. */
  private warn(target: ImageTarget, { changes }: FittedRequest): void {
    let omitted = 0
    let resized = 0
    let side = 0
    for (const { image, size } of changes) {
      const now = size ? `${size.width}x${size.height}` : "text"
      if (this.warned.get(image) === now) continue
      this.warned.set(image, now)
      if (size) {
        resized++
        side = Math.max(side, size.width, size.height)
      } else omitted++
    }
    if (resized + omitted === 0) return
    const what = [
      ...(resized > 0 ? [`${resized} made smaller (at most ${side} px)`] : []),
      ...(omitted > 0 ? [`${omitted} replaced by text`] : []),
    ].join(", ")
    const why = this.learnedFor(target).refused
      ? "the provider refused an image limit"
      : "image limit of the model"
    this.diagnostics.warn(
      "media.image-limit",
      `images in the request to ${target.model}: ${what}. Reason: ${why}. The session keeps the originals.`,
      { model: target.model, resized, omitted },
    )
  }
}
