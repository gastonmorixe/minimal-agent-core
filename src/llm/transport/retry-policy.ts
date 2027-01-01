/**
 * Retry policy for failed model requests: pure functions, no I/O.
 *
 * - {@link classifyError} reads the {@link ErrorClass} an adapter stamped on
 *   a thrown error. Errors from vendored adapters that carry only the older
 *   retry tags get the same class from those tags, so every error is decided
 *   by class, never by provider strings.
 * - {@link retryDelayMs} picks the wait before the next attempt. `Retry-After`
 *   wins when present. Otherwise the wait is exponential backoff with full
 *   jitter, capped by a ceiling (default 60 s).
 *
 * There is no attempt limit. The attempt number only grows the backoff. One
 * exception (todo 004): a transient error that carries `unknownProviderCode`
 * (a provider code core does not know as a transient fault, or a reply that
 * closed with no answer, after the provider ran) is limited by {@link MAX_UNKNOWN_PROVIDER_CODE_RETRIES}.
 * The agent loop (`AgentCore.run`) and the side-call retry (`withRetry`) both
 * use this module, so the two pick the same delays for the same error.
 *
 * @module llm/transport/retry-policy
 */

import type {
  ErrorClass,
  ErrorClassFields,
  RecoveryAction,
} from "@minimal-agent/core/plugin-api/llm/errors"
import { TOOL_ARGS_RUNAWAY_TAG } from "@minimal-agent/core/plugin-api/llm/tool-arg-guard"
import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"

import type { StatusPort } from "../../bus/status-port.ts"
import { tagTransientNetworkError } from "../../network/index.ts"
import { errorCode } from "../error-hint.ts"

export type { ErrorClass, RecoveryAction }

import {
  type AttemptProgress,
  decideTerminalLessRecovery,
  readAttemptProgress,
} from "./attempt-progress.ts"
import type { IntervalFn } from "./status-heartbeat.ts"

/** Default ceiling for one backoff wait. `Retry-After` and quota waits ignore it. */
export const DEFAULT_RETRY_CEILING_MS = 60_000

/** Tag of a stream that closed with no terminal event (stop-table row 8). */
export const TERMINAL_LESS_TAG = "stream_closed_without_terminal"

/**
 * Tag of a runaway tool argument (the stream guard tripped), declared once in
 * the plugin-api guard. Always `transient`, never permanent by itself. The
 * stop table allows one retry (D4), and the loop adds a turn note so the
 * retry is a new request.
 */
export { TOOL_ARGS_RUNAWAY_TAG }

/**
 * Tag of a runaway text or reasoning block (`llm/codec/output-guard.ts`): the
 * model repeated the same output without end. The same policy as
 * {@link TOOL_ARGS_RUNAWAY_TAG}, with a different turn note.
 */
export const OUTPUT_RUNAWAY_TAG = "output_runaway"

/**
 * True for an error of a stream guard. The same request must not go again
 * with no change: the model can repeat its output again, and each attempt is
 * billed.
 */
export function isRunaway(error: Pick<ClassifiedError, "cause">): boolean {
  return error.cause === TOOL_ARGS_RUNAWAY_TAG || error.cause === OUTPUT_RUNAWAY_TAG
}

/**
 * Retries of a transient error that carries an unknown provider code and
 * came after the provider ran (todo 004). One more stops the loop `waiting`,
 * or throws in `withRetry`. It is also the limit for a reply that the server
 * closed with no answer (`no_answer`) or in a tool call
 * (`unfinished_tool_call`): `Infinity` here removes the limit. Every error without `unknownProviderCode` (a
 * timeout, a 5xx, a rate limit, a dropped connection) stays unlimited.
 */
export const MAX_UNKNOWN_PROVIDER_CODE_RETRIES = 3

/** The stop reason of a code that core or a stream translator makes, not the server. */
const CLOSED_REPLY_REASONS: ReadonlyMap<string, string> = new Map([
  ["no_answer", "the server closed the stream with no answer."],
  ["unfinished_tool_call", "the reply ended before a tool call was complete."],
])

