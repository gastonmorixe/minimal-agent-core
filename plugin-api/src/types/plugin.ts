/**
 * Plugin public types.
 *
 * Author-facing surface for writing plugin handler modules. These types
 * are also used internally by the loader and dispatcher. Nothing in this
 * file has runtime behavior — it's a types-only module.
 *
 * Wave D-1: this module MOVED here from `src/plugins/types.ts` into the leaf
 * contract package `@minimal-agent/core/plugin-api/types/plugin`, so plugins can
 * depend on the author-facing surface without reaching into `src/`. The old
 * `src/plugins/types.ts` is now a re-export shim. The two host references
 * (`PluginLogger`, `PluginHost`) point at package-local, type-only structural
 * copies (`./logger.ts`, `./host-capabilities.ts`); the runtime that backs them
 * (the diagnostic bus, the capability-host factory) stays in `src/`.
 *
 * @module types/plugin
 */

import type { MediaHints } from "../llm/canonical-messages.ts"
import type { TerminalKit } from "../utils/style-slots.ts"
import type { ArgSpec, ExampleSpec, ManifestCli } from "./cli-contract.ts"
import type { PluginHost } from "./host-capabilities.ts"
import type { PluginLogger } from "./logger.ts"
import type {
  SidebandApi,
  SidebandDisplay,
  SidebandDisplayMode,
  SidebandNode,
  SidebandReader,
} from "./sideband.ts"
import type { HostPolicySnapshot, StartupProfile } from "./startup-profile.ts"

// Re-export for plugin authors; they can `import type { PluginLogger }
// from "@minimal-agent/core/plugin-api/types/plugin"` without reaching into the
// host's diagnostic bus.
export type { PluginLogger } from "./logger.ts"

// Re-export for hook authors: the item type of `additionalContext` in a
// `chain` hook result (`string` or `{ text, position }`).
export type { HookContextEntry } from "./hook-context.ts"

// ---------------------------------------------------------------------------
// Trigger shapes
// ---------------------------------------------------------------------------

/**
 * The `ui.terminal` capability that the terminal host grants through
 * `ctx.tui` to UI entries only (S35). Headless entries (tools, hooks,
 * events, fragments, commands) never get it.
 */
export interface TerminalUiCapability {
  /** The capability name. */
  readonly capability: "ui.terminal"
  /** Terminal width in columns at call time. */
  readonly columns: number
  /** The host palette as JSON, for `configureSgr`. */
  readonly paletteJson: string
  /**
   * The display helpers of the terminal host (S41). A `ui.setup` module
   * passes it to `StyleSlots.install` (`plugin-api/utils/style-slots`).
   */
  readonly kit: TerminalKit
}

/** The context of a `ui.setup` module call (S41). Only the terminal host calls it. */
export interface UiSetupContext {
  /** The `ui.terminal` capability. */
  readonly tui: TerminalUiCapability
  /** The plugin id. */
  readonly pluginId: string
  /** Plugin package directory (absolute). */
  readonly packageDir: string
}

/**
 * The default export of a `ui.setup` module (S41). The terminal host calls
 * it once, after core loaded the headless part of the plugin.
 */
export type UiSetupHandler = (ctx: UiSetupContext) => void | Promise<void>

/**
 * The `ui` block of a manifest (S31, S35). Core ignores it. The terminal
 * host loads it.
 */
export interface ManifestUiBlock {
  /**
   * One module that the terminal host runs once at load (S41). Its default
   * export is a {@link UiSetupHandler}. It fills the plugin's style slots.
   */
  setup?: ManifestHandlerEntry
  /** Live-area slots: periodic one-line status rows. See {@link ManifestLiveAreaSlot}. */
  liveAreaSlots?: ManifestLiveAreaSlot[]
}

/**
 * The event that activated a handler.
 *
 * `tool` fires when the model emits a `tool_use` block naming a tool the
 * plugin declared. `inline_tag` fires when the stream scanner detects a
 * matching `<ma::emit::NAME ...>...</ma::emit::NAME>` (or self-closing) span in
 * assistant text.
 */
export type TUITrigger =
  | {
      type: "tool"
      /** The tool name the model called. Same as `trigger.tool.name` in the manifest. */
      name: string
      /** Parsed JSON input the model provided. */
      input: Record<string, unknown>
      /** The tool_use id from the wire protocol. */
      tool_use_id: string
      /**
       * The answer of the model that this call came in. Each tool call of one
       * answer has the same value, also when core runs the call again after
       * `recover()`. Each other answer has a different value, also after a
       * resume and in a sub-agent. The model wrote all the calls of one answer
       * before it saw a result of them. Opaque: only compare it for equality.
       * It has no order. Absent: the host does not know the answer.
       */
      answer_id?: string
      /**
       * The input before the core repair (`x-ma-repair`), same shape as
       * `input`, a deep copy. Absent when core repaired no field. A handler
       * reads it to refuse a repaired value for a risky action.
       */
      rawInput?: Record<string, unknown>
    }
  | {
      type: "inline_tag"
      /** Tag name from `<ma::emit::NAME ...>`. */
      name: string
      /** Parsed attribute map. Values are always strings. */
      attrs: Record<string, string>
      /** Raw body text between opener and closer. Empty for self-closing. */
      body: string
      /** True if the tag was self-closing (`<ma::emit::NAME ... />`). */
      self_closing: boolean
    }

// ---------------------------------------------------------------------------
// Agent context (shared identity)
// ---------------------------------------------------------------------------

/**
 * Immutable snapshot of the main agent's per-process identity, shared
 * with every plugin handler regardless of trigger shape.
 *
 * The agent constructs ONE `AgentContext` at boot (in the host entry point via
 * {@link createAgentContext}) and threads the same object through every
 * dispatch path: tool handlers (`TUIContext.agent`), prompt fragments
 * (`PromptFragmentContext.agent`), event subscribers
 * (`EventHandlerContext.agent`), hook subscribers (`HookHandlerContext.agent`),
 * and live-area slots (`LiveAreaHandlerContext.agent`).
 *
 * For subprocess handlers the same values arrive as environment variables
 * produced by {@link agentContextToEnv}: `MINIMAL_AGENT_SESSION_ID`,
 * `MINIMAL_AGENT_PID`, `MINIMAL_AGENT_MODEL`, `MINIMAL_AGENT_VERSION`.
 * The two surfaces are kept in lockstep by the loader and are never
 * constructed independently.
 *
 * Every field is declared `readonly` AND the factory output is
 * `Object.freeze`-d so a misbehaving plugin cannot mutate the shared
 * object and bleed state into a sibling handler.
 *
 * @see createAgentContext for the validating factory.
 * @see agentContextToEnv / agentContextFromEnv for the env-var bridge.
 */
export interface AgentContext {
  /**
   * Per-process UUID v4 — the same value `metadata.getSessionId()`
   * returns. Stable identity of "this run". Plugins like `tasks` and
   * `memory` use it to namespace per-session storage.
   */
  readonly sessionId: string
  /**
   * Agent process id (the Bun process running the agent). Stable for
   * the session. Useful for `ps`, `kill`, log correlation, and
   * cooperative file locking (the lock holder records the pid).
   */
  readonly pid: number
  /**
   * Resolved model id the agent will send on the wire, e.g.
   * `"claude-opus-4-7[1m]"`. Plugins like `quota-status` use this to
   * pick the right context-window label.
   */
  readonly model: string
  /**
   * Agent semver from `package.json` (e.g. `"0.1.0"`). Plugins can
   * include it in diagnostics or gate on minimum agent versions.
   */
  readonly version: string
}

// ---------------------------------------------------------------------------
// Live model capability snapshot
// ---------------------------------------------------------------------------

/**
 * A point-in-time, serializable description of the agent's CURRENT model and
 * what it can do. Returned by {@link TUIContext.queryModelInfo}.
 *
 * Unlike {@link AgentContext} (frozen at boot), this is computed by the host
 * at the moment a handler calls `queryModelInfo()`, so it always reflects the
 * model the agent will send on the NEXT request : correct across mid-session
 * model/provider switches and after a resume. The host fills it from the shared
 * model registry that provider plugins populate, so a plugin reading it stays
 * fully decoupled from any specific provider.
 */
export interface ModelInfoSnapshot {
  /** Resolved model id the agent will send next, e.g. `"claude-opus-4-8[1m]"`. */
  modelId: string
  /** Human-friendly model name, or the id when unknown. */
  displayName: string
  /** Owning provider id, e.g. `"anthropic"`, `"openai"`. */
  providerId: string
  /** API surface, e.g. `"anthropic-messages"`, `"openai-responses"`. */
  surfaceId: string
  /** Training knowledge cutoff (ISO date / `YYYY-MM`), when known. */
  knowledgeCutoff?: string
  /** Max input tokens. */
  contextWindow: number
  /** Max output tokens per response. */
  maxOutputTokens: number
  /** Input modalities the model accepts (beyond text). */
  modalities: { image: boolean; audio: boolean; pdf: boolean; video: boolean }
  /**
   * Accepted input formats per kind (short labels such as `png`, `pdf`,
   * `mp3`), from the model's resolved input MIME list. A kind is absent when
   * the model accepts none of its formats.
   */
  acceptedInput: { images?: string[]; documents?: string[]; audio?: string[]; video?: string[] }
  /** Reasoning support. */
  thinking: { adaptive: boolean; extended: boolean; visible: boolean; interleaved: boolean }
  /** Effort levels the model accepts + the default. */
  effort: { levels: string[]; default: string }
  /** Prompt-caching support. */
  caching: { explicit: boolean; automatic: boolean; ttls: string[]; reportsCacheHits: boolean }
  /** Tool/function-calling support headline. */
  tools: { userDefined: boolean; parallel: boolean }
  /** Server-hosted tool ids the provider exposes (web_search, …). */
  serverTools: string[]
  /** Per-million-token USD pricing. */
  pricing: {
    inputPerMTok: number
    outputPerMTok: number
    cacheWritePerMTok: number
    /** 1 hour TTL cache write rate, when the provider has a TTL tier. */
    cacheWrite1hPerMTok?: number
    cacheReadPerMTok: number
  }
  /** True when the id resolved in the registry; false = unknown (defaults used). */
  resolved: boolean
}

/**
 * The live target of the session at call time: the credential, provider,
 * model and effort of its NEXT model request. Returned by
 * {@link TUIContext.queryTarget}. It changes when the user switches the
 * target during the session, so read it at each use and do not keep it.
 */
export interface TargetSnapshot {
  /** Named credential of the provider. Absent: the provider default. */
  credentialName?: string
  /** Provider id. Absent when the host set none. */
  providerId?: string
  /** Model id, in the form the session sends. */
  model: string
  /** Reasoning effort. Absent: the model default. */
  effort?: string
}

// ---------------------------------------------------------------------------
// Sub-agent model recommendations (provider-owned, model/provider-agnostic)
// ---------------------------------------------------------------------------

/**
 * One provider-owned recommendation of which model + settings suit an abstract
 * sub-agent ROLE. The delegation plugin speaks only in roles (it never names a
 * vendor SKU); the ACTIVE provider maps a role to a concrete model it actually
 * serves, and decides the model-specific knobs (effort, thinking). Returned by
 * {@link TUIContext.recommendSubagentModels}, which the host fills from the
 * shared registry + the active provider's optional port, so a plugin reading it
 * stays fully decoupled from any specific provider.
 *
 * Roles are an open, documented vocabulary (not an enum, to avoid coupling):
 * - `"scout"`: fast/cheap-leaning, bounded read/search work.
 * - `"balanced"`: general implementation / planning.
 * - `"deep"`: heavier reasoning — review, forensic mining, hard problems.
 * A provider MAY map several roles to the same model, or omit roles it has no
 * good fit for (the plugin then falls back to the lead's own model).
 */
export interface SubagentModelRecommendation {
  /** Abstract capability tier this recommendation is for (e.g. `"scout"`). */
  role: string
  /** A concrete model id the active provider serves for this role. */
  modelId: string
  /** Provider-chosen reasoning effort for this role, when applicable. */
  effort?: string
  /** Provider-chosen thinking toggle for this role, when applicable. */
  thinking?: boolean
}

/**
 * A provider's cheap "utility" model for short side calls (session titles,
 * summaries). Returned by the optional adapter method
 * `recommendUtilityModel()`. Pure data: no network.
 */
export interface UtilityModelRecommendation {
  /** A registered model id of THIS provider. */
  modelId: string
  /** `"none"` ⇒ the model has no JSON-schema output; title plugins make no call. */
  structured: "json_schema" | "none"
  /** True when the adapter maps `thinking: "off"` for this model. */
  thinkingOff?: boolean
  /** Provider-chosen reasoning effort for the utility call. Absent ⇒ the core sends no effort. */
  effort?: "low" | "medium" | "high"
  /**
   * Stream mode of the utility call. `"off"` ⇒ the adapter accepts a
   * non-stream request for this model and credential. `"required"` ⇒ the core
   * sends `stream: true` and drains the stream. Absent ⇒ `"required"`.
   */
  stream?: "off" | "required"
}

// ---------------------------------------------------------------------------
// Run mode
// ---------------------------------------------------------------------------

/** How the host process runs. `subagent` wins over the other modes. */
export type RunMode = "repl" | "one-shot" | "stream-json" | "host" | "subagent"

/**
 * Run-mode fact given to plugin contexts (`ctx.run`). The CLI computes it;
 * a host that does not compute it leaves `ctx.run` undefined.
 */
export interface RunModeFact {
  mode: RunMode
  /** True only for `"repl"` with stdin and stdout on a TTY. */
  interactive: boolean
  /** Set when this process is a sub-agent worker. */
  subagent?: { id: string; role?: string; leadSid?: string }
  /** The live session provider (not the boot model). */
  providerId?: string
  /** `--dry-run`: plugins must not make network side calls. */
  dryRun?: boolean
  /**
   * The live target of the session (not the boot model), read at dispatch
   * time, so it follows a `/model` switch. Absent on a host with no target.
   */
  target?: TargetSnapshot
}

/** A host event that cancels pending delivery for one schedule instance. */
export interface ScheduleCancelPayload {
  sessionId: string
  id: string
  instanceKey: string
}

/** A `prompt.inject` request. Only recurring checks carry schedule metadata. */
export interface PromptInjectPayload {
  text: string
  source?: string
  /** Keep this prompt out of a running turn. */
  ownTurn?: boolean
  /** Ordinary prompts only. Requires a nonblank source and a nonblank key of at most 128 UTF-16 units. */
  coalesceKey?: string
  sessionId?: string
  schedule?: {
    id: string
    instanceKey: string
    delivery: "latest" | "all"
    triggeredAt: number
  }
}

/**
 * Origin of the text in a `prompt.submitted` payload (`payload.source`).
 * `user` = typed by the user; `command` = an unhandled command line sent as
 * a prompt; `expand` = expanded command or skill text; `recovery` = a
 * context-recovery retry; `continue` = `/continue`; `inject` = text from a
 * `prompt.inject` emit (for example an intercom, background-job, sub-agent,
 * cron or cloud wake). Absent on older hosts.
 */
export type PromptSource = "user" | "command" | "expand" | "recovery" | "continue" | "inject"

/**
 * Payload of the `prompt.submitted` event
 * (`EventHandlerContext<PromptSubmittedPayload>`). `source` is absent on
 * older hosts: a consumer that needs typed text only must treat an absent
 * `source` as "not user".
 */
