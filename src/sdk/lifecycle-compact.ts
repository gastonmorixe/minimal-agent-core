/**
 * Compact-with-lifecycle helper for AgentCore.
 *
 * @module sdk/lifecycle-compact
 */

import type { CompactReason, CompactRequestOpts, CompactStats } from "../agent/context-compact.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import { CompactSummaryStreamError } from "../errors/compact.ts"
import type { Message } from "../llm/messages.ts"
import type { NetworkClient } from "../network/index.ts"

import { compactOptsArgs } from "./agent-core-helpers.ts"
import type { AgentEvent } from "./events.ts"
import { compactSessionFacts } from "./host-facts.ts"
import { deniedError, type HookContextEntry, isDenied, type LifecyclePort } from "./lifecycle.ts"
import type { AgentCoreConfig, SessionPersistence, SyntheticTextResolverLike } from "./ports.ts"

export interface CompactWithLifecycleInput {
  messages: Message[]
  model: string
  providerId?: string
  auth: AuthResult
  credentialName?: string
  networkClient?: NetworkClient
  /** The core's diagnostics handle (S20), forwarded to the compact requests. */
  diagnostics?: Diagnostics
  /** The core's live-output telemetry port (S28), forwarded to the summary stream. */
  pluginEvents?: import("../bus/plugin-events-port.ts").PluginEventsPort
  lifecycle: LifecyclePort
  /** The live turn's system prompt overrides, for the summary identity. */
  systemPromptOverrides?: import("../llm/system-prompt-overrides.ts").SystemPromptOverrides
  reason?: CompactReason
  preferRemote?: boolean
  /** Explicit engine. Overrides the `preferRemote` default mapping. */
  mode?: CompactRequestOpts["mode"]
  /** Trailing messages kept verbatim (default 6). Must be \>= 0. */
  keepTail?: number
  /** Hint passed to the summarizer, kept verbatim in the checkpoint. */
  focus?: string
  /**
   * Session id for the `compact.willRun` payload. The SDK may not import
   * the session module, so the caller supplies it.
   */
  sid?: string
  /** Active agent mode id for the `compact.willRun` payload. The caller supplies it. */
  agentMode?: string
  /** Working directory for the `session.willStart` payload after a compaction. */
  cwd?: string
  /**
   * Receives the `session.willStart` (source `compact`) listener context
   * after a compaction succeeds. The caller puts it into session context.
   */
  onSessionContext?: (lines: HookContextEntry[]) => void
  /** The core's synthetic text resolver (G3), forwarded to `runCompact` (15d.3a). */
  text?: SyntheticTextResolverLike
  /** The core's sideband API: renders the checkpoint tag (design step 7). */
  sideband?: import("../sideband/types.ts").SidebandApi
  /**
   * The compact job signal (only a user abort fires it, `compact-job.ts`).
   * Stops the summary calls and the retry backoff with history unchanged.
   */
  signal?: AbortSignal
  onProgress?: CompactRequestOpts["onProgress"]
  writeStream?: CompactRequestOpts["writeStream"]
  onSummaryAttempt?: CompactRequestOpts["onSummaryAttempt"]
  /** See `RunCompactInput.maxSummaryFailures`. */
  maxSummaryFailures?: number
  /** Gets the status of a quota wait and its heartbeats (SPEC-FLEET-8). */
  onWaitStatus?: (fields: import("../bus/status-port.ts").StatusFields) => void
  /** The transcript file of the session, for the checkpoint. Absent: no file. */
  transcriptPath?: string
  appendNote?: (text: string) => void
  appendCompact?: (rec: {
    reason: CompactReason
    compactKind: "remote" | "local"
    messagesBefore: number
    messagesAfter: number
    replacementMessages: Array<{
      role: "user" | "assistant" | "system"
      content: string | import("../llm/messages.ts").ContentBlock[]
    }>
    meta?: Omit<import("../../plugin-api/src/types/compaction.ts").CompactMeta, "at">
  }) => void
}

/** The public side of the core that a compaction reads. */
export interface CompactCore {
  readonly messages: Message[]
  readonly turnInput?: { reconcile(messages: readonly Message[]): void }
  readonly diagnostics: Diagnostics
  readonly syntheticText: NonNullable<AgentCoreConfig["syntheticTextResolver"]>
  readonly sideband: NonNullable<AgentCoreConfig["sideband"]>
  /** Read again at each append: a host can replace it while the job runs. */
  readonly sessionPersistence: SessionPersistence | null
  getModel(): string
  getProviderId(): string | undefined
  getCredentialName(): string | undefined
  addSessionContext(lines: readonly HookContextEntry[]): void
}

