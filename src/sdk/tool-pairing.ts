/**
 * The tool pairing invariant (background promotion design 7.2, D4).
 *
 * In every request to the model port, each `tool_use` id of an assistant
 * message has exactly one `tool_result`, and that result is in the next
 * user message, before any other block of it. No `tool_result` names an id
 * that is not in the assistant message right before it. No provider surface
 * that core ships accepts a second, a late or a stray result for one id.
 *
 * {@link enforceToolPairing} runs before each request, after history repair:
 * the turn requests and the compaction summary requests. In `throw` mode
 * (`MINIMAL_AGENT_DEBUG_PAIRING=1`, set by core's test preload) a violation
 * is a bug and throws {@link ToolPairingError}. In `warn` mode (production)
 * it writes ONE warn diagnostic ({@link TOOL_PAIRING_VIOLATION}) per request
 * and sends the request unchanged. So with no adopter, a request is the same
 * as before the check existed.
 *
 * {@link repairToolPairing} is not on the request path. It stays for tests
 * and for a later repair step.
 *
 * Pure: no env read here. `AgentCore` resolves the mode once at
 * construction (`toolPairingMode` in `agent/history-repair.ts`).
 *
 * @module sdk/tool-pairing
 */

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { orphanAbortedText } from "../agent/synthetic-texts.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ContentBlock, Message, ToolResultBlock } from "../llm/messages.ts"

/** What to do on a violation: throw (core tests, debug) or warn and send unchanged. */
export type ToolPairingMode = "throw" | "warn"

/** One broken pairing rule. `at` is the index of the message that breaks it. */
export interface ToolPairingViolation {
  readonly kind: "missing-result" | "duplicate-result" | "stray-result" | "result-not-first"
  readonly toolUseId: string
  readonly at: number
}

/** The diagnostic id of a request that breaks the invariant (warn mode). */
export const TOOL_PAIRING_VIOLATION = "tool-pairing.violation"

/** A request broke the pairing invariant in `throw` mode. */
export class ToolPairingError extends Error {
  constructor(readonly violations: readonly ToolPairingViolation[]) {
    const first = violations[0]
    super(
      `tool pairing invariant broken: ${violations.length} violation(s), first ${first?.kind} ` +
        `for ${first?.toolUseId} at message ${first?.at}`,
    )
    this.name = "ToolPairingError"
  }
}

const blocksOf = (m: Message | undefined): ContentBlock[] =>
  m && Array.isArray(m.content) ? m.content : []

/** The index of the next message after `i` that is not a system message, or -1. */
function nextTurnIndex(messages: readonly Message[], i: number): number {
  for (let j = i + 1; j < messages.length; j++) {
    if ((messages[j] as Message).role !== "system") return j
  }
  return -1
}

/** The `tool_use` ids of an assistant message, in block order (an id can repeat). */
const toolUseIdsOf = (m: Message): string[] =>
  blocksOf(m).flatMap((b) => (b.type === "tool_use" ? [b.id] : []))

/**
 * The `tool_use` ids of the assistant message right before user message `i`:
 * `live` holds each id, `repeated` the ids that occur more than once in that
 * message. Some OpenAI-compatible providers send one id twice in one
 * message. Then two results for that id are not a duplicate.
 */
function previousToolUseIds(
  messages: readonly Message[],
  i: number,
): { live: Set<string>; repeated: Set<string> } {
  const live = new Set<string>()
  const repeated = new Set<string>()
  for (let j = i - 1; j >= 0; j--) {
    const m = messages[j] as Message
    if (m.role === "system") continue
    if (m.role === "assistant") {
      for (const id of toolUseIdsOf(m)) {
        if (live.has(id)) repeated.add(id)
        live.add(id)
      }
    }
    break
  }
  return { live, repeated }
}

/**
 * Every violation of the invariant in `messages`, in message order. Empty
 * when the history is valid. Never mutates `messages`.
 */
export function findToolPairingViolations(messages: readonly Message[]): ToolPairingViolation[] {
  const out: ToolPairingViolation[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message
    if (m.role === "assistant") {
      const uses = new Set(toolUseIdsOf(m))
      if (uses.size === 0) continue
      const j = nextTurnIndex(messages, i)
      const next = j >= 0 ? (messages[j] as Message) : undefined
      const results = next?.role === "user" ? blocksOf(next) : []
      for (const id of uses) {
        const n = results.filter((b) => b.type === "tool_result" && b.tool_use_id === id).length
        if (n === 0) out.push({ kind: "missing-result", toolUseId: id, at: j >= 0 ? j : i })
      }
    } else if (m.role === "user") {
      const { live, repeated } = previousToolUseIds(messages, i)
      const seen = new Set<string>()
      let other = false
      for (const b of blocksOf(m)) {
        if (b.type !== "tool_result") {
          other = true
          continue
        }
        const id = b.tool_use_id
        if (!live.has(id)) out.push({ kind: "stray-result", toolUseId: id, at: i })
        else if (seen.has(id) && !repeated.has(id))
          out.push({ kind: "duplicate-result", toolUseId: id, at: i })
        else if (other) out.push({ kind: "result-not-first", toolUseId: id, at: i })
        seen.add(id)
      }
    }
  }
  return out
}

