/**
 * The OAuth refreshes that run in this process at this time.
 *
 * A token server can issue a new token pair and end the old refresh token
 * before its reply arrives. If the process ends in that time, the new pair is
 * lost. A refresh can run with no caller that waits for it, for example a
 * warm-up of an account that the turn does not use. So a host waits here
 * before it closes its network client.
 *
 * @module auth/active-refreshes
 */

/**
 * The longest wait at the end of a process. It is more than the longest token
 * request that this wait must cover (20 s, the Antigravity plugin) plus the
 * save (2 s, the write lock of `AuthStore`). It is less than the time that a
 * peer waits for the refresh lock (30 s, `REFRESH_LOCK_WAIT_MS`).
 */
export const CREDENTIAL_REFRESH_END_WAIT_MS = 25_000

/** A wait longer than this is slow: the host then tells the user why the process does not end. */
export const CREDENTIAL_REFRESH_SLOW_MS = 1_500

/** The reports of a wait for active refreshes. The host shows them: core writes no output. */
export interface RefreshWaitNotice {
  /** The wait is slow. It ends `limitMs` after its start, or before. Called one time at most. */
  readonly onSlow: (limitMs: number) => void
  /**
   * A refresh failed during the wait, or was still active at the limit, so its
   * new login can be lost. Called one time at most, at the end of the wait.
   */
  readonly onUnsaved: () => void
}

/** One promise for each active refresh. It resolves after a success and after an error. */
const active = new Set<Promise<void>>()

/** How many refreshes failed in this process. */
let failures = 0

/** Record `work`, one refresh with its save, as active until it settles. Returns `work`. */
export function trackCredentialRefresh<T>(work: Promise<T>): Promise<T> {
  const done = (): void => void active.delete(settled)
  const settled: Promise<void> = work.then(done, () => {
    failures++
    done()
  })
  active.add(settled)
  return work
}

/** True while a refresh with its save runs in this process. */
export function hasActiveCredentialRefresh(): boolean {
  return active.size > 0
}

/**
 * Start `refresh` and wait for it until `signal` aborts. Only the caller stops
 * then: the refresh gets no signal, so it continues and its new login is saved.
 */
export async function refreshUntilAborted<T>(
  refresh: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return refresh()
  signal.throwIfAborted()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  const onAbort = (): void => reject(signal.reason)
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([refresh(), aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Wait until no refresh is active, or until `limitMs` passed. Never throws.
 * With no active refresh, it returns at once. `notice` gets a report after
 * `slowMs`, and one at the end when a login was possibly not saved.
 */
export async function waitForCredentialRefreshes(
  limitMs: number = CREDENTIAL_REFRESH_END_WAIT_MS,
  notice?: RefreshWaitNotice,
  slowMs: number = CREDENTIAL_REFRESH_SLOW_MS,
): Promise<void> {
  if (active.size === 0) return
  const failuresBefore = failures
  const deadline = AbortSignal.timeout(limitMs)
  const { promise: limit, resolve } = Promise.withResolvers<void>()
  deadline.addEventListener("abort", () => resolve(), { once: true })
  let waiting = true
  if (notice) {
    const onSlow = (): void => {
      if (waiting) notice.onSlow(limitMs)
    }
    AbortSignal.timeout(slowMs).addEventListener("abort", onSlow, { once: true })
  }
  // A loop, because a refresh can start while a different one ends.
  while (active.size > 0 && !deadline.aborted) await Promise.race([Promise.all(active), limit])
  waiting = false
  if (active.size > 0 || failures > failuresBefore) notice?.onUnsaved()
}

/**
 * Give `owner` with a `dispose` that then waits for the active refreshes. A
 * host uses it on its shutdown object, so each end that disposes also waits.
 * The wait runs one time, also when `dispose` is called again: a dead token
 * server cannot use the limit two times. `notice` gets the reports of the wait.
 */
export function withRefreshWait<T extends { dispose: () => Promise<void> }>(
  owner: T,
  notice?: RefreshWaitNotice,
): T {
  let done: Promise<void> | undefined
  const dispose = (): Promise<void> =>
    (done ??= owner
      .dispose()
      .finally(() => waitForCredentialRefreshes(CREDENTIAL_REFRESH_END_WAIT_MS, notice)))
  return { ...owner, dispose }
}
