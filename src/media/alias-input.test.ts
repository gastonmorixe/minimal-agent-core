import { afterEach, expect, test } from "bun:test"

import { defaultCapabilities } from "../llm/capabilities.ts"
import { clearModelRegistry, registerModel } from "../llm/model-registry.ts"

import { resolveModelMediaContext } from "./tool-context.ts"

afterEach(() => {
  clearModelRegistry()
})

test("an alias keeps its provider's media capabilities when another provider shares the id", () => {
  const id = "shared-media-model"
  const capabilities = defaultCapabilities()
  const base = {
    id,
    surfaceId: "test",
    displayName: id,
    capabilities,
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  }
  registerModel({
    ...base,
    providerId: "vision",
    aliases: ["vision-short"],
    capabilities: { ...capabilities, modalities: { ...capabilities.modalities, image: true } },
  })
  const vision = resolveModelMediaContext(id)
  expect(vision?.modalities.image).toBe(true)
  registerModel({ ...base, providerId: "text-only" })
  expect(resolveModelMediaContext(id)?.modalities.image).toBe(false)
  expect(resolveModelMediaContext("vision-short")).toEqual(vision)
})
