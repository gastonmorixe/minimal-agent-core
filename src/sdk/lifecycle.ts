/**
 * Lifecycle policy contracts — typed decisions for veto/rewrite seams.
 *
 * AgentCore depends on {@link LifecyclePort} (DIP); it never imports HookBus
 * or PluginLoader. The host wires a HookBus-backed adapter (or a no-op).
 *
 * Decision vocabulary (rich lifecycle decisions, plugin-TS only):
 * - `allow` — continue; payload may be rewritten (updatedInput / redacted messages)
 * - `deny` — halt; reason is model/user-facing
 * - `ask` — reserved for a future host ask-user path; treat as deny until wired
 *
 * HookBus mapping: `{payload}` → allow with update; `{halt:true, reason?}` → deny;
 * `{payload, halt:true}` → deny but keep the last rewritten payload for audit.
 *
 * @module sdk/lifecycle
 */

import { LifecycleDeniedError, type LifecycleDeniedHook } from "../errors/lifecycle.ts"
import type { CanonicalUsage, StopReason } from "../llm/canonical-events.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"

import { cleanHookContext, type HookContextEntry } from "./hook-context.ts"
import type { TurnOutcome } from "./stop-policy.ts"
import type { ToolDidInvokePayload } from "./tool-lifecycle.ts"
import type { WireStopCause } from "./wire-events.ts"

/** The one validator for a hook context entry, for hosts (see sdk/hook-context). */
export { isHookContextEntry } from "./hook-context.ts"
export type { HookContextEntry }

// ---------------------------------------------------------------------------
// PolicyDecision
// ---------------------------------------------------------------------------

/**
 * Outcome of a policy chain. Discriminated on {@link PolicyDecision.action}.
 *
 * @typeParam T - Threaded payload type (tool call, send snapshot, turn text, …).
 */
export type PolicyDecision<T> =
  | { action: "allow"; payload: T; additionalContext?: HookContextEntry[] }
  | {
      action: "deny"
      reason: string
      payload?: T
      additionalContext?: HookContextEntry[]
      /** The plugin id of the listener that halted, when known. */
      pluginId?: string
      /** Set when an approval (`failClosed`) listener failed. */
      failure?: DenyFailure
    }
  | {
      action: "ask"
      reason: string
      payload: T
      additionalContext?: HookContextEntry[]
      pluginId?: string
      failure?: DenyFailure
    }

/**
 * The facts of a failed approval (`failClosed`) listener on a deny: its
 * label (when known) and its error text. The deny is the `action`, never
 * the `reason` text: a deny with `reason` "" is still a deny.
 */
export interface DenyFailure {
  label?: string
  detail: string
}

/** True when the decision blocks the protected action. */
export function isDenied<T>(d: PolicyDecision<T>): boolean {
  return d.action === "deny" || d.action === "ask"
}

/** Allow a payload unchanged. */
export function allowDecision<T>(
  payload: T,
  additionalContext?: HookContextEntry[],
): PolicyDecision<T> {
  return additionalContext && additionalContext.length > 0
    ? { action: "allow", payload, additionalContext }
    : { action: "allow", payload }
}

/** Deny with a reason (optional last-seen payload for audit). */
export function denyDecision<T>(
  reason: string,
  payload?: T,
  additionalContext?: HookContextEntry[],
): PolicyDecision<T> {
  return {
    action: "deny",
    reason,
    ...(payload !== undefined ? { payload } : {}),
    ...(additionalContext && additionalContext.length > 0 ? { additionalContext } : {}),
  }
}

/**
 * Map a HookBus {@link ChainEmitResult}-shaped outcome onto {@link PolicyDecision}.
 *
 * - halted → deny. The reason is the listener reason, else
 *   `defaultDenyReason` (default ""). Core holds no deny text: a host
 *   renders the deny from its facts.
 * - otherwise → allow with the (possibly rewritten) payload
 *
 * `additionalContext` passes through onto the decision in both cases.
 */
export function chainResultToDecision<T>(
  result: { payload: T; halted: boolean; reason?: string; additionalContext?: HookContextEntry[] },
  defaultDenyReason = "",
): PolicyDecision<T> {
  const ctx = result.additionalContext
  if (result.halted) {
    return denyDecision(result.reason?.trim() || defaultDenyReason, result.payload, ctx)
  }
  return allowDecision(result.payload, ctx)
}

// ---------------------------------------------------------------------------
// Payload shapes
// ---------------------------------------------------------------------------

