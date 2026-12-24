/**
 * Tests for the provider-neutral 401 auth-refresh middleware.
 *
 * Mirrors the legacy `client.test.ts` "401 retry — store-first
 * multi-process race mitigation" coverage at the canonical layer:
 * store-first peer adoption, network refresh fallback, give-up after
 * both, non-401 / api-key pass-through.
 *
 * @module llm/transport/auth-refresh.test
 */

import { describe, expect, it } from "bun:test"

import { DeltaProxyAuthError } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import { type LogEvent, Severity } from "../../bus/diagnostic-bus.ts"
import { createDiagnostics, type Diagnostics } from "../../diagnostics/hub.ts"
import type { ProviderAuth } from "../provider.ts"

import { type AuthRefreshState, is401, withAuthRefresh } from "./auth-refresh.ts"
import type { StreamedResponse } from "./types.ts"

/** A diagnostics handle that records what it gets, bound to session `s1`. */
function recorder(): { events: LogEvent[]; diagnostics: Diagnostics } {
  const events: LogEvent[] = []
  return {
    events,
    diagnostics: createDiagnostics({ emit: (e) => events.push(e) }, { sessionId: "s1" }),
  }
}

const { diagnostics } = recorder()

function resp(text: string): StreamedResponse {
  return { blocks: [{ type: "text", text }], text, stopReason: "end_turn" }
}

function err401(): Error {
  return new Error("Provider API 401: authentication_error")
}

async function drain(
  gen: AsyncGenerator<string, StreamedResponse, undefined>,
): Promise<{ yields: string[]; result: StreamedResponse }> {
  const yields: string[] = []
  let r: IteratorResult<string, StreamedResponse>
  // biome-ignore lint/suspicious/noAssignInExpressions: drain pattern
  while (!(r = await gen.next()).done) yields.push(r.value)
  return { yields, result: r.value }
}

/** An attempt that 401s while `state.auth.token` is in `stale`, else streams. */
function attemptUntilToken(state: AuthRefreshState, stale: Set<string>, text: string) {
  return () =>
    (async function* () {
      const tok = state.auth.kind === "oauth" ? state.auth.token : ""
      if (stale.has(tok)) throw err401()
      yield text
      return resp(text)
    })()
}

describe("is401", () => {
  it("detects 401 via message, status, opts.status, and AuthError name", () => {
    expect(is401(new Error("API 401: nope"))).toBe(true)
    expect(is401(Object.assign(new Error("x"), { status: 401 }))).toBe(true)
    expect(is401(Object.assign(new Error("x"), { opts: { status: 401 } }))).toBe(true)
    expect(is401(Object.assign(new Error("x"), { name: "AuthError" }))).toBe(true)
    expect(is401(new Error("500 server error"))).toBe(false)
    expect(is401(null)).toBe(false)
  })
})

