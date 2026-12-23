/**
 * Unit tests for shared context-compaction helpers (Agent + AgentCore).
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { SyntheticFacts, SyntheticKind } from "../../plugin-api/src/types/synthetic-text.ts"
import type { CanonicalRequest } from "../llm/canonical-request.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import { NetworkClient, NetworkResponse, type NetworkTransport } from "../network/index.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"
import { SIBLING_REPO_ROOT } from "../test-utils/sibling-repo.ts"
import { fixtureSidebandOrNone, sidebandFixturePresent } from "../test-utils/sideband-fixture.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import { THINKING_OMITTED_TEXT } from "./cache.ts"
import {
  buildLocalCompactMessages,
  buildReplacementHistory,
  buildTailCompactMessages,
  COMPACTION_USER_MARKER,
  compactFocusFacts,
  extractPendingUserText,
  flattenHistoryForSummary,
  replaceMessagesInPlace,
} from "./context-compact.ts"
import { runCompact } from "./run-compact.ts"

/** The real codec (sibling checkout), else none. */
const SB = fixtureSidebandOrNone()

describe("replaceMessagesInPlace", () => {
  it("clears and repopulates the same array reference", () => {
    const messages: Message[] = [{ role: "user", content: "a" }]
    const next: Message[] = [
      { role: "user", content: "b" },
      { role: "assistant", content: "c" },
    ]
    replaceMessagesInPlace(messages, next)
    expect(messages).toEqual(next)
    expect(messages.length).toBe(2)
  })
})

describe("buildReplacementHistory", () => {
  it("maps portable rows to block-shaped Message[]", () => {
    const out = buildReplacementHistory([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ])
    expect(out).toEqual([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ])
  })
})

describe("buildLocalCompactMessages", () => {
  it.skipIf(!sidebandFixturePresent())("prepends a checkpoint and keeps a short tail", () => {
    const previous: Message[] = []
    for (let i = 0; i < 20; i++) {
      previous.push({ role: "user", content: `u${i}` })
      previous.push({ role: "assistant", content: `a${i}` })
    }
    const next = buildLocalCompactMessages(SB, {
      previous,
      summaryText: "Did the thing.",
      keepTail: 4,
      text: COMPACT_TEST_TEXT,
    })
    expect(next.length).toBe(5) // checkpoint + 4
    const first = next[0]
    expect(first.role).toBe("user")
    const text =
      typeof first.content === "string"
        ? first.content
        : first.content.map((b) => (b.type === "text" ? b.text : "")).join("")
    expect(text).toContain(COMPACTION_USER_MARKER)
    expect(text).toContain("Did the thing.")
  })

  it("does not start tail mid unpaired tool_use", () => {
    const previous: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
      },
      { role: "user", content: "later" },
    ]
    const next = buildLocalCompactMessages(SB, { previous, keepTail: 2 })
    // Leading unpaired tool_use assistant is dropped; user remains after checkpoint.
    expect(next.some((m) => m.role === "assistant")).toBe(false)
    expect(next.some((m) => m.role === "user" && JSON.stringify(m.content).includes("later"))).toBe(
      true,
    )
  })

  it("drops a trailing tool_use with no matching tool_result in the tail", () => {
    const previous: Message[] = [
      { role: "user", content: "u0" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "out1" }],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "pwd" } }],
      },
    ]
    const next = buildLocalCompactMessages(SB, { previous, keepTail: 1 })
    // Tail is just the dangling call, so only the checkpoint remains.
    expect(next.length).toBe(1)
    expect(next.some((m) => m.role === "assistant")).toBe(false)
  })

  it("shifts a leading orphan tool_result whose call was cut off", () => {
    const previous: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t0", name: "Bash", input: { command: "ls" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t0", content: "out0" }],
      },
      { role: "user", content: "later" },
    ]
    const next = buildLocalCompactMessages(SB, { previous, keepTail: 2 })
    // Orphan tool_result is shifted; plain user text remains after checkpoint.
    expect(next.some((m) => JSON.stringify(m.content).includes("tool_result"))).toBe(false)
    expect(next.some((m) => m.role === "user" && JSON.stringify(m.content).includes("later"))).toBe(
      true,
    )
  })

  it("keeps intact tool_use/tool_result pairs in the tail", () => {
    const previous: Message[] = [
      { role: "user", content: "u0" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "out1" }],
      },
      { role: "user", content: "later" },
    ]
    const next = buildLocalCompactMessages(SB, { previous, keepTail: 3 })
    expect(next.some((m) => JSON.stringify(m.content).includes('"id":"t1"'))).toBe(true)
    expect(next.some((m) => JSON.stringify(m.content).includes('"tool_use_id":"t1"'))).toBe(true)
    expect(next.some((m) => m.role === "user" && JSON.stringify(m.content).includes("later"))).toBe(
      true,
    )
  })
})

