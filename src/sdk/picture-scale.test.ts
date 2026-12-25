/**
 * The scale of a tool picture when the picture changes after its scale was
 * written: a learned limit, a model switch, and a resumed session. The last
 * scale that the model reads must be true for the picture on the wire.
 *
 * @module sdk/picture-scale.test
 */

import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { deflateSync } from "node:zlib"

import { afterAll, afterEach, describe, expect, it } from "bun:test"

import { stringifyWireBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { CanonicalRequest } from "../llm/canonical-request.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import { messageToCanonical } from "../llm/codec/message-codec.ts"
import type { ContentBlock, ImageBlock, Message, ToolResultBlock } from "../llm/messages.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerModel,
  registerProvider,
} from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { ToolExecutorAdapter } from "../loops/assemble.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import type { SeenLimits } from "../media/hints.ts"
import type { MediaLimits } from "../media/limits.ts"
import { type Dimensions, imageDimensions } from "../media/probe.ts"
import { canTransformImages } from "../media/transform.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { loadSession, loadSessionFromText } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { fixtureSidebandOrNone } from "../test-utils/sideband-fixture.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const HIGH: SeenLimits = { maxSide: 2576, patches: { size: 28, max: 4784 } }
const STANDARD: SeenLimits = { maxSide: 1568, patches: { size: 28, max: 1568 } }
const MANY: Partial<MediaLimits> = { manyImages: { threshold: 20, maxDimension: 3000 } }
const ROOT = join(import.meta.dirname, "..", "..", "tmp", `picture-scale-${process.pid}`)

afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
})

/** A gray PNG. `noise` is the number of random bits of each pixel. */
function png({ width, height }: Dimensions, noise = 0): Uint8Array {
  const rows = Buffer.alloc(height * (width + 1))
  let n = 1
  for (let i = 0; noise > 0 && i < rows.length; i++) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0
    if (i % (width + 1) !== 0) rows[i] = n >>> (32 - noise)
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** A PNG header with no pixel data: core can read the size, but cannot decode it. */
const broken = (size: Dimensions): Uint8Array => png(size).slice(0, 33)

function register(id: string, providerId: string, limits: Partial<MediaLimits>): void {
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
    mediaLimits: () => ({ ...defaultMediaLimits(), ...limits }),
  })
}

const TOOL = { type: "tool_use" as const, id: "t1", name: "Shot", input: {} }
const POINTS = { width: 1512, height: 982 }
const PIXELS = { width: 3024, height: 1964 }

/** Run a plugin tool that gives a picture with hints, as a session does. */
async function shoot(
  target: { model: string; providerId: string },
  bytes: Uint8Array = png(PIXELS),
  pointSize: Dimensions = POINTS,
  store: SessionStore | null = null,
): Promise<ToolResultBlock> {
  const attachments = [{ bytes, hints: { pointSize, detail: "full" } }]
  const loader = {
    hasTool: (name: string) => name === "Shot",
    dispatch: async () => ({ kind: "tool_result", content: "Shot taken.", attachments }),
  } as unknown as PluginLoader
  const executor = new ToolExecutorAdapter({
    ...target,
    loader,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    sideband: fixtureSidebandOrNone(),
    store,
  })
  const text = fixtureSyntheticTextResolver()
  const { content } = await executor.execute(TOOL, undefined, { text })
  return { type: "tool_result", tool_use_id: TOOL.id, content: content as ContentBlock[] }
}

const historyOf = (result: ToolResultBlock): Message[] => [
  { role: "user", content: [{ type: "text", text: "look" }] },
  { role: "assistant", content: [TOOL] },
  { role: "user", content: [result] },
  { role: "assistant", content: [{ type: "text", text: "seen" }] },
]

/** The blocks inside the tool results of a request. */
const partsOf = (messages: readonly Message[]): ContentBlock[] =>
  messages
    .flatMap((m) => (typeof m.content === "string" ? [] : m.content))
    .flatMap((b) => (b.type === "tool_result" && Array.isArray(b.content) ? b.content : []))

