/**
 * Review M1: a compaction summary that fails with a quota wait (a long
 * `Retry-After` that `classifyError` promotes to `wait_for_quota`) waits
 * until the reset and sends again. It keeps the history and never commits
 * the stub checkpoint. An injected clock and sleep make the wait instant.
 *
 * @module agent/run-compact-quota-wait.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { LONG_RETRY_AFTER_MS, MAX_SLEEP_SLICE_MS } from "../llm/transport/retry-policy.ts"
import { NetworkClient, NetworkResponse, type NetworkTransport } from "../network/index.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { COMPACT_MAX_SUMMARY_FAILURES, runCompact } from "./run-compact.ts"
import { compactQuotaResetAt, waitForCompactQuota } from "./run-compact-quota-wait.ts"

const MODEL = "quota-wait-model"
const PROVIDER = "quota-wait-prov"

function hist(): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `u${i}` })
    messages.push({ role: "assistant", content: `a${i}` })
  }
  return messages
}

function summaryResponse(text: string): NetworkResponse {
  const events: CanonicalEvent[] = [
    {
      type: "message_start",
      messageId: "msg_quota",
      modelId: MODEL,
      initialUsage: { inputTokens: 1, outputTokens: 0 },
    },
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    { type: "message_stop" },
  ]
  return new NetworkResponse({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    transport: { id: "fake", protocol: "h2" },
    body: sseBodyFromEvents(events),
  })
}

/** A rate limit with a long `Retry-After` (a quota wait after classifyError). */
function longRetryAfter(retryAfterMs: number): Error {
  return Object.assign(new Error("provider API 429"), {
    errorClass: "transient",
    streamErrorType: "rate_limit_error",
    retryAfterMs,
  })
}

/** Compact while the first `failures` sends fail with a reset `offsetMs` from the send. */
async function compactWithResets(failures: number, offsetMs: number, messages = hist()) {
  let t = 1_000_000
  const sentAt: number[] = []
  const transport: NetworkTransport = {
    id: "fake",
    request: async () => {
      sentAt.push(t)
      if (sentAt.length > failures) return summaryResponse("summary-after-resets")
      throw Object.assign(new Error("quota"), {
        errorClass: "recoverable",
        recovery: "wait_for_quota",
        streamErrorType: "rate_limit_error",
        resetAt: t + offsetMs,
      })
    },
  }
  let error: unknown
  const stats = await runCompact({
    text: COMPACT_TEST_TEXT,
    lifecycle: NOOP_LIFECYCLE,
    messages,
    model: MODEL,
    providerId: PROVIDER,
    auth: { type: "api-key", token: "x" },
    reason: "manual",
    mode: "local",
    networkClient: new NetworkClient({ primary: transport }),
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
  }).catch((e: unknown) => {
    error = e
  })
  return { stats, error, sentAt, gaps: sentAt.slice(1).map((at, i) => at - (sentAt[i] ?? 0)) }
}

