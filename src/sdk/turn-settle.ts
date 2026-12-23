/**
 * The end of one `AgentCore.run` turn, kept out of `agent-core.ts` to stay
 * under the max-lines budget: the pause events (stop-table row 11),
 * `turn.end`, and the turn result. The caller clears the round checkpoint
 * (S50) first when the turn did not pause.
 *
 * @module sdk/turn-settle
 */

import { fatalErrorFields } from "../llm/error-hint.ts"
import {
  type ClassifiedError,
  unknownProviderCodeStopMessage,
} from "../llm/transport/retry-policy.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import type { AgentEvent } from "./events.ts"
import type { LifecyclePort } from "./lifecycle.ts"
import type { TurnOutcome } from "./stop-policy.ts"

// AgentCore imports these from here, to keep its import list short.
export type { AgentRunOptions } from "./run-options.ts"
export { TurnFacts } from "./turn-facts.ts"

/** The facts of the turn at its end. */
export interface TurnSettleState {
  outcome: TurnOutcome
  pausedOn: ClassifiedError | undefined
  lastResponse: StreamedResponse
  aborted: boolean
}

/** End the turn and build its result. */
export function settleTurn(
  emit: (event: AgentEvent) => void,
  lifecycle: LifecyclePort,
  state: TurnSettleState,
): StreamedResponse & { outcome: TurnOutcome; error?: unknown } {
  const { pausedOn, aborted, lastResponse } = state
  let outcome = state.outcome
  if (pausedOn) {
    // Row 11: pause, do not end the session. The host fixes the cause and
    // starts the next run on the same history.
    const base = fatalErrorFields(pausedOn.error) ?? { message: String(pausedOn.error) }
    // todo 004: an unknown provider code stopped the retry loop. The message
    // names the code and says why the loop stopped.
    const unknownCode = pausedOn.unknownProviderCode
    const fields =
      unknownCode !== undefined
        ? {
            ...base,
            message: unknownProviderCodeStopMessage(unknownCode),
            code: base.code ?? unknownCode,
          }
        : base
    emit({ type: "error", ...fields, recoverable: false })
    emit({ type: "status", phase: "waiting_for_host", cause: pausedOn.cause })
    outcome = "waiting"
  }
  void lifecycle.turnEnd?.({
    ok: !aborted && outcome !== "waiting",
    ...(aborted ? { aborted: true } : {}),
    ...(pausedOn ? { error: fatalErrorFields(pausedOn.error)?.message ?? "paused" } : {}),
  })
  return { ...lastResponse, outcome, ...(pausedOn ? { error: pausedOn.error } : {}) }
}
