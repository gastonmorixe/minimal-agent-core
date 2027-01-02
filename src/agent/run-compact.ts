/**
 * Imperative compact runner shared by legacy {@link Agent} and
 * {@link AgentCore}.
 *
 * Modes (`remote` | `tail` | `local` | `fork`):
 *
 * - `remote`: prefers `adapter.compact`. When remote is missing, fails or
 *   gives no message with text, it falls back to `local`. Only the reason
 *   `exceeded` uses the stub checkpoint: the context is full, and a notice
 *   tells the user. A policy deny also gives the stub.
 * - `tail`: keeps the last N messages verbatim behind a checkpoint
 *   marker via `buildTailCompactMessages` (default 6). No LLM call.
 * - `local`: blocking `await` LLM summary (never fire-forget), then
 *   rewrites via `buildLocalCompactMessages`. Throws (history unchanged)
 *   when the summary request fails or gives no complete summary
 *   (`run-compact-summary-end.ts`). Falls back to the stub checkpoint only
 *   when no request went out: a policy deny, or an unknown model. Throws
 *   `CompactNoProviderError` (history unchanged) when there is no
 *   `compact.summary_system` text. Remote and tail run with no body text.
 *
 * Every compaction text comes from `input.text` (the synthetic text
 * resolver): `compact.summary_system`, `compact.tail_checkpoint`,
 * `compact.local_checkpoint`. Core keeps only the checkpoint tag line.
 * - `fork`: stub. Leaves history untouched, records a note via
 *   `appendNote`, then throws `CompactModeUnsupportedError` so callers do
 *   not report an unchanged history as a successful compact.
 *
 * Errors and fallback causes are facts, never text (15e.3): `CompactBusyError`,
 * `CompactRaceError`, `CompactModeUnsupportedError`, and `CompactFailure`
 * codes in `CompactStats.remoteError`/`summaryError`. Session notes are
 * `key=value` log lines built from those facts.
 *
 * Mutates the caller's `messages` array in place via
 * {@link replaceMessagesInPlace}.
 *
 * @module agent/run-compact
 */

import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"

import { refreshUntilAborted } from "../auth/active-refreshes.ts"
import { type AuthResult, authResultToProviderAuth } from "../auth/auth.ts"
import { providerPeerToken, resolveStoredProviderAuth } from "../auth/auth-strategies.ts"
import { NOOP_PLUGIN_EVENTS, type PluginEventsPort } from "../bus/plugin-events-port.ts"
import type { StatusFields } from "../bus/status-port.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import {
  CompactBusyError,
  CompactModeUnsupportedError,
  CompactNoProviderError,
  CompactRaceError,
  CompactSendPolicyError,
  CompactSummaryStreamError,
} from "../errors/compact.ts"
import { CoreError } from "../errors/core-error.ts"
import { LifecycleDeniedError } from "../errors/lifecycle.ts"
import type { CanonicalRequest } from "../llm/canonical-request.ts"
import { historyPayloadBytes } from "../llm/context-budget.ts"
import { errorResultText } from "../llm/error-result-text.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import { findModel, findModelForProvider, resolveProvider } from "../llm/model-registry.ts"
import type { CompactResult, ProviderAdapter, ProviderAuth, RunContext } from "../llm/provider.ts"
import { findProviderPlugin } from "../llm/provider-plugin.ts"
import { run } from "../llm/run.ts"
import { getSystemPromptBase } from "../llm/system-prompt-base-registry.ts"
import {
  applyPromptPartOverride,
  type SystemPromptOverrides,
} from "../llm/system-prompt-overrides.ts"
import { is401 } from "../llm/transport/auth-refresh.ts"
import { classifyError, retryDelayMs } from "../llm/transport/retry-policy.ts"
import { emitOutputEnd, LLM_OUTPUT_DELTA } from "../llm/transport/stream-delta.ts"
import { normalizeModelForAPI } from "../llm/transport/types.ts"
import {
  defaultNetworkClient,
  type NetworkClient,
  withRequestDiagnostics,
} from "../network/index.ts"
import { resolveBaseIdentity, type SystemPromptBaseHolder } from "../plugins/system-prompt-base.ts"
import type { LifecyclePort } from "../sdk/lifecycle.ts"
import { NO_SIDEBAND, sidebandForPlugin } from "../sideband/api.ts"
import type { SidebandApi } from "../sideband/types.ts"

import { THINKING_OMITTED_TEXT } from "./cache.ts"
import {
  buildLocalCompactMessages,
  buildReplacementHistory,
  buildTailCompactMessages,
  type CompactFailure,
  type CompactMode,
  type CompactReason,
  type CompactStats,
  compactFocusFacts,
  DEFAULT_KEEP_TAIL,
  flattenHistoryForSummary,
  replaceMessagesInPlace,
  type SummaryInput,
  sliceTail,
} from "./context-compact.ts"
import { compactQuotaResetAt, waitForCompactQuota } from "./run-compact-quota-wait.ts"
import { decideSendPolicy, notifyDidSend } from "./run-compact-send-policy.ts"
import {
  assertCompleteSummary,
  COMPACT_MAX_INCOMPLETE_RETRIES,
  emptySummaryInputError,
  finalSummaryError,
  isIncompleteSummary,
  newSummaryEnd,
  readSummaryEnd,
} from "./run-compact-summary-end.ts"
import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "./synthetic-text.ts"

