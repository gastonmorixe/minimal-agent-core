import { describe, expect, it } from "bun:test"

import { EMPTY_SYNTHETIC_TEXT } from "../agent/synthetic-text.ts"
import { EMPTY_ERROR_RESULT_TEXT } from "../llm/error-result-text.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import type { AgentEvent } from "../sdk/events.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { runToolCalls } from "../sdk/tool-calls.ts"
import { blockOutcomeOf, withInternalOutcome } from "../sdk/tool-outcome-record.ts"
import { type EditReason, isEditReason } from "../tools/edit-reason.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"
import type { ToolExecResult } from "../tools/tools.ts"
import { joinTruncationParts, truncateToolOutputParts } from "../tools/truncation-parts.ts"

import { errorWhenEmpty, joinOutcome } from "./tool-outcome-finalize.ts"
import { liftBuiltIn } from "./tool-outcome-lift.ts"
import { executeToolRound, type ToolRoundContext } from "./tool-round.ts"

const text = EMPTY_SYNTHETIC_TEXT
const edit = { toolName: "Edit", text }
const reasons: EditReason[] = [
  "missing_read",
  "stale",
  "absent",
  "ambiguous",
  "no_op",
  "invalid_input",
  "lock_timeout",
  "lock_aborted",
  "lock_error",
  "lock_lost",
]

describe("built-in Edit failure metadata", () => {
  it("keeps each explicit reason separate from the error text", () => {
    for (const reason of reasons) {
      const result = { content: "refused", is_error: true, reason }
      const outcome = liftBuiltIn(result, edit)
      expect(outcome.body).toEqual({ text: result.content, data: { reason } })
      expect(outcome.isError).toBe(true)
      expect(joinOutcome(outcome)).toBe(result.content)
    }
  })

  it("keeps the clamped body, notice, raw output and joined bytes", () => {
    const resolver = { resolve: () => "cut" }
    const raw = "line\n".repeat(2000)
    const parts = truncateToolOutputParts(raw, { tool: "Edit" }, resolver)
    const content = joinTruncationParts(parts)
    const outcome = liftBuiltIn(
      { content, is_error: true, reason: "absent", _truncParts: parts, _raw: raw },
      { ...edit, text: resolver },
    )
    expect(outcome.body).toEqual({ text: parts.kept, data: { reason: "absent" } })
    expect(outcome.annotations.map((a) => a.text)).toEqual([parts.notice])
    expect(outcome.rawForBlob).toBe(raw)
    expect(joinOutcome(outcome)).toBe(content)
  })

  it("does not infer a reason from text, an unrelated tool, or a success", () => {
    const content = "stale"
    const result: ToolExecResult = { content, is_error: true, reason: "stale" }
    const plain = { text: content }
    expect(liftBuiltIn({ content, is_error: true }, edit).body).toEqual(plain)
    expect(liftBuiltIn(result, { text }).body).toEqual(plain)
    expect(liftBuiltIn(result, { text, toolName: "Write" }).body).toEqual(plain)
    expect(liftBuiltIn({ ...result, is_error: false }, edit).body).toEqual(plain)
    expect(liftBuiltIn(result, { ...edit, isError: false }).body).toEqual(plain)
    expect(isEditReason("unknown")).toBe(false)
    expect(isEditReason({ reason: "stale" })).toBe(false)
  })

  it("keeps existing data and schema when replacing blank error text", () => {
    const body = { text: " ", data: { detail: "other" }, schema: { type: "object" } }
    const outcome = errorWhenEmpty({ body, annotations: [] })
    expect(outcome.body).toEqual({ ...body, text: EMPTY_ERROR_RESULT_TEXT })
  })

  const tool: ToolUseBlock = {
    type: "tool_use",
    id: "edit",
    name: "Edit",
    input: { file_path: "file.txt", old_string: "a", new_string: "b" },
  }
  function runEdit(overrides: Partial<ToolRoundContext>) {
    return executeToolRound(tool, {
      loader: null,
      modeManager: null,
      blobStore: null,
      blobSkipTools: new Set(),
      feedbackTracker: new ToolFeedbackTracker(),
      model: "test-model",
      store: null,
      lifecycle: NOOP_LIFECYCLE,
      executeTool: async () => ({ content: "", is_error: true, reason: "missing_read" }),
      ...overrides,
    })
  }

  it("drops the refusal from the view and record when pre-outcome clears the error", async () => {
    const seen: unknown[] = []
    const block = await runEdit({
      toolResultChain: [
        {
          pluginId: "recover",
          decl: {
            phase: "pre-outcome",
            order: 0,
            transform: (stage) => ({ ...stage, isError: false }),
          },
        },
      ],
      toolView: {
        onToolEvent(event) {
          if (event.type === "outcome") seen.push(event.outcome.outcome?.data)
        },
      },
    })
    expect(block.is_error).toBe(false)
    expect(seen).toEqual([undefined])
    expect(block.outcome?.data).toBeUndefined()
  })

  it("keeps plugin data and schema when a transform replaces or extends the refusal", async () => {
    const schema = { type: "object" }
    const replacement = { reason: "recovered", code: "retry" }
    for (const [data, expected] of [
      [replacement, replacement],
      [{ reason: "missing_read", code: "retry" }, { code: "retry" }],
    ]) {
      const block = await runEdit({
        toolResultChain: [
          {
            pluginId: "recover",
            decl: {
              phase: "pre-outcome",
              order: 0,
              transform: (stage) => ({
                ...stage,
                isError: false,
                body: { text: "ok", data, schema },
              }),
            },
          },
        ],
      })
      expect(block.is_error).toBe(false)
      expect(block.outcome?.data).toEqual(expected)
      expect(block.outcome?.schema).toEqual(schema)
    }
  })

  it("isolates the persisted Edit reason from writes by the view", async () => {
    const block = await runEdit({
      toolView: {
        onToolEvent(event) {
          if (event.type !== "outcome") return
          const data = event.outcome.outcome?.data
          if (data && typeof data === "object") Object.assign(data, { reason: "stale" })
        },
      },
    })
    expect(block.outcome?.data).toEqual({ reason: "missing_read" })
  })

  it("passes a blank Edit failure through the round, SDK event and persistence channel", async () => {
    const events: AgentEvent[] = []
    const viewData: unknown[] = []
    const persistedData: unknown[] = []
    const block = await runEdit({
      toolView: {
        onToolEvent(event) {
          if (event.type === "outcome") viewData.push(event.outcome.outcome?.data)
        },
      },
    })
    const data = { reason: "missing_read" }
    expect(viewData).toEqual([data])
    expect(block.is_error).toBe(true)
    expect(block.content).toBe(EMPTY_ERROR_RESULT_TEXT)
    expect(block.outcome?.data).toEqual(data)
    const [result] = await runToolCalls(
      {
        executor: {
          execute: async () =>
            withInternalOutcome(
              { content: block.content, isError: !!block.is_error },
              block.outcome,
            ),
        },
        persistence: {
          appendUser: () => "",
          appendAssistant() {},
          appendNote() {},
          appendRewind() {},
          appendToolResult(saved) {
            persistedData.push(blockOutcomeOf(saved)?.data)
          },
        },
        emit: (event) => events.push(event),
        wantsToolOutput: false,
        now: () => 0,
      },
      [tool],
      undefined,
    )
    const event = events.find((item) => item.type === "tool_result")
    expect(event).toMatchObject({ data, isError: true })
    if (event?.data && typeof event.data === "object") {
      Object.assign(event.data, { reason: "stale" })
    }
    expect(result.outcome?.data).toEqual(data)
    expect(persistedData).toEqual([data])
  })
})