describe("extractPendingUserText", () => {
  it("returns trailing plain user text", () => {
    const messages: Message[] = [
      { role: "assistant", content: "ok" },
      { role: "user", content: "retry me" },
    ]
    expect(extractPendingUserText(messages)).toBe("retry me")
  })

  it("returns null for tool_result tails", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }],
      },
    ]
    expect(extractPendingUserText(messages)).toBeNull()
  })
})

describe("flattenHistoryForSummary", () => {
  it("includes roles and respects maxChars", () => {
    const messages: Message[] = [
      { role: "user", content: "hello world" },
      { role: "assistant", content: "hi" },
    ]
    const flat = flattenHistoryForSummary(messages, 10_000)
    expect(flat).toContain("USER:")
    expect(flat).toContain("hello world")
    const tiny = flattenHistoryForSummary(messages, 20)
    expect(tiny.length).toBeLessThanOrEqual(40)
  })
})

/** The checkpoint text of a rewrite (first message, text blocks joined). */
function checkpointOf(msgs: Message[]): string {
  const first = msgs[0]
  if (typeof first.content === "string") return first.content
  return first.content.map((b) => (b.type === "text" ? b.text : "")).join("")
}

/** A resolver that records each call and answers with the stub tag. */
function recordingResolver() {
  const calls: Array<{ kind: SyntheticKind; facts: SyntheticFacts }> = []
  return {
    calls,
    resolve(kind: SyntheticKind, facts: SyntheticFacts) {
      calls.push({ kind, facts })
      return COMPACT_TEST_TEXT.resolve(kind, facts)
    },
  }
}

