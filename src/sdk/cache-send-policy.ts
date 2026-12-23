/**
 * The prompt-cache policy of the send step (F1, F2, F2b), kept out of
 * {@link AgentCore} (max-lines budget).
 *
 * - F1 `cacheAnchor`: pass `anchor: true` to the rolling-breakpoint helper.
 *   Default ON: only an explicit `false` turns it off.
 * - F2 `thinkingHistory: "keep"`: do not strip older thinking, but ONLY when
 *   the model's capability data explicitly clears it
 *   (`capabilities.thinkingHistoryKeep === true`), says it keeps all prior
 *   thinking (`capabilities.priorThinking === "keep-all"`), AND its wire takes
 *   explicit per-block cache markers (`capabilities.caching.explicit`). Core
 *   stays provider-neutral: the gate is data. Any model without those three
 *   capability flags keeps today's strip, whatever the flag.
 * - F2b: a 400 that rejects the kept thinking ("cannot be modified", or an
 *   invalid thinking `signature`) latches strip mode for the rest of the
 *   session. The send step then resends the same turn once with the strip.
 *
 * @module sdk/cache-send-policy
 */

import { type RollingCacheOptions, THINKING_OMITTED_TEXT } from "../agent/cache.ts"
import type { ThinkingHistoryMode } from "../cache/cache-flags.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"

import type { SessionPersistence, ThinkingLadderStep, ThinkingPolicyState } from "./ports.ts"
import { lookupModelEntry } from "./run-temperature.ts"

/** Default number of compactions before re-probing `"keep"` after a fallback latch. */
export const DEFAULT_REPROBE_AFTER_COMPACTIONS = 1

/** Per-session cache flags and fallback-ladder state. One object per {@link AgentCore}. */
export interface CacheSendState {
  readonly anchor: boolean
  readonly thinkingHistory: ThinkingHistoryMode
  /** Current fallback ladder step (`"keep"` | `"strip"` | `"strip_all"`). */
  ladderStep: ThinkingLadderStep
  /** Compactions required before re-probing `"keep"` after a fallback latch. */
  reprobeAfterCompactions: number
  /** Compactions completed since the current fallback latch was armed. */
  compactionsSinceLatch: number
  /** Reason for the most recent fallback latch, when latched. */
  lastFailureReason?: string
  /** 0-based assistant message index of the first assistant turn whose thinking is kept. */
  keepFromAssistantIndex?: number
  /** Derived from `ladderStep`: true when `"keep"` mode is latched to strip. */
  readonly stripLatched: boolean
}

interface PersistedPolicySnapshot {
  mode: ThinkingHistoryMode
  ladderStep: ThinkingLadderStep
  reason?: string
  keepFromAssistantIndex?: number
}

/** Tracks the last persisted thinking policy per state to avoid redundant JSONL writes. */
const persistedPolicies = new WeakMap<CacheSendState, PersistedPolicySnapshot>()

function isThinkingBlock(b: ContentBlock): boolean {
  return b.type === "thinking" || (b.type as string) === "redacted_thinking"
}

