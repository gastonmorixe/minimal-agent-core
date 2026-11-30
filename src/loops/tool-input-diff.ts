/**
 * Input helpers of the tool round: the deep copy of a tool input, and the
 * changed key names of a policy rewrite. Split out of `tool-round.ts` to
 * keep that file under the `max-lines` budget.
 *
 * @module loops/tool-input-diff
 */

/**
 * Sorted key names whose value differs between two tool inputs (added,
 * removed, or changed). Used for the policy-rewrite note: key names only,
 * values never leave this function.
 */
export function changedInputKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  const changed: string[] = []
  for (const key of keys) {
    // A throw while comparing (exotic values) counts as "changed": the
    // diff must never break the tool round.
    let same: boolean
    try {
      const inBefore = before != null && Object.hasOwn(before, key)
      const inAfter = after != null && Object.hasOwn(after, key)
      same = inBefore === inAfter && deepEqual(before?.[key], after?.[key])
    } catch {
      same = false
    }
    if (!same) changed.push(key)
  }
  return changed.sort()
}

/**
 * Structural equality, insensitive to object key order. Cycle-safe: a
 * pair already on the compare stack counts as equal.
 */
function deepEqual(a: unknown, b: unknown, seen: [object, object][] = []): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (seen.some(([x, y]) => x === a && y === b)) return true
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  if (ka.length !== kb.length) return false
  const next: [object, object][] = [...seen, [a, b]]
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i] as string
    if (k !== kb[i]) return false
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], next)) {
      return false
    }
  }
  return true
}

/**
 * Deep copy of a tool input so no handler can reach history through a
 * nested reference. Falls back to a JSON round trip, then to a shallow
 * copy, when the value cannot be cloned.
 */
export function cloneToolInput<T>(input: T): T {
  if (input === null || typeof input !== "object") return input
  try {
    return structuredClone(input)
  } catch {
    try {
      return JSON.parse(JSON.stringify(input)) as T
    } catch {
      // Shallow copy: nested objects stay shared, so the no-mutation
      // guarantee is lost here. Reachable only for inputs with a function
      // or a cycle that JSON cannot encode, never for model JSON.
      return (Array.isArray(input) ? [...input] : { ...input }) as T
    }
  }
}

const POLICY_KEY_NAME = /^[A-Za-z0-9_.-]{1,64}$/
const POLICY_KEY_CAP = 16

/**
 * Key names for the policy note. Hook keys are untrusted text inside a
 * tag, so keep only safe names, cap the list, and count the rest.
 */
export function policyKeyFacts(keys: string[]): { keys: string; dropped: number } {
  const shown = keys.filter((k) => POLICY_KEY_NAME.test(k)).slice(0, POLICY_KEY_CAP)
  return { keys: shown.join(", "), dropped: keys.length - shown.length }
}
