/**
 * The request bodies with an image from a user and from a tool.
 *
 * 1. An image with no `MediaHints` gives the same body as before the hints. The
 *    hashes come from commit 14134987 (see `src/media/no-hints-golden.test.ts`,
 *    which proves that core still makes these same blocks).
 * 2. The JPEG that core makes from a hinted image goes one time through the
 *    delta proxy, and its reference stays the same on each later turn.
 *
 * @module llm/tool-image-wire.test
 */

import { createHash } from "node:crypto"

import { describe, expect, it } from "bun:test"

import images from "./__fixtures__/tool-image-sources.json"
import golden from "./__fixtures__/tool-image-golden.json"
import type { ModelView } from "../types/host-capabilities.ts"

import { buildAnthropicRequestBody } from "./anthropic-request.ts"
import { type CanonicalMessage, type ImageBlock, stringifyWireBlock } from "./canonical-messages.ts"
import { buildDeltaEnvelope, commitDeltaTurn, getDeltaSession } from "./delta-proxy.ts"
import { buildOpenAIChatBody } from "./openai-chat.ts"

type Format = keyof typeof images
const FORMATS = Object.keys(images) as Format[]

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex")

const MODEL = {
  id: "test-model",
  providerId: "test",
  surfaceId: "chat",
  displayName: "Test",
  capabilities: {
    maxOutputTokens: 4096,
    thinking: { adaptive: false, extended: false, visible: false },
    effort: { levels: [] },
    modalities: { image: true, audio: false, pdf: true, video: false },
    acceptsTemperature: true,
    acceptsTopP: true,
    acceptsTopK: true,
    speedFast: false,
  },
  pricing: {},
} as unknown as ModelView

const image = (format: Format): ImageBlock => ({
  type: "image",
  source: { kind: "base64", mediaType: `image/${format}`, data: images[format] },
})

/** A user turn with the image, then a tool result with the same image. */
function history(format: Format): CanonicalMessage[] {
  const user = [image(format), { type: "text" as const, text: "look" }]
  const tool = [image(format)]
  // The blocks are the ones that core made on the base commit.
  expect([sha(user), sha(tool)]).toEqual([golden[format].user, golden[format].toolBlock])
  return [
    { role: "user", content: user },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Shot", input: {} }] },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "t1",
          content: [{ type: "text", text: golden[format].toolText }, ...tool],
        },
      ],
    },
  ]
}

describe("an image with no hints: the same request body as before the hints", () => {
  for (const format of FORMATS) {
    it(format, () => {
      const req = { modelId: "test-model", messages: history(format) }
      expect(sha(buildAnthropicRequestBody(req, MODEL))).toBe(golden[format].anthropicBody)
      expect(sha(buildOpenAIChatBody(req, MODEL))).toBe(golden[format].openaiChatBody)
    })
  }
})

describe("the marks of an image never go to a provider", () => {
  /** The same history, with both marks on each image. */
  const marked = (messages: CanonicalMessage[]): CanonicalMessage[] =>
    JSON.parse(JSON.stringify(messages), (_key, value: unknown) =>
      (value as ImageBlock | null)?.type === "image"
        ? { ...(value as ImageBlock), pointSize: { width: 1512, height: 982 }, scaleProved: true }
        : value,
    ) as CanonicalMessage[]

  for (const format of FORMATS) {
    it(format, () => {
      const plain = history(format)
      const messages = marked(plain)
      expect(JSON.stringify(messages).split('"pointSize"').length).toBe(3)
      const req = { modelId: "test-model", messages }
      expect(sha(buildAnthropicRequestBody(req, MODEL))).toBe(golden[format].anthropicBody)
      expect(sha(buildOpenAIChatBody(req, MODEL))).toBe(golden[format].openaiChatBody)
      // The copy for an encoder that sends a whole block as JSON.
      const copy = messages.map((m) => m.content.map(stringifyWireBlock))
      expect(copy).toEqual(plain.map((m) => m.content.map((b) => JSON.stringify(b))))
    })
  }
})

describe("a small JPEG of a tool through the delta proxy", () => {
  it("goes one time, and its reference stays the same on later turns", () => {
    const body = (messages: CanonicalMessage[]) => {
      const chat = buildOpenAIChatBody({ modelId: "test-model", messages }, MODEL)
      return chat as unknown as Parameters<typeof buildDeltaEnvelope>[0]
    }
    // Only the tool image: the user image has the same bytes.
    const first = history("jpeg").slice(1)
    const one = body(first)
    const sent = buildDeltaEnvelope(one, "tool-image", "turn-1", undefined)
    expect(sent.media.map((m) => [m.media_type, m.data_b64])).toEqual([["image/jpeg", images.jpeg]])
    const sha256 = sent.media[0]?.sha256 ?? ""
    expect(JSON.stringify(sent.messages)).toContain(sha256)

    const count = one.messages.length
    commitDeltaTurn(
      "tool-image",
      one.messages,
      { type: "delta.done", turn_id: "turn-1", prefix_hash: "h1", prefix_len: count + 1 },
      { uploadedMedia: new Map([[sha256, "image/jpeg"]]), expectedAssistantText: "ok" },
    )
    const next = body([
      ...first,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "more" }] },
    ])
    expect(JSON.stringify(next.messages.slice(0, count))).toBe(JSON.stringify(one.messages))
    const second = buildDeltaEnvelope(next, "tool-image", "turn-2", getDeltaSession("tool-image"))
    expect(second.prefix_len).toBe(count + 1)
    expect(second.media).toEqual([])
    // A full send after an error gives the same reference again.
    const full = buildDeltaEnvelope(next, "tool-image", "turn-3", undefined, { forceFull: true })
    expect(full.media.map((m) => m.sha256)).toEqual([sha256])
  })
})