/**
 * The results of one user message that a repair keeps, in order. A stray
 * result goes. Of two results for one id, the result with no error stays
 * (a real result wins over a synthetic one), else the first. An id that
 * repeats in the assistant message keeps all its results.
 */
function keptResults(
  blocks: readonly ContentBlock[],
  live: ReadonlySet<string>,
  repeated: ReadonlySet<string>,
): ToolResultBlock[] {
  const chosen = new Map<string, ToolResultBlock>()
  for (const b of blocks) {
    if (b.type !== "tool_result" || !live.has(b.tool_use_id) || repeated.has(b.tool_use_id))
      continue
    const had = chosen.get(b.tool_use_id)
    if (!had || (had.is_error === true && b.is_error !== true)) chosen.set(b.tool_use_id, b)
  }
  return blocks.filter(
    (b): b is ToolResultBlock =>
      b.type === "tool_result" && (repeated.has(b.tool_use_id) || chosen.get(b.tool_use_id) === b),
  )
}

/**
 * Repair `messages` in place so the invariant holds. A missing result gets
 * a synthetic `is_error` result with the orphan text (a new user message
 * when no user message follows). A stray result is dropped. Of two results
 * for one id, the result with no error stays. Results move to the front of
 * their user message. A user message that is empty after the repair is
 * removed.
 *
 * Not on the request path (the request check only warns). For tests and
 * a later repair step.
 *
 * @returns The number of changed messages.
 */
export function repairToolPairing(messages: Message[], text?: SyntheticTextResolver): number {
  let changed = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as Message
    if (m.role === "user" && Array.isArray(m.content)) {
      const { live, repeated } = previousToolUseIds(messages, i)
      const results = keptResults(m.content, live, repeated)
      const next = [...results, ...m.content.filter((b) => b.type !== "tool_result")]
      if (next.length !== m.content.length || next.some((b, k) => b !== m.content[k])) {
        changed++
        if (next.length === 0) {
          messages.splice(i, 1)
          i--
          continue
        }
        m.content = next
      }
      continue
    }
    if (m.role !== "assistant") continue
    const uses = [...new Set(toolUseIdsOf(m))]
    if (uses.length === 0) continue
    const j = nextTurnIndex(messages, i)
    const next = j >= 0 ? (messages[j] as Message) : undefined
    const have = new Set(
      next?.role === "user"
        ? blocksOf(next).flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : []))
        : [],
    )
    const missing: ToolResultBlock[] = uses
      .filter((id) => !have.has(id))
      .map((id) => ({
        type: "tool_result",
        tool_use_id: id,
        content: orphanAbortedText(text),
        is_error: true,
      }))
    if (missing.length === 0) continue
    changed++
    if (next?.role === "user") {
      const blocks =
        typeof next.content === "string"
          ? [{ type: "text" as const, text: next.content }]
          : next.content
      next.content = [...missing, ...blocks]
    } else {
      messages.splice(i + 1, 0, { role: "user", content: missing })
    }
  }
  return changed
}

/**
 * Check the pairing invariant of the history that is about to go to the
 * model port. Never changes `messages`.
 *
 * - `throw`: throw {@link ToolPairingError} on a violation.
 * - `warn`: write ONE warn diagnostic ({@link TOOL_PAIRING_VIOLATION}) with
 *   the count, and the kind, the tool use id and the message index of the
 *   first violation. The request then goes out unchanged.
 *
 * @param messages - The history of the request (read only).
 * @param mode - The mode (`toolPairingMode`).
 * @param diagnostics - Gets the warn. Omitted: no warn.
 */
export function enforceToolPairing(
  messages: readonly Message[],
  mode: ToolPairingMode,
  diagnostics?: Diagnostics,
): void {
  const violations = findToolPairingViolations(messages)
  const first = violations[0]
  if (!first) return
  if (mode === "throw") throw new ToolPairingError(violations)
  diagnostics?.warn(TOOL_PAIRING_VIOLATION, "", {
    violations: violations.length,
    kind: first.kind,
    toolUseId: first.toolUseId,
    at: first.at,
  })
}
