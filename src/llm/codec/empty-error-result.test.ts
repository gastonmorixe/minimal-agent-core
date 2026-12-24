/**
 * An error `tool_result` always has text. Anthropic answers 400 to an empty one
 * ("content cannot be empty if `is_error` is true"), and the saved record then
 * blocks each later turn and each resume (session `df5c97ab`, 2026-12-24).
 */
import { describe, expect, test } from "bun:test"

import { executeToolRound, type ToolRoundContext } from "../../loops/tool-round.ts"
import type { PluginLoader } from "../../plugins/loader.ts"
import { NOOP_LIFECYCLE } from "../../sdk/lifecycle.ts"
import { foldRecordsForModel, repairMessages } from "../../session/session-restore.ts"
import type { SessionRecord } from "../../session/session-store.ts"
import { ToolFeedbackTracker } from "../../tools/feedback-tracker.ts"
import type { Message, ToolResultBlock } from "../messages.ts"
import type { SendOptions } from "../transport/types.ts"

import { sendOptionsToCanonical } from "./request-codec.ts"

/** The canonical messages of a request, through the request codec. */
function canonical(messages: Message[]) {
  return sendOptionsToCanonical({ model: "m", messages } as SendOptions).messages
}

/** The canonical content of one tool result, through the request codec. */
function sent(content: ToolResultBlock["content"], isError?: boolean): unknown {
  const block: ToolResultBlock = {
    type: "tool_result",
    tool_use_id: "tu_1",
    content,
    ...(isError === undefined ? {} : { is_error: isError }),
  }
  const out = canonical([{ role: "user", content: [block] }])[0]?.content[0]
  return out?.type === "tool_result" ? out.content : undefined
}

const FALLBACK = [{ type: "text" as const, text: "error" }]

describe("request codec: an error tool_result is never empty", () => {
  test("empty string, blank string, no blocks, only empty text blocks", () => {
    expect(sent("", true)).toEqual(FALLBACK)
    expect(sent(" \n\t", true)).toEqual(FALLBACK)
    expect(sent([], true)).toEqual(FALLBACK)
    expect(sent([{ type: "text", text: "" }], true)).toEqual(FALLBACK)
  })

  test("a result with content, or with no error, does not change", () => {
    expect(sent("boom", true)).toEqual([{ type: "text", text: "boom" }])
    expect(sent("", false)).toEqual([{ type: "text", text: "" }])
    expect(sent("")).toEqual([{ type: "text", text: "" }])
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "AA==" },
    }
    expect(sent([image], true)).toEqual([
      { type: "image", source: { kind: "base64", mediaType: "image/png", data: "AA==" } },
    ])
  })
})

test("resume: a saved session with an empty error result sends text", () => {
  const ts = "2026-12-24T21:07:10.520Z"
  const records = [
    { kind: "user", ts, content: [{ type: "text", text: "go" }] },
    {
      kind: "assistant",
      ts,
      content: [{ type: "tool_use", id: "tu_1", name: "Fetch", input: {} }],
    },
    {
      kind: "tool_result",
      ts,
      tool_use_id: "tu_1",
      content: "",
      isError: true,
      outcome: { v: 1, bodyEnd: 0, annotations: [] },
    },
    { kind: "user", ts, content: [{ type: "text", text: "continue" }] },
  ] as unknown as SessionRecord[]
  const messages = repairMessages(foldRecordsForModel(records))
  const blocks = canonical(messages).flatMap((m) => m.content)
  const result = blocks.find((b) => b.type === "tool_result")
  expect(result?.type === "tool_result" ? result.content : undefined).toEqual(FALLBACK)
})

describe("tool round: the live error result is never empty", () => {
  const ctx = (result: unknown): ToolRoundContext => ({
    loader: {
      hasTool: (name: string) => name === "Shot",
      dispatch: async () => result,
    } as unknown as PluginLoader,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store: null,
    lifecycle: NOOP_LIFECYCLE,
  })
  const tool = { type: "tool_use" as const, id: "tu_1", name: "Shot", input: {} }

  test("a plugin error with no text gets the fallback", async () => {
    const out = await executeToolRound(
      tool,
      ctx({ kind: "tool_result", content: "", is_error: true }),
    )
    expect(out.is_error).toBe(true)
    expect(out.content).toBe("error")
  })

  test("a plugin success with no text stays empty", async () => {
    const out = await executeToolRound(tool, ctx({ kind: "tool_result", content: "" }))
    expect(out.content).toBe("")
  })
})