/** Inputs both agent shells pass into the shared compact runner. */
export interface RunCompactInput {
  messages: Message[]
  model: string
  providerId?: string
  auth: AuthResult
  /**
   * Named credential pin (`--credential-name`). Must match the live send
   * path so remote compact does not fall back to the provider's default
   * stored account when multiple ChatGPT OAuth entries exist.
   */
  credentialName?: string
  networkClient?: NetworkClient
  /**
   * Diagnostics handle of the caller (S20). The summary and remote compact
   * requests report here. Default: the process bus.
   */
  diagnostics?: Diagnostics
  /**
   * Live-output telemetry port (spec S28) for the local summary stream
   * (`llm.outputDelta`, `llm.outputEnd`). Default: no telemetry.
   */
  pluginEvents?: PluginEventsPort
  reason: CompactReason
  /**
   * When true (default), try provider.compact first. Set false to force
   * the local fallback (tests / offline). Ignored when `mode` is set:
   * an explicit mode always wins.
   */
  preferRemote?: boolean
  /**
   * Explicit engine. Overrides the `preferRemote` default mapping.
   * Unset: `remote`, or the local stub when `preferRemote` is false.
   */
  mode?: CompactMode
  /** Trailing messages kept verbatim (default 6). Must be \>= 0. */
  keepTail?: number
  /** Hint passed to the summarizer, kept verbatim in the checkpoint. */
  focus?: string
  /**
   * The base prompt holder of the live turn (the `systemPromptBase` option
   * of `resolveSystemPromptForModel`). Absent: the process holder, as the
   * live turn does.
   */
  systemPromptBase?: SystemPromptBaseHolder
  /**
   * The live turn's system prompt overrides. Only `identity` applies here,
   * as in `resolveSystemPromptForModel`, so the summary call sends the same
   * identity as a live turn.
   */
  systemPromptOverrides?: SystemPromptOverrides
  /**
   * The caller's synthetic text resolver (G3). It supplies every compaction
   * text: `compact.summary_system`, `compact.tail_checkpoint` and
   * `compact.local_checkpoint`. Absent: the empty resolver (checkpoints are
   * the tag line only, and local mode uses the stub, see `runLocalCompact`).
   */
  text?: SyntheticTextResolver
  /**
   * The sideband API of the caller (design step 7). It renders the
   * `compaction` tag line of a tail or local checkpoint. Absent: none (the
   * checkpoint is the prose alone). The compact requests also carry it on
   * `RunContext.sideband`, so a provider `compact` can render its tags.
   */
  sideband?: SidebandApi
  /**
   * Cancellation for the summary calls and the retry backoff. `AgentCore`
   * passes the signal of its compact job here, which only the user aborts
   * (`AgentCore.abortCompact`). An abort throws with history unchanged.
   */
  signal?: AbortSignal
  /**
   * Test seam: sleep between summary retries. Defaults to the abortable sleep
   * used by the transport retry coordinator. Inject a no-op to exercise the
   * slow (rate-limit) curve without a real 30s wait.
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /**
   * Test seam: wall clock in epoch ms, for a quota wait until `resetAt`
   * (with `sleep`, a test waits no real time). Default `Date.now`.
   */
  now?: () => number
  /**
   * Gets the `waiting_for_quota` status of a summary quota wait, then one
   * heartbeat with the time left every 30 s (SPEC-FLEET-8). The agent core
   * emits each one as a `status` event. Must not throw.
   */
  onWaitStatus?: (fields: StatusFields) => void
  /**
   * Optional progress sink for the local-summary LLM stream. Called per
   * text delta with approximate output tokens; also forwarded to the
   * shared `llm.outputDelta` bus so the TPS footer ticks. UX-only and
   * non-throwing (run-compact swallows sink errors).
   */
  onProgress?: (delta: { deltaTokens: number }) => void
  /**
   * Optional interim-text sink. The host wires `compositor.writeStream`
   * here when one is available; otherwise status label updates are the
   * only interim UX.
   */
  writeStream?: (chunk: string) => void
  onSummaryAttempt?: (attempt: number) => void | Promise<void>
  /**
   * Failures of the summary before it stops: 1 gives no retry, also for a bad
   * end. Default {@link COMPACT_MAX_SUMMARY_FAILURES}. A quota wait and the 401
   * recovery do not count.
   */
  maxSummaryFailures?: number
  /**
   * The transcript file of the session. The checkpoint names it when the
   * summary does not have all older messages. Absent: no file.
   */
  transcriptPath?: string
  /** Optional note sink (session JSONL). */
  appendNote?: (text: string) => void
  /**
   * Send policy port. Required so no caller can send a compact request raw
   * by omission (pass `NOOP_LIFECYCLE` for none). Both provider-bound compact
   * requests (local summary and remote `adapter.compact`) pass
   * `message.willSend` once before the network, and `message.didSend` after
   * a successful send. A deny gives the stub checkpoint with no send.
   */
  lifecycle: LifecyclePort
  /**
   * Optional durable compact checkpoint writer. Called with the candidate
   * replacement BEFORE memory is mutated. A throw leaves live history
   * unchanged.
   */
  appendCompact?: (rec: {
    reason: CompactReason
    compactKind: "remote" | "local"
    messagesBefore: number
    messagesAfter: number
    replacementMessages: Array<{
      role: "user" | "assistant" | "system"
      content: string | ContentBlock[]
    }>
  }) => void
}

/**
 * Compact the model-facing history. Returns stats. Throws only when both
 * remote and local paths fail to produce a non-empty history.
 *
 * Throws on unknown `mode` strings. Throws RangeError on `keepTail` \< 0
 * (rejected, not clamped, so callers notice bad argv).
 */
/**
 * Compact the model-facing history. Returns stats. Throws only when both
 * remote and local paths fail to produce a non-empty history.
 *
 * Throws on unknown `mode` strings. Throws RangeError on `keepTail` \< 0
 * (rejected, not clamped, so callers notice bad argv).
 */
const compactLocks = new WeakSet<Message[]>()

