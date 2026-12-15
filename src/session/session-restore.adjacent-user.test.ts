// F14 (spec S7): restore of two adjacent user messages. Live, the harness
// joins them in one message (`appendUserTurn`), earlier text first. Restore
// must give the same history. The earlier text goes only when the later
// message starts with a `turn-aborted` marker and the run before it holds no
// tool_result (live `rollbackPendingTurn` popped it).
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"

import {
  foldRecordsForDisplay,
  foldRecordsForModel,
  loadSessionFromText,
  repairMessages,
} from "./session-restore.ts"
import { parseLines, type SessionRecord } from "./session-store.ts"
import { collapseAdjacentUsers } from "./user-run-collapse.ts"

const TS = "2026-12-15T00:00:00.000Z"

function text(t: string, kind?: string): ContentBlock {
  return kind ? { type: "text", text: t, sideband: { kind } } : { type: "text", text: t }
}

function result(id: string): ToolResultBlock {
  return { type: "tool_result", tool_use_id: id, content: "ok", is_error: false }
}

function user(content: string | ContentBlock[]): SessionRecord {
  return { kind: "user", ts: TS, content }
}

function assistant(content: ContentBlock[]): SessionRecord {
  return { kind: "assistant", ts: TS, content, stopReason: "end_turn" }
}

function toolUse(id: string): SessionRecord {
  const block: ToolUseBlock = { type: "tool_use", id, name: "Bash", input: {} }
  return { kind: "assistant", ts: TS, content: [block], stopReason: "tool_use" }
}

function toolResult(id: string): SessionRecord {
  return { kind: "tool_result", ts: TS, tool_use_id: id, content: "ok", isError: false }
}

function restore(records: SessionRecord[]): Message[] {
  return repairMessages(foldRecordsForModel(records))
}

/** A short form of a block, to compare a message in one line. */
function shape(b: ContentBlock): string {
  if (b.type === "tool_result") return `result:${b.tool_use_id}`
  if (b.type === "text") return b.text
  return b.type
}

function blocksOf(msg: Message | undefined): string[] {
  if (!msg) return []
  if (typeof msg.content === "string") return [msg.content]
  return msg.content.map(shape)
}

function noAdjacentUsers(messages: Message[]): boolean {
  return messages.every(
    (m, i) => i === 0 || !(m.role === "user" && messages[i - 1].role === "user"),
  )
}

const ABORTED = "turn-aborted"
const RESUMED = "session-resumed"