/** The stop message for an unknown provider code. It names the code, or says how the reply closed. */
export function unknownProviderCodeStopMessage(code: string): string {
  const reason =
    CLOSED_REPLY_REASONS.get(code) ??
    `the provider error code "${code}" is not a known transient fault.`
  return `Stopped after ${MAX_UNKNOWN_PROVIDER_CODE_RETRIES} retries: ${reason}`
}

/**
 * The error `withRetry` throws when an unknown provider code hits its limit.
 * `code` is the provider code; the cause is the last attempt's error.
 */
export function unknownProviderCodeStopError(
  code: string,
  cause: unknown,
): Error & { code: string } {
  return Object.assign(new Error(unknownProviderCodeStopMessage(code), { cause }), { code })
}

/**
 * Tag of a response that ended with `stop_reason: "schema_enforcement_failed"`
 * (Claude 5.6+). The structured output or a strict tool call did not match
 * its schema. The loop discards the response and sends the same request
 * again. Always `transient`. The stop table allows
 * `MAX_SCHEMA_ENFORCEMENT_RETRIES` retries in a round, then the round stops
 * `waiting`.
 */
export const SCHEMA_ENFORCEMENT_FAILED_TAG = "schema_enforcement_failed"

/**
 * Retry tags that are `transient` when the error carries no explicit class.
 * Membership only marks the error transient; {@link SLOW_RETRY_TAGS} picks
 * the curve.
 *
 * `stream_truncated` is intentionally absent. The watchdog gives it when a
 * stream ends and its translator reports no end and no cut, so core does not
 * know if the same request can help (session ebe61ea2). A translator that
 * reports the cut gives {@link TERMINAL_LESS_TAG}, which is transient.
 */
const TRANSIENT_TAGS: ReadonlySet<string> = new Set([
  "overloaded_error",
  "api_error",
  "stream_idle",
  "attempt_too_long",
  "network_error",
  TERMINAL_LESS_TAG,
  "rate_limit_error",
  TOOL_ARGS_RUNAWAY_TAG,
  OUTPUT_RUNAWAY_TAG,
  SCHEMA_ENFORCEMENT_FAILED_TAG,
])

/** Tags on the slow curve: a 429 waits the limit window out instead of hammering it. */
const SLOW_RETRY_TAGS: ReadonlySet<string> = new Set(["rate_limit_error"])

const RECOVERY_ACTIONS: ReadonlySet<string> = new Set<RecoveryAction>([
  "refresh_credential",
  "compact",
  "wait_for_quota",
])

/**
 * Longest `Retry-After` of a transient error that the loop sleeps as a plain
 * retry. A longer one is a quota wait: {@link classifyError} turns it into
 * `wait_for_quota` with a reset time, so the host shows a visible wait (a
 * 429 with a 5.5-day `Retry-After` once slept as `retrying`). This applies to
 * each transient error type, also a 5xx.
 *
 * Two thresholds, two different facts:
 *
 * - A provider plugin can set `resetAt` itself when the body says that the
 *   quota is full (for example a quota detail or a "resets in" text). A
 *   plugin uses a low floor for this (60 s in the antigravity plugin,
 *   `QUOTA_MIN_WAIT_MS`). The body proves a quota, so a 2-minute reset is
 *   already a quota wait.
 * - Core sees only a `Retry-After` number, with no proof of a quota. A
 *   short one (up to 300 s) is a normal rate-limit window: core sleeps it as
 *   a retry. Only a longer one is promoted. 300 s keeps a slow window of a
 *   few minutes on the retry path, and stops a multi-day value from a blind
 *   sleep.
 */
export const LONG_RETRY_AFTER_MS = 300_000

