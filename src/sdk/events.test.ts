import { describe, expect, test } from "bun:test"

import { type AgentEvent, type EventSink, JsonlEventSink, serializeEvent } from "./events.ts"

describe("serializeEvent", () => {
  test("emits compact JSON plus a single trailing newline", () => {
    const e: AgentEvent = { type: "turn_started", turn: 0 }
    const line = serializeEvent(e)
    expect(line).toBe('{"type":"turn_started","turn":0}\n')
    expect(line.endsWith("\n")).toBe(true)
    // exactly one newline (the terminator), none embedded
    expect(line.split("\n")).toHaveLength(2)
  })

  test("round-trips through JSON.parse after stripping the newline", () => {
    const e: AgentEvent = {
      type: "turn_completed",
      turn: 3,
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5 },
    }
    const parsed = JSON.parse(serializeEvent(e).trimEnd())
    expect(parsed).toEqual(e)
  })

  test("serializes a text_delta to one compact JSONL line", () => {
    const e: AgentEvent = { type: "text_delta", id: "1:0", text: "hel" }
    const line = serializeEvent(e)
    expect(line).toBe('{"type":"text_delta","id":"1:0","text":"hel"}\n')
    expect(JSON.parse(line.trimEnd())).toEqual(e)
  })

  test("serializes a thinking_delta to one compact JSONL line", () => {
    const e: AgentEvent = { type: "thinking_delta", id: "1:0", text: "reason" }
    const line = serializeEvent(e)
    expect(line).toBe('{"type":"thinking_delta","id":"1:0","text":"reason"}\n')
    expect(JSON.parse(line.trimEnd())).toEqual(e)
  })

  test("text_delta chunks sharing an id concatenate to the streamed text", () => {
    const deltas: AgentEvent[] = [
      { type: "text_delta", id: "1:0", text: "he" },
      { type: "text_delta", id: "1:0", text: "ll" },
      { type: "text_delta", id: "1:0", text: "o" },
    ]
    const joined = deltas.map((d) => (d.type === "text_delta" ? d.text : "")).join("")
    expect(joined).toBe("hello")
  })

  test("preserves a null stopReason", () => {
    const e: AgentEvent = {
      type: "turn_completed",
      turn: 1,
      stopReason: null,
      usage: { inputTokens: 1, outputTokens: 2 },
    }
    const parsed = JSON.parse(serializeEvent(e).trimEnd())
    expect(parsed.stopReason).toBeNull()
  })

  test("concatenated lines form a valid JSONL stream", () => {
    const events: AgentEvent[] = [
      { type: "turn_started", turn: 0 },
      { type: "item_started", itemType: "tool_use", id: "tool_1" },
      { type: "tool_result", id: "tool_1", name: "Bash", isError: false },
      { type: "item_completed", itemType: "tool_use", id: "tool_1", text: "Bash" },
      {
        type: "turn_completed",
        turn: 0,
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    ]
    const stream = events.map(serializeEvent).join("")
    const lines = stream.split("\n").filter((l) => l.length > 0)
    expect(lines).toHaveLength(events.length)
    const reparsed = lines.map((l) => JSON.parse(l))
    expect(reparsed).toEqual(events)
  })

  test("omits undefined optional fields from the encoding", () => {
    const e: AgentEvent = { type: "item_completed", itemType: "text", id: "0" }
    const line = serializeEvent(e)
    // the optional `text` field is absent, not serialized as null
    expect(line).not.toContain('"text":')
    const parsed = JSON.parse(line.trimEnd())
    expect(Object.hasOwn(parsed, "text")).toBe(false)
    expect(parsed).toEqual(e)
  })
})

describe("JsonlEventSink", () => {
  test("writes one serialized line per emitted event", () => {
    const written: string[] = []
    const sink: EventSink = new JsonlEventSink((line) => written.push(line))

    sink.emit({ type: "turn_started", turn: 0 })
    sink.emit({ type: "error", message: "boom" })

    expect(written).toEqual([
      '{"type":"turn_started","turn":0}\n',
      '{"type":"error","message":"boom"}\n',
    ])
  })

  test("each write is exactly one JSONL record", () => {
    const written: string[] = []
    const sink = new JsonlEventSink((line) => written.push(line))
    sink.emit({ type: "item_completed", itemType: "thinking", id: "t0", text: "hmm" })
    expect(written).toHaveLength(1)
    expect(written[0]).toBe(
      '{"type":"item_completed","itemType":"thinking","id":"t0","text":"hmm"}\n',
    )
  })
})

