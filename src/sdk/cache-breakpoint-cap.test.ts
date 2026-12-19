/**
 * Offline test 12 (memory summary spec, phase 0): Anthropic accepts at most 4
 * `cache_control` breakpoints per request. With 3 system markers, the rolling
 * tail marker and the anchor (F1), the `SendOptions` had 5. The wire cap
 * (`capCacheMarkers`, F3) then dropped the anchor. The send policy must drop it
 * first, so listeners and the live snapshot see the 4 markers that the wire sends.
 */
import { describe, expect, it } from "bun:test"

import { withRollingCacheBreakpoint } from "../agent/cache.ts"
import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { Message } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse, SystemBlock } from "../llm/transport/types.ts"

import { createCacheSendState, rollingCacheOptions } from "./cache-send-policy.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"

/** The Anthropic limit of `cache_control` breakpoints in one request. */
const MAX_BREAKPOINTS = 4

const marker = { type: "ephemeral", ttl: "5m" } as const

/** The 3 system blocks of `buildAgentSystemBody` with every part on. */
function systemBlocks(n: number): SystemBlock[] {
  const out: SystemBlock[] = []
  for (let i = 0; i < n; i++) {
    out.push({
      type: "text",
      text: `system ${i}`,
      cache_control: i === 0 ? { ...marker, scope: "global" } : { ...marker },
    })
  }
  return out
}

/** Two finished tool rounds and a pending tool_result: the anchor has a target. */
function history(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "u0", name: "R", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "u0", content: "ok" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "R", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] },
  ] as Message[]
}

/** Indexes of the messages that carry a `cache_control` marker. */
function markedMessages(messages: readonly Message[]): number[] {
  const out: number[] = []
  messages.forEach((m, i) => {
    if (typeof m.content === "string") return
    for (const b of m.content) if (b.cache_control) out.push(i)
  })
  return out
}

function systemMarkers(system: readonly SystemBlock[] | undefined): number {
  return (system ?? []).filter((b) => b.cache_control).length
}

function deps(sendFn: SendAttemptDeps["sendFn"]): SendAttemptDeps {
  return {
    runOutputSchema: undefined,
    outputSchema: undefined,
    strict: new RunOutputStrict(false),
    model: "cap-test-model",
    providerId: "test-provider",
    messages: history(),
    diagnostics: createDiagnostics({ emit: () => {} }),
    credentialName: undefined,
    networkClient: undefined,
    effort: undefined,
    runTemp: emptyRunTemperature(),
    speed: "normal",
    serviceTier: undefined,
    thinkingDisplay: undefined,
    defaultStatusPort: undefined,
    defaultPluginEvents: undefined,
    cacheTtl: "5m",
    cacheSend: createCacheSendState({}),
    auth: { kind: "api-key", token: "x" } as unknown as AuthResult,
    sendFn,
    emit: () => {},
  }
}

async function sendOnce(system: SystemBlock[]): Promise<SendOptions> {
  const seen: SendOptions[] = []
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    seen.push(opts)
    yield "done"
    return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
  }
  const gen = sendAttemptInto(deps(sendFn), { system, sendOpts: {} }, 1)
  while (!(await gen.next()).done) {
    // drain
  }
  return seen[0]
}

describe("cache breakpoint cap of 4 (offline test 12)", () => {
  it("3 system markers + anchor ON: at most 4 markers, and the anchor is the one dropped", async () => {
    const req = await sendOnce(systemBlocks(3))
    const marked = markedMessages(req.messages)
    expect(systemMarkers(req.system) + marked.length).toBeLessThanOrEqual(MAX_BREAKPOINTS)
    // The rolling tail marker stays on the last message. The anchor (message 2) is gone.
    expect(marked).toEqual([req.messages.length - 1])
  })

  it("2 system markers + anchor ON: 4 markers, the anchor stays (no change)", async () => {
    const req = await sendOnce(systemBlocks(2))
    const marked = markedMessages(req.messages)
    expect(systemMarkers(req.system) + marked.length).toBe(MAX_BREAKPOINTS)
    expect(marked).toEqual([2, req.messages.length - 1])
  })

  it("rollingCacheOptions with no system blocks keeps today's options", () => {
    const state = createCacheSendState({})
    expect(rollingCacheOptions(state, false)).toEqual({ anchor: true })
    expect(rollingCacheOptions(state, false, [])).toEqual({ anchor: true })
  })

  it("rollingCacheOptions + withRollingCacheBreakpoint: 3 system blocks drop the anchor", () => {
    const opts = rollingCacheOptions(createCacheSendState({}), false, systemBlocks(3))
    const out = withRollingCacheBreakpoint(history(), "5m", opts)
    expect(markedMessages(out)).toEqual([out.length - 1])
  })
})