/**
 * Real transient failures (rate limit, 5xx, network, idle stream) of the
 * local summary before it stops retrying. Then the compaction throws the last
 * error, and the history stays unchanged. A user abort is not a failure.
 */
export const COMPACT_MAX_SUMMARY_FAILURES = 8

/** Write a session note. A note is audit only: a throwing sink never fails compact (C6). */
function safeNote(input: RunCompactInput, text: string): void {
  try {
    input.appendNote?.(text)
  } catch {
    // Audit only.
  }
}

/**
 * Run the compact pipeline for `input` and return the resulting stats.
 *
 * `compactLocks` serializes concurrent compacts that share one `messages`
 * array (the persist step must not interleave with another compact's
 * snapshot check).
 *
 * @param input - Mode, tail, focus, live-stream hooks, and the history.
 * @returns Stats for the committed compact, including the checkpoint text.
 */
export async function runCompact(input: RunCompactInput): Promise<CompactStats> {
  const mode = input.mode as string | undefined
  const knownModes: readonly string[] = ["remote", "tail", "local", "fork"]
  if (mode !== undefined && !knownModes.includes(mode)) {
    throw new Error(`runCompact: unknown mode "${mode}" (expected remote|tail|local|fork)`)
  }
  if (input.keepTail !== undefined && input.keepTail < 0) {
    throw new RangeError(`runCompact: keepTail must be >= 0 (got ${input.keepTail})`)
  }
  if (compactLocks.has(input.messages)) {
    throw new CompactBusyError()
  }
  compactLocks.add(input.messages)
  try {
    return await runCompactUnlocked(input)
  } finally {
    compactLocks.delete(input.messages)
  }
}

async function runCompactUnlocked(input: RunCompactInput): Promise<CompactStats> {
  const snapshot = input.messages.slice()
  const contentLens = snapshot.map((m) => (Array.isArray(m.content) ? m.content.length : -1))
  const messagesBefore = snapshot.length
  if (messagesBefore === 0) {
    return {
      reason: input.reason,
      kind: "local",
      messagesBefore: 0,
      messagesAfter: 0,
    }
  }

  if (input.mode === "tail") return runTailCompact(input, messagesBefore, snapshot, contentLens)
  if (input.mode === "fork") return runForkStub(input, messagesBefore)
  if (input.mode === "local") return runLocalCompact(input, messagesBefore, snapshot, contentLens)
  if (input.mode === "remote") return runRemoteCompact(input, messagesBefore, snapshot, contentLens)

  // No explicit mode: the same as `remote`, or the local stub directly.
  if (input.preferRemote === false) {
    return runLocalStub(input, messagesBefore, snapshot, contentLens)
  }
  return runRemoteCompact(input, messagesBefore, snapshot, contentLens)
}

/**
 * The drift between the snapshot the compact worked on and the live history
 * at commit time. An interruption (intercom, sub-agent result, scheduled
 * prompt, user input) appends to `messages` while the summary call is in
 * flight, so the snapshot is a strict prefix of the live array.
 *
 * - `none`: the live history is byte-identical to the snapshot.
 * - `appended`: the snapshot is an exact prefix; `appended` holds the new
 *   trailing messages to carry past the checkpoint. The compact still
 *   commits (an interruption must not discard the summary).
 * - `diverged`: an earlier message was edited or removed. The compact must
 *   fail (`CompactRaceError`): rewriting that history is unsafe.
 */
type HistoryDrift =
  | { kind: "none" }
  | { kind: "appended"; appended: Message[] }
  | { kind: "diverged" }

function sameMessage(live: Message, snap: Message, snapLen: number): boolean {
  return live === snap && (Array.isArray(live.content) ? live.content.length : -1) === snapLen
}

function classifyHistoryDrift(
  live: Message[],
  snapshot: Message[],
  contentLens: number[],
): HistoryDrift {
  // Any prefix message that changed identity or block count is a real edit,
  // not an append. The compacted history would no longer match, so fail.
  for (let i = 0; i < snapshot.length; i++) {
    const m = live[i]
    if (m === undefined || !sameMessage(m, snapshot[i], contentLens[i])) {
      return { kind: "diverged" }
    }
  }
  if (live.length === snapshot.length) return { kind: "none" }
  // The snapshot is an exact prefix: the extra tail arrived mid-compact.
  return { kind: "appended", appended: live.slice(snapshot.length) }
}

function finish(
  input: RunCompactInput,
  stats: CompactStats,
  note: string,
  candidate: Message[] | null,
  snapshot: Message[],
  contentLens: number[],
  metaKind?: "tail" | "local",
): CompactStats {
  if (candidate) {
    const drift = classifyHistoryDrift(input.messages, snapshot, contentLens)
    if (drift.kind === "diverged") {
      throw new CompactRaceError()
    }
    // An interruption that only appended to the tail must not discard the
    // summary: keep the checkpoint + compacted tail, then the new messages.
    const appended = drift.kind === "appended" ? drift.appended : []
    const committed = appended.length > 0 ? [...candidate, ...appended] : candidate
    stats.messagesAfter = committed.length
    if (stats.reason === "exceeded") {
      // A shorter message list can still carry the same oversized payload.
      stats.bytesSaved = historyPayloadBytes(snapshot) - historyPayloadBytes(committed)
    }
    if (input.appendCompact && (stats.messagesAfter > 0 || stats.messagesBefore > 0)) {
      input.appendCompact({
        reason: stats.reason,
        compactKind: stats.kind,
        messagesBefore: stats.messagesBefore,
        messagesAfter: stats.messagesAfter,
        replacementMessages: committed.map(messageToReplacement),
        ...(metaKind
          ? {
              meta: {
                kind: metaKind,
                retained: candidate.length - 1,
                ...(input.focus !== undefined ? { focus: input.focus } : {}),
              },
            }
          : {}),
      })
    }
    replaceMessagesInPlace(input.messages, committed)
    if (!stats.checkpointText) {
      stats.checkpointText = checkpointTextFromMessages(candidate)
    }
  }
  // Persist + memory already committed.
  safeNote(input, note)
  return stats
}

