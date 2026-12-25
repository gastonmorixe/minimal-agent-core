/**
 * Image limits of a whole request, end to end through `AgentCore`: the check
 * before each send, and the recovery after a provider refuses an image for a
 * limit. The fake providers measure the images that they get.
 */

import { crc32, deflateSync } from "node:zlib"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock, ImageBlock, Message } from "../llm/messages.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerModel,
  registerProvider,
} from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import type { MediaLimits } from "../media/limits.ts"
import { imageDimensions } from "../media/probe.ts"
import { canTransformImages } from "../media/transform.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import type { AgentEvent } from "./events.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const SEED =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const withBackend = it.skipIf(!canTransformImages())

/** The real error body of the provider, with a shifted message index. */
const REAL_400 =
  'Provider API 400: {"type":"error","error":{"type":"invalid_request_error","message":"messages.400.content.0.image.source.file_id: At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels","details":{"error_code":"image_dimensions_too_large","paths":["messages.400.content.0.content.1"],"max_side_length_pixels":3000}},"request_id":"req_x"}'

interface TestImage {
  resize(w: number, h: number, o: { fit: "fill" }): TestImage
  jpeg(o: { quality: number }): TestImage
  bytes(): Promise<Uint8Array>
}

const made = new Map<string, string>()

/** Base64 of a real JPEG with these dimensions. */
async function jpeg(w: number, h: number): Promise<string> {
  const key = `${w}x${h}`
  const known = made.get(key)
  if (known) return known
  const Image = (Bun as unknown as { Image: new (b: Uint8Array) => TestImage }).Image
  const bytes = await new Image(Buffer.from(SEED, "base64"))
    .resize(w, h, { fit: "fill" })
    .jpeg({ quality: 60 })
    .bytes()
  const data = Buffer.from(bytes).toString("base64")
  made.set(key, data)
  return data
}

/** A PNG header with these dimensions and no pixel data: it cannot be decoded. */
function brokenPng(w: number, h: number): string {
  const b = Buffer.alloc(32)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b.toString("base64")
}

/** Base64 of a PNG with fixed noise: about 3 bytes for each pixel, before base64. */
function noisePng(w: number, h: number): string {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(w, 0)
  header.writeUInt32BE(h, 4)
  header.set([8, 2], 8)
  const rows = Buffer.alloc(h * (1 + w * 3))
  let seed = 7
  for (let i = 0; i < rows.length; i++) {
    seed = (seed * 48_271) % 2_147_483_647
    // The first byte of each row is its filter type.
    rows[i] = i % (1 + w * 3) === 0 ? 0 : seed & 0xff
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64")
}

const image = (data: string, media_type = "image/jpeg"): ImageBlock => ({
  type: "image",
  source: { type: "base64", media_type, data },
})

/** A history with one tool call and one tool result for each image. */
function historyOf(images: readonly ImageBlock[]): Message[] {
  const out: Message[] = [{ role: "user", content: [{ type: "text", text: "look" }] }]
  images.forEach((img, i) => {
    out.push(
      {
        role: "assistant",
        content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: `${i}` } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `t${i}`,
            content: [{ type: "text", text: `file ${i}` }, img],
          },
        ],
      },
    )
  })
  out.push({ role: "assistant", content: [{ type: "text", text: "seen" }] })
  return out
}

/** Each image block of a history, also in tool results. */
function imagesIn(messages: readonly Message[]): ImageBlock[] {
  const out: ImageBlock[] = []
  const walk = (blocks: readonly ContentBlock[]): void => {
    for (const b of blocks) {
      if (b.type === "image") out.push(b)
      if (b.type === "tool_result" && Array.isArray(b.content)) walk(b.content)
    }
  }
  for (const m of messages) if (Array.isArray(m.content)) walk(m.content)
  return out
}

const dataOf = (b: ImageBlock): string => (b.source.type === "base64" ? b.source.data : "")

function sideOf(b: ImageBlock): number {
  const d = imageDimensions(Buffer.from(dataOf(b), "base64"))
  return d ? Math.max(d.width, d.height) : 0
}

/** Each tool_use has its tool_result in the next message. */
function pairingOk(messages: readonly Message[]): boolean {
  return messages.every((m, i) => {
    if (!Array.isArray(m.content)) return true
    return m.content.every((b) => {
      if (b.type !== "tool_use") return true
      const next = messages[i + 1]?.content
      return (
        Array.isArray(next) && next.some((r) => r.type === "tool_result" && r.tool_use_id === b.id)
      )
    })
  })
}