/** The private values of the core that one compact job needs. */
export interface CompactCoreValues {
  readonly auth: AuthResult
  readonly networkClient: NetworkClient | undefined
  readonly lifecycle: LifecyclePort
  readonly systemPromptOverrides: CompactWithLifecycleInput["systemPromptOverrides"]
  readonly sessionFacts: AgentCoreConfig["sessionFacts"]
  readonly agentMode: string | null | undefined
  readonly pluginEvents: CompactWithLifecycleInput["pluginEvents"]
  /** The compact job signal, the only abort of the job. */
  readonly signal: AbortSignal
  /** Sends the `status` events of a quota wait, and the compaction notices. */
  readonly emit: (event: AgentEvent) => void
}

/** The first pause of queued summaries after one failed. It doubles each time. */
export const QUEUED_SUMMARY_PAUSE_MS = 5 * 60_000
/** The longest pause of queued summaries. */
export const MAX_QUEUED_SUMMARY_PAUSE_MS = 60 * 60_000

/** The failed queued summaries of one core since its last summary or manual compaction. */
interface QueuedFailure {
  count: number
  until: number
  error: CompactSummaryStreamError
}

const queuedFailures = new WeakMap<CompactCore, QueuedFailure>()

/** Count a failed queued summary. Only the first one of a row gives a notice. */
function noteQueuedFailure(
  core: CompactCore,
  error: CompactSummaryStreamError,
  emit: CompactCoreValues["emit"],
): void {
  const count = (queuedFailures.get(core)?.count ?? 0) + 1
  const pause = Math.min(MAX_QUEUED_SUMMARY_PAUSE_MS, QUEUED_SUMMARY_PAUSE_MS * 2 ** (count - 1))
  queuedFailures.set(core, { count, until: Date.now() + pause, error })
  if (count > 1) return
  const { category = "request_failed", upstreamType: type = null } = error
  emit({ type: "notice", notice: { kind: "compaction_failed", severity: "warn", category, type } })
}

/**
 * Compact the history of a core: map the core and the caller options to one
 * {@link compactWithLifecycle} call. Kept out of `agent-core.ts` for its
 * max-lines budget.
 *
 * It also sends the compaction notices: `context_cut_no_summary` after an
 * overflow that removed messages with no summary, and for a queued request
 * `compaction_failed` and `summary_input_cut`. Each other caller reads
 * `summaryCut` in the stats: no user sees an event outside a run. A queued
 * summary that failed makes the next ones pause, and each of them gets one try.
 *
 * @param core - The core. Its history is replaced in place on success.
 * @param opts - The caller options. `opts.signal` is ignored.
 * @param values - The private values of the core and the job signal.
 * @returns The stats of the compaction.
 */
export async function compactCoreHistory(
  core: CompactCore,
  opts: CompactRequestOpts | undefined,
  values: CompactCoreValues,
): Promise<CompactStats> {
  const credentialName = core.getCredentialName()
  const { systemPromptOverrides, emit } = values
  const facts = compactSessionFacts(values.sessionFacts, values.agentMode, (l) =>
    core.addSessionContext(l),
  )
  const queuedSummary = opts?.queued === true && opts.mode !== "tail" && opts.mode !== "fork"
  const transcriptPath = core.sessionPersistence?.transcriptPath
  // The user asked: this compaction and the next queued one have all their tries.
  if (!opts?.queued && (opts?.reason ?? "manual") === "manual") queuedFailures.delete(core)
  const failed = queuedSummary ? queuedFailures.get(core) : undefined
  if (failed && Date.now() < failed.until) throw failed.error
  const stats = await compactWithLifecycle({
    messages: core.messages,
    model: core.getModel(),
    providerId: core.getProviderId(),
    auth: values.auth,
    ...(credentialName ? { credentialName } : {}),
    networkClient: values.networkClient,
    diagnostics: core.diagnostics,
    lifecycle: values.lifecycle,
    // The live turn passes no holder (process holder) and these overrides.
    ...(systemPromptOverrides ? { systemPromptOverrides } : {}),
    ...facts,
    ...compactOptsArgs(opts, values.pluginEvents, core.syntheticText, core.sideband),
    signal: values.signal,
    ...(failed ? { maxSummaryFailures: 1 } : {}),
    onWaitStatus: (fields) => emit({ type: "status", ...fields }),
    ...(transcriptPath ? { transcriptPath } : {}),
    appendNote: (text) => core.sessionPersistence?.appendNote(text),
    appendCompact: (rec) => core.sessionPersistence?.appendCompact?.(rec),
  }).catch((error: unknown) => {
    if (queuedSummary && error instanceof CompactSummaryStreamError) {
      noteQueuedFailure(core, error, emit)
    }
    throw error
  })
  core.turnInput?.reconcile(core.messages)
  // With no summary (a tail, a stub) the pause ends, but not the limit of one try.
  // A remote summary also sets `summaryText`.
  const old = !stats.summaryText && queuedFailures.get(core)
  if (old) queuedFailures.set(core, { ...old, count: 0, until: 0 })
  else queuedFailures.delete(core)
  const transcriptSaved = core.sessionPersistence !== null
  const file = transcriptSaved && facts.sid ? { sessionId: facts.sid } : {}
  if (stats.summaryCut) {
    stats.summaryCut = { ...stats.summaryCut, transcriptSaved, ...file }
    const notice = { kind: "summary_input_cut", severity: "warn", ...stats.summaryCut } as const
    if (queuedSummary) emit({ type: "notice", notice })
  }
  // The first message is the checkpoint.
  const keptMessages = stats.messagesAfter - 1
  const cut = stats.kind === "local" && !stats.summaryText && stats.messagesBefore > keptMessages
  if (opts?.reason === "exceeded" && opts.mode !== "tail" && cut) {
    const kind = "context_cut_no_summary"
    const notice = { kind, severity: "warn", keptMessages, transcriptSaved, ...file } as const
    emit({ type: "notice", notice })
  }
  return stats
}

