import { afterEach, describe, expect, it } from "bun:test"

import { defaultMediaLimits } from "../media/default-limits.ts"

import { defaultCapabilities } from "./capabilities.ts"
import { buildModelInfoSnapshot } from "./model-info.ts"
import {
  clearModelRegistry,
  clearProviderRegistry,
  type ModelEntry,
  registerModel,
  registerProvider,
} from "./model-registry.ts"

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
})

function registerVisionModel(over: Partial<ModelEntry> = {}): void {
  registerModel({
    id: "test-vision",
    providerId: "testprov",
    surfaceId: "test-surface-a",
    displayName: "Test Vision",
    knowledgeCutoff: "2025-01",
    capabilities: {
      ...defaultCapabilities(),
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      modalities: { image: true, audio: false, pdf: true, video: false },
      effort: { levels: ["low", "high"], default: "high" },
    },
    pricing: {
      inputUSD: 3,
      outputUSD: 15,
      cacheWriteUSD: 3.75,
      cacheReadUSD: 0.3,
      webSearchPerCallUSD: 0,
    },
    ...over,
  })
}

describe("buildModelInfoSnapshot", () => {
  it("maps a registered vision model's capabilities", () => {
    registerVisionModel()
    const s = buildModelInfoSnapshot("test-vision")
    expect(s.resolved).toBe(true)
    expect(s.providerId).toBe("testprov")
    expect(s.modalities).toEqual({ image: true, audio: false, pdf: true, video: false })
    expect(s.acceptedInput.images).toEqual(["jpeg", "png", "gif", "webp"])
    expect(s.acceptedInput.documents).toEqual(["pdf", "txt"])
    expect(s.contextWindow).toBe(200_000)
    expect(s.effort).toEqual({ levels: ["low", "high"], default: "high" })
    expect(s.pricing.inputPerMTok).toBe(3)
  })

  it("omits acceptedInput entries for modalities the model lacks", () => {
    registerModel({
      id: "text-only",
      providerId: "testprov",
      surfaceId: "test-surface-b",
      displayName: "Text Only",
      capabilities: { ...defaultCapabilities() }, // all modalities false
      pricing: {
        inputUSD: 1,
        outputUSD: 2,
        cacheWriteUSD: 0,
        cacheReadUSD: 0,
        webSearchPerCallUSD: 0,
      },
    })
    const s = buildModelInfoSnapshot("text-only")
    expect(s.modalities.image).toBe(false)
    expect(s.acceptedInput.images).toBeUndefined()
    expect(s.acceptedInput.documents).toBeUndefined()
  })

  it("resolves aliases to the canonical entry", () => {
    registerVisionModel({ aliases: ["tv-alias"] })
    expect(buildModelInfoSnapshot("tv-alias").modelId).toBe("test-vision")
  })

  it("imageSeen is the fact of the current model, and absent when there is none", () => {
    const small = { maxSide: 1568, maxTokens: 1568, patch: 28 }
    const large = { maxSide: 2576, maxTokens: 4784, patch: 28 }
    const facts = new Map([
      ["m-small", small],
      ["m-large", large],
    ])
    registerProvider({
      id: "testprov",
      displayName: "Test",
      surfaces: ["test-surface-a"],
      validate: () => ({ ok: true, errors: [] }),
      run: () => {
        throw new Error("not used in this test")
      },
      mediaLimits: (m) => {
        const seen = facts.get(m.id)
        return { ...defaultMediaLimits(), ...(seen ? { seen } : {}) }
      },
    })
    for (const id of ["m-small", "m-large", "m-none"]) registerVisionModel({ id })
    registerVisionModel({ id: "m-other", providerId: "no-adapter" })

    // The host calls this again after each model switch.
    expect(buildModelInfoSnapshot("m-small").imageSeen).toEqual(small)
    expect(buildModelInfoSnapshot("m-large").imageSeen).toEqual(large)
    // A copy: a plugin cannot change the fact of the provider.
    expect(buildModelInfoSnapshot("m-large").imageSeen).not.toBe(large)
    for (const id of ["m-none", "m-other", "not-a-model"]) {
      expect("imageSeen" in buildModelInfoSnapshot(id), id).toBe(false)
    }
  })

  it("returns a resolved=false default for unknown ids", () => {
    const s = buildModelInfoSnapshot("not-a-model")
    expect(s.resolved).toBe(false)
    expect(s.providerId).toBe("unknown")
    expect(s.modalities.image).toBe(false)
    expect(s.contextWindow).toBe(0)
  })
})
