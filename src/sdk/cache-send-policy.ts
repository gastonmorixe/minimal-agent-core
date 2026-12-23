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

import { type RollingCacheOptions, stripStaleThinking } from "../agent/cache.ts"
import type { ThinkingHistoryMode } from "../cache/cache-flags.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { Message } from "../llm/messages.ts"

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
  /** Set by F2b after a thinking rejection (or restored latch): strip for this session. */
  stripLatched: boolean
}

/** Tracks the last persisted thinking policy per state to avoid redundant JSONL writes. */
const persistedPolicies = new WeakMap<
  CacheSendState,
  { mode: ThinkingHistoryMode; ladderStep: ThinkingLadderStep }
>()

/**
 * Build the state from the core config. The anchor defaults ON (undefined is
 * ON, only `false` is off). The thinking history defaults to strip. When
 * `initialThinkingPolicy` carries a persisted fallback latch (`"strip"` or
 * `"strip_all"`), its ladder step, reprobe counters, and failure reason are
 * preserved across resume and fork.
 */
export function createCacheSendState(config: {
  cacheAnchor?: boolean
  thinkingHistory?: ThinkingHistoryMode
  initialThinkingPolicy?: ThinkingPolicyState
}): CacheSendState {
  const thinkingHistory: ThinkingHistoryMode = config.thinkingHistory === "keep" ? "keep" : "strip"
  const initial = config.initialThinkingPolicy
  const restoredLatch =
    initial !== undefined && (initial.ladderStep === "strip" || initial.ladderStep === "strip_all")
  const ladderStep: ThinkingLadderStep = restoredLatch
    ? initial.ladderStep
    : thinkingHistory === "keep"
      ? "keep"
      : "strip"
  const state: CacheSendState = {
    anchor: config.cacheAnchor !== false,
    thinkingHistory,
    ladderStep,
    reprobeAfterCompactions: initial?.reprobeAfterCompactions ?? DEFAULT_REPROBE_AFTER_COMPACTIONS,
    compactionsSinceLatch: initial?.compactionsSinceLatch ?? 0,
    ...(initial?.reason !== undefined ? { lastFailureReason: initial.reason } : {}),
    stripLatched: ladderStep !== "keep" && thinkingHistory === "keep",
  }
  if (initial !== undefined) {
    persistedPolicies.set(state, { mode: initial.mode, ladderStep: initial.ladderStep })
  }
  return state
}

/**
 * Strip-to-keep resume rule: when a session with prior assistant turns is
 * resumed under `thinkingHistory === "keep"` and its previous policy was either
 * absent (legacy session, which ran under `"strip"`) or explicitly `"strip"`,
 * drop thinking blocks from every assistant message except the newest one once
 * on startup. Older thinking blocks that were never sent under `"strip"` are
 * then never re-added on the first `"keep"` request.
 *
 * When the session was saved under `"keep"` (or `thinkingHistory !== "keep"`,
 * or there are no prior assistant messages), `messages` is returned unchanged.
 */
export function normalizeResumedMessagesForKeep(
  messages: readonly Message[],
  initialThinkingPolicy: ThinkingPolicyState | undefined,
  thinkingHistory: ThinkingHistoryMode | undefined,
): Message[] {
  if (thinkingHistory !== "keep") return [...messages]
  if (initialThinkingPolicy !== undefined && initialThinkingPolicy.mode !== "strip") {
    return [...messages]
  }
  if (!messages.some((m) => m.role === "assistant")) return [...messages]
  return stripStaleThinking(messages as Message[])
}

/**
 * Persist the active `thinking_policy` lazily on send when the effective mode
 * or fallback latch changed relative to the last persisted record. Default
 * `"strip"` sessions with no prior policy record write nothing.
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
  const prev = persistedPolicies.get(state)
  if (effectiveMode === "keep") {
    if (prev?.mode === "keep" && prev.ladderStep === "keep") return
    persistence.appendThinkingPolicy({ mode: "keep", ladderStep: "keep" })
    persistedPolicies.set(state, { mode: "keep", ladderStep: "keep" })
    return
  }
  if (state.stripLatched) {
    if (prev?.mode === "strip" && prev.ladderStep === state.ladderStep) return
    persistence.appendThinkingPolicy({
      mode: "strip",
      ladderStep: state.ladderStep,
      ...(state.lastFailureReason !== undefined ? { reason: state.lastFailureReason } : {}),
      reprobeAfterCompactions: state.reprobeAfterCompactions,
      compactionsSinceLatch: state.compactionsSinceLatch,
    })
    persistedPolicies.set(state, { mode: "strip", ladderStep: state.ladderStep })
    return
  }
  if (prev?.mode === "keep") {
    persistence.appendThinkingPolicy({ mode: "strip", ladderStep: "strip" })
    persistedPolicies.set(state, { mode: "strip", ladderStep: "strip" })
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
  if (!state || state.stripLatched || !isThinkingHistoryRejection(err)) return false
  const reason = truncateErrorText(errorText(err))
  state.stripLatched = true
  state.ladderStep = "strip"
  state.lastFailureReason = reason
  diagnostics.warn(
    "cache.thinking-fallback",
    `kept thinking history rejected; retrying with strip for this session: ${reason}`,
    { model },
  )
  return true
}