function validKeepBoundary(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

function countAssistantMessages(messages: readonly Message[]): number {
  let count = 0
  for (const m of messages) {
    if (m.role === "assistant") count++
  }
  return count
}

function stripThinkingBeforeAssistantIndex(
  messages: readonly Message[],
  keepFromAssistantIndex: number,
): Message[] {
  if (keepFromAssistantIndex <= 0) return [...messages]
  let assistantIdx = 0
  return messages.map((m) => {
    if (m.role !== "assistant") return m
    const idx = assistantIdx++
    if (idx >= keepFromAssistantIndex || typeof m.content === "string") return m
    const kept = m.content.filter((b) => !isThinkingBlock(b))
    if (kept.length === m.content.length) return m
    if (kept.length === 0) return { ...m, content: [{ type: "text", text: THINKING_OMITTED_TEXT }] }
    return { ...m, content: kept }
  })
}

/**
 * Compute the effective 0-based assistant message index from which thinking is
 * kept on resume. Preserves a previously persisted boundary and advances it to
 * `assistantCount - 1` when resuming a legacy or `"strip"` session under
 * `"keep"`.
 */
export function computeKeepFromAssistantIndex(
  messages: readonly Message[],
  initialThinkingPolicy: ThinkingPolicyState | undefined,
  thinkingHistory: ThinkingHistoryMode | undefined,
): number | undefined {
  const prevBoundary = validKeepBoundary(initialThinkingPolicy?.keepFromAssistantIndex)
  if (thinkingHistory !== "keep") return prevBoundary
  const assistantCount = countAssistantMessages(messages)
  if (
    assistantCount > 0 &&
    (initialThinkingPolicy === undefined || initialThinkingPolicy.mode === "strip")
  ) {
    return Math.max(prevBoundary ?? 0, Math.max(0, assistantCount - 1))
  }
  return prevBoundary
}

/**
 * Build the state from the core config. The anchor defaults ON (undefined is
 * ON, only `false` is off). The thinking history defaults to strip. A persisted
 * fallback latch (`"strip"` or `"strip_all"`) is restored ONLY when it carries
 * a non-empty `reason` (an actual failure/heal latch); a plain config switch to
 * `"strip"` never latches failure.
 */
export function createCacheSendState(config: {
  cacheAnchor?: boolean
  thinkingHistory?: ThinkingHistoryMode
  initialThinkingPolicy?: ThinkingPolicyState
  initialMessages?: readonly Message[]
}): CacheSendState {
  const thinkingHistory: ThinkingHistoryMode = config.thinkingHistory === "keep" ? "keep" : "strip"
  const initial = config.initialThinkingPolicy
  const hasFailureLatch =
    initial !== undefined &&
    (initial.ladderStep === "strip" || initial.ladderStep === "strip_all") &&
    typeof initial.reason === "string" &&
    initial.reason.trim().length > 0
  const ladderStep: ThinkingLadderStep = hasFailureLatch ? initial.ladderStep : "keep"
  const keepFrom = computeKeepFromAssistantIndex(
    config.initialMessages ?? [],
    initial,
    thinkingHistory,
  )
  const state: CacheSendState = {
    anchor: config.cacheAnchor !== false,
    thinkingHistory,
    ladderStep,
    reprobeAfterCompactions: initial?.reprobeAfterCompactions ?? DEFAULT_REPROBE_AFTER_COMPACTIONS,
    compactionsSinceLatch: initial?.compactionsSinceLatch ?? 0,
    ...(hasFailureLatch ? { lastFailureReason: initial.reason } : {}),
    ...(keepFrom !== undefined && keepFrom > 0 ? { keepFromAssistantIndex: keepFrom } : {}),
    get stripLatched(): boolean {
      return this.thinkingHistory === "keep" && this.ladderStep !== "keep"
    },
  }
  if (initial !== undefined) {
    persistedPolicies.set(state, {
      mode: initial.mode,
      ladderStep: initial.ladderStep,
      ...(initial.reason !== undefined ? { reason: initial.reason } : {}),
      ...(initial.keepFromAssistantIndex !== undefined && initial.keepFromAssistantIndex > 0
        ? { keepFromAssistantIndex: initial.keepFromAssistantIndex }
        : {}),
    })
  }
  return state
}

/**
 * Strip-to-keep resume rule: on EVERY resume under `thinkingHistory === "keep"`,
 * compute the effective `keepFromAssistantIndex` (preserving any persisted cut
 * boundary and advancing to `assistantCount - 1` for legacy or `"strip"`
 * sessions) and strip `thinking` / `redacted_thinking` blocks from every
 * assistant message with 0-based assistant index `< keepFromAssistantIndex`.
 * Assistant turns at or after the boundary stay untouched.
 */
export function normalizeResumedMessagesForKeep(
  messages: readonly Message[],
  initialThinkingPolicy: ThinkingPolicyState | undefined,
  thinkingHistory: ThinkingHistoryMode | undefined,
): Message[] {
  if (thinkingHistory !== "keep") return [...messages]
  const keepFrom = computeKeepFromAssistantIndex(messages, initialThinkingPolicy, thinkingHistory)
  if (keepFrom === undefined || keepFrom <= 0) return [...messages]
  return stripThinkingBeforeAssistantIndex(messages, keepFrom)
}

/**
 * Persist the active `thinking_policy` lazily when the effective mode, fallback
 * latch, or cut boundary changed relative to the last persisted record. Default
 * `"strip"` sessions with no prior policy record write nothing. Plain switches
 * to `"strip"` write `ladderStep: "keep"` with no `reason` so they never latch.
 */
export function persistThinkingPolicyIfNeeded(
  state: CacheSendState,
  model: string,
  providerId: string | undefined,
  persistence: SessionPersistence | null | undefined,
): void {
  if (!persistence?.appendThinkingPolicy) return
  const effectiveMode: ThinkingHistoryMode = keepsThinkingHistory(state, model, providerId)
    ? "keep"
    : "strip"
  const keepFrom =
    state.keepFromAssistantIndex !== undefined && state.keepFromAssistantIndex > 0
      ? state.keepFromAssistantIndex
      : undefined
  const prev = persistedPolicies.get(state)
  if (effectiveMode === "keep") {
    if (
      prev?.mode === "keep" &&
      prev.ladderStep === "keep" &&
      prev.keepFromAssistantIndex === keepFrom
    ) {
      return
    }
    const rec: ThinkingPolicyState = {
      mode: "keep",
      ladderStep: "keep",
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
    }
    persistence.appendThinkingPolicy(rec)
    persistedPolicies.set(state, rec)
    return
  }
  if (state.stripLatched) {
    if (
      prev?.mode === "strip" &&
      prev.ladderStep === state.ladderStep &&
      prev.reason === state.lastFailureReason
    ) {
      return
    }
    const rec: ThinkingPolicyState = {
      mode: "strip",
      ladderStep: state.ladderStep,
      ...(state.lastFailureReason !== undefined ? { reason: state.lastFailureReason } : {}),
      reprobeAfterCompactions: state.reprobeAfterCompactions,
      compactionsSinceLatch: state.compactionsSinceLatch,
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
    }
    persistence.appendThinkingPolicy(rec)
    persistedPolicies.set(state, rec)
    return
  }
  if (prev?.mode === "keep") {
    const rec: ThinkingPolicyState = {
      mode: "strip",
      ladderStep: "keep",
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
    }
    persistence.appendThinkingPolicy(rec)
    persistedPolicies.set(state, rec)
  }
}

/**
 * Seed `AgentCore`'s initial messages and {@link CacheSendState} in one call
 * (keeps `agent-core.ts` within its line budget).
 */
export function initCacheSend(config: {
  cacheAnchor?: boolean
  thinkingHistory?: ThinkingHistoryMode
  initialThinkingPolicy?: ThinkingPolicyState
  initialMessages?: Message[]
}): { state: CacheSendState; messages: Message[] } {
  return {
    state: createCacheSendState(config),
    messages: normalizeResumedMessagesForKeep(
      config.initialMessages ?? [],
      config.initialThinkingPolicy,
      config.thinkingHistory,
    ),
  }
}

/**
 * Sync the active thinking policy for an {@link AgentCore}-shaped host
 * (keeps `agent-core.ts` within its line budget).
 */
export function syncThinkingPolicy(
  state: CacheSendState,
  host: {
    getModel(): string
    getProviderId(): string | undefined
    sessionPersistence: SessionPersistence | null
  },
): void {
  persistThinkingPolicyIfNeeded(
    state,
    host.getModel(),
    host.getProviderId(),
    host.sessionPersistence,
  )
}

/**
 * True when this send may keep the thinking of older turns: the flag is
 * `"keep"`, no F2b latch, and the model is explicitly cleared
 * (`thinkingHistoryKeep === true`), keeps all prior thinking
 * (`priorThinking === "keep-all"`), and uses a wire with explicit cache
 * markers (`caching.explicit === true`).
 */
export function keepsThinkingHistory(
  state: CacheSendState | undefined,
  model: string,
  providerId: string | undefined,
): boolean {
  if (
    !state ||
    state.thinkingHistory !== "keep" ||
    state.stripLatched ||
    state.ladderStep !== "keep"
  ) {
    return false
  }
  // No cross-provider lookup: an unknown provider keeps today's strip.
  if (providerId === undefined || providerId === "") return false
  const entry = lookupModelEntry(model, providerId)
  if (!entry || entry.capabilities.caching.explicit !== true) return false
  if (entry.capabilities.thinkingHistoryKeep !== true) return false
  return entry.capabilities.priorThinking === "keep-all"
}

/**
 * Anthropic accepts at most 4 `cache_control` breakpoints in one request.
 * Keep it equal to `MAX_CACHE_MARKERS` in `plugin-api/src/llm/cache-marker-cap.ts`.
 * That wire cap is the final guard. This send-policy cap makes `SendOptions`,
 * the `message.willSend` listeners and the live snapshot see the same markers
 * that the wire sends.
 */
export const MAX_CACHE_BREAKPOINTS = 4

/** The message markers of one send: the rolling tail marker and the anchor. */
const MESSAGE_MARKERS_WITH_ANCHOR = 2

/**
 * The options for `withRollingCacheBreakpoint` of one send. `system` is the
 * system prompt of the same request. Core emits at most 2 system markers, so
 * the anchor normally fits alongside the tail marker inside
 * {@link MAX_CACHE_BREAKPOINTS}. If a caller or plugin adds extra system
 * markers so the total would go above the cap, the anchor drops while the tail
 * marker always stays.
 */
export function rollingCacheOptions(
  state: CacheSendState | undefined,
  keepThinking: boolean,
  // Structural type, not `SystemBlock`: it keeps sdk free of a transport import.
  system?: readonly { readonly cache_control?: unknown }[],
): RollingCacheOptions {
  const out: RollingCacheOptions = {}
  const systemMarkers = system?.filter((b) => b.cache_control !== undefined).length ?? 0
  const anchorFits = systemMarkers + MESSAGE_MARKERS_WITH_ANCHOR <= MAX_CACHE_BREAKPOINTS
  // No state (a caller without a core config) gets the default: anchor ON.
  if (state?.anchor !== false && anchorFits) out.anchor = true
  if (keepThinking) out.keepThinking = true
  return out
}

/** HTTP status of a thrown provider error, when it carries one. */
function errorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined
  const e = err as { status?: unknown; opts?: { status?: unknown }; message?: unknown }
  if (typeof e.status === "number") return e.status
  if (typeof e.opts?.status === "number") return e.opts.status
  const m = typeof e.message === "string" ? /\bAPI (\d{3})\b/.exec(e.message) : null
  return m ? Number(m[1]) : undefined
}

