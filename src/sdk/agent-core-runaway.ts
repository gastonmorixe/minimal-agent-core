/**
 * The stops of the agent loop that come from tool calls: the one runaway
 * retry (D4), the `tool.didBatch` gate, and the repeat-breaker stop (D3).
 * `agent-core.ts` calls them, so the loop stays short.
 *
 * @module sdk/agent-core-runaway
 */

import { closeInterruptedToolCalls } from "../agent/history-repair.ts"
import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { addRunawayNote } from "../agent/synthetic-texts.ts"
import type { ToolBatchRound } from "../agent/tool-batch-gate.ts"
import { fatalErrorFields } from "../llm/error-hint.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import {
  type ClassifiedError,
  type RecoveryAction,
  SCHEMA_ENFORCEMENT_FAILED_TAG,
} from "../llm/transport/retry-policy.ts"
import type { SidebandApi } from "../sideband/types.ts"

import type { AgentEvent } from "./events.ts"
import type { LifecyclePort } from "./lifecycle.ts"
import type { SessionPersistence } from "./ports.ts"
import { decideNext, type StopDecision, type Streaks, type TurnOutcome } from "./stop-policy.ts"
import { persistSyntheticToolResult } from "./tool-calls.ts"
import { turnCompletedEvent } from "./turn-event.ts"
import type { TurnInput } from "./turn-input.ts"

/** The reason and the error code of a repeat-breaker stop (row 12). */
export const REPEATED_TOOL_ERROR = "repeated_tool_error"

/** The loop state of one round that a tool-round stop reads. */
export interface RoundStopState {
  readonly streaks: Streaks
  readonly recoveriesTried: readonly RecoveryAction[]
}

/** The loop state of one round that the attempt-error decision reads. */
export interface AttemptErrorState extends RoundStopState {
  /** Runaway retries (arguments, text, reasoning) sent in this round. The decision counts it up. */
  runawayRetries: number
  /** `schema_enforcement_failed` retries sent in this round. The decision counts it up. */
  schemaRetries: number
  /** Unknown provider code retries sent in this round (todo 004). The decision counts it up. */
  unknownCodeRetries: number
}

/**
 * Start the attempts of a round again: no recovery tried, and no schema or
 * unknown-code retry sent. The loop calls it when it goes back to attempt 1 (a
 * changed target, or a thinking-ladder retry). `runawayRetries` stays: its
 * budget is for the round, not for one target.
 *
 * @param state - The round state. It is changed in place.
 */
export function resetAttemptErrors(
  state: AttemptErrorState & { readonly recoveriesTried: RecoveryAction[] },
): void {
  state.recoveriesTried.length = 0
  state.schemaRetries = 0
  state.unknownCodeRetries = 0
}

/**
 * A stop decision after a failed attempt: a stop, a retry or a recovery. A
 * runaway retry (D4) has `addNote`: the loop calls it after the retry wait
 * ends with no abort. It adds the turn note to history and persists it.
 */
export type AttemptErrorDecision = Extract<StopDecision, { kind: "stop" | "retry" | "recover" }> & {
  readonly addNote?: () => void
}

/** Add `note` to the last user message, or as a new user message, and persist it. */
function appendRunawayNote(host: HistoryHost, note: ContentBlock): void {
  const messages = host.messages
  const last = messages.at(-1)
  if (last?.role === "user") {
    const content: ContentBlock[] =
      typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content
    messages[messages.length - 1] = { ...last, content: [...content, note] }
  } else {
    messages.push({ role: "user", content: [note] })
  }
  const origin = { source: "harness", injectSource: "runaway" } as const
  host.turnInput.add([note], host.sessionPersistence?.appendUser([note], origin))
}

/** The history side of the core that the run start and the runaway note use. */
export interface HistoryHost {
  /** The synthetic text resolver of the core. */
  readonly syntheticText: SyntheticTextResolver
  /** The history. A note or a synthetic tool result goes into it. */
  readonly messages: Message[]
  /** The session. Each new block is also a record of it. */
  readonly sessionPersistence: SessionPersistence | null
  /** The input of the turn. A note is part of it, so a rollback removes it. */
  readonly turnInput: TurnInput
}

