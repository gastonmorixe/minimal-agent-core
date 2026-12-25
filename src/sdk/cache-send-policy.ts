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

export type { ThinkingLadderStep }

/** Default number of compactions before re-probing `"keep"` after a fallback latch. */
export const DEFAULT_REPROBE_AFTER_COMPACTIONS = 1

/** Upper cap on exponential backoff for post-compaction re-probes. */
export const MAX_REPROBE_AFTER_COMPACTIONS = 64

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
  /** True while a post-compaction `"keep"` re-probe is awaiting its first clean response. */
  reprobeInFlight?: boolean
  /** Reason for the most recent fallback latch, when latched. */
  lastFailureReason?: string
  /** 0-based assistant message index of the first assistant turn whose thinking is kept. */
  keepFromAssistantIndex?: number
  /** Count of self-scheduled automatic ladder retries already used. */
  ladderRetryCount?: number
  /** Epoch ms of the next scheduled automatic ladder retry. */
  nextLadderRetryAt?: number
  /** Delay in ms of the scheduled automatic ladder retry. */
  ladderRetryDelayMs?: number
  /** True when the automatic ladder retry budget is spent. */
  ladderRetryLimitReached?: boolean
  /** Derived from `ladderStep`: true when `"keep"` mode is latched to strip. */
  readonly stripLatched: boolean
}

interface PersistedPolicySnapshot {
  mode: ThinkingHistoryMode
  ladderStep: ThinkingLadderStep
  reason?: string
  reprobeAfterCompactions?: number
  compactionsSinceLatch?: number
  keepFromAssistantIndex?: number
  ladderRetryCount?: number
  nextLadderRetryAt?: number
  ladderRetryDelayMs?: number
  ladderRetryLimitReached?: boolean
}

/** Tracks the last persisted thinking policy per state to avoid redundant JSONL writes. */
const persistedPolicies = new WeakMap<CacheSendState, PersistedPolicySnapshot>()

/** States whose in-memory policy changed and must be persisted on the next sync. */
const dirtyStates = new WeakSet<CacheSendState>()

/** States whose last policy save failed: the warning of this failure is out. */
const saveFailureWarned = new WeakSet<CacheSendState>()

/** Suffix of the saved failure reason once the automatic retry budget is spent. */
export const LADDER_EXHAUSTED_NOTE = "; automatic retries exhausted"

/** Mark `state` so the next {@link persistThinkingPolicyIfNeeded} writes it. */
export function markThinkingPolicyDirty(state: CacheSendState): void {
  dirtyStates.add(state)
}

/** Normalize a policy record into the last-persisted snapshot shape. */
function policySnapshot(rec: ThinkingPolicyState): PersistedPolicySnapshot {
  return {
    mode: rec.mode,
    ladderStep: rec.ladderStep,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    ...(rec.reprobeAfterCompactions !== undefined
      ? { reprobeAfterCompactions: rec.reprobeAfterCompactions }
      : {}),
    ...(rec.compactionsSinceLatch !== undefined
      ? { compactionsSinceLatch: rec.compactionsSinceLatch }
      : {}),
    ...(rec.keepFromAssistantIndex !== undefined && rec.keepFromAssistantIndex > 0
      ? { keepFromAssistantIndex: rec.keepFromAssistantIndex }
      : {}),
    ...(rec.ladderRetryCount !== undefined ? { ladderRetryCount: rec.ladderRetryCount } : {}),
    ...(rec.nextLadderRetryAt !== undefined ? { nextLadderRetryAt: rec.nextLadderRetryAt } : {}),
    ...(rec.ladderRetryDelayMs !== undefined ? { ladderRetryDelayMs: rec.ladderRetryDelayMs } : {}),
    ...(rec.ladderRetryLimitReached !== undefined
      ? { ladderRetryLimitReached: rec.ladderRetryLimitReached }
      : {}),
  }
}

/**
 * The snapshot of a restored record, in the shape that
 * {@link persistThinkingPolicyIfNeeded} writes, so a resume with no change
 * writes nothing. It holds only what the record says: a boundary computed at
 * this resume is not saved yet, so it is not here.
 */