type Check = (messages: readonly Message[]) => Error | undefined

/** The many-image rule: more than 20 images, and one side over 3000 px. */
const manyImageRule: Check = (messages) => {
  const images = imagesIn(messages)
  return images.length > 20 && images.some((b) => sideOf(b) > 3000)
    ? new Error(REAL_400)
    : undefined
}

function fakeSend(check: Check) {
  const seen: Message[][] = []
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    seen.push(opts.messages)
    const err = check(opts.messages)
    if (err) throw err
    yield "done"
    return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
  }
  return { seen, sendFn }
}

function register(id: string, providerId: string, limits?: Partial<MediaLimits>): void {
  const base = defaultCapabilities()
  registerModel({
    id,
    providerId,
    surfaceId: "test",
    displayName: id,
    capabilities: { ...base, modalities: { ...base.modalities, image: true } },
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
  registerProvider({
    id: providerId,
    displayName: providerId,
    surfaces: ["test"],
    validate: () => ({ ok: true, errors: [] }),
    run: () => {
      throw new Error("not used in this test")
    },
    ...(limits ? { mediaLimits: () => ({ ...defaultMediaLimits(), ...limits }) } : {}),
  })
}

const STRICT: Partial<MediaLimits> = { manyImages: { threshold: 20, maxDimension: 3000 } }

async function setup(opts: {
  images: readonly ImageBlock[]
  check: Check
  model?: string
  providerId?: string
}) {
  const events: AgentEvent[] = []
  const warnings: string[] = []
  const { seen, sendFn } = fakeSend(opts.check)
  const history = historyOf(opts.images)
  const core = await buildTestCore({
    auth: AUTH,
    model: opts.model ?? "strict-model",
    ...(opts.providerId ? { providerId: opts.providerId } : {}),
    initialMessages: history,
    sendFn,
    eventSink: { emit: (e) => events.push(e) },
    diagnostics: createDiagnostics({
      emit: (e) => {
        if (e.source.startsWith("media.")) warnings.push(`${e.source}: ${e.message}`)
      },
    }),
  })
  const run = async (text = "go", signal?: AbortSignal): Promise<void> => {
    const gen = core.run(text, signal ? { signal } : undefined)
    while (!(await gen.next()).done) {
      // Drain the stream.
    }
  }
  const stripped = () =>
    events.filter((e) => e.type === "notice" && e.notice.kind === "media_stripped")
  return { core, run, seen, stripped, warnings }
}

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
})

describe("recovery after an image limit error", () => {
  withBackend(
    "resizes the image of the real 400 and sends again (wire index shifted)",
    async () => {
      const small = await jpeg(400, 300)
      const big = await jpeg(3600, 2338)
      const images = [...Array.from({ length: 21 }, () => image(small)), image(big)]
      // No declared limit: only the error tells it.
      const t = await setup({ images, check: manyImageRule })
      await t.run()
      expect(t.seen.length).toBe(2)
      const sent = imagesIn(t.seen[1])
      expect(sent.length).toBe(22)
      expect(sent.slice(0, 21).every((b) => dataOf(b) === small)).toBe(true)
      expect(sideOf(sent[21])).toBe(3000)
      expect(t.stripped().length).toBe(0)
      expect(t.warnings.join()).toContain("3000 px")
      // The history in memory keeps the original.
      expect(dataOf(imagesIn(t.core.messages)[21])).toBe(big)
      // The limit is learned: the next turn has no 400.
      await t.run("more")
      expect(t.seen.length).toBe(3)
    },
  )
})

/** Refuses each request that holds an image, with this text. */
const refuseImages =
  (text: string): Check =>
  (messages) =>
    imagesIn(messages).length > 0 ? new Error(text) : undefined

const texts = (messages: readonly Message[]): string => JSON.stringify(messages)
const sentence = (n: number) => `Provider API 400: too many images: at most ${n} images are allowed`

