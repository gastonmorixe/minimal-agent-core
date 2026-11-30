/**
 * Normalizer of the Bash golden files (`__golden__/bash/*.json`).
 *
 * The golden files are the parity contract for the later move of Bash into
 * `ma-shell-plugin` (ADR 0002). They hold the result of today's core Bash
 * for a fixed list of rows. This module holds the pure functions that turn a
 * raw result record into the committed record. It does no I/O, no timing and
 * no spawn. Each rule below removes one thing that is not the same on every
 * machine. Nothing else is changed.
 *
 * The rules:
 *
 * 1. Root rule. The test makes a temp dir whose path depends on the OS
 *    (`/private/var/folders/...` on macOS, `/tmp/...` on Linux). Every copy
 *    of that path in a string becomes {@link TMP_TOKEN}.
 * 2. Byte count rule. A byte count of the clamp data (`shownBytes`,
 *    `totalBytes`, `cutByte`) counts the long path. After rule 1, each count
 *    drops by `copies * (path bytes - token bytes)`. This is right only for
 *    a plain result, where the counts are those of `content`. A clamped
 *    result with a path in it is refused, because its cut point would depend
 *    on the path length.
 * 3. Volatile totals rule. The output cap row kills the child after a chunk
 *    that crosses the cap. The size of that last chunk depends on the OS
 *    pipe, so the totals of that row (`totalBytes`, `totalLines`,
 *    `noticeTotalLines`, and the same numbers inside text) are not stable.
 *    For that row, each total becomes {@link VOLATILE_MARK}, after a check
 *    that `totalBytes` is in the range that the row gives.
 * 4. Long text rule (last). A string over {@link INLINE_TEXT_MAX_BYTES}
 *    bytes is stored as a digest: its size, its SHA-256 and its head and
 *    tail. That is still exact (the hash covers every byte) and the file
 *    stays small. It runs after rules 1 to 3, so the hash is of the final
 *    text.
 *
 * Timing numbers and pids are not in a record at all, so no rule is needed
 * for them.
 *
 * @module tools/bash-golden-normalize
 */

import { createHash } from "node:crypto"

/** What the root path becomes in a golden file (rule 1). */
export const TMP_TOKEN = "<TMP>"

/** The fixed text that stands for a volatile number in a golden file (rule 3). */
export const VOLATILE_MARK = "<volatile>"

/** A string up to this size (UTF-8 bytes) is stored whole. A larger string is stored as a digest (rule 4). */
export const INLINE_TEXT_MAX_BYTES = 4096

/** Characters of the head and of the tail that a digest keeps. */
const DIGEST_EDGE_CHARS = 80

/** Keys of the clamp data that count bytes of the text (rule 2). */
const BYTE_COUNT_KEYS: ReadonlySet<string> = new Set(["shownBytes", "totalBytes", "cutByte"])

/** Keys of the clamp data that are totals of the whole source (rule 3). */
const TOTAL_KEYS: ReadonlySet<string> = new Set(["totalBytes", "totalLines", "noticeTotalLines"])

/** A plain JSON value (what `JSON.parse` gives). */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** What a long string becomes (rule 4). */
export interface TextDigest {
  /** UTF-8 size of the text. */
  readonly bytes: number
  /** Hex SHA-256 of the UTF-8 bytes of the text. */
  readonly sha256: string
  /** The first characters of the text. */
  readonly head: string
  /** The last characters of the text. */
  readonly tail: string
}

/** The range that `totalBytes` of a volatile row must be in, and the values to mask (rule 3). */
export interface VolatileTotals {
  /** Smallest allowed `totalBytes`. */
  readonly minBytes: number
  /** Largest allowed `totalBytes`. */
  readonly maxBytes: number
  /** The numbers that are volatile in this result. Each whole number in a text becomes {@link VOLATILE_MARK}. */
  readonly values: readonly number[]
}

