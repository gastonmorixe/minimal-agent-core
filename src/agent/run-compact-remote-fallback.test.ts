/**
 * A remote compaction with no usable result. The history must not be replaced
 * with nothing:
 * - a manual or automatic compaction writes the summary with the model.
 * - only a full context (`exceeded`) uses the stub checkpoint.
 * - when the summary fails too, the history stays, and nothing is sent again.
 *
 * @module agent/run-compact-remote-fallback.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { CompactNoProviderError, CompactSummaryStreamError } from "../errors/compact.ts"
import type { StopReason } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import type { CompactResult, ProviderAdapter } from "../llm/provider.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import { type LifecyclePort, NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import type { CompactMode, CompactReason } from "./context-compact.ts"
import { runCompact } from "./run-compact.ts"
import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "./synthetic-text.ts"

const MODEL = "remote-model"
const PROVIDER = "remote-prov"

let adapter: ProviderAdapter
let count: { remote: number; summary: number }
let summaryEnd: StopReason
let summaryRequest: string

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  count = { remote: 0, summary: 0 }
  summaryEnd = "end_turn"
  summaryRequest = ""
  adapter = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] }).adapter
  adapter.run = async function* (req) {
    count.summary += 1
    summaryRequest = JSON.stringify(req.messages)
    yield { type: "text_delta", index: 0, text: "SUMMARY" }
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_delta", stopReason: summaryEnd, usage }
    yield { type: "message_stop" }
  }
})
afterEach(clearAll)

/** The provider compaction gives these messages, or throws. */
function remote(answer: CompactResult["replacementMessages"] | Error): void {
  adapter.compact = async () => {
    count.remote += 1
    if (answer instanceof Error) throw answer
    return { kind: "remote", replacementMessages: answer }
  }
}

function history(size = 16, chars = 5): Message[] {
  return Array.from({ length: size }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `<m${i}>`.padEnd(chars, "x"),
  }))
}

interface Opts {
  mode?: CompactMode
  reason?: CompactReason
  preferRemote?: boolean
  lifecycle?: LifecyclePort
  text?: SyntheticTextResolver
}

async function compact(opts: Opts = {}, messages = history()) {
  const before = messages.slice()
  const rows: unknown[] = []
  const notes: string[] = []
  const [stats, error] = await runCompact({
    text: COMPACT_TEST_TEXT,
    lifecycle: NOOP_LIFECYCLE,
    messages,
    model: MODEL,
    providerId: PROVIDER,
    auth: { type: "api-key", token: "x" },
    reason: "manual",
    sleep: async () => {},
    appendCompact: (r) => rows.push(r),
    appendNote: (t) => notes.push(t),
    ...opts,
  }).then(
    (s) => [s, undefined] as const,
    (e: unknown) => [undefined, e] as const,
  )
  return { stats, error, messages, before, rows, notes }
}

const ANSWERS = [
  ["no message", [], { code: "empty_summary" }],
  ["only blank messages", [{ role: "user", content: " \n" }], { code: "empty_summary" }],
  ["an error", new Error("HTTP 404"), { code: "request_failed", detail: "HTTP 404" }],
] as const

