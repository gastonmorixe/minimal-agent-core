/**
 * Record types of the rewind feature (contracts 1.1), and the 3 older record
 * types `UserRecord`, `RewindRecord` and `HistoryEditRecord`, which moved here from
 * `session-store.ts` for its max-lines budget.
 *
 * Types only: this file has no runtime code. `session-store.ts` exports each
 * type again, so a caller can import from either file.
 *
 * @module session/rewind-records
 */

import type { PromptSource } from "../../plugin-api/src/types/plugin.ts"
import type { ContentBlock } from "../llm/messages.ts"

/**
 * Where a user record came from.
 *
 * A record is "typed" when `source` is `user`, `command` or `expand`. Each
 * other value is not typed. A record with no origin is an old record.
 */
export interface UserRecordOrigin {
  /** The prompt source, or `harness` for a text that the harness wrote itself. */
  source: PromptSource | "harness"
  /** The label of an inject, for example `cron:<id>`, `intercom` or `bgjob:<id>`. */
  injectSource?: string
  /** True when the text went into a turn that was already in progress. */
  midTurn?: boolean
}

/** One user prompt of the session. */
export interface UserRecord {
  kind: "user"
  ts: string
  /** Same shape we push onto `Agent.messages`: string OR content blocks. */
  content: string | ContentBlock[]
  /**
   * Stable unique id for this user prompt. Generated at write time. Used as
   * the target by `RewindRecord.to`. Optional for backward compat with
   * sessions written before this field existed.
   */
  id?: string
  /** Where the prompt came from. Absent on a record of an older build. */
  origin?: UserRecordOrigin
}

/** The counts of the records that one rewind or one undo removed. */
export interface RemovedCounts {
  /** The number of removed prompts. */
  prompts: number
  /** The number of removed replies. */
  replies: number
  /** The number of removed tool calls. */
  toolCalls: number
  /** The timestamp of the first removed record. */
  firstTs: string
  /** The timestamp of the last removed record. */
  lastTs: string
  /** The number of the first removed prompt. 0 when core counted the records itself. */
  firstNumber: number
  /** The number of the last removed prompt. 0 when core counted the records itself. */
  lastNumber: number
}

/** The description of the removed part, which the caller gives. */
export interface RemovedSummary {
  /** The counts of the removed records. */
  counts: RemovedCounts
  /** The start of the first removed prompt: 200 characters maximum. */
  firstText?: string
  /** The start of the last removed prompt: 200 characters maximum. */
  lastText?: string
}

/** The note for the model about a rewind or an undo. */
export interface RewindNote {
  /** The number of the first removed prompt. */
  firstRemoved: number
  /** The number of the last removed prompt. */
  lastRemoved: number
  /** The paths of the files that the act did not change back. */
  filesThatStay: readonly string[]
  /** The full text of the note. */
  text?: string
}

/**
 * The state of the session tail that the caller saw.
 *
 * The act is refused with the code `changed` when the file differs.
 */
export interface RewindExpect {
  /** The number of records after the target. */
  tailRecords: number
  /** The timestamp of the last record, or `null` when the tail is empty. */
  lastTs: string | null
}

/**
 * Rewind marker. When folding records into the live `messages[]`, encountering
 * a rewind drops every message after the target user prompt (the prompt with
 * `id === to` is KEPT). Multiple rewinds compose: each operates on the
 * already-folded message list at that point in the log.
 *
 * The rewind itself is metadata: it is NOT a message. `droppedCount` is
 * informational (used by the replay renderer to show "M messages discarded").
 */
export interface RewindRecord {
  kind: "rewind"
  ts: string
  /** `UserRecord.id` of the prompt to rewind to. That prompt is kept. */
  to: string
  /** Number of dropped records, for replay/UX. Not load-bearing. */
  droppedCount: number
}

/**
 * Durable audit marker emitted immediately before a replacement prompt follows
 * a history edit. The selected original prompt is excluded from the active
 * JSONL, so this record links the edited timeline to its full backup.
 */
export interface HistoryEditRecord {
  kind: "history_edit"
  ts: string
  targetUserId: string
  backupSid: string
  droppedRecordCount: number
  /** The rewind flow: `send` when a prompt follows, `stop` when none does. */
  mode?: "send" | "stop"
  /** The counts of the removed records. */
  removed?: RemovedCounts
  /** The note that the next user record must carry to the model. */
  notePending?: RewindNote
}

/**
 * The marker that an undo writes after it puts a removed chat back.
 *
 * Metadata only: no fold puts it into the model history or the display
 * history, and it does not count as conversation content.
 */
export interface HistoryRestoreRecord {
  kind: "history_restore"
  ts: string
  /** The id of the removed chat that is active again. */
  restoredFrom: string
  /** The id of the saved copy of the chat that was active before the undo. */
  savedAs: string
  /** The counts of the chat that the undo saved. */
  removed?: RemovedCounts
  /** The note that the next user record must carry to the model. */
  notePending?: RewindNote
}
