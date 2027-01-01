/**
 * Integration-ish unit tests for runCompact (local path + remote auth pin).
 *
 * Regression: remote compact must use the same credentialName as live turns.
 * Without it, multi-account OAuth sessions hit the default account
 * on /compact (401 token_expired) while the turn path uses --credential-name.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { defaultAuthStore, resetDefaultAuthStoreForTests } from "../auth/auth-store.ts"
import { CompactNoProviderError, CompactSummaryStreamError } from "../errors/compact.ts"
import type { CanonicalEvent } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import type { ProviderAuth } from "../llm/provider.ts"
import { clearProviderPlugins, registerProviderPlugin } from "../llm/provider-plugin.ts"
import { setSystemPromptBase } from "../llm/system-prompt-base-registry.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { NetworkClient, NetworkResponse, type NetworkTransport } from "../network/index.ts"
import {
  createSystemPromptBaseHolder,
  registerSystemPromptBase,
} from "../plugins/system-prompt-base.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"
import { fixtureSidebandOrNone, sidebandFixturePresent } from "../test-utils/sideband-fixture.ts"

import { agentCompact, type CompactableAgent } from "./agent-compact-methods.ts"
import { COMPACTION_USER_MARKER, type CompactStats } from "./context-compact.ts"
import { COMPACT_MAX_SUMMARY_FAILURES, runCompact } from "./run-compact.ts"

/** The checkpoint tag renders with the codec (design step 7). */
const SB = fixtureSidebandOrNone()

describe("runCompact local path", () => {
  it.skipIf(!sidebandFixturePresent())(
    "rewrites history in place with a local checkpoint when remote is forced off",
    async () => {
      const messages: Message[] = []
      for (let i = 0; i < 10; i++) {
        messages.push({ role: "user", content: `u${i}` })
        messages.push({ role: "assistant", content: `a${i}` })
      }
      const before = messages.length
      const notes: string[] = []
      const stats = await runCompact({
        text: COMPACT_TEST_TEXT,
        sideband: SB,
        lifecycle: NOOP_LIFECYCLE,
        messages,
        model: "does-not-matter",
        auth: { type: "api-key", token: "x" },
        reason: "manual",
        preferRemote: false,
        appendNote: (t) => notes.push(t),
      })
      expect(stats.kind).toBe("local")
      expect(stats.messagesBefore).toBe(before)
      expect(stats.messagesAfter).toBeLessThan(before)
      expect(messages.length).toBe(stats.messagesAfter)
      const firstText =
        typeof messages[0].content === "string"
          ? messages[0].content
          : messages[0].content.map((b) => (b.type === "text" ? b.text : "")).join("")
      expect(firstText).toContain(COMPACTION_USER_MARKER)
      expect(notes.some((n) => n.includes("compact: local"))).toBe(true)
    },
  )

  it("is a no-op stats-wise on empty history", async () => {
    const messages: Message[] = []
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "x",
      auth: { type: "api-key", token: "x" },
      reason: "auto",
      preferRemote: false,
    })
    expect(stats.messagesBefore).toBe(0)
    expect(stats.messagesAfter).toBe(0)
  })
})

