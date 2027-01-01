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

import { HOOK_CONTEXT_KIND } from "./hook-context.ts"
import type { SessionPersistence, UserRecordOrigin, UserRollback } from "./ports.ts"

/** The longest `injectSource` label, in characters. */
const MAX_LABEL = 64

/**
 * The origin of a `user` record that holds only text of the harness. The mark
 * of the first marked block gives the label: `hook:<id>` for hook context
 * (`hook` when the hook has no id), else the kind of the block.
 *
 * @param blocks - The blocks of the record.
 * @returns The origin, with no label when no block has a mark.
 */
export function harnessOrigin(blocks: readonly ContentBlock[]): UserRecordOrigin {
  for (const b of blocks) {
    if (b.type !== "text" || !b.sideband) continue
    const { kind, origin } = b.sideband
    const hook = origin ? `hook:${origin}` : "hook"
    const label = kind === HOOK_CONTEXT_KIND ? hook : kind
    return { source: "harness", injectSource: label.slice(0, MAX_LABEL) }
  }
  return { source: "harness" }
}

/** Tracks what one turn added, and the rollback that waits for the next prompt. */
export class TurnInput {
  /** Receipts stay in memory. After restart the producer can replay an unconfirmed batch. */
  private readonly receipts = new Map<ContentBlock, (outcome: "answered" | "discarded") => void>()

  track(block: ContentBlock, settle: (outcome: "answered" | "discarded") => void): void {
    this.receipts.set(block, settle)
  }

  /** A retry can keep the previous input. Only settle blocks that left history or got an answer. */
  reconcile(messages: readonly Message[], answered = false): void {
    // An answer closes the whole pending input, even with no receipts.
    // This includes a completed empty turn, not an intermediate empty reply.
    if (answered) {
      this.blocks = []
      this.ids = []
    }
    if (!this.receipts.size) return
    for (const [block, settle] of this.receipts) {
      const retained = messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content.includes(block),
      )
      if (retained && !answered) continue
      this.receipts.delete(block)
      try {
        settle(retained ? "answered" : "discarded")
      } catch {
        // A producer must not change the turn result or stop later receipts.
      }
    }
  }

  /** The added blocks, by identity. */
  private blocks: ContentBlock[] = []
  /** The ids of the `user` records. Empty with no session store. */
  private ids: string[] = []
  /** Written directly before the next `user` record, so an exit keeps the draft. */
  private pending: UserRollback | null = null

  /**
   * A new turn starts with `blocks`. Saves `record` (the blocks to persist),
   * after the rollback that waits, if any. `origin` tells who wrote the prompt.
   */
  start(
    blocks: readonly ContentBlock[],
    record: ContentBlock[],
    store: Pick<SessionPersistence, "appendUser" | "appendUserRollback"> | null | undefined,
    origin?: UserRecordOrigin,
  ): void {
    // A retry can extend an unanswered turn. Its rollback must cover both
    // inputs, by block identity in memory and by record id on disk.
    if (this.pending) {
      this.blocks = []
      this.ids = []
    }
    if (store && record.length > 0 && this.pending && store.appendUserRollback) {
      store.appendUserRollback(this.pending)
      this.pending = null
    }
    this.add(blocks, record.length > 0 ? store?.appendUser(record, origin) : undefined)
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
  answered(messages: readonly Message[], answer: readonly ContentBlock[]): void {
    const delivered = answer.some(
      (b) => b.type === "tool_use" || (b.type === "text" && b.text.trim() !== ""),
    )
    this.reconcile(messages, delivered)
    if (this.pending?.reason === "draft_replaced") this.pending = null
  }

  /** Remove the failed turn from `messages`. Returns whether anything changed. */
  undo(messages: Message[], aborted: boolean): boolean {
    const changed = rollbackPendingTurn(messages, this.blocks)
    this.reconcile(messages)
    if (changed && this.pending?.reason !== "draft_replaced") {
      // A rollback that still waits was not written: keep its ids too.
      const ids = [...(this.pending?.ids ?? []), ...this.ids]
      this.pending = { reason: aborted ? "turn_aborted" : "turn_error", ids }
    }
    return changed
  }
}