function plainHistory(n: number): Message[] {
  const out: Message[] = []
  for (let i = 0; i < n; i++) {
    out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` })
  }
  return out
}

describe("compaction checkpoints use the synthetic text resolver (15d.3b)", () => {
  it.skipIf(!sidebandFixturePresent())(
    "no text: the checkpoint is the tag line only (tail and local)",
    () => {
      const prev = plainHistory(3)
      expect(checkpointOf(buildTailCompactMessages(SB, prev, 1))).toBe(
        `${COMPACTION_USER_MARKER} kind="tail" />`,
      )
      expect(checkpointOf(buildLocalCompactMessages(SB, { previous: prev, keepTail: 1 }))).toBe(
        `${COMPACTION_USER_MARKER} kind="local" />`,
      )
    },
  )

  it("R1: retained is the actual tail length, not keepTail", () => {
    const r = recordingResolver()
    const next = buildTailCompactMessages(SB, plainHistory(5), 10, r)
    expect(next.length).toBe(6)
    expect(r.calls).toEqual([{ kind: "compact.tail_checkpoint", facts: { retained: 5 } }])
    // A tool-pair trim shrinks the tail below keepTail too.
    const r2 = recordingResolver()
    const dangling: Message[] = [
      { role: "user", content: "u0" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t9", name: "Bash", input: { command: "ls" } }],
      },
    ]
    buildTailCompactMessages(SB, dangling, 2, r2)
    expect(r2.calls[0]?.facts).toEqual({ retained: 1 })
  })

  it("R2: summary and focus reach the plugin trimmed, and blank values are absent", () => {
    const r = recordingResolver()
    const prev = plainHistory(5)
    buildLocalCompactMessages(SB, { previous: prev, summaryText: " SUM \n", focus: " f ", text: r })
    buildLocalCompactMessages(SB, { previous: prev, summaryText: " ", focus: " f ", text: r })
    buildLocalCompactMessages(SB, { previous: prev, summaryText: " SUM \n", focus: "   ", text: r })
    expect(r.calls).toEqual([
      { kind: "compact.local_checkpoint", facts: { focus: "f", summary: "SUM" } },
      { kind: "compact.local_checkpoint", facts: { focus: "f" } },
      { kind: "compact.local_checkpoint", facts: { summary: "SUM" } },
    ])
    expect(compactFocusFacts(" f ")).toEqual({ focus: "f" })
    expect(compactFocusFacts("   ")).toEqual({})
    expect(compactFocusFacts(undefined)).toEqual({})
  })
})

/** The plugins' parity fixture: today's (pre-15d.3b) core bytes for every case. */
interface CompactFixture {
  marker: string
  entries: Array<{
    proposedKind: SyntheticKind
    cases: Array<{ args: unknown; facts: SyntheticFacts; text?: string; fullText?: string }>
  }>
}
const FIXTURE_PATH = join(SIBLING_REPO_ROOT, "tests", "text-parity", "fixtures", "compact.json")

describe.skipIf(!textFixturesPresent() || !existsSync(FIXTURE_PATH))(
  "compaction text bytes through the real provider (ma-turn-recovery-plugin)",
  () => {
    const marker = COMPACTION_USER_MARKER
    const stub =
      "The harness compacted the prior conversation locally. Continue from the retained recent turns below."

    it("R2 bytes: padded summary/focus and a blank summary give the pinned STE checkpoint text", () => {
      const text = fixtureSyntheticTextResolver()
      const prev = plainHistory(5)
      const padded = buildLocalCompactMessages(SB, {
        previous: prev,
        summaryText: " SUM \n",
        focus: " f ",
        keepTail: 2,
        text,
      })
      expect(checkpointOf(padded)).toBe(
        `${marker} kind="local" />\n## Context checkpoint\n\nFocus (verbatim): f\n\nSUM`,
      )
      const blank = buildLocalCompactMessages(SB, {
        previous: prev,
        summaryText: " ",
        focus: " f ",
        keepTail: 2,
        text,
      })
      expect(checkpointOf(blank)).toBe(
        `${marker} kind="local" />\n## Context checkpoint\n\nFocus (verbatim): f\n\n${stub}`,
      )
      const blankFocus = buildLocalCompactMessages(SB, {
        previous: prev,
        summaryText: " SUM \n",
        focus: "   ",
        text,
      })
      expect(checkpointOf(blankFocus)).toBe(
        `${marker} kind="local" />\n## Context checkpoint\n\nSUM`,
      )
      const summarySystem = (focus: string | undefined) =>
        text.resolve("compact.summary_system", compactFocusFacts(focus))
      expect(summarySystem(" f ")).toBe(
        `${summarySystem(undefined)}\n\nFocus for this compaction (verbatim): f`,
      )
      expect(summarySystem("   ")).toBe(summarySystem(undefined))
    })

    it("R1 bytes: keepTail=10 on a 5-message history says 5", () => {
      const next = buildTailCompactMessages(SB, plainHistory(5), 10, fixtureSyntheticTextResolver())
      expect(checkpointOf(next)).toBe(
        `${marker} kind="tail" />\n## Context checkpoint\n\nThe harness kept the last 5 message(s) verbatim. It dropped the older history.`,
      )
    })

    it("every parity fixture case is byte-equal through the core builders", () => {
      const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as CompactFixture
      expect(fixture.marker).toBe(marker)
      const text = fixtureSyntheticTextResolver()
      let checked = 0
      for (const entry of fixture.entries) {
        for (const c of entry.cases) {
          if (entry.proposedKind === "compact.summary_system") {
            const [focus] = c.args as [string?]
            expect(text.resolve(entry.proposedKind, compactFocusFacts(focus))).toBe(
              c.text as string,
            )
          } else if (entry.proposedKind === "compact.tail_checkpoint") {
            const a = c.args as { previousLength: number; keepTail: number }
            const got = buildTailCompactMessages(
              SB,
              plainHistory(a.previousLength),
              a.keepTail,
              text,
            )
            expect(checkpointOf(got)).toBe(c.fullText as string)
          } else {
            const a = c.args as { summaryText?: string; focus?: string }
            const got = buildLocalCompactMessages(SB, { previous: plainHistory(2), ...a, text })
            expect(checkpointOf(got)).toBe(c.fullText as string)
          }
          checked++
        }
      }
      expect(checked).toBe(12)
    })
  },
)

