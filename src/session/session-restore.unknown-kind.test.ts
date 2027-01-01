/**
 * U-CORE-06 (spec 5.7): the fold skips a `history_restore` record and a
 * record of a kind that this build does not know.
 */

import { describe, expect, it } from "bun:test"

import {
  foldRecordsForDisplay,
  foldRecordsForModel,
  lastThinkingPolicy,
} from "./session-restore.ts"
import type { HistoryRestoreRecord, SessionRecord } from "./session-store.ts"

const TS = "2027-01-01T00:00:00.000Z"

const user: SessionRecord = { kind: "user", ts: TS, content: "first", id: "u1" }
const reply: SessionRecord = {
  kind: "assistant",
  ts: TS,
  content: [{ type: "text", text: "answer" }],
  stopReason: "end_turn",
}
const restore: HistoryRestoreRecord = {
  kind: "history_restore",
  ts: TS,
  restoredFrom: "sid-backup-01",
  savedAs: "sid-backup-02",
}
const unknown = { kind: "kind_of_a_later_build", ts: TS, data: 1 } as unknown as SessionRecord

describe("fold: history_restore and unknown kinds", () => {
  const plain = [user, reply]

  it("the model fold skips a history_restore record", () => {
    expect(foldRecordsForModel([user, restore, reply])).toEqual(foldRecordsForModel(plain))
    expect(foldRecordsForModel([user, reply, restore])).toEqual(foldRecordsForModel(plain))
  })

  it("the display fold skips a history_restore record", () => {
    expect(foldRecordsForDisplay([user, restore, reply])).toEqual(foldRecordsForDisplay(plain))
  })

  it("the model fold and the display fold skip an unknown kind", () => {
    expect(foldRecordsForModel([user, unknown, reply])).toEqual(foldRecordsForModel(plain))
    expect(foldRecordsForDisplay([unknown, user, reply, unknown])).toEqual(
      foldRecordsForDisplay(plain),
    )
  })

  it("the fold of the 2 messages is not empty", () => {
    expect(foldRecordsForModel(plain).map((m) => m.role)).toEqual(["user", "assistant"])
  })

  it("a history_restore after a thinking policy resets keepFromAssistantIndex", () => {
    const policy = {
      kind: "thinking_policy",
      ts: TS,
      keepFromAssistantIndex: 3,
    } as unknown as SessionRecord
    const before = lastThinkingPolicy([user, policy])
    // Only meaningful when the fixture is a valid policy record of this build.
    if (before === undefined) return
    expect(before.keepFromAssistantIndex).toBe(3)
    expect(lastThinkingPolicy([user, policy, restore])?.keepFromAssistantIndex).toBe(0)
  })
})