export interface PromptSubmittedPayload {
  /** The prompt text (for `expand`, the expanded text). */
  text: string
  /** The working directory at submit time. */
  cwd: string
  /** The session id, or `null` when the host has no session yet. */
  sid: string | null
  exit: "submitted" | "canceled"
  /** Position of the prompt in the host queue. */
  queuePos: number
  /** Origin of the text (see {@link PromptSource}). */
  source?: PromptSource
  /**
   * The raw source of a `prompt.inject` emit (for example `"memory-summary"`
   * or `"cron:abc"`), with no prefix. Set only when `source` is `"inject"`
   * and the emit named a source. `source` stays `"inject"`. Absent on older
   * hosts.
   */
  injectSource?: string
}

/**
 * Payload of the `editor.submitted` event
 * (`EventHandlerContext<EditorSubmittedPayload>`).
 *
 * The two submit events have different contracts:
 * - `prompt.submitted` = a prompt entered the turn queue (any origin, see
 *   `source`: typed, expanded, injected, recovery, `/continue`).
 * - `editor.submitted` = the user submitted a line in the interactive editor
 *   (typed input only). Plugins that need user input, such as history, must
 *   use it. Headless prompts, `prompt.inject`, recovery, `/continue` and
 *   command expansion never emit it.
 */
export interface EditorSubmittedPayload {
  /** The raw line as the user typed it, before slash-command dispatch or expansion. */
  text: string
  /** The working directory at submit time. */
  cwd: string
  /** The session id, or `null` when the host has no session yet. */
  sid: string | null
  /** Submit time (ISO 8601). */
  submittedAt: string
}

/** Payload of `work.didChange`. Observation only. */
export interface WorkDidChangePayload {
  sid: string | null
  state: "active" | "idle"
  /** Same value for one start and its end. */
  workId: number
}

/** A consumer must accept a kind that it does not know. */
export type WaitKind = "question" | "permission" | "auth" | (string & {})

/** Payload of `wait.didChange`: the run waits for the user. */
export interface WaitDidChangePayload {
  sid: string | null
  waitId: string
  kind: WaitKind
  state: "open" | "closed"
}

/** Payload of `background.didChange`: the full count of one source. */
export interface BackgroundDidChangePayload {
  sid: string | null
  /** The owner, for example `sub-agents`. */
  source: string
  /** Running items that will start a new turn when they end. */
  waking: number
}

// ---------------------------------------------------------------------------
// Handler context
// ---------------------------------------------------------------------------

/** Live state of a tool call. `retryAt` is the next attempt time in Unix milliseconds. */
export type ToolProgress =
  | { phase: "running" }
  | {
      phase: "retrying"
      reason: "rate_limit" | "outage" | "network"
      retry: number
      retryAt: number
    }

/**
 * Runtime context passed to a module handler's default export.
 *
 * Subprocess handlers receive an equivalent shape as a JSON object on stdin.
 */
export interface TUIContext {
  /** Only the schedule plugin can cancel a pending check in the current session. */
  cancelSchedulePrompt?(payload: { id: string; instanceKey: string }): void
  /** Send live progress for this tool call only. Not part of the tool result. */
  progress?: (progress: ToolProgress) => void
  /** What triggered this handler. */
  trigger: TUITrigger
  /** Plugin package directory (absolute). Use as the base for relative paths. */
  packageDir: string
  /**
   * The agent's current working directory. A subprocess handler starts in a
   * neutral folder, not here: it reads this value from `MINIMAL_AGENT_CWD`.
   */
  cwd: string
  /** Plugin-scoped environment. The loader injects `TUI_PLUGIN_PROTOCOL=1`. */
  env: Record<string, string>
  /** Aborts when the turn is canceled or the per-call timeout fires. */
  abort: AbortSignal
  /**
   * Terminal stdout handle for interactive tool-call handlers. Present only
   * when the host gives its streams (`PluginLoaderOptions.handlerStdio`).
   * A headless host gives none.
   */
  stdout?: NodeJS.WriteStream
  /** Terminal stdin handle for interactive tool-call handlers. Same rule as `stdout`. */
  stdin?: NodeJS.ReadStream
  /**
   * Debug log stream.
   *
   * @deprecated Prefer `log` for structured diagnostics. `stderr` writes
   * land in the compositor's scrollback (in-process) which is exactly
   * the spam-above-the-prompt failure mode we want to avoid. Kept for
   * backwards compatibility; remove in a future cut. Present only when the
   * host gives its streams, the same as `stdout`.
   */
  stderr?: NodeJS.WriteStream
  /**
   * Plugin-scoped diagnostic logger. Source is auto-prefixed with this
   * plugin's id. Events route to the file log (`~/.minimal-agent/logs/...`),
   * the TUI "last warn / last error" surface, and (opt-in) stderr.
   *
   * Use this for ANY warning / error / info that the user or operator
   * might care about. Don't write to `stderr` for diagnostics — it
   * pollutes scrollback.
   */
  log: PluginLogger
  /**
   * Main-agent identity (session id, pid, model, version). Frozen at
   * agent boot, shared across every plugin context. See {@link AgentContext}.
   *
   * Optional only for the legacy back-compat path (tests that construct
   * a `PluginLoader` without supplying `agent`); production calls always
   * carry it. Plugins that depend on it should narrow with
   * `if (!ctx.agent) return …` rather than the non-null assertion.
   */
  agent?: AgentContext
  /**
   * Run-mode fact (see {@link RunModeFact}), resolved at dispatch time with
   * the same rule as for event and hook handlers. `undefined` on older hosts,
   * and when the host gives no fact and the process is not a sub-agent worker.
   */
  run?: RunModeFact
  /** Prompt template access. Absent when the host wires no provider. */
  prompts?: PluginPromptsContext
  /**
   * Query the agent's CURRENT model + capabilities, computed live at call
   * time (see {@link ModelInfoSnapshot}). Unlike {@link agent} (frozen at
   * boot), this reflects mid-session model/provider switches and resume.
   *
   * Optional + in-process only: present for module handlers when the host
   * wired a provider; `undefined` for subprocess handlers and back-compat
   * callers. Consumers MUST narrow (`const info = ctx.queryModelInfo?.()`).
   */
  queryModelInfo?: () => ModelInfoSnapshot | undefined
  /**
   * The ACTIVE provider's recommendations of which model + settings suit each
   * abstract sub-agent role (see {@link SubagentModelRecommendation}). The host
   * fills this from the live model's provider + the shared registry, so a
   * delegation plugin can map a worker's role to a concrete model WITHOUT
   * importing the registry or any provider (full decoupling, same pattern as
   * {@link queryModelInfo}).
   *
   * Returns `[]` when the active provider offers no recommendations (the caller
   * then falls back to the lead's own model). Optional + in-process only;
   * `undefined` for subprocess handlers and back-compat callers. Consumers MUST
   * narrow (`const recs = ctx.recommendSubagentModels?.() ?? []`).
   */
  recommendSubagentModels?: () => SubagentModelRecommendation[]
  /**
   * Live host policy at call time: the active mode id, every mode with its
   * flattened allow/deny tool names, and the host tool name policy
   * (`--tools` / `--no-tools`). A delegation plugin uses it to clamp a
   * worker's mode and tools to the lead's.
   *
   * Optional + in-process only. `undefined` when the host did not wire it.
   * Consumers MUST narrow (`const snap = ctx.queryHostPolicy?.()`).
   */
  queryHostPolicy?: () => HostPolicySnapshot | undefined
  /**
   * The live target of the session (see {@link TargetSnapshot}). A
   * delegation plugin reads it at each spawn, so a worker gets the
   * credential, provider, model and effort the lead uses now.
   *
   * Optional + in-process only. Present only in a host with ONE session for
   * each process. A host with more sessions in one process does not wire
   * it, because the value would be the target of a different session.
   * Consumers MUST narrow (`const target = ctx.queryTarget?.()`).
   */
  queryTarget?: () => TargetSnapshot | undefined
  /**
   * The startup profile this host wrote for its own session (final values
   * after CLI, env, and config precedence) and the path of that file. A
   * delegation plugin passes the path to a child with `--startup-profile`.
   *
   * Optional + in-process only. `undefined` when the host wrote no profile.
   */
  startupProfile?: () => { path: string; profile: StartupProfile } | undefined
  /**
   * Frozen capability host carrying ONLY the namespaces this plugin's
   * manifest declared in `capabilities: [...]` (deny-by-default; see
   * {@link ManifestFile.capabilities}). The decoupled way for a plugin to
   * read host data: instead of importing `src/...`, the plugin re-declares
   * the slice it consumes as a local structural interface and narrows at
   * runtime (`if (!ctx.host?.sessions) return error`).
   *
   * Optional + in-process only: `undefined` for subprocess handlers, for
   * plugins that declared no capabilities, and for back-compat callers.
   */
  host?: PluginHost
  /**
   * Await a HookBus `chain` channel (policy veto/rewrite). Optional —
   * present for in-process module handlers when the loader wired Hooks.
   * Returns `{ payload, halted, reason? }`. Used by e.g. sub-agents for
   * `subagent.willSpawn`. Subprocess handlers leave this undefined.
   */
  emitChain?: <T>(
    channel: string,
    payload: T,
  ) => Promise<{ payload: T; halted: boolean; reason?: string }>
  /**
   * The one sideband API of the session (design step 5): the same object as
   * the loader `sideband()`. With no codec plugin, `ready` is false. The
   * loader always sets it. Optional in the type, so a test can build a
   * context without it.
   */
  sideband?: SidebandApi
}

// ---------------------------------------------------------------------------
// Handler result
// ---------------------------------------------------------------------------

/**
 * One binary file that a plugin tool gives back with its `tool_result`
 * (see the `attachments` field of {@link TUIResult}).
 */
export type ToolAttachment = {
  /** The raw bytes of the file. Core finds the type from the magic bytes. */
  bytes: Uint8Array
  /**
   * The MIME type that the plugin knows, for example `image/png`. A hint
   * only: core uses it when the magic bytes give no known type.
   */
  mimeType?: string
  /**
   * A short name of the file for the model, for example `screenshot`. Core
   * trims it, cuts it to 80 characters, and puts it in the `label` attr of
   * the `binary-result` tag (the codec escapes it). The tag shows it only
   * when the loaded `binary-result` kind declares a `label` attr. Else the
   * codec drops it, and the result is the same.
   */
  label?: string
  /**
   * Neutral facts about an image, for example the size of the shown area in
   * points. Core chooses the size and the format. With no hints, the image
   * does not change. The saved file never changes.
   */
  hints?: MediaHints
}

/**
 * The JSON wire form of one {@link ToolAttachment}: the bytes as a base64
 * string. A subprocess handler (any language) sends this form, because JSON
 * has no bytes. Core decodes it before the tool round, with these rules:
 *
 * - `base64` is strict standard base64 (RFC 4648 section 4): only
 *   `A-Z a-z 0-9 + /`, the length a multiple of 4, `=` padding only at the
 *   end. No whitespace, no line breaks, no URL-safe alphabet, no `data:`
 *   prefix. An empty string is not valid.
 * - Core checks the string length BEFORE it decodes. A string longer than
 *   the base64 length of the byte cap (32 MiB of bytes, 44739244
 *   characters) is dropped and never decoded.
 * - A maximum of 8 wire entries for each result. Core drops the wire
 *   entries after the 8th. All the wire entries of one result decode to
 *   64 MiB at most. Core checks it from the base64 lengths before the
 *   decode, and drops an entry that goes over it.
 * - A dropped entry gets a `tool-attachment.invalid` warning (data `tool`,
 *   `index` from 0, `reason`). It keeps its number, so the file name of a
 *   later entry does not change. The tool call does not fail.
 */
export type ToolAttachmentWire = {
  /** The bytes of the file as strict standard base64 (see above). */
  base64: string
  /** The MIME type hint. Same as {@link ToolAttachment.mimeType}. */
  mimeType?: string
  /** A short name of the file. Same as {@link ToolAttachment.label}. */
  label?: string
  /** Neutral facts about an image. Same as {@link ToolAttachment.hints}. */
  hints?: MediaHints
}

/**
 * Handler return value. Shape depends on the trigger and interactivity.
 *
 * - `tool_result` for tool-call triggers: becomes a `tool_result` content
 *   block in the conversation.
 * - `rendered` for inline non-interactive triggers: the ANSI bytes replace
 *   the original tag span in the output stream.
 * - `interactive_result` for inline interactive triggers: the value is
 *   JSON-encoded and injected as a synthetic user message after the
 *   truncated assistant turn.
 */
