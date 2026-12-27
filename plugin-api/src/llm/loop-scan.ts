/**
 * Incremental scan for a loop: one unit of 1 to {@link MAX_LOOP_UNIT} code
 * points that repeats with no change. The tool-argument guard and the output
 * guard of core use it.
 *
 * The state is a ring of the last 256 code points and one candidate period.
 * Each 64 code points, the scan looks for the smallest period of the newest
 * text. Most periods fail on the first comparison, so normal text costs about
 * one comparison for each code point. A period that is found is then followed
 * with one comparison for each code point.
 *
 * The result is exact. A repeat is found less than 192 code points after its
 * start, so its start is still in the ring. Two different smallest periods
 * cannot cover the same 128 code points (Fine and Wilf), so one candidate is
 * sufficient. The search positions come from the count of code points, so the
 * chunk borders of the stream have no effect.
 *
 * @module llm/loop-scan
 */

/** Longest unit of a loop, in code points. The proof above needs this value. */
export const MAX_LOOP_UNIT = 64

/** Ring size: a power of 2 that is larger than the 192 code points above. */
const RING = 256
const MASK = RING - 1

/** The scan of one text. */
export class LoopScan {
  private readonly max: number
  private readonly ring = new Int32Array(RING)
  /** Code points read. */
  private n = 0
  /** The candidate period. 0: none. */
  private period = 0
  /** Index of the first code point of the repeat. */
  private start = 0

  /**
   * A scan with no text read.
   *
   * @param max - The repeat length that trips, in code points. 256 or more.
   */
  constructor(max: number) {
    this.max = max
  }

  /** Code points in one unit of the current repeat. 0: no repeat. */
  get unit(): number {
    return this.period
  }

  /** Length of the current repeat, in code points, with its first unit. */
  get length(): number {
    return this.period === 0 ? 0 : this.n - this.start
  }

  /** Read one code point. True when the repeat is `max` code points or longer. */
  push(cp: number): boolean {
    const i = this.n++
    this.ring[i & MASK] = cp
    if (this.period > 0) {
      if (this.ring[(i - this.period) & MASK] === cp) return this.n - this.start >= this.max
      this.period = 0
    }
    if ((this.n & (MAX_LOOP_UNIT - 1)) === 0 && this.n >= 2 * MAX_LOOP_UNIT) this.search()
    return false
  }

  /** Start again with no text. */
  reset(): void {
    this.n = 0
    this.period = 0
  }

  /** The first `limit` code points of the unit of the current repeat. */
  unitCodePoints(limit: number): number[] {
    const p = this.period
    if (p === 0) return []
    // The last full unit: it is in the ring, and it has the phase of `start`.
    const from = this.n - p - ((this.n - p - this.start) % p)
    return Array.from({ length: Math.min(limit, p) }, (_, k) => this.ring[(from + k) & MASK] ?? 0)
  }

  /** Find the smallest period of the newest text, and the start of its repeat. */
  private search(): void {
    const { ring, n } = this
    for (let p = 1; p <= MAX_LOOP_UNIT; p++) {
      let j = n - 1
      const end = n - MAX_LOOP_UNIT
      while (j >= end && ring[j & MASK] === ring[(j - p) & MASK]) j--
      if (j >= end) continue
      let start = end - p
      const oldest = Math.max(0, n - RING)
      while (start > oldest && ring[(start - 1) & MASK] === ring[(start - 1 + p) & MASK]) start--
      this.period = p
      this.start = start
      return
    }
  }
}
