/**
 * The user input that the running turn added: the prompt and the turn notes
 * (the runaway note, the continue nudge, the wrap-up note). A rollback of a
 * failed turn removes exactly this input, in history by block identity and in
 * the session file by record id. Text that the host queued into a tool round
 * is not here: it was sent with that round, so it stays.
 *
 * @module sdk/turn-input
 */

import { rollbackPendingTurn } from "../agent/history-repair.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"

import type { SessionPersistence, UserRollback } from "./ports.ts"

/** Tracks what one turn added, and the rollback that waits for the next prompt. */
export class TurnInput {
  /** The added blocks, by identity. */
  private blocks: ContentBlock[] = []
  /** The ids of the `user` records. Empty with no session store. */
  private ids: string[] = []
  /** Written directly before the next `user` record, so an exit keeps the draft. */
  private pending: UserRollback | null = null

  /**
   * A new turn starts with `blocks`. Saves `record` (the blocks to persist),
   * after the rollback that waits, if any.
   */
  start(
    blocks: readonly ContentBlock[],
    record: ContentBlock[],
    store: Pick<SessionPersistence, "appendUser" | "appendUserRollback"> | null | undefined,
  ): void {
    this.blocks = []
    this.ids = []
    if (store && record.length > 0 && this.pending && store.appendUserRollback) {
      store.appendUserRollback(this.pending)
      this.pending = null
    }
    this.add(blocks, record.length > 0 ? store?.appendUser(record) : undefined)
  }

  /** The turn added a note: `blocks`, saved as record `id`. */
  add(blocks: readonly ContentBlock[], id: string | undefined): void {
    this.blocks.push(...blocks)
    if (id !== undefined) this.ids.push(id)
  }

  /** A resume took all trailing user text of the session file into the draft. */
  draftTaken(): void {
    this.pending = { reason: "draft_replaced" }
  }

  /**
   * The model answered. A draft that still waits (a `/continue` wrote no
   * prompt) is then not at the end of the session file, so nothing replaces it.
   */
  answered(): void {
    if (this.pending?.reason === "draft_replaced") this.pending = null
  }

  /** Remove the failed turn from `messages`. Returns whether anything changed. */
  undo(messages: Message[], aborted: boolean): boolean {
    const changed = rollbackPendingTurn(messages, this.blocks)
    if (changed && this.pending?.reason !== "draft_replaced") {
      // A rollback that still waits was not written: keep its ids too.
      const ids = [...(this.pending?.ids ?? []), ...this.ids]
      this.pending = { reason: aborted ? "turn_aborted" : "turn_error", ids }
    }
    return changed
  }
}