export type TUIResult =
  | {
      kind: "tool_result"
      content: string
      is_error?: boolean
      /**
       * Body content. Rendered line-by-line between the `┊` connector and
       * the closing `╰` glyph, with the standard `│` gutter. ANSI escapes
       * pass through verbatim and are NOT truncated (unlike `content`).
       *
       * When `displayFooter` is absent, the LAST line of `display` is
       * rewritten to start with `╰` instead of `│` (matching Edit/Write
       * diff rendering).
       */
      display?: string
      /**
       * Header CONTENT slot — fills the position that `formatToolInput(tool)`
       * occupies by default, AFTER the agent-drawn chrome:
       *
       * ```text
       *   ╭ <icon> <label> <displayHeader || formatToolInput(tool)>
       *     ^^^^^^^^^^^^^^                 ^^^^^^^^^^^^^^^^^^^^^^
       *     agent-owned                    plugin-owned slot
       * ```
       *
       * The icon, label, and frame glyphs (`╭`, `┊`, `│`, `╰`) come from the
       * manifest + agent unconditionally. Default input summaries keep a
       * two-space gap after the label (`Bash  $ cmd`); a plugin-supplied
       * `displayHeader` uses a single space so chrome like
       * `IntercomSend → Sergio (id)` does not read as a double gap. A plugin
       * that wants a richer summary than the raw input JSON
       * ("+ added 7 tasks · 0/7" instead of `action="add_many"`) writes it
       * here and the agent splices it into the slot — without losing the
       * tool's identity.
       *
       * Single-line. Empty string is treated as "no content slot, just
       * the chrome" (renders as `╭ <icon> <label>` with no trailing
       * separator).
       */
      displayHeader?: string
      /**
       * Footer CONTENT slot — fills the position after the closing `╰`:
       *
       *   ╰ <displayFooter>
       *
       * When omitted, the last body line of `display` absorbs the `╰`
       * connector. When present, the closer is its own row.
       */
      displayFooter?: string
      /**
       * When `true`, the agent SKIPS its automatic ` · HH:MM:SS` (or
       * ` · Mon DD HH:MM:SS` on day-rollover) time suffix on the tool
       * header. The plugin then owns the time chrome inside its
       * `displayHeader` and can render whatever date/time format it wants.
       *
       * Opt-in: omitted / `false` keeps the legacy behavior of the agent
       * appending the time suffix. Used by the `tasks` plugin so its
       * header carries the full `· YYYY-MM-DD HH:MM:SS` chrome (date +
       * year, single-source-of-truth) without the agent's HH:MM:SS
       * duplicating the time portion. See `plugins/tasks/lib/render.ts`.
       *
       * Setting this also detaches the plugin's tool call from the
       * agent's `ToolTimeTracker` day-rollover state machine — the
       * tracker is not advanced for suppressed calls, so a tasks block
       * doesn't accidentally swallow the rollover signal a later Bash
       * tool would otherwise emit.
       */
      suppressToolTime?: boolean
      /**
       * Binary files that go with the result, for example a PNG screenshot.
       * Optional: a result with no attachments is the same as before.
       *
       * Core saves each attachment in the session blob directory as
       * `<toolUseId>-<n>.<ext>` (`n` is the array position from 1, the
       * extension comes from the magic bytes, else `bin`). The LRU caps of
       * the blob store count these files. Then core sends each attachment
       * through the same media gate as the built-in `Read` tool. An image
       * that the active model accepts goes to the model as an image block
       * after the text. Each attachment also gets a `binary-result` tag with
       * the saved path.
       *
       * Image order: core sends a maximum of 3 image blocks for each tool
       * result, and later entries win the image slots. Put the newest image
       * last. An earlier image gets the tag with its path only.
       *
       * Size: an attachment over 32 MiB (or over the `maxBytesPerSession` of
       * the blob store, when that is lower) is not saved and not sent. The
       * model gets a "too large" text.
       *
       * Subprocess form: a subprocess handler with `output: "json"` (see
       * {@link ManifestHandlerEntry}) prints the result as JSON, and JSON has
       * no `Uint8Array`. So it sends each attachment in the wire form
       * {@link ToolAttachmentWire} (`{base64, mimeType?, label?, hints?}`). Core
       * decodes it to a {@link ToolAttachment} before the tool round. An
       * in-process handler can also send the wire form. A bad wire entry is
       * dropped with a `tool-attachment.invalid` warning and keeps its
       * number. The tool call does not fail. Core ignores any other entry
       * whose `bytes` is not a `Uint8Array`.
       */
      attachments?: ReadonlyArray<ToolAttachment | ToolAttachmentWire>
      /**
       * Facts for the `tool-result` sideband envelope (T2). Optional: a
       * result with no `envelope` keeps the same model text as before.
       *
       * When the result is not an error, not aborted, has no media, and
       * the body is not empty, core wraps the model text (`content` after
       * the clamp) in a node of kind `tool-result` with these facts as
       * attrs. Core sets the `tool` attr itself: a `tool` key here is
       * dropped. Core also drops a key with a bad attr name, a value that
       * is not a string, a finite number, or a boolean, an empty string, a
       * string over `PLUGIN_ANNOTATION_CAPS.attrValueBytes` UTF-8 bytes,
       * and each key after the first `PLUGIN_ANNOTATION_CAPS.attrs`. The
       * codec drops each attr that the kind does not declare.
       *
       * Core does not change `content`. When `content` holds untrusted free
       * text (a web page, a search snippet), the plugin must defang it with
       * `ctx.sideband.neutralize` before it adds its own harness tags. When
       * the body already holds a part of a `tool-result` node, core does not
       * wrap and emits a `tool-result-envelope.skipped` warning.
       */
      envelope?: Readonly<Record<string, string | number | boolean>>
      /**
       * Optional machine-readable infrastructure error code (for example
       * `"capture_timeout"` or `"daemon_unreachable"`). Signals a transient
       * backing-infrastructure failure rather than a model input mistake,
       * enabling bounded tool-layer recovery via an optional module
       * {@link ToolRecover} export.
       */
      infraError?: string
    }
  | { kind: "rendered"; ansi: string }
  | { kind: "interactive_result"; value: unknown }

/**
 * Module-handler default export signature.
 *
 * A handler file must `export default` an async function of this type.
 */
export type TUIHandler = (ctx: TUIContext) => Promise<TUIResult>

/** Headless name of {@link TUITrigger}: the event that activated a tool or inline-tag handler (S31). */
export type ToolTrigger = TUITrigger

/** Headless name of {@link TUIContext}: the context of a tool or inline-tag handler (S31). */
export type ToolHandlerContext = TUIContext

/** Headless name of {@link TUIResult}: what a tool or inline-tag handler returns (S31). */
export type ToolHandlerResult = TUIResult

/** Headless name of {@link TUIHandler}: a tool or inline-tag handler (S31). */
export type ToolHandler = TUIHandler

/**
 * The read-only context a tool's {@link ToolAvailability} predicate sees when
 * the loader decides whether to advertise that tool to the model THIS turn. A
 * deliberately small slice of the full {@link TUIContext}: only the ambient
 * facts a tool needs to gate itself (the process env, the cwd, and the boot
 * {@link AgentContext}). No `trigger` (the tool isn't being invoked yet), no
 * stdio, no abort.
 */
export interface ToolAvailabilityContext {
  /** Process env (includes `MINIMAL_AGENT_*` lineage like sub-agent depth/result-path). */
  env: Record<string, string | undefined>
  /** The agent's working directory. */
  cwd: string
  /** Boot-time agent identity (session id, pid, model). See {@link AgentContext}. */
  agent?: AgentContext
}

/**
 * Optional named export a tool handler module may provide to gate whether the
 * tool is advertised to the model. Returning `false` hides the tool from BOTH
 * the model's tool list AND its system-prompt section for that turn, so a tool
 * that is irrelevant in the current context costs zero tokens and can't be
 * called by mistake. The predicate is evaluated by the loader on every
 * `getExtraTools()` call (once per turn), so it must be cheap and side-effect
 * free; it should key only on process-lifetime-stable facts (env, cwd) to keep
 * the cached system-prompt prefix byte-stable across a session.
 *
 * Dispatch is NOT gated by this: a hidden tool's handler still runs if somehow
 * called (a resumed transcript, a hallucinated name), so the handler keeps its
 * own defensive check. Availability controls ADVERTISEMENT, not execution.
 *
 * A handler module declares it as `export const available: ToolAvailability`.
 * Absent ⇒ the tool is always advertised (the default).
 */
export type ToolAvailability = (ctx: ToolAvailabilityContext) => boolean

/**
 * Context passed to an optional module-handler {@link ToolRecover} export after
 * a tool call fails with `infraError` or a dispatch timeout.
 */
export interface ToolRecoveryContext {
  /** The trigger that failed. */
  readonly trigger: TUITrigger
  /** Machine-readable failure code (`infraError`, or `"timeout"` on dispatch timeout). */
  readonly infraError: string
  /** Consecutive infrastructure failures seen for this tool (including this call). */
  readonly consecutiveFailures: number
  /** Absolute path to the plugin package directory. */
  readonly packageDir: string
  /** Agent working directory. */
  readonly cwd: string
  /** Abort signal bounding the recovery attempt. */
  readonly abort: AbortSignal
  /** Plugin logger. */
  readonly log: PluginLogger
  /** Boot-time agent identity, when available. */
  readonly agent?: AgentContext
}

/** Result returned by an optional module-handler {@link ToolRecover} export. */
export interface ToolRecoveryResult {
  /** True when backing infrastructure was repaired and the failed call may retry once. */
  readonly recovered: boolean
  /** Optional diagnostic detail describing what recovery did. */
  readonly detail?: string
}

/**
 * Optional named export a tool handler module may provide to repair its backing
 * infrastructure (for example recycling a wedged helper daemon) after a timeout
 * or `infraError` result. Bounded to at most one retry per dispatch call.
 */
export type ToolRecover = (ctx: ToolRecoveryContext) => Promise<ToolRecoveryResult>

/**
 * Optional named export a handler module may provide to release resources
 * (such as shared daemon leases) when `PluginLoader.dispose()` runs on shutdown.
 */
export type ToolDispose = () => void | Promise<void>

/**
 * Optional named export of a tool handler module that decides for each call
 * if the call is concurrency-safe. Core calls it after admission, with the
 * input that a hook may have rewritten. It has an effect only when the
 * manifest sets `trigger.tool.concurrencySafe: true` and the handler is not
 * `interactive`. Only a return value of `true` makes the call
 * concurrency-safe. Any other value, or a throw, makes it a serial call.
 * It must be fast and have no side effects.
 *
 * A handler module declares it as
 * `export const concurrencySafe: ToolConcurrencySafe`.
 */
export type ToolConcurrencySafe = (input: Record<string, unknown>) => boolean

// ---------------------------------------------------------------------------
// Manifest types
// ---------------------------------------------------------------------------

/**
 * A parsed plugin manifest: the headless part that core loads (S31).
 *
 * On disk, `manifest.json` has identity fields at the top level, a
 * `headless` block (tools, modes, events, hooks, prompt fragments,
 * commands, host modes, setup), and an optional `ui` block. Core validates
 * and loads the identity fields and the `headless` block only. Core
 * ignores the `ui` block. The terminal host (the CLI) loads it, see
 * {@link ManifestUiBlock}. A legacy flat manifest (no `headless` key)
 * still loads until S41, with one warning when it has UI fields.
 *
 * Every field is validated at load time; the loader logs a descriptive
 * error for a malformed manifest and skips the package.
 */
export interface ManifestFile {
  id: string
  name: string
  /**
   * Optional override for the CamelCase prefix derived from `name`.
   * When set, this value is used verbatim as the tool-name prefix
   * instead of auto-deriving from `name` by word-boundary splitting.
   *
   * Example: `"name": "Chrome CDP"` would derive `ChromeCdp`, but the
   * author can set `camelName: "ChromeCDP"` to keep the acronym uppercase.
   */
  camelName?: string
  version: string
  description: string
  /** Optional relative path to a PROMPT.md file (default: `./PROMPT.md`). */
  prompt?: string
  /**
   * Optional one-time/per-run setup hook. A module handler whose default
   * export is a {@link SetupHandler}: the loader invokes it AFTER load and
   * BEFORE the REPL paints, handing it the managed-binary inventory (see
   * {@link SetupContext.binaries}). The handler returns {@link SetupResult}
   * as DATA (binary install/update requests and/or a halt signal). The host
   * performs every side effect (download with TUI progress, syslog audit,
   * halting boot). A plugin NEVER downloads or installs by itself, and NEVER
   * probes arbitrary filesystem paths. Module handlers only (setup must
   * return structured data the host acts on synchronously). Optional.
   */
  setup?: ManifestHandlerEntry
  /**
   * Async prompt fragments. Each fragment is a producer (subprocess or
   * module) that returns a string to inject into the system prompt. They
   * run in parallel during {@link PluginLoader.load} and are awaited the
   * first time the agent assembles a system prompt
   * ({@link PluginLoader.getPromptBlockAsync}).
   *
   * Fragment results are memoized for the rest of the session (the
   * system prompt sits on a cache breakpoint and must be stable). They
   * are NOT included in the sync {@link PluginLoader.getPromptBlock}
   * (used for the session hash) so that volatile content like the
   * current date doesn't bust resume drift detection.
   *
   * Optional; may be empty.
   */
  promptFragments?: ManifestPromptFragment[]
  /**
   * Tool and inline-tag handlers (`headless.tools` on disk). May be empty.
   */
  tools?: ManifestHandler[]
  /**
   * True when the manifest has a `ui` block (or legacy flat UI entries).
   * Core does not load it. The loader counts it as a contribution, so a
   * UI-only plugin does not get the "declares no contributions" warning.
   */
  declaresUi?: boolean
  /**
   * Named operating modes contributed by this plugin (e.g. ASK, PLAN).
   * See {@link ManifestMode}. Optional; may be empty.
   */
  modes?: ManifestMode[]
  /**
   * Event-bus subscriptions. See {@link ManifestEventSubscription}. The
   * loader installs each entry on the agent's event bus at load time;
   * handlers run asynchronously and never block the caller (see
   * `plugins/event-bus`).
   *
   * Optional; may be empty.
   */
  events?: ManifestEventSubscription[]
  /**
   * Exact `<id>.<name>` events excluded from config hooks via
   * `headless.privateEvents`. A core channel name is a manifest error.
   */
  privateEvents?: string[]
  /**
   * Hook-bus subscriptions. See {@link ManifestHookSubscription}.
   *
   * Hooks differ from `events` in that they participate in the agent's
   * lifecycle pipeline: a `chain`-shape hook can mutate or veto data
   * (e.g. rewrite a message before send, block a tool call); a `stream`
   * hook receives a multicast `AsyncIterable`. See `docs/hooks.md` for
   * the channel catalog and shapes.
   *
   * Each subscription must declare a `permission` matching the
   * channel's required permission, or carry a wildcard
   * (`hooks:turn.*`). The loader rejects manifests that subscribe to
   * channels they don't have permission for. See also {@link permissions}.
   *
   * Optional; may be empty.
   */
  hooks?: ManifestHookSubscription[]
  /**
   * Slash commands contributed by this plugin. Each entry registers a
   * `/<name>` the user can type at the prompt; on submit the host parses
   * the leading `/<name>`, invokes the command's handler with the rest of
   * the line as `argv`, and acts on the returned {@link CommandResult}
   * (expand into a model turn, print a scrollback notice, or nothing).
   *
   * The registry is host-owned (collected here, exposed via the loader)
   * so commands work headlessly even when the `slash-menu` overlay plugin
   * is disabled — the overlay only adds discoverability/autocomplete by
   * reading the same registry through `ctx.listCommands()`. See
   * {@link ManifestCommand}.
   *
   * Optional; may be empty.
   */
  commands?: ManifestCommand[]
  /**
   * Permission grants this plugin requires. Each entry follows the form
   * `hooks:CHANNEL` or `hooks:CHANNEL.*` (wildcard). The loader denies
   * any hook subscription whose channel isn't covered by an entry here.
   *
   * Optional; defaults to `[]`.
   */
  permissions?: string[]
  /**
   * Capability namespaces this plugin requests on the host object it
   * receives as `ctx.host` (e.g. `"sessions:read"`, `"blobs:read"`,
   * `"clock"`). Deny-by-default: only declared namespaces are populated;
   * everything else is `undefined` on the host. The full token list and
   * the per-namespace API shapes live in
   * `src/plugins/host/capabilities.ts` — plugins re-declare the slice
   * they consume as a LOCAL structural interface and must NOT import that
   * module (or anything under `src/`).
   *
   * Optional; defaults to `[]` (no host access).
   */
  capabilities?: string[]
  /**
   * Platform whitelist for the WHOLE plugin (opt-in). When present, the
   * loader skips the entire plugin — every tool, mode, event, hook,
   * fragment, live-area slot, and its PROMPT.md — unless the effective
   * platform is in the list. When absent or empty, the plugin loads on
   * all platforms (the default).
   *
   * Each entry is one of the canonical buckets in `KNOWN_PLATFORMS`
   * (`"macos"`, `"linux"`, `"windows"`); `linux` is the POSIX/UNIX-like
   * bucket and also covers the BSDs, illumos, AIX, etc. The host detects
   * the running platform from `process.platform`; an env var
   * (`MINIMAL_AGENT_PLATFORM`) or CLI flag (`--platform`) overrides the
   * detected value, and `all` bypasses gating entirely.
   *
   * Distinct from {@link ManifestHandler.platforms}: this gates the whole
   * package; that gates a single tool. A tool's own whitelist is ANDed
   * with this one (both must admit the platform for the tool to appear).
   *
   * Optional. Default: all platforms.
   */
  platforms?: string[]
  /**
   * If `true`, this plugin needs `UNSAFE_HOOKS=1` in the environment
   * to load. The loader skips the plugin (with a clear log) when the
   * env var is unset. Use sparingly — meant for plugins that genuinely
   * need to register listeners in the agent priority band, override
   * core behavior, or do other privileged things.
   *
   * Defaults to `false`.
   */
  requiresUnsafeHooks?: boolean
  /**
   * Host-mode contributions. Each entry lets the host hand the WHOLE
   * process to this plugin after full boot (auth, plugins/tools, modes,
   * stores), selected by `--host-mode <id>` matching {@link ManifestHostMode.id}.
   * This is for a long-lived protocol server over stdio (first consumer:
   * the ACP plugin), not a normal tool/mode/hook contribution — it owns
   * stdin and stdout for the run's lifetime, so only one host mode runs
   * per process and the host requires the matching `hostMode:stdio`
   * permission (see {@link ManifestHostMode.permissions}).
   *
   * See `HostModeContext` (`@minimal-agent/core/host-kit/host-mode`) for
   * what the resolved entry's handler receives; that type lives in core
   * (not here) because it carries core's own session/event types, which
   * this leaf package never imports.
   *
   * Optional; may be empty.
   */
  hostModes?: ManifestHostMode[]
  /** Sideband kinds this plugin declares. Optional. */
  sideband?: ManifestSidebandKind[]
  /** Sideband codec this plugin supplies. Optional. */
  sidebandCodec?: ManifestSidebandCodec
  /** Prompt template provider entry. Read raw by the loader. */
  promptTemplate?: ManifestPromptTemplate
  /** System prompt base provider entry. Read raw by the loader. */
  systemPromptBase?: ManifestSystemPromptBase
  /**
   * Error renderers this plugin contributes. The loader registers each one
   * in the host's `ErrorRendererRegistry` under the plugin id. Optional.
   */
  errorRenderers?: ManifestErrorRenderer[]
  /**
   * Synthetic text providers this plugin contributes. The owner is the plugin
   * id. One provider per kind. Optional.
   */
  syntheticText?: ManifestSyntheticText[]
  /**
   * Built-in tool text providers this plugin contributes (`text.tools`).
   * Optional.
   */
  toolText?: ManifestToolText[]
  /**
   * Tool-result transform entry (spec R-API-3). A transform is a function, so
   * the manifest points to a module that exports the declarations, the same
   * way `sidebandCodec` and `promptTemplate` point to a factory. The loader
   * collects it (spec v6.1 D1). The default export of the module is
   * `ToolResultTransformDecl[]` or a factory that returns it.
   *
   * Experimental: the shape can change before it is marked stable.
   *
   * @experimental
   */
  toolResultTransforms?: ManifestToolResultTransforms
  /**
   * Author opt-out: when set to literal `false`, the plugin ships
   * disabled and the loader skips it at discovery time. The user can
   * still flip it back on with `plugins.<id>.enabled = true` in
   * `~/.minimal-agent/config.jsonc` (user config wins over the manifest
   * default, in both directions).
   *
   * Any value other than literal `false` (including missing, `true`,
   * or unrelated truthy values) is treated as ENABLED. The default is
   * "on": authors only need this field when shipping experimental or
   * opt-in plugins.
   *
   * Precedence (loader perspective):
   *   1. User config `enabled === false` → DISABLED, manifest never read further.
   *   2. User config `enabled === true`  → ENABLED (overrides manifest opt-out).
   *   3. Manifest `enabled === false`    → DISABLED.
   *   4. Otherwise                       → ENABLED.
   *
   * Optional. Default `true` (loaded).
   */
  enabled?: boolean
  /**
   * Required-plugin flag (G11). When literal `true`, a request to disable
   * this plugin is refused with a diagnostic, and a project or user copy of
   * the same id wins only when it is also required and provides every
   * contract of the lower-precedence copy. Any other value means `false`.
   *
   * Optional. Default `false`.
   */
  required?: boolean
  /**
   * Contract ids this plugin provides (identifiers only, for example
   * `"sideband.codec"`). The loader checks that every required contract
   * has exactly one provider.
   *
   * Optional. Default empty.
   */
  provides?: string[]
  /**
   * `true` marks the plugin as a pure module that a host may bundle into a
   * compiled binary. Core only types and validates it. Optional. Default
   * `false`.
   */
  embeddable?: boolean
  /**
   * Entry scripts the plugin spawns: script name to a path relative to the
   * package (`{ "runner": "./bin/runner.ts" }`). The self-spawn id of a
   * script is `<manifest id>/<name>`, and a compiled build embeds every
   * declared script for `<binary> __run <id>`. Each name matches
   * `[a-z0-9][a-z0-9_-]*`. Each path stays inside the package. Optional.
   * Absent when the manifest declares none.
   */
  scripts?: Record<string, string>
  /**
   * Validated top-level `cli` block: CLI commands and help sections this
   * plugin adds. The CLI renders help from it. A plugin never renders help.
   * Absent when the manifest has no `cli` block, or when the block is
   * invalid (the parser drops it with a diagnostic and the plugin still
   * loads). See {@link ManifestCli}.
   */
  cli?: ManifestCli
}

