/**
 * Two small event/history helpers of `AgentCore` (kept out of `agent-core.ts`
 * to stay under the 810-line gate). They are pure: the core passes its own
 * pieces in.
 *
 * @module sdk/turn-event
 */

import type { StreamedResponse } from "../llm/transport/types.ts"

import { toEventStopReason, toEventUsage } from "./agent-core-helpers.ts"
import type { AgentEvent } from "./events.ts"
import { throwIfWrapUp } from "./wrap-up.ts"

/** The `turn_completed` event of one round. */
export function turnCompletedEvent(round: number, response: StreamedResponse): AgentEvent {
  return {
    type: "turn_completed",
    turn: round,
    stopReason: toEventStopReason(response.stopReason),
    usage: toEventUsage(response.usage),
  }
}

/**
 * Stop-table row 1: a wrap-up abort throws with no event; any other abort
 * emits `error` "aborted" and throws `AbortError`.
 */
export function raiseAborted(
  wrapUpSignal: AbortSignal | undefined,
  emit: (event: AgentEvent) => void,
): never {
  throwIfWrapUp(wrapUpSignal)
  emit({ type: "error", message: "aborted" })
  throw Object.assign(new Error("aborted"), { name: "AbortError" })
}