const FAST_BASE_DELAY_MS = 200
const SLOW_BASE_DELAY_MS = 30_000
/**
 * The shortest wait for a time that the server gave (`Retry-After` or a quota
 * reset). A server that always says "now" (`Retry-After: 0`, a past date)
 * must not make the endless retry a busy loop. A lower ceiling never lowers it.
 */
export const MIN_SERVER_WAIT_MS = 2_000
/**
 * Floor for pre-stream stalls so multi-MB bodies are not re-sent every ~100ms (MA-882492).
 * A lower ceiling never lowers it.
 */
const PRE_STREAM_BASE_DELAY_MS = MIN_SERVER_WAIT_MS

/** A thrown error with its class resolved. */
export interface ClassifiedError {
  errorClass: ErrorClass
  /** Short cause code: the retry tag, or the class when the error has no tag. */
  cause: string
  /** Set when `errorClass` is `recoverable`. */
  recovery?: RecoveryAction
  /** Server-mandated wait in ms (`Retry-After`). */
  retryAfterMs?: number
  /** Quota reset time, epoch ms. */
  resetAt?: number
  /** Where `resetAt` came from: `retry-after` when a long `Retry-After` made it. */
  resetSource?: "retry-after"
  /** Watchdog stall phase, for the pre-stream curve. */
  stallPhase?: "pre-stream" | "mid-stream"
  /** What the failed attempt produced, for the terminal-less curve. */
  progress?: AttemptProgress
  /**
   * The provider error code when the adapter marked it as one core does not
   * know as a transient fault (`unknownProviderCode` on the error). Set only
   * for an error that came after the provider ran. Absent: unlimited retry.
   */
  unknownProviderCode?: string
  /** The original thrown value. */
  error: unknown
}

/** Which curve produced a delay (diagnostics only). */
export type RetryCurve =
  | "retry-after"
  | "fast"
  | "slow"
  | "pre-stream"
  | "terminal-less-empty"
  | "terminal-less-midstream"

/** Clock seam: tests inject one so no test really waits. */
export interface RetryClock {
  now(): number
  /** Resolve after `ms`, or reject when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /**
   * A repeating timer for the idle beat of a run (`sdk/idle-heartbeat.ts`).
   * Absent: a real `unref` timer. A test gives one that its fake clock moves.
   */
  interval?: IntervalFn
}

/**
 * Longest single timer of a wait, in ms. A timer over 2^31-1 ms fires after
 * 1 ms in Bun, and a long timer drifts when the machine sleeps. So a long
 * wait (a quota reset days away) is a chain of short timers on the wall clock.
 */
export const MAX_SLEEP_SLICE_MS = 60_000

/**
 * Sleep `ms` as a chain of timers of at most {@link MAX_SLEEP_SLICE_MS}. The
 * end is fixed on the wall clock at the start. Rejects when `signal` aborts.
 */
export async function sliceSleep(
  ms: number,
  signal?: AbortSignal,
  deps: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<void> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? abortableSleep
  const endsAt = now() + Math.max(0, ms)
  do {
    await sleep(Math.min(MAX_SLEEP_SLICE_MS, Math.max(0, endsAt - now())), signal)
  } while (now() < endsAt)
}

/** The real clock. */
export const SYSTEM_CLOCK: RetryClock = { now: () => Date.now(), sleep: sliceSleep }

/** Tunables shared by the loop and the side-call retry. All optional. */
export interface RetryPolicyOptions {
  clock?: RetryClock
  /**
   * Ceiling for one backoff wait, in ms. Default {@link DEFAULT_RETRY_CEILING_MS},
   * also for a value that is not finite or not above 0.
   */
  ceilingMs?: number
  /** Jitter source in [0, 1). Default `Math.random`. */
  random?: () => number
  /**
   * Live status port (spec S23): where a retry wait reports its phase
   * (`retrying` / `waiting_for_quota`) and its countdown. The loop never
   * reads a global status bus; with no port, a wait reports nothing.
   */
  statusPort?: StatusPort
}

