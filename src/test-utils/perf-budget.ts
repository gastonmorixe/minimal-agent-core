/**
 * Time budgets for perf tests.
 *
 * A shared CI runner (for example macos-latest with 3 vCPU) is much slower
 * and less stable than a developer machine. A local budget that passes with
 * a good margin can fail there for no code cause. Thus a perf test gets its
 * budget from `perfBudgetMs`, which makes the budget 5 times larger on CI.
 * The structural asserts of the test (reads, row counts) stay strict.
 *
 * A time budget is not the primary guard of a cost test. The time of one
 * run depends on the hardware and on the other work of the machine: the
 * same code needs 2 to 3 times longer on a small ARM board with a parallel
 * job. The primary guard is a count of the work (see
 * `metered-catalog-io.ts`), which is the same on each machine.
 *
 * @module test-utils/perf-budget
 */

/**
 * The local limit of a gross slowdown check, in milliseconds, for one
 * listing of a 20k-session index. Use it with {@link perfBudgetMs}.
 *
 * It is a judgment, not a measured optimum. Measured for that listing, with
 * one session file for each record: 197 to 285 ms on a Raspberry Pi 5 with
 * no other work, so the limit is about 8 times the median there. On CI the
 * limit is 5 times larger (10 s): an older and lighter form of the same
 * listing took 478 to 659 ms on the macOS runner (commit `e8d75399`). A
 * test that uses the CI value must set its own timeout above 10 s.
 *
 * It finds work in memory that grows much faster than the number of rows:
 * a quadratic loop over 20k rows took 5.6 to 9.9 s on the Pi. It is not a
 * performance goal, and it can miss smaller quadratic work.
 */
export const GROSS_SLOWDOWN_LIMIT_MS = 2000

/** The budget multiplier on CI. */
export const CI_PERF_BUDGET_FACTOR = 5

/**
 * Give the time budget for a perf test, in milliseconds.
 *
 * @param ms - The local budget.
 * @param env - The environment to read `CI` from. The default is `process.env`.
 * @returns `ms * 5` when `CI` is set to a non-empty value other than
 *   `"false"` or `"0"`. If not, `ms`.
 */
export function perfBudgetMs(ms: number, env: NodeJS.ProcessEnv = process.env): number {
  const ci = env.CI
  const onCi = ci !== undefined && ci !== "" && ci !== "false" && ci !== "0"
  return onCi ? ms * CI_PERF_BUDGET_FACTOR : ms
}