/** The resolver for the compaction texts (absent: the empty resolver). */
function compactText(input: RunCompactInput): SyntheticTextResolver {
  return input.text ?? EMPTY_SYNTHETIC_TEXT
}

/**
 * The sideband API for the checkpoint tag (absent: none). The provider
 * adapter is plugin code, so it gets the plugin view: its display calls
 * open no read scope (the same view as the live send).
 */
function compactSideband(input: RunCompactInput): SidebandApi {
  return sidebandForPlugin(input.sideband ?? NO_SIDEBAND, undefined)
}

/** `compact.summary_system` text, with the trimmed focus (absent when blank). */
function summarySystemText(input: RunCompactInput): string {
  return compactText(input).resolve("compact.summary_system", compactFocusFacts(input.focus))
}

function checkpointTextFromMessages(msgs: Message[]): string | undefined {
  const first = msgs[0]
  if (!first) return undefined
  if (typeof first.content === "string") return first.content
  const text = first.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
  return text.length > 0 ? text : undefined
}

function messageToReplacement(m: Message): {
  role: "user" | "assistant" | "system"
  content: string | ContentBlock[]
} {
  return {
    role: m.role,
    content: typeof m.content === "string" ? m.content : structuredClone(m.content),
  }
}

/** Tail-only rewrite: last N verbatim behind a checkpoint. No LLM call. */
function runTailCompact(
  input: RunCompactInput,
  messagesBefore: number,
  snapshot: Message[],
  contentLens: number[],
): CompactStats {
  const keepTail = input.keepTail ?? DEFAULT_KEEP_TAIL
  const candidate = buildTailCompactMessages(
    compactSideband(input),
    snapshot,
    keepTail,
    compactText(input),
  )
  const stats: CompactStats = {
    reason: input.reason,
    kind: "local",
    messagesBefore,
    messagesAfter: candidate.length,
  }
  return finish(
    input,
    stats,
    `compact: tail reason=${input.reason} keepTail=${keepTail} messages ${messagesBefore}->${stats.messagesAfter}`,
    candidate,
    snapshot,
    contentLens,
    "tail",
  )
}

/**
 * Fork stub: history is left untouched. Records a note via `appendNote`,
 * then throws `CompactModeUnsupportedError` so callers (TUI `/compact`)
 * report an error instead of a success checkmark for an unchanged history.
 * The host text tells the user how to branch.
 */
function runForkStub(input: RunCompactInput, messagesBefore: number): CompactStats {
  safeNote(
    input,
    `compact: fork reason=${input.reason} unsupported=fork messages ${messagesBefore}->${messagesBefore}`,
  )
  throw new CompactModeUnsupportedError("fork")
}

/** Local stub: checkpoint + tail, no LLM call. Offline-safe. */
function runLocalStub(
  input: RunCompactInput,
  messagesBefore: number,
  snapshot: Message[],
  contentLens: number[],
  remoteError?: CompactFailure,
  summaryError?: CompactFailure,
): CompactStats {
  const localMsgs = buildLocalCompactMessages(compactSideband(input), {
    previous: snapshot,
    keepTail: input.keepTail,
    focus: input.focus,
    text: compactText(input),
  })
  const stats: CompactStats = {
    reason: input.reason,
    kind: "local",
    messagesBefore,
    messagesAfter: localMsgs.length,
    ...(remoteError !== undefined ? { remoteError } : {}),
    ...(summaryError !== undefined ? { summaryError } : {}),
  }
  return finish(
    input,
    stats,
    `compact: local reason=${input.reason} messages ${messagesBefore}->${stats.messagesAfter}` +
      (remoteError !== undefined ? ` remoteError.${failureNote(remoteError)}` : "") +
      (summaryError !== undefined ? ` summaryError.${failureNote(summaryError)}` : ""),
    localMsgs,
    snapshot,
    contentLens,
    "local",
  )
}

/**
 * Local mode: blocking `await` LLM summary, then checkpoint + tail.
 * A summary request that fails, or gives no complete summary, throws with
 * history unchanged. With no request (a policy deny, or an unknown model) it
 * falls back to the stub checkpoint. `remoteError` is the cause when a remote
 * compaction came first.
 */