/** User-turn text before it is handed to the model. */
export interface TurnWillStartPayload {
  text: string
  /** Session id, when known. */
  sid?: string
  /** Active agent mode id, when a mode is active. */
  agentMode?: string
  /**
   * The raw source of the run, for example `"memory-summary"` for a
   * `prompt.inject` turn. The core lifecycle port fills it from the `source`
   * run option while the run lasts. A host that emits the channel itself
   * fills it. Absent for a typed prompt.
   */
  source?: string
}

/** Chain payload for `turn.willStop`: the loop is about to end the turn. */
export interface TurnWillStopPayload {
  /** Text of the last assistant message. */
  lastAssistantText: string
  /** True when a prior `turn.willStop` halt already continued this turn. */
  stopHookActive: boolean
  sid?: string
  /** When set, this turn runs inside a delegated worker. */
  agentId?: string
  /** Lead session id when `agentId` is set. */
  leadSid?: string
}

/** Chain payload for `session.willStart`: fires once per session start. */
export interface SessionWillStartPayload {
  source: "startup" | "resume" | "clear" | "compact"
  sid: string
  cwd: string
  model: string
}

/**
 * Outgoing request snapshot for {@link LifecyclePort.beforeSend}.
 * Listeners may rewrite `messages` / `system` for redaction.
 */
export interface SendSnapshot {
  messages: Message[]
  system: string | ContentBlock[]
  model: string
  providerId?: string
  /**
   * Read-only view of the other request options (tools, limits, thinking).
   * Listeners can inspect it (e.g. a dry-run dump). Changes to it are
   * ignored: only `messages` and `system` are rewritable.
   */
  request?: SendRequestView
  /** True when the send is a compaction request, not a conversation turn. */
  compact?: boolean
  /**
   * Set when the send is a cold fork of the live session (`llm:fork`), not a
   * live turn. `purpose` is the fork request purpose (for example `"summary"`).
   * A logger or counter can skip it. A privacy listener must still run.
   */
  fork?: { purpose: string }
}

/** Read-only request options shown on {@link SendSnapshot.request}. */
export interface SendRequestView {
  requestType?: "quota" | "title" | "conversation"
  tools?: ReadonlyArray<{ name: string; description?: string; input_schema: unknown }>
  maxTokens?: number
  thinking?: { type: "adaptive"; display?: "summarized" | "omitted" } | false
  outputConfig?: { effort?: string; format?: { type: string; schema?: unknown } }
  temperature?: number
}

/** Pre-tool payload threaded on `tool.willInvoke` / {@link LifecyclePort.beforeTool}. */
export interface ToolWillInvokePayload {
  /** Tool name as the model requested, e.g. `"Edit"`, `"Bash"`. */
  tool: string
  /** `tool_use` id (join key for the matching `tool_result`). */
  toolUseId: string
  /** Parsed tool input; listeners may rewrite fields (updatedInput). */
  input: Record<string, unknown>
  /** Working directory at invocation time. */
  cwd: string
  /** When set, this call runs inside a delegated worker. */
  agentId?: string
  /** Lead session id when `agentId` is set. */
  leadSid?: string
  /** Session id, when known. */
  sid?: string
  /** Active agent mode id, when a mode is active. */
  agentMode?: string
}

/**
 * What {@link LifecyclePort.afterTool} returns: the (possibly augmented)
 * post-tool payload, plus the context texts the `tool.didInvoke`
 * listeners returned. Tool channels ignore the entry position, so the
 * adapter gives plain texts. The tool round appends them to the result.
 */
export type ToolDidInvokeResult = ToolDidInvokePayload & { additionalContext?: string[] }

/** One finished tool call in a batch (for `tool.didBatch`). */
export interface ToolBatchItem {
  tool: string
  toolUseId: string
  ok: boolean
}

/**
 * Chain payload for `tool.didBatch`: one tool round finished.
 *
 * A listener can halt the loop (`{halt: true}`), or return
 * `additionalContext`. Each context entry becomes one
 * `<ma::agent::policy>` text block in the user message of the next model
 * request, after the tool results (the entry position is ignored).
 */
export interface ToolDidBatchPayload {
  results: ToolBatchItem[]
  /**
   * The 1-based index of this tool round in the current run. Round 1 is
   * the first model response of the run that asked for tools. Each model
   * response of the run counts as one round, so a retry of the same
   * request does not count, and a round that only continued the turn (a
   * `turn.willStop` halt, a queued mode switch) does count. A `resume` run
   * continues the count of the paused turn. A new run starts at 1 again.
   */
  round: number
  /**
   * A listener sets it to true to end the run after this batch as
   * `completed`, with no more model request. A `halt` ends the run as
   * `failed`.
   */
  endRun?: boolean
}