const imagesOf = (messages: readonly Message[]): ImageBlock[] =>
  partsOf(messages).filter((b): b is ImageBlock => b.type === "image")
const textOf = (messages: readonly Message[]): string =>
  partsOf(messages)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n")
const dataOf = (b: ImageBlock | undefined): string =>
  b?.source.type === "base64" ? b.source.data : ""
const sizeOf = (b: ImageBlock | undefined): Dimensions =>
  imageDimensions(Buffer.from(dataOf(b), "base64")) ?? { width: 0, height: 0 }

/** The last scale in the text maps the corner of the picture on the wire to the last point. */
function expectTrueScale(messages: readonly Message[], points: Dimensions = POINTS): void {
  const scale = Number(
    [...textOf(messages).matchAll(/multiply each pixel position by (\d+(?:\.\d+)?)/g)].at(-1)?.[1],
  )
  const { width, height } = sizeOf(imagesOf(messages)[0])
  expect(Math.abs(width * scale - points.width)).toBeLessThan(1)
  expect(Math.abs(height * scale - points.height)).toBeLessThan(1)
}

type Check = (messages: readonly Message[]) => Error | undefined

async function session(
  messages: Message[],
  target: { model: string; providerId: string },
  check: Check = () => undefined,
) {
  const seen: Message[][] = []
  const warnings: string[] = []
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    seen.push(opts.messages)
    // The mark stays in core: no provider plugin gets it.
    expect(JSON.stringify(opts.messages.map(messageToCanonical))).not.toMatch(
      /pointSize|scaleProved/,
    )
    const err = check(opts.messages)
    if (err) throw err
    yield "done"
    return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
  }
  const core = await buildTestCore({
    auth: AUTH,
    ...target,
    initialMessages: messages,
    sendFn,
    diagnostics: createDiagnostics({
      emit: (e) => {
        if (e.source.startsWith("media.")) warnings.push(e.message)
      },
    }),
  })
  const run = async (opts?: Parameters<typeof core.run>[1]): Promise<void> => {
    const gen = core.run("go", opts)
    while (!(await gen.next()).done) {
      // Drain the stream.
    }
  }
  return { core, run, seen, warnings }
}

const sideLimit =
  (max: number): Check =>
  (messages) =>
    imagesOf(messages).some((b) => Math.max(sizeOf(b).width, sizeOf(b).height) > max)
      ? new Error(
          `Provider API 400: {"type":"error","error":{"type":"invalid_request_error","message":"messages.4.content.0.image.source: At least one of the image dimensions exceed max allowed size: ${max} pixels","details":{"error_code":"image_dimensions_too_large","max_side_length_pixels":${max}}}}`,
        )
      : undefined

const A = { model: "high", providerId: "a" }
const B = { model: "standard", providerId: "b" }