describe("runCompact remote credentialName pin", () => {
  let dir: string
  const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE
  let seenAuth: ProviderAuth | undefined
  let seenPurpose: string | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ma-run-compact-cred-"))
    process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
    resetDefaultAuthStoreForTests()
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    seenAuth = undefined

    const handle = registerTestProvider({
      id: "compact-cred-prov",
      displayName: "Compact Cred Prov",
      shortCode: "ccp",
      models: [{ id: "compact-cred-model" }],
      apiKeyAuth: {
        serviceId: "compact-cred-api",
        displayName: "Compact Cred Default",
        buildCredential: (apiKey: string) => ({
          serviceId: "compact-cred-api",
          displayName: "Compact Cred Default",
          secrets: { tokenType: "api-key", apiKey },
        }),
        readApiKey: (secrets: Record<string, unknown>) =>
          typeof secrets.apiKey === "string" ? secrets.apiKey : null,
      },
    })

    handle.adapter.compact = async (input, _model, ctx) => {
      seenAuth = ctx.auth
      seenPurpose = input.req.purpose
      return {
        kind: "remote",
        replacementMessages: [
          { role: "user", content: "compacted" },
          { role: "assistant", content: "ok" },
        ],
      }
    }

    defaultAuthStore().set("compact-cred-api", "Compact Cred Default", {
      tokenType: "api-key",
      apiKey: "sk-default-account",
    })
    defaultAuthStore().set("compact-cred-api", "pinned-cred-3", {
      tokenType: "api-key",
      apiKey: "sk-pinned-account",
    })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    resetDefaultAuthStoreForTests()
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
    else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
  })

  it("uses the default stored credential when credentialName is omitted (legacy)", async () => {
    const messages: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-cred-model",
      providerId: "compact-cred-prov",
      auth: { type: "api-key", token: "sk-session" },
      reason: "manual",
      preferRemote: true,
    })
    expect(stats.kind).toBe("remote")
    expect(seenAuth).toEqual({ kind: "api-key", key: "sk-default-account" })
    // Providers read the compaction marker for request-class hints.
    expect(seenPurpose).toBe("compaction")
  })

  it("REGRESSION: remote compact uses credentialName, not the provider default", async () => {
    const messages: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-cred-model",
      providerId: "compact-cred-prov",
      auth: { type: "api-key", token: "sk-session" },
      credentialName: "pinned-cred-3",
      reason: "manual",
      preferRemote: true,
    })
    expect(stats.kind).toBe("remote")
    expect(seenAuth).toEqual({ kind: "api-key", key: "sk-pinned-account" })
  })

  it("REGRESSION: agentCompact forwards agent.credentialName into remote compact", async () => {
    const messages: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]
    const agent: CompactableAgent = {
      messages,
      model: "compact-cred-model",
      providerId: "compact-cred-prov",
      auth: { type: "api-key", token: "sk-session" },
      credentialName: "pinned-cred-3",
      appendNote() {},
      store: null,
    }
    const stats = await agentCompact(agent, { reason: "manual", preferRemote: true })
    expect(stats.kind).toBe("remote")
    expect(seenAuth).toEqual({ kind: "api-key", key: "sk-pinned-account" })
  })

  it("N5: an aborted remote compact rethrows and leaves history unchanged (no stub)", async () => {
    let started: () => void = () => {}
    const compactStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let seenSignal: AbortSignal | undefined
    // Adapter that only settles when the caller's signal aborts.
    clearProviderRegistry()
    const handle = registerTestProvider({
      id: "compact-abort-prov",
      displayName: "Compact Abort Prov",
      shortCode: "cap",
      models: [{ id: "compact-abort-model" }],
    })
    handle.adapter.compact = (input) => {
      seenSignal = input.req.signal
      started()
      return new Promise((_resolve, reject) => {
        const sig = input.req.signal
        if (!sig) return // never settles: the test times out without the signal
        sig.addEventListener("abort", () => reject(new Error("remote compact aborted")), {
          once: true,
        })
      })
    }
    const messages: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "more" },
    ]
    const before = structuredClone(messages)
    const notes: string[] = []
    const controller = new AbortController()
    const pending = runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-abort-model",
      providerId: "compact-abort-prov",
      auth: { type: "api-key", token: "sk-session" },
      reason: "manual",
      preferRemote: true,
      signal: controller.signal,
      appendNote: (n) => notes.push(n),
    })
    await compactStarted
    controller.abort()
    await expect(pending).rejects.toThrow("remote compact aborted")
    expect(seenSignal).toBe(controller.signal)
    expect(messages).toEqual(before)
    expect(notes.some((n) => n.includes("fallback="))).toBe(false)
  })
})

