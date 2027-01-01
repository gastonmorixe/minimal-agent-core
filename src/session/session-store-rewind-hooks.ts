/**
 * The rewind hooks of `SessionStore.open` (contracts 1.3 rule 3 and 1.4).
 *
 * Kept out of `session-store.ts` to stay under the max-lines budget.
 *
 * @module session/session-store-rewind-hooks
 */

import { sweepRewindLeftovers } from "./session-rewind-restore.ts"
import { trackPath } from "./session-writer-guard.ts"

/**
 * Run the rewind steps of an open for writing.
 *
 * For a session file that existed before the open: sweep what a crashed
 * rewind left behind. The sweep is best-effort, so a failed sweep never stops
 * the open. With `staleCheck`: track the identity of the file.
 *
 * @param path - The session file path
 * @param sid - The session id
 * @param dir - The sessions directory
 * @param existed - True when the file was there before the open
 * @param staleCheck - True to track the file identity. Default false
 * @param now - The clock of the open
 */
export function rewindOpenHook(
  path: string,
  sid: string,
  dir: string,
  existed: boolean,
  staleCheck?: boolean,
  now?: () => Date,
): void {
  if (existed) {
    try {
      sweepRewindLeftovers(sid, { dir, ...(now ? { now } : {}) })
    } catch {
      // best-effort
    }
  }
  if (staleCheck) trackPath(path)
}
