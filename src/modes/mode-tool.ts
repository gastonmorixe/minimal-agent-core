/**
 * The result of the built-in `Mode` tool: the live mode and its effective
 * permissions. Split out of `loops/tool-round.ts`.
 *
 * @module modes/mode-tool
 */

import type { ModeManager } from "./modes.ts"
import { WRITES_GROUP } from "./tool-groups.ts"

/**
 * Facts of the active mode for the model.
 *
 * @param modes - The mode manager of the session.
 * @param writeToolNames - Gives the members of `@writes`. It is called only
 *   when a rule names the group: then the result has a `groups` key, so the
 *   model can read that rule.
 */
export function modeToolResult(
  modes: Pick<ModeManager, "active" | "activeSince" | "effectivePermissions">,
  writeToolNames: () => readonly string[],
): Record<string, unknown> {
  const active = modes.active()
  const since = modes.activeSince()
  const perms = active ? modes.effectivePermissions(active.id) : null
  const usesGroup = perms?.tools.some((t) => t.tool === WRITES_GROUP) === true
  return {
    id: active?.id ?? null,
    label: active?.label ?? null,
    since: since ? since.toISOString() : null,
    permissions: perms
      ? {
          tools: perms.tools.map((t) => {
            const entry: Record<string, unknown> = { tool: t.tool, allow: t.allow }
            if (t.refusalHint) entry.refusalHint = t.refusalHint
            return entry
          }),
          source: perms.source,
          ...(usesGroup ? { groups: { [WRITES_GROUP]: writeToolNames() } } : {}),
        }
      : { tools: [{ tool: "*", allow: true }], source: "default" },
  }
}