describe("check before each send", () => {
  it("21 images inside the limits stay the same, with no decode", async () => {
    register("strict-model", "strict", STRICT)
    // These images cannot be decoded: a decode would replace them.
    const data = brokenPng(3000, 2000)
    const images = Array.from({ length: 21 }, () => image(data, "image/png"))
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(t.seen.length).toBe(1)
    expect(imagesIn(t.seen[0])).toEqual(images)
    expect(texts(t.seen[0])).not.toContain("resized")
    expect(t.warnings).toEqual([])
  })

  // The seen sizes of a 3840x2160 image in the document of the provider.
  for (const [w, h] of [
    [2576, 1449],
    [1456, 819],
  ] as const) {
    it(`21 images at the seen size ${w}x${h} stay the same`, async () => {
      register("strict-model", "strict", STRICT)
      const data = brokenPng(w, h)
      const images = Array.from({ length: 21 }, () => image(data, "image/png"))
      const t = await setup({ images, check: manyImageRule, providerId: "strict" })
      await t.run()
      expect(t.seen.length).toBe(1)
      expect(imagesIn(t.seen[0])).toEqual(images)
      expect(t.warnings).toEqual([])
    })
  }

  withBackend("22 images with one 3600x2338: resized before the send, no 400", async () => {
    register("strict-model", "strict", STRICT)
    const small = await jpeg(400, 300)
    const big = await jpeg(3600, 2338)
    const images = [...Array.from({ length: 21 }, () => image(small)), image(big)]
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(t.seen.length).toBe(1)
    const sent = imagesIn(t.seen[0])
    expect(sent.length).toBe(22)
    expect(sent.slice(0, 21).every((b) => dataOf(b) === small)).toBe(true)
    expect(imageDimensions(Buffer.from(dataOf(sent[21]), "base64"))).toEqual({
      width: 3000,
      height: 1948,
    })
    // The model reads the new size and the factor next to the image.
    expect(texts(t.seen[0])).toContain("3600x2338")
    expect(texts(t.seen[0])).toContain("3000x1948")
    expect(texts(t.seen[0])).toContain("0.8333")
    expect(t.warnings.length).toBe(1)
    // A second turn sends the same bytes and warns no more.
    await t.run("more")
    expect(dataOf(imagesIn(t.seen[1])[21])).toBe(dataOf(sent[21]))
    expect(t.warnings.length).toBe(1)
    expect(dataOf(imagesIn(t.core.messages)[21])).toBe(big)
  })

  it("an image over the declared byte value only does not change", async () => {
    register("strict-model", "strict", { ...STRICT, maxBytesPerItem: 1000 })
    const padded = Buffer.concat([
      Buffer.from(brokenPng(800, 600), "base64"),
      Buffer.alloc(3000),
    ]).toString("base64")
    const images = Array.from({ length: 21 }, () => image(padded, "image/png"))
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(imagesIn(t.seen[0])).toEqual(images)
    expect(t.warnings).toEqual([])
  })

  withBackend("the declared byte value is the budget of a resized image", async () => {
    const max = 40_000
    register("strict-model", "strict", { ...STRICT, maxBytesPerItem: max })
    const small = await jpeg(400, 300)
    const images = [image(await jpeg(3600, 2338)), ...Array(21).fill(image(small))]
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(t.seen.length).toBe(1)
    expect(dataOf(imagesIn(t.seen[0])[0]).length).toBeLessThanOrEqual(max)
  })

  withBackend("20 images: the many-image limit does not apply", async () => {
    register("strict-model", "strict", STRICT)
    const big = await jpeg(3600, 2338)
    const images = Array.from({ length: 20 }, () => image(big))
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(imagesIn(t.seen[0])).toEqual(images)
  })

  withBackend("a portrait image over the limit on its height", async () => {
    register("strict-model", "strict", STRICT)
    const images = [
      ...(await Promise.all(Array.from({ length: 20 }, async () => image(await jpeg(400, 300))))),
      image(await jpeg(1000, 4000)),
    ]
    const t = await setup({ images, check: manyImageRule, providerId: "strict" })
    await t.run()
    expect(t.seen.length).toBe(1)
    expect(imageDimensions(Buffer.from(dataOf(imagesIn(t.seen[0])[20]), "base64"))).toEqual({
      width: 750,
      height: 3000,
    })
  })

  withBackend("a resumed history heals before the first send, with the same bytes", async () => {
    register("strict-model", "strict", STRICT)
    const small = await jpeg(400, 300)
    const big = await jpeg(3600, 2338)
    const load = (): ImageBlock[] =>
      JSON.parse(
        JSON.stringify([image(big), ...Array.from({ length: 21 }, () => image(small))]),
      ) as ImageBlock[]
    const a = await setup({ images: load(), check: manyImageRule, providerId: "strict" })
    const b = await setup({ images: load(), check: manyImageRule, providerId: "strict" })
    await a.run()
    await b.run()
    expect([a.seen.length, b.seen.length]).toEqual([1, 1])
    expect(texts(a.seen[0])).toBe(texts(b.seen[0]))
    expect(sideOf(imagesIn(a.seen[0])[0])).toBe(3000)
  })

  withBackend("a switch from a provider with no rule to one with the rule", async () => {
    register("loose-model", "loose", {})
    register("strict-model", "strict", STRICT)
    const small = await jpeg(400, 300)
    const images = [image(await jpeg(3600, 2338)), ...Array(21).fill(image(small))]
    let strict = false
    const t = await setup({
      images,
      check: (m) => (strict ? manyImageRule(m) : undefined),
      model: "loose-model",
      providerId: "loose",
    })
    await t.run()
    // The request of the first provider does not change.
    expect(imagesIn(t.seen[0])).toEqual(images)
    expect(t.warnings).toEqual([])
    strict = true
    t.core.switchTarget({ providerId: "strict", model: "strict-model", auth: AUTH })
    await t.run("more")
    expect(t.seen.length).toBe(2)
    expect(sideOf(imagesIn(t.seen[1])[0])).toBe(3000)
  })
})

