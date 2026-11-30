/**
 * Resolve the effective background policy of a tool (proposal section 6.3).
 *
 *     effective = clamp(user ?? manifest ?? builtinDefault, coreMin, coreMax)
 *
 * 1. Core hard caps (`background-limits.ts`) always win.
 * 2. The user config (`background.tools.<T>` and the global switch).
 * 3. The plugin manifest (`trigger.tool.background`).
 * 4. The built-in default: not promotable, timer off, no model request.
 *
 * Two rules limit the user. The user can turn `promotable` and
 * `allowModelRequest` off at any time. The user can turn them on only when
 * the manifest declares a policy object, because the tool author must say
 * that the tool is safe to detach.
 *
 * Core resolves only the fields that it enforces. The job fields (for example
 * `jobTimeoutMs`) go to the job service unchanged in `manifest`.
 *
 * Pure: no I/O, no clock, no global state. The tool round calls it.
 *
 * @module background/policy
 */

import type {
  ManifestBackgroundPolicy,
  ResolvedBackgroundBudget,
  ResolvedBackgroundPolicy,
  UserBackgroundConfig,
  UserBackgroundToolPolicy,
} from "../../plugin-api/src/types/background-policy.ts"

import {
  AUTO_PROMOTE_MAX_MS,
  AUTO_PROMOTE_MIN_MS,
  COMPLETION_BYTES_PER_MESSAGE_DEFAULT,
  COMPLETION_BYTES_PER_MESSAGE_MAX,
  COMPLETION_BYTES_PER_MESSAGE_MIN,
  COMPLETION_CONTEXT_SHARE_DEFAULT,
  COMPLETION_CONTEXT_SHARE_MAX,
  COMPLETION_CONTEXT_SHARE_MIN,
  clampToRange,
} from "./background-limits.ts"

/** Options of {@link resolveBackgroundPolicy}. */
export interface ResolveBackgroundPolicyOptions {
  /**
   * The aliases of the tool (`trigger.tool.aliases`). A user entry under an
   * alias key applies to the canonical tool.
   */
  readonly aliases?: readonly string[]
}

/** The not-promotable policy, for a tool with no manifest policy object. */
const NOT_PROMOTABLE: Omit<ResolvedBackgroundPolicy, "manifest"> = {
  promotable: false,
  autoPromoteAfterMs: null,
  allowModelRequest: false,
}

/**
 * Find the user entry of a tool. The key is the canonical name or an alias.
 * When more than one key matches, the values merge field by field: the
 * canonical key wins, then the aliases in their manifest order.
 *
 * @param toolName - The canonical tool name.
 * @param aliases - The aliases of the tool.
 * @param tools - The `background.tools` block of the user config.
 * @returns The merged entry, or `undefined` when no key matches.
 */
export function userToolPolicyFor(
  toolName: string,
  aliases: readonly string[],
  tools: Readonly<Record<string, UserBackgroundToolPolicy>> | undefined,
): UserBackgroundToolPolicy | undefined {
  if (!tools) return undefined
  const entries = [toolName, ...aliases]
    .filter((key) => Object.hasOwn(tools, key))
    .map((key) => tools[key] as UserBackgroundToolPolicy)
  if (entries.length === 0) return undefined
  // Apply the lowest priority first, so the canonical key is written last.
  return Object.assign({}, ...entries.reverse()) as UserBackgroundToolPolicy
}

/** Clamp an auto-promote delay to the core range, or keep `null`. */
function clampDelay(delay: number | null | undefined): number | null {
  if (typeof delay !== "number" || !Number.isFinite(delay)) return null
  return clampToRange(delay, AUTO_PROMOTE_MIN_MS, AUTO_PROMOTE_MAX_MS).value
}

/**
 * Resolve the effective background policy of one tool.
 *
 * @param toolName - The canonical tool name.
 * @param manifestPolicy - The parsed `trigger.tool.background` object, or
 *   `undefined` when the manifest declares none.
 * @param userConfig - The `background` block of the user config, if any.
 * @param options - The aliases of the tool.
 * @returns The effective policy. A not-promotable tool always has the timer
 *   off and no model request.
 */
export function resolveBackgroundPolicy(
  toolName: string,
  manifestPolicy: ManifestBackgroundPolicy | undefined,
  userConfig: UserBackgroundConfig | undefined,
  options: ResolveBackgroundPolicyOptions = {},
): ResolvedBackgroundPolicy {
  // No manifest policy object: the user cannot turn promotion on.
  if (!manifestPolicy) return { ...NOT_PROMOTABLE, manifest: undefined }

  const user = userToolPolicyFor(toolName, options.aliases ?? [], userConfig?.tools)
  const promotable = user?.promotable ?? manifestPolicy.promotable ?? false
  if (!promotable) return { ...NOT_PROMOTABLE, manifest: manifestPolicy }

  const allowModelRequest = user?.allowModelRequest ?? manifestPolicy.allowModelRequest ?? false
  // The global switch turns every timer off. `true` does not set a delay.
  const autoPromoteAfterMs =
    userConfig?.autoPromote === false
      ? null
      : clampDelay(
          user && user.autoPromoteAfterMs !== undefined
            ? user.autoPromoteAfterMs
            : manifestPolicy.autoPromoteAfterMs,
        )

  return { promotable, autoPromoteAfterMs, allowModelRequest, manifest: manifestPolicy }
}

/**
 * Resolve the job-result delivery budget: the user value clamped to the core
 * range, else the core default.
 *
 * @param userConfig - The `background` block of the user config, if any.
 * @returns The per-message byte budget and the context share.
 */
export function resolveBackgroundBudget(
  userConfig: UserBackgroundConfig | undefined,
): ResolvedBackgroundBudget {
  const bytes = userConfig?.maxCompletionBytesPerMessage
  const share = userConfig?.completionContextShare
  return {
    maxCompletionBytesPerMessage:
      typeof bytes === "number" && Number.isFinite(bytes)
        ? clampToRange(bytes, COMPLETION_BYTES_PER_MESSAGE_MIN, COMPLETION_BYTES_PER_MESSAGE_MAX)
            .value
        : COMPLETION_BYTES_PER_MESSAGE_DEFAULT,
    completionContextShare:
      typeof share === "number" && Number.isFinite(share)
        ? clampToRange(share, COMPLETION_CONTEXT_SHARE_MIN, COMPLETION_CONTEXT_SHARE_MAX).value
        : COMPLETION_CONTEXT_SHARE_DEFAULT,
  }
}
