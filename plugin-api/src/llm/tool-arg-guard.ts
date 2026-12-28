/**
 * Tool-argument stream guard: stop a runaway tool-call argument early.
 *
 * A model can loop inside a JSON string of a tool call and stream invisible
 * characters (`U+200B U+FEFF ...`) until the output cap. The guard reads the
 * argument JSON chunk by chunk and trips on one of five rules:
 *
 * 1. `run`: `maxRun` code points in a row of `\p{Cf}` (format characters)
 *    inside one JSON string. Any other code point resets the run.
 * 2. `repeat`: one window of 1 to `window` code points repeated `maxRepeats`
 *    times in a row inside one JSON string, when each code point of the window
 *    is `\p{Cf}`.
 * 3. `space`: `maxSpace` JSON whitespace characters in a row between two
 *    tokens, outside each string. Strict JSON output permits this whitespace,
 *    so a model that cannot continue a string can loop there with no end.
 * 4. `bytes`: the argument is larger than `maxBytes` (UTF-8), for all
 *    content.
 * 5. `loop`: one unit of 1 to 64 code points of any content, repeated with no
 *    change for `maxLoop` code points in a row inside one JSON string
 *    (`loop-scan.ts`). `Write` and `Edit` do not have this rule.
 *
 * Whitespace inside a string and visible text never trip rules 1 to 3: a file
 * can hold long indents, `----` rules, base64 and repeated words.
 *
 * Only the inside of JSON strings counts for rules 1, 2 and 5. `\uXXXX` escapes
 * are decoded first, so `"\u200b"` counts as `U+200B`. The field is the last
 * object key at depth 1, when known.
 *
 * A trip is data ({@link GuardTrip}). It never holds raw argument text: code
 * points are `U+XXXX` labels, and the tool and field names are escaped.
 *
 * Two forms:
 *
 * - {@link createToolArgGuard}: incremental, pure, `push(chunk)` gives a
 *   {@link GuardTrip} or `null`. For a provider translator that buffers the
 *   argument and emits no delta.
 * - {@link ToolArgGuard}: the same guard, but it throws a
 *   {@link ToolArgsRunawayError} (the stream assembler uses it).
 *
 * @module llm/tool-arg-guard
 */

import type { ErrorClass } from "./errors.ts"
import { LoopScan } from "./loop-scan.ts"

/** `streamErrorType` of a runaway tool argument. The retry policy reads it. */
export const TOOL_ARGS_RUNAWAY_TAG = "tool_args_runaway"

/**
 * Code points in a row that trip the `loop` rule in a tool argument. It is 4
 * times the limit for text and reasoning (`MAX_OUTPUT_LOOP_CHARS` in core),
 * because an argument of any tool can hold file content that repeats
 * legitimately (a heredoc in a shell command, a file tool of an MCP server, a
 * report), and core cannot know which fields do. A false trip can occur again
 * on the one retry, and then the turn stops. The cost: a real loop runs 4 times
 * longer. For example, at the rate of one recorded runaway (about 700
 * characters each second) the trip comes after about 47 s. Other rates occur.
 *
 * Known limit: legitimate content that repeats one unit for 32,768 or more code
 * points still trips in each tool that is not exempt (only `Write` and `Edit`
 * are, see {@link toolArgLimitsFor}).
 */
export const MAX_TOOL_ARG_LOOP_CHARS = 32_768

/** The rule that tripped. */
export type ToolArgGuardRule = "run" | "repeat" | "space" | "bytes" | "loop"

/** Limits of one guard. One guard is for one tool call. */
export interface ToolArgGuardOptions {
  /** Tool name, for the trip data. */
  tool: string
  /** Largest argument size, in UTF-8 bytes. */
  maxBytes: number
  /** Most `Cf` code points in a row inside a string. */
  maxRun: number
  /** Most repeats in a row of one short window of only `Cf` code points. */
  maxRepeats: number
  /** Largest window size the repeat rule tries (1 to 4). Each size from 1 up is tried. */
  window: number
  /** Most JSON whitespace characters in a row outside a string. */
  maxSpace: number
  /**
   * Code points in a row inside a string that repeat one unit of 1 to 64 code
   * points. 256 or more. `Infinity`: no loop rule.
   */
  maxLoop: number
}