describe("providers with no many-image rule", () => {
  for (const limits of [undefined, {}, { maxDimension: 100, maxBytesPerItem: 10 }]) {
    withBackend(`the request does not change (${JSON.stringify(limits)})`, async () => {
      register("other-model", "other", limits)
      const images = Array.from({ length: 30 }, () => image(brokenPng(9000, 9000), "image/png"))
      const t = await setup({
        images,
        check: () => undefined,
        model: "other-model",
        providerId: "other",
      })
      const history = texts(t.core.messages)
      await t.run()
      // The send adds its cache markers. Everything else is the history.
      const sent = JSON.stringify(t.seen[0].slice(0, -1), (key, value: unknown) =>
        key === "cache_control" ? undefined : value,
      )
      expect(sent).toBe(history)
      expect(t.warnings).toEqual([])
    })
  }
})

describe("bounded recovery", () => {
  withBackend("a failure with no image as its cause forgets the learned limits", async () => {
    const images = [image(await jpeg(3600, 2338))]
    let fail = true
    const t = await setup({ images, check: () => (fail ? new Error(REAL_400) : undefined) })
    await t.run().catch(() => {})
    fail = false
    const before = t.seen.length
    await t.run("more")
    expect(imagesIn(t.seen[before])).toEqual(images)
  })

  withBackend("an image that cannot be decoded becomes text, and the others stay", async () => {
    const small = await jpeg(400, 300)
    const images = [
      image(brokenPng(3600, 2338), "image/png"),
      ...Array.from({ length: 21 }, () => image(small)),
    ]
    const t = await setup({ images, check: manyImageRule })
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(imagesIn(t.seen[1]).map(dataOf)).toEqual(Array(21).fill(small))
    expect(texts(t.seen[1])).toContain("image not sent")
    expect(pairingOk(t.seen[1])).toBe(true)
  })

  withBackend("a provider that refuses each image: bounded sends, then text only", async () => {
    const images = [image(await jpeg(3600, 2338)), image(await jpeg(400, 300))]
    const t = await setup({ images, check: refuseImages(REAL_400) })
    await t.run()
    expect(t.seen.length).toBe(4)
    expect(imagesIn(t.seen.at(-1)!).length).toBe(0)
    expect(pairingOk(t.seen.at(-1)!)).toBe(true)
    // Each send differs from the one before it.
    const bodies = t.seen.map(texts)
    expect(new Set(bodies).size).toBe(bodies.length)
    // The history keeps both images, and the next turn needs one send.
    expect(imagesIn(t.core.messages)).toEqual(images)
    const before = t.seen.length
    await t.run("more")
    expect(t.seen.length).toBe(before + 1)
  })

  withBackend("a provider that always gives the image 400: the sends stop", async () => {
    const t = await setup({
      images: [image(await jpeg(3600, 2338))],
      check: () => new Error(REAL_400),
    })
    await t.run().catch(() => {})
    expect(t.seen.length).toBe(4)
  })

  withBackend("no limit declared and no number in the error: a smaller safe side", async () => {
    register("strict-model", "unknown", undefined)
    const check: Check = (m) =>
      imagesIn(m).some((b) => sideOf(b) > 2000)
        ? new Error("Provider API 400: image dimensions exceed the maximum allowed size")
        : undefined
    const images = [image(await jpeg(3600, 2338)), image(await jpeg(400, 300))]
    const t = await setup({ images, check, providerId: "unknown" })
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(imagesIn(t.seen[1]).map(sideOf)).toEqual([1568, 400])
  })

  withBackend("a count limit keeps the newest images", async () => {
    const small = await jpeg(400, 300)
    const other = await jpeg(500, 300)
    const images = [image(small), image(small), image(other), image(other)]
    const check: Check = (m) => (imagesIn(m).length > 2 ? new Error(sentence(2)) : undefined)
    const t = await setup({ images, check })
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(imagesIn(t.seen[1]).map(dataOf)).toEqual([other, other])
    expect(pairingOk(t.seen[1])).toBe(true)
  })

  for (const [name, error, counts] of [
    ["no number", "too many images in the request", [22, 11, 1]],
    [
      "a model name and the sent count",
      "too many images: maximum allowed for model vendor-4-neon is 10, got 22",
      [22, 10],
    ],
    ["a wrong number", "too many images: the limit is 15", [22, 15, 1]],
  ] as const) {
    it(`a count error with ${name}: the newest images stay`, async () => {
      const images = Array.from({ length: 22 }, (_, i) =>
        image(brokenPng(100 + i, 100), "image/png"),
      )
      const check: Check = (m) =>
        imagesIn(m).length > 10 ? new Error(`Provider API 400: ${error}`) : undefined
      const t = await setup({ images, check })
      await t.run()
      expect(t.seen.map((m) => imagesIn(m).length)).toEqual([...counts])
      expect(imagesIn(t.seen.at(-1)!)).toEqual(images.slice(-counts[counts.length - 1]))
      expect(pairingOk(t.seen.at(-1)!)).toBe(true)
    })
  }

  withBackend("a learned byte limit applies also with a larger declared value", async () => {
    register("strict-model", "strict", STRICT)
    const max = 200_000
    const check: Check = (m) =>
      imagesIn(m).some((b) => dataOf(b).length > max)
        ? new Error(`Provider API 400: image exceeds the maximum of ${max} bytes`)
        : undefined
    const images = [image(noisePng(600, 400), "image/png")]
    const t = await setup({ images, check, providerId: "strict" })
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(imagesIn(t.seen[1]).length).toBe(1)
    expect(dataOf(imagesIn(t.seen[1])[0]).length).toBeLessThanOrEqual(max)
  })

  withBackend("a byte limit makes the large image smaller", async () => {
    const big = noisePng(600, 400)
    const small = await jpeg(40, 30)
    const max = 200_000
    expect(big.length).toBeGreaterThan(max)
    const check: Check = (m) =>
      imagesIn(m).some((b) => dataOf(b).length > max)
        ? new Error(`Provider API 400: image exceeds the maximum of ${max} bytes`)
        : undefined
    const t = await setup({ images: [image(big, "image/png"), image(small)], check })
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(dataOf(imagesIn(t.seen[1])[1])).toBe(small)
  })

  withBackend("other errors do not start this path", async () => {
    const images = [image(await jpeg(3600, 2338))]
    for (const text of [
      "Provider API 400: context_length_exceeded: the images use too many tokens, maximum 1000",
      "Provider API 429: rate limit: too many images, maximum 5 images per minute",
      "Provider API 401: invalid api key, image limit exceeded",
      "Provider API 400: thinking blocks cannot be modified, image maximum exceeded",
      "Provider API 400: invalid request",
    ]) {
      let failed = false
      const t = await setup({
        images,
        check: () => {
          if (failed) return undefined
          failed = true
          return new Error(text)
        },
      })
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), 100)
      await t.run("go", abort.signal).catch(() => {})
      clearTimeout(timer)
      expect(t.warnings, text).toEqual([])
      for (const m of t.seen) expect(imagesIn(m), text).toEqual(images)
    }
  })

  withBackend("an abort during the failed send stops the recovery", async () => {
    const abort = new AbortController()
    const t = await setup({
      images: [image(await jpeg(3600, 2338))],
      check: () => {
        abort.abort()
        return new Error(REAL_400)
      },
    })
    await t.run("go", abort.signal).catch(() => {})
    expect(t.seen.length).toBe(1)
    expect(t.warnings).toEqual([])
  })

  withBackend("a learned limit is only for its provider and model", async () => {
    register("model-a", "a", {})
    register("model-b", "b", {})
    const images = [image(await jpeg(3600, 2338))]
    let strict = true
    const check: Check = (m) =>
      strict && imagesIn(m).some((b) => sideOf(b) > 3000) ? new Error(REAL_400) : undefined
    const t = await setup({ images, check, model: "model-a", providerId: "a" })
    await t.run()
    expect(sideOf(imagesIn(t.seen[1])[0])).toBe(3000)
    strict = false
    t.core.switchTarget({ providerId: "b", model: "model-b", auth: AUTH })
    await t.run("more")
    expect(imagesIn(t.seen[2])).toEqual(images)
  })
})
