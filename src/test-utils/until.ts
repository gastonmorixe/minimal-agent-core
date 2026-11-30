/**
 * Wait in a test until a condition is true, with no fixed count of event
 * loop turns. A fixed `flush(n)` races work that takes more turns under
 * load. This helper yields one macrotask at a time and checks again, up to
 * a time limit, then throws with the label.
 *
 * @module test-utils/until
 */

/**
 * Resolve when `cond()` is true. Yield one macrotask between checks.
 *
 * @param cond - The condition to wait for.
 * @param label - Names the condition in the error. Default: the source of `cond`.
 * @param limitMs - The time limit. Default: 2000 ms.
 */
export async function until(cond: () => boolean, label?: string, limitMs = 2000): Promise<void> {
  const end = Date.now() + limitMs
  while (!cond()) {
    if (Date.now() > end)
      throw new Error(`until: timed out waiting for ${label ?? cond.toString()}`)
    await new Promise<void>((res) => setTimeout(res, 0))
  }
}
