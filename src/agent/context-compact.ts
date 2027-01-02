/**
 * Shared context-compaction helpers for both legacy {@link Agent} and
 * {@link AgentCore}.
 *
 * Pure history rewrite + policy helpers live here so neither agent class
 * grows past the max-lines budget, and so REPL/SDK paths share one
 * compact contract.
 *
 * Remote compaction is provider-owned (`ProviderAdapter.compact`). When it
 * gives no usable result, callers fall back to
 * {@link buildLocalCompactMessages} with an LLM summary. Only a full context
 * (`exceeded`) uses it with no summary.
 *
 * @module agent/context-compact
 */

import type { CoreErrorJson } from "../errors/types.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import { renderCoreKind } from "../sideband/core-render.ts"
import type { SidebandApi } from "../sideband/types.ts"

import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "./synthetic-text.ts"
import type { SummaryCutFacts } from "./turn-notice.ts"

/** Why a compact was requested. */
export type CompactReason = "manual" | "auto" | "exceeded"

/** Compaction engine. Triggers (`auto`/`manual`/`exceeded`) are reasons, not modes. */
export type CompactMode = "remote" | "tail" | "local" | "fork"

/** Default trailing messages kept verbatim behind the checkpoint. */
export const DEFAULT_KEEP_TAIL = 6

/**
 * Options every `compact()` entry point accepts. All fields optional so
 * legacy callers (`{ reason }`, `{ reason, preferRemote }`) keep working.
 */
export interface CompactRequestOpts {
  reason?: CompactReason
  preferRemote?: boolean
  /** Explicit engine. Overrides the `preferRemote` default mapping. */
  mode?: CompactMode
  /** Trailing messages kept verbatim (default 6). Must be \>= 0. */
  keepTail?: number
  /** Hint passed to the summarizer and kept verbatim in the checkpoint. */
  focus?: string
  /**
   * Ignored by `AgentCore.compact`. A compaction is an exclusive job that
   * no turn signal, command timer, or caller signal aborts. Only
   * `AgentCore.abortCompact()` (explicit user input) aborts it. Kept so old
   * callers type check.
   *
   * @deprecated No effect on `AgentCore.compact`. Call `abortCompact()`.
   */
  signal?: AbortSignal
  /**
   * Optional progress sink for the local-summary LLM stream. Called per
   * text delta with approximate output tokens so host UX (status label,
   * TPS footer) can tick during long summaries. UX-only: a throwing sink
   * must not fail compact (run-compact swallows sink errors).
   */
  onProgress?: (delta: { deltaTokens: number }) => void
  /**
   * Optional interim-text sink for the local-summary LLM stream. The host
   * wires `compositor.writeStream` here when one is available; otherwise
   * status label updates are the only interim UX.
   */
  writeStream?: (chunk: string) => void
  /**
   * Called at the start of each local-summary attempt (1-based). Host
   * formatters must reset on attempt 2 so retry tokens are not mixed
   * into the first stream.
   */
  onSummaryAttempt?: (attempt: number) => void | Promise<void>
  /**
   * The loop runs a queued request, and no user waits for the result. A failed
   * summary then gives a notice, and the next queued summaries pause.
   */
  queued?: boolean
}

/** Outcome of a successful history rewrite. */
export interface CompactStats {
  reason: CompactReason
  kind: "remote" | "local"
  messagesBefore: number
  messagesAfter: number
  /** Optional token estimates when the caller computed them. */
  tokensBefore?: number
  tokensAfter?: number
  /** Change in history text bytes on overflow. Positive means the rewrite saved space. */
  bytesSaved?: number
  /**
   * When `kind === "local"` because remote compact failed or was
   * unavailable, the facts of the cause (row c7). Core holds no text: a
   * host renders it (the CLI `/compact` footer).
   */
  remoteError?: CompactFailure
  /**
   * Full local-summary markdown when the blocking summarizer ran
   * (`local` mode with a live model). Absent for tail / remote / stub
   * compacts. Surfaced in `/compact` notices so the user sees what the
   * checkpoint kept.
   */
  summaryText?: string
  /**
   * When `local` mode fell back to the stub checkpoint because a policy
   * denied the summary call or the model was unknown, the facts of the cause
   * (rows c7, c9). Absent on success and on intentional stub compacts. A
   * summary call that fails throws, with history unchanged.
   */
  summaryError?: CompactFailure
  /**
   * Full checkpoint user-message markdown as persisted (marker + headings
   * + summary). Authoritative display artifact. Prefer this over
   * summaryText alone.
   */
  checkpointText?: string
  /** What the model can see in no place after a summary. Absent when nothing is lost. */
  summaryCut?: SummaryCutFacts
}

