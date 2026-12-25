/**
 * What the model reads about a picture that the provider refused, end to end
 * through `AgentCore` with a fake transport: a plugin tool gives a picture, the
 * provider answers 400, and the harness sends the turn again with no picture.
 * No text may then say that the model saw the picture.
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerModel,
  registerProvider,
} from "../llm/model-registry.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import type { MediaLimits } from "../media/limits.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { textCoreDeps, textFixturesPresent } from "../test-utils/text-fixture-providers.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const REFUSAL = "This text route does not support image input"

/** A PNG header of 10x10 px. */
function png(): Uint8Array {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0)
  b[19] = 10
  b[23] = 10
  return b
}

/** A loader with one tool, `Shot`, that gives a picture. */
function shotLoader(): PluginLoader {
  return {
    hasTool: (name: string) => name === "Shot",
    getExtraTools: () => [
      { name: "Shot", description: "shot", input_schema: { type: "object", properties: {} } },
    ],
    dispatch: async () => ({
      kind: "tool_result",
      content: "Screenshot taken.",
      attachments: [{ bytes: png(), mimeType: "image/png" }],
    }),
  } as unknown as PluginLoader
}

/** Each text that the model reads, also in tool results, and the number of pictures. */
function readBy(messages: readonly Message[]): { text: string; pictures: number } {
  const lines: string[] = []
  let pictures = 0
  const walk = (content: string | readonly ContentBlock[]): void => {
    if (typeof content === "string") {
      lines.push(content)
      return
    }
    for (const b of content) {
      if (b.type === "text") lines.push(b.text)
      else if (b.type === "image") pictures++
      else if (b.type === "tool_result") walk(b.content)
    }
  }
  for (const m of messages) walk(m.content)
  return { text: lines.join("\n"), pictures }
}

function register(caching: boolean, limits?: Partial<MediaLimits>): void {
  const base = defaultCapabilities()
  registerModel({
    id: "route-model",
    providerId: "route",
    surfaceId: "test",
    displayName: "route-model",
    capabilities: {
      ...base,
      caching: { ...base.caching, explicit: caching },
      modalities: { ...base.modalities, image: true },
    },
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
  registerProvider({
    id: "route",
    displayName: "route",
    surfaces: ["test"],
    validate: () => ({ ok: true, errors: [] }),
    run: () => {
      throw new Error("not used in this test")
    },
    ...(limits ? { mediaLimits: () => ({ ...defaultMediaLimits(), ...limits }) } : {}),
  })
}

/** Runs two turns. The first one calls `Shot`. Gives what each request held. */
async function requests(refusal: () => Error) {
  const seen: ReturnType<typeof readBy>[] = []
  let called = false
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    const now = readBy(opts.messages)
    seen.push(now)
    if (now.pictures > 0) throw refusal()
    if (!called) {
      called = true
      return {
        blocks: [{ type: "tool_use", id: "t0", name: "Shot", input: {} }],
        text: "",
        stopReason: "tool_use",
      }
    }
    yield "ok"
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const core = await buildTestCore({
    ...textCoreDeps(),
    auth: AUTH,
    model: "route-model",
    providerId: "route",
    loader: shotLoader(),
    sendFn,
  })
  for (const prompt of ["take a screenshot", "continue"]) {
    const gen = core.run(prompt)
    while (!(await gen.next()).done) {
      // Drain the stream.
    }
  }
  return seen
}

const count = (text: string, re: RegExp): number => [...text.matchAll(re)].length

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
})

describe.skipIf(!textFixturesPresent())("the text about a refused picture", () => {
  const cases = [
    {
      name: "a provider with no declared picture limit",
      setup: () => register(false),
      refusal: () => new Error(`Provider API 400: ${REFUSAL}`),
    },
    {
      name: "a provider with cache marks, a many-image limit and a JSON error body",
      setup: () => register(true, { manyImages: { threshold: 20, maxDimension: 3000 } }),
      refusal: () =>
        Object.assign(
          new Error(
            `Provider API 400: {"type":"error","error":{"type":"invalid_request_error","message":"${REFUSAL}"}}`,
          ),
          { status: 400 },
        ),
    },
  ]
  for (const c of cases) {
    it(`${c.name}: the model reads one time that it cannot see the picture`, async () => {
      c.setup()
      const seen = await requests(c.refusal)
      // The tool call, the refused send, the send with no picture, the next turn.
      expect(seen.map((r) => r.pictures)).toEqual([0, 1, 0, 0])
      for (const { text } of seen.slice(2)) {
        expect(text).toContain("Screenshot taken.")
        expect(text).not.toMatch(/\bshown\b/i)
        expect(count(text, /\bnot sent\b/g)).toBe(1)
        expect(count(text, /\byou cannot see this image\b/gi)).toBe(1)
      }
    })
  }
})
