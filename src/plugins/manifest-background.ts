/**
 * The `background` object of a tool trigger in a plugin manifest
 * (background promotion, proposal section 6.1). Split out of `manifest.ts`
 * to keep that file under the `max-lines` lint budget.
 *
 * Loader rules:
 *   - `background: true` is the same as `{ "promotable": true }`.
 *     `background: false` (or no key) gives no policy object.
 *   - An unknown key or a wrong type is a `ManifestError`. This includes the
 *     count and time caps that rev 5 removed (for example
 *     `maxConcurrentJobs`): no such field exists.
 *   - `autoPromoteAfterMs` (a number) or `allowModelRequest: true` without
 *     `promotable: true` is a `ManifestError`.
 *   - An `autoPromoteAfterMs` outside the core range is clamped with a load
 *     warning. It does not fail, so a plugin built against old caps still
 *     loads.
 *   - `interactive: true` with `promotable: true` is a `ManifestError`. The
 *     handler parser checks it, because the trigger has no `interactive`
 *     field.
 *
 * @module plugins/manifest-background
 */

import type { ManifestBackgroundPolicy } from "../../plugin-api/src/types/background-policy.ts"
import {
  AUTO_PROMOTE_MAX_MS,
  AUTO_PROMOTE_MIN_MS,
  clampToRange,
} from "../background/background-limits.ts"

import type { CliWarn } from "./manifest-cli.ts"
import { isObject } from "./manifest-helpers.ts"

/** The keys of a manifest `background` object, in display order. */
export const MANIFEST_BACKGROUND_KEYS: readonly string[] = [
  "promotable",
  "autoPromoteAfterMs",
  "allowModelRequest",
  "jobTimeoutMs",
]

/**
 * Count and time caps that rev 5 of the design removed. A manifest that
 * sets one fails with a message that says the field is gone.
 */
export const REMOVED_BACKGROUND_KEYS: readonly string[] = [
  "maxConcurrentJobs",
  "maxTotal",
  "maxJobLifetimeMs",
  "allowInfinite",
  "maxPendingResults",
  "maxIdleRuns",
  "headlessWaitMs",
]

/**
 * Parse the `background` value of a tool trigger.
 *
 * @param raw - The raw `tool.background` value.
 * @param prefix - The key path for messages, for example `tool.background`.
 * @param err - Throws a `ManifestError` with the message.
 * @param warn - Sink for load warnings (clamped values).
 * @returns The policy object, or `undefined` when the tool declares none.
 */
export function parseManifestBackground(
  raw: unknown,
  prefix: string,
  err: (msg: string) => never,
  warn: CliWarn,
): ManifestBackgroundPolicy | undefined {
  if (raw == null || raw === false) return undefined
  if (raw === true) return { promotable: true }
  if (!isObject(raw)) return err(`${prefix} must be a boolean or an object`)
  const obj = raw as Record<string, unknown>

  for (const key of Object.keys(obj)) {
    if (REMOVED_BACKGROUND_KEYS.includes(key)) {
      err(`${prefix}.${key} was removed: background jobs have no count or time cap`)
    }
    if (!MANIFEST_BACKGROUND_KEYS.includes(key)) err(`${prefix}.${key} is not a known key`)
  }

  const out: {
    promotable?: boolean
    autoPromoteAfterMs?: number | null
    allowModelRequest?: boolean
    jobTimeoutMs?: number | "infinite"
  } = {}

  for (const key of ["promotable", "allowModelRequest"] as const) {
    const value = obj[key]
    if (value === undefined) continue
    if (typeof value !== "boolean") err(`${prefix}.${key} must be a boolean`)
    out[key] = value as boolean
  }

  const delay = obj.autoPromoteAfterMs
  if (delay !== undefined) {
    if (delay === null) out.autoPromoteAfterMs = null
    else if (typeof delay !== "number" || !Number.isFinite(delay)) {
      err(`${prefix}.autoPromoteAfterMs must be a number of milliseconds or null`)
    } else {
      const { value, clamped } = clampToRange(delay, AUTO_PROMOTE_MIN_MS, AUTO_PROMOTE_MAX_MS)
      if (clamped) {
        warn(
          `${prefix}.autoPromoteAfterMs ${delay} is outside ` +
            `${AUTO_PROMOTE_MIN_MS}..${AUTO_PROMOTE_MAX_MS}, clamped to ${value}`,
          { key: `${prefix}.autoPromoteAfterMs`, value: delay, clampedTo: value },
        )
      }
      out.autoPromoteAfterMs = value
    }
  }

  const timeout = obj.jobTimeoutMs
  if (timeout !== undefined) {
    const valid =
      timeout === "infinite" ||
      (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0)
    if (!valid)
      err(`${prefix}.jobTimeoutMs must be a positive number of milliseconds or "infinite"`)
    out.jobTimeoutMs = timeout as number | "infinite"
  }

  if (out.promotable !== true) {
    if (typeof out.autoPromoteAfterMs === "number") {
      err(`${prefix}.autoPromoteAfterMs needs ${prefix}.promotable: true`)
    }
    if (out.allowModelRequest === true) {
      err(`${prefix}.allowModelRequest needs ${prefix}.promotable: true`)
    }
  }

  return out
}