/**
 * Why a remote compaction fell back to the local one, or a summary to the stub
 * checkpoint (rows c7, c8, c9).
 *
 * - `send_denied`: the `message.willSend` hook denied the request (`reason`
 *   is the plugin reason, absent when none).
 * - `remote_unavailable`: no `adapter.compact` or no model entry.
 * - `unknown_model`: the model id is not in the registry (`model`).
 * - `empty_summary`: the remote compaction gave no message with text. An empty
 *   local summary throws `CompactSummaryStreamError`, history unchanged.
 * - `request_failed`: the request failed. `error` holds a CoreError (for
 *   example `CompactSendPolicyError`, `CompactSummaryStreamError`), else
 *   `detail` holds the message of a foreign error (absent when empty).
 */
export interface CompactFailure {
  readonly code:
    | "send_denied"
    | "remote_unavailable"
    | "unknown_model"
    | "empty_summary"
    | "request_failed"
  readonly reason?: string
  readonly model?: string
  readonly error?: CoreErrorJson
  readonly detail?: string
}

/** Marker prefix written into model-facing history after a compact. */
export const COMPACTION_USER_MARKER = "<ma::context::compaction"

/**
 * The checkpoint text: the `compaction` tag line (`sb` renders it, design
 * step 7), then the plugin prose when there is any. With no codec, or no
 * `compaction` kind, the tag is `""` and the text is the prose alone.
 */
function checkpointText(
  sb: Pick<SidebandApi, "render">,
  kind: "tail" | "local",
  prose: string,
): string {
  const tag = renderCoreKind(sb, "compaction", { attrs: { kind } })
  return [tag, prose].filter((t) => t !== "").join("\n")
}

/**
 * The checkpoint text block ({@link checkpointText}) with the block mark
 * `sideband: { kind: "compaction" }` (design step 12c). The block holds the
 * `compaction` tag first; with no codec it is the prose alone and keeps the
 * mark (harness text). The mark is metadata only: no encoder sends it.
 */
function checkpointBlock(
  sb: Pick<SidebandApi, "render">,
  kind: "tail" | "local",
  prose: string,
): ContentBlock {
  return { type: "text", text: checkpointText(sb, kind, prose), sideband: { kind: "compaction" } }
}

/** `value` trimmed, or undefined when the trimmed value is empty. */
function trimmedOrUndefined(value: string | undefined): string | undefined {
  const t = value?.trim()
  return t ? t : undefined
}

/**
 * The trimmed `focus` fact (absent when blank), shared by
 * `compact.summary_system` and `compact.local_checkpoint`. The plugin owns
 * the text (ma-turn-recovery-plugin).
 */
export function compactFocusFacts(focus?: string): Record<string, string> {
  const f = trimmedOrUndefined(focus)
  return f === undefined ? {} : { focus: f }
}

/**
 * Replace `messages` in place with `next`. Shared by Agent / AgentCore
 * so preflight and compact share one mutation path.
 */
export function replaceMessagesInPlace(messages: Message[], next: Message[]): void {
  messages.length = 0
  for (const m of next) messages.push(m)
}

/**
 * Build the post-compact model-facing history from a portable message
 * list returned by a provider compact call (or local summarizer).
 *
 * Does not re-inject the system *prefix* (that lives outside `messages[]`
 * via resolveSystemPromptForModel). Mid-conversation system rows from
 * the compact output are kept.
 */
