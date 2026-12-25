/**
 * Message codec: the stored conversation shape and the canonical shape.
 *
 * The agent keeps and persists messages as {@link Message} (`llm/messages.ts`:
 * snake_case blocks, the session JSONL format). Provider adapters speak the
 * canonical message shape (`canonical-messages.ts`: camelCase). This module
 * maps between the two, one block at a time, in both directions.
 *
 * Pure functions. No I/O, no provider knowledge.
 *
 * @module llm/codec/message-codec
 */

import type {
  CanonicalBlock,
  ImageBlock as CanonicalImageBlock,
  CanonicalMessage,
  FileSource,
  ImageSource,
  ToolResultContentBlock,
} from "../canonical-messages.ts"
import { EMPTY_ERROR_RESULT_TEXT } from "../error-result-text.ts"
import type {
  BlockCacheControl,
  ContentBlock,
  DocumentBlock,
  ImageBlock,
  Message,
} from "../messages.ts"

type CacheHint = NonNullable<CanonicalBlock["cache"]>

/** Stored media source shared by images and non-text documents. */
type StoredMediaSource = ImageBlock["source"]

// ---------------------------------------------------------------------------
// Shared field mappers
// ---------------------------------------------------------------------------

function cacheControlFromHint(hint: CacheHint): BlockCacheControl {
  const out: BlockCacheControl = { type: "ephemeral" }
  if (hint.ttl) out.ttl = hint.ttl
  if (hint.scope) out.scope = hint.scope
  return out
}

function cacheHintFromControl(cc: BlockCacheControl | undefined): CacheHint | undefined {
  if (!cc) return undefined
  const out: CacheHint = { kind: "ephemeral" }
  if (cc.ttl) out.ttl = cc.ttl
  if (cc.scope) out.scope = cc.scope
  return out
}

/** Spread helper: `{ cache_control }` when the canonical block has a hint. */
function withCacheControl(block: CanonicalBlock): { cache_control?: BlockCacheControl } {
  return block.cache ? { cache_control: cacheControlFromHint(block.cache) } : {}
}

/** Copy the stored `cache_control` onto a canonical block as a cache hint. */
function setCacheHint<T extends CanonicalBlock>(out: T, cc: BlockCacheControl | undefined): T {
  const cache = cacheHintFromControl(cc)
  if (cache) out.cache = cache
  return out
}

/**
 * Canonical media source to the stored source. The canonical `file_id` kind
 * is `source.type: "file"` on the wire (not `"file_id"`).
 */
function mediaSourceFromCanonical(source: ImageSource | FileSource): StoredMediaSource {
  switch (source.kind) {
    case "base64":
      return { type: "base64", media_type: source.mediaType, data: source.data }
    case "url":
      return { type: "url", url: source.url }
    case "file_id":
      return { type: "file", file_id: source.fileId }
    default:
      throw new Error(`unhandled media source: ${JSON.stringify(source satisfies never)}`)
  }
}

/** Stored media source to the canonical source. */
function mediaSourceToCanonical(source: StoredMediaSource): ImageSource & FileSource {
  switch (source.type) {
    case "base64":
      return { kind: "base64", mediaType: source.media_type, data: source.data }
    case "url":
      return { kind: "url", url: source.url }
    case "file":
      return { kind: "file_id", fileId: source.file_id }
    default:
      throw new Error(`unhandled media source: ${JSON.stringify(source satisfies never)}`)
  }
}

/** Full MIME type of a base64 audio source (`mediaType`, else from `format`). */
export function audioMimeType(source: { format: string; mediaType?: string }): string {
  if (source.mediaType) return source.mediaType.toLowerCase()
  const f = source.format.toLowerCase()
  if (f === "mp3") return "audio/mpeg"
  if (f === "m4a") return "audio/mp4"
  return `audio/${f}`
}

/** Short wire `format` of an audio MIME type (`audio/mpeg` to `mp3`). */
export function audioFormatOf(mime: string): string {
  const sub = mime.toLowerCase().split("/")[1] ?? "wav"
  if (sub === "mpeg" || sub === "mp3") return "mp3"
  if (sub === "x-wav" || sub === "wave") return "wav"
  if (sub === "mp4" || sub === "x-m4a") return "m4a"
  return sub
}

function avSourceFromCanonical(
  block: Extract<CanonicalBlock, { type: "audio" | "video" }>,
): StoredMediaSource {
  const src = block.source
  switch (src.kind) {
    case "base64": {
      const mediaType = "format" in src ? audioMimeType(src) : src.mediaType
      return { type: "base64", media_type: mediaType, data: src.data }
    }
    case "url":
      return { type: "url", url: src.url }
    case "file_id":
      return { type: "file", file_id: src.fileId }
    default:
      throw new Error(`unhandled media source: ${JSON.stringify(src satisfies never)}`)
  }
}

