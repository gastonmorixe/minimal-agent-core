/**
 * Rolling cache-breakpoint helper used by the agent's send loop.
 *
 * Split out of the legacy `src/agent.ts` (since removed) to keep it under
 * the `max-lines` lint budget. `AgentCore` imports it directly.
 *
 * @module agent/cache
 */

import { type CacheTtl, DEFAULT_CACHE_TTL } from "../cache/cache-ttl.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"

/**
 * Returns a defensive copy of `messages` with the rolling tail
 * `cache_control: { type: "ephemeral", ttl }` breakpoint placed on the last
 * cache-eligible block of the last message, and any earlier `cache_control`
 * markers in messages stripped. The `ttl` bucket is configurable via the
 * second argument and defaults to {@link DEFAULT_CACHE_TTL} (`"1h"`); it must
 * match the TTL given to the system-prompt breakpoints so the whole cached
 * prefix uses one bucket. Core emits at most 2 static system-prompt
 * breakpoints (global instructions plus the last per-session block), leaving
 * room inside the 4-breakpoint API limit for both this rolling tail breakpoint
 * and the optional anchor. If a caller or plugin adds extra system markers
 * beyond 2, the send policy (`sdk/cache-send-policy.ts`) turns the anchor off
 * to stay within the 4-breakpoint cap.
 *
 * "Cache-eligible" excludes `thinking` / `redacted_thinking` blocks: the
 * Anthropic API forbids modifying those in the latest assistant message, and
 * adding `cache_control` is a modification (a 400). So when the last message
 * is an assistant turn ending in thinking, the breakpoint moves to the last
 * non-thinking block (or is skipped if the turn is all thinking). In the
 * steady state the last message is a `user` turn (tool_results or prompt),
 * whose last block is never thinking, so behavior there is unchanged.
 *
 * @param messages - Conversation history (not mutated).
 * @param ttl - TTL bucket for the rolling breakpoint. Default
 *   {@link DEFAULT_CACHE_TTL} (`"1h"`).
 * @returns A new array of messages with cache markers normalized for the
 *   next API call.
 */
export function withRollingCacheBreakpoint(
  messages: Message[],
  ttl: CacheTtl = DEFAULT_CACHE_TTL,
  opts: RollingCacheOptions = {},
): Message[] {
  if (messages.length === 0) return messages
  // Drop thinking according to `thinkingPolicy` (or legacy `keepThinking` flag)
  // BEFORE building the request, unless the caller keeps the history append-only.
  const policy = opts.thinkingPolicy ?? (opts.keepThinking === true ? "keep" : "strip")
  const pruned =
    policy === "keep"
      ? messages
      : policy === "strip_all"
        ? stripAllThinking(messages)
        : stripStaleThinking(messages)
  // Copy every message (not `{ role, content }`) so metadata fields such as
  // `providerMessageId` survive into CanonicalRequest.messages; providers
  // that need them (Anthropic's previous_message_id) read them there. Every
  // message gets a fresh object because the tail is mutated below and the
  // caller's history must stay untouched.
  const out: Message[] = []
  for (const m of pruned) {
    if (typeof m.content === "string") {
      out.push(Object.assign({}, m))
      continue
    }
    // cache_control is declared on every ContentBlock variant, so destructure
    // it out (no cast needed) to strip earlier breakpoints before re-marking.
    const content = m.content.map((b) => {
      const { cache_control: _drop, ...rest } = b
      return rest as ContentBlock
    })
    out.push(Object.assign({}, m, { content }))
  }
  const last = out[out.length - 1]
  if (typeof last.content === "string") {
    last.content = [{ type: "text", text: last.content }]
  }
  const blocks = last.content
  // Pick the breakpoint target. Normally that's the final block, but when
  // the conversation ends on an assistant turn whose tail is a `thinking`
  // (or `redacted_thinking`) block we MUST NOT mark it. The Anthropic API
  // pins the bytes of thinking blocks in the latest assistant message
  // ("`thinking` or `redacted_thinking` blocks in the latest assistant
  // message cannot be modified. These blocks must remain as they were in the
  // original response."), and attaching `cache_control` counts as a
  // modification, so the whole request 400s. This state is reachable
  // whenever an assistant turn is re-sent without a trailing user message:
  // an assistant prefill (`capabilities.assistantPrefill`), or a
  // forked/resumed session whose last record is a long interleaved-thinking
  // turn. Walk back to the last NON-thinking block and mark that instead; if
  // every trailing block is thinking, skip the breakpoint this turn (the
  // static system-prompt breakpoints still cache the bulk of the prefix).
  const idx = lastEligibleIndex(blocks)
  if (idx >= 0) blocks[idx] = { ...blocks[idx], cache_control: { type: "ephemeral", ttl } }
  if (opts.anchor === true) placeAnchor(out, ttl)
  return out
}

/**
 * Options of {@link withRollingCacheBreakpoint}. This low-level helper adds
 * only what the caller asks for. The send policy (`sdk/cache-send-policy.ts`)
 * resolves the defaults, and there the anchor is ON by default.
 */
export interface RollingCacheOptions {
  /**
   * F1. Also mark the last cache-eligible block of the message just before
   * the latest assistant message. That block is the tail of the previous
   * request, so the server finds the previous write there even when the new
   * tail is more than 20 blocks (the lookback window) after it. The caller
   * keeps the total at 4 breakpoints or fewer (see `rollingCacheOptions`).
   */
  anchor?: boolean
  /**
   * F2. Do not drop the thinking of older assistant turns: send the history
   * append-only, so the cached prefix stays byte-identical between requests.
   * Only for keep-all models on the Anthropic Messages wire (the caller decides).
   */
  keepThinking?: boolean
  /**
   * Explicit thinking-history policy for this request (`"keep"`, `"strip"`, or
   * `"strip_all"`). Takes precedence over {@link keepThinking} when set.
   *
   * - `"keep"`: preserve all thinking blocks across turns.
   * - `"strip"`: drop thinking from older assistant turns, keeping the newest.
   * - `"strip_all"`: drop thinking from every assistant turn, including the newest.
   */
  thinkingPolicy?: "keep" | "strip" | "strip_all"
}

