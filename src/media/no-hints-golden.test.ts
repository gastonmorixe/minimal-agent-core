/**
 * Golden test: an image with no hints goes to the model with the same bytes
 * and the same text as before the media hints (2026-12-25). The values in
 * `tool-image-golden.json` come from commit 14134987, the last one with no
 * hints. Do not record them again to make this test pass. The request
 * bodies with these blocks are in `plugin-api/src/llm/tool-image-wire.test.ts`.
 *
 * @module media/no-hints-golden.test
 */

import { createHash } from "node:crypto"

import { describe, expect, it } from "bun:test"

import golden from "../../plugin-api/src/llm/__fixtures__/tool-image-golden.json"
import images from "../../plugin-api/src/llm/__fixtures__/tool-image-sources.json"
import type { CanonicalBlock } from "../llm/canonical-messages.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { defaultMediaLimits } from "./default-limits.ts"
import { decideReadFile, type ReadFileMediaContext } from "./read-file.ts"
import { createMediaRegistry } from "./registry.ts"
import { resolveMediaTurn } from "./resolve.ts"
import { formatMediaToken } from "./token.ts"
import { processToolAttachments } from "./tool-attachment.ts"

type Format = keyof typeof images
const FORMATS = Object.keys(images) as Format[]

const sha = (s: string): string => createHash("sha256").update(s).digest("hex")
const bytesOf = (f: Format): Uint8Array => new Uint8Array(Buffer.from(images[f], "base64"))

const MEDIA: ReadFileMediaContext = {
  modalities: { image: true, audio: false, pdf: true, video: false },
  limits: defaultMediaLimits(),
  modelId: "test-model",
}

/** The blocks of a user turn that names the image. */
async function userBlocks(format: Format): Promise<CanonicalBlock[]> {
  const registry = createMediaRegistry()
  const item = await registry.registerBytes(bytesOf(format))
  const r = await resolveMediaTurn({
    text: `look ${formatMediaToken(item)}`,
    registry,
    limits: MEDIA.limits,
    modalities: MEDIA.modalities,
  })
  return r.content
}

/** The hash of the blocks of the image, and its text. */
async function measure(format: Format): Promise<Record<string, unknown>> {
  const text = fixtureSyntheticTextResolver()
  const tool = await processToolAttachments({
    attachments: [{ bytes: bytesOf(format), mimeType: `image/${format}`, label: "shot" }],
    toolName: "Shot",
    toolUseId: "toolu_1",
    store: null,
    media: MEDIA,
    text,
    sb: { render: () => "" },
  })
  const read = await decideReadFile(bytesOf(format), MEDIA, text)
  if (read.kind !== "image") throw new Error("the image was not accepted")
  const user = await userBlocks(format)
  const lines = tool.textLines.join("\n")
  return {
    toolBlock: sha(JSON.stringify(tool.media)),
    toolText: lines,
    readBlock: sha(JSON.stringify(read.block)),
    readText: read.summary,
    user: sha(JSON.stringify(user)),
  }
}

describe.skipIf(!textFixturesPresent())("an image with no hints", () => {
  for (const format of FORMATS) {
    it(`${format}: the same bytes and text as before the hints`, async () => {
      expect(golden[format]).toMatchObject(await measure(format))
    })
  }

  // No hash here: a Bun update can change the encoder.
  it("an image over the byte limit: the fitter gets only the byte limit, as before", async () => {
    const calls: unknown[] = []
    const fit: ReadFileMediaContext["fit"] = async (_bytes, opts) => {
      calls.push(opts)
      return null
    }
    const limits = { ...MEDIA.limits, maxBytesPerItem: 16 }
    const d = await decideReadFile(bytesOf("png"), { ...MEDIA, limits, fit })
    expect(d.kind).toBe("rejected")
    expect(calls).toEqual([{ maxEncodedBytes: 16 }])
  })
})