// ---------------------------------------------------------------------------
// Canonical -> stored
// ---------------------------------------------------------------------------

/**
 * The block mark of a canonical block, as the stored mark. `origin` is debug
 * metadata: it rides along and no encoder sends it.
 */
function markOf(mark: { kind: string; origin?: string }): { kind: string; origin?: string } {
  return mark.origin === undefined ? { kind: mark.kind } : { kind: mark.kind, origin: mark.origin }
}

/** The metadata marks of an image. Both shapes have the same names for them. */
type ImageMarks = Omit<ImageBlock, "type" | "source" | "cache_control">

/**
 * Each key of an image that is not a wire key. There is no list of the marks,
 * so a new mark cannot get lost on the way through the preflight.
 */
function imageMarks(image: ImageBlock | CanonicalImageBlock): ImageMarks {
  const wire = new Set(["type", "source", "cache", "cache_control"])
  return Object.fromEntries(Object.entries(image).filter(([key]) => !wire.has(key)))
}

function blockFromCanonical(block: CanonicalBlock): ContentBlock | null {
  switch (block.type) {
    case "text":
      return {
        type: "text",
        text: block.text,
        ...withCacheControl(block),
        ...(block.sideband && { sideband: markOf(block.sideband) }),
      }
    case "thinking":
      return {
        type: "thinking",
        thinking: block.text,
        signature: block.signature ?? "",
        ...withCacheControl(block),
      }
    case "redacted_thinking":
      return { type: "redacted_thinking", data: block.data, ...withCacheControl(block) }
    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.input as Record<string, unknown>,
        ...withCacheControl(block),
      }
    case "tool_result": {
      const inner = blocksFromCanonical(block.content)
      // One text block collapses to the plain string form.
      const content: string | ContentBlock[] =
        inner.length === 1 && inner[0]?.type === "text" ? inner[0].text : inner
      return {
        type: "tool_result",
        tool_use_id: block.toolUseId,
        is_error: block.isError,
        content,
        ...withCacheControl(block),
        ...(block.sideband && { sideband: { kind: block.sideband.kind } }),
        ...(block.outcome && { outcome: block.outcome }),
      }
    }
    case "image":
      return {
        type: "image",
        source: mediaSourceFromCanonical(block.source),
        ...withCacheControl(block),
        // One way only: a request has no mark. The preflight copy keeps them
        // (`messageToMarkedCanonical`), because it comes back as the history.
        ...imageMarks(block),
      }
    case "file":
      return {
        type: "document",
        source: mediaSourceFromCanonical(block.source),
        ...withCacheControl(block),
      }
    case "audio":
    case "video": {
      // The stored shape has no audio or video block. An inline item is kept
      // as a base64 document whose `audio/*` / `video/*` media type marks it,
      // and `documentToCanonical` maps it back. A url / file_id source has no
      // media type to mark it, so it comes back as a file block.
      const source = avSourceFromCanonical(block)
      return { type: "document", source, ...withCacheControl(block) }
    }
    default:
      throw new Error(`unhandled canonical block: ${String(block satisfies never)}`)
  }
}

function blocksFromCanonical(blocks: readonly CanonicalBlock[]): ContentBlock[] {
  return blocks.map(blockFromCanonical).filter((b): b is ContentBlock => b !== null)
}

/**
 * Canonical message to the stored {@link Message}.
 *
 * 1. `role: "tool"` becomes `role: "user"` with the tool_result blocks.
 * 2. A mid-conversation `role: "system"` becomes a user message wrapped in
 *    `<system-instruction>`. The stored shape has no mid-conversation system
 *    role. A caller that needs one must stay on the canonical path.
 */
export function messageFromCanonical(msg: CanonicalMessage): Message {
  if (msg.role === "system") {
    const text = msg.content
      .filter((b): b is Extract<CanonicalBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n")
    return {
      role: "user",
      content: [{ type: "text", text: `<system-instruction>\n${text}\n</system-instruction>` }],
    }
  }
  const out: Message = {
    role: msg.role === "tool" ? "user" : msg.role,
    content: blocksFromCanonical(msg.content),
  }
  if (msg.role === "assistant" && msg.providerMessageId) {
    out.providerMessageId = msg.providerMessageId
  }
  return out
}

// ---------------------------------------------------------------------------
// Stored -> canonical
// ---------------------------------------------------------------------------

/**
 * Stored tool_result content to canonical content. A bare string becomes one
 * text block. Text and image blocks are kept (a media-aware tool like `Read`
 * returns a screenshot inside a tool_result). Other block types are not valid
 * tool_result content and are dropped.
 */
function toolResultContentToCanonical(
  content: string | ContentBlock[],
  marks: boolean,
): ToolResultContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return content.flatMap((b): ToolResultContentBlock[] => {
    if (b.type === "text") return [{ type: "text", text: b.text }]
    if (b.type === "image") {
      const source = mediaSourceToCanonical(b.source)
      return [{ type: "image", source, ...(marks ? imageMarks(b) : {}) }]
    }
    return []
  })
}

