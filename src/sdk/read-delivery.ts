/** Private handoff from the tool round to the SDK call that saves its result. */

import type { ToolExecContext, ToolExecResult } from "./ports.ts"

type PendingRead = { content: ToolExecResult["content"]; note: () => void }
type ReadCandidates = WeakMap<ToolExecResult, PendingRead>

const executions = new WeakMap<ToolExecContext, ReadCandidates>()
const deliveries = new WeakMap<ToolExecResult, PendingRead>()

/** Only an active SDK call defers delivery. A direct adapter call has no entry. */
export function readCandidates(context?: ToolExecContext): ReadCandidates | undefined {
  return context && executions.get(context)
}

/** A wrapper can throw or replace the result. Keep only the exact result it returns. */
export async function withReadDelivery(
  context: ToolExecContext,
  execute: () => Promise<ToolExecResult>,
): Promise<ToolExecResult> {
  const candidates: ReadCandidates = new WeakMap()
  executions.set(context, candidates)
  try {
    const result = await execute()
    const pending = candidates.get(result)
    if (pending) deliveries.set(result, pending)
    return result
  } finally {
    executions.delete(context)
  }
}

/** Remove before append so that an append failure cannot leave a note for a retry. */
export function takeReadDelivery(result: ToolExecResult): (() => void) | undefined {
  const pending = deliveries.get(result)
  if (!pending) return undefined
  deliveries.delete(result)
  return !result.isError && result.content === pending.content ? pending.note : undefined
}