describe("runCompact local stub failure visibility (fail-first)", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  function hist(): Message[] {
    const messages: Message[] = []
    for (let i = 0; i < 8; i++) {
      messages.push({ role: "user", content: `u${i}` })
      messages.push({ role: "assistant", content: `a${i}` })
    }
    return messages
  }

  it("FAIL-FIRST: local mode with unknown model sets stats.summaryError on stub fallback", async () => {
    const messages = hist()
    const notes: string[] = []
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "no-such-model-xyz",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      appendNote: (t) => notes.push(t),
    })
    expect(stats.kind).toBe("local")
    const withErr: CompactStats = stats
    expect(withErr.summaryError).toEqual({ code: "unknown_model", model: "no-such-model-xyz" })
    expect(notes.join("\n")).toContain('code=unknown_model model="no-such-model-xyz"')
  })

  it("no compaction text: local mode throws CompactNoProviderError, no request, history unchanged (Q2, R-ERR-5)", async () => {
    registerTestProvider({
      id: "compact-notext-prov",
      displayName: "Compact NoText Prov",
      shortCode: "cnt",
      models: [{ id: "compact-notext-model" }],
    })
    // Absent resolver (bare core) and a resolver that answers "" (empty_text).
    for (const text of [undefined, { resolve: () => "" }]) {
      const messages = hist()
      const before = messages.slice()
      const notes: string[] = []
      const persisted: unknown[] = []
      let requests = 0
      const countingClient = {
        request: async () => {
          requests++
          throw new Error("must not be called")
        },
      } as unknown as NetworkClient
      const err = await runCompact({
        ...(text ? { text } : {}),
        lifecycle: NOOP_LIFECYCLE,
        messages,
        model: "compact-notext-model",
        providerId: "compact-notext-prov",
        auth: { type: "api-key", token: "x" },
        reason: "manual",
        mode: "local",
        keepTail: 2,
        networkClient: countingClient,
        appendNote: (t) => notes.push(t),
        appendCompact: (r) => persisted.push(r),
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(CompactNoProviderError)
      const e = err as CompactNoProviderError
      expect(e.kind).toBe("CompactNoProviderError")
      expect(e.message).toBe("")
      expect(e.mode).toBe("local")
      expect(e.toJSON()).toEqual({ kind: "CompactNoProviderError", fields: { mode: "local" } })
      expect(requests).toBe(0)
      expect(persisted).toEqual([])
      expect(messages).toHaveLength(before.length)
      expect(messages.every((m, i) => m === before[i])).toBe(true)
    }
  })

  it.skipIf(!sidebandFixturePresent())(
    "no compaction text: tail and a full context still compact, tag line only (Q2)",
    async () => {
      for (const mode of ["tail", "remote"] as const) {
        const messages = hist()
        const stats = await runCompact({
          lifecycle: NOOP_LIFECYCLE,
          sideband: SB,
          messages,
          model: "does-not-matter",
          auth: { type: "api-key", token: "x" },
          reason: "exceeded",
          mode,
          keepTail: 2,
        })
        expect(stats.kind).toBe("local")
        expect(messages.length).toBe(3)
        const kind = mode === "tail" ? "tail" : "local"
        expect(stats.checkpointText).toBe(`${COMPACTION_USER_MARKER} kind="${kind}" />`)
      }
    },
  )

  it("local mode with a throwing summary throws a typed error, history unchanged", async () => {
    registerTestProvider({
      id: "compact-fail-prov",
      displayName: "Compact Fail Prov",
      shortCode: "cfp",
      models: [{ id: "compact-fail-model" }],
    })
    const messages = hist()
    const notes: string[] = []
    const throwingClient = {
      request: async () => {
        throw new Error("boom-summary")
      },
    } as unknown as NetworkClient
    const err = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-fail-model",
      providerId: "compact-fail-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: throwingClient,
      appendNote: (t) => notes.push(t),
    }).catch((e: unknown) => e as CompactSummaryStreamError)
    expect(err).toBeInstanceOf(CompactSummaryStreamError)
    expect(err).toMatchObject({ category: "request_failed", detail: "boom-summary" })
    expect(messages).toEqual(hist())
    expect(notes.join("\n")).toContain("category=request_failed")
  })
})