async function runLocalCompact(
  input: RunCompactInput,
  messagesBefore: number,
  snapshot: Message[],
  contentLens: number[],
  remoteError?: CompactFailure,
): Promise<CompactStats> {
  // No summary prompt (no provider for `compact.summary_system`): refuse
  // before the summary request. History unchanged (spec R-ERR-5, Q2).
  const summaryPrompt = summarySystemText(input)
  if (summaryPrompt === "") throw new CompactNoProviderError("local")
  let summary: LocalSummary | undefined
  try {
    summary = await runLocalSummary(input, summaryPrompt, snapshot)
  } catch (err) {
    // A cancelled compaction (N5) ends here: history unchanged, no stub.
    if (input.signal?.aborted) throw err
    if (isSendDenied(err) || err instanceof CompactSendPolicyError) {
      // Never send after a deny: stub checkpoint, no network call.
      const cause = isSendDenied(err) ? sendDeniedFailure(err) : requestFailure(err)
      safeNote(input, `compact: summary fallback=stub ${failureNote(cause)}`)
      return runLocalStub(input, messagesBefore, snapshot, contentLens, remoteError, cause)
    }
    try {
      emitOutputEnd("stream_end", input.pluginEvents)
    } catch {
      // Bus emit is best-effort telemetry.
    }
    const failed = finalSummaryError(err)
    const type = failed.upstreamType ?? "unknown"
    safeNote(input, `compact: summary failed category=${failed.category} type=${type} history kept`)
    throw failed
  }
  if (summary === undefined) {
    const cause: CompactFailure = { code: "unknown_model", model: input.model }
    safeNote(input, `compact: summary fallback=stub ${failureNote(cause)}`)
    return runLocalStub(input, messagesBefore, snapshot, contentLens, remoteError, cause)
  }
  const { text: summaryText, omittedMessages, missingChars } = summary
  const { transcriptPath } = input
  const cut = omittedMessages + missingChars > 0 ? { omittedMessages, missingChars } : undefined
  const localMsgs = buildLocalCompactMessages(compactSideband(input), {
    previous: snapshot,
    summaryText,
    keepTail: input.keepTail,
    focus: input.focus,
    text: compactText(input),
    ...(cut ? { cut, transcriptPath } : {}),
  })
  const stats: CompactStats = {
    reason: input.reason,
    kind: "local",
    messagesBefore,
    messagesAfter: localMsgs.length,
    ...(remoteError !== undefined ? { remoteError } : {}),
    summaryText,
    ...(cut ? { summaryCut: { ...cut, transcriptSaved: transcriptPath !== undefined } } : {}),
  }
  return finish(
    input,
    stats,
    `compact: local reason=${input.reason} messages ${messagesBefore}->${stats.messagesAfter} summaryChars=${summaryText.length}` +
      (cut ? ` omittedMessages=${omittedMessages} missingChars=${missingChars}` : ""),
    localMsgs,
    snapshot,
    contentLens,
    "local",
  )
}

/** Remote mode: try `adapter.compact`, fall back to the local summary, or the stub. */
async function runRemoteCompact(
  input: RunCompactInput,
  messagesBefore: number,
  snapshot: Message[],
  contentLens: number[],
): Promise<CompactStats> {
  let result: CompactResult | null = null
  let remoteError: CompactFailure | undefined

  try {
    result = await tryRemoteCompact(input)
    if (!result) {
      // Adapter missing / model not registered — not a hard throw, but
      // still record why we fell back so `/compact` is not a silent
      // "local" mystery on plan-auth sessions.
      remoteError = { code: "remote_unavailable" }
      safeNote(input, `compact: remote fallback=local ${failureNote(remoteError)}`)
    } else if (result.replacementMessages.every((m) => m.content.trim() === "")) {
      // An answer with no usable item never replaces the history.
      remoteError = { code: "empty_summary" }
      safeNote(input, `compact: remote fallback=local ${failureNote(remoteError)}`)
      result = null
    }
  } catch (err) {
    // A cancelled compaction (N5) ends here: history unchanged, no stub.
    if (input.signal?.aborted) throw err
    if (isSendDenied(err) || err instanceof CompactSendPolicyError) {
      // Never send after a deny: stub checkpoint, no local summary call.
      remoteError = isSendDenied(err) ? sendDeniedFailure(err) : requestFailure(err)
      safeNote(input, `compact: remote fallback=stub ${failureNote(remoteError)}`)
      return runLocalStub(input, messagesBefore, snapshot, contentLens, remoteError)
    }
    // Remote failed: fall through to local. Surface via note for ops.
    remoteError = requestFailure(err)
    safeNote(input, `compact: remote fallback=local ${failureNote(remoteError)}`)
    result = null
  }

  if (!result) {
    // Only a full context loses messages with no summary: the summary request
    // can be too large also, and `context_cut_no_summary` tells the user.
    return input.reason === "exceeded"
      ? runLocalStub(input, messagesBefore, snapshot, contentLens, remoteError)
      : runLocalCompact(input, messagesBefore, snapshot, contentLens, remoteError)
  }
  const next = buildReplacementHistory(result.replacementMessages)
  const stats: CompactStats = {
    reason: input.reason,
    kind: result.kind,
    messagesBefore,
    messagesAfter: next.length,
    summaryText:
      result.replacementMessages
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n")
        .trim() || undefined,
  }
  return finish(
    input,
    stats,
    `compact: ${stats.kind} reason=${input.reason} messages ${messagesBefore}->${stats.messagesAfter}`,
    next,
    snapshot,
    contentLens,
  )
}

/** The network client for a compact request, stamped with the caller's diagnostics. */
function compactNetworkClient(input: RunCompactInput): NetworkClient {
  const client = input.networkClient ?? defaultNetworkClient
  return input.diagnostics ? withRequestDiagnostics(client, input.diagnostics) : client
}

/** The summary of the model, and what its request did not have. */
type LocalSummary = Pick<SummaryInput, "text" | "omittedMessages" | "missingChars">

/**
 * The summary input for the messages of the send hook. What is lost is counted
 * over `history`, the messages before the hook: a message that the hook removed
 * is lost when the kept tail does not have it, and a message that the hook added
 * is not. Throws when there is no text to summarize.
 */
function summaryInput(sent: Message[], history: Message[], keepTail?: number): SummaryInput {
  const kept = new Set(sliceTail(history, keepTail ?? DEFAULT_KEEP_TAIL))
  const input = flattenHistoryForSummary(sent, undefined, { history, kept })
  if (!input.hasText) throw emptySummaryInputError()
  return input
}

/**
 * Blocking single-shot summary call over the same model/provider auth as
 * the live send path. Resolves with the trimmed summary text and what the
 * request did not have, or `undefined` when the model is unknown. Rejects on
 * transport / stream errors, and with an incomplete-summary error when there is
 * no text to summarize or the model gave no complete summary.
 */
