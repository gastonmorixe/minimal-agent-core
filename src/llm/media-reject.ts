/**
 * Provider-neutral recovery for a request the provider rejects because of
 * media (images, documents): classify the error, and strip every media block
 * from the history with a text placeholder (no silent drop).
 *
 * Pure: no I/O, no provider name, no session state. The send step owns the
 * resend.
 *
 * @module llm/media-reject
 */

import type { ContentBlock, Message } from "./messages.ts"

/** The error text of a thrown value. */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === "string" ? err : String(err)
}

/** HTTP status of a thrown provider error, when it carries one. */
function errorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined
  const e = err as { status?: unknown; opts?: { status?: unknown }; message?: unknown }
  if (typeof e.status === "number") return e.status
  if (typeof e.opts?.status === "number") return e.opts.status
  const m = typeof e.message === "string" ? /\bAPI (\d{3})\b/.exec(e.message) : null
  return m ? Number(m[1]) : undefined
}

/** HTTP statuses a media rejection can carry. An absent status is accepted. */
const MEDIA_REJECTION_STATUSES = new Set([400, 415, 422])

/** Error texts that name a different failure and never a media rejection. */
const NOT_MEDIA = [/context_length_exceeded/i, /rate.?limit/i]

/**
 * Words that name a media limit (size, format, dimensions, count, resolution)
 * or an image feature, not a media input the provider refuses.
 */
const MEDIA_LIMIT =
  /\b(?:exceeds|too large|maximum|max size|format|dimensions?|resolution|count|generation)\b/i

/** Words that name a refusal of media input. */
const REJECTION_WORD =
  /\b(?:not supported|unsupported|does not support|doesn't support|rejects?)\b/i

/**
 * Words that name media input. The content-type names of the chat formats
 * (`image_url`, `input_image`, `input_audio`, `image/png`) count too: `_` and
 * `/` are not word characters, so a plain `\bimages?\b` misses them.
 */
const MEDIA_WORD =
  /\b(?:images?|image_url|image\/[a-z0-9.+-]+|input_image|input_audio|media|vision|audio|video|documents?|attachments?)\b/i

/** Split the error text into sentences: `.`, `!`, `?` or a newline. */
function sentences(text: string): string[] {
  return text.split(/[.!?\n]+/).filter((s) => s.trim().length > 0)
}

/**
 * True when the error names a media rejection (an image or media input the
 * provider does not accept). Provider-neutral: no vendor name. A context
 * length, rate limit, signature, thinking, size, format or dimension error is
 * never matched. The refusal word and the media word must be in the same
 * sentence, and a limit word in that sentence excludes it. The status must be
 * 400, 415, 422, or absent.
 */
export function isMediaRejection(err: unknown): boolean {
  const status = errorStatus(err)
  if (status !== undefined && !MEDIA_REJECTION_STATUSES.has(status)) return false
  const text = errorText(err)
  if (NOT_MEDIA.some((re) => re.test(text))) return false
  return sentences(text).some(
    (s) => REJECTION_WORD.test(s) && MEDIA_WORD.test(s) && !MEDIA_LIMIT.test(s),
  )
}

/**
 * The text block that replaces one stripped media block. The caption of the
 * tool result stays in the history, so this text must say that the model
 * cannot see the media, and what it can do. The refusal can be about one format
 * or a different block, so the text must not say what the model accepts. Each
 * old block gets this text too, so the action has a condition.
 */
function placeholderText(kind: string, modelId: string): string {
  const sense = kind === "audio" ? "hear" : "see"
  return `${kind} attachment not sent: the provider refused a request that had media (model ${modelId}). You cannot ${sense} this ${kind}. If you need it, get it as text with a tool, or tell the user that you cannot ${sense} it.`
}

/** Block types that carry media. `audio` and `video` come from the canonical
 * surface and are checked by name so both shapes are covered. */
const MEDIA_BLOCK_TYPES = new Set(["image", "document", "audio", "video"])

/** True for a block that carries media. */
function isMediaBlock(block: ContentBlock): boolean {
  return MEDIA_BLOCK_TYPES.has((block as { type: string }).type)
}

/** Strip the media blocks of one block list; count the blocks replaced. */
function stripBlocks(
  blocks: ContentBlock[],
  modelId: string,
  count: { n: number },
): ContentBlock[] {
  let changed = false
  const out = blocks.map((block): ContentBlock => {
    if (isMediaBlock(block)) {
      changed = true
      count.n += 1
      return { type: "text", text: placeholderText(block.type, modelId) }
    }
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      const inner = stripBlocks(block.content, modelId, count)
      if (inner !== block.content) {
        changed = true
        return { ...block, content: inner }
      }
    }
    return block
  })
  return changed ? out : blocks
}

/**
 * Replace every image and document block (also inside a `tool_result`) with a
 * short text placeholder. The block is never dropped, so tool_use /
 * tool_result pairing stays valid. Returns the same `messages` array and
 * `count: 0` when nothing was stripped.
 */
export function stripAllMedia(
  messages: Message[],
  modelId: string,
): { messages: Message[]; count: number } {
  const count = { n: 0 }
  let changed = false
  const out = messages.map((msg): Message => {
    if (typeof msg.content === "string") return msg
    const content = stripBlocks(msg.content, modelId, count)
    if (content === msg.content) return msg
    changed = true
    return { ...msg, content }
  })
  return changed ? { messages: out, count: count.n } : { messages, count: 0 }
}

/** What the strip callback needs from the session. */
export interface StripMediaHost {
  readonly messages: Message[]
  getModel(): string
  replaceMessages(next: Message[]): void
}

/**
 * Build the strip callback the send step calls after a media rejection. It
 * strips every media block in the history and returns the count. There is no
 * session latch: a later image is stripped again on the next rejection.
 */
export function makeStripMedia(host: StripMediaHost): () => number {
  return () => {
    const r = stripAllMedia(host.messages, host.getModel())
    if (r.count === 0) return 0
    host.replaceMessages(r.messages)
    return r.count
  }
}