/**
 * Put the anchor marker (F1) in `out` (already a fresh copy, mutated in
 * place). Skip when there are fewer than 2 assistant messages, when the
 * target message has no cache-eligible block, or when the target is the
 * tail block. Never on `thinking` / `redacted_thinking`.
 */
function placeAnchor(out: Message[], ttl: CacheTtl): void {
  let latest = -1
  let assistants = 0
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role !== "assistant") continue
    assistants++
    if (latest < 0) latest = i
  }
  if (assistants < 2 || latest < 1) return
  const target = out[latest - 1]
  if (target === out[out.length - 1]) return
  // The serializer drops cache_control on system-role messages: no anchor there.
  if ((target.role as string) === "system") return
  const blocks: ContentBlock[] =
    typeof target.content === "string"
      ? [{ type: "text", text: target.content }]
      : [...target.content]
  const idx = lastEligibleIndex(blocks)
  if (idx < 0) return
  blocks[idx] = { ...blocks[idx], cache_control: { type: "ephemeral", ttl } }
  target.content = blocks
}

/** Index of the last non-thinking block, or -1 when every block is thinking. */
function lastEligibleIndex(blocks: readonly ContentBlock[]): number {
  let idx = blocks.length - 1
  while (idx >= 0 && isThinkingBlock(blocks[idx])) idx--
  return idx
}

/**
 * Drop `thinking` / `redacted_thinking` blocks from every assistant message
 * EXCEPT the most recent one. The Anthropic API only requires the LATEST
 * assistant turn's thinking to be preserved (the interleaved-thinking tool-use
 * loop). Re-sending full thinking from every prior turn balloons the request
 * and, once a few interleaved-thinking turns accumulate (~200 KB+ of thinking
 * signatures), trips a 400:
 *
 *   messages.<i>.content.<j>: `thinking` or `redacted_thinking` blocks in the
 *   latest assistant message cannot be modified. These blocks must remain as
 *   they were in the original response.
 *
 * Observed live on session d343a63d (anth-4.8, interleaved-thinking beta,
 * display:"summarized"): 1 thinking turn / 119 KB of signatures → OK, 2 /
 * 186 KB → OK, 3 / 223 KB → 400. The assistant content we re-send is
 * byte-identical to what the model produced (verified against the SSE
 * capture), so the failure is payload accumulation, not a client mutation.
 *
 * Stripping stale thinking client-side keeps the request small and matches
 * what the server's `clear_thinking_20251015` edit intends (our `keep:"all"`
 * tells the server NOT to clear, so we must). The latest assistant turn is
 * never touched : its thinking text + signatures stay byte-identical, which
 * the tool-use continuation requires. Tool_use blocks in older turns are
 * preserved so tool_use/tool_result pairing stays intact. Returns a new array;
 * the caller's `messages` (and the agent's persisted history) are not mutated.
 */
export function stripStaleThinking(messages: Message[]): Message[] {
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistant = i
      break
    }
  }
  // 0 or 1 assistant turn → nothing stale to drop.
  if (lastAssistant <= 0) return messages
  return messages.map((m, i) => {
    if (i === lastAssistant || m.role !== "assistant" || typeof m.content === "string") {
      return m
    }
    const kept = m.content.filter((b) => !isThinkingBlock(b))
    if (kept.length === m.content.length) return m
    // An all-thinking older turn must not keep its thinking while later turns
    // are stripped (an invalid gap: the API can 400 on it). Never send []
    // either: put one short text block in its place.
    if (kept.length === 0) return { ...m, content: [{ type: "text", text: THINKING_OMITTED_TEXT }] }
    return { ...m, content: kept }
  })
}

/**
 * Drop `thinking` and `redacted_thinking` blocks from EVERY assistant message,
 * including the newest assistant turn. Used as the final fallback ladder step
 * (`"strip_all"`) when even keeping the latest assistant turn's thinking fails
 * validation. If an assistant turn contains only thinking blocks, its content
 * becomes `[{ type: "text", text: THINKING_OMITTED_TEXT }]` so the history
 * never carries empty assistant content or gaps.
 *
 * Returns a new array without mutating `messages` or its elements.
 *
 * @param messages - Conversation history (not mutated).
 * @returns A new message array with all assistant thinking blocks removed.
 */
export function stripAllThinking(messages: readonly Message[]): Message[] {
  return messages.map((m) => {
    if (m.role !== "assistant" || typeof m.content === "string") return m
    const kept = m.content.filter((b) => !isThinkingBlock(b))
    if (kept.length === m.content.length) return m
    if (kept.length === 0) return { ...m, content: [{ type: "text", text: THINKING_OMITTED_TEXT }] }
    return { ...m, content: kept }
  })
}

/** Text that replaces an all-thinking older assistant turn in strip mode. */
export const THINKING_OMITTED_TEXT = "(thinking omitted)"

/**
 * True for assistant reasoning blocks whose bytes the Anthropic API pins in
 * the latest assistant message. The codebase models redacted thinking as a
 * `thinking` block with empty text + a signature today, but a restored or
 * forked session could carry the literal `redacted_thinking` wire type, so
 * match it defensively too.
 */
function isThinkingBlock(b: ContentBlock): boolean {
  return b.type === "thinking" || (b.type as string) === "redacted_thinking"
}
