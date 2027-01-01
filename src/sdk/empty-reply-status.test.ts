/**
 * The retry of an empty reply: the status names the cause with a fixed code, the
 * wait has a minimum, and no other retry changes.
 *
 * @module sdk/empty-reply-status.test
 */

import { describe, expect, it } from "bun:test"

import type { StreamedResponse } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentEvent, StatusFields } from "./events.ts"

const END: StreamedResponse = {
  blocks: [{ type: "text", text: "end" }],
  text: "end",
  stopReason: "end_turn",
  stopDetails: null,
}

/** The error of a closed stream, with the marks that a provider codec sets. */
function closed(content: "nothing" | "no_answer"): Error {
  const marks =
    content === "nothing"
      ? { retryDetail: "empty_reply", hint: "Check the URL." }
      : { code: content, unknownProviderCode: content, hint: "Try again." }
  return Object.assign(new Error("cut"), {
    streamErrorType: "stream_closed_without_terminal",
    ...marks,
  })
}

/** One turn: the requests fail with `errors` in order, then a good reply comes. */
async function turn(errors: Error[], random = 0) {
  const events: AgentEvent[] = []
  let now = 1_000_000
  let requests = 0
  const core = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    sendFn: async function* () {
      const error = errors[requests++]
      if (error) throw error
      yield END.text
      return END
    },
    eventSink: { emit: (e) => events.push(e) },
    retry: {
      clock: { now: () => now, sleep: async (ms) => void (now += ms) },
      random: () => random,
    },
  })
  const gen = core.run("go")
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  const waits = events.filter(
    (e): e is Extract<AgentEvent, { type: "status" }> =>
      e.type === "status" && e.phase === "retrying",
  )
  return { outcome: step.value.outcome, requests, waits }
}

const list = (n: number, make: () => Error) => Array.from({ length: n }, make)

describe("the retry of an empty reply", () => {
  it("each status has the detail, and the cause code does not change", async () => {
    const r = await turn(list(12, () => closed("nothing")))
    expect([r.outcome, r.requests]).toEqual(["completed", 13])
    const starts = r.waits.filter((w) => !w.heartbeat)
    expect(starts).toHaveLength(12)
    for (const [i, wait] of starts.entries()) {
      const cause = "stream_closed_without_terminal"
      expect(wait).toMatchObject({ attempt: i + 2, cause, detail: "empty_reply" })
    }
  })

  it("no wait is shorter than 2 s, also with no jitter, and it grows to 60 s", async () => {
    const low = await turn(list(12, () => closed("nothing")))
    for (const w of low.waits) if (!w.heartbeat) expect(w.nextDelayMs).toBeGreaterThanOrEqual(2000)
    const high = await turn(
      list(12, () => closed("nothing")),
      0.999,
    )
    const delays = high.waits.flatMap((w) => (w.heartbeat ? [] : [w.nextDelayMs ?? 0]))
    expect(delays).toEqual(delays.toSorted((a, b) => a - b))
    expect(delays[0]).toBe(2000)
    expect(delays.at(-1)).toBeGreaterThan(59_000)
    expect(delays.at(-1)).toBeLessThanOrEqual(60_000)
  })

  it("a heartbeat of a long wait has the detail too", async () => {
    const r = await turn(
      list(12, () => closed("nothing")),
      0.999,
    )
    const beats = r.waits.filter((w) => w.heartbeat)
    expect(beats.length).toBeGreaterThan(0)
    for (const beat of beats) expect(beat.detail).toBe("empty_reply")
  })
})

describe("the retry of a reply that closed with no answer, with no retry limit", () => {
  for (const code of ["no_answer", "unfinished_tool_call"]) {
    it(`${code}: the wait grows from 2 s to 60 s and does not start again`, async () => {
      // No `unknownProviderCode`: the loop has no limit for this error.
      const cut = () =>
        Object.assign(new Error("cut"), { streamErrorType: "stream_closed_without_terminal", code })
      const r = await turn(list(8, cut))
      expect([r.outcome, r.requests]).toEqual(["completed", 9])
      const delays = r.waits.flatMap((w) => (w.heartbeat ? [] : [w.nextDelayMs]))
      expect(delays).toEqual([2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000])
    })
  }
})

describe("control: no other retry has the detail", () => {
  it("an answer with no text, a connection fault, and an error with a hint", async () => {
    const other = (tag: string) =>
      Object.assign(new Error("x"), { streamErrorType: tag, hint: "Log in again." })
    for (const error of [closed("no_answer"), other("network_error"), other("api_error")]) {
      const r = await turn([error])
      const cause = (error as { streamErrorType?: string }).streamErrorType
      const expected: Array<Partial<StatusFields>> = [{ phase: "retrying", attempt: 2, cause }]
      expect(r.waits).toMatchObject(expected)
      expect(Object.keys(r.waits[0] ?? {}).toSorted()).toEqual(
        ["attempt", "cause", "nextDelayMs", "phase", "type"].toSorted(),
      )
    }
  })

  it("a text of the server in the mark is not shown", async () => {
    const error = Object.assign(closed("no_answer"), { retryDetail: "text of the server" })
    expect((await turn([error])).waits[0]).not.toHaveProperty("detail")
  })
})