/** What the normalizer needs to know about one result. */
export interface NormalizeOptions {
  /** The real paths of the temp root (rule 1 and 2). */
  readonly roots: readonly string[]
  /** The `content` before rule 1. It gives the byte delta (rule 2). */
  readonly rawContent: string
  /** True when the clamp cut the content. */
  readonly truncated: boolean
  /** Rule 3. Set only for the row whose totals are not stable. */
  readonly volatile?: VolatileTotals
}

/** Replace each copy of each root path with {@link TMP_TOKEN} (rule 1). Longest root first. */
export function scrubRoots(text: string, roots: readonly string[]): string {
  let out = text
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    if (root.length > 0) out = out.split(root).join(TMP_TOKEN)
  }
  return out
}

/**
 * The bytes that rule 1 removes from `text` (rule 2): for each root, the number
 * of copies times (path bytes minus token bytes), summed over the roots.
 */
export function rootByteDelta(text: string, roots: readonly string[]): number {
  let delta = 0
  let rest = text
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    if (root.length === 0) continue
    const copies = rest.split(root).length - 1
    delta += copies * (Buffer.byteLength(root, "utf8") - TMP_TOKEN.length)
    rest = rest.split(root).join(TMP_TOKEN)
  }
  return delta
}

/** Replace each whole-number copy of each volatile value in `text` with {@link VOLATILE_MARK} (rule 3). */
export function maskVolatile(text: string, values: readonly number[]): string {
  let out = text
  for (const v of values) out = out.replace(new RegExp(`(?<!\\d)${v}(?!\\d)`, "g"), VOLATILE_MARK)
  return out
}

/**
 * Apply the rules 1 to 3 to a plain record, deep. `record` is not changed.
 * @throws If a clamped result holds a root path, or a volatile `totalBytes` is out of range.
 */
export function normalizeRecord(record: Json, opts: NormalizeOptions): Json {
  const delta = rootByteDelta(opts.rawContent, opts.roots)
  if (delta !== 0 && opts.truncated) {
    throw new Error("a clamped result holds a root path: its cut point depends on the path length")
  }
  const walk = (value: Json, key: string | undefined): Json => {
    if (typeof value === "string") {
      const scrubbed = scrubRoots(value, opts.roots)
      return opts.volatile ? maskVolatile(scrubbed, opts.volatile.values) : scrubbed
    }
    if (typeof value === "number") return numberRule(value, key, delta, opts.volatile)
    if (Array.isArray(value)) return value.map((v) => walk(v, undefined))
    if (value !== null && typeof value === "object") {
      const out: { [key: string]: Json } = {}
      for (const [k, v] of Object.entries(value)) out[k] = walk(v, k)
      return out
    }
    return value
  }
  return walk(record, undefined)
}

/** Rules 2 and 3 for one number. */
function numberRule(
  value: number,
  key: string | undefined,
  delta: number,
  volatile: VolatileTotals | undefined,
): Json {
  if (key === undefined) return value
  if (volatile !== undefined && TOTAL_KEYS.has(key)) {
    if (key === "totalBytes" && (value < volatile.minBytes || value > volatile.maxBytes)) {
      throw new Error(
        `volatile ${key} ${value} is out of range ${volatile.minBytes}..${volatile.maxBytes}`,
      )
    }
    return VOLATILE_MARK
  }
  if (delta !== 0 && BYTE_COUNT_KEYS.has(key)) return value - delta
  return value
}

/** A string for a golden file: whole when short, else its digest (rule 4). */
export function describeText(text: string): string | TextDigest {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes <= INLINE_TEXT_MAX_BYTES) return text
  return {
    bytes,
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    head: text.slice(0, DIGEST_EDGE_CHARS),
    tail: text.slice(-DIGEST_EDGE_CHARS),
  }
}

/** Apply rule 4 to every string of a record, deep. Run it after {@link normalizeRecord}. */
export function digestLongTexts(record: Json): Json {
  if (typeof record === "string") return describeText(record) as Json
  if (Array.isArray(record)) return record.map(digestLongTexts)
  if (record !== null && typeof record === "object") {
    const out: { [key: string]: Json } = {}
    for (const [k, v] of Object.entries(record)) out[k] = digestLongTexts(v)
    return out
  }
  return record
}