/** The error text of a thrown value. */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === "string" ? err : String(err)
}

/**
 * True for an HTTP 400 that rejects thinking blocks: "... `thinking` or
 * `redacted_thinking` blocks ... cannot be modified", or a `signature` error
 * that also names thinking (a signature error that is not about thinking is
 * not matched).
 *
 * The 5.6 prefix-check error ("... bound to a different conversation ...") is
 * not matched. The provider plugin heals it: it sends again with
 * `block_binding.prefix_mismatch_behavior: "drop_block"`. A strip here does
 * not help. Old thinking with a gap before it fails the same check, and the
 * F2b strip latch then holds for the whole session.
 */
export function isThinkingHistoryRejection(err: unknown): boolean {
  if (errorStatus(err) !== 400) return false
  const text = errorText(err)
  if (/bound to a different conversation/i.test(text)) return false
  if (/thinking/i.test(text) && /cannot be modified/i.test(text)) return true
  return /`?signature`?/i.test(text) && /thinking/i.test(text)
}

/** Max length of the server error text in the F2b warn. */
const WARN_ERROR_MAX_CHARS = 300

/** The error text cut to {@link WARN_ERROR_MAX_CHARS} characters. */
function truncateErrorText(text: string): string {
  return text.length <= WARN_ERROR_MAX_CHARS ? text : `${text.slice(0, WARN_ERROR_MAX_CHARS)}…`
}

