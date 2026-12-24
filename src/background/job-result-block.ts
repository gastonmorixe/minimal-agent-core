/**
 * The job-result block: the user-content text block that carries one job
 * result to the model (background promotion design 2.3, 7.5, 7.6 B3).
 *
 * ```text
 * <ma::agent::job-result job="j8" call="toolu_02" tool="Bash" status="failed" ms="93012">
 * Exit code: 1.
 * ...body text...
 * Full output: JobOutput j8
 * </ma::agent::job-result>
 * ```
 *
 * The block carries a sideband mark of the kind `job-result`. The kind is
 * not `inline` (placement `turn`), so session restore sees an attachment
 * block (`isAttachmentBlock`), and a trailing carrier never becomes an
 * editor draft after a crash. Core does not declare kinds: the job service
 * plugin declares {@link JOB_RESULT_SIDEBAND_KIND} in its manifest. With
 * no declaration (or no codec), the block is a plain header line and the
 * body, so the result still reaches the model.
 *
 * Pure: no I/O.
 *
 * @module background/job-result-block
 */

import type { JobEndStatus } from "../../plugin-api/src/types/background.ts"
import type { TextBlock } from "../llm/messages.ts"
import { renderCoreBody } from "../sideband/core-render.ts"
import type { SidebandApi, SidebandKind } from "../sideband/types.ts"

/** The sideband kind of a job-result block. */
export const JOB_RESULT_KIND = "job-result"

/**
 * The declaration of the `job-result` kind, for the manifest of the job
 * service plugin (and for tests). Not `inline`: see the module doc.
 */
export const JOB_RESULT_SIDEBAND_KIND: Omit<SidebandKind, "owner"> = {
  kind: JOB_RESULT_KIND,
  direction: "to-model",
  placement: "turn",
  attrs: {
    job: { type: "string" },
    call: { type: "string" },
    tool: { type: "string" },
    status: { type: "enum", values: ["done", "failed", "timedout", "stopped", "lost"] },
    ms: { type: "int" },
  },
  body: "text",
  layout: "block",
  trust: "harness",
  summary: "The final result of a background job. It names the tool call that started the job.",
}

/** The facts of one job result that the block shows. */
export interface JobResultBlockInput {
  readonly jobId: string
  /** Absent for a `JobsClient.start` job: the block has no `call` attribute. */
  readonly callId?: string
  readonly tool: string
  readonly status: JobEndStatus
  readonly durationMs: number
  readonly exitCode?: number
  /** The body text (clamped by the pipeline, or fitted by the drain). */
  readonly text: string
  /** The note of the job service (`JobCompletion.note`). */
  readonly note?: string
  /**
   * True when the text is not the full result (the clamp or the drain cut
   * it): the block ends with the `JobOutput` pointer.
   */
  readonly partial: boolean
}

/** The pointer line to the full result. */
export function jobOutputPointer(jobId: string): string {
  return `Full output: JobOutput ${jobId}`
}

/** The body of the block: exit code line, body text, note, and pointer. */
export function jobResultBody(input: JobResultBlockInput): string {
  const lines: string[] = []
  if (input.exitCode !== undefined) lines.push(`Exit code: ${input.exitCode}.`)
  if (input.text !== "") lines.push(input.text)
  else lines.push("(no output)")
  if (input.note !== undefined && input.note !== "") lines.push(`Note: ${input.note}`)
  if (input.partial) lines.push(jobOutputPointer(input.jobId))
  return lines.join("\n")
}

/** The header line when the `job-result` kind cannot be rendered (no codec, or no declaration). */
function plainHeader(input: JobResultBlockInput): string {
  const call = input.callId !== undefined ? ` for call ${input.callId}` : ""
  return `Background job ${input.jobId} (${input.tool})${call} ended: ${input.status}, ${input.durationMs} ms.`
}

/**
 * Render one job result as its marked text block.
 *
 * @param sb - The sideband API of the session.
 * @param input - The facts and the body text.
 * @returns A `text` block with the `job-result` sideband mark.
 */
export function renderJobResultBlock(
  sb: Pick<SidebandApi, "render">,
  input: JobResultBlockInput,
): TextBlock {
  const body = jobResultBody(input)
  const attrs: Record<string, string | number> = {
    job: input.jobId,
    ...(input.callId !== undefined ? { call: input.callId } : {}),
    tool: input.tool,
    status: input.status,
    ms: Math.max(0, Math.round(input.durationMs)),
  }
  const rendered = renderCoreBody(sb, JOB_RESULT_KIND, { attrs, body })
  const text = rendered === body ? `${plainHeader(input)}\n${body}` : rendered
  return { type: "text", text, sideband: { kind: JOB_RESULT_KIND } }
}

/** True when a content block is a job-result block (by its sideband mark). */
export function isJobResultBlock(block: {
  readonly type: string
  readonly sideband?: { readonly kind: string }
}): boolean {
  return block.type === "text" && block.sideband?.kind === JOB_RESULT_KIND
}