describe("withAuthRefresh", () => {
  it("network-refreshes on 401 and retries with the fresh token", async () => {
    const rec = recorder()
    let refreshCalls = 0
    const state: AuthRefreshState = {
      auth: {
        kind: "oauth",
        token: "stale",
        refresh: async () => {
          refreshCalls++
          return { token: "fresh" }
        },
      },
    }
    const { yields, result } = await drain(
      withAuthRefresh(attemptUntilToken(state, new Set(["stale"]), "ok"), state, {
        diagnostics: rec.diagnostics,
      }),
    )
    expect(yields).toEqual(["ok"])
    expect(result.text).toBe("ok")
    expect(refreshCalls).toBe(1)
    expect((state.auth as { token: string }).token).toBe("fresh")
    // The refresh is reported on the injected handle, with its session id.
    expect(rec.events.map((e) => [e.source, e.sessionId])).toEqual([["auth.refresh", "s1"]])
  })

  it("store-first: adopts a peer-rotated token WITHOUT a network refresh", async () => {
    let refreshCalls = 0
    const state: AuthRefreshState = {
      auth: {
        kind: "oauth",
        token: "stale",
        refresh: async () => {
          refreshCalls++
          return { token: "network-fresh" }
        },
      },
    }
    const { result } = await drain(
      withAuthRefresh(attemptUntilToken(state, new Set(["stale"]), "ok"), state, {
        peerToken: () => "peer-fresh",
        diagnostics,
      }),
    )
    expect(result.text).toBe("ok")
    expect(refreshCalls).toBe(0) // peer rotation pre-empted the network refresh
    expect((state.auth as { token: string }).token).toBe("peer-fresh")
  })

  it("falls through to network refresh when peerToken has nothing fresher", async () => {
    let refreshCalls = 0
    const state: AuthRefreshState = {
      auth: {
        kind: "oauth",
        token: "stale",
        refresh: async () => {
          refreshCalls++
          return { token: "fresh" }
        },
      },
    }
    await drain(
      withAuthRefresh(attemptUntilToken(state, new Set(["stale"]), "ok"), state, {
        peerToken: () => undefined,
        diagnostics,
      }),
    )
    expect(refreshCalls).toBe(1)
    expect((state.auth as { token: string }).token).toBe("fresh")
  })

  it("rethrows when 401 persists after peer + refresh (no infinite loop)", async () => {
    let refreshCalls = 0
    let attempts = 0
    const state: AuthRefreshState = {
      auth: {
        kind: "oauth",
        token: "stale",
        refresh: async () => {
          refreshCalls++
          return { token: "also-stale" }
        },
      },
    }
    let caught = ""
    try {
      await drain(
        withAuthRefresh(
          () =>
            (async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
              attempts++
              throw err401() // always 401, even after refresh
            })(),
          state,
          { peerToken: () => "peer-but-still-stale", diagnostics },
        ),
      )
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("401")
    // attempt 1 (orig) → peer retry → refresh retry → give up = 3 attempts.
    expect(attempts).toBe(3)
    expect(refreshCalls).toBe(1)
  })

  it("propagates a non-401 error without refreshing", async () => {
    let refreshCalls = 0
    const state: AuthRefreshState = {
      auth: { kind: "oauth", token: "t", refresh: async () => (refreshCalls++, { token: "x" }) },
    }
    let caught = ""
    try {
      await drain(
        withAuthRefresh(
          () =>
            (async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
              throw new Error("500 overloaded")
            })(),
          state,
          { diagnostics },
        ),
      )
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("500")
    expect(refreshCalls).toBe(0)
  })

  it("api-key auth: a 401 propagates (no refresh path)", async () => {
    const state: AuthRefreshState = { auth: { kind: "api-key", key: "sk" } as ProviderAuth }
    let caught = ""
    try {
      await drain(
        withAuthRefresh(
          () =>
            (async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
              throw err401()
            })(),
          state,
          { diagnostics },
        ),
      )
    } catch (e) {
      caught = (e as Error).message
    }
    expect(caught).toContain("401")
  })

  it("skipAuthRefresh (DeltaProxyAuthError): never calls peerToken or auth.refresh", async () => {
    let peerCalls = 0
    let refreshCalls = 0
    const state: AuthRefreshState = {
      auth: {
        kind: "oauth",
        token: "valid-upstream-tok",
        refresh: async () => {
          refreshCalls++
          return { token: "should-not-refresh" }
        },
      },
    }
    let caught: unknown
    try {
      await drain(
        withAuthRefresh(
          () =>
            (async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
              throw new DeltaProxyAuthError("missing or invalid X-Delta-Proxy-Key", "native-prov")
            })(),
          state,
          {
            peerToken: () => {
              peerCalls++
              return "peer-tok"
            },
            diagnostics,
          },
        ),
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(DeltaProxyAuthError)
    expect((caught as DeltaProxyAuthError).errorClass).toBe("permanent")
    expect(peerCalls).toBe(0)
    expect(refreshCalls).toBe(0)
    expect((state.auth as { token: string }).token).toBe("valid-upstream-tok")
  })
})

describe("withAuthRefresh A1 dual-write", () => {
  const expectEvent = (
    e: LogEvent | undefined,
    severity: Severity,
    message: string,
    code: string,
  ) => {
    expect(e?.source).toBe("auth.refresh")
    expect(e?.severity).toBe(severity)
    expect(e?.message).toBe(message)
    expect(e?.diagnostic?.attrs).toEqual({ code })
  }

  it("peer-rotated: Info, old message, attrs.code", async () => {
    const rec = recorder()
    const state: AuthRefreshState = {
      auth: { kind: "oauth", token: "stale", refresh: async () => ({ token: "n" }) },
    }
    await drain(
      withAuthRefresh(attemptUntilToken(state, new Set(["stale"]), "ok"), state, {
        peerToken: () => "peer-fresh",
        diagnostics: rec.diagnostics,
      }),
    )
    expect(rec.events).toHaveLength(1)
    expectEvent(
      rec.events[0],
      Severity.Info,
      "peer-process rotated token; retrying with fresh stored value",
      "peer-rotated",
    )
  })

  it("refreshing then stale: Info then Error, old messages, attrs.code", async () => {
    const rec = recorder()
    const state: AuthRefreshState = {
      auth: { kind: "oauth", token: "stale", refresh: async () => ({ token: "also-stale" }) },
    }
    await expect(
      drain(
        withAuthRefresh(
          () =>
            (async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
              throw err401()
            })(),
          state,
          { diagnostics: rec.diagnostics },
        ),
      ),
    ).rejects.toThrow("401")
    expect(rec.events).toHaveLength(2)
    expectEvent(
      rec.events[0],
      Severity.Info,
      "access token expired (401); refreshing",
      "refreshing",
    )
    expectEvent(
      rec.events[1],
      Severity.Error,
      "401 persists after token refresh; credentials are stale",
      "stale",
    )
  })
})
