/**
 * `ctx.host.llmFork` (capability `llm:fork`, memory summary spec 5.3.3,
 * phase 4): the host only adapts the fork port of the session. Resolution:
 * the session scope port first, then the host option, else kind
 * `"unavailable"`. The host shutdown signal aborts a fork. It never throws.
 *
 * @module plugins/host/providers/llm-fork.test
 */

import { describe, expect, it } from "bun:test"

import type {
  LlmForkRequest,
  LlmForkResult,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

import { runInSessionScope, type SessionScope } from "../../../infra/session-scope.ts"
import type { LiveForkPort } from "../../../sdk/live-fork.ts"
import { KNOWN_CAPABILITIES } from "../capabilities.ts"
import { buildPluginHost } from "../factory.ts"

import { createLlmForkApi } from "./llm-fork.ts"

const REQ: LlmForkRequest = { instruction: "Summarize.", purpose: "summary" }

function okResult(model: string): LlmForkResult {
  return {
    kind: "ok",
    ok: true,
    text: model,
    durationMs: 1,
    prefixHash: "h",
    model,
    provider: "p",
  }
}

interface FakePort extends LiveForkPort {
  readonly seen: LlmForkRequest[]
}

function fakePort(name: string): FakePort {
  const seen: LlmForkRequest[] = []
  return {
    seen,
    available: () => ({ ok: true, prefixHash: name }),
    forkLive: async (req) => {
      seen.push(req)
      return okResult(name)
    },
  }
}

const scopeWith = (liveFork: LiveForkPort | undefined): SessionScope =>
  ({ sid: "s1", ...(liveFork ? { liveFork } : {}) }) as unknown as SessionScope

describe("llm:fork capability", () => {
  it("is a known token, and the host grants llmFork only when declared", () => {
    expect(KNOWN_CAPABILITIES).toContain("llm:fork")
    expect(buildPluginHost({ capabilities: ["llm:complete"] }).llmFork).toBeUndefined()
    const host = buildPluginHost({ capabilities: ["llm:fork"] })
    expect(host.llmFork).toBeDefined()
    expect(Object.isFrozen(host.llmFork)).toBe(true)
  })

  it("with no port anywhere gives unavailable, and never throws", async () => {
    const api = createLlmForkApi({})
    expect(api.available()).toEqual({ ok: false })
    const result = await api.forkLive(REQ)
    expect(result.kind).toBe("unavailable")
    expect(result.ok).toBe(false)
    expect(result.usage).toBeUndefined()
  })

  it("the session scope port wins over the host option", async () => {
    const scoped = fakePort("scope")
    const hosted = fakePort("host")
    const api = createLlmForkApi({ liveFork: () => hosted })
    const result = await runInSessionScope(scopeWith(scoped), () => api.forkLive(REQ))
    expect(result.text).toBe("scope")
    expect(hosted.seen).toHaveLength(0)
  })

  it("the host option serves a host with no session scope (the CLI)", async () => {
    const hosted = fakePort("host")
    const host = buildPluginHost({ capabilities: ["llm:fork"], liveFork: () => hosted })
    expect(host.llmFork?.available().ok).toBe(true)
    expect((await host.llmFork!.forkLive(REQ)).text).toBe("host")
  })

  it("a throwing port or host option gives unavailable or error, never a throw", async () => {
    const api = createLlmForkApi({
      liveFork: () => {
        throw new Error("no core")
      },
    })
    expect((await api.forkLive(REQ)).kind).toBe("unavailable")
    const broken: LiveForkPort = {
      available: () => {
        throw new Error("x")
      },
      forkLive: async () => {
        throw new Error("boom")
      },
    }
    const api2 = createLlmForkApi({ liveFork: () => broken })
    expect(api2.available()).toEqual({ ok: false })
    const r = await api2.forkLive(REQ)
    expect(r.kind).toBe("error")
    expect(r.reason).toBe("other")
    expect(r.detail).toContain("boom")
  })

  it("a null or undefined request gives a result, not a TypeError", async () => {
    const hosted = fakePort("host")
    const shutdown = new AbortController()
    const api = createLlmForkApi({ liveFork: () => hosted, shutdownSignal: shutdown.signal })
    for (const req of [null, undefined]) {
      const result = await api.forkLive(req as unknown as LlmForkRequest)
      // The core port checks the request. The host only must not throw.
      expect(typeof result.kind).toBe("string")
    }
  })

  it("an error with an empty message still sets detail", async () => {
    const broken: LiveForkPort = {
      available: () => ({ ok: false }),
      forkLive: async () => {
        throw new Error("")
      },
    }
    const r = await createLlmForkApi({ liveFork: () => broken }).forkLive(REQ)
    expect(r.kind).toBe("error")
    expect(r.detail).toBeTruthy()
  })

  it("passes the host shutdown signal with the caller signal", async () => {
    const hosted = fakePort("host")
    const shutdown = new AbortController()
    const caller = new AbortController()
    const api = createLlmForkApi({ liveFork: () => hosted, shutdownSignal: shutdown.signal })
    await api.forkLive({ ...REQ, signal: caller.signal })
    const passed = hosted.seen[0]?.signal
    expect(passed?.aborted).toBe(false)
    shutdown.abort()
    expect(passed?.aborted).toBe(true)
  })

  it("an aborted shutdown signal gives aborted with nothing sent", async () => {
    const hosted = fakePort("host")
    const shutdown = new AbortController()
    shutdown.abort()
    const api = createLlmForkApi({ liveFork: () => hosted, shutdownSignal: shutdown.signal })
    expect((await api.forkLive(REQ)).kind).toBe("aborted")
    expect(hosted.seen).toHaveLength(0)
  })
})
