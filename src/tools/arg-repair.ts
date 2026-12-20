/**
 * Opt-in repair of identifier arguments (SPEC phase 3, D2).
 *
 * A tool schema opts a top-level string property in with
 * `"x-ma-repair": "identifier"` next to a `pattern`. Core then removes
 * invisible format characters (`\p{Cf}`), trims Unicode white space, and
 * removes one wrapping pair or a trailing run of noise (a backtick, a quote,
 * a double quote, or one of `. , ; :`). Core
 * accepts the result only when the raw value fails `pattern` and the
 * repaired value passes it. Every other case keeps the raw value.
 *
 * The core validator ignores `pattern`, so this module compiles it itself,
 * one time per schema node. A raw value longer than
 * {@link MAX_REPAIR_CHARS} is never tested against it (ReDoS guard).
 * {@link stripRepairKeywords} removes every `x-ma-` keyword before a schema
 * goes to a provider: an `x-` keyword makes some strict converters refuse
 * the tool, and some providers reject unknown keys.
 *
 * Pure functions. No I/O. Only the `from` value of a {@link Repair} can hold
 * a raw `Cf` character: escape it with {@link escapeCodePoints}.
 *
 * @module tools/arg-repair
 */

/** The schema keyword of the opt-in. */
export const REPAIR_KEYWORD = "x-ma-repair"

/** The only repair mode today. */
export const REPAIR_IDENTIFIER = "identifier"

/** The prefix of the harness-only schema keywords. */
const HARNESS_KEYWORD_PREFIX = "x-ma-"

/** One accepted repair of one field. */
export interface Repair {
  /** The input field name (a top-level property). */
  readonly field: string
  /** The raw value. Can hold `Cf` characters: escape it before any output. */
  readonly from: string
  /** The repaired value. It passes the `pattern` of the field. */
  readonly to: string
  /** The removed code points, in `U+XXXX` form, in source order. */
  readonly removed: readonly string[]
}

const CF_RE = /\p{Cf}/u
const WS_RE = /\p{White_Space}/u
/** Noise characters after an identifier. */
const NOISE = new Set(["`", "'", '"', ".", ",", ";", ":"])
/** The wrapping pairs: the same quote on both ends. */
const WRAP = new Set(["`", "'", '"'])