/**
 * Decide what to do after a failed attempt. A retry of a runaway response
 * (D4: tool arguments, text or reasoning) gets `addNote`, which adds the turn
 * note to the last user message, so the retry request differs from the first
 * only by the note. The failed response is not in history, and its completed
 * tool calls did not run: tools run only after a response is complete.
 * The loop calls it after the retry wait: an abort in the wait leaves no
 * note. With no note text (bare core) the same request must not go again:
 * the round stops `waiting` (row 11).
 *
 * @param host - The history of the core. `addNote` adds the note to it, as
 *   a user record, as the other turn notes (the continue nudge, the wrap-up
 *   note), so `--resume` folds it into the same user message.
 * @param state - The round state. A noted retry adds 1 to `runawayRetries`.
 *   A retry of a `schema_enforcement_failed` response adds 1 to `schemaRetries`.
 *   A retry of an unknown provider code adds 1 to `unknownCodeRetries`.
 * @param error - The classified error of the attempt.
 * @returns The stop decision: a stop, a retry or a recovery.
 * @throws Error when the stop table has no error row for the decision.
 */
export function decideAttemptError(
  host: HistoryHost,
  state: AttemptErrorState,
  error: ClassifiedError,
): AttemptErrorDecision {
  const d = decideNext({ aborted: false, ...state }, { kind: "error", error })
  if (d.kind !== "stop" && d.kind !== "retry" && d.kind !== "recover") {
    throw new Error(`no row ${d.row} for errors`)
  }
  if (d.kind !== "retry") return d
  // An unknown provider code has no turn note: the same request goes again
  // until the stop table stops it (todo 004).
  if (error.unknownProviderCode !== undefined) {
    state.unknownCodeRetries++
    return d
  }
  if (error.cause === SCHEMA_ENFORCEMENT_FAILED_TAG) {
    state.schemaRetries++
    return d
  }
  // Build the note on a copy of history. History gets it only from `addNote`.
  const scratch = host.messages.slice()
  const noted = addRunawayNote(host.syntheticText, scratch, error)
  if (noted === false) {
    return { row: 11, kind: "stop", outcome: "waiting", error, streaks: d.streaks }
  }
  const note = noted ? scratch.at(-1)?.content.at(-1) : undefined
  if (!note || typeof note === "string") return d
  state.runawayRetries++
  return { ...d, addNote: () => appendRunawayNote(host, note) }
}

/** What {@link toolBatchGate} needs from the core. */
export interface BatchGateHost {
  readonly lifecycle: LifecyclePort
  readonly sideband: Pick<SidebandApi, "render">
  readonly emit: (event: AgentEvent) => void
}

/**
 * The `tool.didBatch` gate after a tool round. A refusal stops the turn
 * (row 12) with one `error` event and a failed `turnEnd`. A listener that
 * asks for `endRun` ends the run as `completed`: the round settles here, and
 * its results go into the history, because the next run needs them.
 *
 * @param host - The lifecycle, sideband and event sink of the core.
 * @param batch - The tool calls and results of the round, and its response.
 * @param state - The loop state for the stop table.
 * @param history - The history of the core.
 * @returns The stop outcome, or the hook context for the next user message.
 */
export async function toolBatchGate(
  host: BatchGateHost,
  batch: ToolBatchRound & { readonly response: Parameters<typeof turnCompletedEvent>[1] },
  state: RoundStopState,
  history: Pick<HistoryHost, "messages">,
): Promise<{ outcome: TurnOutcome } | { context: ContentBlock[] }> {
  const { checkToolDidBatch } = await import("../agent/tool-batch-gate.ts")
  const gate = await checkToolDidBatch(host.lifecycle, batch, host.sideband)
  if (!gate.halted) {
    if (!gate.endRun) return { context: gate.context }
    history.messages.push({ role: "user", content: batch.toolResults })
    host.emit(turnCompletedEvent(batch.round, batch.response))
    return { outcome: "completed" }
  }
  const refused = decideNext(
    { aborted: false, ...state },
    { kind: "tool_batch_refused", reason: gate.reason },
  )
  host.emit({ type: "error", ...(fatalErrorFields(gate.error) ?? { message: "" }) })
  const outcome = refused.kind === "stop" ? refused.outcome : "failed"
  await host.lifecycle.turnEnd?.({ ok: false, outcome, error: gate.reason || "tool.didBatch" })
  return { outcome }
}

/** The read side of the repeat breaker (D3) that the tool executor can have. */
export interface RepeatBreakerPort {
  tripped(): { tool: string; count: number } | null
  reset(): void
}

