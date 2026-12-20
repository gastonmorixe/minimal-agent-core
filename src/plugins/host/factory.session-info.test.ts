/**
 * `session-info:read` capability (Wave G).
 *
 * Verifies the host factory grants `ctx.host.sessionInfo` ONLY when the
 * capability is declared, that `providerInfo` routes to the live provider
 * resolver, and that `tokens()` projects the process-wide session counters
 * onto the neutral view. This is the seam that lets `quota-status` /
 * `session-info` read the provider + token snapshot without importing
 * `resolveProviderSessionInfo` / `getSessionTokens` from `src/`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { Capabilities } from "../../llm/capabilities.ts"
import { clearModelRegistry, registerModel } from "../../llm/model-registry.ts"
import { clearProviderPlugins, registerProviderPlugin } from "../../llm/provider-plugin.ts"
import { addSessionUsage, clearSessionTokens } from "../../session/session-tokens.ts"

import { buildPluginHost } from "./factory.ts"

beforeEach(() => clearSessionTokens())
afterEach(() => {
  clearSessionTokens()
  clearProviderPlugins()
  clearModelRegistry()
})

describe("plugin host: session-info capability", () => {
  it("is undefined when not granted (deny-by-default)", () => {
    const host = buildPluginHost({ capabilities: [] })
    expect(host.sessionInfo).toBeUndefined()
  })

  it("session-info:read populates host.sessionInfo", () => {
    const host = buildPluginHost({ capabilities: ["session-info:read"] })
    expect(host.sessionInfo).toBeDefined()
    expect(typeof host.sessionInfo?.providerInfo).toBe("function")
    expect(typeof host.sessionInfo?.tokens).toBe("function")
  })

  it("tokens() projects the live session counters onto the neutral view", () => {
    const host = buildPluginHost({ capabilities: ["session-info:read"] })
    // Zero-state before any usage.
    const zero = host.sessionInfo?.tokens()
    expect(zero).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
      cacheCreate1h: 0,
      thinking: 0,
      webSearchRequests: 0,
      total: 0,
      turns: 0,
      contextSize: 0,
      contextSizeEstimated: false,
    })

    // Record a turn; the capability reflects the live counters.
    addSessionUsage({
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5,
      output_tokens_details: { thinking_tokens: 20 },
    })
    const after = host.sessionInfo?.tokens()
    expect(after?.input).toBe(100)
    expect(after?.output).toBe(50)
    expect(after?.turns).toBe(1)
    expect(after?.thinking).toBe(20)
    // contextSize is the latest turn's input footprint (input + cacheRead + cacheCreate).
    expect(after?.contextSize).toBe(115)
  })

  it("providerInfo() resolves a context-only snapshot for an unknown model", async () => {
    const host = buildPluginHost({ capabilities: ["session-info:read"] })
    // No provider plugin registered for this fake id → the resolver returns a
    // neutral context-only snapshot (no throw), which is what the footer wants.
    const info = await host.sessionInfo?.providerInfo("no-such-model-xyz")
    expect(info).toBeDefined()
    // ProviderSessionInfo is all-optional; the shape resolves without a quota.
    expect(info?.quota).toBeUndefined()
  })

  it("providerInfo() forwards credentialName and authKind to fetchSessionInfo", async () => {
    registerModel({
      id: "m-cap-cred",
      providerId: "prov-cap",
      surfaceId: "custom",
      displayName: "m-cap-cred",
      capabilities: {
        contextWindow: 100_000,
        maxOutputTokens: 4_096,
        maxOutputTokensBatch: null,
      } as Capabilities,
      pricing: {
        inputUSD: 1,
        outputUSD: 1,
        cacheWriteUSD: 0,
        cacheReadUSD: 0,
        webSearchPerCallUSD: 0,
      },
    })
    let sawCredentialName: string | undefined
    let sawAuthKind: string | undefined
    registerProviderPlugin({
      id: "prov-cap",
      displayName: "Cap",
      shortCode: "cap",
      register() {},
      async fetchSessionInfo(ctx) {
        sawCredentialName = ctx.credentialName
        sawAuthKind = ctx.authKind
        return { quota: { windows: [{ id: "5h", utilization: 0.2 }] } }
      },
    })

    const host = buildPluginHost({ capabilities: ["session-info:read"] })
    const info = await host.sessionInfo?.providerInfo("m-cap-cred", {
      providerId: "prov-cap",
      credentialName: "antigravity-oauth-3",
      authKind: "oauth",
    })
    expect(info?.quota?.windows[0]?.utilization).toBe(0.2)
    expect(sawCredentialName).toBe("antigravity-oauth-3")
    expect(sawAuthKind).toBe("oauth")
  })
})
