/**
 * The v2 stop table (spec section 2.1) as the oracle for `decideNext`: one
 * test per row, in the table's fixed check order.
 *
 * @module sdk/stop-policy.test
 */

import { describe, expect, it } from "bun:test"

import {
  type ClassifiedError,
  MAX_UNKNOWN_PROVIDER_CODE_RETRIES,
} from "../llm/transport/retry-policy.ts"

import {
  type AttemptResult,
  CONTINUED_NOT_RUN_REASONS,
  decideNext,
  type LoopState,
  MAX_INTERRUPTED_TURN_CONTINUATIONS,
  MAX_NOT_RUN_CONTINUATIONS,
  MAX_SCHEMA_ENFORCEMENT_RETRIES,
  MAX_TOKENS_CONTINUATION_CAP,
  type ResponseFacts,
  responseFacts,
} from "./stop-policy.ts"

const fresh: LoopState = {
  aborted: false,
  streaks: { maxTokens: 0, interrupted: 0 },
  recoveriesTried: [],
  runawayRetries: 0,
}

function response(facts: Partial<ResponseFacts>): AttemptResult {
  return {
    kind: "response",
    response: { stopReason: "end_turn", toolUseCount: 0, terminalLess: false, ...facts },
  }
}

function error(e: Omit<ClassifiedError, "error">): AttemptResult {
  return { kind: "error", error: { ...e, error: new Error(e.cause) } }
}

describe("decideNext (stop table v2)", () => {
  it("row 1: an aborted signal stops `aborted`, before any other row", () => {
    const d = decideNext({ ...fresh, aborted: true }, response({ toolUseCount: 2 }))
    expect(d.row).toBe(1)
    expect(d).toMatchObject({ kind: "stop", outcome: "aborted" })
    // Row 1 also wins over an error.
    const e = decideNext(
      { ...fresh, aborted: true },
      error({ errorClass: "permanent", cause: "x" }),
    )
    expect(e.row).toBe(1)
  })

  it("row 2: tool_use blocks run the tools and keep the max_tokens streak", () => {
    const state = { ...fresh, streaks: { maxTokens: 3, interrupted: 1 } }
    const d = decideNext(state, response({ stopReason: "tool_use", toolUseCount: 1 }))
    expect(d.row).toBe(2)
    expect(d).toMatchObject({ kind: "run_tools", salvaged: false })
    // The loop resets maxTokens after one successful tool call (row 2 effect).
    expect(d.streaks).toEqual({ maxTokens: 3, interrupted: 0 })
  })

  it("row 3: max_tokens with streak 1 to 5 continues", () => {
    const first = decideNext(fresh, response({ stopReason: "max_tokens" }))
    expect(first.row).toBe(3)
    expect(first).toMatchObject({ kind: "continue", reason: "max_tokens", attempt: 1 })
    const fifth = decideNext(
      { ...fresh, streaks: { maxTokens: MAX_TOKENS_CONTINUATION_CAP - 1, interrupted: 0 } },
      response({ stopReason: "max_tokens" }),
    )
    expect(fifth.row).toBe(3)
    expect(fifth.streaks.maxTokens).toBe(MAX_TOKENS_CONTINUATION_CAP)
  })

  it("row 4: max_tokens with streak above 5 stops `truncated` (D20)", () => {
    const d = decideNext(
      { ...fresh, streaks: { maxTokens: MAX_TOKENS_CONTINUATION_CAP, interrupted: 0 } },
      response({ stopReason: "max_tokens" }),
    )
    expect(d.row).toBe(4)
    expect(d).toMatchObject({ kind: "stop", outcome: "truncated", reason: "max_tokens" })
  })

  it("row 5: a terminal-less close after text, streak 1, continues", () => {
    const d = decideNext(fresh, response({ terminalLess: true }))
    expect(d.row).toBe(5)
    expect(d).toMatchObject({ kind: "continue", reason: "interrupted_text", attempt: 1 })
  })

  it("row 6: the same close with streak above 1 stops `truncated` (D20)", () => {
    const d = decideNext(
      { ...fresh, streaks: { maxTokens: 0, interrupted: MAX_INTERRUPTED_TURN_CONTINUATIONS } },
      response({ terminalLess: true }),
    )
    expect(d.row).toBe(6)
    expect(d).toMatchObject({ kind: "stop", outcome: "truncated", reason: "interrupted_text" })
  })

  it("row 7: a terminal-less close after a completed tool call salvages the tools", () => {
    const d = decideNext(
      fresh,
      response({ stopReason: "tool_use", toolUseCount: 1, terminalLess: true }),
    )
    expect(d.row).toBe(7)
    expect(d).toMatchObject({ kind: "run_tools", salvaged: true })
  })

  it("row 8: a terminal-less close with no completed tool call retries", () => {
    const d = decideNext(
      fresh,
      error({ errorClass: "transient", cause: "stream_closed_without_terminal" }),
    )
    expect(d.row).toBe(8)
    expect(d.kind).toBe("retry")
  })

  it("row 9: a transient error retries", () => {
    const d = decideNext(fresh, error({ errorClass: "transient", cause: "rate_limit_error" }))
    expect(d.row).toBe(9)
    expect(d.kind).toBe("retry")
  })

  it("row 10: a recoverable error runs its recovery once per round", () => {
    const e = error({ errorClass: "recoverable", recovery: "compact", cause: "recoverable" })
    const d = decideNext(fresh, e)
    expect(d.row).toBe(10)
    expect(d).toMatchObject({ kind: "recover", action: "compact" })
    // After the recovery ran, the same error is "invalid after recovery": row 11.
    const again = decideNext({ ...fresh, recoveriesTried: ["compact"] }, e)
    expect(again.row).toBe(11)
    // A quota wait may repeat: a later reset is a new wait.
    const quota = error({
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: 1,
      cause: "rate_limit_error",
    })
    expect(decideNext({ ...fresh, recoveriesTried: ["wait_for_quota"] }, quota).row).toBe(10)
  })

  it("row 11: a permanent error stops `waiting` (the run pauses, it does not end)", () => {
    const d = decideNext(fresh, error({ errorClass: "permanent", cause: "permanent" }))
    expect(d.row).toBe(11)
    expect(d).toMatchObject({ kind: "stop", outcome: "waiting" })
  })

  it("row 12: a refused tool batch stops `failed`", () => {
    const d = decideNext(fresh, { kind: "tool_batch_refused", reason: "policy" })
    expect(d.row).toBe(12)
    expect(d).toMatchObject({ kind: "stop", outcome: "failed", reason: "policy" })
  })

  it("row 13: end_turn or stop_sequence with no tool_use stops `completed`", () => {
    for (const stopReason of ["end_turn", "stop_sequence"]) {
      const d = decideNext(
        { ...fresh, streaks: { maxTokens: 2, interrupted: 0 } },
        response({ stopReason }),
      )
      expect(d.row).toBe(13)
      expect(d).toMatchObject({ kind: "stop", outcome: "completed" })
      expect(d.streaks).toEqual({ maxTokens: 0, interrupted: 0 })
    }
  })

  it("has no `capped` outcome: no row counts rounds or retries", () => {
    // A thousand transient failures in a row still decide `retry`.
    const e = error({ errorClass: "transient", cause: "overloaded_error" })
    for (let i = 0; i < 1000; i++) expect(decideNext(fresh, e).kind).toBe("retry")
  })
})

