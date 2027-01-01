/**
 * Transport-facing option + response types the agent loop hands to its
 * injectable `sendFn`, plus the small model-id helpers the agent uses to
 * normalize a context-variant alias before resolving a model.
 *
 * These are provider-neutral: `SendOptions` carries auth, the conversation,
 * generation knobs, and streaming callbacks; `StreamedResponse` is the
 * assembled turn the transport returns. Every provider adapter consumes the
 * canonical request/event types underneath; this module is the agent-loop
 * surface the transport codec maps to/from.
 *
 * @module llm/transport/types
 */

import type { ProxySpeedupConfig } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import type { ToolInputFault } from "../../../plugin-api/src/llm/tool-arguments.ts"
import type { AuthResult } from "../../auth/auth.ts"
import type { PluginEventsPort } from "../../bus/plugin-events-port.ts"
import type { StatusPort } from "../../bus/status-port.ts"
import type { Diagnostics } from "../../diagnostics/hub.ts"
import type { NetworkClient } from "../../network/index.ts"
import type { SidebandApi } from "../../sideband/types.ts"
import type { PartialTextUse } from "../canonical-events.ts"
import type { UsageRecord } from "../codec/usage-record.ts"
import type { ContentBlock, Message } from "../messages.ts"

import type { RequestInspector } from "./request-inspector.ts"

type MaybePromise<T> = T | Promise<T>

/**
 * Request-kind classifier. Controls the request's feature set and gating:
 * - `"conversation"`: full agentic feature set.
 * - `"quota"`: minimal probe (no thinking/effort), for cheap quota checks.
 * - `"title"`: structured-output, no thinking, for title generation.
 *
 * Provider-neutral: each adapter maps the kind onto its own wire knobs.
 */
export type RequestType = "quota" | "title" | "conversation"

/**
 * A top-level system-prompt block carried on {@link SendOptions.system}. The
 * `cache_control` shape mirrors the persisted block cache hint (snake_case,
 * unchanged for resume compatibility). This is the request-level system shape,
 * distinct from {@link ContentBlock} conversation content inside `messages[]`.
 */
export interface SystemBlock {
  /** Always `"text"` for the standard flow. */
  type: "text"
  /** Block content. */
  text: string
  /** Prompt caching control. */
  cache_control?: {
    type: "ephemeral"
    /** Cache TTL. Defaults to 5m when omitted. */
    ttl?: "5m" | "1h"
    /** "global" shares the cache org-wide; omit for per-session caching. */
    scope?: "global"
  }
}

/** A `text` or `thinking` content block started or stopped streaming. */
export interface StreamBlockEdge {
  block: "text" | "thinking"
  edge: "start" | "stop"
}

/**
 * Options for one streaming completion handed to the agent's transport
 * (`Agent.sendFn`).
 *
 * Most fields have sensible defaults. Override `requestType` for quota checks
 * or title generation, which use a reduced feature set.
 */
