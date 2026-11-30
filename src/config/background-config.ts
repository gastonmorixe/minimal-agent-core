/**
 * The `background` block of the user config (background promotion, proposal
 * section 6.2):
 *
 * ```jsonc
 * "background": {
 *   "autoPromote": true,
 *   "tools": { "Grep": { "autoPromoteAfterMs": 60000 } },
 *   "maxCompletionBytesPerMessage": 128000,
 *   "completionContextShare": 0.25
 * }
 * ```
 *
 * The parse is lenient, like the rest of the user config: a bad value is
 * dropped with a warning, and a number outside the core range is clamped
 * with a warning. It never throws. The count and time caps that rev 5
 * removed (for example `maxConcurrentJobs`) are ignored with a warning.
 *
 * The parse does not apply the precedence rules. See
 * `resolveBackgroundPolicy` in `src/background/policy.ts`.
 *
 * @module config/background-config
 */

import type {
  UserBackgroundConfig,
  UserBackgroundToolPolicy,
} from "../../plugin-api/src/types/background-policy.ts"
import {
  AUTO_PROMOTE_MAX_MS,
  AUTO_PROMOTE_MIN_MS,
  COMPLETION_BYTES_PER_MESSAGE_MAX,
  COMPLETION_BYTES_PER_MESSAGE_MIN,
  COMPLETION_CONTEXT_SHARE_MAX,
  COMPLETION_CONTEXT_SHARE_MIN,
  clampToRange,
} from "../background/background-limits.ts"

/** Sink for one warning about the `background` block. */
export type BackgroundConfigWarn = (msg: string) => void

/**
 * Count and time caps that rev 5 of the design removed. A user config that
 * sets one gets a warning, and core ignores the value.
 */
export const REMOVED_USER_BACKGROUND_KEYS: readonly string[] = [
  "maxConcurrentJobs",
  "maxTotal",
  "maxJobLifetimeMs",
  "maxJobTimeoutMs",
  "allowInfinite",
  "maxPendingResults",
  "maxIdleRuns",
  "headlessWaitMs",
]

const TOP_KEYS: readonly string[] = [
  "autoPromote",
  "tools",
  "maxCompletionBytesPerMessage",
  "completionContextShare",
]

const TOOL_KEYS: readonly string[] = ["promotable", "autoPromoteAfterMs", "allowModelRequest"]

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x)
}

/** Warn about each key of `obj` that is not in `known`. */
function warnUnknownKeys(
  obj: Record<string, unknown>,
  known: readonly string[],
  at: string,
  warn: BackgroundConfigWarn,
): void {
  for (const key of Object.keys(obj)) {
    if (known.includes(key)) continue
    if (REMOVED_USER_BACKGROUND_KEYS.includes(key)) {
      warn(`${at}.${key} was removed (background jobs have no count or time cap), ignored`)
    } else {
      warn(`${at}.${key} is not a known key, ignored`)
    }
  }
}

/** A finite number clamped to `[min, max]` with a warning, or undefined with a warning. */
function clampedNumber(
  raw: unknown,
  at: string,
  min: number,
  max: number,
  warn: BackgroundConfigWarn,
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warn(`${at} must be a number, ignored`)
    return undefined
  }
  const { value, clamped } = clampToRange(raw, min, max)
  if (clamped) warn(`${at} ${raw} is outside ${min}..${max}, clamped to ${value}`)
  return value
}

/** Parse one `background.tools.<T>` entry. */
function parseToolEntry(
  raw: unknown,
  at: string,
  warn: BackgroundConfigWarn,
): UserBackgroundToolPolicy | undefined {
  if (!isRecord(raw)) {
    warn(`${at} must be an object, ignored`)
    return undefined
  }
  warnUnknownKeys(raw, TOOL_KEYS, at, warn)
  const out: {
    promotable?: boolean
    autoPromoteAfterMs?: number | null
    allowModelRequest?: boolean
  } = {}
  for (const key of ["promotable", "allowModelRequest"] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value === "boolean") out[key] = value
    else warn(`${at}.${key} must be a boolean, ignored`)
  }
  const delay = raw.autoPromoteAfterMs
  if (delay === null) out.autoPromoteAfterMs = null
  else if (delay !== undefined) {
    const value = clampedNumber(
      delay,
      `${at}.autoPromoteAfterMs`,
      AUTO_PROMOTE_MIN_MS,
      AUTO_PROMOTE_MAX_MS,
      warn,
    )
    if (value !== undefined) out.autoPromoteAfterMs = value
  }
  return out
}

/**
 * Parse the raw `background` value of the user config.
 *
 * @param raw - The raw value of the `background` key.
 * @param warn - Sink for warnings about dropped or clamped values.
 * @returns The parsed block, or `undefined` when the key is absent or holds
 *   no valid value.
 */
export function parseUserBackgroundConfig(
  raw: unknown,
  warn: BackgroundConfigWarn,
): UserBackgroundConfig | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) {
    warn("background must be an object, ignored")
    return undefined
  }
  warnUnknownKeys(raw, TOP_KEYS, "background", warn)
  const out: {
    autoPromote?: boolean
    tools?: Record<string, UserBackgroundToolPolicy>
    maxCompletionBytesPerMessage?: number
    completionContextShare?: number
  } = {}

  if (typeof raw.autoPromote === "boolean") out.autoPromote = raw.autoPromote
  else if (raw.autoPromote !== undefined) warn("background.autoPromote must be a boolean, ignored")

  if (isRecord(raw.tools)) {
    const tools: Record<string, UserBackgroundToolPolicy> = {}
    for (const [name, entry] of Object.entries(raw.tools)) {
      const parsed = parseToolEntry(entry, `background.tools.${name}`, warn)
      // An entry with no valid value has no effect, so it is dropped.
      if (parsed && Object.keys(parsed).length > 0) tools[name] = parsed
    }
    if (Object.keys(tools).length > 0) out.tools = tools
  } else if (raw.tools !== undefined) {
    warn("background.tools must be an object, ignored")
  }

  if (raw.maxCompletionBytesPerMessage !== undefined) {
    const value = clampedNumber(
      raw.maxCompletionBytesPerMessage,
      "background.maxCompletionBytesPerMessage",
      COMPLETION_BYTES_PER_MESSAGE_MIN,
      COMPLETION_BYTES_PER_MESSAGE_MAX,
      warn,
    )
    if (value !== undefined) out.maxCompletionBytesPerMessage = value
  }
  if (raw.completionContextShare !== undefined) {
    const value = clampedNumber(
      raw.completionContextShare,
      "background.completionContextShare",
      COMPLETION_CONTEXT_SHARE_MIN,
      COMPLETION_CONTEXT_SHARE_MAX,
      warn,
    )
    if (value !== undefined) out.completionContextShare = value
  }

  return Object.keys(out).length > 0 ? out : undefined
}
