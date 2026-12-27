/**
 * Output stream guard: stop a model that repeats the same text or reasoning
 * without end. The partner of `tool-arg-guard.ts`, for the blocks that are
 * not tool arguments. Two rules:
 *
 * 1. `loop`: one unit of 1 to 64 characters repeated with no change, for
 *    {@link MAX_OUTPUT_LOOP_CHARS} characters in a row (`loop-scan.ts`).
 * 2. `space`: {@link MAX_OUTPUT_SPACE} white space characters in a row, also
 *    when the mix has no period.
 *
 * A character is one Unicode code point. The guard keeps no text except the
 * small ring of the loop scan, and chunk borders have no effect. The error
 * holds no raw output: only the rule, the counts and `U+XXXX` labels.
 *
 * @module llm/codec/output-guard
 */

import type { ErrorClass } from "@minimal-agent/core/plugin-api/llm/errors"

import { LoopScan } from "../../../plugin-api/src/llm/loop-scan.ts"
import { OUTPUT_RUNAWAY_TAG } from "../transport/retry-policy.ts"

import { codePointLabel } from "./tool-arg-guard.ts"

/**
 * Characters in a row that trip the `loop` rule in text and reasoning. The
 * maximum in 41,796 good blocks was 158, so the margin is about 50 times. Tool
 * arguments have a higher limit (`MAX_TOOL_ARG_LOOP_CHARS`): they can hold files.
 */
export const MAX_OUTPUT_LOOP_CHARS = 8192

/**
 * White space characters in a row that trip the `space` rule. The maximum in
 * 41,796 good blocks was 93, so the margin is about 44 times.
 */
export const MAX_OUTPUT_SPACE = 4096

/** Most code points of the unit that an error lists. */
const MAX_LISTED_CODE_POINTS = 8

/** The block kind that the guard reads. Refusal text is `text`. */
export type OutputChannel = "text" | "thinking"

/** What tripped, with no raw output. */
export interface OutputTrip {
  where: OutputChannel
  rule: "loop" | "space"
  /** Characters of the block read when the guard tripped. */
  chars: number
  /** Characters in a row that the rule counted. */
  repeated: number
  /** Characters in one unit. Only for the `loop` rule. */
  unit?: number
  /** The first characters of the unit as `U+XXXX`. Empty for the `space` rule. */
  codePoints: string[]
}

/** True for a Unicode `White_Space` code point. */
function isSpace(cp: number): boolean {
  if (cp < 0x80) return cp === 0x20 || (cp >= 0x09 && cp <= 0x0d)
  if (cp < 0x1680) return cp === 0x85 || cp === 0xa0
  return (
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0x1680
  )
}

/**
 * The tagged error of a runaway text or reasoning block: `streamErrorType`
 * {@link OUTPUT_RUNAWAY_TAG}, class `transient`. The stop table permits one
 * retry in a round.
 */
export class OutputRunawayError extends Error {
  readonly streamErrorType = OUTPUT_RUNAWAY_TAG
  readonly errorClass: ErrorClass = "transient"
  readonly where: OutputChannel
  readonly rule: OutputTrip["rule"]
  readonly repeated: number

  constructor(trip: OutputTrip) {
    const what =
      trip.rule === "loop"
        ? `${trip.repeated} characters in a row that repeat a unit of ${trip.unit} (${trip.codePoints.join(" ")})`
        : `${trip.repeated} white space characters in a row`
    super(
      `${OUTPUT_RUNAWAY_TAG}: the model repeated its output without end, and the harness stopped it: ${trip.rule} rule in ${trip.where} at ${trip.chars} characters, ${what}`,
    )
    this.name = "OutputRunawayError"
    this.where = trip.where
    this.rule = trip.rule
    this.repeated = trip.repeated
  }
}

/** The guard of one text or reasoning block. */
export class OutputGuard {
  private readonly where: OutputChannel
  private readonly loop = new LoopScan(MAX_OUTPUT_LOOP_CHARS)
  private chars = 0
  private space = 0
  private pendingHigh = 0

  constructor(where: OutputChannel) {
    this.where = where
  }

  /**
   * Read the next streamed chunk.
   *
   * @throws OutputRunawayError when a rule trips.
   */
  feed(chunk: string): void {
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i)
      const high = this.pendingHigh
      if (high !== 0) {
        this.pendingHigh = 0
        if (c >= 0xdc00 && c <= 0xdfff) {
          this.codePoint(0x10000 + ((high - 0xd800) << 10) + (c - 0xdc00))
          continue
        }
        this.codePoint(high)
      }
      // The low half can come in the next chunk.
      if (c >= 0xd800 && c <= 0xdbff) this.pendingHigh = c
      else this.codePoint(c)
    }
  }

  private codePoint(cp: number): void {
    this.chars++
    if (isSpace(cp)) {
      if (++this.space >= MAX_OUTPUT_SPACE) {
        throw this.error({ rule: "space", repeated: this.space, codePoints: [] })
      }
    } else {
      this.space = 0
    }
    if (this.loop.push(cp)) {
      throw this.error({
        rule: "loop",
        repeated: this.loop.length,
        unit: this.loop.unit,
        codePoints: this.loop.unitCodePoints(MAX_LISTED_CODE_POINTS).map(codePointLabel),
      })
    }
  }

  private error(trip: Omit<OutputTrip, "where" | "chars">): OutputRunawayError {
    return new OutputRunawayError({ where: this.where, chars: this.chars, ...trip })
  }
}
