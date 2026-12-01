/**
 * Public types of the promote path (background promotion design 7.3 and
 * 7.10): who asks for a promote, the state of an open tool call, and the
 * answer that `AgentCore.promoteToolCall` gives.
 *
 * A promote stops the wait for a running tool call. The call keeps running
 * as a background job and the turn goes on. The tool call gets one
 * `tool_result` (the handle) in its normal place.
 *
 * Phase 1b adds the port of the job service ({@link BackgroundPort},
 * {@link JobsClient}) and the job-result sink ({@link JobResultSink}).
 *
 * @module plugin-api/types/background
 */

import type { ManifestBackgroundPolicy } from "./background-policy.ts"
import type { ToolResult } from "./tool-result.ts"

export type { BackgroundJobTimeout, ManifestBackgroundPolicy } from "./background-policy.ts"
export type { ToolResult } from "./tool-result.ts"

/** Who asked for the promote: the user (a key, `/bg`), a policy timer, or the model. */
export type PromoteTrigger = "user" | "policy" | "model"

/**
 * The promote facts of a handle result: the job that owns the call now, and
 * who asked for the promote. The handle `tool_result` record of a promoted
 * call carries them (field `promoted`), so one record line holds the handle
 * and the fact that the call is a job. Metadata: never sent to a provider.
 */
export interface ToolPromotion {
  readonly jobId: string
  readonly trigger: PromoteTrigger
}

/** One request to promote a tool call. */
export interface PromoteRequest {
  /** Who asked. */
  readonly trigger: PromoteTrigger
  /** Optional free text for logs. It never reaches the model. */
  readonly reason?: string
}

/**
 * The phase of an open tool call.
 *
 * - `waiting`: queued for a run slot, or in admission (hooks, approval).
 * - `running`: admitted, the tool runs now. Only a running call can be promoted.
 * - `settled`: the run ended, or the call was promoted.
 */
export type ToolCallPhase = "waiting" | "running" | "settled"

/** One open tool call of the current turn, for a host that shows or promotes it. */
export interface RunningCallInfo {
  /** The `tool_use` id. */
  readonly callId: string
  /** The tool name. */
  readonly tool: string
  readonly phase: ToolCallPhase
  /**
   * True when a promote of this call can succeed now: the call runs, a
   * background port exists, and the tool policy allows it. False for a call
   * that waits, and for a call of a host executor that core cannot race.
   */
  readonly promotable: boolean
  /** When core opened the call (epoch ms, the clock of the core). */
  readonly startedAt: number
}

/** Why a promote did not happen. */
export type PromoteRefusal =
  | "unknown-call"
  | "not-running"
  | "not-promotable"
  | "no-background-port"
  | "already-settled"

/** The answer to a promote request. */
export type PromoteOutcome =
  | { readonly ok: true; readonly jobId: string }
  | { readonly ok: false; readonly why: PromoteRefusal }

// ---------------------------------------------------------------------------
// Background port and jobs client (design 7.4)
// ---------------------------------------------------------------------------

/** The per-call abort channel that a job service gets. It survives the promote. */
export interface AdoptControl {
  /** Aborts when the job must stop (`JobStop`, `/jobs stop`). Not linked to the turn. */
  readonly signal: AbortSignal
  /** Stop the call. */
  abort(reason: string): void
}

/** What core gives the job service when a call is promoted. */
export interface AdoptRequest {
  /** The session of the call. */
  readonly sessionId: string
  /** The `tool_use` id. */
  readonly callId: string
  /** The canonical tool name. */
  readonly tool: string
  /** The tool input, as the call runs it. */
  readonly input: unknown
  /**
   * The raw FINAL result of the call. It never resolves with a handle. Core
   * runs the completion pipeline only in {@link JobResultSink.post}.
   */
  readonly pending: Promise<ToolResult>
  /** The abort channel of the call. */
  readonly control: AdoptControl
  /** Who asked for the promote. */
  readonly trigger: PromoteTrigger
  /**
   * The `background` object of the tool manifest, as declared. Core does not
   * resolve the job fields. Absent when the tool declares none: the job
   * service picks its own defaults.
   */
  readonly background?: ManifestBackgroundPolicy
  /** From `ctx.call.describeHandle`, when the tool set one (phase 2). */
  readonly describeHandle?: () => string
  /** When core opened the call (epoch ms). */
  readonly startedAt: number
}

/** The answer to an adopt. There is no refusal: a throw is a bug, and the call stays in the foreground. */
export interface AdoptResult {
  readonly ok: true
  /** The job id, for example `j7`. */
  readonly jobId: string
  /** The log file of the job. */
  readonly logPath: string
  /** The one `tool_result` of the call (the handle text). */
  readonly handle: ToolResult
}