describe("a remote compaction with no usable result", () => {
  for (const [name, answer, remoteError] of ANSWERS) {
    for (const opts of [{}, { mode: "remote" as const }, { reason: "auto" as const }]) {
      it(`${name}, ${JSON.stringify(opts)}: one summary request with the old messages`, async () => {
        remote(answer as never)
        const r = await compact(opts)
        expect(r.error).toBeUndefined()
        expect(count).toEqual({ remote: 1, summary: 1 })
        expect(summaryRequest).toContain("<m0>")
        expect(r.stats).toMatchObject({ kind: "local", summaryText: "SUMMARY", remoteError })
        expect(r.messages).toHaveLength(7)
        expect(JSON.stringify(r.messages[0])).toContain("SUMMARY")
        expect(r.rows).toHaveLength(1)
      })
    }

    it(`${name}, and the summary fails: a typed error, and the history stays`, async () => {
      remote(answer as never)
      summaryEnd = "max_tokens"
      const r = await compact()
      expect(count).toEqual({ remote: 1, summary: 1 })
      expect(r.error).toBeInstanceOf(CompactSummaryStreamError)
      expect(r.error).toMatchObject({ category: "incomplete_summary", upstreamType: "max_tokens" })
      expect(r.messages).toEqual(r.before)
      expect(r.rows).toEqual([])
      expect(r.notes.join("\n")).toContain("history kept")
    })

    it(`${name}, the context is full: the stub with the last messages, and no summary request`, async () => {
      remote(answer as never)
      const r = await compact({ reason: "exceeded" })
      expect(count).toEqual({ remote: 1, summary: 0 })
      expect(r.stats).toMatchObject({ kind: "local", remoteError })
      expect(r.stats?.summaryText).toBeUndefined()
      expect(r.messages.slice(1)).toEqual(r.before.slice(-6))
    })
  }

  it("a good remote answer is used as before, with no summary request", async () => {
    remote([{ role: "user", content: "REMOTE" }])
    const r = await compact()
    expect(r.stats?.kind).toBe("remote")
    expect(count).toEqual({ remote: 1, summary: 0 })
    expect(r.messages).toHaveLength(1)
  })
})

describe("a provider with no remote compaction", () => {
  for (const opts of [
    { reason: "manual" as const },
    { reason: "auto" as const },
    { mode: "remote" as const },
  ]) {
    it(`${JSON.stringify(opts)}: the model writes the summary`, async () => {
      const r = await compact(opts)
      expect(count).toEqual({ remote: 0, summary: 1 })
      expect(r.stats).toMatchObject({
        kind: "local",
        summaryText: "SUMMARY",
        remoteError: { code: "remote_unavailable" },
      })
    })
  }

  it("no summary prompt: a typed error, no request, and the history stays", async () => {
    const r = await compact({ mode: "remote", text: EMPTY_SYNTHETIC_TEXT })
    expect(r.error).toBeInstanceOf(CompactNoProviderError)
    expect(count).toEqual({ remote: 0, summary: 0 })
    expect(r.messages).toEqual(r.before)
  })

  it("preferRemote false: the stub, as before", async () => {
    const r = await compact({ preferRemote: false })
    expect(count).toEqual({ remote: 0, summary: 0 })
    expect(r.stats?.summaryText).toBeUndefined()
    expect(r.messages).toHaveLength(7)
  })

  it("a history above the limit of the summary: the stats have the count", async () => {
    const r = await compact({}, history(12, 50_000))
    expect(count.summary).toBe(1)
    expect(r.stats?.summaryCut).toMatchObject({ omittedMessages: 3 })
    expect(r.stats?.remoteError).toEqual({ code: "remote_unavailable" })
  })
})

it("no remote path, and the send hook denies the summary: the stub has the two causes", async () => {
  const lifecycle: LifecyclePort = {
    ...NOOP_LIFECYCLE,
    beforeSend: async () => ({ action: "deny", reason: "POLICY" }),
  }
  const r = await compact({ mode: "remote", lifecycle })
  expect(count).toEqual({ remote: 0, summary: 0 })
  expect(r.stats).toMatchObject({
    remoteError: { code: "remote_unavailable" },
    summaryError: { code: "send_denied", reason: "POLICY" },
  })
  expect(r.messages).toHaveLength(7)
})

it("the send hook fails on the remote request: the stub, and no summary request goes out", async () => {
  remote([{ role: "user", content: "REMOTE" }])
  let calls = 0
  const lifecycle: LifecyclePort = {
    ...NOOP_LIFECYCLE,
    // Only the first call fails: a second call would let the request out.
    beforeSend: async (payload) => {
      calls += 1
      if (calls === 1) throw new Error("hook bug")
      return { action: "allow", payload }
    },
  }
  const r = await compact({ lifecycle })
  expect(calls).toBe(1)
  expect(count).toEqual({ remote: 0, summary: 0 })
  expect(r.stats?.remoteError?.code).toBe("request_failed")
  expect(r.messages).toHaveLength(7)
})
