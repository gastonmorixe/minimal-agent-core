/**
 * Repeated tool failure breaker (SPEC phase 6, D3).
 *
 * The breaker keys each failed call by tool name, the canonical JSON
 * (sorted keys) of the input that ran (after the repair), and the sha256
 * hex of the full error body. On the {@link REPEAT_HINT_AT}th identical
 * failure in one run the round adds a `repeated-tool-error` annotation. On
 * the {@link REPEAT_STOP_AT}th, {@link RepeatBreaker.tripped} is non-null:
 * the loop stops the round. A key that fails {@link REPEAT_RUN_CAP} times
 * in one run also trips, with successes between the failures: a success
 * does not clear the run count or this trip. The loop reads the breaker
 * after the whole batch, so a success later in the batch must not hide it.
 *
 * Reset rules: a success of a tool clears the counts of that tool. A
 * success of a serial call (not concurrency-safe, for example Edit, Write,
 * Bash) of any tool clears all these counts and their trip: it can change the
 * state that made the other call fail. {@link RepeatBreaker.reset} clears all, the
 * run counts too, at the start of a user run and after a stop. The round
 * glue is in `loops/tool-round-repair`.
 *
 * @module loops/repeat-breaker
 */

/** The identical failure count that adds the hint (D3). */
export const REPEAT_HINT_AT = 2

/** The identical failure count that stops the round (D3). */
export const REPEAT_STOP_AT = 4

/** The failure count of one key in one run that stops the round, successes or not (D3). */
export const REPEAT_RUN_CAP = 8

/** JSON with sorted object keys. A value that JSON cannot encode gives `String(value)`. */
function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (typeof v !== "object" || v === null) return v
    const rec = v as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(rec)
        .sort()
        .map((k) => [k, sort(rec[k])]),
    )
  }
  try {
    return JSON.stringify(sort(value)) ?? String(value)
  } catch {
    return String(value)
  }
}

/** The sha256 hex of `text`. */
function sha256Hex(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex")
}

/** Counts identical tool failures in one run (D3). */
export class RepeatBreaker {
  private readonly counts = new Map<string, { tool: string; count: number }>()
  /** Failures of each key in the run. A success never clears them. */
  private readonly runCounts = new Map<string, number>()
  /** The trip of {@link REPEAT_STOP_AT}. A success can clear it. */
  private trip: { tool: string; count: number } | null = null
  /** The trip of {@link REPEAT_RUN_CAP}. Only {@link reset} clears it. */
  private runTrip: { tool: string; count: number } | null = null

  /**
   * Record one call. A success (`ok`) gives count 0: it clears the counts
   * of `tool`, and with `serial` the counts of every tool, with the trip of
   * these counts. The run counts and their trip stay. A failure gives the
   * count of its key, this call included.
   *
   * @param tool - The tool name.
   * @param input - The input that ran (after the repair).
   * @param errorBody - The full error body (ignored on a success).
   * @param ok - The call passed.
   * @param serial - The call was not concurrency-safe. Default `false`.
   * @returns The count of the key of this call.
   */
  record(
    tool: string,
    input: unknown,
    errorBody: string,
    ok: boolean,
    serial = false,
  ): { count: number } {
    if (ok) {
      if (serial) {
        this.counts.clear()
        this.trip = null
        return { count: 0 }
      }
      for (const [k, v] of this.counts) if (v.tool === tool) this.counts.delete(k)
      if (this.trip?.tool === tool) this.trip = null
      return { count: 0 }
    }
    const key = JSON.stringify([tool, canonicalJson(input), sha256Hex(errorBody)])
    const count = (this.counts.get(key)?.count ?? 0) + 1
    this.counts.set(key, { tool, count })
    const runCount = (this.runCounts.get(key) ?? 0) + 1
    this.runCounts.set(key, runCount)
    if (count >= REPEAT_STOP_AT) this.trip = { tool, count }
    if (runCount >= REPEAT_RUN_CAP) this.runTrip = { tool, count: runCount }
    return { count }
  }

  /** The tool and count of the trip, or `null`. The loop reads it after each batch. */
  tripped(): { tool: string; count: number } | null {
    const trip = this.trip ?? this.runTrip
    return trip ? { ...trip } : null
  }

  /**
   * Clear all counts, the run counts and the trips. The loop calls it at a
   * new user run and after a stop. A resume of a paused run does not.
   */
  reset(): void {
    this.counts.clear()
    this.runCounts.clear()
    this.trip = null
    this.runTrip = null
  }
}
