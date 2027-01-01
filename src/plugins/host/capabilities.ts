/**
 * Host capabilities — the decoupled, capability-oriented surface a plugin
 * consumes through its handler context (`ctx.host`).
 *
 * ## Why this exists
 *
 * A plugin must be able to live in its own repo. It may NOT import host
 * code (`src/...`) — not even type-only. So the host hands each plugin a
 * frozen {@link PluginHost} carrying exactly the capability namespaces
 * its manifest declared (`capabilities: ["sessions:read", ...]`). The
 * plugin re-declares the slice it uses as a LOCAL structural interface;
 * TypeScript's structural typing means the real frozen host satisfies it
 * at runtime. The types in THIS file are the host's source of truth:
 * `./factory.ts`'s `buildPluginHost` produces objects that satisfy them,
 * and `./providers/*` implement the backing logic against `src/session-*`
 * and `src/blob-store`.
 *
 * This is the single host-owned capability contract for plugins. Plugins
 * consume it structurally through the public plugin API; runtime backing logic
 * stays in this host package.
 *
 * @module plugins/host/capabilities
 */

import type { ProviderSessionInfo } from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkObserveApi } from "@minimal-agent/core/plugin-api/net/types"
import type {
  LlmForkApi,
  LlmSideRequest,
  LlmSideResult,
  ResolvedUtilityModel,
  SessionFilesApi,
  SessionMetaApi,
  TitleSource,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"
import type { UsagePeriod, UsageReport } from "@minimal-agent/core/plugin-api/utils/usage-report"

import type { PluginLogger } from "../../bus/diagnostic-bus.ts"
import type { Message } from "../../llm/messages.ts"
import type { ModelEntry } from "../../llm/model-registry.ts"
import type { RemovedChatInfo } from "../../session/removed-index.ts"
import type { RemovedSummary, RewindExpect, RewindNote } from "../../session/rewind-records.ts"
import type { RewindFailure } from "../../session/session-rewind.ts"
import type { MetaRecord, SessionRecord } from "../../session/session-store.ts"

import type { TransportRegistryApi } from "./transport-registry.ts"

export type { RemovedChatInfo } from "../../session/removed-index.ts"
export type {
  RemovedCounts,
  RemovedSummary,
  RewindExpect,
  RewindNote,
} from "../../session/rewind-records.ts"
export type { RewindFailure, RewindFailureCode } from "../../session/session-rewind.ts"

// ---------------------------------------------------------------------------
// Capability tokens
// ---------------------------------------------------------------------------

/**
 * Capability namespaces a plugin can request in its manifest. Each maps
 * to a frozen sub-API on {@link PluginHost}. The loader populates ONLY
 * granted namespaces; everything else is `undefined`, so a plugin must
 * defensively check before use.
 *
 * `models:read` / `models:register` (Wave D-2) expose the live model registry
 * (`src/llm/model-registry.ts`) so a plugin can read the catalog (or register
 * into it) without importing `registerModel` / `resolveModel` from `src/`.
 *
 * `sessions:write` and `tasks:read` are reserved names (declared so manifests
 * validate forward) but not implemented in this cut.
 */
export type CapabilityToken =
  | "sessions:read"
  | "sessions:write"
  | "sessions:meta"
  | "sessions:files"
  | "blobs:read"
  | "tasks:read"
  | "memory:read"
  | "presence:read"
  | "models:read"
  | "models:register"
  | "session-info:read"
  | "llm:complete"
  | "llm:fork"
  | "usage:read"
  | "context:compact"
  | "paths"
  | "transport:registry"
  | "network:observe"
  | "clock"
  | "logger"

/** Every recognized token. Manifest validation rejects anything not here. */
export const KNOWN_CAPABILITIES: readonly CapabilityToken[] = [
  "sessions:read",
  "sessions:write",
  "sessions:meta",
  "sessions:files",
  "blobs:read",
  "tasks:read",
  "memory:read",
  "presence:read",
  "models:read",
  "models:register",
  "session-info:read",
  "llm:complete",
  "llm:fork",
  "usage:read",
  "context:compact",
  "paths",
  "transport:registry",
  "network:observe",
  "clock",
  "logger",
] as const

/** Narrowing guard for an untrusted manifest string. */
export function isCapabilityToken(s: string): s is CapabilityToken {
  return (KNOWN_CAPABILITIES as readonly string[]).includes(s)
}

// ---------------------------------------------------------------------------
// Shared read-only value views
// ---------------------------------------------------------------------------

/** One row of the global session index. Cheap; no per-file read. */
export interface SessionIndexEntry {
  readonly sid: string
  readonly createdAt: string
  readonly cwd: string
  readonly model: string
}

/**
 * Liveness verdict. Baseline is the PID probe (`src/session-liveness.ts`);
 * when a presence producer is installed the `source` is `"presence"`.
 * `source: "none"` + `status: "unknown"` is the honest "I can't tell"
 * answer the plugin renders as "Unknown: missing Presence plugin".
 */
export type SessionLiveness =
  | {
      readonly status: "live"
      readonly source: "presence" | "pid"
      readonly pid?: number
      readonly since?: string
      readonly detail?: string
    }
  | { readonly status: "dead"; readonly source: "presence" | "pid"; readonly reason: string }
  | {
      readonly status: "unknown"
      readonly source: "presence" | "pid" | "none"
      readonly reason: string
    }

/**
 * One provider/model change in a session's lifetime. Reserved for when
 * model-change persistence lands; today the array is always empty
 * because the JSONL doesn't record changes yet.
 */
export interface ModelChangeEntry {
  readonly ts: string
  readonly fromModel: string
  readonly toModel: string
  readonly fromProvider?: string
  readonly toProvider?: string
  readonly effort?: string
}

/**
 * Always-available session metadata. Every sid-targeted action returns
 * this so the model never has to ask twice for "when / where / what
 * state". Fields not yet persisted (`provider`, `effort`, `modelChanges`)
 * are null/empty and the renderer is expected to say so honestly.
 */
export interface SessionMetaView {
  readonly sid: string
  readonly createdAt: string | null
  readonly cwd: string | null
  readonly model: string | null
  readonly provider: string | null
  readonly effort: string | null
  readonly agentVersion: string | null
  readonly parentSid: string | null
  /** Total records in the append-only log (upper bound of the stable-index space). */
  readonly recordCount: number
  /** Per-kind tally (user, assistant, tool_result, note, ...). */
  readonly counts: Readonly<Record<string, number>>
  /** Char budget for the first prompt line that the plugin builds. */
  readonly firstPromptChars: number
  /**
   * Raw first prompt: the first user record's text pieces
   * (one entry for string content, one per text block otherwise), or null
   * when the session has no user record. Unclipped, unnormalized.
   */
  readonly firstPromptParts: readonly string[] | null
  /** ISO timestamp of the newest record, or null when empty. */
  readonly lastActivity: string | null
  readonly liveness: SessionLiveness
  readonly modelChanges: readonly ModelChangeEntry[]
  readonly hasTasks: boolean
  readonly hasScratch: boolean
  readonly blobCount: number
  /**
   * The saved title that the catalog shows (display order: user, then ai, then
   * derived; SPEC §9.2). Absent when the sid has no saved title line; then
   * the first prompt is the fallback.
   */
  readonly title?: string
  /** The source of {@link title}. Absent when `title` is absent. */
  readonly titleSource?: TitleSource
}

/**
 * One record in a {@link RecordWindow}. `index` is the STABLE id: a
 * 0-based position in the append-only log that never shifts for an
 * existing record (writes only append). A running session growing at the
 * tail does not move a scanner's cursor over earlier records. `ts` rides
 * along so the model always has a time anchor.
 */
export interface RecordView {
  readonly index: number
  /** Stable user-record id, present only for user prompts. */
  readonly userId: string | null
  readonly kind: string
  readonly ts: string | null
  /** Effective preview budget (chars) requested for this record. */
  readonly previewChars: number
  /**
   * Unclipped body pieces, raw text only. The plugin adds any prefix per part
   * (by kind, toolName, role) and joins the parts. Core holds no prefix text.
   */
  readonly parts: readonly BodyPart[]
  /** Raw kind-specific values of the record. */
  readonly facts: RecordFacts
}

/** One piece of a record body, data only. */
export interface BodyPart {
  /** "text", "thinking", "tool_use", "tool_result", "message" (compact) or "raw" (unknown record). */
  readonly kind: string
  /** Raw text. For "tool_use" it is the JSON of the call input. */
  readonly text: string
  /** Tool name for "tool_use", else null. */
  readonly toolName: string | null
  /** Role for "message" parts only. */
  readonly role?: string
}

/**
 * Raw kind-specific values of a record. Absent or null when the kind has no such value.
 * An unknown record kind has all facts null (or zero/empty) and its raw JSON
 * is `parts[0].text` with kind "raw".
 */
export interface RecordFacts {
  /** user: content is a plain string. Null for other kinds. */
  readonly contentIsString: boolean | null
  /** user: tool_result block count. */
  readonly toolResultCount: number
  /** user: text block count. */
  readonly textBlockCount: number
  /** user: total block count. */
  readonly blockCount: number
  /** assistant: tool_use names in order. */
  readonly toolNames: readonly string[]
  /** assistant: has a text block. */
  readonly hasText: boolean
  /** assistant: raw stop reason. Null when absent. May be "": test truthiness in the plugin. */
  readonly stopReason: string | null
  /** tool_result: error flag. */
  readonly isError: boolean | null
  readonly toolUseId: string | null
  /** meta, target_switch */
  readonly model: string | null
  readonly cwd: string | null
  /** compact */
  readonly compactKind: string | null
  readonly reason: string | null
  readonly messagesBefore: number | null
  readonly messagesAfter: number | null
  /** rewind */
  readonly rewindTo: string | null
  readonly droppedCount: number | null
  /** history_edit */
  readonly backupSid: string | null
  readonly droppedRecordCount: number | null
  /** attach, detach */
  readonly pid: number | null
  /** attach */
  readonly hostname: string | null
  /** round_checkpoint */
  readonly round: number | null
}

/**
 * A stable, lazy window into a session's records. Only `items` crosses
 * into the plugin (and thus model context), never the whole transcript.
 * `total` is the full record count so the caller can compute next/prev
 * cursors without a second round-trip.
 */
export interface RecordWindow {
  readonly sid: string
  readonly items: readonly RecordView[]
  readonly total: number
  readonly firstIndex: number | null
  readonly lastIndex: number | null
}

/** One hit from a tool-call filter ("last 3 times Task was called"). */
export interface ToolCallHit {
  readonly index: number
  readonly ts: string | null
  readonly tool: string
  readonly toolUseId: string | null
  /** Raw tool input as stored. */
  readonly input: unknown
  /** JSON of `input`. Null means it cannot be serialized: the plugin supplies the text. */
  readonly inputJson: string | null
  /** Char budget requested for the input preview that the plugin builds. */
  readonly inputPreviewChars: number
}

/** One hit from a text search across one or many sessions. */
export interface SearchHit {
  readonly sid: string
  readonly index: number
  readonly ts: string | null
  readonly kind: string
  /**
   * Unclipped body pieces of the matched record (raw text, see `RecordView.parts`).
   * The body is `renderBody(parts)` when the caller passed `renderBody`, else the raw texts joined by a newline.
   */
  readonly parts: readonly BodyPart[]
  /**
   * Match start offset in the body (case-insensitive). The body is built by
   * `renderBody` when given. A match can lie inside text that `renderBody` adds.
   */
  readonly matchAt: number
  /** Match length in chars. */
  readonly matchLength: number
  /** Snippet budget (chars) requested for this search. */
  readonly previewChars: number
}

/** Metadata for one spilled tool-output blob. */
export interface BlobMeta {
  readonly toolUseId: string
  readonly bytes: number
  readonly mtime: string
}

// ---------------------------------------------------------------------------
// Capability sub-APIs
// ---------------------------------------------------------------------------

/** Options for {@link SessionsReadApi.window}. */
export interface WindowOpts {
  /** Anchor the window at the start (oldest) or end (newest) of history. */
  readonly anchor: "start" | "end"
  /** Records to skip from the anchor. Default 0. */
  readonly offset?: number
  /** Window size. Default 50, hard max 500. */
  readonly limit?: number
  /** Per-record body clip in chars. Default 600, min 80. */
  readonly previewChars?: number
}

/** Raw structured data of one session (data only, no text shaped by the host). */
export interface SessionRecordsView {
  readonly sid: string
  /** The meta record, or null when the file has none. */
  readonly meta: MetaRecord | null
  /** Every parsed record, in file order. */
  readonly records: readonly SessionRecord[]
  /** Model-facing messages (honors durable compact checkpoints). */
  readonly messages: readonly Message[]
}

/**
 * `sessions:read` — read-only access to the session store. The host does
 * the heavy scanning so only bounded results cross into plugin/model
 * context.
 */
export interface SessionsReadApi {
  list(opts?: {
    cwd?: string
    query?: string
    limit?: number
    offset?: number
  }): Promise<{ items: readonly SessionIndexEntry[]; total: number }>

  /** The saved title (user, AI, then derived), or null. Reads only the metadata sidecar. */
  title(sid: string): string | null

  /** Always-available metadata + liveness + counts. Null when sid unknown. */
  meta(sid: string): Promise<SessionMetaView | null>

  /** Stable-cursor window into records. Null when sid unknown. */
  window(sid: string, opts: WindowOpts): Promise<RecordWindow | null>

  /** Tool-call filter: "last/prev N/all times tool X was called". */
  toolCalls(
    sid: string,
    opts?: { tool?: string; limit?: number; offset?: number; newestFirst?: boolean },
  ): Promise<{ hits: readonly ToolCallHit[]; total: number } | null>

  /** Text search inside one session (sid set) or across recent sessions (sid omitted). */
  search(opts: {
    sid?: string
    query: string
    limit?: number
    offset?: number
    previewChars?: number
    maxSessions?: number
    /** Builds the body that `query` is matched against, from the raw parts. Default: texts joined by a newline. */
    renderBody?: (parts: readonly BodyPart[]) => string
  }): Promise<{ hits: readonly SearchHit[]; total: number; scannedSessions: number }>

  /** Raw records, meta and messages of one session. Null for an unknown sid. */
  records(sid: string): Promise<SessionRecordsView | null>
}

/** The input of {@link SessionsWriteApi.rewind}. The session is always the active one. */
export interface RewindInput {
  /** The id of the first prompt to remove. */
  targetUserId: string
  /** What the caller saw in the file. The act is refused with `changed` when it differs. */
  expect: RewindExpect
  /** `send`: the caller queues a prompt next. `stop`: nothing is sent. */
  mode: "send" | "stop"
  /** The description of the removed part. Absent: core counts the records. */
  removed?: RemovedSummary
  /** The note for the model. */
  note?: RewindNote
}

/** The result of a rewind or an undo. With `ok: false` the chat did not change. */
export type RewindResult =
  | {
      ok: true
      /** The id of the saved copy of the chat before the act. */
      removedChatId: string
      removedRecords: number
      /** True when the host cut the live messages and did not fold from disk. */
      liveCut: boolean
    }
  | RewindFailure

/** `sessions:write` — narrow, host-owned mutations of the active session. */
export interface SessionsWriteApi {
  /** Remove a prompt and everything after it. A full copy is saved first. */
  rewind(input: RewindInput): Promise<RewindResult>
  /** Make a removed chat active again. The active chat is saved first. */
  restoreRemovedChat(input: {
    removedChatId: string
    expect: RewindExpect
    removed?: RemovedSummary
    note?: RewindNote
  }): Promise<RewindResult>
  /** The newest removed chat, or null. */
  removedChat(): Promise<RemovedChatInfo | null>
  /** Each removed chat of the session, newest first. It reads no copy file. */
  removedChats(): Promise<readonly RemovedChatInfo[]>
  /** The old 2-call flow. New code uses `rewind`. */
  beginHistoryEdit(input: { targetUserId: string }): Promise<
    | {
        ok: true
        backupSid: string
        selectedText: string
        targetRecordIndex: number
        userPromptOrdinal: number
        totalUserPrompts: number
      }
    | { ok: false; code: string; message: string }
  >
  /** The old 2-call flow. New code uses `rewind`. */
  commitHistoryEdit(input: {
    targetUserId: string
    backupSid: string
  }): Promise<
    { ok: true; droppedRecordCount: number } | { ok: false; code: string; message: string }
  >
}

/** `blobs:read` — spilled tool-output access for a session. */
export interface BlobsReadApi {
  list(
    sid: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<{ items: readonly BlobMeta[]; total: number }>
  read(
    sid: string,
    toolUseId: string,
    opts?: { maxBytes?: number },
  ): Promise<{ text: string; bytes: number; clipped: boolean; path: string } | null>
}

/**
 * `presence:read` — best-effort "is this agent running and what's it
 * doing". Backed by `~/.minimal-agent/presence.jsonl` (agent-mesh). When
 * that file is absent every method returns the `unavailable`/`unknown`
 * shape so the plugin can be honest.
 */
export interface PresenceReadApi {
  /** True when a presence producer is installed (the jsonl exists). */
  available(): boolean
  /** Liveness for one sid via presence; `unknown/none` when unavailable. */
  liveness(sid: string): Promise<SessionLiveness>
}

/** `clock` — injectable now(), so time-dependent rendering is testable. */
export interface ClockApi {
  now(): number
  iso(): string
}

/**
 * `paths` — the host's resolved storage locations, so a plugin reaches the
 * SAME agent-home resolver the core uses (`src/agent-paths.ts` →
 * `@minimal-agent/core/plugin-api/utils/agent-paths`) WITHOUT importing it. Each
 * method returns an absolute path already resolved against the boot-published
 * `MINIMAL_AGENT_HOME`, so a relocated home is honored uniformly.
 *
 * A plugin that takes a workspace dependency could import the leaf resolver
 * directly; this capability is the decoupled alternative for plugins living in
 * their own repo (which must NOT import the leaf at runtime) and for code that
 * already has `ctx.host` in hand. Read-only; pure path math, no IO.
 */
export interface PathsApi {
  /** The agent home directory (`MINIMAL_AGENT_HOME` or `~/.minimal-agent`). */
  home(): string
  /** The sessions directory (`<home>/sessions`). */
  sessionsDir(): string
  /** The network-debug capture directory (`<home>/net-dbg`). */
  netDbgDir(): string
}

// ---------------------------------------------------------------------------
// models:read / models:register (Wave D-2)
// ---------------------------------------------------------------------------

/**
 * `models:read` — read-only view of the live model registry
 * (`src/llm/model-registry.ts`). A plugin uses this to resolve a model's
 * capabilities / pricing / tags (e.g. memory's cheap-tier pick, session-info's
 * context-window lookup, model-info's report) without importing `resolveModel`
 * / `findModelByTags` from `src/`. The returned {@link ModelEntry} objects are
 * the registry's own records; treat them as read-only.
 */
export interface ModelsReadApi {
  /** Look up a model by id or alias. `undefined` when not registered. */
  find(idOrAlias: string): ModelEntry | undefined
  /**
   * Provider-scoped lookup: the entry `providerId` registered for this id or
   * alias. `undefined` when that provider does not serve it (no cross-provider
   * fallback, unlike `find`, which is last-write-wins across providers).
   */
  findForProvider(idOrAlias: string, providerId: string): ModelEntry | undefined
  /** Look up a model by id or alias. Throws when not registered. */
  resolve(idOrAlias: string): ModelEntry
  /** Every registered model, in registration order. */
  list(): ModelEntry[]
  /**
   * First model for `providerId` whose `tags` include EVERY tag in `mustHave`
   * (insertion order wins). `undefined` when none match.
   */
  findByTags(providerId: string, mustHave: readonly string[]): ModelEntry | undefined
  /** The default model id a no-model session boots with. */
  defaultModelId(): string
  /**
   * The cheap utility model of `providerId` (default: the live session
   * provider): adapter `recommendUtilityModel()` only (no tag fallback).
   * `undefined` when none. Optional until the host wires it (C8).
   */
  utilityFor?(providerId?: string): ResolvedUtilityModel | undefined
}

/**
 * `models:register` — setup-time write access to the live model registry. A
 * provider plugin uses this to contribute its catalog (instead of importing
 * `registerModel` / `setDefaultModelId` from `src/`). Idempotent;
 * last-write-wins per id (collisions with an existing alias throw, surfacing
 * registration bugs early).
 *
 * NOTE (Wave D-2 finding): LLM provider plugins currently activate through the
 * dedicated provider loader (`src/llm/provider-discovery.ts` →
 * `ProviderPlugin.register()`, which takes no `ctx`), NOT through the TUI
 * capability host. So this namespace has no live provider consumer yet; it is
 * placed here so a future provider-loader convergence (or a TUI plugin that
 * needs to register a model) can use it without a new seam.
 */
export interface ModelsRegisterApi {
  /** Add or replace a model entry. Throws on id/alias collision. */
  register(entry: ModelEntry): void
  /** Declare the default model id a no-model session should boot with. */
  setDefault(id: string | null): void
}

// ---------------------------------------------------------------------------
// session-info:read (Wave G)
// ---------------------------------------------------------------------------

/**
 * Cumulative token counters for the current session. A provider-neutral,
 * read-only view of core's `SessionTokens` (`src/session-tokens.ts`) so a
 * plugin renders the "tokens this session" / context-size footer WITHOUT
 * importing `getSessionTokens` from `src/`.
 *
 * `contextSize` is the field to display (latest-turn footprint); the
 * cumulative `cacheRead` / `total` are inflated for cache-heavy providers and
 * kept for debug parity, not user display. `contextSizeEstimated` is true
 * when the latest turn had no billed `usage` and the size was estimated;
 * renderers may show a `~` marker. See the field notes on core's
 * `SessionTokens` for the inflation rationale.
 */
export interface SessionTokensView {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheCreate: number
  /** Of `cacheCreate`, the 1 hour TTL writes. Optional for older hosts. */
  readonly cacheCreate1h?: number
  /** Thinking tokens, a part of `output`. Optional for older hosts. */
  readonly thinking?: number
  /** Billed server web-search calls. Optional for older hosts. */
  readonly webSearchRequests?: number
  readonly total: number
  readonly turns: number
  readonly contextSize: number
  readonly contextSizeEstimated: boolean
}

/**
 * `session-info:read` — the live per-session provider + token snapshot the
 * `quota-status` / `session-info` footers render. Both pieces are host reads
 * the plugin must not do itself once it lives in its own repo:
 *
 *  - `providerInfo(modelId)` routes to the ACTIVE provider plugin's
 *    `fetchSessionInfo` (core `resolveProviderSessionInfo` in
 *    `src/llm/provider-session.ts`), returning the provider-neutral
 *    {@link ProviderSessionInfo} (quota windows, context window, model label).
 *    Async because a provider may probe the network; honors `signal`.
 *  - `tokens()` reads the process-wide session token counters (core
 *    `getSessionTokens` in `src/session-tokens.ts`) as a {@link SessionTokensView}.
 *
 * `ProviderSessionInfo` is already a leaf type
 * (`@minimal-agent/core/plugin-api/llm/provider-plugin`), so a plugin imports it
 * from the leaf and consumes it directly; `tokens()` returns the neutral view
 * above so no core `SessionTokens` import is needed.
 */
export interface SessionInfoReadApi {
  /** Resolve the active provider's session snapshot for `modelId`. */
  providerInfo(
    modelId: string,
    opts?: {
      signal?: AbortSignal
      providerId?: string
      credentialName?: string
      authKind?: "api-key" | "oauth"
    },
  ): Promise<ProviderSessionInfo>
  /** Read the cumulative session token counters. */
  tokens(): SessionTokensView
}

// ---------------------------------------------------------------------------
// llm:complete (Wave G)
// ---------------------------------------------------------------------------

/**
 * A one-shot, non-streaming LLM completion request. Provider-neutral: the
 * plugin supplies a system prompt + a single user text and gets the model's
 * full response as a string. The host resolves credentials (the model's provider auth),
 * builds the wire request, runs the transport (`canonicalSendFn`), and drains
 * the stream to text — the plugin never touches auth, the transport, or the
 * `SendOptions` shape.
 */
export interface LlmCompleteRequest {
  /** Model id to complete against. Absent ⇒ the host's default summary model. */
  model?: string
  /** System prompt text. */
  system: string
  /** The single user turn's text. */
  userText: string
  /** Max output tokens. Host applies a sensible default when absent. */
  maxTokens?: number
  /** Per-call timeout in ms. Host applies a default when absent. */
  timeoutMs?: number
}

/**
 * `llm:complete` — a host-run, one-shot text completion so a plugin (e.g.
 * `memory`'s summary regen) can call the model WITHOUT importing
 * the auth resolver / `canonicalSendFn` from `src/`. The whole auth → send → drain
 * pipeline stays host-side; the plugin passes content and receives text.
 * Reserved for background, non-interactive completions (summaries, titles).
 */
export interface LlmCompleteApi {
  /** Run a one-shot completion; resolves to the model's full text response. */
  complete(req: LlmCompleteRequest): Promise<string>
  /**
   * One bounded side call with a rich result (one attempt, no retry). Never
   * throws on timeout or abort: read `stopReason`. Usage goes to the aux
   * bucket. Optional until the host wires it (C3).
   */
  request?(req: LlmSideRequest): Promise<LlmSideResult>
}

// Side-call and session-title contract types. The leaf package is the single
// source; the host re-exports them so the two copies cannot drift.
export type {
  LlmForkApi,
  LlmForkAvailability,
  LlmForkErrorReason,
  LlmForkKind,
  LlmForkRequest,
  LlmForkResult,
  LlmForkTail,
  LlmSideOutputSchema,
  LlmSidePurpose,
  LlmSideReason,
  LlmSideRequest,
  LlmSideResult,
  LlmSideStopReason,
  LlmSideUsage,
  ResolvedUtilityModel,
  SessionFileCreate,
  SessionFilesApi,
  SessionMetaApi,
  SessionTitleInput,
  SessionTitleRecordView,
  SessionTitleState,
  SessionTitleUsage,
  TitleSource,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

// ---------------------------------------------------------------------------
// usage:read (Wave G)
// ---------------------------------------------------------------------------

/**
 * `usage:read` — folded token/cost usage reports for the `/usage` overlay.
 * The heavy work (scanning the whole sessions dir off disk, decoding events,
 * pricing them against the model registry) stays host-side in
 * `src/quota/usage-stats.ts`; only the bounded {@link UsageReport} crosses into
 * the plugin. This lets the usage plugin live in its own repo without importing
 * `scanUsageEvents` / `aggregateUsage` from `src/` (which reach
 * `src/llm/pricing` + `src/llm/model-registry` + `src/session/*`).
 *
 * `UsageReport` / `UsagePeriod` are already leaf types
 * (`@minimal-agent/core/plugin-api/utils/usage-report`), so the plugin consumes the
 * results directly. One `scanUsageEvents()` backs both methods, so `reports()`
 * costs the same single disk scan the interactive overlay needs to switch
 * periods without re-reading.
 */
export interface UsageReadApi {
  /** Fold usage for ONE period (single scan). */
  report(period: UsagePeriod): UsageReport
  /** Fold usage for EVERY period from one scan (for the overlay's switcher). */
  reports(): Record<UsagePeriod, UsageReport>
}

// ---------------------------------------------------------------------------
// context:compact
// ---------------------------------------------------------------------------

/** Queue options for {@link ContextCompactApi.requestCompact}. */
export interface RequestCompactOpts {
  readonly reason?: string
  readonly mode?: string
  readonly keepTail?: number
  readonly focus?: string
}

/** Result of a queue request. Queue semantic only, never compacts inline. */
export interface RequestCompactResult {
  readonly queued: boolean
}

/**
 * `context:compact` — queue-only compact request. The plugin asks, the
 * agent loop drains between tool rounds via the existing compact path.
 */
export interface ContextCompactApi {
  requestCompact(opts?: RequestCompactOpts): RequestCompactResult | Promise<RequestCompactResult>
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

/**
 * The frozen capability host handed to a plugin via `ctx.host`. Only
 * the namespaces the manifest declared are populated; the rest are
 * `undefined`. The optionality is deliberate — a plugin must check
 * (`if (!host.sessions) return error`) before use.
 */
export interface PluginHost {
  readonly capabilities: readonly CapabilityToken[]
  readonly sessions?: SessionsReadApi
  readonly sessionsWrite?: SessionsWriteApi
  /** `sessions:meta` — session titles in the sidecar (see `SessionMetaApi`). */
  readonly sessionMeta?: SessionMetaApi
  /** `sessions:files` — immutable files of the plugin in a session (see `SessionFilesApi`). */
  readonly sessionFiles?: SessionFilesApi
  readonly blobs?: BlobsReadApi
  readonly presence?: PresenceReadApi
  readonly models?: ModelsReadApi
  readonly modelsRegistry?: ModelsRegisterApi
  readonly sessionInfo?: SessionInfoReadApi
  readonly llm?: LlmCompleteApi
  /** `llm:fork` : replay the live request of the session (`./providers/llm-fork.ts`). */
  readonly llmFork?: LlmForkApi
  readonly usage?: UsageReadApi
  readonly compact?: ContextCompactApi
  readonly paths?: PathsApi
  /**
   * `transport:registry` — the host-brokered store a transport-PROVIDER plugin
   * (e.g. `minimal-agent-cloud`) writes into and a CONSUMER plugin (Intercom)
   * reads, so a remote transport reaches Intercom without either plugin
   * importing the other (dependency inversion, mirroring `models:register` /
   * `models:read`). Core treats a transport as opaque (`{id}`-only); the
   * consumer re-declares the full shape locally. See `./transport-registry.ts`.
   */
  readonly transportRegistry?: TransportRegistryApi
  /**
   * `network:observe` : read-only taps on the raw traffic of the host network
   * client. The observer runs before any adapter parses the response, cannot
   * change traffic, and cannot break a request. See
   * `../../network/wire-observer.ts`.
   */
  readonly network?: NetworkObserveApi
  readonly clock?: ClockApi
  readonly logger?: PluginLogger
}
