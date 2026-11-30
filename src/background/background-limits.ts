/**
 * Core hard caps of background promotion (proposal section 6.4).
 *
 * These are compile-time constants. They always win over the user config and
 * the plugin manifest. Core keeps caps only for the values that it enforces,
 * and only for resources: the auto-promote floor and the bytes that job
 * results put into the context.
 *
 * There is no cap on a count of jobs, on a job lifetime, on a count of idle
 * runs or on a count of pending results (rev 5, E1 to E3). Do not add one.
 * The job timeout and the job log limits belong to the job service plugin.
 *
 * @module background/background-limits
 */

import { MAX_TOOL_OUTPUT_BYTES } from "../tools/truncation-parts.ts"

/**
 * The smallest auto-promote delay. It is below the Bash default foreground
 * timeout (120 s), so auto-promote can work for Bash.
 */
export const AUTO_PROMOTE_MIN_MS = 30_000

/** The largest auto-promote delay (below the Bash maximum timeout). */
export const AUTO_PROMOTE_MAX_MS = 540_000

/**
 * The largest completion of one job that goes into the context, in bytes.
 * The same value as the core tool-output clamp, so the clamp runs last.
 */
export const COMPLETION_BYTES_PER_JOB_MAX = MAX_TOOL_OUTPUT_BYTES

/** The default byte budget of the job results in one user message. */
export const COMPLETION_BYTES_PER_MESSAGE_DEFAULT = 128_000

/** The smallest per-message byte budget that a user can set. */
export const COMPLETION_BYTES_PER_MESSAGE_MIN = 64_000

/** The largest per-message byte budget that a user can set. */
export const COMPLETION_BYTES_PER_MESSAGE_MAX = 256_000

/** The smallest body of a job result that core fits to the headroom, in bytes. */
export const FITTED_RESULT_FLOOR_BYTES = 2_048

/** The default share of the free context that job results can use. */
export const COMPLETION_CONTEXT_SHARE_DEFAULT = 0.25

/** The smallest context share that a user can set. */
export const COMPLETION_CONTEXT_SHARE_MIN = 0.05

/** The largest context share that a user can set. */
export const COMPLETION_CONTEXT_SHARE_MAX = 0.5

/** The result of {@link clampToRange}. */
export interface ClampResult {
  /** The value inside `[min, max]`. */
  readonly value: number
  /** True when the input was outside the range. */
  readonly clamped: boolean
}

/**
 * Put `value` inside `[min, max]`.
 *
 * @param value - A finite number.
 * @param min - The floor.
 * @param max - The ceiling.
 * @returns The clamped value, and whether it changed.
 */
export function clampToRange(value: number, min: number, max: number): ClampResult {
  if (value < min) return { value: min, clamped: true }
  if (value > max) return { value: max, clamped: true }
  return { value, clamped: false }
}
