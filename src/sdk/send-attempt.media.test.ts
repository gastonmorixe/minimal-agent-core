import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { ImageGuard } from "../media/image-guard.ts"
import { canTransformImages } from "../media/transform.ts"

import { createCacheSendState } from "./cache-send-policy.ts"
import type { AgentEvent } from "./events.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"

const REAL_MEDIA_400 =
  "messages: This text route does not support image input. Remove images from all messages or set x-compute-cheap-require-media to false to ignore them."

const history: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }]

/** A fake transport: the first `fail` sends throw, then a text response. */
function fakeSend(fail: Array<unknown>) {
  const seen: SendOptions[] = []
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    seen.push(opts)
    const err = fail.shift()
    if (err !== undefined) throw err
    yield "done"
    return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
  }
  return { seen, sendFn }
}

function deps(
  sendFn: SendAttemptDeps["sendFn"],
  events: AgentEvent[],
  stripMedia: (() => number) | undefined,
): SendAttemptDeps {
  return {
    runOutputSchema: undefined,
    outputSchema: undefined,
    strict: new RunOutputStrict(false),
    model: "text-model",
    providerId: "test-provider",
    messages: history,
    diagnostics: createDiagnostics({ emit: () => {} }),
    credentialName: undefined,
    networkClient: undefined,
    effort: undefined,
    runTemp: emptyRunTemperature(),
    speed: "normal",
    serviceTier: undefined,
    thinkingDisplay: undefined,
    defaultStatusPort: undefined,
    defaultPluginEvents: undefined,
    cacheTtl: "5m",
    ...(stripMedia ? { stripMedia } : {}),
    auth: { kind: "api-key", token: "x" } as unknown as AuthResult,
    sendFn,
    emit: (e) => events.push(e),
  }
}

async function drain(gen: AsyncGenerator<string, unknown>): Promise<unknown> {
  while (true) {
    const r = await gen.next()
    if (r.done) return r.value
  }
}

describe("sendAttemptInto media-reject recovery", () => {
  it("strips once, emits one media_stripped notice, resends once and returns the response", async () => {
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error(REAL_MEDIA_400)])
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const result = (await drain(
      sendAttemptInto(deps(sendFn, events, stripMedia), { sendOpts: {} }, 1),
    )) as { kind: string }
    expect(result.kind).toBe("response")
    expect(calls).toBe(1)
    expect(seen.length).toBe(2)
    const notices = events.filter((e) => e.type === "notice")
    expect(notices.length).toBe(1)
    const notice = notices[0] as { type: "notice"; notice: Record<string, unknown> }
    expect(notice.notice).toMatchObject({
      kind: "media_stripped",
      severity: "warn",
      model: "text-model",
      count: 1,
    })
  })

  it("a second media 400 after the strip (stripMedia returns 0) falls through to the error", async () => {
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error(REAL_MEDIA_400), new Error(REAL_MEDIA_400)])
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 0
    }
    const result = (await drain(
      sendAttemptInto(deps(sendFn, events, stripMedia), { sendOpts: {} }, 1),
    )) as { kind: string }
    expect(result.kind).toBe("error")
    expect(calls).toBe(1)
    expect(seen.length).toBe(1)
    expect(events.filter((e) => e.type === "notice").length).toBe(0)
  })

  it("a failure that is not a media rejection does not call stripMedia", async () => {
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error("Provider API 400: invalid request")])
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const result = (await drain(
      sendAttemptInto(deps(sendFn, events, stripMedia), { sendOpts: {} }, 1),
    )) as { kind: string }
    expect(result.kind).toBe("error")
    expect(calls).toBe(0)
    expect(seen.length).toBe(1)
  })
})

const THINKING_400 =
  "Provider API 400: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified."

function keepModel(id: string): ModelEntry {
  const base = defaultCapabilities()
  return {
    id,
    providerId: "test-provider",
    surfaceId: "messages-shape",
    displayName: id,
    capabilities: {
      ...base,
      caching: { ...base.caching, explicit: true },
      priorThinking: "keep-all",
      thinkingHistoryKeep: true,
    },
    pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
  } as ModelEntry
}

const hasThinking = (m: Message) =>
  typeof m.content !== "string" && m.content.some((b) => b.type === "thinking")