function restoredSnapshot(initial: ThinkingPolicyState): PersistedPolicySnapshot {
  const { mode, ladderStep, keepFromAssistantIndex } = initial
  const reprobe = initial.reprobeAfterCompactions ?? DEFAULT_REPROBE_AFTER_COMPACTIONS
  if (mode === "keep") {
    // A keep record omits the default backoff, the reason and the counters.
    return policySnapshot({
      mode,
      ladderStep,
      ...(reprobe > DEFAULT_REPROBE_AFTER_COMPACTIONS ? { reprobeAfterCompactions: reprobe } : {}),
      ...(keepFromAssistantIndex !== undefined ? { keepFromAssistantIndex } : {}),
    })
  }
  if (ladderStep === "keep") return policySnapshot(initial)
  return policySnapshot({
    ...initial,
    reprobeAfterCompactions: reprobe,
    compactionsSinceLatch: initial.compactionsSinceLatch ?? 0,
  })
}

/**
 * The single writer of `thinking_policy` records (updates snapshot and dirty
 * flag). It never throws: a failed save (for example ENOSPC) must not replace
 * a good response, a provider error or an abort. It warns one time for each
 * failure and keeps the state dirty, so the next save writes the record again.
 */
function writeThinkingPolicy(
  state: CacheSendState,
  persistence: SessionPersistence | null | undefined,
  rec: ThinkingPolicyState,
  diagnostics: Diagnostics,
): void {
  if (!persistence?.appendThinkingPolicy) return
  try {
    persistence.appendThinkingPolicy(rec)
  } catch (err) {
    dirtyStates.add(state)
    if (saveFailureWarned.has(state)) return
    saveFailureWarned.add(state)
    diagnostics.warn(
      "cache.thinking-policy-save",
      `thinking policy not saved, the next save tries again: ${truncateErrorText(errorText(err))}`,
      { mode: rec.mode, ladderStep: rec.ladderStep },
    )
    return
  }
  saveFailureWarned.delete(state)
  persistedPolicies.set(state, policySnapshot(rec))
  dirtyStates.delete(state)
}

/**
 * Reset the automatic ladder retry: the budget, the schedule, and the
 * "retries exhausted" suffix of the failure reason. Called after a good
 * response, at a post-compaction re-probe, and when the mode or the model
 * does not keep thinking. A later failure then starts at the first delay.
 *
 * @param state - The cache-send state of the session.
 */
export function resetLadderRetryBudget(state: CacheSendState): void {
  if (
    state.ladderRetryCount === undefined &&
    state.ladderRetryLimitReached === undefined &&
    state.ladderRetryDelayMs === undefined &&
    state.nextLadderRetryAt === undefined
  ) {
    return
  }
  delete state.ladderRetryCount
  delete state.ladderRetryLimitReached
  delete state.ladderRetryDelayMs
  delete state.nextLadderRetryAt
  if (state.lastFailureReason?.endsWith(LADDER_EXHAUSTED_NOTE)) {
    state.lastFailureReason = state.lastFailureReason.slice(0, -LADDER_EXHAUSTED_NOTE.length)
  }
  dirtyStates.add(state)
}

