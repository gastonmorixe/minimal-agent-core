/**
 * Tests for context_length_exceeded auto-compact recovery.
 */
import { afterEach, describe, expect, it } from "bun:test"

import type { Message } from "../llm/messages.ts"

import { tryRecoverContextExceeded } from "./context-exceeded-recovery.ts"

const EXCEEDED =
  "Responses error: context_length_exceeded — Your input exceeds the context window of this model."

describe("tryRecoverContextExceeded", () => {
  const prev = process.env.MINIMAL_AGENT_AUTO_COMPACT
  afterEach(() => {
    if (prev === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
    else process.env.MINIMAL_AGENT_AUTO_COMPACT = prev
  })

  it("is a no-op for non-context errors", async () => {
    const r = await tryRecoverContextExceeded(
      { compact: async () => ({ kind: "local", messagesBefore: 1, messagesAfter: 1 }) },
      "network socket closed",
    )
    expect(r.shouldRetry).toBe(false)
    expect(r.notices).toEqual([])
  })

  it("returns advice when auto-compact is disabled", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "0"
    let called = false
    const r = await tryRecoverContextExceeded(
      {
        getModel: () => "test-model-1",
        compact: async () => {
          called = true
          return { kind: "local", messagesBefore: 9, messagesAfter: 2 }
        },
      },
      EXCEEDED,
    )
    expect(called).toBe(false)
    expect(r.shouldRetry).toBe(false)
    expect(r.notices.some((n) => typeof n === "object" && n.kind === "context-exceeded")).toBe(true)
  })

  it("compacts and returns retry text for pending user turns", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const history: Message[] = [
      { role: "assistant", content: "prior" },
      { role: "user", content: "please continue the refactor" },
    ]
    const r = await tryRecoverContextExceeded(
      {
        getModel: () => "test-model-1",
        history: () => history,
        compact: async () => ({ kind: "remote", messagesBefore: 40, messagesAfter: 3 }),
      },
      EXCEEDED,
    )
    expect(r.shouldRetry).toBe(true)
    expect(r.retryText).toBe("please continue the refactor")
    expect(r.notices[0]).toEqual({
      kind: "auto_compacted",
      compactKind: "remote",
      messagesBefore: 40,
      messagesAfter: 3,
    })
    expect(r.notices[1]).toEqual({ kind: "retrying_failed_turn" })
  })

  it("does not promote attachment text to user input after an overflow", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const attachment = {
      type: "text" as const,
      sideband: { kind: "intercom-inbox" },
      text: "x".repeat(64 * 1024),
    }
    const compact = async () => ({ kind: "local" as const, messagesBefore: 20, messagesAfter: 7 })
    const result = await tryRecoverContextExceeded(
      {
        compact,
        messages: [{ role: "user", content: [attachment, { type: "text", text: "retry me" }] }],
      },
      EXCEEDED,
    )
    expect(result.retryText?.length).toBe(8)
    expect(result.retryText).toBe("retry me")
    const only = await tryRecoverContextExceeded(
      { compact, messages: [{ role: "user", content: [attachment] }] },
      EXCEEDED,
    )
    expect(only.shouldRetry).toBe(false)
    expect(only.retryText).toBeNull()
  })

  it("does not requeue after an unchanged overflow compact", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const result = await tryRecoverContextExceeded(
      {
        messages: [{ role: "user", content: "retry me" }],
        compact: async () => ({ kind: "local", messagesBefore: 7, messagesAfter: 7 }),
      },
      EXCEEDED,
    )
    expect(result.shouldRetry).toBe(false)
    expect(result.retryText).toBeNull()
    expect(result.notices.at(-1)?.kind).toBe("context-exceeded")
  })

  it("counts the UTF-8 cost of the queued retry and preserves literal user tags", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const text = "<attachment>café</attachment>"
    const run = (bytesSaved: number) =>
      tryRecoverContextExceeded(
        {
          messages: [{ role: "user", content: [{ type: "text", text }] }],
          compact: async () => ({ kind: "local", messagesBefore: 8, messagesAfter: 7, bytesSaved }),
        },
        EXCEEDED,
      )
    expect((await run(Buffer.byteLength(text))).shouldRetry).toBe(false)
    expect((await run(Buffer.byteLength(text) + 1)).retryText).toBe(text)
  })

  it("surfaces compact failures without retry", async () => {
    process.env.MINIMAL_AGENT_AUTO_COMPACT = "1"
    const r = await tryRecoverContextExceeded(
      {
        history: () => [{ role: "user", content: "x" }],
        compact: async () => {
          throw new Error("compact endpoint 500")
        },
      },
      EXCEEDED,
    )
    expect(r.shouldRetry).toBe(false)
    expect(r.notices[0]).toEqual({
      kind: "auto_compact_failed",
      cause: { message: "compact endpoint 500" },
    })
  })
})
