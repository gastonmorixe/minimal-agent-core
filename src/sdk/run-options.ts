/**
 * The options of `AgentCore.run`, kept out of `agent-core.ts` to stay under
 * the max-lines budget.
 *
 * @module sdk/run-options
 */

import type { AskUserFn } from "../agent/preflight-pipeline.ts"
import type { SendOptions } from "../llm/transport/types.ts"

import type { HookContextEntry } from "./hook-context.ts"
import type { UserRecordOrigin } from "./host-ports.ts"

/** The options of one `AgentCore.run`. */
export type AgentRunOptions = Partial<SendOptions> & {
  signal?: AbortSignal
  askUser?: AskUserFn
  /**
   * Opt in to realtime token-delta events (`text_delta` / `thinking_delta`)
   * and their `block_started` / `block_stopped` edges on the
   * `EventSink`. OFF by default so the buffered `json` mode and
   * the frozen SDK golden (which do not opt in) see no deltas — only the
   * live `stream-json` path passes `true`. Additive: when off, the emitted
   * event stream is byte-identical to before Phase 3.
   */
  emitDeltas?: boolean
  /**
   * Continue the turn a permanent error paused (outcome `waiting`), or
   * that a crash or a restart left unfinished, from its last completed
   * round checkpoint (S50) instead of starting a new turn. `userText`
   * is ignored when the checkpoint has rounds already: the host fixed
   * the cause and nothing new was typed.
   */
  resume?: boolean
  /**
   * JSON Schema for structured output, for THIS run only (D1). Every
   * model request of the run sends it (`outputConfig.format`) instead
   * of the session-level `outputSchema`. The session value comes back
   * after the run, also on an error or an abort.
   */
  outputSchema?: object
  /**
   * Sampling temperature for THIS run only (D4). Sent on every model
   * request of the run whose model accepts temperature. A model with
   * `acceptsTemperature: false` gets no temperature, and the run reports
   * it once as an `agent.temperature-ignored` warn diagnostic. The run
   * goes on. Gone after the run, also on an error or an abort.
   */
  temperature?: number
  /**
   * Strict structured output for THIS run only (R2). No effect without a
   * schema. A model with `structuredOutputs: false` gets one
   * `llm.strict-unsupported` warn per run. Gone after the run, also on
   * an error or an abort.
   */
  outputStrict?: boolean
  /**
   * Hook context entries (for example from `turn.willStart`) for THIS
   * turn. They go into the first user message: "before" entries before
   * the prompt, the rest after it, wrapped like the other hook context.
   * Ignored on a `resume`.
   */
  additionalContext?: readonly HookContextEntry[]
  /**
   * The raw source of this run, for example `"memory-summary"` for a
   * `prompt.inject` turn (memory summary phase 5). It is never sent: it goes
   * to `TurnWillStartPayload.source` (the core lifecycle port, while the run
   * lasts) and to `TurnEndPayload.source`. Absent for a typed prompt.
   */
  source?: string
  /**
   * Who wrote the prompt of this run. It goes to the `user` record of the
   * session and nowhere else: it is never sent. Set it also for a typed prompt
   * (`{ source: "user" }`), which the option `source` does not name. Absent:
   * the record has no origin. Ignored on a `resume`, which writes no prompt.
   */
  origin?: UserRecordOrigin
}
