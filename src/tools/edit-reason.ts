/** Failure reasons reported by the built-in Edit tool. */
const EDIT_REASONS = [
  "missing_read",
  "stale",
  "absent",
  "ambiguous",
  "no_op",
  "invalid_input",
  "lock_timeout",
  "lock_aborted",
  "lock_error",
  "lock_lost",
] as const

/** Stable code for an Edit failure, independent of its display text. */
export type EditReason = (typeof EDIT_REASONS)[number]

/** Check results from executors at the outcome boundary. */
export function isEditReason(value: unknown): value is EditReason {
  return EDIT_REASONS.some((reason) => reason === value)
}