describe("decideNext: refused tool calls (todo 035, rows 14 and 15)", () => {
  const refused = response({ notRunReason: "undeclared_parameter" })
  const used = { maxTokens: 0, interrupted: 0, notRun: MAX_NOT_RUN_CONTINUATIONS }

  it("the maximum is 1 and the list has one reason", () => {
    expect(MAX_NOT_RUN_CONTINUATIONS).toBe(1)
    expect([...CONTINUED_NOT_RUN_REASONS]).toEqual(["undeclared_parameter"])
  })

  it("row 14: the first one in the turn continues and is counted", () => {
    const d = decideNext(fresh, refused)
    expect(d).toMatchObject({
      row: 14,
      kind: "continue",
      reason: "tool_calls_not_run",
      attempt: 1,
      notRunReason: "undeclared_parameter",
    })
    expect(d.streaks).toEqual({ maxTokens: 0, interrupted: 0, notRun: 1 })
  })

  it("row 15: the next one in the turn stops `completed`", () => {
    const d = decideNext({ ...fresh, streaks: used }, refused)
    expect(d).toMatchObject({ row: 15, kind: "stop", outcome: "completed", attempts: 1 })
    expect(d.streaks).toEqual(used)
  })

  it("row 13: each other reason ends the turn, as before", () => {
    for (const notRunReason of [
      "text_behind_call",
      "cut_off_in_thinking",
      "left_in_reasoning",
      "unreadable_arguments",
      "",
    ]) {
      expect(decideNext(fresh, response({ notRunReason })).row).toBe(13)
    }
  })

  it("a reply that also has a good call runs it (row 2)", () => {
    for (const stopReason of ["tool_use", "end_turn"]) {
      const facts = { stopReason, toolUseCount: 1, notRunReason: "undeclared_parameter" }
      expect(decideNext(fresh, response(facts)).row).toBe(2)
    }
  })

  it("only a normal end continues: other ends keep their row", () => {
    const row = (facts: Partial<ResponseFacts>) =>
      decideNext(fresh, response({ ...facts, notRunReason: "undeclared_parameter" })).row
    expect(row({ stopReason: "max_tokens" })).toBe(3)
    expect(row({ terminalLess: true })).toBe(5)
    for (const stopReason of ["stop_sequence", "refusal", "error", null]) {
      expect(row({ stopReason })).toBe(13)
    }
    expect(decideNext({ ...fresh, aborted: true }, refused).row).toBe(1)
  })

  it("no row sets the count back", () => {
    for (const facts of [
      { stopReason: "tool_use", toolUseCount: 1 },
      { stopReason: "tool_use", toolUseCount: 1, terminalLess: true },
      { stopReason: "max_tokens" },
      { terminalLess: true },
      {},
    ]) {
      expect(decideNext({ ...fresh, streaks: used }, response(facts)).streaks.notRun).toBe(1)
    }
  })

  it("responseFacts reads the reason only from the tool_calls_not_run details", () => {
    const facts = (stopDetails: { type: string; message?: string } | null) =>
      responseFacts({ stopReason: "end_turn", stopDetails }, 0)
    const plain = { stopReason: "end_turn", toolUseCount: 0, terminalLess: false }
    expect(facts({ type: "tool_calls_not_run", message: "x" })).toEqual({
      ...plain,
      notRunReason: "x",
    })
    expect(facts({ type: "tool_calls_not_run" })).toEqual(plain)
    expect(facts({ type: "other", message: "undeclared_parameter" })).toEqual(plain)
    expect(facts(null)).toEqual(plain)
    expect(facts({ type: "stream_closed_without_terminal" }).terminalLess).toBe(true)
  })
})

