/**
 * Semantic turn-notice values for out-of-band conditions the agent loop
 * needs to surface to the user (provider refusals, output-budget events,
 * stream salvage).
 *
 * The agent core does NOT render these. It constructs a {@link TurnNotice}
 * (pure data, no ANSI) and emits it as a `notice` event. The host owns
 * presentation: the TUI paints a red banner for a refusal, a yellow `!` for
 * a budget warning, a dim `›` for an info line. The CLI owns the plain
 * text (`startup/turn-notice-text.ts`).
 *
 * This replaces the earlier single-purpose `stop-notice.ts`: refusals are
 * now one `kind` among several, so every ANSI `writeTranscript` call that
 * used to live in the core loop routes through one seam.
 *
 * Design notes (see software-best-design-patterns skill):
 *   - Functional core, imperative shell: `detectStopNotice` is a pure
 *     projection; every other notice is a plain value literal built at
 *     its site. No I/O, no styling.
 *   - Discriminated union: `kind` is a literal tag; a host renderer
 *     narrows exhaustively with `switch (n.kind)` and a `never` default,
 *     so a newly-added kind is a compile error until it is handled.
 *   - DIP: the core depends on the hook signature, never on the
 *     compositor or the ANSI palette.
 *
 * @module agent/turn-notice
 */

import { RESPONSE_INCOMPLETE } from "../llm/canonical-events.ts"

/** Stop reasons that indicate the provider terminated the turn abnormally. */
const STOP_NOTICE_KINDS = ["refusal", "content_filter"] as const

/** The kind of abnormal provider termination. */
export type StopNoticeKind = (typeof STOP_NOTICE_KINDS)[number]

/**
 * Presentational severity, chosen by the core so the host can map it to a
 * treatment (color / glyph) without re-deriving intent from `kind`.
 *   - `error`: the turn was killed against the user's intent (refusal).
 *   - `warn`:  a budget ceiling was hit; the run adapted or stopped.
 *   - `info`:  a benign confirmation.
 */
export type NoticeSeverity = "error" | "warn" | "info"

/** Provider safety layer ended the turn (refusal / content filter). */
export interface StopNotice {
  kind: StopNoticeKind
  severity: "error"
  /**
   * Provider-reported category (`stopDetails.type`) when it adds
   * information beyond {@link kind}; `null` when absent or merely
   * repeating the stop reason.
   */
  category: string | null
  /** Provider-reported human-readable explanation, when present. */
  message: string | null
}

/** A response hit the output-token ceiling mid tool-call; the in-flight call was salvaged. */
export interface MaxTokensSalvagedNotice {
  kind: "max_tokens_salvaged"
  severity: "warn"
}

/** A truncated response is being auto-continued (attempt N of cap). */
export interface MaxTokensContinuingNotice {
  kind: "max_tokens_continuing"
  severity: "warn"
  attempt: number
  cap: number
  /**
   * True when the reply ended inside a tool call. The loop dropped that call,
   * so the text of the reply came before a tool call, and the next reply is
   * not a next piece of it. Absent: no call was dropped.
   */
  droppedToolCall?: true
}

/** The auto-continue streak cap was hit; the run stopped rather than loop. */
export interface MaxTokensCappedNotice {
  kind: "max_tokens_capped"
  severity: "warn"
  cap: number
}

/**
 * Provider closed the SSE stream without a terminal event after one or more
 * complete tool calls. Closed tools were salvaged; partial calls discarded.
 * The loop continues from local transcript state (never replays the old body).
 */
export interface StreamInterruptedSalvagedNotice {
  kind: "stream_interrupted_salvaged"
  severity: "warn"
  /** How many complete tool calls were preserved. */
  completedToolCalls: number
}

/**
 * Provider closed mid-text (no complete tools). Partial assistant output was
 * preserved; the loop issues a bounded local continuation with a new body.
 */
export interface StreamInterruptedContinuingNotice {
  kind: "stream_interrupted_continuing"
  severity: "warn"
  attempt: number
  cap: number
  /** See {@link MaxTokensContinuingNotice.droppedToolCall}. */
  droppedToolCall?: true
}

/** Bounded local continuations for terminal-less mid-text exhausted. */
export interface StreamInterruptedCappedNotice {
  kind: "stream_interrupted_capped"
  severity: "warn"
  cap: number
}

/**
 * The server refused each tool call of a reply, and the reply ended normally.
 * The loop continues the turn one time, with a note to the model.
 */
export interface ToolCallsNotRunContinuingNotice {
  kind: "tool_calls_not_run_continuing"
  severity: "warn"
  /** The reason code of the server, for example `undeclared_parameter`. */
  reason: string
  attempt: number
  cap: number
}

