/**
 * The exact `status` events of a compaction that waits for a quota reset
 * (SPEC-FLEET-8): one event at the start, then one heartbeat every 30 s.
 * Hosts write these events to JSON lines, so the test compares the
 * serialized text: each field, the field order and the event order.
 *
 * @module sdk/compact-wait-status.test
 */

import { afterEach, beforeEach, expect, it, setSystemTime, spyOn } from "bun:test"

import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { NetworkClient, NetworkResponse } from "../network/index.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore } from "./agent-core.ts"

const MODEL = "wait-status-model"
const PROVIDER = "wait-status-prov"
const START = 1_800_000_000_000

/** Fixed text. Do not build it from the constants of the product code. */
const EXPECTED = [
  '{"type":"status","phase":"waiting_for_quota","nextDelayMs":100000,"resetAt":1800000100000,"cause":"rate_limit_error"}',
  '{"type":"status","phase":"waiting_for_quota","nextDelayMs":70000,"resetAt":1800000100000,"cause":"rate_limit_error","heartbeat":true}',
  '{"type":"status","phase":"waiting_for_quota","nextDelayMs":40000,"resetAt":1800000100000,"cause":"rate_limit_error","heartbeat":true}',
  '{"type":"status","phase":"waiting_for_quota","nextDelayMs":10000,"resetAt":1800000100000,"cause":"rate_limit_error","heartbeat":true}',
]

let now = START
let timers: number[] = []
let restoreTimers: () => void

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}

beforeEach(() => {
  clearAll()
  registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  now = START
  timers = []
  setSystemTime(now)
  // Each timer ends at once and moves the fake clock by its delay.
  const realSetTimeout = globalThis.setTimeout
  const fake = (fn: () => void, ms = 0) =>
    realSetTimeout(() => {
      timers.push(ms)
      now += ms
      setSystemTime(now)
      fn()
    }, 0)
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(fake as typeof setTimeout)
  restoreTimers = () => spy.mockRestore()
})

afterEach(() => {
  restoreTimers()
  setSystemTime()
  clearAll()
})

it("a compaction quota wait sends one status event, then a heartbeat every 30 s", async () => {
  const status: string[] = []
  /** The number of status events that were sent before each request. */
  const sentBefore: number[] = []
  const usage = { inputTokens: 1, outputTokens: 1 }
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async () => {
        sentBefore.push(status.length)
        if (sentBefore.length === 1) {
          throw Object.assign(new Error("quota"), {
            errorClass: "recoverable",
            recovery: "wait_for_quota",
            streamErrorType: "rate_limit_error",
            resetAt: START + 100_000,
          })
        }
        return new NetworkResponse({
          status: 200,
          headers: {},
          transport: { id: "fake", protocol: "h2" },
          body: sseBodyFromEvents([
            { type: "message_start", messageId: "x", modelId: MODEL, initialUsage: usage },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "SUMMARY" },
            { type: "text_stop", index: 0 },
            { type: "message_delta", stopReason: "end_turn", usage },
            { type: "message_stop" },
          ]),
        })
      },
    },
  })
  const agent = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: { type: "api-key", token: "x" },
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    eventSink: {
      emit: (event) => {
        if (event.type === "status") status.push(JSON.stringify(event))
      },
    },
    networkClient,
  })
  for (let i = 0; i < 8; i++) {
    agent.messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` })
  }

  const stats = await agent.compact({ mode: "local" })

  expect(status).toEqual(EXPECTED)
  // The wait ends at the reset, and only then the summary request goes out again.
  expect(sentBefore).toEqual([0, 4])
  expect(timers).toEqual([30_000, 30_000, 30_000, 10_000])
  expect(stats.summaryText).toContain("SUMMARY")
})