/** `U+XXXX` (at least 4 hex digits, upper case) of one code point. */
function codePointName(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`
}

/**
 * Code points that may stay raw in an escaped string: visible ASCII, but no
 * backslash and no repair punctuation (`NOISE`), so a removed quote or a
 * removed period is always visible as `U+XXXX`.
 */
function isSafe(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  return cp > 0x20 && cp < 0x7f && ch !== "\\" && !NOISE.has(ch)
}

/**
 * The escaped form of `s`: runs of visible ASCII in double quotes, every
 * other code point as `U+XXXX`, parts joined with `" + "`, a run of named
 * code points joined with one space. Example: `"1a' "` gives
 * `"1a" + U+0027 U+0020`. The result never holds a raw `Cf` character.
 */
export function escapeCodePoints(s: string): string {
  if (s === "") return '""'
  const parts: string[] = []
  let safe = ""
  let named: string[] = []
  for (const ch of s) {
    if (isSafe(ch)) {
      if (named.length > 0) parts.push(named.join(" "))
      named = []
      safe += ch
    } else {
      if (safe !== "") parts.push(`"${safe}"`)
      safe = ""
      named.push(codePointName(ch))
    }
  }
  if (safe !== "") parts.push(`"${safe}"`)
  if (named.length > 0) parts.push(named.join(" "))
  return parts.join(" + ")
}

/** The indexes that `keep` still marks. */
function keptIndexes(keep: readonly boolean[]): number[] {
  return keep.flatMap((k, i) => (k ? [i] : []))
}

/** Unmark the white space at both ends of the kept code points. */
function trimKept(chars: readonly string[], keep: boolean[]): void {
  const idx = keptIndexes(keep)
  for (const i of idx) {
    if (!WS_RE.test(chars[i] ?? "")) break
    keep[i] = false
  }
  for (const i of idx.reverse()) {
    if (!keep[i] || !WS_RE.test(chars[i] ?? "")) break
    keep[i] = false
  }
}

/**
 * Repair one identifier. Steps: remove each `\p{Cf}` code point, trim
 * `\p{White_Space}` at both ends, remove one wrapping pair or a trailing
 * noise run, trim again. Non-null only when `raw` fails `pattern` and the
 * result passes it.
 *
 * @param raw - The raw value from the model.
 * @param pattern - The compiled `pattern` of the field.
 * @returns The repaired value and the removed code points, or `null`.
 */
export function repairIdentifier(
  raw: string,
  pattern: RegExp,
): { value: string; removed: string[] } | null {
  if (pattern.test(raw)) return null
  const chars = Array.from(raw)
  const keep = chars.map((ch) => !CF_RE.test(ch))
  trimKept(chars, keep)
  const idx = keptIndexes(keep)
  const first = idx[0]
  const last = idx[idx.length - 1]
  const head = first === undefined ? "" : (chars[first] ?? "")
  if (idx.length >= 2 && last !== undefined && WRAP.has(head) && chars[last] === head) {
    keep[first as number] = false
    keep[last] = false
  } else {
    for (const i of idx.reverse()) {
      if (!NOISE.has(chars[i] ?? "")) break
      keep[i] = false
    }
  }
  trimKept(chars, keep)
  const value = chars.filter((_, i) => keep[i]).join("")
  if (value === "" || !pattern.test(value)) return null
  return { value, removed: chars.flatMap((ch, i) => (keep[i] ? [] : [codePointName(ch)])) }
}

/**
 * The longest raw value that core repairs. A longer value is not tested
 * against `pattern`: a manifest pattern can backtrack (ReDoS) on a long
 * model value.
 */
export const MAX_REPAIR_CHARS = 256

/** The compiled `pattern` of each schema property node. `null`: absent or invalid. */
const patternCache = new WeakMap<object, RegExp | null>()
let compileCount = 0

/**
 * The pattern cache, for tests only.
 * @internal
 */
export const patternCacheForTests: Pick<WeakMap<object, RegExp | null>, "set"> = patternCache

/**
 * The number of pattern compiles since the module loaded, for tests only.
 * @internal
 */
export function patternCompileCountForTests(): number {
  return compileCount
}

/** The compiled `pattern` of a schema property, or `null` (absent or invalid). Cached per node. */
function compilePattern(prop: Record<string, unknown>): RegExp | null {
  const cached = patternCache.get(prop)
  if (cached !== undefined) return cached
  const source = prop.pattern
  let re: RegExp | null = null
  if (typeof source === "string") {
    compileCount++
    try {
      re = new RegExp(source, "u")
    } catch {
      re = null
    }
  }
  patternCache.set(prop, re)
  return re
}

/** A plain object (not an array, not null). */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/**
 * Repair each top-level field of `input` whose schema property has
 * `"x-ma-repair": "identifier"`, a valid `pattern`, and a string value of
 * {@link MAX_REPAIR_CHARS} code units or fewer.
 * The input is never mutated. With no repair, `input` is the same object.
 *
 * @param input - The tool input (the copy that the round runs with).
 * @param schema - The tool `input_schema`, or `undefined`.
 * @returns The input to run with and the accepted repairs.
 */
export function repairToolInput(
  input: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): { input: Record<string, unknown>; repairs: Repair[] } {
  const props = schema?.properties
  if (!isRecord(props) || !isRecord(input)) return { input, repairs: [] }
  const repairs: Repair[] = []
  let out = input
  for (const [field, prop] of Object.entries(props)) {
    if (!isRecord(prop) || prop[REPAIR_KEYWORD] !== REPAIR_IDENTIFIER) continue
    const raw = Object.hasOwn(input, field) ? input[field] : undefined
    if (typeof raw !== "string" || raw.length > MAX_REPAIR_CHARS) continue
    const pattern = compilePattern(prop)
    const fixed = pattern === null ? null : repairIdentifier(raw, pattern)
    if (fixed === null) continue
    if (out === input) out = { ...input }
    out[field] = fixed.value
    repairs.push({ field, from: raw, to: fixed.value, removed: fixed.removed })
  }
  return { input: out, repairs }
}

/**
 * Schema keys whose value maps a name to a schema. A key of such a map is a
 * property name, not a keyword, so it is never removed.
 */
const NAME_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
])

/**
 * A copy of `schema` with every `x-ma-` keyword removed, at any depth.
 * `pattern` and every other keyword stay. A property name that starts with
 * `x-ma-` stays (it is data, not a keyword). A node with no such keyword is
 * the same object, so a schema with none is returned as is.
 */
export function stripRepairKeywords<T extends Record<string, unknown>>(schema: T): T {
  return stripNode(schema, false) as T
}

/** Strip one node. `names`: the node is a name map, so its own keys stay. */
function stripNode(node: unknown, names: boolean): unknown {
  if (Array.isArray(node)) {
    const out = node.map((v) => stripNode(v, false))
    return out.some((v, i) => v !== node[i]) ? out : node
  }
  if (!isRecord(node)) return node
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (!names && key.startsWith(HARNESS_KEYWORD_PREFIX)) {
      changed = true
      continue
    }
    const s = stripNode(value, !names && NAME_MAPS.has(key))
    if (s !== value) changed = true
    out[key] = s
  }
  return changed ? out : node
}
