/**
 * Offline test 12 (memory summary spec, phase 0): Anthropic accepts at most 4
 * `cache_control` breakpoints per request. With 3 system markers, the rolling
 * tail marker and the anchor (F1), the `SendOptions` had 5. The wire cap
 * (`capCacheMarkers`, F3) then dropped the anchor. The send policy must drop it
 * first, so listeners and the live snapshot see the 4 markers that the wire sends.
 */
import { describe, expect, it } from "bun:test"

import {
  capCacheMarkers,
  countCacheMarkers,
  MAX_CACHE_MARKERS,
} from "../../plugin-api/src/llm/cache-marker-cap.ts"
import { withRollingCacheBreakpoint } from "../agent/cache.ts"
import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { Message } from "../llm/messages.ts"
import { buildAgentSystemBody } from "../llm/system-prompt.ts"
import type { SendOptions, StreamedResponse, SystemBlock } from "../llm/transport/types.ts"

import { createCacheSendState, rollingCacheOptions } from "./cache-send-policy.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"

/** The Anthropic limit of `cache_control` breakpoints in one request. */
const MAX_BREAKPOINTS = 4

const marker = { type: "ephemeral", ttl: "5m" } as const

/** Synthetic marked system blocks (for example, when a plugin adds an extra marker). */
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

type WireRequestBody = Parameters<typeof capCacheMarkers>[0]

/** OAuth preamble blocks (unmarked) prepended before the real `buildAgentSystemBody` blocks. */
function buildWireSystem(sessionContext?: string): SystemBlock[] {
  const preamble: SystemBlock[] = [
    { type: "text", text: "x-billing-header: cc_version=test; cc_entrypoint=cli;" },
    { type: "text", text: "OAuth provider identity preamble." },
  ]
  const body = buildAgentSystemBody({
    instructions: "BASE INSTRUCTIONS",
    afterInstructions: "AFTER INSTRUCTIONS",
    ...(sessionContext !== undefined ? { sessionContext } : {}),
    cacheTtl: "1h",
  }) as SystemBlock[]
  return [...preamble, ...body]
}

function sampleTools(): NonNullable<WireRequestBody["tools"]> {
  return [
    {
      name: "Read",
      description: "Read a file",
      input_schema: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      name: "Edit",
      description: "Edit a file",
      input_schema: { type: "object", properties: { path: { type: "string" } } },
    },
  ]
}

function buildWireBody(system: SystemBlock[], messages: Message[]): WireRequestBody {
  const opts = rollingCacheOptions(createCacheSendState({}), false, system)
  const markedMsgs = withRollingCacheBreakpoint(messages, "1h", opts)
  return {
    model: "cap-test-model",
    max_tokens: 4096,
    system,
    tools: sampleTools(),
    messages: markedMsgs,
  } as unknown as WireRequestBody
}

describe("Phase 1: real buildAgentSystemBody + rollingCacheOptions + capCacheMarkers", () => {
  it("keeps <= 2 system markers, keeps anchor + tail on multi-turn, and capCacheMarkers drops 0 across turns and sessionContext change", () => {
    const turn1Messages: Message[] = [{ role: "user", content: [{ type: "text", text: "turn 1" }] }]
    const turn2Messages: Message[] = [
      ...turn1Messages,
      { role: "assistant", content: [{ type: "tool_use", id: "u0", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "u0", content: "ok-0" }] },
    ]
    const turn3Messages: Message[] = [
      ...turn2Messages,
      { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "Edit", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "ok-1" }] },
    ]
    const turn4Messages: Message[] = [
      ...turn3Messages,
      { role: "assistant", content: [{ type: "tool_use", id: "u2", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "u2", content: "ok-2" }] },
    ]

    const turns: Array<{
      name: string
      sessionContext: string
      messages: Message[]
      expectedMarkedMessages: number[]
      expectedTotalMarkers: number
    }> = [
      {
        name: "turn 1 (0 assistant messages)",
        sessionContext: "SESSION CONTEXT v1",
        messages: turn1Messages,
        expectedMarkedMessages: [0],
        expectedTotalMarkers: 3,
      },
      {
        name: "turn 2 (1 assistant message)",
        sessionContext: "SESSION CONTEXT v1",
        messages: turn2Messages,
        expectedMarkedMessages: [2],
        expectedTotalMarkers: 3,
      },
      {
        name: "turn 3 (2 assistant messages: anchor + tail)",
        sessionContext: "SESSION CONTEXT v1",
        messages: turn3Messages,
        expectedMarkedMessages: [2, 4],
        expectedTotalMarkers: 4,
      },
      {
        name: "turn 4 (3 assistant messages, mid-session sessionContext change)",
        sessionContext: "SESSION CONTEXT v2 (updated mid-session)",
        messages: turn4Messages,
        expectedMarkedMessages: [4, 6],
        expectedTotalMarkers: 4,
      },
    ]

    for (const t of turns) {
      const system = buildWireSystem(t.sessionContext)
      // 2 unmarked OAuth preamble blocks + instructions + afterInstructions + sessionContext = 5 blocks.
      expect(system, t.name).toHaveLength(5)
      expect(system[0].cache_control, t.name).toBeUndefined()
      expect(system[1].cache_control, t.name).toBeUndefined()
      // Global instructions marker covers the tools + preamble + instructions prefix.
      expect(system[2].cache_control, t.name).toEqual({
        type: "ephemeral",
        ttl: "1h",
        scope: "global",
      })
      // afterInstructions carries no cache_control when sessionContext is present.
      expect(system[3].cache_control, t.name).toBeUndefined()
      // Only sessionContext carries the per-session cache_control marker.
      expect(system[4].text, t.name).toBe(t.sessionContext)
      expect(system[4].cache_control, t.name).toEqual({ type: "ephemeral", ttl: "1h" })
      expect(systemMarkers(system), t.name).toBeLessThanOrEqual(2)

      const wireBody = buildWireBody(system, t.messages)
      const toolMarkers = (wireBody.tools ?? []).filter(
        (tool) => (tool as { cache_control?: unknown }).cache_control !== undefined,
      ).length
      expect(toolMarkers, t.name).toBe(0)

      expect(markedMessages(wireBody.messages as unknown as Message[]), t.name).toEqual(
        t.expectedMarkedMessages,
      )
      expect(countCacheMarkers(wireBody), t.name).toBe(t.expectedTotalMarkers)
      expect(countCacheMarkers(wireBody), t.name).toBeLessThanOrEqual(MAX_CACHE_MARKERS)
      // Wire cap must drop 0 markers in every turn.
      expect(capCacheMarkers(wireBody), t.name).toBe(0)
      expect(countCacheMarkers(wireBody), t.name).toBe(t.expectedTotalMarkers)
    }
  })

  it("keeps anchor + tail and drops 0 markers when sessionContext is absent (afterInstructions holds per-session marker)", () => {
    const system = buildWireSystem(undefined)
    expect(system).toHaveLength(4)
    expect(system[2].cache_control).toEqual({ type: "ephemeral", ttl: "1h", scope: "global" })
    expect(system[3].text).toBe("AFTER INSTRUCTIONS")
    expect(system[3].cache_control).toEqual({ type: "ephemeral", ttl: "1h" })
    expect(systemMarkers(system)).toBe(2)

    const wireBody = buildWireBody(system, history())
    expect(markedMessages(wireBody.messages as unknown as Message[])).toEqual([2, 4])
    expect(countCacheMarkers(wireBody)).toBe(4)
    expect(capCacheMarkers(wireBody)).toBe(0)
  })
})