describe("compaction checkpoint with NO_SIDEBAND (design step 7)", () => {
  const prev: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
  const text = { resolve: () => "PROSE" }
  it("no codec: the tag is empty and the text is the prose alone (no separator)", () => {
    const tail = buildTailCompactMessages(NO_SIDEBAND, prev, 1, text)
    expect(tail[0]!.content).toEqual([
      { type: "text", text: "PROSE", sideband: { kind: "compaction" } },
    ])
    const local = buildLocalCompactMessages(NO_SIDEBAND, { previous: prev, keepTail: 1, text })
    expect(local[0]!.content).toEqual([
      { type: "text", text: "PROSE", sideband: { kind: "compaction" } },
    ])
  })
  it("no codec and no prose: an empty checkpoint text", () => {
    const tail = buildTailCompactMessages(NO_SIDEBAND, prev, 1)
    expect(tail[0]!.content).toEqual([{ type: "text", text: "", sideband: { kind: "compaction" } }])
  })
})

describe("runCompact no-thinking policy", () => {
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

  function historyWithThinking(): Message[] {
    return [
      {
        role: "user",
        content: [
          { type: "text", text: "inspect screenshot" },
          { type: "image", source: { type: "url", url: "https://example.test/a.png" } },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning 1", signature: "sig-secret-1" },
          { type: "redacted_thinking", data: "opaque-redacted-1" },
          { type: "text", text: "running tool" },
          { type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning 2", signature: "sig-secret-2" },
          { type: "redacted_thinking", data: "opaque-redacted-2" },
        ],
      },
      { role: "user", content: "continue" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning 3", signature: "sig-secret-3" },
          { type: "text", text: "final answer" },
        ],
      },
    ]
  }

  it("remote compaction drops thinking and redacted_thinking, keeps blocks, and fills all-thinking turns", async () => {
    const handle = registerTestProvider({
      id: "compact-nothink-remote-prov",
      displayName: "Compact NoThink Remote Prov",
      shortCode: "cnr",
      models: [{ id: "compact-nothink-remote-model" }],
    })
    let seenReq: CanonicalRequest | undefined
    handle.adapter.compact = async ({ req }) => {
      seenReq = req
      return { kind: "remote", replacementMessages: [{ role: "user", content: "compacted" }] }
    }
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages: historyWithThinking(),
      model: "compact-nothink-remote-model",
      providerId: "compact-nothink-remote-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "remote",
    })
    expect(stats.kind).toBe("remote")
    expect(seenReq).toBeDefined()
    expect(seenReq?.thinking).toBeUndefined()
    const allBlocks = seenReq!.messages.flatMap((m) => m.content)
    expect(allBlocks.some((b) => b.type === "thinking" || b.type === "redacted_thinking")).toBe(
      false,
    )
    expect(seenReq!.messages[0].content).toEqual([
      { type: "text", text: "inspect screenshot" },
      { type: "image", source: { kind: "url", url: "https://example.test/a.png" } },
    ])
    expect(seenReq!.messages[1].content).toEqual([
      { type: "text", text: "running tool" },
      { type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } },
    ])
    expect(seenReq!.messages[2].content).toEqual([
      { type: "tool_result", toolUseId: "t1", content: [{ type: "text", text: "file body" }] },
    ])
    expect(seenReq!.messages[3].content).toEqual([{ type: "text", text: THINKING_OMITTED_TEXT }])
    expect(seenReq!.messages[5].content).toEqual([{ type: "text", text: "final answer" }])
  })

  it("remote compaction emits non-empty placeholder when a non-thinking message becomes empty", async () => {
    const handle = registerTestProvider({
      id: "compact-empty-remote-prov",
      displayName: "Compact Empty Remote Prov",
      shortCode: "cer",
      models: [{ id: "compact-empty-remote-model" }],
    })
    let seenReq: CanonicalRequest | undefined
    handle.adapter.compact = async ({ req }) => {
      seenReq = req
      return { kind: "remote", replacementMessages: [{ role: "user", content: "compacted" }] }
    }
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages: [
        { role: "user", content: "" },
        { role: "assistant", content: [] },
        {
          role: "user",
          content: [
            {
              type: "document",
              source: { type: "text", media_type: "text/plain", data: "doc" },
            },
          ],
        },
        { role: "assistant", content: "done" },
      ],
      model: "compact-empty-remote-model",
      providerId: "compact-empty-remote-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "remote",
    })
    expect(stats.kind).toBe("remote")
    expect(seenReq!.messages[0].content).toEqual([{ type: "text", text: "(empty)" }])
    expect(seenReq!.messages[1].content).toEqual([{ type: "text", text: "(empty)" }])
    expect(seenReq!.messages[2].content).toEqual([{ type: "text", text: "(empty)" }])
    expect(seenReq!.messages[3].content).toEqual([{ type: "text", text: "done" }])
  })

  it("local summary compaction sends zero thinking or redacted_thinking blocks", async () => {
    const handle = registerTestProvider({
      id: "compact-nothink-local-prov",
      displayName: "Compact NoThink Local Prov",
      shortCode: "cnl",
      models: [{ id: "compact-nothink-local-model" }],
    })
    let seenReq: CanonicalRequest | undefined
    const origRun = handle.adapter.run.bind(handle.adapter)
    handle.adapter.run = async function* (req, model, ctx) {
      seenReq = req
      yield* origRun(req, model, ctx)
    }
    const transport: NetworkTransport = {
      id: "fake",
      request: async () =>
        new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          transport: { id: "fake", protocol: "h2" },
          body: sseBodyFromEvents([
            {
              type: "message_start",
              messageId: "msg_nt",
              modelId: "compact-nothink-local-model",
              initialUsage: { inputTokens: 1, outputTokens: 0 },
            },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "clean-summary" },
            { type: "text_stop", index: 0 },
            {
              type: "message_delta",
              stopReason: "end_turn",
              usage: { inputTokens: 1, outputTokens: 1 },
            },
            { type: "message_stop" },
          ]),
        }),
    }
    const stats = await runCompact({
      text: COMPACT_TEST_TEXT,
      lifecycle: NOOP_LIFECYCLE,
      messages: historyWithThinking(),
      model: "compact-nothink-local-model",
      providerId: "compact-nothink-local-prov",
      auth: { type: "api-key", token: "x" },
      reason: "manual",
      mode: "local",
      networkClient: new NetworkClient({ primary: transport }),
    })
    expect(stats.summaryError).toBeUndefined()
    expect(stats.summaryText).toBe("clean-summary")
    expect(seenReq).toBeDefined()
    expect(seenReq?.thinking).toBeUndefined()
    const allBlocks = seenReq!.messages.flatMap((m) => m.content)
    expect(allBlocks.some((b) => b.type === "thinking" || b.type === "redacted_thinking")).toBe(
      false,
    )
    const wireJson = JSON.stringify(seenReq!.messages)
    expect(wireJson).not.toContain("secret reasoning")
    expect(wireJson).not.toContain("sig-secret")
    expect(wireJson).not.toContain("opaque-redacted")
  })
})
