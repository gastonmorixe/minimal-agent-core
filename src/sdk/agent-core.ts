/**
 * AgentCore: port-injected agentic loop for the minimal-agent SDK.
 *
 * Extracted from `src/agent.ts` with all CLI/TUI/plugin dependencies
 * replaced by port interfaces from `src/sdk/ports.ts`. The core depends
 * only on structural interfaces; hosts (CLI, SDK, test harness) inject
 * concrete implementations at construction.
 *
 * Design principles (from software-best-design-patterns):
 *   - Dependency Inversion (DIP): core depends on ports, not concretions.
 *   - Functional core, imperative shell: pure logic inside, I/O at edges.
 *   - Single Responsibility: one reason to change (the agentic loop).
 *
 * @module sdk/agent-core
 */

import { DELTA_COMPATIBLE_SURFACE_ID } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { CompactRequestOpts, CompactStats } from "../agent/context-compact.ts"
import { repairOrphanedToolUse as repairOrphanedToolUseImpl } from "../agent/history-repair.ts"
import { detectStopNotice, type TurnNotice } from "../agent/turn-notice.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { PluginEventsPort } from "../bus/plugin-events-port.ts"
import type { StatusPort } from "../bus/status-port.ts"
import { type CacheTtl, DEFAULT_CACHE_TTL } from "../cache/cache-ttl.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import { fatalErrorFields } from "../llm/error-hint.ts"
import { makeStripMedia } from "../llm/media-reject.ts"
import type { ContentBlock, Message, ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"
import type { SystemPromptOverrides } from "../llm/system-prompt-overrides.ts"
import { noteRetryRecovered } from "../llm/transport/retry.ts"
import {
  type ClassifiedError,
  classifyError,
  type RecoveryAction,
  type RetryPolicyOptions,
  SYSTEM_CLOCK,
} from "../llm/transport/retry-policy.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { ImageGuard } from "../media/image-guard.ts"

import {
  adoptModel,
  buildTurnSystemPrompt,
  coreTextOf,
  EMPTY_RESPONSE,
  type NoticeEmitter,
  resolveEffortChange,
  withDefaultStatusPort,
} from "./agent-core-helpers.ts"
import {
  advertisedToolSchemas,
  appendInitialUserTurn,
  buildRoundUserContent,
  dropTruncatedCalls,
  type RoundUserContentDeps,
  recordModelResponse,
  responseRecordDeps,
} from "./agent-core-round.ts"
import {
  decideAttemptError,
  repeatBreakerStop,
  resetAttemptErrors,
  startRunTools,
  toolBatchGate,
} from "./agent-core-runaway.ts"
import * as cachePolicy from "./cache-send-policy.ts"
import { CompactJob } from "./compact-job.ts"
import {
  cappedNotice,
  continuingNotice,
  EmptyReplyGuard,
  noteContinuationStop,
  planContinuation,
  recordPlaceholder,
  requireNotRunText,
} from "./continuation.ts"
import {
  type ControlActionEntry,
  type ControlAuditor,
  type ControlByOpts,
  controlAuditorOf,
  type SwitchTargetOpts,
} from "./control-audit.ts"
import { drainPendingCompact } from "./drain-pending-compact.ts"
import { eventKindFilter } from "./event-filter.ts"
import type { AgentEvent, EventSink } from "./events.ts"
import type { HookContextEntry } from "./hook-context.ts"
import { toolExecContext } from "./host-facts.ts"
import { type HostPorts, runPorts } from "./host-ports.ts"
import { type IdleHeartbeat, startRunHeartbeat } from "./idle-heartbeat.ts"
import { type LifecyclePort, NOOP_LIFECYCLE } from "./lifecycle.ts"
import { LiveSnapshotHolder, liveForkPortOf, liveSendChain } from "./live-fork.ts"
import type { AgentCoreConfig, SessionPersistence } from "./ports.ts"
import { createPreflightAsk, type PreflightAsk } from "./preflight-ask.ts"
import { type RoundCheckpoint, TURN_START } from "./round-checkpoint.ts"
import { type OutputStrictConfig, RunOutputStrict } from "./run-output-strict.ts"
import { type RecoveryHost, recover, waitToRetry } from "./run-recovery.ts"
import {
  emptyRunTemperature,
  type RunTemperatureState,
  startRunTemperature,
} from "./run-temperature.ts"
import { type AttemptSend, type RoundRequest, sendAttemptInto } from "./send-attempt.ts"
import { insertSessionTake, SessionContextQueue } from "./session-context.ts"
import { createSinkGuard, reportSinkError } from "./sink-guard.ts"
import { decideNext, responseFacts, type Streaks, type TurnOutcome } from "./stop-policy.ts"
import { adoptionChange, TargetChange, type TargetChangeListener } from "./target-change.ts"
import type { SwitchTargetCredentialNames } from "./target-credential-names.ts"
import {
  bindProxyUpstream,
  defaultModelFor,
  registeredModelsFor,
  resolveTargetSwitch,
  type TargetSelection,
  type TargetState,
  type TargetSwitch,
  targetSwitchNotice,
  targetsEqual,
} from "./target-switch.ts"
import { cancelLadderAutoRetry, LADDER_RETRY_CAUSE, ladderRetryOrPause } from "./thinking-retry.ts"
import { runToolCalls, type ToolCallHost } from "./tool-calls.ts"
import { raiseAborted, turnCompletedEvent } from "./turn-event.ts"
import { TurnInput } from "./turn-input.ts"
import { type AgentRunOptions, settleTurn, TurnFacts } from "./turn-settle.ts"
import { resolveMaxStopHookHalts, STOP_END, TurnStopGate } from "./turn-stop-hook.ts"
import type { WrapUpState } from "./wrap-up.ts"
import { isWrapUpAbort, runWrapUpTurn, wrapUpAsAbort } from "./wrap-up.ts"

/**
 * What one `AgentCore.run` turn returns: the last model response plus how the
 * turn ended. With outcome `waiting`, `error` is the permanent error that
 * paused the run; the host fixes the cause and starts the next run.
 */
export type TurnResult = StreamedResponse & { outcome: TurnOutcome; error?: unknown }

/**
 * Terminal-agnostic agentic loop driven entirely by injected ports.
 *
 * Owns the append-only conversation history and the send/run loop, but depends
 * only on the structural ports in {@link AgentCoreConfig} (tool registry/executor,
 * transcript + event sinks, session persistence, prompt/mode/media providers).
 * No CLI/TUI/plugin imports, no `process` globals. Hosts (CLI, SDK, tests) wire
 * concrete adapters to the ports and construct the core; the same core powers an
 * interactive REPL, a `--json` event stream, or an in-process SDK call.
 */
export class AgentCore {
  readonly messages: Message[] = []
  private model: string
  private providerId?: string
  private credentialName?: string
  private readonly credentialNames: SwitchTargetCredentialNames | undefined
  private auth: AuthResult
  private effort: string | undefined
  private outputSchema: object | undefined
  /**
   * Per-run `outputSchema` override (D1). Set for the life of one
   * {@link run} only, and cleared in its `finally` (success, error, or
   * abort). While set, every model request of that run uses it instead of
   * the session-level {@link outputSchema}, which is never changed.
   */
  private runOutputSchema: object | undefined
  /** One-shot schema for the NEXT {@link run}, from {@link setNextRunOutputSchema}. */
  private pendingRunOutputSchema: object | undefined
  /**
   * Per-run sampling temperature (D4). Same life as {@link runOutputSchema}:
   * `value` is set at the start of one {@link run} and cleared in its
   * `finally`. `pending` is the one-shot from {@link setNextRunTemperature}.
   */
  private runTemp: RunTemperatureState = emptyRunTemperature()
  /** Strict structured output (R2): session value, per-run value (same life as D1), one-shot. */
  private readonly strict: RunOutputStrict
  private speed: "normal" | "fast"
  private serviceTier: string | undefined
  private thinkingDisplay: "summarized" | "omitted" | undefined
  private sendFn: TransportFn
  /** The last live request sent with success (spec 5.3). Cleared on a non-append history change. */
  private readonly liveSnapshot = new LiveSnapshotHolder(() => this.messages)
  /** The fork port of this core (memory summary spec 5.3.3): replays the last live request. */
  readonly liveForkPort = liveForkPortOf(this.liveSnapshot, () => this.lifecycle)
  /** Run source, main usage, cost and duration on the lifecycle payloads (phase 5). */
  private readonly turnFacts = new TurnFacts()
  private networkClient: import("../network/index.ts").NetworkClient | undefined
  private readonly proxySpeedup: AgentCoreConfig["proxySpeedup"]
  private toolRegistry: AgentCoreConfig["toolRegistry"]
  private toolFilter: NonNullable<AgentCoreConfig["toolFilter"]> | null
  private toolExecutor: AgentCoreConfig["toolExecutor"]
  sessionPersistence: SessionPersistence | null
  /** The audit writer of each control change (N2): reads this core's target and persistence. */
  private readonly controlAudit: ControlAuditor = controlAuditorOf(this)
  private promptContributors: NonNullable<AgentCoreConfig["promptContributors"]>
  /** The core's one synthetic text resolver, shared with tool runs and the ModeManager. */
  readonly syntheticText: NonNullable<AgentCoreConfig["syntheticTextResolver"]>
  /** The one sideband API of the session (design step 5). `NO_SIDEBAND` when none is given. */
  readonly sideband: NonNullable<AgentCoreConfig["sideband"]>
  private modeProvider: NonNullable<AgentCoreConfig["modeProvider"]> | null
  private mediaResolver: NonNullable<AgentCoreConfig["mediaResolver"]> | null
  private abortSignalProvider: NonNullable<AgentCoreConfig["abortSignalProvider"]> | null
  private retryPolicy: RetryPolicyOptions
  /** Default `statusPort` / `pluginEvents` (S23, S28) for a call that sets neither. */
  private readonly defaultStatusPort: StatusPort | undefined
  private readonly defaultPluginEvents: PluginEventsPort | undefined
  private cacheTtl: CacheTtl = DEFAULT_CACHE_TTL
  private readonly cacheSend: cachePolicy.CacheSendState
  private readonly stripMedia = makeStripMedia(this)
  private readonly images: ImageGuard
  private systemPromptOverrides: SystemPromptOverrides | undefined
  private readonly turnContentProviders: NonNullable<AgentCoreConfig["turnContentProviders"]>
  /** One-shot runtime marker for the next attachments-only continuation turn. */
  private pendingTurnMarker: "aborted" | "resumed" | null = null
  /** What the last new turn added, so a rollback removes only that. */
  readonly turnInput = new TurnInput()
  /** The run signal, the round request and the round, for a wrap-up (`wrap-up.ts`). */
  private wrapUp: WrapUpState = {}
  /** The idle beat of the active run (OP-14): a `status` beat after 30 s with no event. */
  private idleBeat: IdleHeartbeat | undefined
  private eventSink: EventSink | null
  /** Injected diagnostics handle (S20): the session scope when a runtime owns this core. */
  readonly diagnostics: Diagnostics
  /** Which kinds `eventSink` takes (S18); read once from `eventSink.kinds`. */
  private readonly kindFilter: ReturnType<typeof eventKindFilter>
  /** Isolates the event sink. Its first throw emits one `events.sink-error` (S22). */
  private readonly sinkGuard = createSinkGuard((failure) =>
    reportSinkError("eventSink", failure, this.diagnostics),
  )
  private lifecycle: LifecyclePort
  /** The optional host ports this core was built with (S17). */
  private readonly hostPorts: HostPorts
  /** Next `ask_user` id, unique per core across every turn. */
  private askCounter = 0
  /** Where the in-flight (or last paused) turn stands, for round checkpoints (S50). */
  private checkpoint: RoundCheckpoint = TURN_START
  /** One-shot session context entries for the next request ({@link addSessionContext}). */
  private readonly sessionContext = new SessionContextQueue()
  /** The exclusive compact job: only `abortCompact()` aborts it. */
  private readonly compactJob = new CompactJob((o, s) => this.runCompactJob(o, s))
  /** Consecutive `turn.willStop` halts one turn honors (`maxStopHookHalts`). */
  private readonly maxStopHookHalts: number
  /**
   * Concurrency cap of a wave (`AgentCoreConfig.maxConcurrentToolCalls`).
   * `runToolCalls` gets it through {@link ToolCallHost.maxConcurrentToolCalls}
   * and checks it there (omitted or invalid: 1, the serial path).
   */
  private readonly maxConcurrentToolCalls: number | undefined
  /** Host facts for the loop hook payloads (`AgentCoreConfig.sessionFacts`). */
  private readonly sessionFacts: AgentCoreConfig["sessionFacts"]
  /** What a change of the live target does (version, wait wake, listeners, thinking). */
  private readonly targetChange = new TargetChange({
    persist: (entry) => this.sessionPersistence?.appendTargetSwitch?.(entry),
    listenerFailed: (err) =>
      this.diagnostics.warn("agent.target-listener", `target listener failed: ${String(err)}`),
  })

  constructor(config: AgentCoreConfig & OutputStrictConfig) {
    this.strict = new RunOutputStrict(config.outputStrict)
    this.model = config.model
    this.providerId = config.providerId
    this.credentialName = config.credentialName
    this.credentialNames = config.credentialNames
    this.auth = config.auth
    this.lifecycle = this.turnFacts.port(config.lifecycle ?? NOOP_LIFECYCLE)
    this.maxStopHookHalts = resolveMaxStopHookHalts(config.maxStopHookHalts)
    this.maxConcurrentToolCalls = config.maxConcurrentToolCalls
    this.sessionFacts = config.sessionFacts
    this.diagnostics = config.diagnostics ?? processDiagnostics()
    this.images = new ImageGuard(this.diagnostics)
    // The session sideband API rides each send to the provider RunContext.
    const chain = liveSendChain(config.sendFn, config.sideband, this.lifecycle, this.liveSnapshot)
    this.sendFn = this.turnFacts.wrapSend(chain)
    this.networkClient = config.networkClient
    this.proxySpeedup = bindProxyUpstream(config, config).proxySpeedup
    this.toolRegistry = config.toolRegistry
    this.toolFilter = config.toolFilter ?? null
    this.toolExecutor = config.toolExecutor
    this.sessionPersistence = config.sessionPersistence ?? null
    this.promptContributors = config.promptContributors ?? []
    this.turnContentProviders = config.turnContentProviders ?? []
    // One resolver per core: the loader's when the host passes it, else one
    // built here from the providers (owner check and diagnostics run once).
    // The sideband API: `config.sideband`, else NO_SIDEBAND (design step 5).
    ;({ sb: this.sideband, text: this.syntheticText } = coreTextOf(config, this.diagnostics))
    this.modeProvider = config.modeProvider ?? null
    this.mediaResolver = config.mediaResolver ?? null
    this.abortSignalProvider = config.abortSignalProvider ?? null
    this.eventSink = config.eventSink ?? null
    this.kindFilter = eventKindFilter(this.eventSink)
    this.hostPorts = config.ports ?? {}
    if (config.initialCheckpoint) this.checkpoint = config.initialCheckpoint
    this.retryPolicy = config.retry ?? {}
    this.defaultStatusPort = config.statusPort
    this.defaultPluginEvents = config.pluginEvents
    this.effort = config.effort
    this.outputSchema = config.outputSchema
    this.speed = config.speed === "fast" ? "fast" : "normal"
    this.serviceTier = config.serviceTier
    this.thinkingDisplay = config.thinkingDisplay
    this.cacheTtl = config.cacheTtl ?? DEFAULT_CACHE_TTL
    this.cacheSend = cachePolicy.initCacheSend(config, this.messages).state
    this.systemPromptOverrides = config.systemPromptOverrides
  }

  getModel(): string {
    return this.model
  }
  getProviderId(): string | undefined {
    return this.providerId
  }
  getCredentialName(): string | undefined {
    return this.credentialName
  }
  getTarget(): TargetState {
    return {
      ...(this.credentialName !== undefined ? { credentialName: this.credentialName } : {}),
      ...(this.providerId !== undefined ? { providerId: this.providerId } : {}),
      model: this.model,
      effort: this.effort,
    }
  }

  /** Current reasoning effort, or `undefined` for the model default. */
  getEffort(): string | undefined {
    return this.effort
  }

  /**
   * Read-only snapshot of the active thinking-history policy for the current
   * target (mode, effective policy, model capability, and 400 fallback latch).
   */
  getThinkingHistoryStatus(): cachePolicy.ThinkingHistoryStatus {
    return cachePolicy.thinkingHistoryStatusOf(this.cacheSend, this.model, this.providerId)
  }

  /**
   * Switch the model for every request from the NEXT model request onward
   * (that can be inside the same turn, after a tool round — an in-flight
   * request keeps its model and effort). The same checked step as
   * {@link switchTarget} with only `model` set: scoped to {@link providerId}
   * (same-provider switching only), throws on an unknown model with model
   * AND effort unchanged, and resets an effort that the new model does not
   * support to the model default. No notice (the caller already knows it
   * changed the model). The target-change steps of {@link switchTarget} apply.
   */
  setModel(model: string, opts?: ControlByOpts): void {
    this.controlAudit.run(opts?.by, () => this.changeTarget({ model }, false))
  }

  /**
   * Switch the reasoning effort for every request from the NEXT model
   * request onward. Validates `effort` against the CURRENT model's
   * declared effort levels ({@link resolveEffortChange}); throws on an
   * unsupported value (including any explicit value when the model
   * declares no effort levels), with state unchanged. `undefined` always
   * passes (the model default). The target-change steps of
   * {@link switchTarget} apply, and so does its `control_action` record.
   */
  setEffort(effort: string | undefined, opts?: ControlByOpts): void {
    this.controlAudit.run(opts?.by, () => {
      const from = this.getTarget()
      const to = { ...from, effort: resolveEffortChange(effort, this.model, this.providerId) }
      if (targetsEqual(from, to)) return
      this.applyTarget({ from, to, effortReset: false, effortFrom: undefined }, true)
    })
  }

  /**
   * Switch the target quadruple (and `sel.auth` when given), next request
   * onward. A throw changes nothing. After a real change (`target-change.ts`):
   * a retry or quota wait in progress ends and the next attempt uses the new
   * target, the system prompt is built again for it, thinking from before
   * the change is discarded, and each {@link onTargetChange} listener runs.
   * `quiet` sends no `model_adopted` notice, for a host that shows the change itself.
   * `by` is the transport sender (N2): each call writes one `control_action`
   * record, accepted, or refused when the switch throws. No `by`: `unknown`.
   */
  switchTarget(sel: TargetSelection, opts?: SwitchTargetOpts): TargetSwitch {
    return this.controlAudit.run(opts?.by, () => this.changeTarget(sel, opts?.quiet !== true))
  }

  /**
   * Write one `control_action` record and its ma.log line for a decision
   * that a host made itself (N2): for example a control slash command that
   * it refused from an injected prompt, or a control line that it refused.
   * The entry must hold no token, key, mac or line text.
   */
  recordControlAction(entry: ControlActionEntry): void {
    this.controlAudit.record(entry)
  }

  /** Subscribe to each change of the live target. Returns the unsubscribe function. */
  onTargetChange(listener: TargetChangeListener): () => void {
    return this.targetChange.on(listener)
  }

  private changeTarget(sel: TargetSelection, notice: boolean): TargetSwitch {
    const current = this.getTarget()
    const resolved = resolveTargetSwitch(sel, current, {
      ...(this.credentialNames ? { credentialNamesFor: this.credentialNames } : {}),
      registeredModelsFor,
      defaultModelFor,
      structuredOutputsRequired: (this.runOutputSchema ?? this.outputSchema) !== undefined,
      ...(this.proxySpeedup ? { requiredSurfaceId: DELTA_COMPATIBLE_SURFACE_ID } : {}),
    })
    if (sel.auth !== undefined) this.auth = sel.auth
    if (targetsEqual(resolved.to, current)) {
      return { from: current, to: current, effortReset: false, effortFrom: undefined }
    }
    this.applyTarget(resolved, true)
    if (notice) this.emit({ type: "notice", notice: targetSwitchNotice(resolved) })
    return resolved
  }

  /** Assign a validated target, then run the target-change steps. */
  private applyTarget(change: TargetSwitch, discardThinking: boolean): void {
    const { to } = change
    this.credentialName = to.credentialName
    this.providerId = to.providerId
    this.model = to.model
    this.effort = to.effort
    this.liveSnapshot.clear()
    this.targetChange.apply(change, discardThinking, this.messages)
  }

  /**
   * Arms a one-shot `outputSchema` for the NEXT {@link run} only, for a host
   * whose run wrapper does not forward the `outputSchema` run option (for
   * example `Session.run`). The next `run` takes it (a run option wins) and
   * clears it at start. `undefined` disarms it. The session-level schema
   * is never changed.
   */
  setNextRunOutputSchema(schema: object | undefined): void {
    this.pendingRunOutputSchema = schema
  }

  /**
   * Arms a one-shot sampling `temperature` for the NEXT {@link run} only,
   * for a host whose run wrapper does not forward the `temperature` run
   * option (for example `Session.run`). Same rules as
   * {@link setNextRunOutputSchema}: a run option wins, the next `run` clears
   * it at start, and `undefined` disarms it.
   */
  setNextRunTemperature(temperature: number | undefined): void {
    this.runTemp.pending = temperature
  }

  /**
   * Arms a one-shot strict structured output flag (R2) for the NEXT
   * {@link run} only, for a host whose run wrapper does not forward the
   * `outputStrict` run option. Same rules as {@link setNextRunOutputSchema}.
   */
  setNextRunOutputStrict(strict: boolean | undefined): void {
    this.strict.pending = strict
  }

  /**
   * Sets the session-level strict flag (R2) for every later run. A run
   * option or a {@link setNextRunOutputStrict} value wins for its run.
   */
  setOutputStrict(strict: boolean): void {
    this.strict.session = strict
  }

  history(): Message[] {
    return [...this.messages]
  }

  /**
   * Replace model-facing history in place (compaction / preflight).
   * Shared with legacy {@link Agent} via context-compact helpers.
   */
  replaceMessages(next: Message[]): void {
    // Inline to avoid a circular import at module load; the helper is pure.
    this.liveSnapshot.clear()
    delete this.cacheSend.keepFromAssistantIndex
    this.messages.length = 0
    for (const m of next) this.messages.push(m)
    this.turnInput.reconcile(this.messages)
  }

  /**
   * Compact model-facing history: prefer provider remote compact, else local
   * checkpoint. The compaction is an exclusive job (`compact-job.ts`). A
   * second call waits for the first. A call while a turn runs waits for the
   * next loop-top safe point of that turn (or the turn end). Only
   * {@link abortCompact} aborts it: `opts.signal` is ignored.
   */
  compact(opts?: CompactRequestOpts): Promise<CompactStats> {
    return this.compactJob.request(opts)
  }

  /** True while a compaction runs or waits (see {@link compact}). */
  get compacting(): boolean {
    return this.compactJob.compacting
  }

  /**
   * Abort the running and the waiting compactions, for explicit user input
   * only (Esc, Ctrl+C). History stays unchanged. True when one was aborted.
   */
  readonly abortCompact = (): boolean => this.compactJob.abort()

  /** Resolves when no compaction runs. Never rejects. */
  readonly whenCompactIdle = (): Promise<void> => this.compactJob.whenIdle()

  /**
   * The body of one compact job, with the job signal (the only abort). Its
   * end (success, abort or throw) clears the live snapshot (spec 5.3.2).
   */
  private async runCompactJob(opts: CompactRequestOpts | undefined, signal: AbortSignal) {
    const { compactCoreHistory } = await import("./lifecycle-compact.ts")
    const run = compactCoreHistory(this, opts, {
      auth: this.auth,
      networkClient: this.networkClient,
      lifecycle: this.lifecycle,
      systemPromptOverrides: this.systemPromptOverrides,
      sessionFacts: this.sessionFacts,
      agentMode: this.modeProvider?.activeModeId(),
      pluginEvents: this.defaultPluginEvents,
      signal,
      // The status of a quota wait (SPEC-FLEET-8) and the compaction notices.
      emit: (event) => this.emit(event),
    })
    return cachePolicy.finishCompact(run, this.cacheSend, this, () => this.liveSnapshot.clear())
  }

  /**
   * Queue session context entries for the next user message the loop
   * appends. They go in one time and are persisted with that message. In the
   * first user message of a turn, "before" entries go before the user text
   * and "after" entries (and strings) after it. The system prompt does not
   * change. Blank entries are dropped. The CLI calls this with the
   * `session.willStart` context.
   */
  addSessionContext(lines: readonly HookContextEntry[]): void {
    this.sessionContext.add(lines)
  }

  /**
   * Emit one structured {@link AgentEvent} to the configured sink, if any.
   *
   * Best-effort and NON-THROWING: a sink that throws must never abort the
   * agent loop. `emit` is called from inside `run()` at the lifecycle seams,
   * so a throwing consumer (a broken `--json` writer, a full pipe) is
   * caught by the sink guard. Its first throw emits one `events.sink-error`
   * diagnostic; later throws are counted. No-op when no sink was configured.
   */
  private emit(event: AgentEvent): void {
    const sink = this.eventSink
    if (!sink || !this.kindFilter.accepts(event.type)) return
    this.idleBeat?.noteEvent(event)
    this.sinkGuard.call(() => sink.emit(event))
  }

  /** Remove a failed turn from history. The session file follows at the next prompt. */
  rollbackPendingTurn(): boolean {
    const aborted = this.pendingTurnMarker === "aborted"
    return this.liveSnapshot.clearIfChanged(this.turnInput.undo(this.messages, aborted))
  }

  /** A resume put the unsent text of the session file into the editor. The next prompt replaces it. */
  notePendingDraftExtracted(): void {
    this.turnInput.draftTaken()
  }

  notePreviousTurnAborted(): void {
    this.pendingTurnMarker = "aborted"
  }

  /**
   * Request one continuation turn, used by `/continue`. When a turn is
   * unfinished (a crash, a kill, or a pause left a round checkpoint, S50),
   * the next `run()` continues that turn at its next round, as with
   * `{ resume: true }`. Otherwise the next `run()` is an attachments-only
   * turn with the resumed marker. A host never continues an unfinished turn
   * without the user: it calls this only for `/continue`.
   */
  noteSessionResumed(): void {
    this.pendingTurnMarker = "resumed"
  }

  /** Persist a free-form session note (metadata; not folded into model history). */
  appendNote(text: string): void {
    this.sessionPersistence?.appendNote(text)
  }

  pushSystemMessage(text: string): void {
    this.messages.push({ role: "system", content: text })
  }

  repairOrphanedToolUse(): ToolResultBlock[] {
    const repaired = repairOrphanedToolUseImpl(this.messages, null, this.syntheticText)
    return this.liveSnapshot.clearIfChanged(repaired)
  }

  /** What the retry and recovery steps need from this core. */
  private recoveryHost(): RecoveryHost {
    return {
      emitStatus: (status) => this.emit({ type: "status", ...status }),
      compact: (opts) => this.compact(opts),
      diagnostics: this.diagnostics,
      policy: withDefaultStatusPort(this.retryPolicy, this.defaultStatusPort),
    }
  }

  /** Append one user message to history and persist it. No blocks: no message. */
  private appendUserContent(content: ContentBlock[]): void {
    insertSessionTake(content, this.sessionContext.take(this.sideband, this.messages))
    if (content.length === 0) return
    this.messages.push({ role: "user", content })
    this.turnInput.add(content, this.sessionPersistence?.appendUser(content))
  }

  /** What the tool-call step (S19) needs from this core. */
  private toolCallHost(): ToolCallHost {
    return {
      executor: this.toolExecutor,
      persistence: this.sessionPersistence,
      emit: (event) => this.emit(event),
      wantsToolOutput: this.kindFilter.wantsToolOutput,
      // Same clock the retry policy uses (tests inject one so `durationMs` is
      // deterministic there too); defaults to the system clock.
      now: () => (this.retryPolicy.clock ?? SYSTEM_CLOCK).now(),
      context: () => ({ ...toolExecContext(this.sessionFacts), text: this.syntheticText }),
      maxConcurrentToolCalls: this.maxConcurrentToolCalls,
    }
  }

  /**
   * Stop-table row 1: emit `error` "aborted" and throw `AbortError`. A
   * wrap-up abort throws `WrapUpAbortError` with no event: `run`
   * then sends the final turn.
   */
  private stopAborted(): never {
    raiseAborted(this.wrapUp.signal, (event) => this.emit(event))
  }

  /**
   * Round checkpoint (S50): remember where the turn stands, and persist it
   * through the session so a crash or a restart can resume the turn at the
   * next round. A no-op on the in-memory side beyond bookkeeping when the
   * host supplies no session persistence, or persistence has no round
   * checkpoint method.
   */
  private checkpointRound(checkpoint: RoundCheckpoint): void {
    this.checkpoint = checkpoint
    this.sessionPersistence?.appendRoundCheckpoint?.(this.checkpoint)
  }

  private async runPreflight(preflightAsk: PreflightAsk, emitNotice: NoticeEmitter): Promise<void> {
    const result = await preflightAsk(this.messages, this.model, this.providerId)
    if (result.cancelled) this.stopAborted()
    const from = this.getTarget()
    const adoption = adoptModel(this.model, this.providerId, this.effort, result.adoptModelId)
    // The provider preflight owns the history of its own adoption: no discard.
    const adopted = adoptionChange(from, adoption.model, adoption.effort)
    if (adopted) this.applyTarget(adopted, false)
    if (adoption.notice) emitNotice(adoption.notice)
    if (result.messages !== this.messages) this.replaceMessages(result.messages)
  }

  /**
   * One send of the current history. Streams the text and returns the response, or the thrown error as data so the
   * loop can decide from its class.
   *
   * @yields Cleaned text deltas.
   */
  private async *sendAttempt(
    req: RoundRequest,
    round: number,
  ): AsyncGenerator<string, AttemptSend, undefined> {
    const { version } = this.targetChange
    return yield* sendAttemptInto(
      {
        runOutputSchema: this.runOutputSchema,
        outputSchema: this.outputSchema,
        strict: this.strict,
        model: this.model,
        providerId: this.providerId,
        messages: this.messages,
        diagnostics: this.diagnostics,
        credentialName: this.credentialName,
        networkClient: this.networkClient,
        ...(this.proxySpeedup ? { proxySpeedup: this.proxySpeedup } : {}),
        effort: this.effort,
        runTemp: this.runTemp,
        speed: this.speed,
        serviceTier: this.serviceTier,
        thinkingDisplay: this.thinkingDisplay,
        defaultStatusPort: this.defaultStatusPort,
        defaultPluginEvents: this.defaultPluginEvents,
        ...(this.idleBeat ? { tapStatusPort: this.idleBeat.tapStatusPort } : {}),
        cacheTtl: this.cacheTtl,
        cacheSend: this.cacheSend,
        onPolicyChange: () => cachePolicy.syncThinkingPolicy(this.cacheSend, this),
        targetChanged: () => this.targetChange.version !== version,
        now: () => (this.retryPolicy.clock ?? SYSTEM_CLOCK).now(),
        stripMedia: this.stripMedia,
        images: this.images,
        auth: this.auth,
        sendFn: this.sendFn,
        emit: (event) => this.emit(event),
      },
      req,
      round,
    )
  }

  /** What the user message after a tool round reads from this core. */
  private roundUserContentDeps(): RoundUserContentDeps {
    return {
      lifecycle: this.lifecycle,
      modeProvider: this.modeProvider,
      promptContributors: this.promptContributors,
      sessionPersistence: this.sessionPersistence,
      mediaResolver: this.mediaResolver,
      ...this.getTarget(),
      diagnostics: this.diagnostics,
      text: this.syntheticText,
      sideband: this.sideband,
      sessionContext: this.sessionContext,
      messages: this.messages,
      turnContentProviders: this.turnContentProviders,
      emit: (event) => this.emit(event),
    }
  }

  /**
   * Run one turn. A fatal non-abort throw is emitted as an `error` event,
   * then rethrown. Either way, `run_finished` closes the run (stop-table
   * row 1: `error` "aborted", then `run_finished`).
   */
  async *run(
    userText: string,
    runOpts?: AgentRunOptions,
  ): AsyncGenerator<string, TurnResult, undefined> {
    const opts = bindProxyUpstream(runOpts, this.getTarget())
    let aborted = false
    this.turnFacts.start(opts?.source) // phase 5: source, usage, cost on each turn end
    this.runOutputSchema = opts?.outputSchema ?? this.pendingRunOutputSchema
    this.pendingRunOutputSchema = undefined
    this.runTemp = startRunTemperature(opts?.temperature, this.runTemp.pending)
    this.strict.start(opts?.outputStrict)
    this.targetChange.running = true
    // A new run drops the request and the round of the previous run.
    this.wrapUp = opts?.signal ? { signal: opts.signal } : {}
    // A compact job that runs now ends first: no turn step overlaps it.
    // Each step runs in the step scope, so a compact awaited inside a step
    // fails at once (compact-job.ts rule 4).
    const turn = await this.compactJob.enterTurn()
    // OP-14: a status beat when the run is silent for 30 s (a long request or tool).
    const takesStatus = this.kindFilter.accepts("status")
    const beat = startRunHeartbeat(takesStatus, this.retryPolicy.clock, (e) => this.emit(e))
    this.idleBeat = beat
    try {
      const result = yield* this.compactJob.scopeTurn(turn, this.runTurn(userText, opts))
      if (result.outcome === "completed") this.turnInput.reconcile(this.messages, true)
      this.emit({ type: "run_finished", outcome: result.outcome })
      return result
    } catch (err) {
      // A wrap-up request (not a user abort): one final short turn.
      const { req } = this.wrapUp
      if (isWrapUpAbort(opts?.signal) && req) {
        const { syntheticText: text, diagnostics, lifecycle, sideband, turnInput, messages } = this
        const record = responseRecordDeps(messages, this.sessionPersistence, (e) => this.emit(e))
        const [send, tools] = [this.sendAttempt.bind(this), this.toolCallHost()]
        // The tool host clock (the retry clock) is the wall clock of `deadlineAt`.
        // The retry clock also sleeps a short Retry-After of the final request.
        const clock = this.retryPolicy.clock ?? SYSTEM_CLOCK
        const sleep = (ms: number, s?: AbortSignal): Promise<void> => clock.sleep(ms, s)
        const own = { text, sideband, diagnostics, lifecycle, turnInput }
        const host = { record, tools, send, sleep, ...own }
        // It always emits `run_finished` truncated, also when it throws.
        return yield* runWrapUpTurn(host, { ...this.wrapUp, req }, err)
      }
      // A wrap-up before the round request exists: a plain abort (MIN-1).
      const thrown = wrapUpAsAbort(err, (e) => this.emit(e))
      const fields = fatalErrorFields(thrown)
      if (fields) this.emit({ type: "error", ...fields })
      aborted = thrown instanceof Error && thrown.name === "AbortError"
      this.turnFacts.fail(this.lifecycle, thrown) // the turn end of an abort or an error
      this.emit({ type: "run_finished", outcome: aborted ? "aborted" : "failed" })
      throw thrown
    } finally {
      beat?.stop()
      if (this.idleBeat === beat) this.idleBeat = undefined
      this.targetChange.running = false
      this.targetChange.settle(this.messages)
      this.compactJob.leaveTurn(turn)
      this.turnInput.reconcile(this.messages)
      this.runOutputSchema = undefined
      this.runTemp.value = undefined
      this.strict.end()
      // Decision 31: a user abort clears the round checkpoint, so a resume
      // never continues a turn the user cancelled. A crash keeps it.
      aborted ||= Boolean(opts?.signal?.aborted)
      if (aborted && this.checkpoint.round > 0) this.checkpointRound(TURN_START)
      this.turnFacts.end()
    }
  }

  private async *runTurn(...[userText, opts]: Parameters<AgentCore["run"]>) {
    // The block-edge hook is the core's own seam to the transport (it
    // becomes `block_started` / `block_stopped` events). A host value is
    // dropped here, so it never reaches the transport.
    // `outputSchema` and `temperature` are applied by `run` (runOutputSchema,
    // runTemperature), never a raw send option, so the model check applies.
    const {
      signal,
      askUser,
      emitDeltas,
      resume,
      outputSchema: _runSchema,
      temperature: _runTemperature,
      outputStrict: _runStrict,
      additionalContext,
      source: _runSource,
      onBlockEdge: _hostEdge,
      ...sendOpts
    } = opts ?? {}
    const onThinkingDelta = sendOpts.onThinkingDelta
    // Surface a semantic {@link TurnNotice} as a `notice` event only. The
    // host renders it (the CLI styles it, `--json` prints it as data).
    const emitNotice = (notice: TurnNotice): void => this.emit({ type: "notice", notice })

    // The host's optional ports (S17). A per-run `askUser` wins over the
    // built port for this one run.
    const ports = runPorts(this.hostPorts, { askUser })
    const preflightAsk = createPreflightAsk({
      port: ports.askUser,
      nextAskId: () => `ask:${this.askCounter++}`,
      emit: (event) => this.emit(event),
      emitNotice,
      signal,
      diagnostics: this.diagnostics,
    })

    // S50: `resume` continues an unfinished turn (a crash, a restart, or a
    // permanent error cut it) from its last completed round checkpoint. That
    // round's send-ready history is on disk, so no new user content is built
    // or appended. `userText` is skipped: nothing new was typed. A pending
    // `/continue` request (`noteSessionResumed`) resumes the same way, and
    // then needs no resumed marker. Only the user starts it: a resumed
    // session never continues a turn by itself.
    const resuming =
      (Boolean(resume) || this.pendingTurnMarker === "resumed") && this.checkpoint.round > 0
    if (resuming && this.pendingTurnMarker === "resumed") this.pendingTurnMarker = null
    // D3: a new user run starts with no repeat counts. A resume keeps them.
    // Decision 31: a resume closes a tool call that ran at a kill.
    startRunTools(this, this.toolExecutor, resuming)

    if (!resuming) {
      // Runtime markers follow orphan-repair results because tool_result
      // blocks must be immediately after their matching tool_use.
      const turnMarker = this.pendingTurnMarker
      this.pendingTurnMarker = null
      await appendInitialUserTurn(this.roundUserContentDeps(), {
        userText,
        orphanRepair: this.repairOrphanedToolUse(),
        turnMarker,
        turnContext: additionalContext,
        turnInput: this.turnInput,
      })
    }

    // Built for the live target. A target change builds it again (see the attempt loop).
    const buildSystem = () =>
      buildTurnSystemPrompt({
        model: this.model,
        ...(this.providerId ? { providerId: this.providerId } : {}),
        promptContributors: this.promptContributors,
        cacheTtl: this.cacheTtl,
        overrides: this.systemPromptOverrides,
      })
    let systemVersion = this.targetChange.version

    const mergedTools = advertisedToolSchemas(this.toolRegistry, this.toolFilter, this.modeProvider)

    const req: RoundRequest = {
      system: buildSystem(),
      tools: mergedTools,
      sendOpts,
      ...(onThinkingDelta ? { onThinkingDelta } : {}),
      ...(signal ? { signal } : {}),
      ...(emitDeltas ? { emitDeltas } : {}),
    }
    const clock = this.retryPolicy.clock ?? SYSTEM_CLOCK
    let rounds = resuming ? this.checkpoint.round : 0
    // A wrap-up from here on has a request, so it sends the final turn.
    Object.assign(this.wrapUp, { req, round: rounds })
    let streaks: Streaks = resuming ? this.checkpoint.streaks : { maxTokens: 0, interrupted: 0 }
    let outcome: TurnOutcome = "completed"
    let pausedOn: ClassifiedError | undefined
    let keepCheckpoint = false
    let lastResponse: StreamedResponse = EMPTY_RESPONSE
    const empty = new EmptyReplyGuard(
      _runSource === undefined && (sendOpts.requestType ?? "conversation") === "conversation",
      resuming ? this.checkpoint : TURN_START,
      this.messages,
    )
    // turn.willStop halts this turn honored (a new gate per turn resets it).
    const { lifecycle, maxStopHookHalts: cap, sessionFacts: facts, syntheticText: synth } = this
    const stopGate = new TurnStopGate(lifecycle, cap, facts, synth, this.diagnostics, this.sideband)

    // The one agent loop. Each round sends the history, streams the
    // response, runs tool calls, and asks `decideNext` what to do next.
    // Nothing here counts rounds or retries toward a limit.
    rounds: for (;;) {
      if (signal?.aborted) this.stopAborted()
      // A queued plugin compact request (S17, S27). Errors never fail the
      // turn, and the turn signal never reaches it. Then the host requests
      // that waited for this safe point (compact-job.ts).
      await this.compactJob.safePoint(() =>
        drainPendingCompact(ports, (o) => this.compact(o), this.diagnostics),
      )
      if (signal?.aborted) this.stopAborted()
      this.wrapUp.round = ++rounds
      // A new assistant turn (one model response) begins. `turn` is the
      // monotonic round index per the frozen event contract.
      this.emit({ type: "turn_started", turn: rounds })
      await this.runPreflight(preflightAsk, emitNotice)

      // Send the round. A retry or a recovery sends the same history again.
      const recoveriesTried: RecoveryAction[] = []
      const start = clock.now()
      let lastCause = "unknown"
      let retries = 0
      const errorState = {
        streaks,
        recoveriesTried,
        runawayRetries: 0,
        schemaRetries: 0,
        unknownCodeRetries: 0,
      }
      let response: StreamedResponse | undefined
      for (let attempt = 1; response === undefined; attempt++) {
        // A target change: no request is in flight here, so discard the old
        // thinking, and build the system prompt for the new target.
        this.targetChange.settle(this.messages)
        if (systemVersion !== this.targetChange.version) {
          systemVersion = this.targetChange.version
          req.system = buildSystem()
        }
        const sent = yield* this.sendAttempt(req, rounds)
        if (sent.kind === "response") {
          if (retries > 0) {
            noteRetryRecovered(this.diagnostics, retries, clock.now() - start, lastCause)
          }
          response = sent.response
          break
        }
        if (signal?.aborted) this.stopAborted()
        const error = classifyError(sent.err, clock.now())
        // An error with no class is a bug, not a wire failure: it propagates.
        if (!error) throw sent.err
        // The target changed while this attempt ran: its error is for the old
        // target. Decide nothing, and send again now with the new one, with no wait.
        const targetChanged = systemVersion !== this.targetChange.version
        // D4: a runaway retry adds a turn note. No note text: no identical resend.
        const d = targetChanged ? undefined : decideAttemptError(this, errorState, error)
        // The old target's ladder retry is not used, so it does not count.
        if (targetChanged) cancelLadderAutoRetry(this.cacheSend)
        if (d?.kind === "stop") {
          const { cacheSend: state, targetChange: target } = this
          const [recovery, abort] = [this.recoveryHost(), () => this.stopAborted()]
          const host = { core: this, state, target, recovery, abort }
          pausedOn = await ladderRetryOrPause(host, error, clock.now() - start, signal)
          if (pausedOn !== undefined) break rounds
        }
        // Each path from here sends again: a UI drops the text of this attempt.
        if (sent.yielded && emitDeltas) {
          this.emit({ type: "retry-boundary", id: `${rounds}:text`, attempt: attempt + 1 })
        }
        // The one restart path: a changed target, or a ladder retry after its wait.
        if (d === undefined || d.kind === "stop") {
          attempt = 0
          resetAttemptErrors(errorState)
          if (d) {
            // A ladder wait warned (`api.retry`), so a good response reports the recovery.
            retries++
            lastCause = LADDER_RETRY_CAUSE
          }
          continue
        }
        lastCause = error.cause
        if (d.kind === "recover") {
          recoveriesTried.push(d.action)
          // A safe point: the exceeded compact runs under the job (C3).
          const [host, aborts] = [this.recoveryHost(), this.compactJob.aborts]
          if (!(await this.compactJob.safePoint(() => recover(host, d.action, error)))) {
            // A turn abort, or a user abort of the recovery compact, stops now.
            if (signal?.aborted || this.compactJob.aborts !== aborts) this.stopAborted()
            pausedOn = error
            break rounds
          }
        }
        retries++
        const wait = this.targetChange.wait(signal)
        try {
          await waitToRetry(this.recoveryHost(), error, attempt, clock.now() - start, wait.signal)
        } catch (err) {
          if (signal?.aborted) this.stopAborted()
          if (!wait.woke()) throw err
          // A target change ended the wait: the new target starts at attempt 1.
          attempt = 0
          resetAttemptErrors(errorState)
        } finally {
          wait.done()
        }
        // D4: the runaway note goes into history only after a wait with no abort.
        d.addNote?.()
      }

      // Remove the whole batch before history and dispatch. Row 3 or 4 counts it once.
      lastResponse = dropTruncatedCalls(response)
      const record = responseRecordDeps(this.messages, this.sessionPersistence, (e) => this.emit(e))
      recordModelResponse(record, lastResponse, rounds)
      this.turnInput.answered(this.messages, lastResponse.blocks)
      const toolBlocks = lastResponse.blocks.filter((b): b is ToolUseBlock => b.type === "tool_use")

      // Provider stop notices (refusal, content filter): surface them, or the
      // turn ends silently. Pure projection; no retry, no history change.
      const stopNotice = detectStopNotice(lastResponse.stopReason, lastResponse.stopDetails)
      if (stopNotice) emitNotice(stopNotice)

      const loopState = { aborted: Boolean(signal?.aborted), streaks, recoveriesTried }
      empty.observe(lastResponse, toolBlocks.length)
      const read = responseFacts(lastResponse, toolBlocks.length)
      const next = decideNext(loopState, { kind: "response", response: read })
      const decision = requireNotRunText(synth, next, !lastResponse.blocks.length)
      streaks = decision.streaks
      switch (decision.kind) {
        case "stop": {
          if (decision.outcome === "aborted") this.stopAborted()
          if (decision.outcome === "truncated") {
            // D20 guards: a degenerate-output streak ends the turn, not the run.
            emitNotice(cappedNotice(decision.reason === "max_tokens"))
            outcome = "truncated"
            break rounds
          }
          // Rows 13 and 15. A mode switch queued during the turn starts one more round.
          const pendingMode = this.modeProvider?.consumePendingAttachment?.() ?? null
          if (pendingMode != null && !signal?.aborted) {
            this.appendUserContent([pendingMode])
            this.checkpointRound({ round: rounds, streaks, emptyReply: empty.snapshot() })
            continue rounds
          }
          // turn.willStop: a halt continues the turn with a note (capped). A
          // refusal or content filter end (stopNotice) skips the gate.
          const stop = stopNotice ? STOP_END : await stopGate.check(lastResponse, signal)
          // An abort while the hook ran ends the turn as aborted.
          if (signal?.aborted) this.stopAborted()
          if (stop.kind === "continue") {
            this.emit(turnCompletedEvent(rounds, lastResponse))
            this.appendUserContent(stop.content)
            this.checkpointRound({ round: rounds, streaks, emptyReply: empty.snapshot() })
            continue rounds
          }
          const plan = empty.finish(synth, lastResponse, emitNotice, decision, stop, !!stopNotice)
          this.emit(turnCompletedEvent(rounds, lastResponse))
          if (plan) {
            recordPlaceholder(this, lastResponse, plan.placeholder)
            this.appendUserContent(plan.nudge)
            this.checkpointRound({ round: rounds, streaks, emptyReply: empty.snapshot() })
            continue rounds
          }
          break rounds
        }
        case "continue": {
          // Rows 3, 5 and 14: a continuation with a new body, never a replay.
          const maxTokens = decision.reason === "max_tokens"
          const { blocks, truncatedToolBatch } = lastResponse
          const plan = planContinuation(synth, decision.reason, !blocks.length, truncatedToolBatch)
          // A needed text is empty (bare core): no valid new body. The turn
          // ends truncated, with a `continuation.no_text` warning.
          if (plan.kind === "stop") {
            noteContinuationStop(this.diagnostics, plan, maxTokens)
            outcome = "truncated"
            break rounds
          }
          // Row 14: the reply is complete, so its round settles here.
          if (decision.row === 14) this.emit(turnCompletedEvent(rounds, lastResponse))
          emitNotice(continuingNotice(decision, lastResponse))
          recordPlaceholder(this, lastResponse, plan.placeholder)
          this.appendUserContent(plan.nudge)
          this.checkpointRound({ round: rounds, streaks, emptyReply: empty.snapshot() })
          continue rounds
        }
        case "run_tools":
          break
        case "retry":
        case "recover":
          throw new Error(`no row ${decision.row} for responses`)
        default: {
          const _exhaustive: never = decision
          throw new Error(`unhandled stop decision: ${JSON.stringify(_exhaustive)}`)
        }
      }

      // Rows 2 and 7: run the tool calls.
      if (decision.salvaged) {
        emitNotice({
          kind: "stream_interrupted_salvaged",
          severity: "warn",
          completedToolCalls: toolBlocks.length,
        })
      } else if (lastResponse.stopReason === "max_tokens") {
        emitNotice({ kind: "max_tokens_salvaged", severity: "warn" })
      }
      const toolResults = await runToolCalls(
        { ...this.toolCallHost(), inputFaults: lastResponse.toolInputFaults },
        toolBlocks,
        signal,
      )
      // Row 2 effect: one successful tool call resets the max_tokens streak.
      if (toolResults.some((r) => !r.is_error)) streaks = { ...streaks, maxTokens: 0 }

      const batch = { toolBlocks, toolResults, round: rounds, response: lastResponse, signal }
      const host = { lifecycle, sideband: this.sideband, emit: (e: AgentEvent) => this.emit(e) }
      const batchGate = await toolBatchGate(host, batch, { streaks, recoveriesTried }, this)
      if ("outcome" in batchGate) {
        outcome = batchGate.outcome
        break rounds
      }

      // A turn that executed tools also settled here (next iteration is a
      // fresh model response). Emit turn_completed before looping.
      this.emit(turnCompletedEvent(rounds, lastResponse))
      const content = await buildRoundUserContent(this.roundUserContentDeps(), {
        toolResults,
        salvaged: decision.salvaged,
        round: rounds,
        ports,
        batchContext: batchGate.context,
      })
      this.messages.push({ role: "user", content })
      // S50: the round's response, its tool results, and the next round's
      // user content (one `user` record) are persisted above. Not persisted
      // on purpose: turn content provider blocks and `batchContext` (see
      // `buildRoundUserContent`). Checkpoint now, so a crash right after
      // this point resumes at the next round.
      this.checkpointRound({ round: rounds, streaks, emptyReply: empty.snapshot() })
      // D3: the same call failed 4 times. Stop (row 12) after the checkpoint
      // above, and keep it, so `resume` continues with these results.
      const halt = await repeatBreakerStop(this.toolExecutor, { streaks, recoveriesTried }, host)
      if (halt) [outcome, keepCheckpoint] = [halt, true]
      if (halt) break rounds
    }

    // S50 resume safety: a settled turn (not paused) clears any round checkpoint.
    const settled = !pausedOn && outcome !== "waiting" && !keepCheckpoint
    if (settled && this.checkpoint.round > 0) this.checkpointRound(TURN_START)
    const state = { outcome, pausedOn, lastResponse, aborted: Boolean(signal?.aborted) }
    return settleTurn((e: AgentEvent) => this.emit(e), lifecycle, state)
  }

  /**
   * One round trip with no tools: append the user text and stream one reply.
   * It does not loop and does not retry; a
   * failure throws. Tool-using turns go through {@link AgentCore.run}. The
   * calls of a batch that the output limit cut are not in the answer:
   * `truncatedToolBatch` tells the caller.
   *
   * @yields Cleaned text deltas.
   */
  async *send(
    userText: string,
    opts?: Partial<SendOptions>,
  ): AsyncGenerator<string, StreamedResponse, undefined> {
    this.messages.push({ role: "user", content: [{ type: "text", text: userText }] })
    const sent = yield* this.sendAttempt({ sendOpts: opts ?? {} }, 0)
    if (sent.kind === "error") throw sent.err
    const response = dropTruncatedCalls(sent.response)
    if (response.blocks.length > 0) {
      const id = response.providerMessageId
      this.messages.push(
        id
          ? { role: "assistant", content: response.blocks, providerMessageId: id }
          : { role: "assistant", content: response.blocks },
      )
    }
    return response
  }
}