/** True when two persisted snapshots carry identical policy fields. */
function sameSnapshot(a: PersistedPolicySnapshot | undefined, b: PersistedPolicySnapshot): boolean {
  if (a === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Include optional ladder auto-retry fields on a record when present. */
function withLadderRetryFields(state: CacheSendState): Partial<ThinkingPolicyState> {
  return {
    ...(state.ladderRetryCount !== undefined ? { ladderRetryCount: state.ladderRetryCount } : {}),
    ...(state.nextLadderRetryAt !== undefined
      ? { nextLadderRetryAt: state.nextLadderRetryAt }
      : {}),
    ...(state.ladderRetryDelayMs !== undefined
      ? { ladderRetryDelayMs: state.ladderRetryDelayMs }
      : {}),
    ...(state.ladderRetryLimitReached !== undefined
      ? { ladderRetryLimitReached: state.ladderRetryLimitReached }
      : {}),
  }
}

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
 * `"strip"` never latches failure. The automatic retry fields are restored only
 * under `"keep"`: strip mode has no ladder, so it never waits or retries.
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
    ...(initial?.ladderRetryCount !== undefined
      ? { ladderRetryCount: initial.ladderRetryCount }
      : {}),
    ...(initial?.nextLadderRetryAt !== undefined
      ? { nextLadderRetryAt: initial.nextLadderRetryAt }
      : {}),
    ...(initial?.ladderRetryDelayMs !== undefined
      ? { ladderRetryDelayMs: initial.ladderRetryDelayMs }
      : {}),
    ...(initial?.ladderRetryLimitReached !== undefined
      ? { ladderRetryLimitReached: initial.ladderRetryLimitReached }
      : {}),
    get stripLatched(): boolean {
      return this.thinkingHistory === "keep" && this.ladderStep !== "keep"
    },
  }
  if (initial !== undefined) persistedPolicies.set(state, restoredSnapshot(initial))
  if (thinkingHistory !== "keep") resetLadderRetryBudget(state)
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
  diagnostics: Diagnostics,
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
  const dirty = dirtyStates.has(state)
  if (effectiveMode === "keep") {
    const reprobeKeep =
      state.reprobeAfterCompactions > DEFAULT_REPROBE_AFTER_COMPACTIONS
        ? state.reprobeAfterCompactions
        : undefined
    const rec: ThinkingPolicyState = {
      mode: "keep",
      ladderStep: "keep",
      ...(reprobeKeep !== undefined ? { reprobeAfterCompactions: reprobeKeep } : {}),
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
    }
    if (!dirty && sameSnapshot(prev, policySnapshot(rec))) return
    writeThinkingPolicy(state, persistence, rec, diagnostics)
    return
  }
  // Strip mode with a saved latch writes only when a saved field changed, for
  // example when it cleared the retry fields of an earlier keep run.
  if (state.stripLatched || (dirty && prev?.mode === "strip")) {
    const rec: ThinkingPolicyState = {
      mode: "strip",
      ladderStep: state.ladderStep,
      ...(state.lastFailureReason !== undefined ? { reason: state.lastFailureReason } : {}),
      reprobeAfterCompactions: state.reprobeAfterCompactions,
      compactionsSinceLatch: state.compactionsSinceLatch,
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
      ...withLadderRetryFields(state),
    }
    if (!dirty && sameSnapshot(prev, policySnapshot(rec))) return
    writeThinkingPolicy(state, persistence, rec, diagnostics)
    return
  }
  if (prev?.mode === "keep") {
    const rec: ThinkingPolicyState = {
      mode: "strip",
      ladderStep: "keep",
      ...(keepFrom !== undefined ? { keepFromAssistantIndex: keepFrom } : {}),
    }
    writeThinkingPolicy(state, persistence, rec, diagnostics)
  }
}

/**
 * Seed `AgentCore`'s initial messages and {@link CacheSendState} in one call
 * (keeps `agent-core.ts` within its line budget). When `targetMessages` is
 * supplied, normalized initial messages are pushed into it directly.
 */
export function initCacheSend(
  config: {
    cacheAnchor?: boolean
    thinkingHistory?: ThinkingHistoryMode
    initialThinkingPolicy?: ThinkingPolicyState
    initialMessages?: Message[]
  },
  targetMessages?: Message[],
): { state: CacheSendState; messages: Message[] } {
  const messages = normalizeResumedMessagesForKeep(
    config.initialMessages ?? [],
    config.initialThinkingPolicy,
    config.thinkingHistory,
  )
  if (targetMessages) {
    for (const m of messages) targetMessages.push(m)
  }
  return { state: createCacheSendState(config), messages }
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
    diagnostics: Diagnostics
  },
): void {
  persistThinkingPolicyIfNeeded(
    state,
    host.getModel(),
    host.getProviderId(),
    host.sessionPersistence,
    host.diagnostics,
  )
}

/**
 * True when the model's capability metadata explicitly allows keeping thinking
 * across turns: `thinkingHistoryKeep === true`, `priorThinking === "keep-all"`,
 * and `caching.explicit === true` on a known provider.
 */
export function modelAllowsKeepThinking(model: string, providerId: string | undefined): boolean {
  // No cross-provider lookup: an unknown provider keeps today's strip.
  if (providerId === undefined || providerId === "") return false
  const entry = lookupModelEntry(model, providerId)
  if (!entry || entry.capabilities.caching.explicit !== true) return false
  if (entry.capabilities.thinkingHistoryKeep !== true) return false
  return entry.capabilities.priorThinking === "keep-all"
}

/**
 * Resolve the effective thinking-history policy for one send.
 *
 * Returns `"strip"` whenever `state` is absent, `thinkingHistory !== "keep"`,
 * or the model does not allow keep-all thinking. Otherwise returns the active
 * ladder step (`"keep"`, `"strip"`, or `"strip_all"`).
 */