function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "AbortError"
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

function readStallPhase(err: unknown): "pre-stream" | "mid-stream" | undefined {
  const p = (err as { stallPhase?: unknown } | null)?.stallPhase
  return p === "pre-stream" || p === "mid-stream" ? p : undefined
}

function readClass(v: unknown): ErrorClass | undefined {
  return v === "transient" || v === "recoverable" || v === "permanent" ? v : undefined
}

/**
 * Resolve the class of a thrown error.
 *
 * The class an adapter stamped on the error wins. Without one, the older
 * fields decide: `retryable: false` is permanent, a known retry tag (or
 * `retryable: true`) is transient. Connection-level failures with no tag are
 * tagged `network_error` first.
 *
 * A transient error (any type) with a `Retry-After` over
 * {@link LONG_RETRY_AFTER_MS} becomes `recoverable` + `wait_for_quota`, with
 * `resetAt = nowMs + retryAfterMs` (`resetSource: "retry-after"`). The
 * `cause` stays the original tag. This covers every provider.
 *
 * @param err - The error that the send or the stream threw.
 * @param nowMs - Current time, epoch ms. Give the retry clock time, so the
 *   wait from `resetAt` is the `Retry-After`. Default `Date.now()`.
 * @returns The classified error, or `undefined` for a user abort or an error
 *   with no class (a bug, which the caller rethrows).
 */
export function classifyError(
  err: unknown,
  nowMs: number = Date.now(),
): ClassifiedError | undefined {
  const c = classifyStamped(err)
  return c ? promoteLongRetryAfter(c, nowMs) : undefined
}

/**
 * A transient error with a long `Retry-After` is a quota wait, not a blind
 * sleep. This is for each error type: a 503 with a multi-day `Retry-After`
 * must also show a visible wait with a reset time. A cap at the backoff
 * ceiling is not used: it ignores the server wait and sends again each
 * minute for days. Other errors pass with no change.
 */
function promoteLongRetryAfter(c: ClassifiedError, nowMs: number): ClassifiedError {
  if (c.errorClass !== "transient") return c
  if (c.retryAfterMs === undefined || c.retryAfterMs <= LONG_RETRY_AFTER_MS) return c
  return {
    ...c,
    errorClass: "recoverable",
    recovery: "wait_for_quota",
    resetAt: nowMs + c.retryAfterMs,
    resetSource: "retry-after",
  }
}