export function buildReplacementHistory(
  replacement: Array<{ role: "user" | "assistant" | "system"; content: string }>,
): Message[] {
  return replacement.map((m) => ({
    role: m.role,
    content: [{ type: "text" as const, text: m.content }],
  }))
}

/**
 * Slice the last `keepTail` messages, keeping `tool_use`/`tool_result`
 * pairs atomic on both edges: drop a trailing assistant whose `tool_use`
 * ids have no matching `tool_result` in the tail, and drop a leading
 * user `tool_result` (or leading assistant `tool_use`) whose ids have no
 * match in the tail.
 */
export function sliceTail(previous: Message[], keepTail: number): Message[] {
  const tail =
    previous.length <= keepTail ? [...previous] : previous.slice(previous.length - keepTail)
  const toolUseIds = (m: Message): string[] => {
    if (!Array.isArray(m.content)) return []
    const ids: string[] = []
    for (const b of m.content) {
      if (b.type === "tool_use") ids.push(b.id)
    }
    return ids
  }
  const toolResultIds = (m: Message): string[] => {
    if (!Array.isArray(m.content)) return []
    const ids: string[] = []
    for (const b of m.content) {
      if (b.type === "tool_result") ids.push(b.tool_use_id)
    }
    return ids
  }
  const allToolUseIds = (): Set<string> => {
    const ids = new Set<string>()
    for (const m of tail) for (const id of toolUseIds(m)) ids.add(id)
    return ids
  }
  const allToolResultIds = (): Set<string> => {
    const ids = new Set<string>()
    for (const m of tail) for (const id of toolResultIds(m)) ids.add(id)
    return ids
  }
  while (tail.length > 0) {
    const last = tail[tail.length - 1]
    if (last.role !== "assistant") break
    const ids = toolUseIds(last)
    if (ids.length === 0) break
    if (ids.every((id) => allToolResultIds().has(id))) break
    tail.pop()
  }
  while (tail.length > 0) {
    const first = tail[0]
    if (first.role === "assistant") {
      const ids = toolUseIds(first)
      if (ids.length === 0) break
      if (ids.every((id) => allToolResultIds().has(id))) break
      tail.shift()
      continue
    }
    if (first.role !== "user") break
    const ids = toolResultIds(first)
    if (ids.length === 0) break
    if (ids.every((id) => allToolUseIds().has(id))) break
    tail.shift()
  }
  return tail
}

/**
 * Tail-only rewrite: keep the last N messages verbatim behind a
 * checkpoint marker. Instant, no LLM call. Used for `--mode tail` and
 * offline use. The prose after the tag line is `compact.tail_checkpoint`
 * with `retained` = the ACTUAL tail length after the tool-pair trim (not
 * `keepTail`). No text: the tag line only.
 */
export function buildTailCompactMessages(
  sb: Pick<SidebandApi, "render">,
  previous: Message[],
  keepTail: number = DEFAULT_KEEP_TAIL,
  text: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
): Message[] {
  const tail = sliceTail(previous, keepTail)
  const prose = text.resolve("compact.tail_checkpoint", { retained: tail.length })
  const checkpoint: Message = {
    role: "user",
    content: [checkpointBlock(sb, "tail", prose)],
  }
  return [checkpoint, ...tail]
}

/**
 * Why `/compact` argv was rejected (row c10). Core holds no text: the host
 * renders it from these facts.
 *
 * - `duplicate_mode`: a second mode token (`token`).
 * - `unknown_argument`: a token that is not a mode or a known key (`token`).
 * - `unknown_mode`: `mode=<value>` with an unknown engine (`value`).
 * - `bad_tail`: `tail=<value>` that is not an integer \>= 0 (`value`).
 */
export interface CompactArgsError {
  readonly code: "duplicate_mode" | "unknown_argument" | "unknown_mode" | "bad_tail"
  /** The whole argv token. */
  readonly token: string
  /** The unquoted value of a `key=value` token. */
  readonly value?: string
}