/**
 * The server refused each tool call of a reply, and the loop does not continue
 * the turn (again). The turn ends as `completed`, with work possibly not done.
 */
export interface ToolCallsNotRunStoppedNotice {
  kind: "tool_calls_not_run_stopped"
  severity: "warn"
  /** The reason code of the server, for example `undeclared_parameter`. */
  reason: string
  /** Continuations that the loop sent for this in the turn. 0: it had no text to send. */
  attempts: number
}

/**
 * The loop needed an answer from the user, and the host gave it no
 * `askUser` port (a headless run). The ask was denied, and the request went
 * out unchanged.
 */
export interface AskDeniedNotice {
  kind: "ask_denied"
  severity: "warn"
  /** Machine code of the ask (for example a preflight issue code). */
  code: string
  /** Title of the ask. */
  title: string
}

/**
 * The core adopted a different model on its own, through the preflight
 * `adoptModelId` path (a provider issue resolution, not a user-requested
 * `setModel`). Emitted every time `to !== from`, so a client watching the
 * notice stream never keeps a stale model value. A host-mode plugin can
 * turn this notice into a model-change push in its own protocol.
 * `effortReset` is `true` when the new model does not support the
 * prior effort level, which the core already reset to the model default
 * (`undefined`) in the same step that adopted the model; `effortFrom` is
 * that prior level, or `null` when no reset happened.
 */
export interface ModelAdoptedNotice {
  kind: "model_adopted"
  severity: "info"
  from: string
  to: string
  effortReset: boolean
  effortFrom: string | null
  /**
   * The full target before the change. Set, together with `toTarget`, when
   * a target switch made the notice (`AgentCore.switchTarget`): then the
   * credential or the provider can change with the same model, and `from`
   * and `to` alone say nothing. A host reads the two targets to name each
   * value that changed. Absent for an automatic model adoption, which
   * changes only the model and its effort.
   */
  fromTarget?: NoticeTarget
  /** The full target after the change. See `fromTarget`. */
  toTarget?: NoticeTarget
}

/**
 * One target in a notice: the credential, the provider, the model and the
 * effort. An absent `effort` is the model default. Data only, no label.
 */
export interface NoticeTarget {
  credentialName?: string
  providerId?: string
  model: string
  effort?: string
}

/**
 * The preflight `adoptModelId` path named a model id the registry does not
 * know for the session's provider, even after the provider plugin had a
 * chance to register it ad hoc (`ProviderPlugin.registerAdHocModel`). The
 * core kept the current model and effort, and the turn went on. `model` is
 * the model the core kept. `requested` is the id the preflight named.
 * `reason` is the registry's error message.
 */
export interface ModelAdoptFailedNotice {
  kind: "model_adopt_failed"
  severity: "warn"
  model: string
  requested: string
  reason: string
}

/**
 * A `turn.willStop` hook halted the turn more than `cap` times in a row.
 * The loop stopped honoring the halt and ended the turn.
 */
export interface StopHookCappedNotice {
  kind: "stop_hook_capped"
  severity: "warn"
  cap: number
}

/**
 * The provider rejected the request because of media (images, documents).
 * The core replaced each media block with a text placeholder and resent the
 * turn once. `count` is the number of blocks replaced. `model` is the model
 * of the rejected request.
 */
export interface MediaStrippedNotice {
  kind: "media_stripped"
  severity: "warn"
  model: string
  count: number
}

/** Why the last reply of a `truncated` turn is incomplete. */
export type ReplyIncompleteReason =
  | "context_window_exceeded"
  | "pause_turn"
  | typeof RESPONSE_INCOMPLETE

/** The provider ended the last reply before it was complete. The turn ends as `truncated`. */
export interface ReplyIncompleteNotice {
  kind: "reply_incomplete"
  severity: "warn"
  reason: ReplyIncompleteReason
  /** The reason code of the server, when it gave one that is safe to show. */
  detail: string | null
}

/**
 * The last reply ended with no stop reason, with `error`, or with a reason
 * that core does not know. The turn stays `completed`.
 */
export interface StopReasonUnknownNotice {
  kind: "stop_reason_unknown"
  severity: "warn"
  stopReason: string | null
}

/**
 * The context of the model was full, and core removed the older messages from
 * the model history with no summary (the stub checkpoint). The turn goes on.
 */
export interface ContextCutNotice {
  kind: "context_cut_no_summary"
  severity: "warn"
  /** How many of the last messages the model still gets. */
  keptMessages: number
  /** The session has a transcript store, and it keeps all the messages. */
  transcriptSaved: boolean
  /** The session id, which names the transcript file. Absent: no file, or not known. */
  sessionId?: string
}

