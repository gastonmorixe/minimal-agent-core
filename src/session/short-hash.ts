/**
 * Stable short hash for session drift detection (`systemHash`/`toolsHash`).
 * Kept in its own module so `session-store.ts` stays under the 810-line gate.
 *
 * @module session/short-hash
 */

/**
 * Stable short hash for arbitrary input. Not cryptographic — just enough
 * to detect drift between session-save-time and resume-time. FNV-1a 32-bit
 * rendered as 8 hex chars; collisions are fine because we only use it to
 * say "warn the user that something changed".
 */
export function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, "0")
}