/**
 * The repeat breaker of a tool executor, or `undefined` when the executor
 * has none (a host executor, a test stub).
 *
 * @param executor - The tool executor.
 * @returns The breaker, or `undefined`.
 */
export function repeatBreakerOf(executor: object): RepeatBreakerPort | undefined {
  const b = (executor as { repeatBreaker?: Partial<RepeatBreakerPort> }).repeatBreaker
  return typeof b?.tripped === "function" && typeof b.reset === "function"
    ? (b as RepeatBreakerPort)
    : undefined
}

/**
 * At the start of a run. A new user run resets the breaker: the counts of an
 * earlier run never count toward a stop in this one. A resume of a paused
 * run (S50) keeps the counts of that run. With an unread trip, the resume
 * clears all counts and the trip: {@link startRunTools} read the trip before,
 * and stops that resume.
 *
 * @param executor - The tool executor. One with no breaker is a no-op.
 * @param resuming - True when the run resumes a round checkpoint.
 */
export function resetRepeatBreakerAtRunStart(executor: object, resuming: boolean): void {
  const breaker = repeatBreakerOf(executor)
  if (!resuming || breaker?.tripped()) breaker?.reset()
}

/** The host message of a repeat-breaker stop. */
function repeatStopMessage(trip: { tool: string; count: number }): string {
  return `The tool ${trip.tool} failed ${trip.count} times with the same input. The turn stopped.`
}

/**
 * The tool side of a run start: reset the repeat breaker (see
 * {@link resetRepeatBreakerAtRunStart}). On a resume, a tool call that ran
 * at a kill also gets a synthetic error result (Decision 31). It never runs
 * again by itself. The model checks its effects.
 *
 * A resume with an unread trip (an exception ended the round before
 * {@link repeatBreakerStop} read it) stops here, before a request. A resume is
 * not always a user action: a scheduled `/continue` resumes too. The stop
 * resets the breaker, as {@link repeatBreakerStop} does, and the checkpoint
 * stays, so a later resume continues the turn.
 *
 * @param host - The history of the core.
 * @param executor - The tool executor.
 * @param resuming - True when the run resumes a round checkpoint.
 * @throws Error with the code `repeated_tool_error` on a resume with an unread trip.
 */
export function startRunTools(host: HistoryHost, executor: object, resuming: boolean): void {
  const trip = resuming ? repeatBreakerOf(executor)?.tripped() : null
  resetRepeatBreakerAtRunStart(executor, resuming)
  if (trip) throw Object.assign(new Error(repeatStopMessage(trip)), { code: REPEATED_TOOL_ERROR })
  if (!resuming) return
  for (const b of closeInterruptedToolCalls(host.messages, host.syntheticText))
    persistSyntheticToolResult(host.sessionPersistence, b)
}

/**
 * After a tool round: a tripped breaker (the same call failed
 * `REPEAT_STOP_AT` times in a row, or `REPEAT_RUN_CAP` times in the run)
 * stops the turn with row 12, reason `repeated_tool_error`, one `error`
 * event for the host, and a failed `turnEnd`, as {@link toolBatchGate}
 * does. The event is `recoverable`: the caller keeps the round checkpoint,
 * so the run can resume. The breaker resets, so the resumed run starts with
 * no counts.
 *
 * @param executor - The tool executor. One with no breaker never stops.
 * @param state - The loop state for the stop table.
 * @param host - The lifecycle and the event sink of the core.
 * @returns The turn outcome, or `null` when the breaker did not trip.
 */
export async function repeatBreakerStop(
  executor: object,
  state: RoundStopState,
  host: Pick<BatchGateHost, "emit" | "lifecycle">,
): Promise<TurnOutcome | null> {
  const breaker = repeatBreakerOf(executor)
  const trip = breaker?.tripped()
  if (!trip) return null
  breaker?.reset()
  const d = decideNext(
    { aborted: false, ...state },
    { kind: "tool_batch_refused", reason: REPEATED_TOOL_ERROR },
  )
  host.emit({
    type: "error",
    message: repeatStopMessage(trip),
    code: REPEATED_TOOL_ERROR,
    error: { kind: REPEATED_TOOL_ERROR, fields: { tool: trip.tool, count: trip.count } },
    recoverable: true,
  })
  const outcome = d.kind === "stop" ? d.outcome : "failed"
  await host.lifecycle.turnEnd?.({ ok: false, outcome, error: REPEATED_TOOL_ERROR })
  return outcome
}
