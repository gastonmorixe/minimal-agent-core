/**
 * Provider-neutral reader of an image limit error: a request that the
 * provider refuses because an image is too large (sides or bytes), or because
 * the request has too many images.
 *
 * It is the counterpart of `media-reject.ts`, which finds a refusal of media
 * as such and excludes each limit error. Pure: no I/O, no provider name.
 *
 * A missing value is safe, because the caller then uses a small safe size. A
 * wrong value is harmful. So a number is the limit only when a limit word
 * points directly to it, and it is not too small to be a real limit.
 *
 * @module llm/image-limit-error
 */

/** The limit that an image broke. `value` is absent when the error gives no clear one. */
export interface ImageLimitError {
  /** `side`: px of one side. `bytes`: size of one image. `count`: images in a request. */
  kind: "side" | "bytes" | "count"
  value?: number
}

/** Characters of the error that are read. A longer text does not cost more time. */
const MAX_CHARS = 4000

/** A lower side or size is not a real limit, for example the `100` of `100 images`. */
const MIN_SIDE = 512
const MIN_BYTES = 100_000

/** HTTP statuses an image limit error can carry. An absent status is accepted. */
const STATUSES = new Set([400, 413, 415, 422])

/** Texts that name a different failure: context, rate, billing, auth, thinking. */
const OTHER_FAILURE =
  /context.?(?:length|window)|\btokens?\b|rate.?limit|too many requests|quota|billing|api.?key|unauthorized|authentication|permission|thinking|signature/i

/** An image word that is not a part of a field path such as `content.0.image.source`. */
const IMAGE_WORD = /(?<![\w.])(?:images?|image_url|input_image)(?!\w|\.\w)/i
const SIDE_WORD = /dimension|pixel|\bpx\b|resolution|\b(?:width|height|side length)\b/i
const COUNT_WORD =
  /too many images|\bnum(?:ber)? of images?\b|more images? than|images? (?:count|per )|\d images?(?: ?>|,? (?:but )?(?:the )?max)/i
const BYTES_WORD = /\bsize\b|\bbytes?\b|too (?:large|big)/i

/** A lower limit. A smaller image does not help. */
const LOWER =
  /\bat least (?=\d)|\bmin(?:imum)?\b|\btoo small\b|\b(?:must|should|needs? to|ha(?:s|ve) to) be (?:larger|greater|bigger|higher|more) than\b|\bnot be (?:smaller|less|lower) than\b/i
/** An upper limit, or the words for a value that is over it. */
const UPPER =
  /[<>]|\bat most\b|\bup to\b|\bmax|\blimit|\bexceeds?\b|\b(?:larger|greater|bigger|higher|more) than\b|\bmore images? than\b|\bbe (?:smaller|less|lower) than\b/i
const TOO_MUCH = /\btoo (?:large|big|many|high)\b|\bexceed/i

/** The end of the words before a number, when they point directly to it. */
const POINTS_TO = /(?:[<>:=]|\b(?:is|are|of|to|than|most|limit|max|maximum|exceeds?)) ?$/i
/** The start of the words after a number, for example `5 MB limit`. */
const LIMIT_AFTER = /^ (?:limit|max|maximum)\b/i
const SENT_BEFORE = /\b(?:got|received|found|sent|provided) ?:? ?$/i

/** A number that is not a part of a name, a second side, and a unit. */
const NUMBER =
  /(?<![\w.,-])(\d[\d,]*(?:\.\d+)?)(?: ?[x×] ?(\d[\d,]*))?(?: ?(bytes?|[kmg]i?b|pixels?|px|images?))?(?![\w-])/gi

/** One number of the error text. */
interface Num {
  value: number
  unit: "side" | "bytes" | "count" | undefined
  /** `limit`: a limit word points to it. `sent`: the value that the request had. */
  role: "limit" | "sent" | undefined
}

function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined
  const e = err as { status?: unknown; opts?: { status?: unknown }; message?: unknown }
  if (typeof e.status === "number") return e.status
  if (typeof e.opts?.status === "number") return e.opts.status
  const m = typeof e.message === "string" ? /\bAPI (\d{3})\b/.exec(e.message) : null
  return m ? Number(m[1]) : undefined
}