async function runLocalSummary(
  input: RunCompactInput,
  summaryPrompt: string,
  snapshot: Message[],
): Promise<LocalSummary | undefined> {
  const apiModel = normalizeModelForAPI(input.model)
  const entry = input.providerId
    ? (findModelForProvider(apiModel, input.providerId) ?? findModel(apiModel))
    : findModel(apiModel)
  if (!entry) return undefined
  // The resolved (provider, model) entry's estimator, for live progress only.
  const estimateTokens = entry.estimateTokens

  const providerAuth = resolveCompactProviderAuth(input, entry.providerId, entry.id)
  const ctx: RunContext = {
    auth: providerAuth,
    sessionId: "compact-local",
    networkClient: compactNetworkClient(input),
    sideband: compactSideband(input),
  }
  // MUST go through the provider's resolveSystemPrompt so Anthropic OAuth
  // plan auth gets billing + Claude Code identity preamble. A bare compaction
  // prompt alone returns a fake HTTP 429 rate_limit_error (Janice 4dce3e26).
  const system = buildCompactSummarySystem(entry, providerAuth, input, summaryPrompt)

  // message.willSend ONCE, before the retry loop. The listener sees the same
  // shape as a live send: the legacy history (tool_use / tool_result blocks
  // intact) plus the summary system. The flat summary text is built from the
  // listener's payload, so a redaction inside a tool block reaches the wire.
  // The loop (incl. the 401 token swap) reuses this request. Throws on deny.
  const sent = await decideSendPolicy(
    { messages: snapshot, system, modelId: entry.id, providerId: entry.providerId },
    input.lifecycle,
  )
  const source = summaryInput(sent.messages, snapshot, input.keepTail)
  const req: CanonicalRequest = {
    modelId: entry.id,
    providerId: entry.providerId,
    messages: [{ role: "user", content: [{ type: "text", text: source.text }] }],
    stream: true,
    // Marks the call for providers' request-class hints (no feature change).
    purpose: "compaction",
    ...(sent.system ? { system: sent.system } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  }

  const sleep = input.sleep ?? abortableSleep
  // S28: the caller's port, never a module plugin bus.
  const pluginEventsSink: PluginEventsPort = input.pluginEvents ?? NOOP_PLUGIN_EVENTS
  /** Retries of a summary with a bad end. */
  let incompleteRetries = 0
  /** `message.didSend` goes out one time, also when a reply was not complete. */
  let didSend = false
  /** Real transient failures, for the {@link COMPACT_MAX_SUMMARY_FAILURES} cap. */
  let failures = 0
  const maxFailures = input.maxSummaryFailures ?? COMPACT_MAX_SUMMARY_FAILURES
  const maxIncomplete = Math.min(COMPACT_MAX_INCOMPLETE_RETRIES, maxFailures - 1)
  const authRecovery: CompactAuthRecovery = { triedPeerToken: false, triedRefresh: false }
  for (let attempt = 1; ; attempt++) {
    // A user abort (the job signal) stops the loop with history unchanged.
    input.signal?.throwIfAborted()
    try {
      await input.onSummaryAttempt?.(attempt)
    } catch {
      // UX-only
    }
    let attemptText = ""
    const end = newSummaryEnd()
    try {
      for await (const ev of run(req, {
        context: ctx,
        ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
      })) {
        readSummaryEnd(end, ev)
        if (ev.type === "text_delta") {
          attemptText += ev.text
          // Token progress comes only from the model's estimator. With no
          // estimator, there is no token count (core has no chars ratio).
          const deltaTokens = estimateTokens ? estimateTokens(ev.text) : 0
          if (deltaTokens > 0) {
            try {
              input.onProgress?.({ deltaTokens })
            } catch {
              // UX-only sink: never fail compact.
            }
          }
          try {
            input.writeStream?.(ev.text)
          } catch {
            // UX-only sink: never fail compact.
          }
          if (deltaTokens > 0) {
            try {
              pluginEventsSink.emit(LLM_OUTPUT_DELTA, { deltaTokens })
            } catch {
              // Bus emit is best-effort telemetry.
            }
          }
        } else if (ev.type === "stream_error") {
          throw summaryStreamError(ev)
        }
      }
      try {
        emitOutputEnd("stream_end", pluginEventsSink)
      } catch {
        // Bus emit is best-effort telemetry.
      }
      if (!didSend) {
        didSend = true
        await notifyDidSend(input.lifecycle, sent)
      }
      assertCompleteSummary(end, attemptText)
      return { ...source, text: attemptText.trim() }
    } catch (err) {
      // An abort is never retried, also when the adapter reports it as transient.
      input.signal?.throwIfAborted()

      // The reply came, but it is not a complete summary. Few retries, and none
      // when the same request gives the same end.
      if (isIncompleteSummary(err)) {
        const retry = err.retryable ? classifyError(err) : undefined
        if (!retry || ++incompleteRetries > maxIncomplete) throw err
        await sleep(retryDelayMs(retry, attempt).delayMs, input.signal)
        continue
      }

      // Expired OAuth access token (HTTP 401, pre-stream). See
      // `recoverCompactAuth401` for why compact needs its own recovery.
      if (
        await recoverCompactAuth401(
          err,
          ctx.auth,
          authRecovery,
          entry.providerId,
          input.credentialName,
          input.signal,
        )
      ) {
        continue
      }

      // Transient failure (pre-stream HTTP 429 / 5xx / connect blip, or a
      // retryable mid-stream `stream_error`). Same class and curves as the
      // agent loop. After `maxFailures` of them the error
      // propagates, and the caller keeps the history: a part of a summary
      // never becomes the checkpoint.
      // (The fake plan-auth 429 that once hung `/compact` came from a missing
      // system preamble, fixed in `buildCompactSummarySystem`.)
      const now = input.now ?? Date.now
      const failure = classifyError(err, now())
      // A quota wait (M1): wait until the reset, then send again. The history
      // stays, and the wait does not count toward the failure cap.
      const resetAt = compactQuotaResetAt(failure, now())
      if (failure && resetAt !== undefined) {
        const deps = { now, sleep, note: (t: string) => safeNote(input, t) }
        await waitForCompactQuota(resetAt, failure.cause, {
          ...deps,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
          ...(input.onWaitStatus ? { onStatus: input.onWaitStatus } : {}),
        })
        continue
      }
      // A quota error with no future reset is retried like a transient one.
      if (failure?.errorClass === "transient" || failure?.recovery === "wait_for_quota") {
        if (++failures >= maxFailures) throw err
        await sleep(retryDelayMs(failure, attempt).delayMs, input.signal)
        continue
      }
      throw err
    }
  }
}

/**
 * Build the local-summary `system` blocks the same way live turns do: ask the
 * active provider plugin's `resolveSystemPrompt` so OAuth/plan Anthropic gets
 * billing + Claude Code identity before the compaction instructions. Without
 * that preamble, Anthropic answers a fake `rate_limit_error` 429.
 */
function buildCompactSummarySystem(
  entry: { id: string; providerId: string },
  providerAuth: ProviderAuth,
  input: Pick<RunCompactInput, "systemPromptBase" | "systemPromptOverrides">,
  bodyText: string,
): CanonicalRequest["system"] {
  // No summary text (remote path only; local refuses first): no body block.
  const body = bodyText === "" ? [] : [{ type: "text" as const, text: bodyText }]
  const plugin = findProviderPlugin(entry.providerId)
  if (plugin?.resolveSystemPrompt) {
    // Same identity as live turns (system-prompt.ts resolveSystemPromptForModel):
    // the caller's holder, else the process holder, then the identity
    // override. No base identity: no identity block (M8).
    const holder = input.systemPromptBase ?? getSystemPromptBase()
    const identityCtx = { authKind: providerAuth.kind, modelId: entry.id }
    const base = (holder === undefined ? undefined : resolveBaseIdentity(holder, identityCtx)) ?? ""
    const identity = applyPromptPartOverride(base, input.systemPromptOverrides?.identity) ?? base
    const blocks = plugin
      .resolveSystemPrompt({
        identity,
        body,
        authKind: providerAuth.kind,
        modelId: entry.id,
      })
      .filter((b) => typeof b.text !== "string" || b.text.length > 0)
    return blocks.length > 0 ? blocks : undefined
  }
  // An empty array is truthy and would still be sent: send no system.
  return body.length > 0 ? body : undefined
}

/**
 * Resolve ProviderAuth for compact the same way the live send path does:
 * prefer the stored provider credential (preserves plan-auth `baseUrl`
 * + plan headers). Fall back to the agent session's AuthResult only when
 * store lookup is unavailable.
 */
function resolveCompactProviderAuth(
  input: RunCompactInput,
  providerId: string,
  modelId: string,
): ProviderAuth {
  try {
    return resolveStoredProviderAuth(providerId, modelId, input.credentialName)
  } catch {
    // No stored credential / plugins not booted (unit tests): use session auth.
    return authResultToProviderAuth(input.auth)
  }
}

async function tryRemoteCompact(input: RunCompactInput): Promise<CompactResult | null> {
  const apiModel = normalizeModelForAPI(input.model)
  const entry = input.providerId
    ? (findModelForProvider(apiModel, input.providerId) ?? findModel(apiModel))
    : findModel(apiModel)
  if (!entry) return null

  let adapter: ProviderAdapter
  try {
    adapter = resolveProvider(entry.providerId)
  } catch {
    return null
  }
  if (typeof adapter.compact !== "function") return null

  const providerAuth = resolveCompactProviderAuth(input, entry.providerId, entry.id)
  const ctx: RunContext = {
    auth: providerAuth,
    sessionId: "compact",
    networkClient: compactNetworkClient(input),
    sideband: compactSideband(input),
  }

  // Build a minimal canonical request from the live history for the
  // provider's compact encoder. System prefix is omitted: the compact
  // endpoint uses instructions separately when the provider wants them.
  // Same provider preamble as local summary / live turns (billing + identity
  // on Anthropic OAuth). Remote adapters that ignore `system` are unaffected.
  const system = buildCompactSummarySystem(entry, providerAuth, input, summarySystemText(input))

  // message.willSend ONCE, before the 401 loop (same rule as local summary).
  // The listener sees a copy of the live history. Throws on deny.
  const sent = await decideSendPolicy(
    { messages: input.messages, system, modelId: entry.id, providerId: entry.providerId },
    input.lifecycle,
  )
  const req: CanonicalRequest = {
    modelId: entry.id,
    providerId: entry.providerId,
    messages: sent.messages.map((m) => legacyMessageToMinimalCanonical(m)),
    stream: false,
    purpose: "compaction",
    ...(sent.system ? { system: sent.system } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  }

  const authRecovery: CompactAuthRecovery = { triedPeerToken: false, triedRefresh: false }
  for (;;) {
    try {
      const result = await adapter.compact({ req }, entry, ctx)
      await notifyDidSend(input.lifecycle, sent)
      return result
    } catch (err) {
      if (
        await recoverCompactAuth401(
          err,
          ctx.auth,
          authRecovery,
          entry.providerId,
          input.credentialName,
          input.signal,
        )
      ) {
        continue
      }
      throw err
    }
  }
}

/** True when `err` is a `message.willSend` deny (a send policy deny). */
function isSendDenied(err: unknown): err is LifecycleDeniedError {
  return err instanceof LifecycleDeniedError && err.hook === "message.willSend"
}

/** The `send_denied` facts of a deny: the plugin reason, absent when blank. */
function sendDeniedFailure(err: LifecycleDeniedError): CompactFailure {
  const reason = err.reason?.trim()
  return reason ? { code: "send_denied", reason } : { code: "send_denied" }
}

/**
 * The `request_failed` facts of a thrown error: the JSON of a CoreError, else
 * the message of a foreign error (absent when empty). The code is set in
 * every case, so the fallback never depends on the text.
 */
function requestFailure(err: unknown): CompactFailure {
  if (err instanceof CoreError) return { code: "request_failed", error: err.toJSON() }
  const detail = err instanceof Error ? err.message : String(err)
  return detail === "" ? { code: "request_failed" } : { code: "request_failed", detail }
}

/**
 * The session-note form of a {@link CompactFailure}: `code=<code>` and the
 * facts as `key=<JSON value>`. A log line, not user text. The deny reason is
 * the plugin text only (never payload values).
 */
function failureNote(f: CompactFailure): string {
  let note = `code=${f.code}`
  if (f.reason !== undefined) note += ` reason=${JSON.stringify(f.reason)}`
  if (f.model !== undefined) note += ` model=${JSON.stringify(f.model)}`
  if (f.error !== undefined) note += ` error=${JSON.stringify(f.error)}`
  if (f.detail !== undefined) note += ` detail=${JSON.stringify(f.detail)}`
  return note
}

/**
 * The typed error of a summary `stream_error` event (row c8). `retryable`
 * is the flag the retry classifier reads. `status: 401` is set when the
 * cause is a 401 by `is401` (typed status or AuthError) or its message
 * names HTTP 401 (the old test), so the auth recovery runs as before. The cause is kept, so the
 * transient-network test still reads the cause chain.
 */
function summaryStreamError(ev: {
  retryable: boolean
  category?: string
  upstreamType?: string
  cause?: unknown
}): CompactSummaryStreamError {
  const detail =
    ev.cause instanceof Error ? ev.cause.message : ev.cause !== undefined ? String(ev.cause) : ""
  return new CompactSummaryStreamError(
    {
      retryable: ev.retryable,
      ...(ev.category !== undefined ? { category: ev.category } : {}),
      ...(ev.upstreamType !== undefined ? { upstreamType: ev.upstreamType } : {}),
      ...(detail !== "" ? { detail } : {}),
      ...(is401(ev.cause) || /\b401\b/.test(detail) ? { status: 401 as const } : {}),
    },
    ev.cause !== undefined ? { cause: ev.cause } : undefined,
  )
}

/** Per-call 401 recovery state for the compact paths. */
interface CompactAuthRecovery {
  triedPeerToken: boolean
  triedRefresh: boolean
}

/**
 * Recover one compact request from an expired OAuth access token (HTTP 401).
 *
 * Live turns recover through `withAuthRefresh` in the canonical send onion.
 * Both compact paths (local summary and remote `adapter.compact`) call the
 * provider directly, so they need the same policy here. Without it, a
 * `/compact` that is the FIRST request after the access token expired
 * (typical right after `--resume`) failed with "OAuth access token has
 * expired" while a new session with the same credential worked.
 *
 * Policy (same as `withAuthRefresh`): adopt a token a peer process already
 * rotated into the store, else do one network refresh. Mutates `auth.token`.
 * An abort of `signal` ends the wait for the refresh, not the refresh.
 *
 * @returns `true` when the caller should retry with the updated token.
 */
async function recoverCompactAuth401(
  err: unknown,
  auth: ProviderAuth,
  state: CompactAuthRecovery,
  providerId: string,
  credentialName: string | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!is401(err) || auth.kind !== "oauth" || !auth.refresh) return false
  if (!state.triedPeerToken) {
    state.triedPeerToken = true
    const peer = providerPeerToken(providerId, undefined, credentialName)
    if (peer && peer !== auth.token) {
      auth.token = peer
      return true
    }
  }
  if (!state.triedRefresh) {
    state.triedRefresh = true
    const next = await refreshUntilAborted(auth.refresh, signal)
    auth.token = next.token
    return true
  }
  return false
}

/**
 * Minimal legacy Message → CanonicalMessage without pulling the full
 * message-codec block matrix (images and documents are skipped).
 * Good enough for compact: the endpoint mostly needs text + tool pairs.
 * It never sends thinking: `thinking` and `redacted_thinking` blocks are
 * dropped, and a message that had only thinking becomes one
 * THINKING_OMITTED_TEXT block.
 */
function legacyMessageToMinimalCanonical(m: Message): CanonicalRequest["messages"][number] {
  if (typeof m.content === "string") {
    return { role: m.role, content: [{ type: "text", text: m.content }] }
  }
  const content: CanonicalRequest["messages"][number]["content"] = []
  let droppedThinking = false
  for (const b of m.content) {
    switch (b.type) {
      case "text":
        content.push({ type: "text", text: b.text })
        break
      case "tool_use":
        content.push({
          type: "tool_use",
          id: b.id,
          name: b.name,
          input: b.input,
        })
        break
      case "tool_result": {
        const text =
          typeof b.content === "string"
            ? b.content
            : b.content
                .map((c) => (c.type === "text" ? c.text : ""))
                .filter(Boolean)
                .join("\n")
        content.push({
          type: "tool_result",
          toolUseId: b.tool_use_id,
          content: [{ type: "text", text: errorResultText(text, b.is_error) }],
          ...(b.is_error !== undefined ? { isError: b.is_error } : {}),
        })
        break
      }
      case "thinking":
      case "redacted_thinking":
        droppedThinking = true
        break
      default:
        // image / document: skip for compact body
        break
    }
  }
  if (content.length === 0) {
    content.push({ type: "text", text: droppedThinking ? THINKING_OMITTED_TEXT : "" })
  }
  return { role: m.role, content }
}