describe("runCompact local summary: quota wait (review M1)", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    registerTestProvider({
      id: PROVIDER,
      displayName: "Quota Wait Prov",
      shortCode: "qwp",
      models: [{ id: MODEL }],
    })
  })
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  it("waits until the reset, keeps the history, and never commits the stub", async () => {
    // 2 hours: far over LONG_RETRY_AFTER_MS, so classifyError gives wait_for_quota.
    const retryAfterMs = 2 * 60 * 60_000
    expect(retryAfterMs).toBeGreaterThan(LONG_RETRY_AFTER_MS)
    let t = 1_000_000
    const slept: number[] = []
    let calls = 0
    let callsBeforeReset = 0
    const resetAt = t + retryAfterMs
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        if (t < resetAt) callsBeforeReset += 1
        if (calls === 1) throw longRetryAfter(retryAfterMs)
        return summaryResponse("summary-after-quota-reset")
      },
    }
    const notes: string[] = []
    const messages = hist()
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: MODEL,
      providerId: PROVIDER,
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: new NetworkClient({ primary: transport }),
      now: () => t,
      sleep: async (ms) => {
        slept.push(ms)
        t += ms
      },
      appendNote: (n) => notes.push(n),
    })
    // The summary is kept: no stub, no summary error.
    expect(stats.summaryError).toBeUndefined()
    expect(stats.summaryText ?? "").toContain("summary-after-quota-reset")
    // One send before the reset, one after it.
    expect(calls).toBe(2)
    expect(callsBeforeReset).toBe(1)
    expect(t).toBe(resetAt)
    // The wait is a chain of short timers.
    expect(slept.every((ms) => ms <= MAX_SLEEP_SLICE_MS)).toBe(true)
    expect(slept.reduce((a, b) => a + b, 0)).toBe(retryAfterMs)
    // A visible note with the reset time.
    const iso = new Date(resetAt).toISOString()
    expect(notes.some((n) => n.includes(`waiting for quota reset at ${iso}`))).toBe(true)
    expect(notes.some((n) => n.includes("fallback=stub"))).toBe(false)
  })

  it("a user abort during the quota wait leaves the history unchanged", async () => {
    let t = 0
    const ac = new AbortController()
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        throw longRetryAfter(24 * 60 * 60_000)
      },
    }
    const messages = hist()
    const before = structuredClone(messages)
    const run = runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: MODEL,
      providerId: PROVIDER,
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: new NetworkClient({ primary: transport }),
      signal: ac.signal,
      now: () => t,
      sleep: async (ms, signal) => {
        t += ms
        // The user aborts after the first slice.
        ac.abort()
        signal?.throwIfAborted()
      },
    })
    await expect(run).rejects.toThrow()
    expect(messages).toEqual(before)
  })

  it("waits at least 2 s for each of 50 resets that are 1 ms ahead, with no count limit", async () => {
    const { stats, sentAt, gaps } = await compactWithResets(50, 1)
    expect(stats?.summaryError).toBeUndefined()
    expect(stats?.summaryText ?? "").toContain("summary-after-resets")
    expect(sentAt).toHaveLength(51)
    expect(Math.min(...gaps)).toBe(2_000)
  })

  it("a reset that is now or in the past counts toward the failure cap", async () => {
    for (const offsetMs of [0, -60_000]) {
      const messages = hist()
      const { error, sentAt } = await compactWithResets(50, offsetMs, messages)
      expect(sentAt).toHaveLength(COMPACT_MAX_SUMMARY_FAILURES)
      expect(error).toMatchObject({ category: "request_failed", detail: "quota" })
      expect(messages).toEqual(hist())
    }
  })

  it("keeps a reset of 2 s or more exact", async () => {
    for (const aheadMs of [2_000, 2_001, 90_000]) {
      let t = 1_000_000
      const resetAt = t + aheadMs
      await waitForCompactQuota(resetAt, "rate_limit_error", {
        now: () => t,
        sleep: async (ms) => {
          t += ms
        },
        note: () => {},
      })
      expect(t).toBe(resetAt)
    }
  })

  it("an abort during the minimum wait stops at once (real clock)", async () => {
    const startedAt = Date.now()
    const wait = waitForCompactQuota(startedAt + 1, "rate_limit_error", {
      now: Date.now,
      signal: AbortSignal.timeout(50),
      note: () => {},
    })
    await expect(wait).rejects.toMatchObject({ name: "TimeoutError" })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it("compactQuotaResetAt: only a quota wait with a future reset", () => {
    const base = { errorClass: "recoverable" as const, cause: "rate_limit_error", error: null }
    const quota = { ...base, recovery: "wait_for_quota" as const, resetAt: 5_000 }
    expect(compactQuotaResetAt(quota, 1_000)).toBe(5_000)
    expect(compactQuotaResetAt(quota, 5_000)).toBeUndefined()
    expect(compactQuotaResetAt({ ...base, recovery: "compact" as const }, 0)).toBeUndefined()
    expect(compactQuotaResetAt(undefined, 0)).toBeUndefined()
  })
})
