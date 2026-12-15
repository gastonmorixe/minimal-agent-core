/**
 * Step 4 of `repairMessages`: join each run of adjacent `user` messages into
 * one message (spec S7, finding F14).
 *
 * The Anthropic API rejects two user messages in a row, so restore must join
 * them. Live, the harness never sends two in a row: `appendUserTurn` joins
 * them, earlier content first. So restore joins them the same way and keeps
 * all content of each message. The merged message has all `tool_result`
 * blocks first (the API needs them first after a `tool_use` turn), then the
 * other blocks of the earlier message, then those of the later message.
 *
 * One drop rule copies a live drop. When the user aborts a turn, live
 * `rollbackPendingTurn` (`src/agent/history-repair.ts`) pops each trailing
 * user message with no tool_result, and the next turn starts with a
 * `turn-aborted` marker. So the earlier content goes when the later message
 * starts with that marker AND no message of the run, from its start up to
 * the earlier message, holds a tool_result. Live rollback stops at a
 * tool_result, so in that case live kept the text, and restore keeps it too.
 *
 * Scenarios that make a `[user, user]` adjacency:
 *
 * 1. Tool-result split: `asst(tool_use X) → tool_result(X) → user(text)`.
 *    The fold makes one user message for the tool_result and one for the
 *    text. The merge keeps both, tool_result first.
 * 2. More than one user record in one round (queued text, session context,
 *    an inject digest, the wrap-up note) or a first prompt and then a
 *    `session-resumed` marker. Live sent all of it in one message.
 * 3. Abort, then resend. The later record starts with `turn-aborted`.
 *    The earlier text goes (see the drop rule above).
 * 4. Durable compact checkpoint, then the next prompt. The checkpoint is
 *    always kept, also before a `turn-aborted` marker.
 *
 * @module session/user-run-collapse
 */

import { MARKER_KIND } from "../agent/synthetic-texts.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import type { SidebandReader } from "../sideband/types.ts"

/** The blocks of a user message. A string is one text block, "" is none. */
function blocksOf(msg: Message): ContentBlock[] {
  if (typeof msg.content === "string") {
    return msg.content.length > 0 ? [{ type: "text", text: msg.content }] : []
  }
  return Array.isArray(msg.content) ? msg.content : []
}

function hasToolResult(msg: Message): boolean {
  return blocksOf(msg).some((b) => b.type === "tool_result")
}

/**
 * True when the first block of `msg` after its tool_results is a
 * `turn-aborted` marker: a block mark, or a text that the codec reads as a
 * `turn-aborted` tag. With `NO_SIDEBAND` only the block mark counts.
 */
function startsWithTurnAborted(msg: Message, sb: SidebandReader): boolean {
  const first = blocksOf(msg).find((b) => b.type !== "tool_result")
  if (first?.type !== "text") return false
  if (first.sideband?.kind === MARKER_KIND.turnAborted) return true
  return typeof first.text === "string" && sb.has(first.text, { kinds: [MARKER_KIND.turnAborted] })
}

/**
 * Merge `earlier` into `later` in place. Order: the tool_results of
 * `earlier`, the tool_results of `later`, then (with `keepRest`) the other
 * blocks of `earlier`, then the other blocks of `later`.
 */
function mergeInto(later: Message, earlier: Message, keepRest: boolean): void {
  const before = blocksOf(earlier)
  const after = blocksOf(later)
  const earlyResults = before.filter((b) => b.type === "tool_result")
  const earlyRest = keepRest ? before.filter((b) => b.type !== "tool_result") : []
  if (earlyResults.length === 0 && earlyRest.length === 0) return
  later.content = [
    ...earlyResults,
    ...after.filter((b) => b.type === "tool_result"),
    ...earlyRest,
    ...after.filter((b) => b.type !== "tool_result"),
  ]
}

/**
 * For each index of `messages`: true when the message is a user message and
 * it, or an adjacent user message before it in the same run, holds a
 * tool_result.
 */
function runHasToolResultUpTo(messages: Message[]): boolean[] {
  const flags: boolean[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const carried = i > 0 && messages[i - 1].role === "user" && flags[i - 1]
    flags.push(msg.role === "user" && (carried || hasToolResult(msg)))
  }
  return flags
}

/**
 * Join each run of adjacent user messages into its last message (see the
 * module doc for the order and the one drop rule). The input messages are
 * copies that the caller owns: the last message of a run is changed in
 * place. `isCheckpoint` names a compact checkpoint, which the marker rule
 * never drops. Returns the new list.
 */
export function collapseAdjacentUsers(
  messages: Message[],
  sb: SidebandReader,
  isCheckpoint: (msg: Message) => boolean,
): Message[] {
  const runHasResult = runHasToolResultUpTo(messages)
  const collapsed: Message[] = []
  // Walk backwards: `later` already holds the merged later messages of the
  // run, so a drop by the marker also drops every earlier message of the
  // run that has no tool_result (as live rollback does).
  for (let i = messages.length - 1; i >= 0; i--) {
    const cur = messages[i]
    const later = collapsed[collapsed.length - 1]
    if (cur.role === "user" && later?.role === "user") {
      const aborted = startsWithTurnAborted(later, sb) && !runHasResult[i] && !isCheckpoint(cur)
      mergeInto(later, cur, !aborted)
      continue
    }
    collapsed.push(cur)
  }
  collapsed.reverse()
  return collapsed
}
