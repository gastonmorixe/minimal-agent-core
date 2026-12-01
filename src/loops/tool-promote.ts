/**
 * The promote race of the tool round (background promotion design 7.1).
 * After admission, the round races the run of a call against the promote
 * channel of its {@link CallControl}. When the promote wins, the adopter
 * takes the run, and the round goes on with the handle as the run result:
 * the wave gates, the clamp, `tool.didInvoke` and the outcome event run on
 * the handle in the call's normal slot.
 *
 * Split out of `tool-round.ts` to keep that file under the `max-lines`
 * budget.
 *
 * @module loops/tool-promote
 */

import type { ToolHandlerResult } from "../../plugin-api/src/types/plugin.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import { type CallControl, type RawToolResult, raceWithPromote } from "../sdk/tool-call-control.ts"
import { nonToolResultText } from "../tools/tool-result-text.ts"
import type { ToolExecResult as BuiltInResult } from "../tools/tools.ts"

/** How the round reads one kind of run result: its raw final form, and a handle in its shape. */
export interface RunShape<T> {
  /** The raw final result of the run, for the adopter. */
  final(value: T): RawToolResult
  /** The handle as a run result of this kind. */
  fromHandle(text: string, isError: boolean): T
}

/** The shape of a built-in tool run. */
export const BUILT_IN_SHAPE: RunShape<BuiltInResult> = {
  final: (r) => ({ content: r.content, isError: r.is_error === true }),
  fromHandle: (content, isError) => ({ content, is_error: isError }),
}

/** The shape of a plugin tool run. A non-tool result is a tool error for the adopter. */
export function pluginShape(
  ctx: { text?: Parameters<typeof nonToolResultText>[0] },
  tool: ToolUseBlock,
): RunShape<ToolHandlerResult> {
  return {
    final: (r) =>
      r.kind === "tool_result"
        ? { content: r.content, isError: r.is_error === true }
        : { content: nonToolResultText(ctx.text, tool.name), isError: true },
    fromHandle: (content, isError) => ({ kind: "tool_result", content, is_error: isError }),
  }
}

/**
 * Run `run` against the promote channel of `control`. Returns the run
 * result, or the handle in the same shape when a promote won. With no
 * control (a host executor, or no registry): the run result.
 */
export async function raceRun<T>(
  control: CallControl | undefined,
  run: Promise<T>,
  shape: RunShape<T>,
  input: Record<string, unknown>,
): Promise<T> {
  // Core's round persists the handle after its post-run steps (review m2).
  const r = await raceWithPromote(control, run, shape.final, input, { deferPersist: true })
  if (r.kind === "done") return r.value
  const c = r.handle.content
  const text = typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "")).join("")
  return shape.fromHandle(text, r.handle.is_error === true)
}