export interface CompactWillRunPayload {
  reason: "manual" | "auto" | "exceeded"
  preferRemote?: boolean
  messagesBefore: number
  /** Session id, when known. */
  sid?: string
  /** Active agent mode id, when a mode is active (not the compact engine `mode`). */
  agentMode?: string
}

export interface CompactDidRunPayload {
  reason: "manual" | "auto" | "exceeded"
  messagesBefore: number
  messagesAfter: number
  compactKind: "remote" | "local"
}

export interface SessionLifecyclePayload {
  sid?: string
  cwd?: string
  model?: string
}

/**
 * Payload of `turn.didEnd` / `turn.aborted` ({@link LifecyclePort.turnEnd}).
 * Core fills the optional facts at every end of an `AgentCore.run`, also on
 * an abort and an error. A host that emits the channel itself may omit them.
 */
export interface TurnEndPayload {
  ok: boolean
  aborted?: boolean
  error?: string
  /**
   * How the run ended: the `outcome` that the run returns or reports. `ok` is
   * true for `completed` and also for `truncated`. The SIGTERM wrap-up has
   * `aborted: true` and the outcome `truncated`. A reader must accept an
   * absent value (an older core, or a host that emits the channel itself) and
   * a value that it does not know. It must not show either one as a success.
   */
  outcome?: TurnOutcome
  /**
   * Why the last reply is not complete. Only with the outcome `truncated`, and
   * absent for the SIGTERM wrap-up. The values are those of
   * {@link WireStopCause}. A reader must accept a value that it does not know.
   */
  truncatedReason?: Extract<WireStopCause, { kind: "truncated" }>["reason"]
  /**
   * The stop reason of the reply that ended the run: the value of its
   * `turn_completed` event, as in the cli result line. `error` is also a
   * reason that core does not know. `null`: the server gave none. Absent when
   * that reply has no `turn_completed` event (the output limit cap, a cut
   * stream) and when no reply ended the run (failed, waiting, aborted, the
   * wrap-up). The outcome `completed` is a clean end only with `end_turn`,
   * `stop_sequence`, or `tool_use` when a tool ended the run. With
   * `refusal` or `content_filter` it is a refusal, not a success.
   */
  stopReason?: StopReason | null
  /**
   * Summed usage of the main-turn model responses of this run. Side calls
   * (titles, quota) and live forks are not in it: each reports its own
   * usage. Absent when no response reported usage.
   */
  usage?: CanonicalUsage
  /** Wall time of the run, in ms, from its start to this end. */
  durationMs?: number
  /** Price of {@link usage} in USD. Absent when a model of the run has no price. */
  costUsd?: number
  /** The `source` run option (`AgentCore.run`, `SessionRunOptions`), for example `"memory-summary"`. */
  source?: string
}

export interface CwdDidChangePayload {
  from: string
  to: string
}

export interface InstructionsDidLoadPayload {
  source: string
  path?: string
}

export interface SubagentWillSpawnPayload {
  task: string
  model?: string
  isolation?: string
  depth: number
  leadSid: string
  type?: string
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// LifecyclePort
// ---------------------------------------------------------------------------

/**
 * Host-injected policy / observation seams for the conversation engine.
 *
 * All methods are optional on the no-op default; AgentCore calls only the
 * methods it needs. Implementations must be non-throwing at the port boundary
 * (adapters absorb HookBus listener errors).
 */
export interface LifecyclePort {
  /** Rewrite or block one mid-turn queue batch before media resolution (`prompt.willInject`). */
  beforeQueuedPrompt?(payload: { text: string }): Promise<PolicyDecision<{ text: string }>>

  /** Before a user prompt starts a new turn (Tier 2 often owns this). */
  beforeTurn?(payload: TurnWillStartPayload): Promise<PolicyDecision<TurnWillStartPayload>>

  /**
   * The loop is about to end a turn with no pending tool calls
   * (`turn.willStop`). A deny continues the turn: the reason and the
   * decision's `additionalContext` become a continuation note. `signal` is
   * the turn signal: the listeners get it, so a slow stop hook ends when the
   * turn aborts.
   */
  beforeTurnStop?(
    payload: TurnWillStopPayload,
    signal?: AbortSignal,
  ): Promise<PolicyDecision<TurnWillStopPayload>>

  /**
   * A session starts (`session.willStart`). It cannot block (a halt is
   * ignored). The returned lines go into the next user message as session
   * context.
   */
  sessionWillStart?(
    payload: SessionWillStartPayload,
  ): Promise<{ additionalContext: HookContextEntry[] }>

