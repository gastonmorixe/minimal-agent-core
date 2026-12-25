import { describe, expect, it } from "bun:test"

import { isMediaRejection, makeStripMedia, stripAllMedia } from "./media-reject.ts"
import type { Message } from "./messages.ts"

const REAL_MEDIA_400 =
  "messages: This text route does not support image input. Remove images from all messages or set x-compute-cheap-require-media to false to ignore them."

const image = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "AAAA" },
} as const

const document = {
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: "BBBB" },
} as const

describe("isMediaRejection", () => {
  it("matches the real media 400 text", () => {
    expect(isMediaRejection(new Error(REAL_MEDIA_400))).toBe(true)
  })

  it("matches other provider-neutral media texts", () => {
    expect(isMediaRejection(new Error("unsupported content type: image/png"))).toBe(true)
    expect(isMediaRejection(new Error("This model does not support vision"))).toBe(true)
    expect(isMediaRejection(new Error("media type not supported"))).toBe(true)
    expect(isMediaRejection(REAL_MEDIA_400)).toBe(true)
  })

  it("rejects context length, rate limit and a generic 400", () => {
    expect(isMediaRejection(new Error("context_length_exceeded"))).toBe(false)
    expect(isMediaRejection(new Error("Rate limit reached for requests"))).toBe(false)
    expect(isMediaRejection(new Error("Provider API 400: invalid request"))).toBe(false)
  })

  it("does not match an unrelated image feature", () => {
    expect(isMediaRejection(new Error("image generation is not supported"))).toBe(false)
  })

  it("still matches a media error that also mentions thinking", () => {
    expect(isMediaRejection(new Error("thinking blocks and image input are not supported"))).toBe(
      true,
    )
  })

  it("does not match a media size or format error", () => {
    expect(isMediaRejection(new Error("image input exceeds 5 MB maximum"))).toBe(false)
    expect(isMediaRejection(new Error("Unsupported image format: image/tiff"))).toBe(false)
  })

  it("matches the chat content-type names and a limit word in another sentence", () => {
    const s400 = (text: string) => Object.assign(new Error(text), { status: 400 })
    expect(isMediaRejection(s400("this model does not support image_url content"))).toBe(true)
    expect(isMediaRejection(s400("Unsupported content type: image_url"))).toBe(true)
    expect(
      isMediaRejection(
        s400("messages[0].content[1].type: image_url is not supported by this model"),
      ),
    ).toBe(true)
    expect(isMediaRejection(s400("Model does not support images. Supported format: text"))).toBe(
      true,
    )
  })

  it("needs the refusal word and the media word in the same sentence", () => {
    const s400 = (text: string) => Object.assign(new Error(text), { status: 400 })
    expect(
      isMediaRejection(s400("Unsupported parameter: temperature. The document field is optional")),
    ).toBe(false)
  })

  it("accepts status 400, 415, 422 or no status, and rejects other statuses", () => {
    const withStatus = (status: number) => Object.assign(new Error(REAL_MEDIA_400), { status })
    expect(isMediaRejection(withStatus(400))).toBe(true)
    expect(isMediaRejection(withStatus(415))).toBe(true)
    expect(isMediaRejection(withStatus(422))).toBe(true)
    expect(isMediaRejection(withStatus(500))).toBe(false)
    expect(isMediaRejection(new Error("Provider API 500: does not support image input"))).toBe(
      false,
    )
  })
})

const notSent = (kind: string, sense = "see") => ({
  type: "text" as const,
  text: `${kind} attachment not sent: the provider refused a request that had media (model text-model). You cannot ${sense} this ${kind}. If you need it, get it as text with a tool, or tell the user that you cannot ${sense} it.`,
})

describe("stripAllMedia", () => {
  for (const refusal of [
    "unsupported document type: application/msword",
    "unsupported content type: image/png",
  ]) {
    it(`does not say that the model accepts no media after "${refusal}"`, () => {
      expect(isMediaRejection(new Error(refusal))).toBe(true)
      const out = stripAllMedia([{ role: "user", content: [image, document] }], "vision-model")
      const text = JSON.stringify(out.messages)
      expect(text).not.toMatch(/(?:not|n't) (?:accept|support|take)|accepts? no\b|unsupported/i)
      expect(text).toContain("image attachment not sent:")
      expect(text).toContain("document attachment not sent:")
    })
  }

  it("gives no order in the text of each of 3 old pictures", () => {
    const old = [1, 2, 3].map((): Message => ({ role: "user", content: [image] }))
    const out = stripAllMedia(old, "text-model")
    expect(out.count).toBe(3)
    for (const { content } of out.messages) {
      const text = (content as Array<{ text: string }>)[0].text
      // The model needs an old picture only sometimes: each action has a condition.
      expect(text).not.toMatch(/(?:^|[.:] )(?:get|tell|ask|use|do)\b/i)
      expect(text).toMatch(/\. If you need it, get [^.]+\.$/)
    }
  })

  it("names the correct sense for audio", () => {
    const audio = { type: "audio", source: {} } as unknown as typeof image
    const out = stripAllMedia([{ role: "user", content: [audio] }], "text-model")
    expect(out.messages[0].content).toEqual([notSent("audio", "hear")])
  })

  it("replaces image, document and inner tool_result media with a text placeholder", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "look" }, image] },
      { role: "assistant", content: [{ type: "tool_use", id: "u0", name: "R", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "u0", content: [image, document] }],
      },
    ]
    const out = stripAllMedia(messages, "text-model")
    expect(out.count).toBe(3)
    expect(out.messages.length).toBe(messages.length)
    const first = out.messages[0].content
    expect(Array.isArray(first)).toBe(true)
    if (Array.isArray(first)) {
      expect(first[1]).toEqual(notSent("image"))
    }
    const toolResult = (out.messages[2].content as Array<{ type: string; content?: unknown }>)[0]
    expect(toolResult.type).toBe("tool_result")
    expect(toolResult.content).toEqual([notSent("image"), notSent("document")])
  })

  it("returns count 0 and the same array when nothing is stripped", () => {
    const messages: Message[] = [
      { role: "user", content: "plain" },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]
    const out = stripAllMedia(messages, "text-model")
    expect(out.count).toBe(0)
    expect(out.messages).toBe(messages)
  })
})

describe("makeStripMedia", () => {
  it("has no session latch: a later image is stripped again", () => {
    let messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }, image] }]
    const host = {
      get messages() {
        return messages
      },
      getModel: () => "text-model",
      replaceMessages: (next: Message[]) => {
        messages = next
      },
    }
    const strip = makeStripMedia(host)
    expect(strip()).toBe(1)
    expect(strip()).toBe(0)
    messages = [...messages, { role: "user", content: [{ type: "text", text: "again" }, image] }]
    expect(strip()).toBe(1)
  })
})
