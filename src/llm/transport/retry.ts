/**
 * Provider-neutral retry coordinator.
 *
 * Two parts:
 *
 * - The wait helpers ({@link waitBeforeRetry}, {@link noteRetryRecovered}) that the agent loop (`AgentCore.run`) calls on
 *   each retry. Each wait emits one `api.retry` diagnostic, shows the status
 *   line, and sleeps on an injectable clock.
 * - {@link withRetry}, which wraps one attempt factory for side calls that
 *   do not run in the agent loop (the plugin `llm.complete` capability). It
 *   retries `transient` errors with the same policy and throws every other
 *   error to its caller.
 *
 * Delays come from `retry-policy.ts`, so both pick the same wait for the
 * same error.
 *
 * # Harness principle (intentional deviation from generic Retry+Backoff)
 *
 * There is deliberately NO `maxAttempts` and NO total deadline for transient
 * failures. The agent harness must outlive transient outages: it retries
 * every transient error forever, with backoff capped at 60 s (a `Retry-After`
 * wins), and only stops when the caller's `signal` aborts (Esc / Ctrl-C) or
 * the error is not transient. This is "retry forever, politely": capped
 * backoff + jitter + user-abortable, not a blind `while(true)` hammer.
 *
 * # Terminal-less stream close (progress-aware; still never give up)
 *
 * After completed tool calls, never re-POST the same body (side effects /
 * transcript divergence). The classifier marks that error `permanent`
 * and the bridge salvages it. Pre-effect closes (empty or
 * mid-reasoning, no completed tools) retry FOREVER with polite capped
 * backoff (multi-second floor when reasoning was seen so we do not thrash
 * a thinking model — session 37b74c04). That matches the harness principle:
 * multi-day agentic runs must not stop for a human re-prompt on network EOF.
 * Only the caller's AbortSignal (Esc) ends the loop.
 *
 * # Wrap-up abort
 *
 * When the caller's signal aborts with a wrap-up reason
 * (`wrap-up-abort.ts`), {@link withRetry} throws a typed
 * {@link WrapUpAbortError} at once: during an attempt and during the
 * backoff sleep. It never retries after a wrap-up.
 *
 * Idle aborts during open thinking are classified as `stream_idle` by the
 * watchdog (thinking-aware idle budget), which is also forever-retried on
 * the fast curve. (The bridge usually salvages completed tools / partial
 * text without throwing; this path is defense-in-depth.)
 *
 * # Pre-stream stalls (MA-882492)
 *
 * When `stream_idle` carries `stallPhase: "pre-stream"` (upload / TTFB /
 * headers, no body yet), retry uses a multi-second floor (`pre-stream` curve)
 * so multi-MB POSTs are not re-fired every ~100ms. Mid-stream idle stays on
 * the fast curve. Phase is read from the thrown error, not diag alone.
 *
 * @module llm/transport/retry
 */

import { NOOP_STATUS_PORT, type StatusFields } from "../../bus/status-port.ts"
import { type Diagnostics, processDiagnostics } from "../../diagnostics/hub.ts"
import { CoreError } from "../../errors/core-error.ts"

import {
  type ClassifiedError,
  classifyError,
  isRunaway,
  MAX_UNKNOWN_PROVIDER_CODE_RETRIES,
  MIN_SERVER_WAIT_MS,
  type RetryCurve,
  type RetryPolicyOptions,
  retryDelayMs,
  SYSTEM_CLOCK,
  TERMINAL_LESS_TAG,
  unknownProviderCodeStopError,
  unknownProviderCodeStopMessage,
} from "./retry-policy.ts"
import { sleepWithHeartbeat } from "./status-heartbeat.ts"
import type { StreamedResponse } from "./types.ts"
import { isWrapUpAbort, WrapUpAbortError } from "./wrap-up-abort.ts"

/** Every this many retries, the `api.retry` diagnostic says the run is still stuck. */
const RETRY_SUSTAINED_WARN_EVERY = 12