/**
 * One host-mode contribution. `id` is matched against `--host-mode <id>`
 * and must be unique across all loaded plugins (first-wins on collision,
 * like {@link ManifestMode}/{@link ManifestCommand}).
 */
export interface ManifestHostMode {
  /** Matched against `--host-mode <id>`. */
  id: string
  /** One-line description (shown by `--help` once the CLI-side flag lands). */
  description: string
  /**
   * Producer of the `HostModeHandler`. Module handlers only (the handler
   * owns raw stdio bytes; a subprocess round-trip would defeat the point).
   */
  entry: ManifestHandlerEntry
  /**
   * Permission grants this host mode requires, beyond the implicit
   * `hostMode:stdio` the loader always requires for any `hostModes` entry
   * (owning the process's stdin/stdout is a large capability). Optional;
   * defaults to `[]`.
   */
  permissions?: string[]
  /**
   * Declared positional arguments, for `--host-mode <id> --help`. A bad
   * list is dropped with a diagnostic. The host mode still loads.
   */
  args?: ArgSpec[]
  /**
   * Example invocations, for `--host-mode <id> --help`. A bad list is
   * dropped with a diagnostic. The host mode still loads.
   */
  examples?: ExampleSpec[]
}

/**
 * One async prompt fragment contributed by a plugin.
 *
 * The producer is either a subprocess that writes the fragment text to
 * stdout, or a module whose default export returns a string. Producers
 * run in parallel at loader-init time, are awaited (with a per-fragment
 * `timeoutMs`) on first prompt assembly, and are memoized thereafter.
 *
 * On timeout the fragment is dropped silently and a diagnostic is logged.
 */
export interface ManifestPromptFragment {
  /** Stable id, unique within the package. */
  id: string
  /** Producer entry. Subprocess receives empty stdin and writes to stdout. */
  handler: ManifestHandlerEntry
  /**
   * Per-fragment deadline. If the producer hasn't resolved by this many
   * ms after first prompt assembly, the fragment is dropped. Defaults to
   * 2000.
   */
  timeoutMs?: number
  /**
   * Insertion order across all fragments and plugins. Lower numbers come
   * first. Defaults to 100.
   */
  order?: number
  /**
   * Where the fragment text lands in the composed system prompt.
   *
   * - `"sessionContext"` (default): folded into the per-plugin
   *   `<ma::sys::…>` section that becomes the trailing session-context
   *   system block (with other plugins).
   * - `"afterInstructions"`: emitted as a **plain markdown** system block
   *   immediately after the cached instructions block and before the
   *   session-context block. No `<ma::sys::…>` wrapper. Use for first-class
   *   guidance that should not appear as a plugin section.
   *
   * Optional. Default `"sessionContext"`. Additional slots may be added later
   * without changing the default (open for extension).
   */
  placement?: "sessionContext" | "afterInstructions"
}

/**
 * Module-handler default export signature for prompt fragments.
 *
 * Returns the fragment text as a string. The loader wraps the call with
 * a timeout; long-running producers should respect `ctx.abort`.
 *
 * A string is data: core sends it unchanged. A {@link PromptTemplateText}
 * is a template: core renders it with its `vars` and `agentHome`.
 */
export type PromptFragmentHandler = (
  ctx: PromptFragmentContext,
) => Promise<string | PromptTemplateText> | string | PromptTemplateText

/**
 * Runtime context passed to a prompt-fragment module handler.
 */
export interface PromptFragmentContext {
  /** Plugin package directory (absolute). */
  packageDir: string
  /** The agent's current working directory at load time. */
  cwd: string
  /** Plugin-scoped environment. The loader injects `TUI_PLUGIN_PROTOCOL=1`. */
  env: Record<string, string>
  /**
   * Agent session id (UUID v4). Same value `metadata.getSessionId()`
   * returns. Available because `getSessionId()` is lazy-init and is
   * always called before {@link PluginLoader.load} in the agent boot
   * path. May be `undefined` only when the loader is invoked outside
   * the agent (tests, ad-hoc tooling) without a session id passed.
   *
   * @deprecated Prefer `ctx.agent.sessionId`. This field is kept as a
   * back-compat mirror; future cuts will remove it. New code should
   * read `agent` and tolerate `agent === undefined` the same way.
   */
  sessionId?: string
  /** Aborts when the fragment's timeout fires. */
  abort: AbortSignal
  /**
   * Diagnostic stream.
   *
   * @deprecated Prefer `log`. See {@link TUIContext.stderr} for rationale.
   */
  stderr?: NodeJS.WriteStream
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /**
   * Main-agent identity (session id, pid, model, version). Frozen at
   * agent boot, shared across every plugin context. See {@link AgentContext}.
   *
   * Optional only for the legacy back-compat path; production calls
   * always carry it.
   */
  agent?: AgentContext
  /** Prompt template access. Absent when the host wires no provider. */
  prompts?: PluginPromptsContext
  /**
   * Query the agent's model + capabilities at fragment-resolution time (see
   * {@link ModelInfoSnapshot}). Mirrors {@link TUIContext.queryModelInfo} so a
   * fragment can gate its text on what the active model supports (e.g. only
   * emit tool-centric guidance when `tools.userDefined` is true), staying fully
   * decoupled from any provider.
   *
   * Fragments run once at boot and their result is memoized for the session
   * (the system prompt sits on a cache breakpoint and must be byte-stable), so
   * this reflects the boot-time model. Optional + in-process only: present when
   * the host wired a provider; `undefined` for subprocess fragments and
   * back-compat callers. Consumers MUST narrow:
   * `const info = ctx.queryModelInfo?.()`.
   */
  queryModelInfo?: () => ModelInfoSnapshot | undefined
  /**
   * Register dynamic tool handlers into the PluginLoader's tool index.
   *
   * Exposed to prompt-fragment producers so the skills plugin can push
   * skill-declared tools (from SKILL.md `metadata.tools` or from
   * `scripts/register.ts`) into the loader's tool index at boot time
   * — before any turn starts. Handlers registered here appear in
   * {@link PluginLoader.getExtraTools} and are dispatched by
   * {@link PluginLoader.dispatch} alongside manifest-declared tools.
   *
   * A handler that collides with an existing tool name (core built-in
   * or already-registered plugin tool) is dropped with a diagnostic.
   * The fragment handler owns validation of the raw ToolSpec before
   * conversion to {@link ResolvedHandler}.
   *
   * Present only for in-process fragments; absent for subprocess
   * fragments. Consumers must narrow: `ctx.registerDynamicTools?.(...)`.
   */
  registerDynamicTools?: (handlers: ResolvedHandler[]) => void
  /**
   * Frozen capability host carrying ONLY the namespaces this plugin's
   * manifest declared in `capabilities: [...]` (deny-by-default). Lets a
   * prompt-fragment producer read host data or run a host-brokered action
   * (e.g. `memory`'s summary regen calling `ctx.host.llm.complete(...)`)
   * WITHOUT importing `src/...`. Mirrors {@link TUIContext.host}.
   *
   * Optional + in-process only: `undefined` for a plugin that declared no
   * capabilities, for subprocess fragments, and for back-compat callers.
   * Consumers MUST narrow (`if (!ctx.host?.llm) return`).
   */
  host?: PluginHost
  /**
   * Fire-and-forget emit onto the shared plugin event bus (the same
   * instance the loader exposes via `bus()`). Mirrors
   * {@link LiveAreaHandlerContext.emit} and {@link EventHandlerContext.emit}:
   * declared non-async channels route through the Hooks facade, others
   * through the EventBus.
   *
   * Lets a fragment producer that starts long-lived work at load time
   * (e.g. the cache plugin's network watcher) report on the bus. The
   * function stays valid after the fragment returns, so the producer may
   * capture it and call it later (e.g. to emit `cache.didBreak`).
   *
   * Optional + in-process only: `undefined` for subprocess fragments and for
   * a direct `startPluginFragments` call without a bus (tests). The loader
   * always has a bus. Never throws; a failure is logged. After the bus is
   * disposed, a call does nothing.
   * Consumers MUST narrow: `ctx.emit?.("chan", payload)`.
   */
  emit?: (channel: string, payload?: unknown) => void
  /**
   * The one sideband API of the session (design step 5): the same object as
   * the loader `sideband()`. With no codec plugin, `ready` is false. The
   * loader always sets it. Optional in the type, so a test can build a
   * context without it.
   */
  sideband?: SidebandApi
}

/**
 * One event-bus subscription contributed by a plugin.
 *
 * Plugins use events to react to host signals that don't fit the
 * `tool` / `inline_tag` trigger model — for example,
 * `prompt.input.changed` (the user typed in the prompt input), or
 * lifecycle events like `mode.changed`.
 *
 * Handlers receive an {@link EventHandlerContext} (similar to
 * {@link TUIContext} but with `event` + `payload` + `emit` instead of a
 * `trigger`). They return `void` — events are one-way notifications, not
 * filters; a handler that wants to influence host state does so by
 * emitting follow-up events on the bus (e.g. `mode.set.request`).
 */
export interface ManifestEventSubscription {
  /** Stable id, unique within the package. */
  id: string
  /** Event name to subscribe to (e.g. `"prompt.input.changed"`). */
  on: string
  /** How to run the handler when the event fires. */
  handler: ManifestHandlerEntry
  /**
   * If true, only one invocation runs at a time per listener. While one
   * is in flight, intermediate emits collapse into a single pending
   * slot keyed by the latest payload. Defaults to `false`.
   *
   * Recommended for high-frequency events like `prompt.input.changed`.
   */
  coalesce?: boolean
  /**
   * Minimum interval in milliseconds between deliveries to this
   * listener. Emits inside the window are dropped. Defaults to `0`.
   */
  throttleMs?: number
  /**
   * Opt in to `ctx.host` (SPEC §3c). When `true`, a `module` handler gets the
   * plugin's capability host (only the manifest `capabilities`). Ignored for
   * a subprocess handler. Avoid it on high-frequency channels. Default `false`.
   */
  host?: boolean
}

/**
 * Runtime context passed to an event-subscription handler's default
 * export. Mirrors {@link TUIContext} except the activation is an event
 * (not a trigger) and the handler can re-emit on the bus via {@link emit}.
 *
 * Subprocess event handlers receive an equivalent shape as a JSON object
 * on stdin. They write follow-up emits as one JSON line per event to
 * stdout, e.g. `{"emit":"mode.set.request","payload":{"id":"ask"}}`.
 */