/**
 * F2b. After a failed send that kept the thinking history: when the error is
 * a thinking rejection, latch strip mode, warn once, and return true (the
 * caller resends the same turn once). Else return false.
 */
export function latchStripAfterRejection(
  state: CacheSendState | undefined,
  err: unknown,
  diagnostics: Diagnostics,
  model: string,
): boolean {
  if (
    !state ||
    state.thinkingHistory !== "keep" ||
    state.stripLatched ||
    !isThinkingHistoryRejection(err)
  ) {
    return false
  }
  const reason = truncateErrorText(errorText(err))
  state.ladderStep = "strip"
  state.lastFailureReason = reason
  diagnostics.warn(
    "cache.thinking-fallback",
    `kept thinking history rejected; retrying with strip for this session: ${reason}`,
    { model },
  )
  return true
}

/**
 * Provider-heal fallback latch. When the provider healed a request by stripping
 * thinking blocks (`StreamedResponse.thinkingStripped === true`), latch strip
 * mode for the rest of the session so later turns stay stripped and never
 * re-trigger the heal loop. Idempotent when already latched or not in `"keep"`.
 */
export function latchStripAfterProviderHeal(
  state: CacheSendState | undefined,
  diagnostics: Diagnostics,
  model: string,
): boolean {
  if (!state || state.thinkingHistory !== "keep" || state.ladderStep !== "keep") return false
  state.ladderStep = "strip"
  state.lastFailureReason = "provider-healed"
  diagnostics.warn(
    "cache.thinking-fallback",
    "provider stripped thinking history to heal request; latching strip for this session",
    { model, from: "keep", to: "strip", reason: "provider-healed" },
  )
  return true
}