describe("AgentEvent exhaustiveness", () => {
  // A consumer that narrows on `type` should hit every variant; this also
  // pins the variant tags so renaming one is a compile break here.
  function tag(e: AgentEvent): string {
    switch (e.type) {
      case "turn_started":
        return e.type
      case "item_started":
        return e.type
      case "item_completed":
        return e.type
      case "text_delta":
        return e.type
      case "thinking_delta":
        return e.type
      case "retry-boundary":
        return e.type
      case "block_started":
        return e.type
      case "block_stopped":
        return e.type
      case "tool_result":
        return e.type
      case "turn_completed":
        return e.type
      case "notice":
        return e.type
      case "error":
        return e.type
      case "status":
        return e.type
      case "ask_user":
        return e.type
      case "user_message":
        return e.type
      case "tool_call":
        return e.type
      case "tool_output":
        return e.type
      case "quota":
        return e.type
      case "run_finished":
        return e.type
      case "tool_call_promoted":
        return e.type
      case "job_settled":
        return e.type
      case "job_pending":
        return e.type
      case "job_delivered":
        return e.type
      case "job_hold":
        return e.type
      case "job_wait":
        return e.type
      default: {
        const _never: never = e
        return _never
      }
    }
  }

  test("every variant narrows to its own tag", () => {
    const samples: AgentEvent[] = [
      { type: "turn_started", turn: 0 },
      { type: "item_started", itemType: "text", id: "0" },
      { type: "item_completed", itemType: "text", id: "0", text: "hi" },
      { type: "text_delta", id: "0", text: "h" },
      { type: "thinking_delta", id: "t0", text: "hm" },
      { type: "retry-boundary", id: "1:text", attempt: 2 },
      { type: "block_started", itemType: "thinking", id: "1:thinking" },
      { type: "block_stopped", itemType: "text", id: "1:text" },
      { type: "tool_result", id: "t1", name: "Read", isError: true },
      {
        type: "turn_completed",
        turn: 0,
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      {
        type: "notice",
        notice: { kind: "refusal", severity: "error", category: null, message: null },
      },
      { type: "error", message: "x" },
      { type: "status", phase: "retrying", attempt: 2, nextDelayMs: 100, cause: "network_error" },
      {
        type: "ask_user",
        askId: "ask:0",
        code: "x.issue",
        title: "Pick one",
        detail: "detail",
        options: [{ id: "a", label: "A" }],
      },
      { type: "user_message", text: "hello" },
      { type: "tool_call", callId: "c1", toolName: "Read", input: {}, inputSummary: "{}" },
      {
        type: "tool_output",
        callId: "c1",
        toolName: "Read",
        text: "ok",
        truncated: false,
        totalBytes: 2,
      },
      { type: "quota", provider: "test-provider", used: 1, limit: 10 },
      { type: "run_finished", outcome: "completed" },
      { type: "tool_call_promoted", id: "c1", tool: "Grep", jobId: "j1", trigger: "user" },
      {
        type: "job_settled",
        jobId: "j1",
        callId: "c1",
        tool: "Grep",
        title: "Grep x",
        status: "done",
        durationMs: 5,
      },
      { type: "job_pending", jobIds: ["j1"] },
      {
        type: "job_delivered",
        items: [
          {
            jobId: "j1",
            tool: "Grep",
            title: "Grep x",
            status: "done",
            durationMs: 5,
            text: "t",
            fitted: false,
          },
        ],
      },
      { type: "job_hold", held: 0 },
      { type: "job_wait", running: ["j1"], waitedMs: 0, ts: 1 },
    ]
    for (const s of samples) expect(tag(s)).toBe(s.type)
  })
})
