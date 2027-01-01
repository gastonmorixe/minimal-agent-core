/**
 * Host adapter: bind the append-only {@link SessionStore} to the SDK
 * {@link SessionPersistence} port.
 *
 * {@link AgentCore} calls this port at turn boundaries (user submit, assistant
 * turn complete, tool result, notes, rewind markers) so every run, `--json`
 * included, is resumable.
 *
 * ### Tool-result persistence is owned elsewhere (no double write)
 *
 * `executeToolRound` — reused verbatim by the {@link ToolExecutorAdapter} —
 * ALREADY persists each tool_result via its own `ctx.store` reference, and it
 * does so with the raw-output blob pointer (`rawPath` / bytes / sha256).
 * AgentCore's port call, by contrast, only
 * knows the bare `ToolResultBlock`. If BOTH wrote, every tool result would be
 * persisted twice — once rich, once bare — corrupting replay.
 *
 * So this adapter's {@link SessionPersistenceAdapter.appendToolResult} is a
 * deliberate NO-OP: the executor adapter is the sole persister of tool_result
 * records that a tool run made. A result that core made itself, with no tool
 * run (the note for a tool call a kill cut off, or a call an abort skipped),
 * has no executor write. {@link SessionPersistenceAdapter.appendSyntheticToolResult}
 * writes it to the store, so a later load keeps it. Everything else
 * (user / assistant / note / rewind) is a straight-through delegate to the
 * store.
 *
 * @module adapters/session-persistence-adapter
 */

import type { ContentBlock, ToolResultBlock } from "../llm/messages.ts"
import type { SessionPersistence } from "../sdk/ports.ts"
import type { SessionStore, UserRecordOrigin } from "../session/session-store.ts"

/**
 * A {@link SessionPersistence} over a {@link SessionStore}.
 *
 * User / assistant / note / rewind records delegate straight to the store.
 * Tool-result records are intentionally NOT persisted here — the
 * {@link ToolExecutorAdapter}'s `executeToolRound` call owns that write with
 * the raw-blob pointer. See the module doc.
 */
export class SessionPersistenceAdapter implements SessionPersistence {
  constructor(private readonly store: SessionStore) {}

  /** The path of the session file. */
  get transcriptPath(): string {
    return this.store.path
  }

  /** Append a user prompt record. Returns the store-generated message id. */
  appendUser(content: string | ContentBlock[], origin?: UserRecordOrigin): string {
    return this.store.appendUser(content, undefined, origin)
  }

  /** Append a completed assistant turn (content + stop reason + usage). */
  appendAssistant(
    content: ContentBlock[],
    stopReason: string | null,
    usage?: { input_tokens?: number; output_tokens?: number },
    meta?: { providerMessageId?: string },
  ): void {
    this.store.appendAssistant(content, stopReason, usage, undefined, meta)
  }

  /**
   * NO-OP by design. Tool-result persistence is owned by the
   * {@link ToolExecutorAdapter} (via `executeToolRound`'s own `ctx.store`
   * write), which records the raw-blob pointer this bare-block signature
   * cannot carry. Writing here too would duplicate
   * every tool result on disk. Parameters are accepted to satisfy the port
   * but ignored. See the module doc.
   */
  appendToolResult(
    _result: ToolResultBlock,
    _rawBlob?: { path: string; bytes: number; sha256: string },
  ): void {
    // Intentionally empty — see module doc ("no double write").
  }

  /**
   * Write a tool result that core made itself, with no tool run. No executor
   * writes it, so this is its only write. See the module doc.
   */
  appendSyntheticToolResult(result: ToolResultBlock): void {
    this.store.appendToolResult(result)
  }

  /** Append a free-form note record. */
  appendNote(text: string): void {
    this.store.appendNote(text)
  }

  /** Append a rewind marker record. */
  appendRewind(toMsgId: string, droppedCount: number): void {
    this.store.appendRewind(toMsgId, droppedCount)
  }

  /** Append a durable compact checkpoint. Required for AgentCore resume folds. */
  appendCompact(rec: Parameters<NonNullable<SessionPersistence["appendCompact"]>>[0]): void {
    this.store.appendCompact(rec)
  }

  /** Append a round checkpoint (S50). */
  appendRoundCheckpoint(
    checkpoint: Parameters<NonNullable<SessionPersistence["appendRoundCheckpoint"]>>[0],
  ): void {
    this.store.appendRoundCheckpoint({
      round: checkpoint.round,
      ...(checkpoint.emptyReply && { emptyReply: checkpoint.emptyReply }),
      maxTokensStreak: checkpoint.streaks.maxTokens,
      interruptedStreak: checkpoint.streaks.interrupted,
      ...(checkpoint.streaks.notRun ? { notRunCount: checkpoint.streaks.notRun } : {}),
    })
  }

  /** Append a target-switch record. */
  appendTargetSwitch(
    target: Parameters<NonNullable<SessionPersistence["appendTargetSwitch"]>>[0],
  ): void {
    this.store.appendTargetSwitch(target)
  }

  /** Append a control-action audit record. */
  appendControlAction(
    entry: Parameters<NonNullable<SessionPersistence["appendControlAction"]>>[0],
  ): void {
    this.store.appendControlAction(entry)
  }

  /** Append a thinking-policy record. */
  appendThinkingPolicy(
    policy: Parameters<NonNullable<SessionPersistence["appendThinkingPolicy"]>>[0],
  ): void {
    this.store.appendThinkingPolicy(policy)
  }

  /** Append a durable `user_rollback` marker. */
  appendUserRollback(
    rollback: Parameters<NonNullable<SessionPersistence["appendUserRollback"]>>[0],
  ): void {
    this.store.appendUserRollback(rollback)
  }
}
