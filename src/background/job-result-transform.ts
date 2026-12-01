/**
 * The result transforms of the completion pipeline (background promotion
 * design 7.1, 7.9): the `toolResultTransforms` of the plugins run again on
 * a job result, as on a foreground result. The phases run in order
 * (`clamp`, `pre-outcome`, `post-blob`, `final`). The `stamp` phase does not
 * run: a job result has no mode stamp.
 *
 * @module background/job-result-transform
 */

import type { ToolResultPhase } from "../../plugin-api/src/types/tool-result-chain.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import { finalizeOutcome } from "../loops/tool-outcome-finalize.ts"
import { liftText } from "../loops/tool-outcome-lift.ts"
import type { ToolResultChainEntry } from "../loops/tool-result-chain.ts"
import { hasChainPhase, runChainPhase } from "../loops/tool-result-chain-glue.ts"
import type { ReadonlySidebandRegistry, SidebandApi } from "../sideband/types.ts"

import type { JobResultTransform } from "./job-results.ts"

/** The phases of a job result, in order. */
const JOB_RESULT_PHASES: readonly ToolResultPhase[] = ["clamp", "pre-outcome", "post-blob", "final"]

/** What the chain needs besides its entries. */
export interface JobResultChainOptions {
  readonly diagnostics?: Diagnostics
  readonly sidebandRegistry?: ReadonlySidebandRegistry
  readonly sideband?: SidebandApi
}

/**
 * The transform of the completion pipeline over the plugin chain, or
 * undefined when no entry has a job-result phase (zero cost).
 *
 * @param entries - The tool-result chain of the loader.
 * @param opts - Diagnostics and the sideband registry of the chain.
 * @returns The transform, or undefined.
 */
export function chainJobResultTransform(
  entries: readonly ToolResultChainEntry[] | undefined,
  opts: JobResultChainOptions = {},
): JobResultTransform | undefined {
  if (!entries || !JOB_RESULT_PHASES.some((p) => hasChainPhase(entries, p))) return undefined
  return async (body, meta) => {
    let o = liftText(body.text, { isError: body.isError })
    const droppedKinds = new Set<string>()
    for (const phase of JOB_RESULT_PHASES) {
      if (!hasChainPhase(entries, phase)) continue
      const r = await runChainPhase(
        phase,
        entries,
        o,
        { tool: meta.tool, toolUseId: meta.callId || `job:${meta.jobId}`, input: {} },
        {
          diagnostics: opts.diagnostics,
          sidebandRegistry: opts.sidebandRegistry,
          sideband: opts.sideband,
          droppedKinds,
        },
      )
      o = r.outcome
    }
    return { text: finalizeOutcome(o).text, isError: o.isError }
  }
}
