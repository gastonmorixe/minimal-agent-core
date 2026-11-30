/**
 * Unit tests for the extracted history-repair helpers.
 *
 * `Agent.rollbackPendingTurn()` and `Agent.repairOrphanedToolUse()` delegate to
 * these. The Agent-level behavior is covered end-to-end in src/agent.test.ts;
 * here we pin the pure functions directly so the extraction has its own guard.
 */

import { describe, expect, it } from "bun:test"

import type { Message, ToolResultBlock } from "../client/types.ts"
import { appendUserTurn } from "../sdk/conversation-history.ts"
import { findToolPairingViolations } from "../sdk/tool-pairing.ts"

import {
  repairOrphanedToolUse,
  rollbackPendingTurn,
  type ToolResultSink,
} from "./history-repair.ts"

describe("rollbackPendingTurn", () => {
  it("pops a trailing plain-text user message", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
      { role: "user", content: [{ type: "text", text: "pending" }] },
    ]
    expect(rollbackPendingTurn(messages)).toBe(true)
    expect(messages.length).toBe(1)
    expect(messages[0].role).toBe("assistant")
  })

  it("refuses to discard a user message carrying tool_result blocks", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "ls" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok", is_error: false }],
      },
    ]
    expect(rollbackPendingTurn(messages)).toBe(false)
    expect(messages.length).toBe(2)
  })

  it("returns false (and no-ops) when history ends on an assistant turn", () => {
    const messages: Message[] = [{ role: "assistant", content: [{ type: "text", text: "done" }] }]
    expect(rollbackPendingTurn(messages)).toBe(false)
    expect(messages.length).toBe(1)
  })
})

describe("repairOrphanedToolUse", () => {
  it("synthesizes is_error tool_result blocks for orphaned tool_use", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "ls" } }],
      },
    ]
    const sunk: ToolResultBlock[] = []
    const store: ToolResultSink = { appendToolResult: (b) => sunk.push(b) }

    const blocks = repairOrphanedToolUse(messages, store)

    expect(blocks.length).toBe(1)
    expect(blocks[0]).toMatchObject({ type: "tool_result", tool_use_id: "call-1", is_error: true })
    // Persisted to the store exactly once, and does NOT mutate `messages`.
    expect(sunk.length).toBe(1)
    expect(messages.length).toBe(2)
  })

  it("returns [] when the trailing assistant turn has no tool_use", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "just text" }] },
    ]
    expect(repairOrphanedToolUse(messages, null)).toEqual([])
  })

  it("returns [] when history is empty or does not end on an assistant turn", () => {
    expect(repairOrphanedToolUse([], null)).toEqual([])
    expect(
      repairOrphanedToolUse([{ role: "user", content: [{ type: "text", text: "x" }] }], null),
    ).toEqual([])
  })

  describe("the tail fix (background promotion review M3 b)", () => {
    /** A kill cut off round 1: k1 has its result on disk, k2 has none. */
    const cutOff = (): Message[] => [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "k1", name: "Read", input: {} },
          { type: "tool_use", id: "k2", name: "Read", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "k1", content: "ok" }] },
    ]
    /** The first user turn of a new prompt, as `appendInitialUserTurn` builds it. */
    const withPrompt = (messages: Message[], repaired: ToolResultBlock[]): Message[] => {
      const copy = structuredClone(messages)
      appendUserTurn(copy, [...repaired, { type: "text", text: "next" }])
      return copy
    }

    it("old behavior: no repair, so the next request has no result for k2", () => {
      // Before the fix, the helper returned [] when the history ended in a
      // user message. The new prompt then joined that message.
      expect(findToolPairingViolations(withPrompt(cutOff(), []))).toEqual([
        { kind: "missing-result", toolUseId: "k2", at: 2 },
      ])
    })

    it("new behavior: k2 gets the aborted result, persisted, and the request pairs", () => {
      const messages = cutOff()
      const sunk: ToolResultBlock[] = []
      const blocks = repairOrphanedToolUse(messages, { appendToolResult: (b) => sunk.push(b) })
      expect(blocks).toMatchObject([{ type: "tool_result", tool_use_id: "k2", is_error: true }])
      expect(sunk).toEqual(blocks)
      // History is not mutated. The caller adds the blocks to the user turn.
      expect(messages).toEqual(cutOff())
      const sent = withPrompt(messages, blocks)
      expect(findToolPairingViolations(sent)).toEqual([])
      expect(sent[2]?.content).toMatchObject([
        { tool_use_id: "k1" },
        { tool_use_id: "k2" },
        { type: "text", text: "next" },
      ])
    })

    it("unchanged: a tail user message with text, or with every result, gets []", () => {
      const text = cutOff()
      ;(text[2]?.content as unknown[] | undefined)?.push({ type: "text", text: "draft" })
      expect(repairOrphanedToolUse(text, null)).toEqual([])
      const full = cutOff()
      ;(full[2]?.content as unknown[] | undefined)?.push({
        type: "tool_result",
        tool_use_id: "k2",
        content: "x",
      })
      expect(repairOrphanedToolUse(full, null)).toEqual([])
    })
  })

  it("tolerates a null store (no persistence, still returns blocks)", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-9", name: "Read", input: {} }],
      },
    ]
    const blocks = repairOrphanedToolUse(messages, null)
    expect(blocks.length).toBe(1)
    expect(blocks[0].tool_use_id).toBe("call-9")
  })
})