export interface RetryOptions extends RetryPolicyOptions {
  /** Caller cancellation. Aborts the backoff sleep and stops the loop. */
  signal?: AbortSignal
  /** Where the retry diagnostics go (S20). Default: the process bus. */
  diagnostics?: Diagnostics
}

/** Format a ms duration as `12s` / `1m 47s` / `2h 13m` / `1d 4h`. */
function formatElapsedLong(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const totalSec = Math.floor(ms / 1000)
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

/** Format a wait: `1.5s` below one minute, then `1m 0s` or `5d 12h`. */
function formatDelay(ms: number): string {
  return ms >= 60_000 ? formatElapsedLong(ms) : `${(ms / 1000).toFixed(1)}s`
}

/**
 * Format a quota reset as local time: `18:38` when it is today, else with the
 * date, `Fri 25 Dec 18:38`. A clock time alone does not say which day.
 */
function formatResetTime(resetAtMs: number, nowMs: number): string {
  const at = new Date(resetAtMs)
  const pad = (n: number): string => String(n).padStart(2, "0")
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`
  if (at.toDateString() === new Date(nowMs).toDateString()) return time
  // `toDateString` is always English: `Fri Dec 25 2026`.
  const [weekday, month] = at.toDateString().split(" ")
  return `${weekday} ${at.getDate()} ${month} ${time}`
}

/**
 * The status detail of an error, and its wait. Only an error with the mark
 * `retryDetail: "empty_reply"` changes. Its retries have no limit and its curve
 * can give 0 ms, so it gets the minimum wait {@link MIN_SERVER_WAIT_MS}.
 */
export function emptyReplyWait(
  c: ClassifiedError,
  delayMs: number,
): Pick<StatusFields, "detail"> & { delayMs: number } {
  const mark = (c.error as { retryDetail?: unknown } | null | undefined)?.retryDetail
  if (mark !== "empty_reply") return { delayMs }
  return { delayMs: Math.max(delayMs, MIN_SERVER_WAIT_MS), detail: mark }
}

/** One wait before the next attempt. */
export interface RetryWait {
  /** The error that failed the last attempt. */
  error: ClassifiedError
  /** Number of the attempt that starts after the wait (2 for the first retry). */
  nextAttempt: number
  delayMs: number
  curve: RetryCurve | "quota"
  /** Time since the first attempt started, in ms. */
  elapsedMs: number
  signal?: AbortSignal
  /** Tunables (the clock is the one used here). */
  policy?: RetryPolicyOptions
  /** Where the `api.retry` diagnostic goes (S20). */
  diagnostics: Diagnostics
  /**
   * Gets each heartbeat of a long wait (the time left, `heartbeat: true`).
   * The agent loop emits it as a `status` event (SPEC-FLEET-8).
   */
  onHeartbeat?: (fields: StatusFields) => void
}

/**
 * Wait before the next attempt: emit one `api.retry` diagnostic, show the
 * status line, and sleep on the policy clock. Rejects with the abort reason
 * when `signal` aborts during the sleep.
 */
export async function waitBeforeRetry(w: RetryWait): Promise<void> {
  const { error: c, nextAttempt, curve, elapsedMs } = w
  const { delayMs, detail } = emptyReplyWait(c, w.delayMs)
  const retries = nextAttempt - 1
  const sustained = retries > 1 && (retries - 1) % RETRY_SUSTAINED_WARN_EVERY === 0
  const what = curve === "quota" ? "waiting for quota reset" : `${curve} retry`
  const clock = w.policy?.clock ?? SYSTEM_CLOCK
  const reset =
    // A value outside the range of Date has no local time to show.
    curve === "quota" && c.resetAt !== undefined && !Number.isNaN(new Date(c.resetAt).getTime())
      ? ` (reset at ${formatResetTime(c.resetAt, clock.now())})`
      : ""
  w.diagnostics.warn(
    "api.retry",
    `${c.cause}${detail ? " (the server sent an empty reply)" : ""}: ${what}, attempt ${nextAttempt} after ${formatDelay(delayMs)}${reset}, ${formatElapsedLong(elapsedMs)} elapsed${sustained ? ", still retrying" : ""}`,
    {
      "error-type": c.cause,
      "error-class": c.errorClass,
      attempt: nextAttempt,
      "delay-ms": delayMs,
      "elapsed-ms": elapsedMs,
      curve,
      ...(c.stallPhase ? { phase: c.stallPhase } : {}),
      ...(c.resetAt !== undefined ? { "reset-at": c.resetAt } : {}),
      ...(c.cause === TERMINAL_LESS_TAG
        ? {
            "fresh-connection": false,
            "completed-tool-calls": c.progress?.completedToolCalls ?? 0,
            "saw-text": c.progress?.sawText ?? false,
            "saw-reasoning": c.progress?.sawReasoning ?? false,
          }
        : {}),
      ...(sustained ? { sustained: true } : {}),
    },
  )
  const fields: StatusFields = {
    phase: curve === "quota" ? "waiting_for_quota" : "retrying",
    attempt: nextAttempt,
    nextDelayMs: delayMs,
    cause: c.cause,
    ...(curve === "quota" && c.resetAt !== undefined ? { resetAt: c.resetAt } : {}),
    ...(detail ? { detail } : {}),
  }
  const status = (w.policy?.statusPort ?? NOOP_STATUS_PORT).open(fields)
  try {
    // SPEC-FLEET-8: a long wait reports the time left every 30 s, on the
    // port and on the event channel, so a watcher sees a live process.
    await sleepWithHeartbeat(
      delayMs,
      w.signal,
      (leftMs) => {
        const beat: StatusFields = { ...fields, nextDelayMs: leftMs, heartbeat: true }
        status.update(beat)
        w.onHeartbeat?.(beat)
      },
      { now: () => clock.now(), sleep: (ms, signal) => clock.sleep(ms, signal) },
    )
  } finally {
    status.clear()
  }
}

/**
 * Note that an attempt succeeded after retries. The notices clear the TUI
 * stall and retry banners (same sources as the warnings).
 */
export function noteRetryRecovered(
  diagnostics: Diagnostics,
  retries: number,
  elapsedMs: number,
  lastCause: string,
): void {
  diagnostics.notice(
    "api.retry-success",
    `recovered after ${retries} retr${retries === 1 ? "y" : "ies"} (${formatElapsedLong(elapsedMs)} total) — last error ${lastCause}`,
    { attempt: retries + 1, retries, "elapsed-ms": elapsedMs, "last-error": lastCause },
  )
  diagnostics.notice("api.stream-stalled", "stream recovered after retry", { recovery: "true" })
  diagnostics.notice("api.retry", "retry recovered", { recovery: "true" })
}

/**
 * Text of a failed recovery's error. A `CoreError` has an empty message, so
 * `String(err)` would give only the class name: use its kind and fields.
 */
export function recoveryErrorText(err: unknown): string {
  if (err instanceof CoreError) {
    const { kind, fields } = err.toJSON()
    return `${kind} ${JSON.stringify(fields)}`
  }
  return String(err)
}

/** Note that a recovery action failed, so the loop pauses on the original error. */
export function noteRecoveryFailed(
  diagnostics: Diagnostics,
  action: string,
  cause: string,
  err: unknown,
): void {
  diagnostics.warn(
    "api.recovery-failed",
    `${action} failed after ${cause}: ${recoveryErrorText(err)}`,
    {
      action,
      "error-type": cause,
    },
  )
}

/**
 * Retry `makeAttempt` forever on `transient` errors. Every other error
 * (recoverable, permanent, unclassified, abort) is thrown to the caller. So
 * is a stream guard error ({@link isRunaway}): a side call has no turn note, so
 * a retry would send the same request to a model that repeats its output.
 * A wrap-up abort of `opts.signal` throws {@link WrapUpAbortError}.
 * Yields the attempt text deltas and returns the successful attempt's
 * `StreamedResponse`.
 *
 * @param makeAttempt - Fresh attempt factory. Called once per attempt; each
 *   call must start a brand-new request (the watchdog + auth-refresh layers
 *   live inside it, so a fresh attempt re-runs them with current auth).
 * @yields Text deltas of each attempt (no marker: a retry boundary is an event, not text).
 * @returns The first successful attempt's `StreamedResponse`.
 */
export async function* withRetry(
  makeAttempt: () => AsyncGenerator<string, StreamedResponse, undefined>,
  opts: RetryOptions = {},
): AsyncGenerator<string, StreamedResponse, undefined> {
  const diagnostics = opts.diagnostics ?? processDiagnostics()
  const clock = opts.clock ?? SYSTEM_CLOCK
  const startedAt = clock.now()
  let lastCause = "unknown"
  // todo 004: failures with an unknown provider code in this send. Every
  // known transient fault ignores this count and stays unlimited.
  let unknownCodeFailures = 0

  for (let attempt = 1; ; attempt++) {
    try {
      const gen = makeAttempt()
      // Manual drain: preserves yield order AND the generator return value.
      let result: IteratorResult<string, StreamedResponse>
      // biome-ignore lint/suspicious/noAssignInExpressions: drain pattern
      while (!(result = await gen.next()).done) {
        yield result.value
      }
      if (attempt > 1) {
        noteRetryRecovered(diagnostics, attempt - 1, clock.now() - startedAt, lastCause)
      }
      return result.value
    } catch (err) {
      if (isWrapUpAbort(opts.signal)) throw new WrapUpAbortError()
      const c = classifyError(err, clock.now())
      if (c?.errorClass !== "transient" || isRunaway(c)) {
        // Post-tool terminal-less close: never send the same body again.
        if (c?.cause === TERMINAL_LESS_TAG) {
          diagnostics.warn(
            "api.retry-terminal-less-stop",
            `stream_closed_without_terminal: continueTurn — terminalLessClose (completedToolCalls=${c.progress?.completedToolCalls ?? 0})`,
            {
              "error-type": c.cause,
              decision: "continueTurn",
              "completed-tool-calls": c.progress?.completedToolCalls ?? 0,
              "saw-text": c.progress?.sawText ?? false,
              "saw-reasoning": c.progress?.sawReasoning ?? false,
              "elapsed-ms": clock.now() - startedAt,
            },
          )
        }
        throw err
      }
      lastCause = c.cause
      // todo 004: a transient error with an unknown provider code (the
      // provider already ran) retries a fixed number of times, then throws.
      if (c.unknownProviderCode !== undefined) {
        unknownCodeFailures++
        if (unknownCodeFailures > MAX_UNKNOWN_PROVIDER_CODE_RETRIES) {
          diagnostics.warn(
            "api.retry-unknown-code-stop",
            unknownProviderCodeStopMessage(c.unknownProviderCode),
            {
              "error-type": c.cause,
              "provider-code": c.unknownProviderCode,
              retries: unknownCodeFailures,
              "elapsed-ms": clock.now() - startedAt,
            },
          )
          throw unknownProviderCodeStopError(c.unknownProviderCode, err)
        }
      }
      const { delayMs, curve } = retryDelayMs(c, attempt, opts)
      try {
        await waitBeforeRetry({
          error: c,
          nextAttempt: attempt + 1,
          delayMs,
          curve,
          elapsedMs: clock.now() - startedAt,
          ...(opts.signal ? { signal: opts.signal } : {}),
          policy: opts,
          diagnostics,
        })
      } catch (waitErr) {
        if (isWrapUpAbort(opts.signal)) throw new WrapUpAbortError()
        throw waitErr
      }
      // Next loop iteration: a fresh attempt with the (possibly refreshed)
      // auth/token from the prior attempt's auth-refresh layer.
    }
  }
}
