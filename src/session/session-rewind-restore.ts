/**
 * Undo, the list of removed chats, and the sweep (contracts 1.3, spec 5.3).
 *
 * Wave 0 stub: each function returns `handler_unavailable`, an empty list or
 * zero counts, and writes nothing. WP-C3 owns the real code.
 *
 * @module session/session-rewind-restore
 */

import type { RemovedChatInfo } from "./removed-index.ts"
import type { RemovedSummary, RewindExpect, RewindNote } from "./rewind-records.ts"
import type { RewindDeps, RewindDone, RewindFailure } from "./session-rewind.ts"

/** The input of {@link restoreRemovedChat}. */
export interface RestoreRemovedChatInput {
  sid: string
  removedChatId: string
  expect: RewindExpect
  /** The description of the active chat, which the call saves first. */
  removed?: RemovedSummary
  note?: RewindNote
}

/** The result of {@link sweepRewindLeftovers}. */
export interface RewindSweepResult {
  /** The number of removed temporary files. */
  tmpRemoved: number
  /** True when the sweep removed a stale lock. */
  lockRemoved: boolean
  /** The number of sidecar lines that the sweep added. */
  linesAdded: number
}

/**
 * Make a removed chat the active chat again. The active chat is saved first.
 *
 * Wave 0 stub.
 *
 * @param _input - The session, the removed chat and the expected tail
 * @param _deps - The injected parts
 * @returns `handler_unavailable`
 */
export function restoreRemovedChat(
  _input: RestoreRemovedChatInput,
  _deps?: RewindDeps,
): RewindDone | RewindFailure {
  return {
    ok: false,
    code: "handler_unavailable",
    message: "undo is not available in this build",
  }
}

/**
 * List the removed chats of `sid`, newest first.
 *
 * Wave 0 stub.
 *
 * @returns An empty list
 */
export function listRemovedChats(_sid: string, _deps?: { dir?: string }): RemovedChatInfo[] {
  return []
}

/**
 * Remove what a crashed rewind left behind: old temporary files and a stale
 * lock. Add a sidecar line for each saved copy that has none.
 *
 * Wave 0 stub: it reads nothing and removes nothing.
 *
 * @returns Zero counts
 */
export function sweepRewindLeftovers(
  _sid: string,
  _deps?: { dir?: string; now?: () => Date; pidAlive?: (pid: number) => boolean },
): RewindSweepResult {
  return { tmpRemoved: 0, lockRemoved: false, linesAdded: 0 }
}