/** Parsed `/compact` argv. `error` is set when argv is rejected. */
export interface ParsedCompactArgs {
  mode?: CompactMode
  keepTail?: number
  focus?: string
  error?: CompactArgsError
}

const COMPACT_MODES: readonly CompactMode[] = ["remote", "tail", "local", "fork"]

/**
 * Parse `/compact` argv: `[mode] [tail=N] [focus="..."]`.
 *
 * - `mode`: positional engine or `mode=<engine>` (default unset: caller
 *   applies `"local"`).
 * - `tail=N` (alias `keep-tail=N`): trailing messages kept verbatim
 *   (default unset: caller applies `DEFAULT_KEEP_TAIL`). Must be an
 *   integer \>= 0.
 * - `focus="..."`: hint passed to the summarizer, kept verbatim.
 * - `reason=<trigger>` is accepted and ignored (manual path hardcodes it).
 */
export function parseCompactArgs(argv: string): ParsedCompactArgs {
  const out: ParsedCompactArgs = {}
  const tokens = tokenizeCompactArgs(argv.trim())
  for (const token of tokens) {
    const eq = token.indexOf("=")
    if (eq === -1) {
      const lower = token.toLowerCase()
      if ((COMPACT_MODES as readonly string[]).includes(lower)) {
        if (out.mode !== undefined) return { error: { code: "duplicate_mode", token } }
        out.mode = lower as CompactMode
        continue
      }
      return { error: { code: "unknown_argument", token } }
    }
    const key = token.slice(0, eq).toLowerCase()
    const raw = unquoteCompactValue(token.slice(eq + 1))
    if (key === "mode") {
      const lower = raw.toLowerCase()
      if (!(COMPACT_MODES as readonly string[]).includes(lower)) {
        return { error: { code: "unknown_mode", token, value: raw } }
      }
      if (out.mode !== undefined) return { error: { code: "duplicate_mode", token } }
      out.mode = lower as CompactMode
    } else if (key === "tail" || key === "keep-tail") {
      if (!/^\d+$/.test(raw)) {
        return { error: { code: "bad_tail", token, value: raw } }
      }
      out.keepTail = Number.parseInt(raw, 10)
    } else if (key === "focus") {
      out.focus = raw
    } else if (key === "reason") {
      continue
    } else {
      return { error: { code: "unknown_argument", token } }
    }
  }
  return out
}

/** Split argv on whitespace, honoring double quotes (kept, stripped later). */
function tokenizeCompactArgs(argv: string): string[] {
  if (argv === "") return []
  const tokens: string[] = []
  let cur = ""
  let quote: string | null = null
  for (const ch of argv) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
    } else if (ch === " " || ch === "\t" || ch === "\n") {
      if (cur !== "") {
        tokens.push(cur)
        cur = ""
      }
    } else {
      cur += ch
    }
  }
  if (cur !== "") tokens.push(cur)
  return tokens
}

/** Strip one pair of matching outer quotes. */
function unquoteCompactValue(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0]
    const last = raw[raw.length - 1]
    if ((first === '"' || first === "'") && last === first) return raw.slice(1, -1)
  }
  return raw
}

/**
 * Local fallback when remote compact is unavailable: keep a short tail
 * of recent turns and prepend a checkpoint user message. The prose after
 * the tag line is `compact.local_checkpoint` with `summary` (the model
 * summary, trimmed; absent when blank, so the plugin uses its stub) and
 * `focus` (trimmed; absent when blank). With `cut`, also what the summary
 * does not have, and the transcript path. No text: the tag line only.
 */