export function effectiveThinkingPolicy(
  state: CacheSendState | undefined,
  model: string,
  providerId: string | undefined,
): ThinkingLadderStep {
  if (!state || state.thinkingHistory !== "keep") return "strip"
  if (!modelAllowsKeepThinking(model, providerId)) return "strip"
  return state.ladderStep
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
  return effectiveThinkingPolicy(state, model, providerId) === "keep"
}

/**
 * Read-only snapshot of the thinking-history policy for the active target.
 * Frontends use it to decide whether an opt-in `keep` reminder applies.
 */
export interface ThinkingHistoryStatus {
  /** Configured thinking-history mode (`"strip"` or `"keep"`). */
  readonly mode: ThinkingHistoryMode
  /** Effective policy sent on the wire for the current target. */
  readonly effectivePolicy: ThinkingLadderStep
  /** True when the current target's model capabilities allow `keep`. */
  readonly modelAllowsKeep: boolean
  /** True when a 400 fallback or provider-heal latch stepped off `"keep"`. */
  readonly fallbackLatched: boolean
}

/** Build a read-only {@link ThinkingHistoryStatus} for one target. */
export function thinkingHistoryStatusOf(
  state: CacheSendState | undefined,
  model: string,
  providerId: string | undefined,
): ThinkingHistoryStatus {
  return {
    mode: state?.thinkingHistory === "keep" ? "keep" : "strip",
    effectivePolicy: effectiveThinkingPolicy(state, model, providerId),
    modelAllowsKeep: modelAllowsKeepThinking(model, providerId),
    fallbackLatched: state !== undefined && state.ladderStep !== "keep",
  }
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
  policyOrKeep: boolean | ThinkingLadderStep,
  // Structural type, not `SystemBlock`: it keeps sdk free of a transport import.
  system?: readonly { readonly cache_control?: unknown }[],
): RollingCacheOptions {
  const out: RollingCacheOptions = {}
  const systemMarkers = system?.filter((b) => b.cache_control !== undefined).length ?? 0
  const anchorFits = systemMarkers + MESSAGE_MARKERS_WITH_ANCHOR <= MAX_CACHE_BREAKPOINTS
  // No state (a caller without a core config) gets the default: anchor ON.
  if (state?.anchor !== false && anchorFits) out.anchor = true
  if (typeof policyOrKeep === "boolean") {
    if (policyOrKeep) out.keepThinking = true
  } else if (policyOrKeep === "keep") {
    out.keepThinking = true
    out.thinkingPolicy = "keep"
  } else if (policyOrKeep === "strip_all") {
    out.thinkingPolicy = "strip_all"
  }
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
 * Classify a thinking-history HTTP 400 into a short provider-neutral reason,
 * or return `undefined` when the error is not a thinking-history rejection.
 */
function classifyThinkingRejection(err: unknown): string | undefined {
  if (errorStatus(err) !== 400) return undefined
  const text = errorText(err)
  if (/bound to a different conversation/i.test(text)) return undefined
  if (/thinking\.type\.disabled/i.test(text)) return undefined
  if (/thinking\.signature:\s*Field required/i.test(text)) return "missing thinking signature"
  if (/Invalid\s+`?signature`?\s+in\s+`?thinking`?\s+block/i.test(text)) {
    return "invalid thinking signature"
  }
  if (/Invalid\s+`?data`?\s+in\s+`?redacted_thinking`?\s+block/i.test(text)) {
    return "invalid redacted thinking data"
  }
  if (/(?:redacted_)?thinking`?[\s\S]{0,80}?cannot be modified/i.test(text)) {
    return "thinking block cannot be modified"
  }
  if (
    /Expected\s+`?thinking`?\s+or\s+`?redacted_thinking`?/i.test(text) ||
    /Expected\b[\s\S]*\bthinking\b[\s\S]*\bfound\b[\s\S]*\btool_use\b/i.test(text)
  ) {
    return "expected thinking block"
  }
  return undefined
}

/**
 * True for an HTTP 400 that rejects serialized thinking blocks (invalid or
 * missing signature, invalid `redacted_thinking` data, modified thinking block,
 * or expected thinking block), regardless of message or content index.
 *
 * Explicitly excludes `"bound to a different conversation"` (handled first by
 * the provider plugin via prefix-mismatch drop) and `"thinking.type.disabled"`
 * (a request config error, not a thinking-history error).
 */
export function isThinkingHistoryRejection(err: unknown): boolean {
  return classifyThinkingRejection(err) !== undefined
}

/** Max length of the server error text in the F2b warn. */
const WARN_ERROR_MAX_CHARS = 300

/** The error text cut to {@link WARN_ERROR_MAX_CHARS} characters. */
function truncateErrorText(text: string): string {
  return text.length <= WARN_ERROR_MAX_CHARS ? text : `${text.slice(0, WARN_ERROR_MAX_CHARS)}…`
}

/**
 * Advance the self-healing thinking ladder after a thinking-history HTTP 400
 * (`keep` to `strip` to `strip_all`, then stop).
 *
 * Only runs when `state.thinkingHistory === "keep"` and `err` matches
 * {@link isThinkingHistoryRejection}. Emits one `cache.thinking-fallback`
 * warning per transition and returns the next step to retry on the same turn,
 * or `undefined` when no further step exists.
 */
export function advanceThinkingLadder(
  state: CacheSendState | undefined,
  err: unknown,
  diagnostics: Diagnostics,
  model: string,
): ThinkingLadderStep | undefined {
  if (!state || state.thinkingHistory !== "keep") return undefined
  const reason = classifyThinkingRejection(err)
  if (reason === undefined) return undefined
  const detail = truncateErrorText(errorText(err))
  if (state.ladderStep === "keep") {
    if (state.reprobeInFlight) {
      state.reprobeAfterCompactions = Math.min(
        MAX_REPROBE_AFTER_COMPACTIONS,
        state.reprobeAfterCompactions * 2,
      )
      delete state.reprobeInFlight
    }
    state.ladderStep = "strip"
    state.lastFailureReason = reason
    state.compactionsSinceLatch = 0
    dirtyStates.add(state)
    diagnostics.warn(
      "cache.thinking-fallback",
      `kept thinking history rejected (${reason}); retrying with strip: ${detail}`,
      {
        model,
        from: "keep",
        to: "strip",
        reason,
        reprobeAfterCompactions: state.reprobeAfterCompactions,
      },
    )
    return "strip"
  }
  if (state.ladderStep === "strip") {
    delete state.reprobeInFlight
    state.ladderStep = "strip_all"
    state.lastFailureReason = reason
    state.compactionsSinceLatch = 0
    dirtyStates.add(state)
    diagnostics.warn(
      "cache.thinking-fallback",
      `stripped thinking history still rejected (${reason}); retrying with strip_all: ${detail}`,
      {
        model,
        from: "strip",
        to: "strip_all",
        reason,
        reprobeAfterCompactions: state.reprobeAfterCompactions,
      },
    )
    return "strip_all"
  }
  return undefined
}

/**
 * F2b. Backwards-compatible wrapper over {@link advanceThinkingLadder} for a
 * single `keep` to `strip` fallback transition.
 */
export function latchStripAfterRejection(
  state: CacheSendState | undefined,
  err: unknown,
  diagnostics: Diagnostics,
  model: string,
): boolean {
  if (!state || state.ladderStep !== "keep") return false
  return advanceThinkingLadder(state, err, diagnostics, model) === "strip"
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
  if (state.reprobeInFlight) {
    state.reprobeAfterCompactions = Math.min(
      MAX_REPROBE_AFTER_COMPACTIONS,
      state.reprobeAfterCompactions * 2,
    )
    delete state.reprobeInFlight
  }
  state.ladderStep = "strip"
  state.lastFailureReason = "provider-healed"
  state.compactionsSinceLatch = 0
  dirtyStates.add(state)
  diagnostics.warn(
    "cache.thinking-fallback",
    "provider stripped thinking history to heal request; latching strip for this session",
    { model, from: "keep", to: "strip", reason: "provider-healed" },
  )
  return true
}

/**
 * Record a clean `"keep"` response. When a post-compaction re-probe was in
 * flight, clears `reprobeInFlight` and resets the backoff counter to
 * {@link DEFAULT_REPROBE_AFTER_COMPACTIONS}.
 *
 * @returns True when an in-flight re-probe was confirmed clean.
 */
export function noteCleanKeepResponse(state: CacheSendState | undefined): boolean {
  if (!state || !state.reprobeInFlight || state.ladderStep !== "keep") return false
  delete state.reprobeInFlight
  const backoffChanged = state.reprobeAfterCompactions !== DEFAULT_REPROBE_AFTER_COMPACTIONS
  state.reprobeAfterCompactions = DEFAULT_REPROBE_AFTER_COMPACTIONS
  if (backoffChanged) dirtyStates.add(state)
  return true
}

/**
 * Update thinking-history latch and boundary state after a compaction commits.
 *
 * Always clears `keepFromAssistantIndex` (and persists `0` when it was
 * positive) because pre-compaction turns have been replaced. When `"keep"` mode
 * is latched to `"strip"` or `"strip_all"`, increments `compactionsSinceLatch`
 * and triggers a `"keep"` re-probe once the backoff threshold is reached.
 */
export function onCompactionSucceeded(
  state: CacheSendState | undefined,
  persistence: SessionPersistence | null | undefined,
  diagnostics: Diagnostics,
  model: string,
): void {
  if (!state) return
  const hadKeepFrom = state.keepFromAssistantIndex !== undefined && state.keepFromAssistantIndex > 0
  delete state.keepFromAssistantIndex
  if (state.thinkingHistory === "keep" && state.ladderStep !== "keep") {
    state.compactionsSinceLatch += 1
    if (state.compactionsSinceLatch >= state.reprobeAfterCompactions) {
      state.ladderStep = "keep"
      state.compactionsSinceLatch = 0
      state.reprobeInFlight = true
      delete state.lastFailureReason
      // The compaction replaced the history, so the old retries do not count.
      resetLadderRetryBudget(state)
      dirtyStates.add(state)
      const reprobeKeep =
        state.reprobeAfterCompactions > DEFAULT_REPROBE_AFTER_COMPACTIONS
          ? state.reprobeAfterCompactions
          : undefined
      writeThinkingPolicy(
        state,
        persistence,
        {
          mode: "keep",
          ladderStep: "keep",
          ...(reprobeKeep !== undefined ? { reprobeAfterCompactions: reprobeKeep } : {}),
          ...(hadKeepFrom ? { keepFromAssistantIndex: 0 } : {}),
        },
        diagnostics,
      )
      diagnostics.notice(
        "cache.thinking-reprobe",
        `compaction cleared history; re-probing keep thinking history (backoff=${state.reprobeAfterCompactions})`,
        { model, reprobeAfterCompactions: state.reprobeAfterCompactions },
      )
      return
    }
    dirtyStates.add(state)
    writeThinkingPolicy(
      state,
      persistence,
      {
        mode: "strip",
        ladderStep: state.ladderStep,
        ...(state.lastFailureReason !== undefined ? { reason: state.lastFailureReason } : {}),
        reprobeAfterCompactions: state.reprobeAfterCompactions,
        compactionsSinceLatch: state.compactionsSinceLatch,
        ...(hadKeepFrom ? { keepFromAssistantIndex: 0 } : {}),
        ...withLadderRetryFields(state),
      },
      diagnostics,
    )
    return
  }
  if (!hadKeepFrom) return
  dirtyStates.add(state)
  if (state.thinkingHistory === "keep") {
    writeThinkingPolicy(
      state,
      persistence,
      {
        mode: "keep",
        ladderStep: "keep",
        keepFromAssistantIndex: 0,
      },
      diagnostics,
    )
  } else if (persistedPolicies.get(state) !== undefined) {
    writeThinkingPolicy(
      state,
      persistence,
      {
        mode: "strip",
        ladderStep: "keep",
        keepFromAssistantIndex: 0,
      },
      diagnostics,
    )
  }
}

/**
 * Attach post-compaction re-probe bookkeeping and snapshot cleanup to a compact
 * job promise (keeps `agent-core.ts` within its line budget).
 */
export function finishCompact<T extends { messagesBefore: number }>(
  pending: Promise<T>,
  state: CacheSendState,
  host: {
    getModel(): string
    sessionPersistence: SessionPersistence | null
    diagnostics: Diagnostics
  },
  onFinally: () => void,
): Promise<T> {
  return pending
    .then((stats) => {
      if (stats.messagesBefore > 0) {
        onCompactionSucceeded(state, host.sessionPersistence, host.diagnostics, host.getModel())
      }
      return stats
    })
    .finally(onFinally)
}