export interface EventHandlerContext<TPayload = unknown> {
  /** The event name that triggered this invocation. */
  event: string
  /** Payload provided by the emitter. Shape is event-specific. */
  payload: TPayload
  /** Plugin package directory (absolute). Use as the base for relative paths. */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. The loader injects `TUI_PLUGIN_PROTOCOL=1`. */
  env: Record<string, string>
  /** Re-emit on the same bus. */
  emit: (event: string, payload?: unknown) => void
  /**
   * Read-only snapshot of every registered slash command (host-populated).
   * The `slash-menu` overlay calls this from its `editor.buffer.changed`
   * handler to render/filter the menu without importing the loader.
   * `undefined` on hosts that predate the command registry — consumers
   * MUST narrow (`ctx.listCommands?.() ?? []`).
   */
  listCommands?: () => CommandInfo[]
  /** Aborts when the agent is shutting down. */
  abort: AbortSignal
  /**
   * Debug log stream.
   *
   * @deprecated Prefer `log`. See {@link TUIContext.stderr} for rationale.
   */
  stderr?: NodeJS.WriteStream
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /**
   * Main-agent identity (session id, pid, model, version). Frozen at
   * agent boot, shared across every plugin context. See {@link AgentContext}.
   *
   * Optional only for the legacy back-compat path; production calls
   * always carry it.
   */
  agent?: AgentContext
  /**
   * Capability-scoped host. Set only for MODULE handlers whose subscription
   * declares `"host": true`; only the manifest capabilities are populated.
   * `undefined` for subprocess handlers and on older hosts.
   */
  host?: PluginHost
  /** Run-mode fact (see {@link RunModeFact}). `undefined` on older hosts. */
  run?: RunModeFact
  /**
   * The one sideband API of the session (design step 5): the same object as
   * the loader `sideband()`. With no codec plugin, `ready` is false. The
   * loader always sets it. Optional in the type, so a test can build a
   * context without it.
   */
  sideband?: SidebandApi
}

/**
 * One hook-bus subscription contributed by a plugin.
 *
 * Hooks ride either the {@link EventBus} (for `broadcast-async`
 * channels) or the {@link HookBus} (for `chain` / `broadcast-sync` /
 * `stream` channels). The shape is determined by the channel registry
 * in `plugins/hooks/channels.ts`; the plugin doesn't pick.
 *
 * For `chain` channels the handler must return `void`, `{payload: T}`,
 * `{payload: T, halt: true}`, or `{halt: true, reason?: string}`.
 * Plugin-priority is clamped to `[0..100]` unless `UNSAFE_HOOKS=1` is set.
 */
export interface ManifestHookSubscription {
  /** Stable id, unique within the package. */
  id: string
  /** Channel name (e.g. `"turn.didEnd"`, `"tool.willInvoke"`). */
  channel: string
  /** How to run the handler when the channel fires. */
  handler: ManifestHandlerEntry
  /**
   * Listener priority. Plugin range `[0..100]`. Higher runs first.
   * Defaults to 50.
   */
  priority?: number
  /**
   * For `chain` channels: declare the listener as observation-only.
   * Mutating returns are dropped with a warning. Defaults to false.
   */
  observeOnly?: boolean
  /**
   * For `chain` channels: per-listener timeout in ms. No timeout when
   * omitted.
   */
  timeoutMs?: number
  /**
   * For `chain` channels: mark this hook as an approval gate. When the
   * handler throws, rejects, or exceeds `timeoutMs`, the chain halts and
   * the action is denied (for `tool.willInvoke`: the model gets a tool
   * error, and the turn continues). Without it, a failed handler is
   * skipped (fail open). Use it only for a hook whose job is to approve
   * or deny. Cannot be combined with `observeOnly`. Defaults to false.
   */
  failClosed?: boolean
  /**
   * Opt in to `ctx.host`. When `true`, the handler gets the plugin's
   * capability host (only the manifest `capabilities`). Hook handlers are
   * module handlers only. Avoid it on high-frequency channels. Default `false`.
   */
  host?: boolean
}

/**
 * Module-handler default export signature for event subscriptions.
 *
 * A handler file must `export default` an async function of this type.
 * Returning a value is allowed but ignored — events are one-way.
 */
export type EventHandler<TPayload = unknown> = (
  ctx: EventHandlerContext<TPayload>,
) => void | Promise<void>

/**
 * One live-area slot contributed by a plugin.
 *
 * A slot is a periodic, non-interactive producer of a single line of
 * ANSI text that the REPL paints into its sticky bottom live area. Two
 * positions are supported:
 *
 * - `"header"` — rendered above the input, alongside other decoration
 *   rows (queued user messages, etc.). Useful for "what's coming next"
 *   info.
 * - `"footer"` — rendered BELOW the input, pinned to the very bottom of
 *   the terminal. Useful for ambient status that should never compete
 *   with what the user is typing (quota %, git state, etc.).
 *
 * The handler is invoked at REPL start (t=0) and then every
 * `refreshMs`. It returns a string (the new value), `null` (clear the
 * slot), or throws (error → slot cleared, diagnostic logged). The
 * scheduler skips ticks while a previous invocation is still in flight,
 * so a slow handler can't pile up.
 */
export interface ManifestLiveAreaSlot {
  /** Stable id, unique within the package. */
  id: string
  /** How to run the producer. Module or subprocess. */
  handler: ManifestHandlerEntry
  /** Where in the live area to render the result. Defaults to `"footer"`. */
  position?: "header" | "footer"
  /**
   * Paint order within `position`, ascending (lower = higher on screen).
   * Defaults to `0`. Ties keep plugin load order (stable sort). Ambient
   * status rows that belong at the very bottom (intercom roster, quota
   * status line) use a high value so widget panels (jobs, fleet,
   * schedule) stack above them regardless of load order.
   */
  order?: number
  /**
   * Refresh interval in milliseconds. Defaults to 60_000 (1 min).
   * Minimum enforced by the scheduler is 1000 ms.
   *
   * A host can align the periodic ticks to wall-clock multiples of this
   * value (rounded up to whole seconds), so that all slots and host clocks
   * change in the same frame. Then a slow handler does not move the grid.
   */
  refreshMs?: number
  /**
   * Per-invocation deadline. If the producer hasn't resolved by this
   * many ms, the in-flight call is abandoned and the previous value is
   * preserved. Defaults to 5000.
   */
  timeoutMs?: number
  /**
   * Initial line painted into the slot at REPL start, BEFORE the first
   * invoke resolves. Reserves the live-area row so the prompt doesn't
   * visually shift up by one row when the first real value arrives.
   * Use a faint loader/skeleton (e.g. `quota  ·`); empty string is
   * treated as "no row" and re-introduces the jump.
   *
   * When omitted, the slot's row appears only after the first non-null
   * invoke result. ANSI escapes are allowed; the editor counts visual
   * rows, not characters.
   */
  placeholder?: string
  /**
   * Plugin-bus event names that should trigger an off-cycle re-fire of
   * this slot. Use for event-driven refresh — e.g. `quota` re-renders
   * on every API response (`quota.headersReceived`), not just on the
   * timer. The scheduler subscribes via the loader's event bus; the
   * existing in-flight/timeout machinery prevents pile-up under bursts.
   *
   * Optional. Empty array = timer-only refresh (same as omitting).
   *
   * An event fire does not move the periodic tick grid.
   */
  refreshOn?: string[]
}

/**
 * Module-handler default export signature for live-area slots.
 *
 * Returns the new line to render, `null` to clear the slot, or throws
 * to clear and log a diagnostic.
 */
export type LiveAreaHandler = (
  ctx: LiveAreaHandlerContext,
) => Promise<string | null> | string | null

/**
 * Runtime context passed to a live-area slot handler.
 */
export interface LiveAreaHandlerContext {
  /**
   * The `ui.terminal` capability (S35). Only the terminal host grants it,
   * and only to entries of a manifest's `ui` block. Headless entries never
   * get it.
   */
  tui?: TerminalUiCapability
  /** Plugin package directory (absolute). */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts when the per-invocation timeout fires or the REPL is closing. */
  abort: AbortSignal
  /**
   * Diagnostic stream.
   *
   * @deprecated Prefer `log`. See {@link TUIContext.stderr} for rationale.
   */
  stderr: NodeJS.WriteStream
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /**
   * Monotonically increasing tick counter for this slot. `0` for the
   * first call, `1` for the second, etc. Useful for slots that want to
   * stagger heavy work (e.g. only refresh "real" data every N ticks).
   */
  tick: number
  /**
   * The frame time of this call, in epoch ms. It is a whole second.
   *
   * Use it for all time-derived display text (clocks, blink phase, "N ago"),
   * so that every clock on screen changes in the same frame. Do not use
   * `Date.now()` for display text.
   *
   * - A periodic call can start up to 400 ms before its frame. It gets that
   *   frame time.
   * - An event call (the first call, or a `refreshOn` event) gets the current
   *   second, floored. But an event in the last 400 ms before a frame gets
   *   that next frame time, and its result shows at that frame.
   *
   * So `nowMs` can be ahead of `Date.now()`, by at most 1000 ms. After a
   * wall-clock step, it can jump forward, or go back one time.
   *
   * Use `Date.now()` for logic (timeouts, holds, rates, state), not `nowMs`.
   *
   * Optional: an older host does not set it. Then use
   * `Math.floor(Date.now() / 1000) * 1000`.
   */
  nowMs?: number
  /**
   * Fire-and-forget emit onto the shared plugin event bus (the same
   * instance the loader exposes via `bus()` and the REPL listens on).
   *
   * A slot is the only handler shape the host invokes on a fixed timer,
   * so it doubles as the natural place for a plugin to run periodic,
   * out-of-band work — e.g. the `schedule` plugin's heartbeat ticks once
   * a second, checks its cron store, and `emit("prompt.inject", {text})`
   * for each due task. The status string the handler returns still paints
   * the footer row; `emit` is the side-channel for "do something" beyond
   * "show something".
   *
   * Optional + best-effort: `undefined` (or a no-op) when the scheduler
   * was constructed without a bus (some tests). Never throws; the bus
   * absorbs listener errors. Payloads ride the bus as-is and reach
   * listeners as `ctx.payload`.
   */
  emit?: (channel: string, payload?: unknown) => void
  /**
   * Main-agent identity (session id, pid, model, version). Frozen at
   * agent boot, shared across every plugin context. See {@link AgentContext}.
   *
   * Optional only for the legacy back-compat path (the live-area
   * scheduler can be constructed without it in tests); production calls
   * always carry it.
   */
  agent?: AgentContext
  /**
   * Publish a short decoration-line suffix (e.g. an LSP-status badge) onto
   * the host's live-area footer. The host owns the actual storage + the
   * reader that appends it to the footer row; a slot handler calls this to
   * set (or clear, with `""`) its badge WITHOUT importing a shared host
   * module. This is the decoupled replacement for the module-level
   * `setDecorationSuffix` singleton in `plugin-api/utils/decoration-suffix`:
   * the state stays host-side, the plugin only holds a function.
   *
   * Optional + best-effort: `undefined` when the scheduler was built
   * without decoration support (some tests) and for non-slot contexts.
   * Consumers MUST narrow (`ctx.setDecorationSuffix?.(badge)`).
   */
  setDecorationSuffix?: (suffix: string) => void
  /**
   * Publish (or clear, with `""`) this plugin's RIGHT-ALIGNED footer tail
   * segment. Unlike {@link LiveAreaHandlerContext.setDecorationSuffix}
   * (single-writer, appended inline after the first footer line), tails are
   * keyed per plugin id — concurrent plugins never clobber each other — and
   * the host's footer flush pads the joined tail block so it ends at the
   * terminal's right edge.
   *
   * Padding rule (owned by the host flush): pad equals `cols` minus the
   * display width of the footer line minus the display width of the joined
   * tails, clamped to a minimum of 2 cells; when the pad would go negative
   * or `cols` is unknown, the block falls back to an inline two-space gap
   * after the line.
   *
   * Two slots from the SAME plugin share one key: the last writer wins.
   * Optional + best-effort: `undefined` when the scheduler was built without
   * tail support (some tests). Consumers MUST narrow
   * (`ctx.setFooterTail?.(text)`).
   */
  setFooterTail?: (text: string) => void
  /**
   * Display-width cells the host RESERVES on this slot's footer line:
   * the live-area wrap-safety cell (`cols - 1` paint clamp) plus any
   * segments appended after the line's own content (decoration suffix
   * and joined footer tails, each with their two-space gap). The quota
   * renderer (and any other width-aware slot) subtracts this from its
   * usable budget so its compression ladder reacts to the FULL painted
   * line. Without it, bars stay wide while the host ellipsis-truncates
   * the trailing identity (or clips an appended TPS tail).
   *
   * Always \>= 1 when the host provides it (the wrap cell alone). Callers
   * treat it as pure subtraction:
   * `usable = cols - Math.max(1, ctx.footerReservedWidth ?? 1)`.
   *
   * Computed per fire() against the CURRENT registry state, so a tail that
   * appears mid-session (tps waking up on the first stream delta)
   * re-triggers a repaint and the next render sees the new budget.
   * Optional + best-effort: `undefined` when unknown (tests / older host).
   */
  footerReservedWidth?: number
  /**
   * Frozen capability host carrying ONLY the namespaces this plugin's
   * manifest declared in `capabilities: [...]` (deny-by-default; see
   * {@link ManifestFile.capabilities}). The decoupled way for a live-area
   * slot to read host data (e.g. `quota-status` reading the provider +
   * token snapshot via `ctx.host.sessionInfo`): instead of importing
   * `src/...`, the plugin re-declares the slice it consumes as a local
   * structural interface and narrows at runtime before use.
   *
   * Optional + in-process only: `undefined` for a plugin that declared no
   * capabilities, and for back-compat callers / tests that build the
   * scheduler without a `hostFor` resolver. Mirrors {@link TUIContext.host}.
   */
  host?: PluginHost
}

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

/**
 * One slash command contributed by a plugin via `manifest.commands[]`.
 *
 * A command is the Command pattern (a request encapsulated as data): the
 * user types `/<name> <argv>`, the host looks the name up in the
 * host-owned registry, invokes {@link CommandHandler}, and acts on the
 * returned {@link CommandResult}. The plugin never touches the queue or
 * the editor — it only computes "what should happen" and returns it.
 */
export interface ManifestCommand {
  /**
   * Command name without the leading slash. Matches `[a-z0-9][a-z0-9_-]*`
   * and must be unique across ALL loaded plugins (first-wins on collision,
   * with a loader diagnostic, like modes). The user invokes it as
   * `/<name>`.
   */
  name: string
  /** One-line description shown in the slash-menu overlay and help. */
  summary: string
  /**
   * Optional argument hint rendered after the name in the overlay, e.g.
   * `"[interval] <prompt>"` for `/loop`. Purely cosmetic; the handler
   * parses `argv` itself.
   */
  argHint?: string
  /**
   * Optional. True for a control command: it switches the credential,
   * provider, model or effort, or changes a permission or auth policy. The
   * host runs a control command only for a direct sender (the user at the
   * editor). It refuses one from a `prompt.inject` text and writes a
   * `control_action` record (N2 / SPEC-FLEET-9).
   */
  control?: boolean
  /**
   * Producer of the {@link CommandHandler}. Module handlers only for now
   * (a command must return a structured {@link CommandResult} the host
   * acts on synchronously; subprocess JSON round-tripping is deferred).
   */
  handler: ManifestHandlerEntry
}

/**
 * Outcome of invoking a {@link CommandHandler}. A discriminated union so
 * the host can react exhaustively (make illegal states unrepresentable).
 */
export interface CommandNoticeBlock {
  /** Leading glyph rendered before the title. */
  icon?: string
  /** Short heading, e.g. `"loop"` or `"schedule"`. */
  title: string
  /** Secondary header text rendered after the title. */
  info?: string
  /** Optional trailing header timestamp. */
  timestamp?: string
  /** Body rows. ANSI is preserved; the host owns only the frame chrome. */
  body?: string[]
  /** Footer text rendered on the closing row. */
  footer?: string
  /** Host palette key for frame/icon/title chrome. Unknown values fall back. */
  color?: string
}

