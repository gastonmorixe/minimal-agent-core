/**
 * The round glue of unit U2: the opt-in input repair (SPEC phase 3, D2) and
 * the repeated tool failure count (SPEC phase 6, D3).
 *
 * {@link executeToolRound} calls {@link roundRepair} on its copy of the
 * input, builds the plugin trigger with {@link roundTrigger}, and adds the
 * notes with {@link roundNotes}. History keeps the raw input: only the copy
 * that runs changes.
 *
 * @module loops/tool-round-repair
 */

import type { TUITrigger } from "../../plugin-api/src/types/plugin.ts"
import type { ToolAnnotation, ToolOutcome } from "../../plugin-api/src/types/tool-outcome.ts"
import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import { findModel } from "../llm/model-registry.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"
import type { SidebandApi } from "../sideband/types.ts"
import { escapeCodePoints, repairToolInput } from "../tools/arg-repair.ts"

import { REPEAT_HINT_AT, type RepeatBreaker } from "./repeat-breaker.ts"
import {
  appendAnnotations,
  inputRepairedAnnotation,
  repeatedToolErrorAnnotation,
} from "./tool-outcome-annotations.ts"

/** The `tool` trigger of a plugin dispatch. */
type ToolTrigger = Extract<TUITrigger, { type: "tool" }>

/** The round context fields that only unit U2 adds. */
export interface RepairFields {
  /** Schema lookup of the opt-in input repair (`x-ma-repair`). Omitted: no repair. */
  toolSchema?: (name: string) => Record<string, unknown> | undefined
  /** The repeat breaker of the run (D3). Omitted: no count and no hint. */
  repeatBreaker?: RepeatBreaker
  /**
   * The per-call concurrency-safe decision (the tool registry). A success
   * of a call that is not concurrency-safe clears all breaker counts.
   * Omitted: a success clears only the counts of its own tool.
   */
  isCallConcurrencySafe?: (name: string, input: Record<string, unknown>) => boolean
}

/** The round fields that the helpers below read. */
export interface RepairRoundContext extends Readonly<RepairFields> {
  readonly diagnostics?: Diagnostics
  readonly model: string
  readonly sidebandApi?: SidebandApi
  readonly text?: SyntheticTextResolver
}

/** The result of {@link roundRepair}. */
export interface RoundRepair {
  /** The input to run with (the same object when nothing changed). */
  readonly input: Record<string, unknown>
  /** A deep copy of the input before the repair. Absent when nothing changed. */
  readonly raw?: Record<string, unknown>
  /** One `input-repaired` annotation for each repair (none with no text). */
  readonly annotations: readonly ToolAnnotation[]
}

/**
 * Run the opt-in repair on the round input. For each repair: one
 * `tool.input.repaired` diagnostic (`removed`: the JSON text of the
 * `U+XXXX[]` array) and one `input-repaired` annotation (`from` escaped). A schema
 * lookup that throws gives no repair.
 *
 * @param tool - The tool name.
 * @param input - The copy of the input that the round runs with.
 * @param ctx - The round context.
 * @returns The input to run with, the raw copy, and the annotations.
 */
export function roundRepair(
  tool: string,
  input: Record<string, unknown>,
  ctx: RepairRoundContext,
): RoundRepair {
  let schema: Record<string, unknown> | undefined
  try {
    schema = ctx.toolSchema?.(tool)
  } catch {
    schema = undefined
  }
  const { input: out, repairs } = repairToolInput(input, schema)
  if (repairs.length === 0) return { input, annotations: [] }
  const provider = findModel(ctx.model)?.providerId ?? ""
  const sb = ctx.sidebandApi ?? NO_SIDEBAND
  const text = ctx.text ?? EMPTY_SYNTHETIC_TEXT
  const annotations: ToolAnnotation[] = []
  for (const r of repairs) {
    ctx.diagnostics?.info("tool.input.repaired", "", {
      provider,
      model: ctx.model,
      tool,
      field: r.field,
      // A JSON array of `U+XXXX` in one string: a diagnostic value is a scalar.
      removed: JSON.stringify(r.removed),
    })
    const a = inputRepairedAnnotation(sb, text, {
      field: r.field,
      from: escapeCodePoints(r.from),
      to: r.to,
    })
    if (a) annotations.push(a)
  }
  return { input: out, raw: structuredClone(input), annotations }
}

/**
 * The `tool` trigger of a plugin dispatch. `rawInput` is present only
 * after a repair.
 *
 * @param tool - The tool call (name and id).
 * @param input - The input to run with.
 * @param repaired - The result of {@link roundRepair}.
 * @param answerId - The id of the model answer. Omitted: no `answer_id`.
 * @returns The trigger.
 */
export function roundTrigger(
  tool: Pick<ToolUseBlock, "name" | "id">,
  input: Record<string, unknown>,
  repaired: RoundRepair,
  answerId?: string,
): ToolTrigger {
  return {
    type: "tool",
    name: tool.name,
    input,
    tool_use_id: tool.id,
    ...(answerId ? { answer_id: answerId } : {}),
    ...(repaired.raw ? { rawInput: repaired.raw } : {}),
  }
}

/**
 * True when the call is a serial call (not concurrency-safe). No resolver,
 * or a resolver that throws: `false`, so a success clears only its own tool.
 */
function isSerialCall(
  ctx: RepairRoundContext,
  tool: string,
  input: Record<string, unknown>,
): boolean {
  const safe = ctx.isCallConcurrencySafe
  if (!safe) return false
  try {
    return safe(tool, input) !== true
  } catch {
    return false
  }
}

/**
 * Record one finished call on the breaker of the run. Gives the
 * `repeated-tool-error` annotation from the {@link REPEAT_HINT_AT}th
 * identical failure, else `null`. No breaker, or an aborted call: `null`
 * and no count.
 *
 * @param ctx - The round context.
 * @param tool - The tool name.
 * @param input - The input that ran (after the repair).
 * @param o - The outcome of the call.
 * @param isError - The call failed.
 * @returns The annotation or `null`.
 */
export function recordRepeat(
  ctx: RepairRoundContext,
  tool: string,
  input: Record<string, unknown>,
  o: Pick<ToolOutcome, "body" | "aborted">,
  isError: boolean,
): ToolAnnotation | null {
  const breaker = ctx.repeatBreaker
  if (!breaker || o.aborted) return null
  const serial = !isError && isSerialCall(ctx, tool, input)
  const { count } = breaker.record(tool, input, isError ? o.body.text : "", !isError, serial)
  if (!isError || count < REPEAT_HINT_AT) return null
  const sb = ctx.sidebandApi ?? NO_SIDEBAND
  return repeatedToolErrorAnnotation(sb, ctx.text ?? EMPTY_SYNTHETIC_TEXT, tool, count)
}

/**
 * Add the repair notes and the repeat hint to the outcome, in that order.
 * The round calls it before the mode stamp.
 *
 * @param o - The outcome of the call.
 * @param ctx - The round context.
 * @param tool - The tool name.
 * @param input - The input that ran (after the repair).
 * @param isError - The call failed.
 * @param repaired - The result of {@link roundRepair}.
 * @returns The outcome with the notes.
 */
export function roundNotes(
  o: ToolOutcome,
  ctx: RepairRoundContext,
  tool: string,
  input: Record<string, unknown>,
  isError: boolean,
  repaired: RoundRepair,
): ToolOutcome {
  const repeat = recordRepeat(ctx, tool, input, o, isError)
  return appendAnnotations(o, ...repaired.annotations, repeat)
}