function classifyStamped(err: unknown): ClassifiedError | undefined {
  if (err == null || isAbortError(err)) return undefined
  const tagged: unknown = tagTransientNetworkError(err)
  const e = tagged as ErrorClassFields & { streamErrorType?: unknown; retryable?: unknown }
  const tag = typeof e.streamErrorType === "string" ? e.streamErrorType : undefined
  const progress = readAttemptProgress(tagged)
  const stallPhase = readStallPhase(tagged)
  const retryAfterMs = finiteNumber(e.retryAfterMs)
  const resetAt = finiteNumber(e.resetAt)
  const rawCode = (tagged as { unknownProviderCode?: unknown }).unknownProviderCode
  const unknownProviderCode =
    typeof rawCode === "string" && rawCode.length > 0 ? rawCode : undefined
  const make = (errorClass: ErrorClass, recovery?: RecoveryAction): ClassifiedError => ({
    errorClass,
    cause: tag ?? errorClass,
    ...(recovery ? { recovery } : {}),
    ...(retryAfterMs !== undefined && retryAfterMs >= 0 ? { retryAfterMs } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(stallPhase ? { stallPhase } : {}),
    ...(progress ? { progress } : {}),
    // Only a transient error has a limit (todo 004): a permanent or
    // recoverable error already has its own path.
    ...(unknownProviderCode !== undefined && errorClass === "transient"
      ? { unknownProviderCode }
      : {}),
    error: err,
  })

  // After complete tool calls the request body must never be sent again
  // (the transcript would diverge). The bridge normally salvages this case.
  if (tag === TERMINAL_LESS_TAG && (progress?.completedToolCalls ?? 0) > 0) {
    return make("permanent")
  }

  const explicit = readClass(e.errorClass)
  if (explicit === "recoverable") {
    const recovery = typeof e.recovery === "string" ? e.recovery : undefined
    // A recoverable error with no known action is retried as transient.
    if (recovery !== undefined && RECOVERY_ACTIONS.has(recovery)) {
      return make("recoverable", recovery as RecoveryAction)
    }
    return make("transient")
  }
  if (explicit) return make(explicit)

  // No class on the error: derive it from the older retry fields.
  if (e.retryable === false) return make("permanent")
  if (tag !== undefined && TRANSIENT_TAGS.has(tag)) return make("transient")
  if (e.retryable === true) return make("transient")
  return undefined
}

/**
 * The wait before the next attempt of a transient (or recovered) error.
 *
 * - `Retry-After` wins when present, with a 2 s minimum
 *   ({@link MIN_SERVER_WAIT_MS}). A long one is a quota wait already
 *   ({@link classifyError}), so it does not come here.
 * - A terminal-less close uses the progress-aware curve (a multi-second floor
 *   once the model was already producing output). With a code of
 *   {@link CLOSED_REPLY_REASONS}, its waits are at least 2, 4, 8 s, up to the ceiling.
 * - Otherwise full jitter over `base * 2^(attempt-1)`, capped by the ceiling.
 *   429s use the slow base (30 s). Pre-stream stalls keep a 2 s floor.
 *
 * @param c - The classified error.
 * @param attempt - 1-based attempt that just failed. It only grows the backoff.
 */
export function retryDelayMs(
  c: ClassifiedError,
  attempt: number,
  opts: RetryPolicyOptions = {},
): { delayMs: number; curve: RetryCurve } {
  const asked = finiteNumber(opts.ceilingMs)
  // 0 would retry with no wait, and NaN would give a wait that is not a number.
  const ceiling = asked !== undefined && asked > 0 ? asked : DEFAULT_RETRY_CEILING_MS
  const random = opts.random ?? Math.random
  if (c.retryAfterMs !== undefined) {
    return { delayMs: Math.max(c.retryAfterMs, MIN_SERVER_WAIT_MS), curve: "retry-after" }
  }
  if (c.cause === TERMINAL_LESS_TAG) {
    const d = decideTerminalLessRecovery({
      progress: c.progress,
      priorTerminalLessRetries: Math.max(0, attempt - 1),
      jitter: random(),
      ceilingMs: ceiling,
    })
    if (d.kind === "retryTransport") {
      // Long enough for a proxy that restarts. The code of the error decides, not its retry limit.
      const closed = CLOSED_REPLY_REASONS.has(errorCode(c.error) ?? "")
      const grown = Math.min(ceiling, MIN_SERVER_WAIT_MS * 2 ** Math.max(0, attempt - 1))
      const floor = closed ? Math.max(MIN_SERVER_WAIT_MS, grown) : 0
      return { delayMs: Math.max(d.delayMs, floor), curve: d.curve }
    }
  }
  const slow = SLOW_RETRY_TAGS.has(c.cause)
  const preStream = c.stallPhase === "pre-stream" && c.cause === "stream_idle"
  const base = slow ? SLOW_BASE_DELAY_MS : preStream ? PRE_STREAM_BASE_DELAY_MS : FAST_BASE_DELAY_MS
  const exp = Math.min(Math.max(0, attempt - 1), 16)
  const ideal = Math.min(ceiling, base * 2 ** exp)
  const raw = Math.floor(random() * ideal)
  if (preStream) {
    return { delayMs: Math.max(PRE_STREAM_BASE_DELAY_MS, raw), curve: "pre-stream" }
  }
  return { delayMs: raw, curve: slow ? "slow" : "fast" }
}
