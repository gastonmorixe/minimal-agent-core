// Spec S2 T4, T5, T8b: one `user` record per round (S2 4.1) restores every
// block that the model saw, in that order, and a marked (harness) block never
// goes to `pendingDraft`. These cases live in their own file because
// `session-restore.test.ts` is at the 810-line gate.
import { describe, expect, it } from "bun:test"

import type { ContentBlock } from "../client/types.ts"
import { fixtureSidebandOrNone } from "../test-utils/sideband-fixture.ts"

import { loadSessionFromText } from "./session-restore.ts"

const SB = fixtureSidebandOrNone()

const META = JSON.stringify({
  kind: "meta",
  formatVersion: 1,
  sid: "ma-s2-round",
  createdAt: "t",
  model: "m",
  cwd: "/x",
  systemHash: "h",
  toolsHash: "h",
  agentVersion: "v",
})
const STARTED = JSON.stringify({ kind: "user", ts: "t", content: "go" })
const TOOL_USE = JSON.stringify({
  kind: "assistant",
  ts: "t",
  content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: {} }],
  stopReason: "tool_use",
})
const TOOL_RESULT = JSON.stringify({
  kind: "tool_result",
  ts: "t",
  tool_use_id: "tu_1",
  content: "ok",
  isError: false,
})
const ASSISTANT_DONE = JSON.stringify({
  kind: "assistant",
  ts: "t",
  content: [{ type: "text", text: "done" }],
  stopReason: "end_turn",
})

const record = (content: unknown[]): string => JSON.stringify({ kind: "user", ts: "t", content })

const shape = (b: ContentBlock): string =>
  b.type === "tool_result" ? `result:${b.tool_use_id}` : b.type === "text" ? b.text : b.type

/** The restored user message that holds the tool result of `tu_1`. */
function roundMessage(text: string): ContentBlock[] {
  const loaded = loadSessionFromText(text, { sideband: SB })
  const round = loaded.messages.find(
    (m) => m.role === "user" && JSON.stringify(m.content).includes("tu_1"),
  )
  return (round?.content ?? []) as ContentBlock[]
}

describe("S2 4.1: restore of one round's `user` record", () => {
  it("tool_result, user([echo, queued]) restores [tool_result, echo, queued] (T4)", () => {
    const text = [
      META,
      STARTED,
      TOOL_USE,
      TOOL_RESULT,
      record([
        { type: "text", text: "ECHO", sideband: { kind: "memory-saved" } },
        { type: "text", text: "QUEUED" },
      ]),
      ASSISTANT_DONE,
    ].join("\n")
    expect(roundMessage(text).map(shape)).toEqual(["result:tu_1", "ECHO", "QUEUED"])
  })

  it("a trailing `user` record with only a marked block keeps the block and pendingDraft is null (T5)", () => {
    const text = [
      META,
      STARTED,
      TOOL_USE,
      TOOL_RESULT,
      record([{ type: "text", text: "Mailbox update for A1: X", sideband: { kind: "mailbox" } }]),
    ].join("\n")
    const loaded = loadSessionFromText(text, { sideband: SB })
    expect(loaded.pendingDraft).toBeNull()
    expect(JSON.stringify(loaded.messages)).toContain("Mailbox update for A1: X")
  })

  it("T8b: session ctx, a pushed block and queued text in ONE record restore in that order", () => {
    // The exact shape core writes after S2 4.1: one `appendUser` call.
    const text = [
      META,
      STARTED,
      TOOL_USE,
      TOOL_RESULT,
      record([
        { type: "text", text: "CTX", sideband: { kind: "policy" } },
        { type: "text", text: "MAILBLOCK", sideband: { kind: "mailbox" } },
        { type: "text", text: "QUEUED" },
      ]),
      ASSISTANT_DONE,
    ].join("\n")
    expect(roundMessage(text).map(shape)).toEqual(["result:tu_1", "CTX", "MAILBLOCK", "QUEUED"])
    expect(loadSessionFromText(text, { sideband: SB }).pendingDraft).toBeNull()
  })

  it("an old plain mailbox block still goes to pendingDraft (back compat, S2 7.5)", () => {
    const text = [
      META,
      STARTED,
      TOOL_USE,
      TOOL_RESULT,
      record([{ type: "text", text: "Mailbox update for A1: X" }]),
    ].join("\n")
    const loaded = loadSessionFromText(text, { sideband: SB })
    expect(loaded.pendingDraft).toBe("Mailbox update for A1: X")
  })
})
