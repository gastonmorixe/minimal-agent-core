/**
 * Resolver helpers for the AgentCore-owned synthetic kinds (G3).
 *
 * Each helper asks the resolver for one kind with its facts. Core holds no
 * text: with no provider the result is "" (bare core). `resolver` is
 * optional on the runtime helpers: omitted, no provider, "".
 *
 * @module agent/synthetic-texts
 */

import type { ContentBlock, Message } from "../llm/messages.ts"
import { isRunaway, OUTPUT_RUNAWAY_TAG } from "../llm/transport/retry-policy.ts"

import {
  EMPTY_SYNTHETIC_TEXT,
  type SyntheticTextResolver,
  textBlockOrNull,
} from "./synthetic-text.ts"

/**
 * The sideband kind of each AgentCore marker text: the block mark of the
 * block that holds it (design step 12c). The owner plugin
 * (ma-turn-recovery-plugin) puts the tag of the same kind first in the text.
 * With no codec the text has no tag, and the block still gets the mark.
 */
export const MARKER_KIND = Object.freeze({
  turnAborted: "turn-aborted",
  sessionResumed: "session-resumed",
  streamInterrupted: "stream-interrupted",
  maxTokensContinue: "max-tokens-continue",
  toolCallsNotRun: "tool-calls-not-run",
  toolArgsRunaway: "tool-args-runaway",
  outputRunaway: "output-runaway",
} as const)

/**
 * `runtime.tool_args_runaway`: the turn note of the one retry after the
 * stream guard stopped a runaway tool argument (D4). Facts come from the
 * tagged error, which never holds raw argument text.
 */
export function toolArgsRunawayText(
  resolver: SyntheticTextResolver,
  facts: { tool: string; field: string; bytes: number },
): string {
  return resolver.resolve("runtime.tool_args_runaway", facts)
}

/**
 * `runtime.output_runaway`: the turn note of the one retry after a stream
 * guard stopped output that repeats without end. The facts hold no raw output.
 */
export function outputRunawayText(
  resolver: SyntheticTextResolver,
  facts: { where: string; rule: string; limit: number; tool: string; field: string },
): string {
  return resolver.resolve("runtime.output_runaway", facts)
}

/**
 * The note block of a runaway error, or `null` with no text. The
 * `tool_args_runaway` text speaks of characters that do not show in a tool
 * field. That is wrong for text, for reasoning and for a visible loop in an
 * argument, so those three use `runtime.output_runaway`.
 */
function runawayNote(
  resolver: SyntheticTextResolver,
  error: { cause: string; error: unknown },
): ContentBlock | null {
  const e = (error.error ?? {}) as Readonly<Record<string, unknown>>
  const str = (v: unknown) => (typeof v === "string" ? v : "")
  const num = (v: unknown) => (typeof v === "number" ? v : 0)
  const [tool, field, rule] = [str(e.tool), str(e.field), str(e.rule)]
  const inOutput = error.cause === OUTPUT_RUNAWAY_TAG
  if (inOutput || rule === "loop") {
    const where = inOutput ? str(e.where) : "tool_input"
    // The guards read one character at a time, so the count at the trip is the limit.
    const facts = { where, rule, limit: num(e.repeated), tool, field }
    return textBlockOrNull(outputRunawayText(resolver, facts), MARKER_KIND.outputRunaway)
  }
  const facts = { tool, field, bytes: num(e.bytes) }
  return textBlockOrNull(toolArgsRunawayText(resolver, facts), MARKER_KIND.toolArgsRunaway)
}

/**
 * D4: add the runaway turn note to the last user message, so the retry
 * request differs from the first only by the note (no second user turn).
 *
 * @returns `undefined` when `error` is not a runaway (nothing to do), `true`
 *   when the note was added, `false` when the note text is "" (bare core):
 *   the caller must not resend the same request.
 */
export function addRunawayNote(
  resolver: SyntheticTextResolver,
  messages: Message[],
  error: { cause: string; error: unknown },
): boolean | undefined {
  if (!isRunaway(error)) return undefined
  const note = runawayNote(resolver, error)
  if (!note) return false
  const last = messages.at(-1)
  if (last?.role !== "user") {
    messages.push({ role: "user", content: [note] })
    return true
  }
  const content: ContentBlock[] =
    typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content]
  messages[messages.length - 1] = { ...last, content: [...content, note] }
  return true
}

/** Text of the assistant placeholder when a response has no blocks. */
export function placeholderText(resolver: SyntheticTextResolver): string {
  return resolver.resolve("assistant.placeholder", {})
}

/** Text of the continue nudge after a max_tokens or interrupted response. */
export function continueText(
  resolver: SyntheticTextResolver,
  maxTokens: boolean,
  truncatedToolBatch = false,
): string {
  return maxTokens
    ? resolver.resolve("continue.max_tokens", truncatedToolBatch ? { truncatedToolBatch } : {})
    : resolver.resolve("continue.stream_interrupted", {})
}

/** Text of the continue nudge after the server refused each tool call of a reply. */
export function toolCallsNotRunText(resolver: SyntheticTextResolver): string {
  return resolver.resolve("continue.tool_calls_not_run", {})
}

/** `runtime.turn_aborted`: the marker after a turn the user aborted. */
export function turnAbortedText(resolver: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT): string {
  return resolver.resolve("runtime.turn_aborted", {})
}

/** `runtime.session_resumed`: the marker after a resume with incomplete work. */
export function sessionResumedText(resolver: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT): string {
  return resolver.resolve("runtime.session_resumed", {})
}

/** `runtime.stream_interrupted`: the attachment after salvaged tool calls. */
export function streamInterruptedText(
  resolver: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
): string {
  return resolver.resolve("runtime.stream_interrupted", {})
}

/** `tool_result.aborted` with `site: "orphan"`: an orphan tool_use closed on the next turn. */
export function orphanAbortedText(resolver: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT): string {
  return resolver.resolve("tool_result.aborted", { site: "orphan" })
}

/** `tool_result.interrupted_by_stop`: a tool call a kill cut off (decision 31). */
export function interruptedByStopText(
  resolver: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
): string {
  return resolver.resolve("tool_result.interrupted_by_stop", {})
}