export interface SendOptions {
  /** Authenticated credentials. */
  auth: AuthResult
  /** Conversation history. Sent in full on every request. */
  messages: Message[]
  /** System prompt blocks. */
  system?: SystemBlock[]
  /** Model ID. */
  model?: string
  /**
   * Provider selected at boot, for scoped model resolution. When set, the
   * transport uses it to disambiguate model entries when two providers
   * register the same bare model ID (e.g. two gateways serving the same
   * upstream model). Optional.
   */
  selectedProviderId?: string
  /**
   * Credential name to resolve for this request's provider. When the provider
   * has multiple stored credentials (e.g. "Work" and "Personal"), this selects
   * which one the transport reads from the auth store. Omit to use the
   * provider's default displayName entry (the single-credential common case).
   * Set at boot from CLI `--credential-name` / config `credentialName` and
   * carried on every request so mid-session sends resolve the same credential
   * that startup did.
   */
  credentialName?: string
  /** Max output tokens. */
  maxTokens?: number
  /** Stream the response. Default: true. */
  stream?: boolean
  /**
   * Request type: controls the feature set and gating.
   * - `"conversation"` (default): full feature set.
   * - `"quota"`: minimal, no thinking/effort (cheap quota checks).
   * - `"title"`: structured-output, no thinking (title generation).
   */
  requestType?: RequestType
  /** Network client used for API transport. */
  networkClient?: NetworkClient
  /**
   * Diagnostics handle of the caller (S20). The transport reports retries,
   * stalls, and auth refreshes here, and stamps it on each network request.
   * AgentCore passes its own. Without one the transport uses the process bus.
   */
  diagnostics?: Diagnostics
  /**
   * The session sideband API. The transport puts it on the provider
   * `RunContext.sideband`. It does not change the request bytes. AgentCore
   * passes its own. Absent: the provider gets none.
   */
  sideband?: SidebandApi
  /**
   * Adaptive thinking config. Pass `false` to disable.
   *
   * `display` controls visibility of streamed thinking deltas:
   * - `"summarized"`: the provider streams plaintext thinking deltas.
   * - `"omitted"`: only the opaque signature is returned (no plaintext
   *   deltas), for faster time-to-first-text-token. Some models default to
   *   this; the caller must explicitly request `"summarized"` to see
   *   reasoning on those models.
   */
  thinking?: { type: "adaptive"; display?: "summarized" | "omitted" } | false
  /**
   * Effort level and/or structured output format.
   * - `effort`: model computation budget.
   * - `format`: JSON schema for structured outputs.
   */
  outputConfig?: {
    effort?: string
    format?: { type: string; schema?: unknown }
  }
  /** Tool definitions sent in the request. */
  tools?: Array<{ name: string; description?: string; input_schema: unknown }>
  /** Temperature. Default: not sent (provider uses its default). */
  temperature?: number
  /**
   * Speed mode. `"fast"` opts into a provider's premium dispatch tier where
   * supported. Capability-gated: ignored on models whose registry entry
   * doesn't declare `speedFast: true`. Default: omitted.
   */
  speed?: "normal" | "fast"
  /**
   * Provider-neutral service/capacity tier (opaque string). Threaded to the
   * provider plugin, which maps it to its own `service_tier` wire field and
   * validates it. The core never interprets the value. Default: omitted.
   * See {@link CanonicalRequest.serviceTier}.
   */
  serviceTier?: string
  /**
   * Context-management edits sent at the top level where the provider
   * supports them. Pass `null` to opt out, or omit for the provider default
   * on `requestType:"conversation"`.
   */
  contextManagement?: { edits: Array<{ type: string; keep?: string }> } | null
  /** Called for native model thinking chunks as they stream. */
  onThinkingDelta?: (text: string) => MaybePromise<void>
  /**
   * Called when a `text` or `thinking` content block starts or stops
   * streaming. `AgentCore` sets it, and turns each edge into a
   * `block_started` or `block_stopped` event. A host reads those events.
   * A stop edge fires after the closed block is on `blocks[]`.
   */
  onBlockEdge?: (edge: StreamBlockEdge) => MaybePromise<void>
  /**
   * Mid-stream wire-idle watchdog: if the server stops delivering response
   * body bytes for this many ms after first body activity (no terminator
   * yet), the attempt is aborted and the outer retry loop tries again.
   * Wire bytes are authoritative; CanonicalEvent yields are a fallback.
   *
   * Env `MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS`, else the silent-block budget
   * (300 s, see `stream-timeouts.ts`). An explicit value wins. Guards against a stream that streams
   * partial content then stops without a terminator. Set lower in tests for
   * fast deterministic coverage.
   */
  streamIdleTimeoutMs?: number

  /**
   * Absolute upper bound on a single attempt, in ms. Belt-and-suspenders
   * against pathological hangs the idle watchdog might miss (e.g. a stream
   * that keeps sending pings forever but no real content).
   *
   * Defaults to `30 * 60_000` (30 minutes). A model with adaptive thinking
   * on a hard prompt can legitimately think for many minutes; this cap is
   * generous to avoid false positives.
   */
  attemptHardTimeoutMs?: number

