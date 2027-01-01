/**
 * The lock around one OAuth refresh of one stored credential (todo 018).
 *
 * A provider can accept a refresh token only one time. Two sessions that get
 * a 401 at the same time must not both send the same token: the slower one
 * gets `invalid_grant`. The lock is for one credential, so refreshes of
 * different credentials do not wait for each other.
 *
 * @module auth/credential-refresh-lock
 */

import { createHash } from "node:crypto"

import { acquireLock, type LockHandle } from "../infra/lockfile.ts"

import { trackCredentialRefresh } from "./active-refreshes.ts"
import { normalizeProviderId } from "./auth-store.ts"

/**
 * The longest wait for the refresh of another session. A normal refresh takes
 * one or two seconds. The limit of a token request in a provider plugin must
 * stay below this wait: after it, a session refreshes without the lock.
 */
export const REFRESH_LOCK_WAIT_MS = 30_000

/** A lock this old has no refresh behind it: its process id is a different process now. */
const REFRESH_LOCK_STALE_MS = 120_000

/**
 * The lock file of one credential, next to its store file. The name of the
 * credential can be an email or have a `/`, so the path has a hash of it. Names
 * are compared as in `AuthStore`: no outer spaces, no case.
 */
export function credentialRefreshLockPath(
  storePath: string,
  serviceId: string,
  credentialName: string,
): string {
  const name = credentialName.trim().toLowerCase()
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 16)
  return `${storePath}.refresh-${normalizeProviderId(serviceId)}-${hash}.lock`
}

/**
 * Run `fn` with the refresh lock of one credential.
 *
 * `fn` also runs, without the lock, when a live process keeps the lock longer
 * than `waitMs`, or when the lock file cannot be made. A refresh with no lock
 * is the smaller problem: the alternative is a session that cannot continue.
 * Thus `fn` must read the store itself and not rely on the lock.
 *
 * While `fn` runs, the refresh is active for `waitForCredentialRefreshes`.
 * The wait for the lock is not: no request was sent, so nothing can be lost.
 *
 * Do not call it again for the same credential inside `fn`: the inner call
 * waits for its full `waitMs`.
 */
export async function withCredentialRefreshLock<T>(
  storePath: string,
  serviceId: string,
  credentialName: string,
  fn: () => Promise<T>,
  waitMs: number = REFRESH_LOCK_WAIT_MS,
): Promise<T> {
  let lock: LockHandle | null = null
  try {
    const path = credentialRefreshLockPath(storePath, serviceId, credentialName)
    lock = await acquireLock(path, { timeoutMs: waitMs, staleAfterMs: REFRESH_LOCK_STALE_MS })
  } catch {
    // For example a file system with no hard links.
  }
  try {
    return await trackCredentialRefresh(fn())
  } finally {
    lock?.release()
  }
}