describe("sendAttemptInto media-reject after a thinking 400", () => {
  afterEach(() => clearModelRegistry())

  it("recomputes keep: the media resend has strip mode (keep false)", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error(THINKING_400), new Error(REAL_MEDIA_400)])
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t0", signature: "sig-t0" },
          { type: "text", text: "a" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "again" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t1", signature: "sig-t1" },
          { type: "text", text: "b" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "and again" }] },
    ] as Message[]
    const state = createCacheSendState({ thinkingHistory: "keep" })
    const d = {
      ...deps(sendFn, events, () => 1),
      model: "keep-msg",
      messages,
      cacheSend: state,
    }
    const result = (await drain(sendAttemptInto(d, { sendOpts: {} }, 1))) as { kind: string }
    expect(result.kind).toBe("response")
    expect(seen.length).toBe(3)
    expect(hasThinking(seen[0].messages[1])).toBe(true)
    expect(hasThinking(seen[1].messages[1])).toBe(false)
    expect(hasThinking(seen[2].messages[1])).toBe(false)
  })
})

/** The thinking policy of one request, read from the history it carried. */
const policyOf = (o: SendOptions): "keep" | "strip" | "strip_all" => {
  const older = hasThinking(o.messages[1])
  const last = hasThinking(o.messages[3])
  if (older && last) return "keep"
  if (last) return "strip"
  return "strip_all"
}

function keepHistory(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t0", signature: "sig-t0" },
        { type: "text", text: "a" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "again" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t1", signature: "sig-t1" },
        { type: "text", text: "b" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "and again" }] },
  ] as Message[]
}

function ladderDeps(
  sendFn: SendAttemptDeps["sendFn"],
  events: AgentEvent[],
  stripMedia: () => number,
  extra: Partial<SendAttemptDeps> = {},
): SendAttemptDeps {
  return {
    ...deps(sendFn, events, stripMedia),
    model: "keep-msg",
    messages: keepHistory(),
    cacheSend: createCacheSendState({ thinkingHistory: "keep" }),
    ...extra,
  }
}

describe("sendAttemptInto media step inside the thinking ladder", () => {
  afterEach(() => clearModelRegistry())

  it("thinking, thinking, media, success: 4 sends at most", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([
      new Error(THINKING_400),
      new Error(THINKING_400),
      new Error(REAL_MEDIA_400),
    ])
    const result = (await drain(
      sendAttemptInto(
        ladderDeps(sendFn, events, () => 1),
        { sendOpts: {} },
        1,
      ),
    )) as { kind: string }
    expect(result.kind).toBe("response")
    expect(seen.length).toBe(4)
    expect(policyOf(seen[0])).toBe("keep")
    expect(policyOf(seen[1])).toBe("strip")
    expect(policyOf(seen[2])).toBe("strip_all")
    expect(policyOf(seen[3])).toBe("strip_all")
    expect(events.filter((e) => e.type === "notice").length).toBe(1)
  })

  it("media, thinking, thinking, success: 4 sends, the policy stays the ladder step", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([
      new Error(REAL_MEDIA_400),
      new Error(THINKING_400),
      new Error(THINKING_400),
    ])
    const result = (await drain(
      sendAttemptInto(
        ladderDeps(sendFn, events, () => 1),
        { sendOpts: {} },
        1,
      ),
    )) as { kind: string }
    expect(result.kind).toBe("response")
    expect(seen.length).toBe(4)
    expect(policyOf(seen[0])).toBe("keep")
    expect(policyOf(seen[1])).toBe("keep")
    expect(policyOf(seen[2])).toBe("strip")
    expect(policyOf(seen[3])).toBe("strip_all")
  })

  it("media, media: 2 sends, then the error, one notice", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error(REAL_MEDIA_400), new Error(REAL_MEDIA_400)])
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const result = (await drain(
      sendAttemptInto(ladderDeps(sendFn, events, stripMedia), { sendOpts: {} }, 1),
    )) as { kind: string }
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(2)
    expect(calls).toBe(1)
    expect(events.filter((e) => e.type === "notice").length).toBe(1)
  })

  it("abort during the first send: 1 send, no strip, no notice", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const controller = new AbortController()
    const seen: SendOptions[] = []
    const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
      seen.push(opts)
      controller.abort()
      throw new Error(REAL_MEDIA_400)
    }
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const d = ladderDeps(sendFn, events, stripMedia)
    const result = (await drain(
      sendAttemptInto(d, { sendOpts: {}, signal: controller.signal }, 1),
    )) as { kind: string }
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(1)
    expect(calls).toBe(0)
    expect(events.filter((e) => e.type === "notice").length).toBe(0)
  })

  it("targetChanged true: 1 send, no strip, no notice", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const { seen, sendFn } = fakeSend([new Error(REAL_MEDIA_400)])
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const d = ladderDeps(sendFn, events, stripMedia, { targetChanged: () => true })
    const result = (await drain(sendAttemptInto(d, { sendOpts: {} }, 1))) as { kind: string }
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(1)
    expect(calls).toBe(0)
    expect(events.filter((e) => e.type === "notice").length).toBe(0)
  })

  it("yielded true with a media error: no strip and no resend", async () => {
    registerModel(keepModel("keep-msg"))
    const events: AgentEvent[] = []
    const seen: SendOptions[] = []
    const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
      seen.push(opts)
      yield "part"
      throw new Error(REAL_MEDIA_400)
    }
    let calls = 0
    const stripMedia = () => {
      calls += 1
      return 1
    }
    const d = ladderDeps(sendFn, events, stripMedia)
    const result = (await drain(sendAttemptInto(d, { sendOpts: {} }, 1))) as { kind: string }
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(1)
    expect(calls).toBe(0)
    expect(events.filter((e) => e.type === "notice").length).toBe(0)
  })
})