describe("decideNext: tool_args_runaway (D4, one retry)", () => {
  const runaway = error({ errorClass: "transient", cause: "tool_args_runaway" })

  it("the first runaway retries (row 9)", () => {
    const d = decideNext(fresh, runaway)
    expect(d.row).toBe(9)
    expect(d.kind).toBe("retry")
  })

  it("a second runaway in the round stops `waiting` (row 11)", () => {
    const d = decideNext({ ...fresh, runawayRetries: 1 }, runaway)
    expect(d.row).toBe(11)
    expect(d).toMatchObject({ kind: "stop", outcome: "waiting" })
  })

  it("output_runaway has the same bound, with the same count", () => {
    const output = error({ errorClass: "transient", cause: "output_runaway" })
    expect(decideNext(fresh, output)).toMatchObject({ row: 9, kind: "retry" })
    expect(decideNext({ ...fresh, runawayRetries: 1 }, output)).toMatchObject({
      row: 11,
      outcome: "waiting",
    })
  })

  it("the runaway count does not stop other transient errors", () => {
    const other = error({ errorClass: "transient", cause: "overloaded_error" })
    expect(decideNext({ ...fresh, runawayRetries: 3 }, other).kind).toBe("retry")
  })
})

describe("decideNext: schema_enforcement_failed (bounded retry)", () => {
  const failed = error({ errorClass: "transient", cause: "schema_enforcement_failed" })

  it("the bound is 2 retries in a round", () => {
    expect(MAX_SCHEMA_ENFORCEMENT_RETRIES).toBe(2)
  })

  it("the first and the second failure retry (row 9)", () => {
    for (const schemaRetries of [0, 1]) {
      const d = decideNext({ ...fresh, schemaRetries }, failed)
      expect(d.row).toBe(9)
      expect(d.kind).toBe("retry")
    }
  })

  it("the third failure in the round stops `waiting` (row 11)", () => {
    const d = decideNext({ ...fresh, schemaRetries: 2 }, failed)
    expect(d.row).toBe(11)
    expect(d).toMatchObject({ kind: "stop", outcome: "waiting" })
  })

  it("the schema count does not stop other transient errors", () => {
    const other = error({ errorClass: "transient", cause: "overloaded_error" })
    expect(decideNext({ ...fresh, schemaRetries: 5 }, other).kind).toBe("retry")
  })
})

describe("decideNext: unknown provider code (todo 004, bounded retry)", () => {
  const unknown = error({
    errorClass: "transient",
    cause: "stream_closed_without_terminal",
    unknownProviderCode: "content_policy_violation",
  })

  it("the bound is 3 retries in a round", () => {
    expect(MAX_UNKNOWN_PROVIDER_CODE_RETRIES).toBe(3)
  })

  it("the first three failures retry (rows 8 and 9)", () => {
    for (const unknownCodeRetries of [0, 1, 2]) {
      const d = decideNext({ ...fresh, unknownCodeRetries }, unknown)
      expect(d.kind).toBe("retry")
    }
  })

  it("the fourth failure in the round stops `waiting` (row 11)", () => {
    const d = decideNext({ ...fresh, unknownCodeRetries: 3 }, unknown)
    expect(d.row).toBe(11)
    expect(d).toMatchObject({ kind: "stop", outcome: "waiting" })
  })

  it("the count does not stop a known transient error (overloaded, stream_idle)", () => {
    for (const cause of ["overloaded_error", "stream_idle", "rate_limit_error"]) {
      const known = error({ errorClass: "transient", cause })
      expect(decideNext({ ...fresh, unknownCodeRetries: 100 }, known).kind).toBe("retry")
    }
  })
})