export type CommandResult =
  | {
      /** Submit `prompt` as a normal user turn (the model sees it). */
      kind: "expand"
      prompt: string
    }
  | {
      /**
       * Print a notice to scrollback with NO model turn. Prefer `block` for
       * framed TUI output so the host owns chrome; `lines` remains for
       * preformatted legacy notices and terse command responses.
       */
      kind: "notice"
      lines?: string[]
      block?: CommandNoticeBlock
    }
  | {
      /** Print an error notice (styled), no model turn. */
      kind: "error"
      message: string
    }
  | {
      /** Swallow: do nothing, produce no turn and no scrollback. */
      kind: "none"
    }

/**
 * Runtime context passed to a command handler's default export.
 */
export interface CommandContext {
  /** Only the schedule plugin can cancel a pending check in the current session. */
  cancelSchedulePrompt?(payload: { id: string; instanceKey: string }): void
  /** Same session port as on hook handlers. Use it to update subscriptions. */
  hookEvents?: HookEvents
  /** Command name invoked, without the slash (e.g. `"loop"`). */
  name: string
  /**
   * Everything after the name, trimmed. For `/loop 5m check deploy` this
   * is `"5m check deploy"`. Empty string when no args were given. The
   * handler owns argv parsing.
   */
  argv: string
  /** The full original submitted line including the slash. */
  rawLine: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts when the turn is canceled or the per-call timeout fires. */
  abort: AbortSignal
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /**
   * Fire-and-forget emit onto the shared plugin bus. A command may use it
   * for side-channels beyond its `CommandResult` (e.g. emitting
   * `prompt.inject` directly), but the normal path is to RETURN a result
   * and let the host act. Payloads reach listeners as `ctx.payload`.
   *
   * Shape-aware (like the event/hook handler `emit`): a channel declared
   * `broadcast-sync` / `chain` / `stream` in the channel catalog routes
   * through the Hooks facade onto the HookBus; `broadcast-async` and
   * undeclared (ad-hoc) names go to the EventBus. This lets an
   * interactive command paint an overlay via `editor.footer.set` (a
   * broadcast-sync channel whose host listener lives on the HookBus).
   */
  emit: (channel: string, payload?: unknown) => void
  /**
   * Main-agent identity (session id, pid, model, version). See
   * {@link AgentContext}. Optional only for back-compat test callers.
   */
  agent?: AgentContext
  /**
   * Capability host for THIS plugin, populated ONLY with the namespaces its
   * manifest declared (deny-by-default: `undefined` when it declared none).
   * A command handler uses it for host-brokered reads it must not do itself
   * once the plugin lives in its own repo, e.g. `/usage` reading folded token
   * stats via `ctx.host.usage.reports()` instead of importing
   * `src/quota/usage-stats`. Mirrors the `host` field on {@link TUIContext} /
   * {@link PromptFragmentContext} / {@link LiveAreaHandlerContext}.
   */
  host?: PluginHost
}

/**
 * Module-handler default export signature for a slash command.
 *
 * A handler file must `export default` a function of this type. It may be
 * sync or async.
 */
export type CommandHandler = (ctx: CommandContext) => CommandResult | Promise<CommandResult>

/**
 * Read-only view of one registered command, returned by
 * {@link TUIContext}-adjacent `listCommands()` read-APIs the host injects
 * into hook + event handler contexts. The `slash-menu` overlay consumes
 * this to render/filter the menu without importing the loader.
 */
export interface CommandInfo {
  /** Command name without the slash. */
  name: string
  /** One-line description. */
  summary: string
  /** Optional argument hint. */
  argHint?: string
  /** Owning plugin id (for grouping / diagnostics). */
  pluginId: string
  /** True for a control command (see `ManifestCommand.control`). Absent: false. */
  control?: boolean
}

/**
 * Tool permission predicate. A function that receives the tool's input
 * object and returns `true` to allow or `false` to deny.
 *
 * Used with {@link ToolPermission.allow} `= "match"` for context-sensitive
 * ACL (e.g. allow `Bash` only when `command` matches a safe pattern).
 *
 * Not serializable in JSON manifests — intended for programmatic mode
 * builders.
 */
export type ToolPermissionPredicate = (input: Record<string, unknown>) => boolean

/**
 * One ACL rule for a mode's tool-permissions policy.
 *
 * An ordered list of these on {@link ManifestMode.permissions} replaces
 * the old `ModePermissions` allow/deny model. First-match-wins semantics.
 *
 * Three shapes:
 * - `{ tool: "Bash", allow: true }` — always allows Bash
 * - `{ tool: "Bash", allow: false }` — always denies Bash
 * - `{ tool: "Bash", allow: "match", predicate: fn }` — defers to predicate
 *
 * If no rule matches, the default is deny (unlike the old model's wildcard
 * allow-all). Express wildcard allow explicitly as `{ tool: "*", allow: true }`.
 *
 * @see ManifestMode.permissions
 */
export interface ToolPermission {
  /**
   * Tool name to match, a group, or `"*"` for every tool. The group
   * `"@writes"` matches each tool that declares `readOnly: false`. An exact
   * name wins over a group, and a group wins over `"*"`.
   */
  tool: string
  /**
   * `true`: always allow. `false`: always deny. `"match"`: defer to
   * {@link predicate}. Without a predicate function at runtime, a
   * `"match"` rule behaves as deny.
   */
  allow: boolean | "match"
  /** Optional teaching hint shown on denial. It wins over {@link ManifestMode.refusalHint}. */
  refusalHint?: string
  /**
   * Predicate evaluated at dispatch time when `allow === "match"`.
   * Receives `tool_use.input`. Not serializable in JSON manifests.
   */
  predicate?: ToolPermissionPredicate
}

/**
 * @deprecated Use {@link ManifestMode.permissions} (an array of
 * {@link ToolPermission}) instead. This interface is kept for one
 * release so existing user configs keep type-checking.
 */
export interface ModePermissions {
  /**
   * Whitelist of tool names and groups that may run. `"*"` means
   * "everything", and a name next to it opens that tool when a shipped rule
   * denies it. Default `["*"]`.
   */
  allow?: string[]
  /**
   * Blacklist of tool names and groups that may NOT run. Wins over `allow`
   * for the same name. In the user config it replaces the shipped tool names,
   * and the shipped group rules stay, unless the list is empty. Default `[]`.
   */
  deny?: string[]
}

/**
 * One named operating mode.
 *
 * A mode is a lightweight UX state on top of the agent. When active it can:
 *
 * - Append a system-prompt fragment so the model knows to behave a certain way
 *   (e.g. "you are in ASK mode, refuse to call Edit/Write tools").
 * - Gate the tools the harness will actually run via {@link permissions}
 *   (`allow` whitelist + `deny` blacklist, deny wins). The tools still
 *   appear in the request body so the prompt cache is preserved.
 * - Re-skin the REPL prompt with a colored label like `ASK > `.
 * - Re-skin the agent status spinner ("Asking..." instead of "Thinking...").
 *
 * Modes are mutually exclusive: at most one is active at a time. Cycling
 * (Shift+Tab in the REPL) walks the list `[no-mode, mode-1, mode-2, ...]`.
 */
export interface ManifestMode {
  /** Stable id, unique across all loaded plugins. Lowercase / kebab. */
  id: string
  /**
   * Short uppercase label for the prompt and status bar (e.g. "ASK", "PLAN").
   * Defaults to the upper-cased id.
   */
  label?: string
  /**
   * Color name for the prompt prefix and status spinner accent. One of:
   * `cyan`, `blue`, `magenta`, `yellow`, `green`, `red`, `pink`, `purple`,
   * `orange`, `sky`, `lime`, `gold`. Defaults to `cyan`.
   *
   * @deprecated Prefer {@link ManifestMode.style}. If both are set, `style`
   * wins and a one-time warning is emitted. Kept for backwards compatibility
   * with manifests that pre-date the richer style surface.
   */
  color?: string
  /**
   * Per-surface style request. Declarative: the mode states what it would
   * like (foreground, background, bold, dim, per-theme variants); the agent
   * resolves those wishes against the active theme, terminal capabilities,
   * and accessibility rules to produce concrete render output. The plugin
   * never paints; the agent does. See `work/mode-style-spec.md`.
   *
   * If absent and {@link ManifestMode.color} is present, the agent
   * synthesizes a style request equivalent to the legacy color (label,
   * arrow, status all share the named color; backgrounds transparent).
   */
  style?: ModeStyleRequest
  /**
   * Status spinner label. Defaults to `${capitalize(label)}ing` if absent
   * (e.g. ASK becomes "Asking"), otherwise to "Thinking".
   */
  statusLabel?: string
  /**
   * Markdown text to append to the system prompt's session-context block
   * while this mode is active.
   *
   * @deprecated As of v2.1.119 the recommended channel for mode behavior
   *   text is the plugin's own `PROMPT.md` (which is part of the cached
   *   `pluginBlock` of the system prompt). Reword the content from
   *   "you have switched into X mode" to "when the active mode is `x`,
   *   behave as follows…" so it remains valid whether the mode is active
   *   or not. The activation signal is delivered as a small
   *   `<mode-change>` attachment in the next user turn (see
   *   {@link ModeManager.consumePendingAttachment}).
   *
   *   Concrete reason: any change to `systemPromptAppend` between turns
   *   mutates the tail of `sys[3]` which carries `cache_control`; that
   *   invalidates the entire ~12k-token system-prompt cache entry on
   *   every mode toggle. PROMPT.md text is byte-stable across toggles.
   *
   *   Setting this field still works for one release (v2.1.x) but emits
   *   a one-time stderr warning. It will be removed in v2.2.
   */
  systemPromptAppend?: string
  /**
   * Tool-permissions policy for the mode. Two complementary lists, both
   * optional, both array-of-tool-name strings (or the wildcard `"*"`):
   *
   * - `allow`: only these tools may run. Default `["*"]` (everything).
   * - `deny`:  these tools may NOT run. Default `[]` (nothing).
   *
   * **Deny wins** for the same name. An exact name wins over a group
   * (`"@writes"`), and a group wins over `"*"`. If `allow`
   * is `["*"]` and `deny` is `[]`, the mode is fully unrestricted (same
   * as no mode active). If `allow` does not contain `"*"`, only tools
   * named explicitly in `allow` pass.
   *
   * The harness gate (see {@link ModeManager.isToolAllowed}) evaluates
   * the policy at dispatch time and synthesizes a structured
   * `is_error: true` `tool_result` on refusal. Tools STAY REGISTERED in
   * the request body either way: removing them mutates the cached
   * `tools` array bytes and busts the prompt cache on every toggle.
   *
   * User config can override (replace, not merge) the manifest values
   * at `plugins.<plugin-id>.modes.<mode-id>.permissions`. See
   * {@link buildEffectiveModePermissions} for the resolution order.
   *
   * @example ASK mode (no Edit/Write):
   * ```ts
   * permissions: [{ tool: "*", allow: true }, { tool: "Edit", allow: false }, { tool: "Write", allow: false }]
   * ```
   *
   * @example read-only mode (only these tools allowed):
   * ```ts
   * permissions: [{ tool: "Read", allow: true }, { tool: "Glob", allow: true }, { tool: "Grep", allow: true }]
   * ```
   *
   * @see ToolPermission
   * @since 0.4.0 (replaces the old `ModePermissions` allow/deny model)
   */
  permissions?: ToolPermission[]
  /**
   * @deprecated Use {@link permissions} (an array of {@link ToolPermission})
   * instead. This field is sugar for each entry in disallowedTools becoming
   * `{ tool: x, allow: false }` in the new format. Kept for one release so
   * existing manifests keep working. Will be removed in v0.5.
   */
  disallowedTools?: string[]
  /**
   * Optional teaching string appended to the refusal `tool_result`'s
   * content when the model calls a disallowed tool. The model sees the
   * full message in its next turn and can adapt within the same agentic
   * loop without a user round-trip.
   *
   * Example for ASK mode:
   *   "Present the proposed change as a unified diff in a code block;
   *    the user will apply it manually."
   *
   * The full refusal payload is rendered as
   *   `Tool "<name>" is not permitted in <LABEL> mode. <refusalHint>`
   *
   * Keep it short (one sentence). The longer "policy" explanation
   * belongs in the plugin's `PROMPT.md`, which is permanently in the
   * cached system prompt.
   */
  refusalHint?: string
  /**
   * If `true`, this mode is the agent's startup mode. Only one mode across
   * all loaded plugins may declare itself default. If multiple do, the
   * loader keeps the first.
   */
  default?: boolean
  /**
   * When `true`, the live editor renders invisible characters as faint
   * glyphs (spaces → `·`, tabs → `→`, line-ends → `↵`) while this mode
   * is active. Useful for a dedicated "debug" mode in test harnesses or
   * developer setups.
   */
  editorShowHidden?: boolean
}

// ---------------------------------------------------------------------------
// Mode style request (declarative — see work/mode-style-spec.md)
// ---------------------------------------------------------------------------

/**
 * A color value as a mode wishes to express it. Most-restrictive forms first.
 *
 * - `"transparent"` — sentinel, never paints. Default for backgrounds.
 * - Semantic token (`"accent"`, `"accent-soft"`, `"danger"`, `"muted"`, ...) —
 *   theme-aware. **Preferred** for plugin authors.
 * - Legacy color name (`"blue"`, `"pink"`, ...) — same set the manifest's
 *   `color` field has always accepted. Kept for compat.
 * - Literal hex `"#rrggbb"` — escape hatch. May be downgraded by the
 *   resolver on terminals without truecolor.
 * - Explicit fallback object — let the plugin author specify a chain
 *   (`token` first, then `hex`, then `ansi256`). The resolver picks the
 *   richest form the terminal supports.
 *
 * Raw ANSI escape strings are forbidden by validation; they bypass the
 * policy layer.
 */
export type ColorRequest =
  | string
  | {
      token?: string
      hex?: string
      ansi256?: number
    }

/**
 * Style request for one renderable surface (label, arrow, status spinner).
 *
 * All fields are optional. Omitted `fg` leaves that surface on the agent's
 * default/terminal foreground; surfaces do not implicitly inherit from each
 * other. Omitted `bg` defaults to `"transparent"`.
 */
export interface SurfaceStyleRequest {
  fg?: ColorRequest
  bg?: ColorRequest
  bold?: boolean
  dim?: boolean
}

/**
 * Theme keys recognized by the resolver. Plugins may provide overrides for
 * any subset; missing keys fall through to the base style.
 */
export type ThemeKey = "dark" | "light" | "high-contrast"

/**
 * The full style request for a mode.
 *
 * Three named surfaces (`label`, `arrow`, `status`) and an optional `theme`
 * map for per-theme overrides. The agent's resolver merges base + theme
 * override and emits host-neutral `ModeStyle` tokens (see core
 * `src/modes/mode-style.ts`). The host applies its own policy (capability
 * fallback, width cap, background guard) and renders the tokens.
 */
export interface ModeStyleRequest {
  label?: SurfaceStyleRequest
  arrow?: SurfaceStyleRequest
  status?: SurfaceStyleRequest
  theme?: Partial<Record<ThemeKey, ModeStyleRequest>>
}

/**
 * Per-handler declaration inside the manifest's `headless.tools` array.
 */