/** Run beforeCompact → runCompact → afterCompact. Throws a `LifecycleDeniedError` on deny. */
export async function compactWithLifecycle(
  input: CompactWithLifecycleInput,
): Promise<CompactStats> {
  const reason = input.reason ?? "manual"
  if (input.lifecycle.beforeCompact) {
    // Extra opts ride along as data for policy hooks; the payload type
    // stays CompactWillRunPayload so legacy hooks keep working.
    const willPayload = {
      reason,
      preferRemote: input.preferRemote,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.keepTail !== undefined ? { keepTail: input.keepTail } : {}),
      ...(input.focus ? { focus: input.focus } : {}),
      messagesBefore: input.messages.length,
      ...(input.sid !== undefined ? { sid: input.sid } : {}),
      ...(input.agentMode !== undefined ? { agentMode: input.agentMode } : {}),
    }
    // A hook that throws fails open (C6): a hook bug must not kill the job.
    // A deny is a policy decision and still stops the compaction.
    let will: Awaited<ReturnType<typeof input.lifecycle.beforeCompact>> | undefined
    try {
      will = await input.lifecycle.beforeCompact(willPayload)
    } catch (error) {
      input.diagnostics?.warn("compact.will_run_failed", "", {
        errorName: error instanceof Error ? error.name : typeof error,
      })
    }
    // The action decides, never the reason text: a deny with no reason
    // still throws.
    if (will && isDenied(will)) throw deniedError("compact.willRun", will)
  }
  // A user abort (the job signal) while the hook ran: stop before any work.
  input.signal?.throwIfAborted()
  const { runCompact } = await import("../agent/run-compact.ts")
  const stats = await runCompact({
    messages: input.messages,
    model: input.model,
    providerId: input.providerId,
    auth: input.auth,
    ...(input.credentialName ? { credentialName: input.credentialName } : {}),
    networkClient: input.networkClient,
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
    ...(input.pluginEvents ? { pluginEvents: input.pluginEvents } : {}),
    reason,
    preferRemote: input.preferRemote,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.keepTail !== undefined ? { keepTail: input.keepTail } : {}),
    ...(input.focus ? { focus: input.focus } : {}),
    ...(input.systemPromptOverrides ? { systemPromptOverrides: input.systemPromptOverrides } : {}),
    ...(input.text ? { text: input.text } : {}),
    ...(input.sideband ? { sideband: input.sideband } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    ...(input.writeStream ? { writeStream: input.writeStream } : {}),
    ...(input.onSummaryAttempt ? { onSummaryAttempt: input.onSummaryAttempt } : {}),
    ...(input.maxSummaryFailures ? { maxSummaryFailures: input.maxSummaryFailures } : {}),
    ...(input.onWaitStatus ? { onWaitStatus: input.onWaitStatus } : {}),
    ...(input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}),
    appendNote: input.appendNote,
    appendCompact: input.appendCompact,
    // Item 8: compact requests pass message.willSend like agent sends.
    lifecycle: input.lifecycle,
  })
  try {
    await input.lifecycle.afterCompact?.({
      reason: stats.reason,
      messagesBefore: stats.messagesBefore,
      messagesAfter: stats.messagesAfter,
      compactKind: stats.kind,
    })
  } catch {
    // afterCompact is host UX. Persist + memory already committed.
  }
  await announceCompactSession(input)
  return stats
}

/**
 * A compaction starts a new context: emit `session.willStart` with source
 * `compact`, and hand its context to the caller. A failure never fails the
 * compaction, which already committed.
 */
async function announceCompactSession(input: CompactWithLifecycleInput): Promise<void> {
  if (!input.lifecycle.sessionWillStart) return
  try {
    const started = await input.lifecycle.sessionWillStart({
      source: "compact",
      sid: input.sid ?? "",
      cwd: input.cwd ?? "",
      model: input.model,
    })
    const lines = started.additionalContext ?? []
    if (lines.length > 0) input.onSessionContext?.(lines)
  } catch {
    // session.willStart is advisory. The compaction already committed.
  }
}