function documentToCanonical(block: DocumentBlock): CanonicalBlock {
  // An inline `text` document is plain text, not a file reference.
  if (block.source.type === "text") {
    return setCacheHint({ type: "text", text: block.source.data }, block.cache_control)
  }
  // An inline audio / video item stored as a marked document (see
  // `avSourceFromCanonical`).
  if (block.source.type === "base64") {
    const mime = block.source.media_type.toLowerCase()
    const data = block.source.data
    if (mime.startsWith("audio/")) {
      return setCacheHint(
        {
          type: "audio",
          source: { kind: "base64", format: audioFormatOf(mime), mediaType: mime, data },
        },
        block.cache_control,
      )
    }
    if (mime.startsWith("video/")) {
      return setCacheHint(
        { type: "video", source: { kind: "base64", mediaType: mime, data } },
        block.cache_control,
      )
    }
  }
  return setCacheHint(
    { type: "file", source: mediaSourceToCanonical(block.source) },
    block.cache_control,
  )
}

/** Stored block to canonical block. With `marks`, an image keeps its metadata marks. */
function blockToCanonical(block: ContentBlock, marks: boolean): CanonicalBlock {
  switch (block.type) {
    case "text": {
      const out: CanonicalBlock = { type: "text", text: block.text }
      if (block.sideband) out.sideband = markOf(block.sideband)
      return setCacheHint(out, block.cache_control)
    }
    case "thinking": {
      const out: CanonicalBlock = { type: "thinking", text: block.thinking }
      if (block.signature) out.signature = block.signature
      return setCacheHint(out, block.cache_control)
    }
    case "redacted_thinking":
      return setCacheHint({ type: "redacted_thinking", data: block.data }, block.cache_control)
    case "tool_use":
      return setCacheHint(
        { type: "tool_use", id: block.id, name: block.name, input: block.input },
        block.cache_control,
      )
    case "tool_result": {
      const content = toolResultContentToCanonical(block.content, marks)
      // Each request passes here, also one from an old saved record.
      const blank = content.every((c) => c.type === "text" && c.text.trim() === "")
      const out: CanonicalBlock = {
        type: "tool_result",
        toolUseId: block.tool_use_id,
        content:
          block.is_error === true && blank
            ? [{ type: "text", text: EMPTY_ERROR_RESULT_TEXT }]
            : content,
      }
      if (block.is_error !== undefined) out.isError = block.is_error
      if (block.sideband) out.sideband = { kind: block.sideband.kind }
      if (block.outcome) out.outcome = block.outcome
      return setCacheHint(out, block.cache_control)
    }
    case "image":
      return setCacheHint(
        {
          type: "image",
          source: mediaSourceToCanonical(block.source),
          ...(marks ? imageMarks(block) : {}),
        },
        block.cache_control,
      )
    case "document":
      return documentToCanonical(block)
    default:
      throw new Error(`unhandled stored block: ${JSON.stringify(block satisfies never)}`)
  }
}

/** Stored {@link Message} to canonical message, for a request. An image has no metadata mark. */
export function messageToCanonical(msg: Message): CanonicalMessage {
  return toCanonical(msg, false)
}

/**
 * The same as {@link messageToCanonical}, but an image keeps its metadata marks
 * (for example `pointSize`). Only for a copy that comes back as the history (preflight).
 * Do not send it: use {@link messageToCanonical} for a request.
 */
export function messageToMarkedCanonical(msg: Message): CanonicalMessage {
  return toCanonical(msg, true)
}

function toCanonical(msg: Message, marks: boolean): CanonicalMessage {
  const content: CanonicalBlock[] =
    typeof msg.content === "string"
      ? [{ type: "text", text: msg.content }]
      : msg.content.map((block) => blockToCanonical(block, marks))
  const out: CanonicalMessage = { role: msg.role, content }
  // Metadata for adapters (e.g. Anthropic `diagnostics.previous_message_id`).
  // Adapters build wire messages field by field, so it never reaches the wire.
  if (msg.role === "assistant" && msg.providerMessageId) {
    out.providerMessageId = msg.providerMessageId
  }
  return out
}

/** Canonical text block for a stored system block (keeps the cache hint). */
export function systemTextToCanonical(sb: {
  text: string
  cache_control?: BlockCacheControl
}): CanonicalBlock {
  return setCacheHint({ type: "text", text: sb.text }, sb.cache_control)
}
