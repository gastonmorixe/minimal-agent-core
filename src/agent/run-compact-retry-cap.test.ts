/**
 * Spec 06 test 6 and C6: a local summary that fails transiently forever
 * stops after `COMPACT_MAX_SUMMARY_FAILURES` real failures, throws, and keeps
 * the history. A throwing note sink never fails the compaction.
 *
 * @module agent/run-compact-retry-cap.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { CompactSummaryStreamError } from "../errors/compact.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import { NetworkClient, type NetworkTransport } from "../network/index.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { COMPACT_MAX_SUMMARY_FAILURES, runCompact } from "./run-compact.ts"

function hist(): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < 8; i++) {
    messages.push({ role: "user", content: `u${i}` })
    messages.push({ role: "assistant", content: `a${i}` })
  }
  return messages
}

function rateLimit(): Error {
  const err = new Error(
    `provider API 429: ${JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Error" },
    })}`,
  ) as Error & { streamErrorType?: string }
  err.streamErrorType = "rate_limit_error"
  return err
}

describe("runCompact local summary retry cap (spec 06 test 6)", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    registerTestProvider({
      id: "cap-prov",
      displayName: "Cap Prov",
      shortCode: "cpp",
      models: [{ id: "cap-model" }],
    })
  })
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  it("the cap is 8 real failures", () => {
    expect(COMPACT_MAX_SUMMARY_FAILURES).toBe(8)
  })

  it("a summary that fails transiently forever throws after N failures, history unchanged", async () => {
    // Safety stop: without a cap the loop never ends, so abort at 40 calls.
    const safety = new AbortController()
    let calls = 0
    const transport: NetworkTransport = {
      id: "fake",
      request: async () => {
        calls += 1
        if (calls >= 40) safety.abort()
        throw rateLimit()
      },
    }
    const messages = hist()
    const err = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "cap-model",
      providerId: "cap-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: new NetworkClient({ primary: transport }),
      signal: safety.signal,
      sleep: async () => {},
    }).catch((e: unknown) => e)
    expect(calls).toBe(8)
    expect(err).toBeInstanceOf(CompactSummaryStreamError)
    expect((err as CompactSummaryStreamError).category).toBe("request_failed")
    expect(messages).toEqual(hist())
  })

  it("C6: a throwing note sink on a fallback path does not fail the compaction", async () => {
    const messages = hist()
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages,
      model: "no-such-model-cap",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "remote",
      appendNote: () => {
        throw new Error("disk full")
      },
    })
    expect(stats.remoteError?.code).toBe("remote_unavailable")
    expect(messages.length).toBe(stats.messagesAfter)
  })
})
