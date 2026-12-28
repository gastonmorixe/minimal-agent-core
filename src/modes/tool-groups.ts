/**
 * Tool groups in the permission rules of a mode.
 *
 * A rule names one tool, a group, or `"*"`. A group name starts with `@`.
 * There is one group: {@link WRITES_GROUP}, the tools that declare
 * `readOnly: false`. A tool with no `readOnly` value is in no group.
 *
 * A mode is a policy: nothing here knows which host runs it.
 *
 * @module modes/tool-groups
 */

import type { ToolPermission } from "../plugins/types.ts"

/** The group of the tools that declare `readOnly: false`. */
export const WRITES_GROUP = "@writes"

/** True when a rule name is a group name, known or not. */
export function isToolGroup(name: string): boolean {
  return name.startsWith("@")
}

/** The group names in `rules` that core does not know. They match no tool. */
export function unknownToolGroups(rules: readonly ToolPermission[]): string[] {
  const names = rules.map((r) => r.tool).filter((n) => isToolGroup(n) && n !== WRITES_GROUP)
  return [...new Set(names)]
}

/**
 * The rule that decides `tool`: the first rule with its exact name, else the
 * first rule of its group, else the first `"*"` rule.
 *
 * @param tool - Tool name.
 * @param rules - The rules of the mode, in order.
 * @param readOnly - The declared `readOnly` value of the tool. `undefined`: none.
 * @returns The rule, or `undefined` when no rule matches (the tool is refused).
 */
export function matchToolRule(
  tool: string,
  rules: readonly ToolPermission[],
  readOnly: boolean | undefined,
): ToolPermission | undefined {
  const first = (name: string) => rules.find((r) => r.tool === name)
  return first(tool) ?? (readOnly === false ? first(WRITES_GROUP) : undefined) ?? first("*")
}

/**
 * The deny rules of a user `deny` list over the shipped deny rules.
 *
 * The user list replaces the shipped tool names. It does not remove the
 * shipped group rules, so a list that adds one tool name cannot open a group
 * by accident. An empty list means "refuse nothing" and removes them too. A
 * name that the shipped rules also refuse keeps its shipped hint.
 */
export function mergeUserDeny(
  userDeny: readonly string[],
  shippedDeny: readonly ToolPermission[],
): ToolPermission[] {
  if (userDeny.length === 0) return []
  const rules = userDeny.map((tool): ToolPermission => {
    const hint = shippedDeny.find((r) => r.tool === tool)?.refusalHint
    return { tool, allow: false, ...(hint ? { refusalHint: hint } : {}) }
  })
  const kept = shippedDeny.filter((r) => isToolGroup(r.tool) && !userDeny.includes(r.tool))
  return [...rules, ...kept]
}
