/**
 * Tests for the provider session-metadata seam: the agent asks the current
 * model's provider for quota/context/label, with a context-only fallback.
 *
 * @module llm/provider-session.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { AuthStore, resetDefaultAuthStoreForTests } from "../auth/auth-store.ts"

import type { Capabilities } from "./capabilities.ts"
import { clearModelRegistry, registerModel } from "./model-registry.ts"
import {
  clearProviderPlugins,
  type ProviderPlugin,
  type ProviderSessionInfo,
  registerProviderPlugin,
} from "./provider-plugin.ts"
import {
  contextWindowForModel,
  primeProviderSessionInfo,
  resolveProviderSessionInfo,
} from "./provider-session.ts"

const CAPS = {
  contextWindow: 222_000,
  maxOutputTokens: 8_192,
  maxOutputTokensBatch: null,
} as Capabilities

function registerFakeModel(id: string, providerId: string): void {
  registerModel({
    id,
    providerId,
    surfaceId: "custom",
    displayName: id,
    capabilities: CAPS,
    pricing: {
      inputUSD: 1,
      outputUSD: 1,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
}

afterEach(() => {
  clearProviderPlugins()
  clearModelRegistry()
})

describe("resolveProviderSessionInfo", () => {
  it("delegates to the provider's fetchSessionInfo and forwards the signal", async () => {
    registerFakeModel("m-quota", "provq")
    const ac = new AbortController()
    let sawSignal: AbortSignal | undefined
    const plugin: ProviderPlugin = {
      id: "provq",
      displayName: "Q",
      shortCode: "q",
      register() {},
      async fetchSessionInfo(ctx) {
        sawSignal = ctx.signal
        return {
          contextWindow: 500_000,
          modelLabel: "q-1",
          quota: { windows: [{ id: "5h", utilization: 0.5 }] },
        } satisfies ProviderSessionInfo
      },
    }
    registerProviderPlugin(plugin)

    const info = await resolveProviderSessionInfo("m-quota", { signal: ac.signal })
    expect(info.contextWindow).toBe(500_000)
    expect(info.quota?.windows[0]?.id).toBe("5h")
    expect(sawSignal).toBe(ac.signal)
  })

  it("falls back to a context-only view (from the registry) when no provider hook", async () => {
    registerFakeModel("m-nohook", "provn")
    registerProviderPlugin({ id: "provn", displayName: "N", shortCode: "n", register() {} })
    const info = await resolveProviderSessionInfo("m-nohook")
    expect(info.contextWindow).toBe(222_000) // from CAPS
    expect(info.quota).toBeUndefined()
  })

  it("backfills context window + label when the provider omits them", async () => {
    registerFakeModel("m-partial", "provp")
    registerProviderPlugin({
      id: "provp",
      displayName: "P",
      shortCode: "p",
      register() {},
      async fetchSessionInfo() {
        return { quota: { windows: [{ id: "rpm", utilization: 0.1 }] } }
      },
    })
    const info = await resolveProviderSessionInfo("m-partial")
    expect(info.contextWindow).toBe(222_000) // backfilled from registry
    expect(info.quota?.windows[0]?.id).toBe("rpm")
  })

  it("never throws when fetchSessionInfo rejects — degrades to context-only", async () => {
    registerFakeModel("m-throws", "provx")
    registerProviderPlugin({
      id: "provx",
      displayName: "X",
      shortCode: "x",
      register() {},
      async fetchSessionInfo() {
        throw new Error("boom")
      },
    })
    const info = await resolveProviderSessionInfo("m-throws")
    expect(info.contextWindow).toBe(222_000)
    expect(info.quota).toBeUndefined()
  })

  it("unknown model id → context-only with undefined window (no throw)", async () => {
    const info = await resolveProviderSessionInfo("nope")
    expect(info.contextWindow).toBeUndefined()
  })

  it("forwards credentialName and authKind to fetchSessionInfo", async () => {
    registerFakeModel("m-cred", "provc")
    let sawCredentialName: string | undefined
    let sawAuthKind: string | undefined
    registerProviderPlugin({
      id: "provc",
      displayName: "C",
      shortCode: "c",
      register() {},
      async fetchSessionInfo(ctx) {
        sawCredentialName = ctx.credentialName
        sawAuthKind = ctx.authKind
        return { quota: { windows: [{ id: "weekly", utilization: 0.4 }] } }
      },
    })

    await resolveProviderSessionInfo("m-cred", {
      providerId: "provc",
      credentialName: "antigravity-oauth-3",
      authKind: "oauth",
    })
    expect(sawCredentialName).toBe("antigravity-oauth-3")
    expect(sawAuthKind).toBe("oauth")
  })
})

describe("primeProviderSessionInfo", () => {
  it("routes to the provider plugin's primeSessionInfo and forwards modelId + signal", async () => {
    registerFakeModel("m-prime", "provp")
    const ac = new AbortController()
    let calls = 0
    let sawModelId: string | undefined
    let sawSignal: AbortSignal | undefined
    registerProviderPlugin({
      id: "provp",
      displayName: "P",
      shortCode: "p",
      register() {},
      async primeSessionInfo(ctx) {
        calls++
        sawModelId = ctx.modelId
        sawSignal = ctx.signal
      },
    })

    await primeProviderSessionInfo("m-prime", { signal: ac.signal })
    expect(calls).toBe(1)
    expect(sawModelId).toBe("m-prime")
    expect(sawSignal).toBe(ac.signal)
  })

  it("gives the prime a refresh that stores the new token of the named credential", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-prime-refresh-"))
    const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE
    process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
    resetDefaultAuthStoreForTests()
    try {
      const store = new AuthStore({ path: join(dir, "auth.jsonc") })
      store.set("prime-svc", "one", { accessToken: "one-old" })
      store.set("prime-svc", "two", { accessToken: "two-old" })
      registerFakeModel("m-refresh", "provr")
      const unused = (): never => {
        throw new Error("not used")
      }
      let token: string | undefined
      let missing: unknown
      registerProviderPlugin({
        id: "provr",
        displayName: "R",
        shortCode: "r",
        register() {},
        oauthLogin: {
          serviceId: "prime-svc",
          displayName: "Prime",
          config: unused,
          buildCredential: unused,
          readAuth: (s) => ({ kind: "oauth", token: String(s.accessToken) }),
          refreshCredential: async (s) => ({
            credential: {
              serviceId: "prime-svc",
              displayName: "Prime",
              secrets: { accessToken: String(s.accessToken).replace("old", "new") },
            },
            result: { accessToken: "", refreshToken: "", expiresAt: 0, scopes: [] },
          }),
        },
        async primeSessionInfo(ctx) {
          token = (await ctx.refreshStoredOAuth?.("two"))?.token
          missing = await ctx.refreshStoredOAuth?.("absent")
        },
      })

      await primeProviderSessionInfo("m-refresh")
      expect(token).toBe("two-new")
      expect(missing).toBeNull()
      const saved = new AuthStore({ path: join(dir, "auth.jsonc") })
      expect(saved.getSecrets("prime-svc", "two")).toEqual({ accessToken: "two-new" })
      expect(saved.getSecrets("prime-svc", "one")).toEqual({ accessToken: "one-old" })
    } finally {
      if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
      else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
      resetDefaultAuthStoreForTests()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("no-ops when the provider declares no primeSessionInfo", async () => {
    registerFakeModel("m-nohook", "provnh")
    registerProviderPlugin({
      id: "provnh",
      displayName: "NH",
      shortCode: "nh",
      register() {},
    })
    // Must resolve, not throw, even with no hook.
    await expect(primeProviderSessionInfo("m-nohook")).resolves.toBeUndefined()
  })

  it("never throws when primeSessionInfo rejects", async () => {
    registerFakeModel("m-throws", "provx")
    registerProviderPlugin({
      id: "provx",
      displayName: "X",
      shortCode: "x",
      register() {},
      async primeSessionInfo() {
        throw new Error("boom")
      },
    })
    await expect(primeProviderSessionInfo("m-throws")).resolves.toBeUndefined()
  })

  it("no-ops on an unknown model id", async () => {
    // No plugin registered, no model registered — must not throw.
    await expect(primeProviderSessionInfo("nope")).resolves.toBeUndefined()
  })

  it("forwards credentialName and authKind to primeSessionInfo", async () => {
    registerFakeModel("m-prime-cred", "provpc")
    let sawCredentialName: string | undefined
    let sawAuthKind: string | undefined
    registerProviderPlugin({
      id: "provpc",
      displayName: "PC",
      shortCode: "pc",
      register() {},
      async primeSessionInfo(ctx) {
        sawCredentialName = ctx.credentialName
        sawAuthKind = ctx.authKind
      },
    })

    await primeProviderSessionInfo("m-prime-cred", {
      providerId: "provpc",
      credentialName: "antigravity-oauth-3",
      authKind: "oauth",
    })
    expect(sawCredentialName).toBe("antigravity-oauth-3")
    expect(sawAuthKind).toBe("oauth")
  })
})

describe("contextWindowForModel", () => {
  it("reads the registry capabilities", () => {
    registerFakeModel("m-cw", "p")
    expect(contextWindowForModel("m-cw")).toBe(222_000)
    expect(contextWindowForModel("missing")).toBeUndefined()
  })
})

// parseAnthropicQuotaWindows moved to plugins/llm-anthropic/
// session-info.parse.test.ts (A-5): the header grammar is provider wire
// knowledge and is pinned in the provider's own suite.