describe("sendAttemptInto image steps inside the thinking ladder", () => {
  afterEach(() => clearModelRegistry())

  const SIDE_400 = "Provider API 400: image dimensions exceed the maximum of 3000 pixels"

  /** The ladder history with one real 3600x2338 image at its end. */
  async function imageDeps(sendFn: SendAttemptDeps["sendFn"], events: AgentEvent[]) {
    interface TestImage {
      resize(w: number, h: number, o: { fit: "fill" }): TestImage
      jpeg(): TestImage
      bytes(): Promise<Uint8Array>
    }
    const Image = (Bun as unknown as { Image: new (b: Uint8Array) => TestImage }).Image
    const seed =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    const bytes = await new Image(Buffer.from(seed, "base64"))
      .resize(3600, 2338, { fit: "fill" })
      .jpeg()
      .bytes()
    const data = Buffer.from(bytes).toString("base64")
    const messages = keepHistory()
    messages[4] = {
      role: "user",
      content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }],
    }
    return ladderDeps(sendFn, events, () => 0, {
      messages,
      images: new ImageGuard({ warn: () => {} }),
    })
  }
  const hasImage = (o: SendOptions) => JSON.stringify(o.messages).includes('"type":"image"')

  it.skipIf(!canTransformImages())(
    "thinking and image errors in turn: 6 sends at most, each one different",
    async () => {
      registerModel(keepModel("keep-msg"))
      const order = [SIDE_400, THINKING_400, SIDE_400, THINKING_400, SIDE_400]
      const { seen, sendFn } = fakeSend(order.map((text) => new Error(text)))
      const d = await imageDeps(sendFn, [])
      const result = (await drain(sendAttemptInto(d, { sendOpts: {} }, 1))) as { kind: string }
      expect(result.kind).toBe("response")
      expect(seen.length).toBe(6)
      expect(new Set(seen.map((o) => JSON.stringify(o.messages))).size).toBe(6)
      expect(seen.map(policyOf)).toEqual([
        "keep",
        "keep",
        "strip",
        "strip",
        "strip_all",
        "strip_all",
      ])
      expect(seen.map(hasImage)).toEqual([true, true, true, true, true, false])
    },
  )

  it.skipIf(!canTransformImages())("the errors never end: the sends stop at 6", async () => {
    registerModel(keepModel("keep-msg"))
    const order = [SIDE_400, SIDE_400, SIDE_400, THINKING_400, THINKING_400]
    const { seen, sendFn } = fakeSend(
      [...order, ...Array<string>(10).fill(SIDE_400)].map((text) => new Error(text)),
    )
    const d = await imageDeps(sendFn, [])
    const result = (await drain(sendAttemptInto(d, { sendOpts: {} }, 1))) as { kind: string }
    expect(result.kind).toBe("error")
    expect(seen.length).toBe(6)
  })
})