/** The tunable limits, with no tool. */
export type ToolArgLimits = Omit<ToolArgGuardOptions, "tool">

/**
 * Default limits (SPEC phase 2, tunable). 256 KB per call, 64 code points
 * in a row, 256 repeats, windows of 1 and 2 code points (PLAN U1 step 2), and
 * 1,024 whitespace characters between two tokens (more than any normal indent).
 * `maxLoop`: see {@link MAX_TOOL_ARG_LOOP_CHARS}.
 */
export const DEFAULT_TOOL_ARG_GUARD: Readonly<ToolArgLimits> = Object.freeze({
  maxBytes: 262_144,
  maxRun: 64,
  maxRepeats: 256,
  window: 2,
  maxSpace: 1024,
  maxLoop: MAX_TOOL_ARG_LOOP_CHARS,
})

/**
 * Per-tool limit overrides. `Write` and `Edit` carry whole files, so their
 * byte cap is 4 MiB (under the 5 MiB block cap), and they have no loop rule: a
 * file can repeat one unit legitimately. One place to tune: the core stream
 * assembler and provider translators read it through
 * {@link toolArgLimitsFor}.
 */
const TOOL_ARG_LIMITS: Readonly<Record<string, Partial<ToolArgLimits>>> = Object.freeze({
  Write: { maxBytes: 4 * 1024 * 1024, maxLoop: Number.POSITIVE_INFINITY },
  Edit: { maxBytes: 4 * 1024 * 1024, maxLoop: Number.POSITIVE_INFINITY },
})

/**
 * The limit overrides of one tool. `{}`: the defaults
 * ({@link DEFAULT_TOOL_ARG_GUARD}). Spread the result into the options of
 * {@link createToolArgGuard} to apply the same limits as core.
 */
export function toolArgLimitsFor(tool: string): Partial<ToolArgLimits> {
  return Object.hasOwn(TOOL_ARG_LIMITS, tool) ? { ...TOOL_ARG_LIMITS[tool] } : {}
}

/** Largest window size the repeat rule supports. */
const MAX_WINDOW = 4
/** Most distinct code points a trip lists. */
const MAX_LISTED_CODE_POINTS = 8
/** Longest key the guard keeps for the field path. */
const MAX_KEY_CHARS = 64

/** What tripped, with no raw argument text. */
export interface GuardTrip {
  tool: string
  /** Last object key at depth 1, escaped. Absent when unknown, and for the `space` rule. */
  field?: string
  /** Argument bytes read when the guard tripped. */
  bytes: number
  /**
   * The repeated code points as `U+XXXX`. Empty for the `space` and `bytes`
   * rules. For the `loop` rule: the first 8 code points of the unit.
   */
  codePoints: string[]
  rule: ToolArgGuardRule
  /** Only for the `loop` rule: code points in one unit. */
  unit?: number
  /** Only for the `loop` rule: code points in a row that repeat the unit. */
  repeated?: number
}

/** The incremental guard. */
export interface ToolArgScanner {
  /** Read the next chunk of argument JSON. Gives the trip, or `null`. A trip stays. */
  push(chunk: string): GuardTrip | null
  /** UTF-8 bytes read so far. */
  readonly bytes: number
  /** The trip, once the guard tripped. */
  readonly trip: GuardTrip | null
}

