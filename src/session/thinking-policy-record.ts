/**
 * Record shape, runtime validator, and builder for `thinking_policy` JSONL
 * entries. Kept in its own module so `session-store.ts` stays under the
 * 810-line gate.
 *
 * @module session/thinking-policy-record
 */

import type { ThinkingLadderStep, ThinkingPolicyState } from "../sdk/ports.ts"

export type { ThinkingLadderStep, ThinkingPolicyState }

/**
 * Thinking-history policy transition record. Pure metadata: never folded
 * into model or display history, and does not mark the session as having real
 * conversation. The newest valid record gives the latched policy on resume,
 * and `SessionStore.fork` copies it verbatim.
 */
export interface ThinkingPolicyRecord extends ThinkingPolicyState {
  readonly kind: "thinking_policy"
  readonly ts: string
}

/** True when a parsed session record is a valid {@link ThinkingPolicyRecord}. */
export function isThinkingPolicyRecord(rec: unknown): rec is ThinkingPolicyRecord {
  if (typeof rec !== "object" || rec === null) return false
  const r = rec as Partial<Record<keyof ThinkingPolicyRecord, unknown>>
  if (r.kind !== "thinking_policy" || typeof r.ts !== "string") return false
  if (r.mode !== "strip" && r.mode !== "keep") return false
  if (r.ladderStep !== "keep" && r.ladderStep !== "strip" && r.ladderStep !== "strip_all") {
    return false
  }
  if (r.reason !== undefined && typeof r.reason !== "string") return false
  if (
    r.reprobeAfterCompactions !== undefined &&
    (typeof r.reprobeAfterCompactions !== "number" || !Number.isFinite(r.reprobeAfterCompactions))
  ) {
    return false
  }
  if (
    r.compactionsSinceLatch !== undefined &&
    (typeof r.compactionsSinceLatch !== "number" || !Number.isFinite(r.compactionsSinceLatch))
  ) {
    return false
  }
  if (
    r.keepFromAssistantIndex !== undefined &&
    (typeof r.keepFromAssistantIndex !== "number" ||
      !Number.isInteger(r.keepFromAssistantIndex) ||
      r.keepFromAssistantIndex < 0)
  ) {
    return false
  }
  if (!isOptionalNonNegativeNumber(r.ladderRetryCount)) return false
  if (!isOptionalNonNegativeNumber(r.nextLadderRetryAt)) return false
  if (!isOptionalNonNegativeNumber(r.ladderRetryDelayMs)) return false
  if (r.ladderRetryLimitReached !== undefined && typeof r.ladderRetryLimitReached !== "boolean") {
    return false
  }
  return true
}

/** True when `value` is absent, or a finite number that is not negative. */
function isOptionalNonNegativeNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0)
}

/** Build a normalized {@link ThinkingPolicyRecord} for append-only JSONL persistence. */
export function buildThinkingPolicyRecord(
  policy: Omit<ThinkingPolicyRecord, "kind" | "ts"> & { ts?: string },
  now: Date = new Date(),
): ThinkingPolicyRecord {
  return {
    kind: "thinking_policy",
    ts: policy.ts ?? now.toISOString(),
    mode: policy.mode,
    ladderStep: policy.ladderStep,
    ...(policy.reason !== undefined ? { reason: policy.reason } : {}),
    ...(policy.reprobeAfterCompactions !== undefined
      ? { reprobeAfterCompactions: policy.reprobeAfterCompactions }
      : {}),
    ...(policy.compactionsSinceLatch !== undefined
      ? { compactionsSinceLatch: policy.compactionsSinceLatch }
      : {}),
    ...(policy.keepFromAssistantIndex !== undefined
      ? { keepFromAssistantIndex: policy.keepFromAssistantIndex }
      : {}),
    ...(policy.ladderRetryCount !== undefined ? { ladderRetryCount: policy.ladderRetryCount } : {}),
    ...(policy.nextLadderRetryAt !== undefined
      ? { nextLadderRetryAt: policy.nextLadderRetryAt }
      : {}),
    ...(policy.ladderRetryDelayMs !== undefined
      ? { ladderRetryDelayMs: policy.ladderRetryDelayMs }
      : {}),
    ...(policy.ladderRetryLimitReached !== undefined
      ? { ladderRetryLimitReached: policy.ladderRetryLimitReached }
      : {}),
  }
}
