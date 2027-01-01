/**
 * The end of one `AgentCore.run` turn, kept out of `agent-core.ts` to stay
 * under the max-lines budget: the pause events (stop-table row 11),
 * `turn.end`, and the turn result. The caller clears the round checkpoint
 * (S50) first when the turn did not pause.
 *
 * @module sdk/turn-settle
 */

import { detectReplyEndNotice } from "../agent/turn-notice.ts"
import { fatalErrorFields } from "../llm/error-hint.ts"
import {
  type ClassifiedError,
  unknownProviderCodeStopMessage,
} from "../llm/transport/retry-policy.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import { toEventStopReason } from "./agent-core-helpers.ts"
import { cappedNotice } from "./continuation.ts"
import type { AgentEvent } from "./events.ts"
import type { LifecyclePort, TurnEndPayload } from "./lifecycle.ts"
import type { TurnOutcome } from "./stop-policy.ts"
import { deriveStopCause } from "./wire-events.ts"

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

type ReplyEndNotice = ReturnType<typeof detectReplyEndNotice>

/**
 * The notice for the end of the last reply. A reply with a tool call gets
 * none: a tool ended the run, and `tool_use` is the correct reason.
 */
function replyEndNotice(last: StreamedResponse): ReplyEndNotice {
  if (last.blocks.some((b) => b.type === "tool_use")) return null
  return detectReplyEndNotice(last.stopReason, last.stopDetails)
}

/**
 * The fields of the turn end payload that tell how the last reply ended.
 * With `state.outcome` `completed`, the reply has its `turn_completed`
 * event, and `stopReason` is the value of that event. A turn that the loop
 * ended as `truncated` (the output limit or a cut stream) has no such event.
 */
function replyEndFields(
  state: TurnSettleState,
  outcome: TurnOutcome,
  notice: ReplyEndNotice,
): Pick<TurnEndPayload, "truncatedReason" | "stopReason"> {
  if (state.aborted || (outcome !== "completed" && outcome !== "truncated")) return {}
  const { stopReason } = state.lastResponse
  // Rows 3 to 6: `max_tokens` is the output limit, any other reason a cut stream.
  const lastNotice = notice ?? cappedNotice(stopReason === "max_tokens")
  const cause = deriveStopCause({ outcome, lastNotice })
  return {
    ...(cause.kind === "truncated" ? { truncatedReason: cause.reason } : {}),
    ...(state.outcome === "completed" ? { stopReason: toEventStopReason(stopReason) } : {}),
  }
}

/** End the turn and build its result. */
export function settleTurn(
  emit: (event: AgentEvent) => void,
  lifecycle: LifecyclePort,
  state: TurnSettleState,
): StreamedResponse & { outcome: TurnOutcome; error?: unknown } {
  const { pausedOn, aborted, lastResponse } = state
  let outcome = state.outcome
  let notice: ReplyEndNotice = null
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
  } else if (outcome === "completed") {
    // Row 13: the stop reason can say that the last reply is not a good end.
    notice = replyEndNotice(lastResponse)
    if (notice) emit({ type: "notice", notice })
    if (notice?.kind === "reply_incomplete") outcome = "truncated"
  }
  void lifecycle.turnEnd?.({
    ok: !aborted && outcome !== "waiting",
    ...(aborted ? { aborted: true } : {}),
    ...(pausedOn ? { error: fatalErrorFields(pausedOn.error)?.message ?? "paused" } : {}),
    outcome,
    ...replyEndFields(state, outcome, notice),
  })
  return { ...lastResponse, outcome, ...(pausedOn ? { error: pausedOn.error } : {}) }
}