/** `U+XXXX` label of one code point. */
export function codePointLabel(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`
}

/** Characters that never go out raw: format, control and separators (not U+0020). */
const UNSAFE_CHAR = /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Zs}]/gu

/** Escape each unsafe character of a name as `U+XXXX`, and cut it to 64 characters. */
function safeName(s: string): string {
  const cut = Array.from(s).slice(0, MAX_KEY_CHARS).join("")
  return cut.replace(UNSAFE_CHAR, (ch) =>
    ch === " " ? ch : codePointLabel(ch.codePointAt(0) ?? 0),
  )
}

const FORMAT_CHAR = /^\p{Cf}$/u

/**
 * True for a `\p{Cf}` (format) code point, such as U+200B or U+FEFF.
 * Whitespace and visible text are not noise: a file can hold long runs
 * of them.
 */
function isNoise(cp: number): boolean {
  if (cp < 0x80) return false
  return FORMAT_CHAR.test(String.fromCodePoint(cp))
}

/** UTF-8 bytes of one UTF-16 code unit (a pair counts 4 on its high half). */
function unitBytes(c: number): number {
  if (c < 0x80) return 1
  if (c < 0x800) return 2
  if (c >= 0xd800 && c <= 0xdbff) return 4
  if (c >= 0xdc00 && c <= 0xdfff) return 0
  return 3
}

const SIMPLE_ESCAPES: Readonly<Record<string, number>> = {
  n: 10,
  t: 9,
  r: 13,
  b: 8,
  f: 12,
}

const OPEN_OBJECT = 0x7b
const OPEN_ARRAY = 0x5b

/** True for the four whitespace characters that JSON permits between tokens. */
function isJsonSpace(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09
}

/** The state machine behind {@link createToolArgGuard}. */
class Scanner implements ToolArgScanner {
  bytes = 0
  trip: GuardTrip | null = null
  private readonly opts: ToolArgGuardOptions
  private readonly windowMax: number
  private readonly stack: number[] = []
  private inString = false
  private escape = false
  private hex: string | null = null
  private pendingHigh = -1
  private keyBuf: string | null = null
  private lastString: string | null = null
  private field: string | undefined
  private space = 0
  private run = 0
  private runCps: number[] = []
  private recent: number[] = []
  private readonly matches: number[] = [0, 0, 0, 0, 0]
  /** Absent: this tool has no loop rule. */
  private readonly loop: LoopScan | undefined

  constructor(opts: ToolArgGuardOptions) {
    this.opts = opts
    this.windowMax = Math.min(MAX_WINDOW, Math.max(1, Math.floor(opts.window)))
    this.loop = Number.isFinite(opts.maxLoop) ? new LoopScan(opts.maxLoop) : undefined
  }

  push(chunk: string): GuardTrip | null {
    if (this.trip) return this.trip
    for (let i = 0; i < chunk.length && !this.trip; i++) {
      const c = chunk.charCodeAt(i)
      this.bytes += unitBytes(c)
      this.unit(c)
    }
    if (!this.trip && this.bytes > this.opts.maxBytes) this.tripWith("bytes", [])
    return this.trip
  }

  private unit(c: number): void {
    if (!this.inString) {
      this.structural(c)
      return
    }
    if (this.hex !== null) {
      this.hexDigit(c)
      return
    }
    if (this.escape) {
      this.escape = false
      const ch = String.fromCharCode(c)
      if (ch === "u") this.hex = ""
      else this.decoded(SIMPLE_ESCAPES[ch] ?? c)
      return
    }
    if (c === 0x5c) this.escape = true
    else if (c === 0x22) this.endString()
    else this.decoded(c)
  }

  private structural(c: number): void {
    if (isJsonSpace(c)) {
      this.space++
      if (this.space >= this.opts.maxSpace) this.tripWith("space", [])
      return
    }
    this.space = 0
    switch (c) {
      case 0x22:
        this.inString = true
        this.keyBuf = this.atTopObject() ? "" : null
        break
      case OPEN_OBJECT:
      case OPEN_ARRAY:
        this.stack.push(c)
        this.lastString = null
        break
      case 0x7d:
      case 0x5d:
        this.stack.pop()
        this.lastString = null
        break
      case 0x3a:
        if (this.atTopObject() && this.lastString !== null) this.field = safeName(this.lastString)
        this.lastString = null
        break
      case 0x2c:
        this.lastString = null
        break
      default:
        break
    }
  }

  private atTopObject(): boolean {
    return this.stack.length === 1 && this.stack[0] === OPEN_OBJECT
  }

  private hexDigit(c: number): void {
    const ch = String.fromCharCode(c)
    if (!/^[0-9a-fA-F]$/.test(ch)) {
      // Invalid escape: drop it and read this unit as plain string text.
      this.hex = null
      this.unit(c)
      return
    }
    const hex = `${this.hex ?? ""}${ch}`
    if (hex.length < 4) {
      this.hex = hex
      return
    }
    const value = Number.parseInt(hex, 16)
    this.hex = null
    this.decoded(value)
  }

  /** One decoded UTF-16 unit of string content. Pairs join into one code point. */
  private decoded(u: number): void {
    if (u >= 0xd800 && u <= 0xdbff) {
      if (this.pendingHigh >= 0) this.codePoint(this.pendingHigh)
      this.pendingHigh = u
      return
    }
    if (u >= 0xdc00 && u <= 0xdfff && this.pendingHigh >= 0) {
      const cp = 0x10000 + ((this.pendingHigh - 0xd800) << 10) + (u - 0xdc00)
      this.pendingHigh = -1
      this.codePoint(cp)
      return
    }
    if (this.pendingHigh >= 0) {
      const high = this.pendingHigh
      this.pendingHigh = -1
      this.codePoint(high)
      if (this.trip) return
    }
    this.codePoint(u)
  }

  private endString(): void {
    if (this.pendingHigh >= 0) {
      const high = this.pendingHigh
      this.pendingHigh = -1
      this.codePoint(high)
    }
    this.inString = false
    this.escape = false
    this.lastString = this.keyBuf
    this.keyBuf = null
    this.run = 0
    this.runCps = []
    this.recent = []
    this.matches.fill(0)
    this.loop?.reset()
  }

  private codePoint(cp: number): void {
    if (this.trip) return
    if (this.keyBuf !== null && this.keyBuf.length < MAX_KEY_CHARS * 2) {
      this.keyBuf += String.fromCodePoint(cp)
    }
    if (isNoise(cp)) {
      this.run++
      if (this.runCps.length < MAX_LISTED_CODE_POINTS && !this.runCps.includes(cp)) {
        this.runCps.push(cp)
      }
      if (this.run >= this.opts.maxRun) {
        this.tripWith("run", this.runCps)
        return
      }
    } else {
      this.run = 0
      this.runCps = []
    }
    const recent = this.recent
    for (let k = 1; k <= this.windowMax; k++) {
      const match = recent.length >= k && recent[recent.length - k] === cp
      this.matches[k] = match ? (this.matches[k] ?? 0) + 1 : 0
      if ((this.matches[k] ?? 0) >= (this.opts.maxRepeats - 1) * k) {
        const windowCps = [...recent.slice(recent.length - k + 1), cp]
        // Only an all-Cf window is noise. Visible text (`----`, base64
        // `AAAA`, `abab`) and RTL text with marks (`U+200F |`) repeat
        // legitimately.
        if (windowCps.every(isNoise)) {
          this.tripWith("repeat", windowCps)
          return
        }
      }
    }
    recent.push(cp)
    if (recent.length > MAX_WINDOW) recent.shift()
    const loop = this.loop
    if (loop?.push(cp)) {
      this.tripWith("loop", loop.unitCodePoints(MAX_LISTED_CODE_POINTS), {
        unit: loop.unit,
        repeated: loop.length,
      })
    }
  }

  private tripWith(
    rule: ToolArgGuardRule,
    cps: readonly number[],
    counts: Pick<GuardTrip, "unit" | "repeated"> = {},
  ): void {
    // Whitespace between tokens is in no field: the last value can be correct.
    const field = rule === "space" ? undefined : this.field
    this.trip = {
      tool: safeName(this.opts.tool),
      ...(field !== undefined ? { field } : {}),
      bytes: this.bytes,
      codePoints: cps.map(codePointLabel),
      rule,
      ...counts,
    }
  }
}

/** Fill the absent limits with {@link DEFAULT_TOOL_ARG_GUARD}. */
function withDefaults(opts: { tool: string } & Partial<ToolArgLimits>): ToolArgGuardOptions {
  return {
    tool: opts.tool,
    maxBytes: opts.maxBytes ?? DEFAULT_TOOL_ARG_GUARD.maxBytes,
    maxRun: opts.maxRun ?? DEFAULT_TOOL_ARG_GUARD.maxRun,
    maxRepeats: opts.maxRepeats ?? DEFAULT_TOOL_ARG_GUARD.maxRepeats,
    window: opts.window ?? DEFAULT_TOOL_ARG_GUARD.window,
    maxSpace: opts.maxSpace ?? DEFAULT_TOOL_ARG_GUARD.maxSpace,
    maxLoop: opts.maxLoop ?? DEFAULT_TOOL_ARG_GUARD.maxLoop,
  }
}

/**
 * A new incremental guard for one tool call. Absent limits take
 * {@link DEFAULT_TOOL_ARG_GUARD}. Pure: it throws nothing and does no I/O.
 */
export function createToolArgGuard(
  opts: { tool: string } & Partial<ToolArgLimits>,
): ToolArgScanner {
  return new Scanner(withDefaults(opts))
}

/** Scan one complete argument JSON (a one-shot input). Gives the trip, or `null`. */
export function scanToolArgs(
  json: string,
  opts: { tool: string } & Partial<ToolArgLimits>,
): GuardTrip | null {
  return createToolArgGuard(opts).push(json)
}

/**
 * The tagged error of a runaway tool argument: `streamErrorType`
 * {@link TOOL_ARGS_RUNAWAY_TAG}, class `transient`. The message holds only
 * the tool, the field, the rule, the counts and `U+XXXX` labels.
 */
export class ToolArgsRunawayError extends Error {
  readonly streamErrorType = TOOL_ARGS_RUNAWAY_TAG
  readonly errorClass: ErrorClass = "transient"
  readonly tool: string
  readonly field: string | undefined
  readonly bytes: number
  readonly codePoints: string[]
  readonly rule: ToolArgGuardRule
  /** Only for the `loop` rule: code points in a row that repeat the unit. */
  readonly repeated: number | undefined

  constructor(trip: GuardTrip) {
    const where = trip.field !== undefined ? `${trip.tool}.${trip.field}` : trip.tool
    const cps = trip.codePoints.length > 0 ? ` (${trip.codePoints.join(" ")})` : ""
    const loop =
      trip.rule === "loop"
        ? `, ${trip.repeated} characters in a row that repeat a unit of ${trip.unit}`
        : ""
    super(
      `${TOOL_ARGS_RUNAWAY_TAG}: ${trip.rule} rule tripped in ${where} at ${trip.bytes} bytes${loop}${cps}`,
    )
    this.name = "ToolArgsRunawayError"
    this.tool = trip.tool
    this.field = trip.field
    this.bytes = trip.bytes
    this.codePoints = [...trip.codePoints]
    this.rule = trip.rule
    this.repeated = trip.repeated
  }
}

/** The tagged error for a trip. A provider translator throws it to end the stream. */
export function toolArgsRunawayError(trip: GuardTrip): ToolArgsRunawayError {
  return new ToolArgsRunawayError(trip)
}

/** Throw the tagged error for a trip. */
export function throwToolArgsRunaway(trip: GuardTrip): never {
  throw new ToolArgsRunawayError(trip)
}

/** The guard of one tool call that throws {@link ToolArgsRunawayError} on a trip. */
export class ToolArgGuard {
  private readonly opts: ToolArgGuardOptions
  private readonly scanner: ToolArgScanner

  constructor(opts: ToolArgGuardOptions) {
    this.opts = opts
    this.scanner = new Scanner(opts)
  }

  /** Read the next streamed chunk. Throws on a trip. */
  feed(chunk: string): void {
    const trip = this.scanner.push(chunk)
    if (trip) throw new ToolArgsRunawayError(trip)
  }

  /** Scan one complete argument JSON, whole or in chunks, with a fresh state. Throws on a trip. */
  check(json: string | Iterable<string>): void {
    const fresh = new ToolArgGuard(this.opts)
    for (const chunk of typeof json === "string" ? [json] : json) fresh.feed(chunk)
  }
}