function roleOf(before: string, after: string): Num["role"] {
  if (SENT_BEFORE.test(before) || /^ ?>/.test(after)) return "sent"
  if (LIMIT_AFTER.test(after)) return "limit"
  // Only the words of the same clause, after its last lower limit.
  const clause = before.split(/[,;(]/).at(-1) ?? ""
  const words = clause.split(LOWER).at(-1) ?? ""
  return UPPER.test(words) && POINTS_TO.test(words) ? "limit" : undefined
}

/** Each number of a text, with its unit and role. */
function numbersOf(text: string): Num[] {
  return [...text.matchAll(NUMBER)].map((m) => {
    const [all, first = "", second = "0", unitText = ""] = m
    const end = m.index + all.length
    const role = roleOf(text.slice(Math.max(0, m.index - 100), m.index), text.slice(end, end + 12))
    const value = Math.max(Number(first.replaceAll(",", "")), Number(second.replaceAll(",", "")))
    const unit = unitText.toLowerCase()
    if (unit === "") return { value, unit: undefined, role }
    if (unit.startsWith("p")) return { value, unit: "side", role }
    if (unit.startsWith("im")) return { value, unit: "count", role }
    const power = Math.max(0, " kmg".indexOf(unit.charAt(0)))
    const bytes = Math.floor(value * (unit.charAt(1) === "i" ? 1024 : 1000) ** power)
    return { value: bytes, unit: "bytes", role }
  })
}

/** What a sentence is about, or `undefined` when it names no side, count or size. */
function kindOf(sentence: string, numbers: readonly Num[]): ImageLimitError["kind"] | undefined {
  if (SIDE_WORD.test(sentence)) return "side"
  if (COUNT_WORD.test(sentence)) return "count"
  if (numbers.some((n) => n.unit === "count" && n.role === "limit")) return "count"
  if (BYTES_WORD.test(sentence) || numbers.some((n) => n.unit === "bytes")) return "bytes"
  return undefined
}

/**
 * The limit of a sentence. With more than one, the largest: a value that is
 * too large changes no image, and the caller then takes its next step.
 */
function limitOf(
  kind: ImageLimitError["kind"],
  numbers: readonly Num[],
  sentCount: number,
): number | undefined {
  const values = numbers
    .filter((n) => n.role === "limit")
    .filter((n) => n.unit === kind || (n.unit === undefined && kind !== "bytes"))
    .map((n) => n.value)
    .filter((v) => {
      if (kind === "side") return v >= MIN_SIDE
      if (kind === "bytes") return v >= MIN_BYTES
      return Number.isInteger(v) && v > 0 && v < sentCount
    })
  return values.length > 0 ? Math.max(...values) : undefined
}

/**
 * Read an image limit error. The image word and the limit word must be in the
 * same sentence, and the status must be 400, 413, 415, 422 or absent. A
 * sentence with only a lower limit does not count.
 *
 * @param err - The thrown value of a send.
 * @returns The limit, or `undefined` for each other error.
 */
export function imageLimitError(err: unknown): ImageLimitError | undefined {
  const status = statusOf(err)
  if (status !== undefined && !STATUSES.has(status)) return undefined
  const raw = err instanceof Error ? err.message : String(err)
  // The quotes and brackets of a JSON body are spaces, and a status such as `<400>` too.
  const text = raw.slice(0, MAX_CHARS).replace(/(?:["'`{}[\]\\ \t]|<\d{3}>)+/g, " ")
  if (OTHER_FAILURE.test(text)) return undefined
  const isSentCount = (n: Num): boolean =>
    n.role === "sent" && (n.unit === "count" || n.unit === undefined)
  const sentCount = Math.min(
    ...numbersOf(text)
      .filter(isSentCount)
      .map((n) => n.value),
  )
  for (const sentence of text.split(/[.!?](?= |$)|\n/)) {
    const upper = sentence.split(LOWER).join(" ")
    if (!IMAGE_WORD.test(sentence) || !(UPPER.test(upper) || TOO_MUCH.test(upper))) continue
    const numbers = numbersOf(sentence)
    const kind = kindOf(sentence, numbers)
    if (!kind) continue
    const value = limitOf(kind, numbers, sentCount)
    return value === undefined ? { kind } : { kind, value }
  }
  return undefined
}