export function buildLocalCompactMessages(
  sb: Pick<SidebandApi, "render">,
  opts: {
    previous: Message[]
    summaryText?: string
    /** How many trailing messages to retain (default 6). */
    keepTail?: number
    /** Hint kept verbatim in the checkpoint (default none). */
    focus?: string
    /** Synthetic text resolver (default: the empty resolver). */
    text?: SyntheticTextResolver
    /** What the summary does not have. Absent when nothing is lost. */
    cut?: Pick<SummaryCutFacts, "omittedMessages" | "missingChars">
    /** The transcript file of the session. Used only with `cut`. */
    transcriptPath?: string
  },
): Message[] {
  const tail = sliceTail(opts.previous, opts.keepTail ?? DEFAULT_KEEP_TAIL)
  const summary = trimmedOrUndefined(opts.summaryText)
  const facts: Record<string, string | number> = compactFocusFacts(opts.focus)
  if (summary !== undefined) facts.summary = summary
  if (opts.cut) {
    facts.omittedMessages = opts.cut.omittedMessages
    facts.missingChars = opts.cut.missingChars
    if (opts.transcriptPath) facts.transcriptPath = opts.transcriptPath
  }
  const prose = (opts.text ?? EMPTY_SYNTHETIC_TEXT).resolve("compact.local_checkpoint", facts)
  const checkpoint: Message = {
    role: "user",
    content: [checkpointBlock(sb, "local", prose)],
  }
  return [checkpoint, ...tail]
}

/**
 * Extract the last pending plain user text (no tool_result) for re-queue
 * after a compact+retry. Returns null when the tail is not a plain user
 * turn (e.g. mid tool loop).
 */
export function extractPendingUserText(messages: Message[]): string | null {
  if (messages.length === 0) return null
  const last = messages[messages.length - 1]
  if (last.role !== "user") return null
  if (Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result")) {
    return null
  }
  if (typeof last.content === "string") return last.content
  if (!Array.isArray(last.content)) return null
  // A retry is a new submit. Never turn a runtime attachment into user input.
  // Match the metadata, not tag-shaped text that the user might have typed.
  const parts = last.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && !b.sideband)
    .map((b) => b.text)
  const text = parts.join("\n").trim()
  return text.length > 0 ? text : null
}

/** The least room for a part of a message, and the first part of a kept message. */
const MIN_PART_CHARS = 1_000

/** The input of a summary request, and what it does not have. */
export interface SummaryInput {
  /** The messages as text, oldest first. */
  text: string
  /** False when no message in `text` has text: there is nothing to summarize. */
  hasText: boolean
  /** Messages of the history that are in neither `text` nor the kept tail. Blank ones do not count. */
  omittedMessages: number
  /** Characters cut from the middle of the one message outside the kept tail that fits in part. */
  missingChars: number
}

/** The body of a message as text for the summary model. */
function summaryBody(m: Message): string {
  if (typeof m.content === "string") return m.content
  return m.content
    .map((b) => {
      if (b.type === "text") return b.text
      if (b.type === "tool_use") return `[tool_use ${b.name}]`
      if (b.type === "tool_result") {
        const c =
          typeof b.content === "string"
            ? b.content
            : b.content.map((x) => (x.type === "text" ? x.text : "")).join("")
        return `[tool_result ${c.slice(0, 500)}]`
      }
      if (b.type === "thinking") return `[thinking]`
      return `[${b.type}]`
    })
    .join("\n")
}

/**
 * Require a smaller context before resending a rejected request. The host
 * requeues the prompt, unlike the SDK that retries the compacted history.
 * Older hosts can supply only token estimates or message counts.
 */
export function compactReducedContext(
  stats: Pick<
    CompactStats,
    "bytesSaved" | "tokensBefore" | "tokensAfter" | "messagesBefore" | "messagesAfter"
  >,
  retryText = "",
): boolean {
  if (stats.bytesSaved !== undefined) return stats.bytesSaved > Buffer.byteLength(retryText)
  if (stats.tokensBefore !== undefined && stats.tokensAfter !== undefined) {
    return stats.tokensAfter < stats.tokensBefore
  }
  return stats.messagesAfter < stats.messagesBefore
}

/**
 * The start and the end of `body` in at most `room` characters, with a mark
 * between them that has the number of missing characters. It never splits a
 * surrogate pair.
 */