describe.skipIf(!textFixturesPresent() || !canTransformImages())("the scale of a picture", () => {
  it("a learned side limit: the last text has the scale of the picture on the wire", async () => {
    register("high", "a", { seen: HIGH })
    const result = await shoot(A)
    expectTrueScale([{ role: "user", content: [result] }])
    const t = await session(historyOf(result), A, sideLimit(2000))
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(sizeOf(imagesOf(t.seen[1])[0]).width).toBe(2000)
    expectTrueScale(t.seen[1])
    expect(textOf(t.seen[1])).toContain(
      "Image resized for this model to 2000x1299 px. To get points, multiply each pixel position by 0.756. Pixel positions and points start at the top left corner of this image. Use this number for the image before this text, not the one above.",
    )
    expect(textOf(t.seen[1])).not.toContain("factor")
    expect(partsOf(t.core.messages)).toEqual(result.content as ContentBlock[])
  })

  it("a learned byte limit: the last text has the scale of the picture on the wire", async () => {
    register("high", "a", { seen: HIGH })
    const max = 200_000
    const points = { width: 700, height: 350 }
    const result = await shoot(A, png({ width: 1400, height: 700 }, 8), points)
    const t = await session(historyOf(result), A, (m) =>
      imagesOf(m).some((b) => dataOf(b).length > max)
        ? new Error(`Provider API 400: image exceeds the maximum of ${max} bytes`)
        : undefined,
    )
    await t.run()
    expect(t.seen.length).toBe(2)
    expect(dataOf(imagesOf(t.seen[1])[0]).length).toBeLessThanOrEqual(max)
    expectTrueScale(t.seen[1], points)
  })

  it("a learned limit of a model with no seen fact: the scale is not proved", async () => {
    register("high", "a", {})
    const result = await shoot(A)
    const t = await session(historyOf(result), A, sideLimit(1000))
    await t.run()
    expect(sizeOf(imagesOf(t.seen[1])[0]).width).toBe(1000)
    expectTrueScale(t.seen[1])
    expect(textOf(t.seen[1])).toContain(
      " (can be wrong for this model: check the first click). Pixel positions and points start at the top left corner of this image. Use this number",
    )
  })

  it("a switch from 2576 to 1568 and back", async () => {
    register("high", "a", { seen: HIGH })
    register("standard", "b", { seen: STANDARD })
    const result = await shoot(A)
    const t = await session(historyOf(result), A)
    await t.run()
    expect(partsOf(t.seen[0])).toEqual(result.content as ContentBlock[])
    t.core.switchTarget({ ...B, auth: AUTH })
    await t.run()
    const small = sizeOf(imagesOf(t.seen[1])[0])
    expect(Math.ceil(small.width / 28) * Math.ceil(small.height / 28)).toBeLessThanOrEqual(1568)
    expect(small.width).toBeLessThanOrEqual(1568)
    expectTrueScale(t.seen[1])
    t.core.switchTarget({ ...A, auth: AUTH })
    await t.run()
    expect(partsOf(t.seen[2])).toEqual(result.content as ContentBlock[])
  })

  it("an answered preflight issue keeps the marks in the history", async () => {
    register("high", "a", { seen: HIGH })
    register("standard", "b", { seen: STANDARD })
    const result = await shoot(A)
    const plain = await session(historyOf(result), B)
    await plain.run()

    // The same provider with one issue. The answer changes nothing in the request.
    let issues = 1
    const asked: CanonicalRequest[] = []
    registerProvider({
      id: "b",
      displayName: "b",
      surfaces: ["test"],
      validate: () => ({ ok: true, errors: [] }),
      run: () => {
        throw new Error("not used in this test")
      },
      mediaLimits: () => ({ ...defaultMediaLimits(), seen: STANDARD }),
      preflight: (request) => {
        asked.push(request)
        if (issues-- <= 0) return []
        const options = [{ id: "go", label: "Go" }]
        return [{ code: "c", title: "t", detail: "d", options }]
      },
      applyResolution: (request) => ({ kind: "modify-request", request }),
    })
    const t = await session(historyOf(result), B)
    await t.run({ askUser: async () => "go" })
    expect(issues).toBe(0)
    // Also a provider that sends the request of the hook sends no mark. The test
    // `plugin-api/src/llm/tool-image-wire.test.ts` does this with real bodies.
    const body = (request: CanonicalRequest) =>
      request.messages.map((m) => m.content.map(stringifyWireBlock))
    const [first] = asked
    if (!first) throw new Error("no preflight")
    expect(JSON.stringify(first.messages)).toContain("scaleProved")
    expect(JSON.stringify(body(first))).not.toMatch(/pointSize|scaleProved/)
    const sent = (messages: readonly Message[]) =>
      JSON.stringify(body({ modelId: "standard", messages: messages.map(messageToCanonical) }))
    expect(sent(t.seen[0] ?? [])).toBe(sent(plain.seen[0] ?? []))
    expect(sent(t.seen[0] ?? [])).not.toMatch(/pointSize|scaleProved/)
    expectTrueScale(t.seen[0])
    expect(partsOf(t.seen[0])).toEqual(partsOf(plain.seen[0]))
    expect(partsOf(t.core.messages)).toEqual(result.content as ContentBlock[])
    t.core.switchTarget({ ...A, auth: AUTH })
    await t.run()
    expect(partsOf(t.seen[1])).toEqual(result.content as ContentBlock[])
  })

  it("a switch to a model with no seen fact: the text says that the scale can be wrong", async () => {
    register("high", "a", { seen: HIGH })
    register("unknown", "c", {})
    const C = { model: "unknown", providerId: "c" }
    const doubt = "(can be wrong for this model: check the first click)"
    const large = await shoot(A)
    const t = await session(historyOf(large), C)
    await t.run()
    const size = sizeOf(imagesOf(t.seen[0])[0])
    expect(Math.ceil(size.width / 28) * Math.ceil(size.height / 28)).toBeLessThanOrEqual(1568)
    expectTrueScale(t.seen[0])
    expect(textOf(t.seen[0]).split(doubt).length).toBe(2)

    // Inside the general size: the same picture, and one text.
    const points = { width: 400, height: 300 }
    const small = await shoot(A, png({ width: 800, height: 600 }), points)
    const s = await session(historyOf(small), C)
    await s.run()
    expect(dataOf(imagesOf(s.seen[0])[0])).toBe(dataOf(imagesOf(historyOf(small))[0]))
    expectTrueScale(s.seen[0], points)
    expect(textOf(s.seen[0])).toContain(
      `Image not resized for this model. To get points, multiply each pixel position by 0.5 ${doubt}. Pixel positions and points start at the top left corner of this image.`,
    )
    expect(textOf(s.seen[0]).split(doubt).length).toBe(2)
    expect(s.warnings).toEqual([])
    s.core.switchTarget({ ...A, auth: AUTH })
    await s.run()
    expect(partsOf(s.seen[1])).toEqual(small.content as ContentBlock[])

    // A picture that this model took has the words in its line already.
    const own = await shoot(C)
    const o = await session(historyOf(own), C)
    await o.run()
    expect(partsOf(o.seen[0])).toEqual(own.content as ContentBlock[])
    expect(textOf(o.seen[0]).split(doubt).length).toBe(2)
  })

  it("21 pictures at the seen size: no change and no text", async () => {
    register("high", "a", { ...MANY, seen: HIGH })
    const size = { width: 2576, height: 1449 }
    // These pictures cannot be decoded: a new encode would change them.
    const one = await shoot(A, broken(size), { width: 1288, height: 724.5 })
    const picture = imagesOf([{ role: "user", content: [one] }])[0]
    expect(picture.pointSize).toEqual({ width: 1288, height: 724.5 })
    const content = Array.from({ length: 21 }, () => ({ ...picture }))
    const t = await session(historyOf({ ...one, content }), A)
    await t.run()
    expect(partsOf(t.seen[0])).toEqual(content)
    expect(t.warnings).toEqual([])
  })

  it("a picture that core cannot encode: no scale, and not the old one", async () => {
    register("high", "a", { seen: HIGH })
    register("standard", "b", { seen: STANDARD })
    const size = { width: 2576, height: 1449 }
    const result = await shoot(A, broken(size), { width: 1288, height: 724.5 })
    const t = await session(historyOf(result), B)
    await t.run()
    expect(sizeOf(imagesOf(t.seen[0])[0])).toEqual(size)
    expect(textOf(t.seen[0])).toContain(
      "No scale for this model: do not calculate click positions from the image before this text. Do not use the number above.",
    )
    expect(t.warnings).toEqual([])
  })

  it("a picture that is not sent: the number above it does not count", async () => {
    register("high", "a", { seen: HIGH })
    const result = await shoot(A, png({ width: 800, height: 600 }), { width: 400, height: 300 })
    const parts = result.content as ContentBlock[]
    const plain = parts.map((b): ContentBlock => {
      if (b.type !== "image") return b
      const { pointSize: _size, scaleProved: _proved, ...rest } = b
      return rest
    })
    const omitted = "image not sent: it is over an image limit of this model"
    for (const [content, text] of [
      [parts, `${omitted}. Do not use the number above.`],
      [plain, omitted],
    ] as const) {
      const t = await session(historyOf({ ...result, content: [...content] }), A, (m) =>
        imagesOf(m).length > 0
          ? new Error("Provider API 400: image exceeds the maximum of 10 bytes")
          : undefined,
      )
      await t.run()
      const last = partsOf(t.seen.at(-1) ?? [])
      expect(last.at(-1)).toEqual({ type: "text", text })
    }
  })

  it("a picture with no mark: as before", async () => {
    register("standard", "b", { seen: STANDARD })
    const data = Buffer.from(png(PIXELS)).toString("base64")
    const plain: ImageBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    }
    const result = { ...TOOL_RESULT, content: [plain] }
    const same = await session(historyOf(result), B)
    await same.run()
    expect(partsOf(same.seen[0])).toEqual([plain])
    const learned = await session(historyOf(result), B, sideLimit(2000))
    await learned.run()
    expect(textOf(learned.seen[1])).toBe(
      "\nImage resized for this request: 3024x1964 to 2000x1299 px, factor 0.6614. Other text about this image uses the size 3024x1964.",
    )
  })

  it("two providers with one model id: the gate uses the limits of the provider", async () => {
    register("same", "a", { seen: HIGH })
    register("same", "b", { seen: STANDARD })
    for (const [providerId, { maxSide }] of [
      ["a", HIGH],
      ["b", STANDARD],
    ] as const) {
      const target = { model: "same", providerId }
      const result = await shoot(target, png({ width: 3000, height: 600 }), {
        width: 1500,
        height: 300,
      })
      const messages: Message[] = [{ role: "user", content: [result] }]
      expect(sizeOf(imagesOf(messages)[0]).width).toBe(maxSide)
      expectTrueScale(messages, { width: 1500, height: 300 })
      // The guard uses the same limits, so the request does not change.
      const t = await session(historyOf(result), target)
      await t.run()
      expect(partsOf(t.seen[0])).toEqual(result.content as ContentBlock[])
    }
  })

  it("a resumed session: the mark is in the log, and the scale is true again", async () => {
    register("high", "a", { seen: HIGH })
    register("standard", "b", { seen: STANDARD })
    mkdirSync(ROOT, { recursive: true })
    const sid = "scale"
    const store = SessionStore.open({
      sid,
      dir: ROOT,
      model: A.model,
      cwd: ROOT,
      systemHash: "h",
      toolsHash: "h",
      agentVersion: "test",
    })
    store.appendUser("look")
    store.appendAssistant([TOOL], "tool_use")
    const live = await shoot(A, undefined, undefined, store)
    store.appendAssistant([{ type: "text", text: "seen" }], "end_turn")

    const before = await session(historyOf(live), B)
    await before.run()
    const after = await session(loadSession(sid, ROOT).messages, B)
    await after.run()
    expectTrueScale(after.seen[0])
    expect(partsOf(after.seen[0])).toEqual(partsOf(before.seen[0]))

    // The log keeps the proof too: a model with no seen fact gets the same text.
    register("unknown", "c", {})
    const C = { model: "unknown", providerId: "c" }
    const fresh = await session(historyOf(live), C)
    await fresh.run()
    const resumed = await session(loadSession(sid, ROOT).messages, C)
    await resumed.run()
    expect(textOf(resumed.seen[0])).toContain("(can be wrong for this model")
    expect(partsOf(resumed.seen[0])).toEqual(partsOf(fresh.seen[0]))

    // A log with no mark, or with a bad one: as a picture with no mark.
    const log = readFileSync(store.path, "utf-8")
    const mark = `"pointSize":${JSON.stringify(POINTS)}`
    expect(log.split(mark).length).toBe(2)
    for (const other of ['"x":1', '"pointSize":{"width":0,"height":"9"}', '"pointSize":null']) {
      const old = await session(loadSessionFromText(log.replace(mark, other)).messages, B)
      await old.run()
      expect(dataOf(imagesOf(old.seen[0])[0])).toBe(dataOf(imagesOf(historyOf(live))[0]))
      expect(textOf(old.seen[0])).toBe(textOf(historyOf(live)))
    }
  })
})

const TOOL_RESULT = { type: "tool_result" as const, tool_use_id: TOOL.id }