export interface ManifestHandler {
  /** Stable id, unique within the package. */
  id: string
  /** What activates this handler. */
  trigger: ManifestTrigger
  /** How to run it when activated. */
  handler: ManifestHandlerEntry
  /**
   * True if this handler blocks the turn until it returns (waits for user
   * input). Drives conversation flow: interactive tool-call handlers serialize
   * the agent loop; interactive inline handlers abort the stream and restart.
   */
  interactive: boolean
  /**
   * Platform whitelist for THIS handler alone (opt-in). Only meaningful
   * for `trigger.type === "tool"`: when present, the loader drops this one
   * tool (and its system-prompt slot) unless the effective platform is in
   * the list, while the rest of the plugin loads normally. When absent or
   * empty, the tool is available on all platforms (the default).
   *
   * Entries use the same canonical buckets as
   * {@link ManifestFile.platforms} (`"macos"`, `"linux"`, `"windows"`),
   * and the same env/CLI override + `all` bypass applies. A tool whitelist
   * is ANDed with the plugin-level whitelist: a tool appears only when
   * BOTH admit the effective platform.
   *
   * Optional. Default: all platforms.
   */
  platforms?: string[]
  /**
   * Optional per-handler dispatch timeout in milliseconds. Overrides the
   * loader's default dispatch timeout when present. Must be a positive integer
   * in `manifest.json`.
   */
  timeoutMs?: number
}

/** Trigger variant tag. */
export type ManifestTrigger =
  | {
      type: "tool"
      tool: {
        name: string
        description: string
        input_schema: Record<string, unknown>
        /**
         * Optional alternate names this tool also responds to. Aliases are
         * NOT advertised to the model — `getExtraTools()` only emits the
         * canonical `name`. Their sole job is to silently catch tool calls
         * the model emits with an old/legacy name (resumed history,
         * user-typed names, training muscle memory) and route them to the
         * canonical handler. The model-facing tool list, the JSONL log,
         * and the transcript all see whatever name was emitted; aliases
         * never mutate content or display. See `dispatch()` in
         * `src/plugins/loader.ts`.
         *
         * Validation:
         *   - each alias is a non-empty string
         *   - no alias equals the canonical name (would be a no-op)
         *   - no two aliases in the same array are equal
         *   - alias names follow the same regex as core tool names
         *     (alphanumerics + `_-`)
         *
         * Cross-plugin collision (alias vs another canonical, alias vs
         * another alias, alias vs core tool name) is checked at load time
         * in the loader and rejects the offending plugin entirely.
         */
        /**
         * When `true`, the tool's canonical name passes through the loader
         * unchanged — no `PluginName + ToolName` CamelCase prefix is applied.
         * Default `false`: the loader auto-prefixes every tool name with the
         * owning plugin's CamelCase name.
         *
         * Use this when the tool name already carries the plugin's identity
         * (e.g. `WebSearch` owned by the `Web Search` plugin) or when the
         * auto-prefixed result would produce a stutter (e.g. `TasksTask`).
         */
        explicitName?: boolean
        /**
         * Short explanation for WHY this tool opted out of auto-prefixing.
         * The loader logs a warning when `explicitName` is `true` and
         * `reason` is empty or missing. Purely diagnostic; never sent to
         * the model.
         */
        reason?: string
        /**
         * When `true`, this tool MAY return binary (non-text) bodies — e.g.
         * Fetch with `format: "original"` on a PDF. The loader auto-injects a
         * `binary: boolean` (default false) argument into `input_schema` so
         * the model can opt in. Without opt-in, core withholds binary bodies
         * and replaces them with a `<ma::agent::binary-result …/>` summary
         * instead of dumping mojibake into context. See
         * `src/tools/binary-guard.ts`.
         */
        mayReturnBinary?: boolean
        /**
         * When `true`, a call of this tool is concurrency-safe: it may
         * overlap with other concurrency-safe calls of the same batch, up to
         * the concurrency cap. Default `false`: each call is a serial call.
         * A handler with `interactive: true` always makes a serial call,
         * also with this flag. The handler module can also export
         * {@link ToolConcurrencySafe} to decide for each call from its input.
         */
        concurrencySafe?: boolean
        /**
         * `true`: the tool changes no user data and sends nothing. `false`:
         * it can. A mode can refuse every `false` tool with the group
         * `"@writes"` (see {@link ToolPermission.tool}). Absent: the tool is
         * in no group. The value never reaches the model. It is a statement
         * of the author, not a sandbox.
         */
        readOnly?: boolean
        aliases?: string[]
      }
    }
  | {
      type: "inline_tag"
      /**
       * Tag name matched against `<ma::emit::NAME ...>`.
       *
       * NAME must match `[a-z0-9][a-z0-9_-]*` (kebab/snake lowercase). The
       * loader rejects anything else.
       */
      tag: string
    }

/** Handler entry variant tag (module or subprocess). */
export type ManifestHandlerEntry =
  | {
      type: "module"
      /** Relative path to a TS file with a default async export. */
      path: string
      /** Export name. Default and only supported value for now: "default". */
      export?: "default"
    }
  | {
      type: "subprocess"
      /** argv. First element is the executable (relative or absolute). */
      command: string[]
      /**
       * How core reads the stdout of a TOOL handler. Default `"text"`: all
       * of stdout is the `content`, and a non-zero exit sets `is_error`.
       * `"json"`: stdout is one JSON object with the fields of the
       * `tool_result` arm of {@link TUIResult} (`content`, `is_error`,
       * `display`, `displayHeader`, `displayFooter`, `suppressToolTime`, and
       * `attachments` in the {@link ToolAttachmentWire} form). The `kind`
       * field is optional. A non-zero exit also sets `is_error`. Stdout that
       * is not such an object is the `content`, with `is_error: true` and a
       * `subprocess.json-invalid` warning. Other triggers ignore it. The
       * stdout cap (5 MiB) applies to the JSON text.
       */
      output?: "text" | "json"
    }

// ---------------------------------------------------------------------------
// Plugin setup lifecycle (binary provisioning)
// ---------------------------------------------------------------------------

/**
 * One required external binary, declared by a plugin's `setup()`. The plugin
 * HARDCODES these fields per release (a public download URL, the sha256 of the
 * bytes, and a comparable version token). The host compares it against the
 * managed-binary inventory and, when needed, downloads + verifies + installs
 * into `~/.minimal-agent/bin/`. The plugin never touches the filesystem.
 *
 * Structurally identical to `binaries/types.ts:BinarySpec`, re-declared here so
 * the plugin-author surface carries no dependency on the host's internal
 * `binaries` module. The loader maps between the two.
 */
/**
 * Where a {@link SetupBinarySpec}'s bytes come from. Mirror of
 * `binaries/types.ts:BinarySource` (the plugin surface carries no dep on the
 * host's `binaries` module). A public URL or a token-gated private GitHub
 * release; the host supplies the token, the plugin never holds one.
 */
export type SetupBinarySource =
  | { kind: "url"; url: string; archive?: boolean }
  | {
      kind: "github-release"
      repo: string
      tag: string
      asset: string
      /**
       * Embedded read-only credential baked into the plugin so any copy (incl.
       * an account-less friend's) can pull. Use a fine-grained PAT scoped to
       * only this repo with Contents: read-only. Omit to fall back to the
       * user's own token (host-resolved).
       */
      token?: string
      archive?: boolean
    }

export interface SetupBinarySpec {
  /** Logical id, stable across versions. Matches the pattern `[a-z0-9][a-z0-9_-]*`, e.g. `obscura`. */
  name: string
  /** Comparable version token: a bare epoch integer or dotted numeric. Higher is newer. */
  version: string
  /**
   * Where to fetch the bytes. `{ kind: "url" }` for a public download, or
   * `{ kind: "github-release", repo, tag, asset }` for a (possibly private)
   * release the host fetches with the user's GitHub token (the plugin never
   * holds a token). Raw binary or `.tar.gz` / `.tgz` / `.zip`.
   */
  source: SetupBinarySource
  /** Lowercase hex sha256 of the bytes the source yields. Verified before install. */
  sha256: string
  /** For archives: member filename to extract. Defaults to {@link name}. */
  archiveMember?: string
  /** For archives: extra sibling files to install alongside the binary (e.g. a worker). */
  archiveExtraMembers?: string[]
}

/** Read-only view of one installed managed binary, as seen by `setup()`. */
export interface SetupInstalledBinary {
  name: string
  path: string
  version: string | null
  sha256: string | null
  installedAt: string
  sourceUrl: string | null
}

/**
 * Classification of a {@link SetupBinarySpec} against the inventory.
 * `satisfied` (present and current), `missing` (not installed), `outdated`
 * (older than the spec), `unknown-version` (present but no comparable version
 * record, so the host reinstalls).
 */
export type SetupRequirementStatus = "satisfied" | "missing" | "outdated" | "unknown-version"

/**
 * The managed-binary inventory handed to `setup()`. Read-only: the plugin
 * inspects it and returns requests; the host owns all side effects.
 */
export interface SetupBinaryInventory {
  /** Absolute managed bin dir (`~/.minimal-agent/bin`). */
  readonly dir: string
  /** Is `name` installed (recorded AND present on disk)? */
  has(name: string): boolean
  /** The installed record for `name`, if any. */
  get(name: string): SetupInstalledBinary | undefined
  /** Classify a spec against what's installed. */
  status(spec: SetupBinarySpec): SetupRequirementStatus
}

/**
 * Runtime context passed to a plugin's `setup()` default export. A small
 * ambient-facts slice plus the managed-binary inventory. No `trigger`, no
 * stdio: setup computes "what the host should provision" and returns it.
 */
export interface SetupContext {
  /** Plugin package directory (absolute). */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts if the host's setup phase is torn down. */
  abort: AbortSignal
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /** Boot-time agent identity. See {@link AgentContext}. */
  agent?: AgentContext
  /** Managed-binary inventory the plugin inspects to decide what to request. */
  binaries: SetupBinaryInventory
}

/**
 * What a plugin's `setup()` returns. Pure data; the host performs the work.
 *
 * - `requireBinaries`: specs the host must ensure are installed/current. The
 *   host classifies each, installs/updates those that need it (with TUI
 *   progress + syslog audit), and skips the satisfied ones.
 * - `haltIfMissing`: logical names that are MANDATORY. If any is still absent
 *   after provisioning, the host halts startup with `haltMessage` instead of
 *   letting the user hit a broken tool at first call.
 * - `haltMessage`: shown to the user on a halt. Should say what's missing and
 *   how to fix it.
 */
export interface SetupResult {
  requireBinaries?: SetupBinarySpec[]
  haltIfMissing?: string[]
  haltMessage?: string
}

/**
 * Module-handler default-export signature for a plugin `setup()`. Inspect the
 * inventory, return requests. Side effects (download, install, halt) are the
 * host's job. May be sync or async.
 */
export type SetupHandler = (ctx: SetupContext) => SetupResult | Promise<SetupResult>

// ---------------------------------------------------------------------------
// Loaded plugin (internal runtime form)
// ---------------------------------------------------------------------------

/**
 * A plugin package after manifest parse and handler resolution.
 *
 * This is the internal runtime form used by the loader. Plugin authors
 * never construct or observe this type directly.
 */
export interface LoadedPlugin {
  /** Absolute path to the package directory. */
  packageDir: string
  /** Which root the package came from. */
  root: "embedded" | "user" | "home" | "project"
  /** Parsed manifest (validated). */
  manifest: ManifestFile
  /** Handlers resolved to invocable form. Order matches manifest `headless.tools` order. */
  handlers: ResolvedHandler[]
  /**
   * Event subscriptions resolved to invocable form. Order matches the
   * manifest's `events` order. Empty when the manifest declares none.
   */
  eventSubs: ResolvedEventSub[]
  /**
   * Hook subscriptions resolved to invocable form. Order matches the
   * manifest's `hooks` order. Empty when the manifest declares none.
   */
  hookSubs: ResolvedHookSub[]
  /**
   * Slash commands resolved to invocable form. Order matches the
   * manifest's `commands` order. Empty when none declared. Cross-plugin
   * name collisions are resolved (first-wins) when the loader builds its
   * global command index, not here.
   */
  commands: ResolvedCommand[]
  /** Contents of the plugin's PROMPT.md, or null if absent. */
  prompt: string | null
}

/**
 * A manifest slash command paired with its resolved (imported) handler.
 *
 * Produced by the loader at load time; the host's `dispatchCommand`
 * invokes `invoke` with a {@link CommandContext} when the user submits a
 * matching `/<name>` line.
 */
export interface ResolvedCommand {
  /** The original manifest entry. */
  spec: ManifestCommand
  /** Plugin id this command belongs to (for grouping / diagnostics). */
  pluginId: string
  /** Absolute path to the package directory (the command's `cwd`). */
  packageDir: string
  /** Absolute path to the handler module. */
  entryAbsolute: string
  /** Invokes the command handler once, normalizing its return. */
  invoke: (ctx: CommandContext) => Promise<CommandResult>
}

/**
 * A manifest live-area slot paired with its resolved handler entry.
 *
 * The loader produces these at load time. The REPL's live-area
 * scheduler drives them on a fixed interval; producers receive a
 * {@link LiveAreaHandlerContext} and return either the line to render,
 * `null` to clear, or throw to clear-and-log.
 */
export interface ResolvedLiveAreaSlot {
  /** The original manifest entry (with normalized defaults applied). */
  definition: ManifestLiveAreaSlot
  /** Plugin id this slot belongs to (for labeling / diagnostics). */
  pluginId: string
  /** Absolute path to the package directory (the slot's `cwd` for subprocess). */
  packageDir: string
  /** Absolute path to the handler entry (module path or executable). */
  entryAbsolute: string
  /** Invokes the producer once. */
  invoke: (ctx: LiveAreaHandlerContext) => Promise<string | null>
}

/**
 * A manifest hook subscription paired with its resolved handler entry.
 *
 * Unlike {@link ResolvedEventSub}, hooks may participate in chain
 * dispatch (return values matter) or stream dispatch (the handler
 * receives an `AsyncIterable`). The loader narrows this at register
 * time based on the channel's shape.
 */
export interface ResolvedHookSub {
  definition: ManifestHookSubscription
  entryAbsolute: string
  /**
   * The user handler is invoked through this thunk; the loader passes
   * the hook payload (or stream) plus a hook context. Return is the
   * raw user return — the loader interprets it for chain channels.
   */
  invoke: (payload: unknown, ctx: HookHandlerContext) => unknown
}

/** How a {@link CountdownFn} wait ended. */
export type CountdownResult = "elapsed" | "skipped" | "aborted"

/** One host countdown request (see {@link CountdownFn}). */
export interface CountdownRequest {
  /** Stable id of the countdown, for the host status row and input capture. */
  id: string
  /** One-line label. The host adds the time left and the skip hint. */
  label: string
  /** Wait length in milliseconds. `<= 0` resolves `"elapsed"` at once. */
  ms: number
  /** Ends the wait with `"aborted"`. Pass `ctx.abort` to end it with the turn. */
  signal?: AbortSignal
}

/**
 * A host wait with a visible countdown that the user can skip.
 *
 * Resolves `"elapsed"` when `ms` passed, `"skipped"` when the user skipped
 * the wait (the terminal host: Esc; the run continues), and `"aborted"`
 * when `signal` aborted (also when it was aborted before the call). It
 * never rejects. A host with no countdown UI (the default) waits a plain
 * timer that obeys `signal`, so it never gives `"skipped"`.
 */
