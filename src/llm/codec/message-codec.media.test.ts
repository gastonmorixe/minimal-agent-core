import { describe, expect, it } from "bun:test"

import type { Message as LegacyMessage } from "../../client/types.ts"
import type { CanonicalMessage } from "../canonical-messages.ts"

import {
  messageFromCanonical,
  messageToCanonical,
  messageToMarkedCanonical,
} from "./message-codec.ts"

describe("canonical media block -> legacy wire", () => {
  it("encodes a base64 image to the captured wire shape", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [
        { type: "image", source: { kind: "base64", mediaType: "image/jpeg", data: "QUJD" } },
        { type: "text", text: "what is this?" },
      ],
    }
    const legacy = messageFromCanonical(msg)
    expect(legacy.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
      { type: "text", text: "what is this?" },
    ])
  })

  it("maps file_id -> source.type 'file' (not 'file_id')", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [{ type: "image", source: { kind: "file_id", fileId: "file_01ABC" } }],
    }
    const [block] = messageFromCanonical(msg).content as Array<{
      type: string
      source: unknown
    }>
    expect(block).toEqual({ type: "image", source: { type: "file", file_id: "file_01ABC" } })
  })

  it("encodes a url image", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [{ type: "image", source: { kind: "url", url: "https://x/cat.jpg" } }],
    }
    expect(messageFromCanonical(msg).content).toEqual([
      { type: "image", source: { type: "url", url: "https://x/cat.jpg" } },
    ])
  })

  it("encodes a FileBlock to a document block", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [
        { type: "file", source: { kind: "base64", mediaType: "application/pdf", data: "JVBE" } },
      ],
    }
    expect(messageFromCanonical(msg).content).toEqual([
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBE" } },
    ])
  })

  it("passes a cache hint through as cache_control", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [
        {
          type: "image",
          source: { kind: "base64", mediaType: "image/png", data: "AAAA" },
          cache: { kind: "ephemeral", ttl: "1h" },
        },
      ],
    }
    const [block] = messageFromCanonical(msg).content as Array<{ cache_control?: unknown }>
    expect(block?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" })
  })

  it("keeps an audio block (the provider gates audio, not the codec)", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [
        { type: "audio", source: { kind: "base64", format: "wav", data: "AAAA" } },
        { type: "text", text: "transcribe" },
      ],
    }
    // audio is stored as a marked base64 document, so a submit-time audio
    // attachment is not lost on the way to the provider.
    expect(messageFromCanonical(msg).content).toEqual([
      { type: "document", source: { type: "base64", media_type: "audio/wav", data: "AAAA" } },
      { type: "text", text: "transcribe" },
    ])
  })
})

describe("tool_result image content round-trips (legacy <-> canonical)", () => {
  it("preserves an image block inside a tool_result on legacy -> canonical", () => {
    // This is the bug Phase 4 fixes: a media-aware Read returns an image inside
    // a tool_result; the canonical transport must NOT strip it to text-only.
    const legacy: LegacyMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [
            { type: "text", text: "[PNG image 12x12 shown below]" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
      ],
    }
    const canonical = messageToCanonical(legacy)
    const tr = canonical.content[0]
    expect(tr?.type).toBe("tool_result")
    if (tr?.type !== "tool_result") throw new Error("expected tool_result")
    expect(tr.content).toEqual([
      { type: "text", text: "[PNG image 12x12 shown below]" },
      { type: "image", source: { kind: "base64", mediaType: "image/png", data: "AAAA" } },
    ])
  })

  it("encodes a canonical tool_result image back to the legacy wire shape", () => {
    const canonical: CanonicalMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "toolu_2",
          content: [
            { type: "text", text: "caption" },
            { type: "image", source: { kind: "base64", mediaType: "image/jpeg", data: "QUJD" } },
          ],
        },
      ],
    }
    const legacy = messageFromCanonical(canonical)
    const content = legacy.content
    if (typeof content === "string") throw new Error("expected block array")
    const tr = content[0]
    expect(tr?.type).toBe("tool_result")
    if (tr?.type !== "tool_result") throw new Error("expected tool_result")
    expect(tr.content).toEqual([
      { type: "text", text: "caption" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
    ])
  })

  it("a string tool_result still maps to a single text block", () => {
    const legacy: LegacyMessage = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_3", content: "plain output" }],
    }
    const tr = messageToCanonical(legacy).content[0]
    if (tr?.type !== "tool_result") throw new Error("expected tool_result")
    expect(tr.content).toEqual([{ type: "text", text: "plain output" }])
  })
})

describe("the metadata marks of an image", () => {
  // `later` is a mark that this codec does not know.
  const marks = { pointSize: { width: 600, height: 500 }, scaleProved: true, later: "x" }
  const image = {
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png", data: "QUJD" },
    cache_control: { type: "ephemeral" as const },
    ...marks,
  }
  const { cache_control: _cache, ...inner } = image
  const stored: LegacyMessage = {
    role: "user",
    content: [image, { type: "tool_result", tool_use_id: "t", is_error: false, content: [inner] }],
  }

  it("each mark stays through the preflight copy, alone and in a tool result", () => {
    expect(messageFromCanonical(messageToMarkedCanonical(stored))).toEqual(stored)
  })

  it("the copy for a request has no mark", () => {
    const request = JSON.stringify(messageToCanonical(stored))
    for (const key of Object.keys(marks)) expect(request).not.toContain(key)
    expect(request.split("QUJD").length).toBe(3)
  })
})

describe("audio / video blocks round-trip through the stored shape", () => {
  it("keeps an inline audio block as a marked document", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [{ type: "audio", source: { kind: "base64", format: "mp3", data: "QUJD" } }],
    }
    const stored = messageFromCanonical(msg)
    expect(stored.content).toEqual([
      { type: "document", source: { type: "base64", media_type: "audio/mpeg", data: "QUJD" } },
    ])
    expect(messageToCanonical(stored).content).toEqual([
      {
        type: "audio",
        source: { kind: "base64", format: "mp3", mediaType: "audio/mpeg", data: "QUJD" },
      },
    ])
  })

  it("keeps an inline video block", () => {
    const msg: CanonicalMessage = {
      role: "user",
      content: [
        { type: "video", source: { kind: "base64", mediaType: "video/mp4", data: "QUJD" } },
      ],
    }
    expect(messageToCanonical(messageFromCanonical(msg)).content).toEqual(msg.content)
  })
})