describe("runCompact local summary retryable stream_error (fail-first)", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  function hist(): Message[] {
    const messages: Message[] = []
    for (let i = 0; i < 8; i++) {
      messages.push({ role: "user", content: `u${i}` })
      messages.push({ role: "assistant", content: `a${i}` })
    }
    return messages
  }

  function sseResponse(events: CanonicalEvent[]): NetworkResponse {
    return new NetworkResponse({
      status: 200,
      headers: { "content-type": "text/event-stream", "request-id": "req_compact_retry" },
      transport: { id: "fake", protocol: "h2" },
      body: sseBodyFromEvents(events),
    })
  }

  function summaryEvents(text: string): CanonicalEvent[] {
    return [
      {
        type: "message_start",
        messageId: "msg_compact_summary",
        modelId: "compact-retry-model",
        initialUsage: { inputTokens: 1, outputTokens: 0 },
      },
      { type: "text_start", index: 0 },
      { type: "text_delta", index: 0, text },
      { type: "text_stop", index: 0 },
      {
        type: "message_delta",
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      { type: "message_stop" },
    ]
  }

  it("FAIL-FIRST: retryable stream_error after partial text salvages summary or retries", async () => {
    registerTestProvider({
      id: "compact-retry-prov",
      displayName: "Compact Retry Prov",
      shortCode: "crp",
      models: [{ id: "compact-retry-model" }],
    })
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        if (calls === 1) {
          return sseResponse([
            {
              type: "message_start",
              messageId: "msg_compact_partial",
              modelId: "compact-retry-model",
              initialUsage: { inputTokens: 1, outputTokens: 0 },
            },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "partial-summary-text" },
            {
              type: "stream_error",
              retryable: true,
              category: "api",
              upstreamType: "stream_closed_without_terminal",
              cause: new Error("flaky mid-stream"),
            },
          ])
        }
        return sseResponse(summaryEvents("recovered-summary-text"))
      },
    }
    const client = new NetworkClient({ primary: transport })
    const messages = hist()
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-retry-model",
      providerId: "compact-retry-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: client,
    })
    expect(stats.kind).toBe("local")
    expect(stats.summaryError).toBeUndefined()
    expect(stats.summaryText ?? "").toContain("recovered-summary-text")
    expect(calls).toBe(2)
  })

  // Provider-neutral markers stand in for a plan-auth preamble (billing + identity).
  it("FAIL-FIRST: oauth local summary system goes through provider resolveSystemPrompt (preamble)", async () => {
    const handle = registerTestProvider({
      id: "compact-oauth-sys-prov",
      displayName: "Compact OAuth Sys Prov",
      shortCode: "cos",
      models: [{ id: "compact-oauth-sys-model" }],
    })
    registerProviderPlugin({
      ...handle.plugin,
      resolveSystemPrompt: (ctx) => {
        if (ctx.authKind === "oauth") {
          return [
            { type: "text", text: "TEST-PLAN-PREAMBLE billing=1" },
            { type: "text", text: "TEST-PLAN-IDENTITY" },
            ...ctx.body,
          ]
        }
        return [{ type: "text", text: ctx.identity }, ...ctx.body]
      },
    })
    const seenSystems: unknown[] = []
    const seenPurposes: unknown[] = []
    const origRun = handle.adapter.run.bind(handle.adapter)
    handle.adapter.run = async function* (req, model, ctx) {
      seenSystems.push(req.system)
      seenPurposes.push(req.purpose)
      yield* origRun(req, model, ctx)
    }
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        return sseResponse(summaryEvents("oauth-summary-ok"))
      },
    }
    const client = new NetworkClient({ primary: transport })
    const messages = hist()
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-oauth-sys-model",
      providerId: "compact-oauth-sys-prov",
      auth: { type: "oauth", token: "plan-token" },
      reason: "manual",
      mode: "local",
      networkClient: client,
    })
    expect(stats.summaryError).toBeUndefined()
    expect(stats.summaryText).toContain("oauth-summary-ok")
    expect(calls).toBe(1)
    expect(seenSystems).toHaveLength(1)
    const system = seenSystems[0] as Array<{ type: string; text: string }>
    expect(system[0]?.text).toContain("TEST-PLAN-PREAMBLE")
    expect(system[1]?.text).toContain("TEST-PLAN-IDENTITY")
    expect(system.some((b) => b.text.includes("[compact.summary_system {}]"))).toBe(true)
    expect(seenPurposes).toEqual(["compaction"])
  })

  it("local summary identity comes from the system prompt base provider", async () => {
    const handle = registerTestProvider({
      id: "compact-base-id-prov",
      displayName: "Compact Base Id Prov",
      shortCode: "cbi",
      models: [{ id: "compact-base-id-model" }],
    })
    registerProviderPlugin({
      ...handle.plugin,
      resolveSystemPrompt: (ctx) => [{ type: "text", text: ctx.identity }, ...ctx.body],
    })
    const seenSystems: unknown[] = []
    const origRun = handle.adapter.run.bind(handle.adapter)
    handle.adapter.run = async function* (req, model, ctx) {
      seenSystems.push(req.system)
      yield* origRun(req, model, ctx)
    }
    const holder = createSystemPromptBaseHolder()
    registerSystemPromptBase(holder, "base", {
      identity: (c) => `BASE-ID ${c.authKind} ${c.modelId}`,
    })
    const restore = setSystemPromptBase(holder)
    try {
      const transport: NetworkTransport = {
        id: "fake",
        request: async () => sseResponse(summaryEvents("base-id-summary")),
      }
      await runCompact({
        text: COMPACT_TEST_TEXT,
        lifecycle: NOOP_LIFECYCLE,
        messages: hist(),
        model: "compact-base-id-model",
        providerId: "compact-base-id-prov",
        auth: { type: "oauth", token: "t" },
        reason: "manual",
        mode: "local",
        networkClient: new NetworkClient({ primary: transport }),
      })
    } finally {
      restore()
    }
    const system = seenSystems[0] as Array<{ type: string; text: string }>
    expect(system[0]?.text).toBe("BASE-ID oauth compact-base-id-model")
  })

  it("local summary identity uses the caller holder and the identity override", async () => {
    const handle = registerTestProvider({
      id: "compact-caller-id-prov",
      displayName: "Compact Caller Id Prov",
      shortCode: "cci",
      models: [{ id: "compact-caller-id-model" }],
    })
    registerProviderPlugin({
      ...handle.plugin,
      resolveSystemPrompt: (ctx) => [{ type: "text", text: ctx.identity }, ...ctx.body],
    })
    const seenSystems: unknown[] = []
    const origRun = handle.adapter.run.bind(handle.adapter)
    handle.adapter.run = async function* (req, model, ctx) {
      seenSystems.push(req.system)
      yield* origRun(req, model, ctx)
    }
    const global = createSystemPromptBaseHolder()
    registerSystemPromptBase(global, "global", { identity: () => "GLOBAL-ID" })
    const caller = createSystemPromptBaseHolder()
    registerSystemPromptBase(caller, "caller", { identity: () => "CALLER-ID" })
    const restore = setSystemPromptBase(global)
    const once = async (extra: Partial<Parameters<typeof runCompact>[0]>) => {
      const transport: NetworkTransport = {
        id: "fake",
        request: async () => sseResponse(summaryEvents("caller-id-summary")),
      }
      await runCompact({
        text: COMPACT_TEST_TEXT,
        lifecycle: NOOP_LIFECYCLE,
        messages: hist(),
        model: "compact-caller-id-model",
        providerId: "compact-caller-id-prov",
        auth: { type: "oauth", token: "t" },
        reason: "manual",
        mode: "local",
        networkClient: new NetworkClient({ primary: transport }),
        ...extra,
      })
    }
    try {
      await once({ systemPromptBase: caller })
      await once({
        systemPromptBase: caller,
        systemPromptOverrides: { identity: { kind: "replace", text: "OVERRIDE-ID" } },
      })
    } finally {
      restore()
    }
    const first = seenSystems[0] as Array<{ type: string; text: string }>
    const second = seenSystems[1] as Array<{ type: string; text: string }>
    expect(first[0]?.text).toBe("CALLER-ID")
    expect(second[0]?.text).toBe("OVERRIDE-ID")
  })

  it("non-retryable stream_error does no retry", async () => {
    registerTestProvider({
      id: "compact-nonretry-prov",
      displayName: "Compact Nonretry Prov",
      shortCode: "cnp",
      models: [{ id: "compact-nonretry-model" }],
    })
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        return sseResponse([
          {
            type: "message_start",
            messageId: "msg_compact_nonretry",
            modelId: "compact-nonretry-model",
            initialUsage: { inputTokens: 1, outputTokens: 0 },
          },
          { type: "text_start", index: 0 },
          { type: "text_delta", index: 0, text: "doomed-partial-text" },
          {
            type: "stream_error",
            retryable: false,
            category: "api",
            upstreamType: "stream_closed_without_terminal",
            cause: new Error("hard failure"),
          },
        ])
      },
    }
    const client = new NetworkClient({ primary: transport })
    const messages = hist()
    const err = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-nonretry-model",
      providerId: "compact-nonretry-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: client,
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({
      kind: "CompactSummaryStreamError",
      retryable: false,
      category: "request_failed",
      upstreamType: "stream_closed_without_terminal",
    })
    expect(messages).toEqual(hist())
    expect(calls).toBe(1)
  })

  it("a stream that breaks after text, then fails again, keeps the history", async () => {
    registerTestProvider({
      id: "compact-salvage-prov",
      displayName: "Compact Salvage Prov",
      shortCode: "csp",
      models: [{ id: "compact-salvage-model" }],
    })
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        if (calls === 1) {
          return sseResponse([
            {
              type: "message_start",
              messageId: "msg_compact_salvage_partial",
              modelId: "compact-salvage-model",
              initialUsage: { inputTokens: 1, outputTokens: 0 },
            },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "first-partial-text" },
            {
              type: "stream_error",
              retryable: true,
              category: "api",
              upstreamType: "stream_closed_without_terminal",
              cause: new Error("flaky first"),
            },
          ])
        }
        return sseResponse([
          {
            type: "message_start",
            messageId: "msg_compact_salvage_retry",
            modelId: "compact-salvage-model",
            initialUsage: { inputTokens: 1, outputTokens: 0 },
          },
          {
            type: "stream_error",
            retryable: true,
            category: "api",
            upstreamType: "stream_closed_without_terminal",
            cause: new Error("flaky second"),
          },
        ])
      },
    }
    const client = new NetworkClient({ primary: transport })
    const messages = hist()
    const err = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-salvage-model",
      providerId: "compact-salvage-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: client,
      sleep: async () => {},
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({
      kind: "CompactSummaryStreamError",
      category: "request_failed",
      upstreamType: "stream_closed_without_terminal",
    })
    expect(messages).toEqual(hist())
    expect(calls).toBe(COMPACT_MAX_SUMMARY_FAILURES)
  })

  it("FAIL-FIRST: pre-stream tagged 429 retries instead of aborting with stub", async () => {
    registerTestProvider({
      id: "compact-429-prov",
      displayName: "Compact 429 Prov",
      shortCode: "c4p",
      models: [{ id: "compact-429-model" }],
    })
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        if (calls === 1) {
          // Shape a provider adapter throws before the stream opens: a
          // `streamErrorType`-tagged rate-limit Error with `retryable` left
          // undefined. The compact summary used to abort on this and fall
          // back to the stub. Kept provider-neutral (the scan bans provider
          // tokens in core code).
          const err = new Error(
            `provider API 429: ${JSON.stringify({
              type: "error",
              error: { type: "rate_limit_error", message: "Error" },
            })}`,
          ) as Error & { streamErrorType?: string }
          err.streamErrorType = "rate_limit_error"
          throw err
        }
        return sseResponse(summaryEvents("summary-after-429"))
      },
    }
    const client = new NetworkClient({ primary: transport })
    const messages = hist()
    const slept: number[] = []
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "compact-429-model",
      providerId: "compact-429-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: client,
      // Drive the slow rate-limit curve without a real 30s wait.
      sleep: async (ms) => {
        slept.push(ms)
      },
    })
    expect(stats.kind).toBe("local")
    expect(stats.summaryError).toBeUndefined()
    expect(stats.summaryText ?? "").toContain("summary-after-429")
    expect(calls).toBe(2)
    expect(slept).toHaveLength(1)
  })
})