describe("F14 adjacent user merge", () => {
  it("keeps typed text and every digest after a tool round (T2)", () => {
    const out = restore([
      user("go"),
      toolUse("u1"),
      toolResult("u1"),
      user([text("typed")]),
      user([text("tasks", "tasks"), text("A38 digest")]),
      user([text("tasks", "tasks"), text("A39 digest")]),
      assistant([text("ok")]),
    ])
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(blocksOf(out[2])).toEqual([
      "result:u1",
      "typed",
      "tasks",
      "A38 digest",
      "tasks",
      "A39 digest",
    ])
  })

  it("keeps the first prompt before a session-resumed marker (T3)", () => {
    const out = restore([
      user([text("prompt P")]),
      { kind: "target_switch", ts: TS, model: "m2", discardedThinking: false },
      user([text("resumed", RESUMED), text("policy", "policy")]),
      assistant([text("ok")]),
    ])
    expect(out.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(blocksOf(out[0])).toEqual(["prompt P", "resumed", "policy"])
  })

  it("keeps a task prompt before the wrap-up note (T4)", () => {
    const out = restore([
      user([text("tasks", "tasks"), text("task T")]),
      user([text("wrap up now", "wrap-up")]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[0])).toEqual(["tasks", "task T", "wrap up now"])
  })

  it("drops the earlier text when the later starts with turn-aborted (T5)", () => {
    const out = restore([
      user("go"),
      assistant([text("ok")]),
      user([text("X")]),
      user([text("aborted", ABORTED), text("X extended")]),
      assistant([text("ok")]),
    ])
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(blocksOf(out[2])).toEqual(["aborted", "X extended"])
  })

  it("drops a chain of aborted resends down to the last one", () => {
    const out = restore([
      user([text("A")]),
      user([text("aborted", ABORTED), text("B")]),
      user([text("aborted", ABORTED), text("C")]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[0])).toEqual(["aborted", "C"])
  })

  it("keeps aborted resends after a tool round, as live did (T5b)", () => {
    const out = restore([
      user("go"),
      toolUse("u1"),
      toolResult("u1"),
      user([text("aborted", ABORTED), text("X")]),
      user([text("aborted", ABORTED), text("X2")]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[2])).toEqual(["result:u1", "aborted", "X", "aborted", "X2"])
  })

  it("keeps a duplicate digest after a tool round (no dedupe)", () => {
    const out = restore([
      user("go"),
      toolUse("u1"),
      toolResult("u1"),
      user([text("digest D")]),
      user([text("digest D")]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[2])).toEqual(["result:u1", "digest D", "digest D"])
  })

  it("keeps the prompt before two session-resumed markers", () => {
    const out = restore([
      user([text("prompt P")]),
      user([text("resumed", RESUMED)]),
      user([text("resumed", RESUMED)]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[0])).toEqual(["prompt P", "resumed", "resumed"])
  })

  it("keeps an abandoned prompt before /login (no marker, T7 changed)", () => {
    const out = restore([user([text("A")]), user([text("/login")]), assistant([text("ok")])])
    expect(blocksOf(out[0])).toEqual(["A", "/login"])
  })

  it("keeps the session context between a tool_result and a queued text (T8b)", () => {
    const out = restore([
      user("go"),
      toolUse("u1"),
      toolResult("u1"),
      user([text("session ctx", "session-context")]),
      user([text("queued")]),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[2])).toEqual(["result:u1", "session ctx", "queued"])
  })

  it("puts every tool_result first, then the earlier rest, then the later rest (T8)", () => {
    const out = collapseAdjacentUsers(
      [
        { role: "user", content: [result("a"), text("one")] },
        { role: "user", content: [result("b"), text("two")] },
      ],
      NO_SIDEBAND,
      () => false,
    )
    expect(out).toHaveLength(1)
    expect(blocksOf(out[0])).toEqual(["result:a", "result:b", "one", "two"])
  })

  it("reads string content on both sides as text (E3)", () => {
    const out = restore([
      user("go"),
      assistant([text("ok")]),
      user("A"),
      user("B"),
      assistant([text("ok")]),
    ])
    expect(blocksOf(out[2])).toEqual(["A", "B"])
  })

  it("keeps an image block of the earlier message (E8)", () => {
    const image: ContentBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AA==" },
    }
    const out = restore([user([image, text("look")]), user([text("more")]), assistant([])])
    expect(blocksOf(out[0])).toEqual(["image", "look", "more"])
  })

  it("does not change a history with no adjacent user messages (T12)", () => {
    const records = [user("a"), assistant([text("b")]), user("c"), assistant([text("d")])]
    expect(restore(records)).toEqual(foldRecordsForModel(records))
  })
})

describe("F14 fixture: adjacent user pairs in the real record shape", () => {
  const raw = readFileSync(join(import.meta.dir, "fixtures", "adjacent-user-pairs.jsonl"), "utf8")

  it("restores every pair with no loss of the earlier text (6.3)", () => {
    const loaded = loadSessionFromText(raw)
    expect(noAdjacentUsers(loaded.messages)).toBe(true)
    const all = loaded.messages.flatMap(blocksOf)
    for (const t of [
      "first prompt P1",
      "typed while busy",
      "digest A9 finished",
      "plan two",
      "abandoned A",
      "/login",
    ]) {
      expect(all).toContain(t)
    }
    // The abort resend dropped the first plan, as live did.
    expect(all).not.toContain("plan one")
    expect(blocksOf(loaded.messages[0])).toEqual(["first prompt P1", "resumed", "policy"])
    expect(loaded.pendingDraft).toBeNull()
  })

  it("does not change the display history (T10)", () => {
    const loaded = loadSessionFromText(raw)
    expect(loaded.displayMessages).toEqual(foldRecordsForDisplay(parseLines(raw).records))
  })

  it("takes both texts of a trailing pair into the draft (E4)", () => {
    const lines = raw.trimEnd().split("\n")
    const cut = lines.findIndex((l) => l.includes('"id":"u9"'))
    const loaded = loadSessionFromText(lines.slice(0, cut + 1).join("\n"))
    expect(loaded.pendingDraft).toBe("abandoned A\n\n/login")
    expect(noAdjacentUsers(loaded.messages)).toBe(true)
    expect(loaded.messages.at(-1)?.role).toBe("assistant")
  })
})