function cutMiddle(body: string, room: number): { text: string; missing: number } {
  const mark = (n: number): string => `\n... ${n} characters are missing here ...\n`
  const side = Math.floor((room - mark(body.length).length) / 2)
  let start = side
  let end = body.length - side
  if (/[\uD800-\uDBFF]/.test(body.charAt(start - 1))) start -= 1
  if (/[\uDC00-\uDFFF]/.test(body.charAt(end))) end += 1
  return { text: body.slice(0, start) + mark(end - start) + body.slice(end), missing: end - start }
}

/** The history behind a summary request. */
export interface SummarySource {
  /** The messages before a send hook changed the list. */
  history: Message[]
  /** The messages of `history` that the model still gets as they are, in the kept tail. */
  kept: ReadonlySet<Message>
}

/**
 * The message of `history` behind each message of `sent`, or `undefined` for a
 * message that only a send hook added. A match is the same object. A hook that
 * replaces objects matches by index, but only when the two lengths and the two
 * roles are equal. Else there is no safe match, so the original counts as lost:
 * the count can then be too high, but it does not say that nothing is lost.
 */
function originalsOf(sent: Message[], history: Message[]): Array<Message | undefined> {
  const [known, present] = [new Set(history), new Set(sent)]
  return sent.map((m, i) => {
    if (known.has(m)) return m
    const old = sent.length === history.length ? history[i] : undefined
    return old?.role === m.role && !present.has(old) ? old : undefined
  })
}

/**
 * Build the local summary input: one text of at most `maxChars` characters.
 * When all messages fit, each one is whole. When not, blank ones are left out
 * and the room goes in this order, each time from the newest to the oldest:
 *
 * 1. A small part of each kept message, in at most a quarter of the room.
 * 2. The messages outside the kept tail. The first one that does not fit keeps
 *    its start and its end when there is room, and each older one is left out.
 * 3. The room that is left goes to the kept messages.
 *
 * @param messages - The messages to summarize, after the send hook.
 * @param maxChars - The limit of the text.
 * @param source - The history before the send hook, and its kept tail.
 *   Default: no hook and no tail.
 * @returns The text, and what the model can see in no place.
 */
export function flattenHistoryForSummary(
  messages: Message[],
  maxChars = 120_000,
  source: SummarySource = { history: messages, kept: new Set() },
): SummaryInput {
  const { history, kept } = source
  const originals = originalsOf(messages, history)
  const pieces = messages.map((m, i) => {
    const [head, body, original] = [`${m.role.toUpperCase()}:\n`, summaryBody(m), originals[i]]
    const isKept = original !== undefined && kept.has(original)
    const size = head.length + body.length + 2
    return { head, body, original, isKept, size, blank: body.trim() === "", room: size }
  })
  if (pieces.reduce((sum, p) => sum + p.size, 0) > maxChars) {
    for (const p of pieces) p.room = 0
    const filled = pieces.filter((p) => !p.blank).reverse()
    const tail = filled.filter((p) => p.isKept)
    let left = maxChars
    for (const p of tail.slice(0, Math.floor(maxChars / 4 / MIN_PART_CHARS))) {
      p.room = Math.min(p.size, MIN_PART_CHARS)
      left -= p.room
    }
    for (const list of [filled.filter((p) => !p.isKept), tail]) {
      for (const p of list) {
        if (p.room + left < Math.min(p.size, MIN_PART_CHARS)) break
        const more = Math.min(p.size - p.room, left)
        p.room += more
        left -= more
      }
    }
  }
  const out: SummaryInput = { text: "", hasText: false, omittedMessages: 0, missingChars: 0 }
  const shown = new Set<Message>()
  for (const p of pieces) {
    if (p.room === 0) continue
    const cut = p.room < p.size ? cutMiddle(p.body, p.room - p.head.length - 2) : undefined
    out.text += `${p.head}${cut?.text ?? p.body}\n\n`
    if (p.blank) continue
    out.hasText = true
    if (!p.original) continue
    shown.add(p.original)
    if (cut && !p.isKept) out.missingChars += cut.missing
  }
  const isLost = (m: Message) => !kept.has(m) && !shown.has(m) && summaryBody(m).trim() !== ""
  out.omittedMessages = history.filter(isLost).length
  return out
}
