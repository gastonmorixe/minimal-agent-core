/**
 * Record shape and builder for `user_rollback` JSONL entries. Kept in its own
 * module so `session-store.ts` stays under the 810-line gate.
 *
 * @module session/user-rollback-record
 */

import type { UserRollback, UserRollbackReason } from "../sdk/ports.ts"

export type { UserRollback, UserRollbackReason }

/**
 * Durable rollback marker for trailing unsent or failed user content.
 * Pure metadata: does not mark the session as having real conversation.
 */
export interface UserRollbackRecord {
  kind: "user_rollback"
  ts: string
  reason: UserRollbackReason
  /** See {@link UserRollback.ids}. */
  ids?: string[]
}

/** Build a {@link UserRollbackRecord} for append-only JSONL persistence. */
export function buildUserRollbackRecord(
  rollback: UserRollback,
  now: Date = new Date(),
): UserRollbackRecord {
  const { reason, ids } = rollback
  return { kind: "user_rollback", ts: now.toISOString(), reason, ...(ids ? { ids } : {}) }
}
