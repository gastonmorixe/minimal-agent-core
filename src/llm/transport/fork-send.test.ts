/**
 * The fork frame in the canonical transport (memory summary spec 5.3.6,
 * offline tests 7 and 9, transport part): a fork send has its own streak
 * key, a `fork` tag in the request inspector, and its usage goes to the aux
 * bucket. A live send has none of these.
 *
 * @module llm/transport/fork-send.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../../auth/auth.ts"
import { NetworkClient, NetworkResponse } from "../../network/index.ts"
import {
  clearSessionTokens,
  getAuxUsageTotals,
  getSessionTokens,
} from "../../session/session-tokens.ts"
import type { CanonicalEvent } from "../canonical-events.ts"
import { clearModelRegistry, clearProviderRegistry } from "../model-registry.ts"
import { clearProviderPlugins } from "../provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../test-fixtures.ts"

import { canonicalAttemptFn, transportSessionId } from "./canonical-send.ts"
import { currentForkSend, runAsForkSend } from "./fork-send.ts"
import { preStreamStreakKey, preStreamStreaks } from "./pre-stream-streak.ts"
import { createRequestInspector, type RequestSnapshot } from "./request-inspector.ts"
import type { SendOptions, StreamedResponse } from "./types.ts"

const PROV = "fork-send-prov"
const AUTH: AuthResult = { type: "provider", auth: { kind: "api-key", key: "k" } }

function answer(): NetworkResponse {
  const events: CanonicalEvent[] = [
    {
      type: "message_start",
      messageId: "m1",
      modelId: "model-f",
      initialUsage: { inputTokens: 3, outputTokens: 0 },
    },
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text: "hi" },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } },
    { type: "message_stop" },
  ]
  return new NetworkResponse({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    transport: { id: "fake", protocol: "h2" },
    body: sseBodyFromEvents(events),
  })
}

function opts(seen: RequestSnapshot[]): SendOptions {
  const requestInspector = createRequestInspector()
  requestInspector.subscribe((e) => seen.push(e.request))
  return {
    auth: AUTH,
    model: "model-f",
    selectedProviderId: PROV,
    messages: [{ role: "user", content: "hello" }],
    networkClient: new NetworkClient({ primary: { id: "fake", request: async () => answer() } }),
    requestInspector,
  }
}

async function drain(gen: AsyncGenerator<string, StreamedResponse, undefined>): Promise<void> {
  while (!(await gen.next()).done) {
    /* drain */
  }
}

const liveKey = (): string => preStreamStreakKey(transportSessionId(), PROV, "model-f")

beforeEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
  preStreamStreaks.reset()
  registerTestProvider({ id: PROV, models: [{ id: "model-f" }] })
})

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
  preStreamStreaks.reset()
})

describe("fork send frame", () => {
  it("is set only inside runAsForkSend", async () => {
    expect(currentForkSend()).toBeUndefined()
    await runAsForkSend({ purpose: "summary" }, async () => {
      await Promise.resolve()
      expect(currentForkSend()).toEqual({ purpose: "summary" })
    })
    expect(currentForkSend()).toBeUndefined()
  })

  it("a fork send tags the inspector snapshot; a live send does not", async () => {
    const seen: RequestSnapshot[] = []
    await drain(canonicalAttemptFn(opts(seen)))
    await runAsForkSend({ purpose: "summary" }, () => drain(canonicalAttemptFn(opts(seen))))
    expect(seen).toHaveLength(2)
    expect(seen[0]?.fork).toBeUndefined()
    expect(seen[1]?.fork).toEqual({ purpose: "summary" })
  })

  it("a fork that answers keeps the live streak; a live answer clears it", async () => {
    preStreamStreaks.stalled(liveKey())
    await runAsForkSend({ purpose: "summary" }, () => drain(canonicalAttemptFn(opts([]))))
    expect(preStreamStreaks.get(liveKey())).toBe(1)
    await drain(canonicalAttemptFn(opts([])))
    expect(preStreamStreaks.get(liveKey())).toBe(0)
  })

  it("a fork adds its usage to the aux bucket, not to turns", async () => {
    await runAsForkSend({ purpose: "summary" }, () => drain(canonicalAttemptFn(opts([]))))
    expect(getSessionTokens().turns).toBe(0)
    expect(getAuxUsageTotals().calls).toBe(1)
    await drain(canonicalAttemptFn(opts([])))
    expect(getSessionTokens().turns).toBe(1)
    expect(getAuxUsageTotals().calls).toBe(1)
  })
})