/** What the model can see neither in a compaction summary nor in the kept messages. */
export interface SummaryCutFacts {
  /** Older messages that did not fit in the summary request, or that a send hook removed from it. */
  omittedMessages: number
  /** Characters cut from the middle of one more message. 0 when none. */
  missingChars: number
  /** The session has a transcript store, and it keeps all the messages. */
  transcriptSaved: boolean
  /** The session id, which names the transcript file. Absent: no file, or not known. */
  sessionId?: string
}

/**
 * An automatic compaction made a summary, but the history was too long for the
 * summary request. A manual compaction has the same facts in its stats.
 */
export interface SummaryInputCutNotice extends SummaryCutFacts {
  kind: "summary_input_cut"
  severity: "warn"
}

/**
 * An automatic compaction got no usable summary. The history is unchanged,
 * and the turn goes on. Not sent again while the compaction keeps failing.
 */
export interface CompactionFailedNotice {
  kind: "compaction_failed"
  severity: "warn"
  /** `incomplete_summary` or `request_failed`. */
  category: string
  /** The end code of the summary or the error type, when known. */
  type: string | null
}

/**
 * The discriminated union of every out-of-band condition the agent loop
 * surfaces. Narrow on `kind`.
 */
export type TurnNotice =
  | { kind: "reply_empty"; severity: "warn" | "info"; afterTools: boolean }
  | StopNotice
  | { kind: "output_budget_reduced"; severity: "warn"; modelMax: number; maxTokens: number }
  | { kind: "max_tokens_tool_rejected"; severity: "warn"; maxTokens?: number }
  | MaxTokensSalvagedNotice
  | MaxTokensContinuingNotice
  | MaxTokensCappedNotice
  | StreamInterruptedSalvagedNotice
  | StreamInterruptedContinuingNotice
  | StreamInterruptedCappedNotice
  | ToolCallsNotRunContinuingNotice
  | ToolCallsNotRunStoppedNotice
  | AskDeniedNotice
  | ModelAdoptedNotice
  | ModelAdoptFailedNotice
  | StopHookCappedNotice
  | MediaStrippedNotice
  | ReplyIncompleteNotice
  | StopReasonUnknownNotice
  | ContextCutNotice
  | SummaryInputCutNotice
  | CompactionFailedNotice

/**
 * Stop reasons that {@link detectReplyEndNotice} does not report. `tool_use` is
 * not here: it gets the warning, because the last reply has no tool call.
 */
const REPORTED_ELSEWHERE: ReadonlySet<string | null> = new Set([
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "schema_enforcement_failed",
  ...STOP_NOTICE_KINDS,
])

/** A reason code in words of small letters. Other text can hold private data. */
const REASON_CODE = /^(?=.{1,64}$)[a-z]+(?:_[a-z]+)*$/

/**
 * The notice for the last reply of a turn that has no tool call, or `null`
 * when its stop reason is a good end or has its own notice. Pure function.
 */
export function detectReplyEndNotice(
  stopReason: string | null,
  stopDetails?: { type: string; message?: string } | null,
): ReplyIncompleteNotice | StopReasonUnknownNotice | null {
  const kind = "reply_incomplete"
  if (stopReason === "context_window_exceeded" || stopReason === "pause_turn") {
    return { kind, severity: "warn", reason: stopReason, detail: null }
  }
  if (stopReason === "error" && stopDetails?.type === RESPONSE_INCOMPLETE) {
    const code = stopDetails.message
    const detail = code !== undefined && REASON_CODE.test(code) ? code : null
    return { kind, severity: "warn", reason: RESPONSE_INCOMPLETE, detail }
  }
  if (REPORTED_ELSEWHERE.has(stopReason)) return null
  return { kind: "stop_reason_unknown", severity: "warn", stopReason }
}

/**
 * Project a turn's stop reason + details into a {@link StopNotice}, or
 * `null` for every other reason. Pure function; safe to call every turn.
 * (`max_tokens` is handled by the loop's continuation machinery, and the
 * reasons of {@link detectReplyEndNotice} at the end of the turn.)
 */
export function detectStopNotice(
  stopReason: string | null,
  stopDetails?: { type: string; message?: string } | null,
): StopNotice | null {
  if (!STOP_NOTICE_KINDS.includes(stopReason as StopNoticeKind)) return null
  const kind = stopReason as StopNoticeKind
  const category = stopDetails?.type && stopDetails.type !== kind ? stopDetails.type : null
  return { kind, severity: "error", category, message: stopDetails?.message ?? null }
}