export type CountdownFn = (request: CountdownRequest) => Promise<CountdownResult>

/** Exact, asynchronous EventBus subscriptions for configuration hooks in one session. */
export interface HookEvents {
  /**
   * Subscribe to one public event. Returns an unsubscribe function, or
   * undefined for private names. Only events emitted in this session arrive.
   * Core does not filter on `payload.sid`: it can name a subject, for example
   * a worker.
   */
  on(name: string, fn: (payload: unknown) => Promise<void>): (() => void) | undefined
  /** True if configuration hooks cannot subscribe to this name. */
  isPrivate(name: string): boolean
}

/**
 * Runtime context passed to a hook-subscription handler.
 *
 * Mirrors {@link EventHandlerContext} but adds the `channel` name and
 * the listener's resolved `priority` for diagnostics.
 */
export interface HookHandlerContext {
  /** Stable for this session. Absent on older hosts or without an agent identity. */
  hookEvents?: HookEvents
  /** Channel name being dispatched. */
  channel: string
  /** Plugin package directory (absolute). */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts when the bus disposes. */
  abort: AbortSignal
  /** Resolved priority (post-clamping). */
  priority: number
  /**
   * Emit on the agent bus. The bus routes by channel shape:
   *
   *   - `broadcast-async` channels: handler returns immediately, the
   *     payload is dispatched to listeners on the next microtask.
   *   - `broadcast-sync` channels: inline emit; listeners run before
   *     the call returns. Use sparingly from inside hook handlers
   *     (you're already on the keystroke pump for `editor.key`).
   *
   * Errors thrown by listeners on the target channel are absorbed by
   * the bus and logged through this plugin's diagnostic sink.
   *
   * Required for overlays (slash-menu) and any plugin that needs to
   * fan out side-effects to host listeners (e.g. emitting
   * `editor.footer.set` from inside an `editor.key` handler).
   */
  emit: (channel: string, payload?: unknown) => void
  /**
   * Diagnostic stream.
   *
   * @deprecated Prefer `log`. See {@link TUIContext.stderr} for rationale.
   */
  stderr?: NodeJS.WriteStream
  /** Plugin-scoped diagnostic logger. See {@link TUIContext.log}. */
  log: PluginLogger
  /**
   * Read-only snapshot of every registered slash command (host-populated).
   * The `slash-menu` overlay calls this to render/filter the command menu
   * without importing the loader. `undefined` on hosts that predate the
   * command registry — consumers MUST narrow (`ctx.listCommands?.() ?? []`).
   */
  listCommands?: () => CommandInfo[]
  /**
   * Main-agent identity (session id, pid, model, version). Frozen at
   * agent boot, shared across every plugin context. See {@link AgentContext}.
   *
   * Optional only for the legacy back-compat path; production calls
   * always carry it.
   */
  agent?: AgentContext
  /**
   * Run-mode fact (see {@link RunModeFact}), resolved at dispatch time.
   * `undefined` on older hosts and when the host gives no fact.
   */
  run?: RunModeFact
  /**
   * Host countdown with skip (see {@link CountdownFn}). Always set: a host
   * that gives no countdown gets the plain-timer default.
   */
  countdown: CountdownFn
  /**
   * The one sideband API of the session (design step 5): the same object as
   * the loader `sideband()`. With no codec plugin, `ready` is false. The
   * loader always sets it. Optional in the type, so a test can build a
   * context without it.
   */
  sideband?: SidebandApi
  /**
   * Capability-scoped host. Set only when the hook subscription declares
   * `"host": true` and the manifest declares `capabilities`; only those
   * capabilities are populated. `undefined` otherwise and on older hosts.
   */
  host?: PluginHost
}

/**
 * A manifest event subscription paired with its resolved handler entry.
 *
 * The loader registers `invoke` on the bus at load time; the bus calls
 * back per event. Errors and timeouts are absorbed by the bus so the
 * agent never sees a plugin exception.
 */
export interface ResolvedEventSub {
  /** Same as `ManifestEventSubscription` from the manifest. */
  definition: ManifestEventSubscription
  /** Absolute path of the handler entry (for module) or executable (for subprocess). */
  entryAbsolute: string
  /** Invoke the user's event handler with a built {@link EventHandlerContext}. */
  invoke: (ctx: EventHandlerContext) => void | Promise<void>
}

/**
 * A manifest handler paired with its resolved entry point.
 *
 * For module handlers, `invoke` dynamically imports the path and calls the
 * default export. For subprocess handlers, `invoke` spawns the command with
 * the stdio protocol from the spec.
 */
export interface ResolvedHandler {
  /** Same as `ManifestHandler` from the manifest, narrowed for convenience. */
  definition: ManifestHandler
  /** Absolute path of the handler entry (for module) or executable (for subprocess). */
  entryAbsolute: string
  /**
   * Invoke the handler. The loader wires timeout and abort handling around
   * this call; handlers themselves just await whatever the user wrote.
   */
  invoke: (ctx: TUIContext) => Promise<TUIResult>
  /**
   * Optional availability predicate, captured from the handler module's
   * `available` named export (tool triggers only). When present and it returns
   * `false`, the loader hides this tool from `getExtraTools()` (and thus from
   * the model's tool list and its prompt section) for that turn. Absent ⇒
   * always advertised. See {@link ToolAvailability}.
   */
  available?: ToolAvailability
  /**
   * Optional per-call function, captured from the handler module's
   * `concurrencySafe` named export (tool triggers only). See
   * {@link ToolConcurrencySafe}.
   */
  concurrencySafe?: ToolConcurrencySafe
  /**
   * Optional tool-layer recovery hook, captured from the handler module's
   * `recover` named export (tool triggers only). See {@link ToolRecover}.
   */
  recover?: ToolRecover
  /**
   * Optional teardown hook, captured from the handler module's `dispose` named
   * export. Invoked by `PluginLoader.dispose()`. See {@link ToolDispose}.
   */
  dispose?: ToolDispose
}

/** Manifest form of a sideband kind. The registry sets the owner. */
export interface ManifestSidebandKind {
  /** Kind name. */
  kind: string
  /** Who writes the message. */
  direction: "to-model" | "from-model"
  /** Where the message sits in a request. */
  placement: "system" | "turn" | "tool-result" | "inline"
  /** Attribute declarations. Key order is render order. */
  attrs: Record<string, { type: "string" | "int" | "bool" | "enum"; values?: string[]; required?: boolean }>
  /** Body mode. */
  body: "none" | "text" | "raw"
  /** Layout. Default is inline. */
  layout?: "inline" | "block"
  /** Trust level of the content. */
  trust: "harness" | "untrusted"
  /** Short description. */
  summary: string
  /** Example message. */
  example?: { kind: string; attrs?: Record<string, string | number | boolean>; body?: string }
  /** Legacy alias names. */
  legacy?: string[]
  /** True when legacy bodies are escaped. */
  legacyBodyEscaped?: boolean
  /**
   * Optional. How a node of this kind shows to a person or a reader. Only
   * the plugin that owns the kind (the first in boot order) uses it.
   */
  display?: ManifestSidebandDisplay
}

/** The display handler of one sideband kind (manifest form). */
export interface ManifestSidebandDisplay {
  /**
   * A module handler. Only `type: "module"` and `export: "default"`: the
   * call is sync and in process.
   */
  handler: { type: "module"; path: string; export?: "default" }
  /** `true` gives `ctx.host` (the capability host of the owner plugin). Default false. */
  host?: boolean
}

/** The context of one display handler call. */
export interface SidebandDisplayContext {
  /** The session of the text. Absent: no session, the handler uses the attrs only. */
  sid?: string
  /** `"label"`: one short line. `"full"`: the label and, when the handler has it, the full text. */
  mode: SidebandDisplayMode
  /** Full mode: the largest `text` in UTF-8 bytes that the consumer wants. Absent: the handler default. */
  maxBytes?: number
  /** The read slice of the sideband API, with `neutralize`. */
  sideband: SidebandReader & Pick<SidebandApi, "neutralize">
  /**
   * The capability host of the owner plugin. Only with `display.host: true`
   * and a non-empty manifest `capabilities`.
   */
  host?: PluginHost
}

/**
 * A display handler: the default export of `display.handler.path`. Sync. It
 * must not throw: core catches a throw, warns one time for each kind, and
 * uses no display. A thenable result is a failure too (core does not await
 * it). `undefined`: no display, the consumer keeps its default.
 */
export type SidebandDisplayHandler = (
  node: SidebandNode,
  ctx: SidebandDisplayContext,
) => SidebandDisplay | undefined

/** Manifest form of an error renderer entry. */
export interface ManifestErrorRenderer {
  /** Entry id, unique inside one manifest. */
  id: string
  /** Module path of the renderer factory, relative to the package dir. */
  entry: string
  /** Export name of the factory in the module. Default `"default"`. */
  export?: string
}

/** Manifest form of a synthetic text provider entry. */
export interface ManifestSyntheticText {
  /** Entry id, unique inside one manifest. */
  id: string
  /**
   * Module path of the provider factory, relative to the package dir. The
   * module exports a factory that returns a `SyntheticTextProvider`. The
   * factory must be synchronous.
   */
  entry: string
  /** Export name of the factory in the module. Default `"default"`. */
  export?: string
  /**
   * The synthetic kinds the provider owns, as data. Each is a known
   * `SyntheticKind`. Discovery derives `synthetic:<kind>` provides from it,
   * and the loader checks it against `provider.kinds`. Optional for now.
   */
  kinds?: string[]
}

/** Manifest form of a built-in tool text provider entry. */
export interface ManifestToolText {
  /** Entry id, unique inside one manifest. */
  id: string
  /**
   * Module path of the provider factory, relative to the package dir. The
   * module exports a synchronous factory that returns a `ToolTextProvider`.
   */
  entry: string
  /** Export name of the factory in the module. Default `"default"`. */
  export?: string
  /** The built-in tool names the provider owns. Must equal `provider.tools`. */
  tools: string[]
}

/** Manifest form of a sideband codec entry. */
export interface ManifestSidebandCodec {
  /** Codec id. */
  id: string
  /** Module path of the codec factory. */
  entry: string
}

/** Variable values for a prompt template. */
export type PromptTemplateVars = Readonly<Record<string, string | number | boolean>>

/** One render request sent to a prompt template provider. */
export interface PromptRenderRequest {
  /** Id of the plugin that owns the template. */
  pluginId: string
  /** Absolute directory of that plugin. */
  pluginDir: string
  /** Template name, relative to the plugin prompts directory. */
  name: string
  /** Variable values. */
  vars?: PromptTemplateVars
  /**
   * Read a file of the owning plugin package as UTF-8 text, by a path
   * relative to `pluginDir` (for example `prompts/a.md`). Returns `null`
   * when the package has no such file. Works for a package on disk and for
   * a package embedded in a compiled binary, where `pluginDir` holds no
   * prompt files. The host sets it. A provider uses it before a disk read.
   */
  readText?: (rel: string) => string | null
}

/**
 * Prompt text from plugin CODE that core must render as a template. A plain
 * string from plugin code is data: core sends it unchanged. Core renders a
 * `PromptTemplateText` at its point of use (prompt fragment, hook context
 * entry, synthetic text) with `vars` plus the standard vars (`agentHome`).
 */
export interface PromptTemplateText {
  /** The template text. */
  template: string
  /** Variable values for this template. */
  vars?: PromptTemplateVars
}

/** Context of one core render call (`PromptTemplateProvider.expand`). */
export interface PromptExpandContext {
  /** Variable values (the standard vars and the template vars). */
  vars: PromptTemplateVars
  /** The sideband API (the codec decides the wire form). */
  sideband: SidebandApi
  /** Where the text comes from, for diagnostics (for example `plugin:<id>:PROMPT.md`). */
  source?: string
  /**
   * True for a {@link PromptTemplateText} from plugin code: the strict var
   * rules apply. False or absent for static prompt text (a contract text:
   * `PROMPT.md`, tool text, system prompt parts).
   */
  strict?: boolean
}

/** A prompt template provider. Supplied by the plugin that provides `prompts.template`. */
export interface PromptTemplateProvider {
  /** Render the named template. */
  render(req: PromptRenderRequest): string
  /**
   * Expand inline markers in text. With no `ctx`, the old behavior (old
   * callers). Core calls it with `ctx` at each point of use of a prompt text.
   */
  expand(text: string, ctx?: PromptExpandContext): string
}

/** Prompt template access for one plugin (`ctx.prompts`). */
export interface PluginPromptsContext {
  /** Render a template of this plugin. The host adds the plugin id and dir. */
  render(name: string, vars?: PromptTemplateVars): string
  /** Expand inline markers in text. */
  expand(text: string): string
}

/** Manifest form of the prompt template provider entry. */
export interface ManifestPromptTemplate {
  /** Provider id. */
  id: string
  /** Module path of the provider factory. */
  entry: string
}

/**
 * Manifest form of the tool-result transform entry. The loader collects it
 * (spec v6.1 D1). The default export of the module at `entry` is
 * `ToolResultTransformDecl[]` or a factory that returns it (see
 * `plugin-api/types/tool-result-chain`).
 */
export interface ManifestToolResultTransforms {
  /** Entry id. */
  id: string
  /** Module path of the module that exports the declarations. */
  entry: string
  /**
   * Time limit of each stage of this plugin, in ms (spec v6.1 D1 item 8).
   * The loader floors it and clamps it to 1..2000. Default 2000.
   */
  timeoutMs?: number
}

/** Slot of the system prompt that a base provider can fill. */
export type SystemPromptSlot = "instructions"

/** One text part for a system prompt slot. */
export interface SystemPromptPart {
  /** The slot that this text fills. */
  slot: SystemPromptSlot
  /** The text of the part. */
  text: string
}

/** Context that core passes to the identity method of a base provider. */
export interface SystemPromptIdentityContext {
  /** Kind of the active auth. */
  authKind: string
  /** Id of the active model. */
  modelId: string
}

/**
 * A system prompt base provider. At most one provider owns each slot, and at
 * most one provider supplies the identity.
 */
export interface SystemPromptBaseProvider {
  /** Return the base identity text, or undefined for none. */
  identity?(ctx: SystemPromptIdentityContext): string | undefined
  /**
   * The slots this provider owns, as data. Optional. With `slots`, core
   * calls {@link SystemPromptBaseProvider.instructionParts} at each build
   * with the facts ctx. Without `slots`, core keeps the old behavior: one
   * call with no ctx at register time.
   */
  readonly slots?: readonly SystemPromptSlot[]
  /**
   * Return the text parts. Core calls this when it builds the block.
   */
  instructionParts?(ctx?: SystemPromptPartsContext): SystemPromptPart[]
}

/** Facts core passes to {@link SystemPromptBaseProvider.instructionParts}. */
export interface SystemPromptPartsContext {
  /** Absolute path of the agent home directory. */
  agentHome: string
}

/** Manifest form of the system prompt base provider entry. */
export interface ManifestSystemPromptBase {
  /** Provider id. */
  id: string
  /** Module path of the provider factory. */
  entry: string
  /**
   * Does the provider supply the identity? Data. Discovery derives the
   * contract `text.system.identity` from it. Optional.
   */
  identity?: boolean
  /**
   * The slots the provider fills, as data: unique known slots. Discovery
   * derives `text.system.<slot>` for each. Optional.
   */
  slots?: SystemPromptSlot[]
}