  /**
   * Pre-stream deadline in ms: attempt start → first **response body activity**
   * (non-empty body chunk; CanonicalEvents are a fallback). Covers request
   * send, upload, wait-for-headers, and headers→first-byte. Wired into
   * `withStreamWatchdog` (MA-882492 / legacy `65ab8ca`). Mid-stream idle
   * (`streamIdleTimeoutMs`) arms only after first body activity — not at
   * attempt start.
   *
   * Without a value: before the headers, `60_000` for a remote URL host and
   * `120_000` for a local one (loopback, private or link-local address, LAN
   * name); env `MINIMAL_AGENT_RESPONSE_HEADERS_TIMEOUT_MS` replaces that
   * base. Each pre-stream retry doubles it, up to `240_000`. After the
   * headers arrive, at least `120_000`. An explicit value here is fixed: it
   * wins over all of these and does not grow (wrap-up and tests set it).
   * When this deadline trips the attempt is aborted with tagged
   * `stream_idle` + `stallPhase: "pre-stream"` so the outer retry loop uses
   * a polite pre-stream backoff (not the mid-stream sub-second thrash).
   */
  responseHeadersTimeoutMs?: number

  /**
   * Optional cancellation signal forwarded to the underlying network
   * transport. When the signal aborts mid-request the transport tears down
   * the stream and the iterator throws an `AbortError`. Used by the REPL's
   * Esc/Ctrl+C handling to cancel an in-flight turn.
   */
  signal?: AbortSignal

  /**
   * Live status port (spec S23): where this send reports its phase
   * (`sending`, then `receiving`) and its byte activity. The transport
   * never reads a global status bus; with no port, it reports nothing.
   */
  statusPort?: StatusPort

  /**
   * Live-output telemetry port (spec S28): where streamed-output token
   * progress reports, per run. The transport never reads a global
   * plugin-bus pointer; with no port, it reports nothing.
   */
  pluginEvents?: PluginEventsPort

  /**
   * Where the `llm.requestWillSend` event goes. Default: the process channel
   * (`processRequestInspector()`). The transport builds the event only when
   * this channel has a subscriber.
   */
  requestInspector?: RequestInspector

  /**
   * Optional delta-proxy speedup overlay for native Chat Completions providers.
   * When set on a native conversation send, `canonicalAttemptFn` wraps the
   * attempt's network client with `withDeltaProxyTransport`.
   */
  proxySpeedup?: ProxySpeedupConfig
}

/** One tool call of a response whose arguments were not a JSON object. */
export interface FaultyToolInput {
  /** The id of the `tool_use` block. Its `input` is `{}`. */
  id: string
  /** What the arguments were. The text that the model sent is not here. */
  got: ToolInputFault
}

/**
 * Structured response the transport returns after streaming completes.
 *
 * Contains all parsed content blocks (thinking, tool_use, text) plus a
 * convenience `text` field with the concatenated text. Use `blocks` to feed
 * back into conversation history; use `text` for the prose.
 */