  /**
   * Before the transport sends; rewrite messages/system or deny (no network).
   * Also runs for compaction requests (local summary and remote compact).
   *
   * Listeners must return NEW objects for anything they change and must
   * never mutate the snapshot in place. `payload.messages` is only a shallow
   * copy: its message and block objects are the live history, so an in-place
   * edit changes the session history (and any compact checkpoint) too.
   */
  beforeSend?(payload: SendSnapshot): Promise<PolicyDecision<SendSnapshot>>

  /** After the transport accepts a stream (observation). */
  afterSend?(payload: SendSnapshot): void | Promise<void>

  /** After mode/CLI gate, before tool IO — deny or rewrite input. */
  beforeTool?(payload: ToolWillInvokePayload): Promise<PolicyDecision<ToolWillInvokePayload>>

  /**
   * True when an approval gate (a `failClosed` hook) is on the beforeTool
   * chain. The tool round then denies when the chain path throws, and
   * never runs the tool with the original input.
   */
  hasFailClosedToolHook?(): boolean

  /**
   * After a tool returns — augment findings/notes. Same shape as the
   * `tool.didInvoke` chain payload, plus the optional listener
   * `additionalContext` that the tool round appends to the tool result.
   */
  afterTool?(payload: ToolDidInvokePayload): Promise<ToolDidInvokeResult>

  /**
   * After a batch (all tool calls of one round), before the next model call.
   * Halt stops the loop. The decision's `additionalContext` joins the next
   * request as user text. `signal` is the turn signal: the listeners get it
   * in `ctx.abort`, so a slow listener ends when the turn aborts.
   */
  afterToolBatch?(
    payload: ToolDidBatchPayload,
    signal?: AbortSignal,
  ): Promise<PolicyDecision<ToolDidBatchPayload>>

  beforeCompact?(payload: CompactWillRunPayload): Promise<PolicyDecision<CompactWillRunPayload>>
  afterCompact?(payload: CompactDidRunPayload): void | Promise<void>

  sessionStart?(payload: SessionLifecyclePayload): void | Promise<void>
  sessionEnd?(payload: SessionLifecyclePayload): void | Promise<void>

  turnEnd?(payload: TurnEndPayload): void | Promise<void>
  turnFailed?(payload: TurnEndPayload): void | Promise<void>

  cwdDidChange?(payload: CwdDidChangePayload): void | Promise<void>
  instructionsDidLoad?(payload: InstructionsDidLoadPayload): void | Promise<void>

  beforeSubagentSpawn?(
    payload: SubagentWillSpawnPayload,
  ): Promise<PolicyDecision<SubagentWillSpawnPayload>>
}

/** Always-allow / no-op lifecycle. Safe default when no plugins are loaded. */
export const NOOP_LIFECYCLE: LifecyclePort = {
  async beforeTurn(payload) {
    return allowDecision(payload)
  },
  async beforeTurnStop(payload) {
    return allowDecision(payload)
  },
  async sessionWillStart() {
    return { additionalContext: [] }
  },
  async beforeSend(payload) {
    return allowDecision(payload)
  },
  async beforeTool(payload) {
    return allowDecision(payload)
  },
  async afterTool(payload) {
    return payload
  },
  async afterToolBatch(payload) {
    return allowDecision(payload)
  },
  async beforeCompact(payload) {
    return allowDecision(payload)
  },
  async beforeSubagentSpawn(payload) {
    return allowDecision(payload)
  },
}

/**
 * The typed error of a denied decision on `hook` (spec R-ERR-CLS-9). Its
 * fields are the deny facts: the plugin reason (absent when ""), the
 * halting plugin id, the failure facts, and the context texts. Call it only
 * when {@link isDenied} is true.
 */
export function deniedError<T>(
  hook: LifecycleDeniedHook,
  d: PolicyDecision<T>,
  extra?: { tool?: string },
): LifecycleDeniedError {
  const reason = d.action === "allow" ? "" : d.reason.trim()
  const pluginId = d.action === "allow" ? undefined : d.pluginId
  const failure = d.action === "allow" ? undefined : d.failure
  return new LifecycleDeniedError({
    hook,
    ...(reason !== "" ? { reason } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(extra?.tool !== undefined ? { tool: extra.tool } : {}),
    ...(failure !== undefined ? { failure } : {}),
    additionalContext: collectAdditionalContext(d),
  })
}

/** Merge additionalContext texts from a decision into a notes array. */
export function collectAdditionalContext<T>(d: PolicyDecision<T>): string[] {
  return cleanHookContext(d.additionalContext)
}