/** The port that the job service provides to core. One provider per session. */
export interface BackgroundPort {
  /** Take a promoted call. Fast: it writes the job record and opens the log. */
  adopt(req: AdoptRequest): Promise<AdoptResult>
}

/** The final status of a job. */
export type JobEndStatus = "done" | "failed" | "timedout" | "stopped" | "lost"

/** The status of one job, for `/jobs`, the quit warning and the web stop route. */
export interface JobStatusView {
  readonly jobId: string
  readonly tool: string
  /** Absent for a {@link JobsClient.start} job. */
  readonly callId?: string
  readonly status: "queued" | "running" | JobEndStatus
  /** Epoch ms. */
  readonly startedAt: number
  /** Epoch ms. Set when the job ended. */
  readonly settledAt?: number
  /** One line for a host. */
  readonly summary: string
}

/** A job that no tool call owns. */
export interface JobStartSpec {
  readonly tool: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  /** Ms, or `null` for no timeout. */
  readonly timeoutMs: number | null
  readonly description?: string
}

/** The host-facing jobs API. Tool handlers get it as `ctx.jobs`. */
export interface JobsClient {
  /** Start a job with no tool call. Never used for a promote. */
  start(spec: JobStartSpec): Promise<{ readonly jobId: string }>
  status(jobId: string): Promise<JobStatusView | undefined>
  /** Stop a job. True when the job was running. */
  stop(jobId: string, reason?: string): Promise<boolean>
  list(): Promise<readonly JobStatusView[]>
}

/** The final outcome of a job that the job service posts to core. */
export interface JobCompletion {
  readonly jobId: string
  /** Absent for a {@link JobsClient.start} job. */
  readonly callId?: string
  readonly tool: string
  /** For host rendering, for example `npm test`. */
  readonly title: string
  readonly status: JobEndStatus
  /** Raw. `post()` clamps it. The full text is in the job service files. */
  readonly result: ToolResult
  readonly exitCode?: number
  /** Epoch ms. */
  readonly startedAt: number
  /** Epoch ms. */
  readonly settledAt: number
  /** For example "the harness stopped before the job finished". */
  readonly note?: string
}

/**
 * The answer of {@link JobResultSink.post}. The job service archives the job
 * on `accepted`, `duplicate` and `orphan`. On `retry` it keeps the job active.
 *
 * - `accepted`: core keeps the result and delivers it to the model.
 * - `duplicate`: core already has a settled result for this job.
 * - `orphan`: the call has no promoted handle (a crash before the handle), so
 *   the model already saw the call end. Core drops the result.
 * - `retry`: core could not write the result (for example a full disk). It
 *   kept nothing. Keep the job active, and post the same completion again
 *   later (the next heartbeat, settle or start).
 */
export type PostAnswer = "accepted" | "duplicate" | "orphan" | "retry"

/** The sink that core gives to the port provider as `ctx.agent.jobResults`. */
export interface JobResultSink {
  /**
   * Post one job completion. Idempotent by `jobId`. Synchronous: when the
   * answer is `accepted`, the result is durable. It never throws. A write
   * error gives `retry`.
   */
  post(c: JobCompletion): PostAnswer
}

/** The identity that a background provider gets, with the job-result sink of its session. */
export interface BackgroundAgentContext {
  readonly sessionId: string
  readonly pid: number
  readonly model: string
  readonly version: string
  /** Post each job completion here. */
  readonly jobResults: JobResultSink
}

/** What a background provider factory gets, once per session. */
export interface BackgroundProviderContext {
  readonly agent: BackgroundAgentContext
  /** The package dir of the provider plugin. */
  readonly packageDir: string
  /** The working dir of the agent. */
  readonly cwd: string
}

/** What a background provider gives core for one session. */
export interface BackgroundProvider {
  readonly port: BackgroundPort
  readonly jobs: JobsClient
  /**
   * Core calls it once when the session closes. Release the session state
   * (timers, handles). Jobs that run go on: a later start reconciles them.
   * Optional. A throw is logged.
   */
  dispose?(): void
}

/**
 * The export of the module that a manifest names in `headless.backgroundPort`
 * (`{ "type": "module", "path": "./background.ts", "export": "default" }`).
 * Core calls it once per session. One provider per session: the loader
 * ignores a second one with a load warning. A factory that throws, or that
 * takes more than 10 s, leaves the session with no provider (a warning).
 */
export type BackgroundProviderFactory = (
  ctx: BackgroundProviderContext,
) => BackgroundProvider | Promise<BackgroundProvider>