export interface StreamedResponse {
  /** All content blocks in the order they appeared in the stream. */
  blocks: ContentBlock[]
  /** Concatenated text from text blocks only: convenience accessor. */
  text: string
  /** Stop reason (e.g. `"end_turn"`, `"tool_use"`, `"max_tokens"`). */
  stopReason: string | null
  /** At max_tokens, at least one tool lacked a completion signal. Run no calls. */
  truncatedToolBatch?: boolean
  /**
   * Set when a cut stream left a tool call that must not run, and only the text
   * stayed. At `max_tokens`, {@link truncatedToolBatch} says the same.
   */
  droppedToolCall?: true
  /**
   * The calls whose arguments were not a JSON object. Do not run them: give
   * each one an error result. Absent: none.
   */
  toolInputFaults?: readonly FaultyToolInput[]
  /**
   * Set to `true` when the provider adapter stripped thinking blocks in-flight
   * to recover from a request rejection, signaling core to latch strip mode
   * and persist it in the session record.
   */
  readonly thinkingStripped?: boolean
  /**
   * Provider-assigned id for THIS response, captured from the stream's
   * `message_start` (`messageId`). On OpenAI Responses this is the
   * `response.id` (e.g. `"resp_..."`) that a future request could thread
   * back via `previous_response_id` to enable server-side history.
   *
   * Captured here so the id is no longer silently dropped at the canonical
   * to legacy bridge. NOTE: populating this field does NOT by itself enable
   * stateful resend; the agent loop still sends full history every turn (see
   * `Agent` class doc). Closing that loop (delta-resend keyed off this id)
   * is deliberately out of scope and is only viable on `store:true` requests
   * (Azure-only in OpenAI's reference client; API-key alone is still
   * `store:false`), never on OAuth/`store:false`. Absent when the stream
   * reported no `message_start` id.
   */
  responseId?: string
  /**
   * Provider message id to store on the assistant history message
   * (`Message.providerMessageId`). Equal to {@link responseId}, but set only
   * when the stream reached `message_stop`. Absent on salvaged, aborted, or
   * errored streams and on providers that report no id.
   */
  providerMessageId?: string
  /**
   * Stop-reason categorization. Populated on `stopReason: "refusal"` (and
   * other categorized stops). `null` on normal end_turn/tool_use/max_tokens.
   * Opaque `type` string the host can route on, optional `message` for
   * display.
   */
  stopDetails?: { type: string; message?: string } | null
  /** From {@link StreamErrorEvent.noPartialText} of a cut stream. */
  noPartialText?: true
  /** From {@link StreamErrorEvent.partialTextFor} of a cut stream. */
  partialTextFor?: PartialTextUse
  /**
   * Billed token usage for THIS turn, as reported by the provider. Merged
   * from the stream's start (input + cache counters) and end (output) so
   * the caller can persist the turn's exact footprint to the session log.
   * Absent when the stream never reported usage (e.g. an aborted turn).
   *
   * Includes the thinking-token count, the cache-write TTL split, and
   * server web-search calls when the provider reports them. See
   * {@link UsageRecord}.
   */
  usage?: UsageRecord
}

/**
 * The agent's injectable transport: streams text deltas while running, then
 * returns the assembled {@link StreamedResponse}. This is the `Agent.sendFn`
 * seam. The default implementation routes each request to its model's
 * provider adapter; tests inject their own.
 */
export type TransportFn = (opts: SendOptions) => AsyncGenerator<string, StreamedResponse, undefined>

/**
 * A single raw streaming event, as a provider's stream parser sees it before
 * translation to canonical events. Kept as a loose shape for the assemblers
 * that still consume raw events directly.
 */
export interface StreamEvent {
  type: string
  index?: number
  delta?: {
    type: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: string
    stop_sequence?: string | null
  }
  message?: { id: string; model: string; usage: unknown }
  content_block?: {
    type: string
    text?: string
    thinking?: string
    signature?: string
    /** Opaque payload for `redacted_thinking` blocks. */
    data?: string
    id?: string
    name?: string
    input?: Record<string, unknown>
    caller?: { type: string }
  }
  usage?: unknown
  context_management?: { applied_edits: unknown[] }
}

/**
 * Model information returned by a provider's list-models endpoint: the
 * models the authenticated principal can access.
 */
export interface ModelInfo {
  id: string
  display_name?: string
  type: string
  created_at?: string
}

/**
 * Strip a client-side context-variant suffix (`[1m]` / `[2m]`) from a model
 * ID. The suffix is a UI convention meaning "use the large-context variant
 * of this model"; the real model ID sent on the wire has no suffix (the
 * large-context window is activated by a capability flag instead). This
 * helper strips the suffix so model resolution sees a valid ID.
 *
 * @param model - Model ID, possibly with a `[1m]` / `[2m]` suffix.
 * @returns Model ID with the suffix removed.
 */
export function normalizeModelForAPI(model: string): string {
  return model.replace(/\[(1|2)m\]/gi, "")
}

/**
 * Check whether a model string requests the large (`[1m]`) context window.
 * Case-insensitive. Used to decide whether to opt into the large-context
 * capability.
 *
 * @param model - Model ID to inspect.
 * @returns True if the model has a `[1m]` suffix.
 */
export function has1mContext(model: string): boolean {
  return /\[1m\]/i.test(model)
}
