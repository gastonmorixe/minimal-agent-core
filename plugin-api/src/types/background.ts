/**
 * Public types of the promote path (background promotion design 7.3 and
 * 7.10): who asks for a promote, the state of an open tool call, and the
 * answer that `AgentCore.promoteToolCall` gives.
 *
 * A promote stops the wait for a running tool call. The call keeps running
 * as a background job and the turn goes on. The tool call gets one
 * `tool_result` (the handle) in its normal place.
 *
 * @module plugin-api/types/background
 */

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
