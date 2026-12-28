/**
 * `RunContext.turnSignal`: the signal of the whole turn reaches the provider,
 * and it aborts while a tool runs. The signal of the attempt does not: the
 * watchdog lets go of the turn signal when the attempt ends.
 *
 * The hosts give their signal to `Session.run` or call `Session.abort`, so
 * these tests cover the SDK use with no CLI.
 *
 * @module llm/transport/canonical-send.turn-signal.test
 */

import { beforeAll, describe, expect, it } from "bun:test"

import type { AuthResult } from "../../auth/auth.ts"
import { createRuntime } from "../../runtime/runtime.ts"
import type { Session } from "../../runtime/session.ts"
import type { CanonicalEvent } from "../canonical-events.ts"
import type { RunContext } from "../provider.ts"
import { registerTestProvider } from "../test-fixtures.ts"

import { canonicalAttemptFn } from "./canonical-send.ts"

const seen: { ctx: RunContext; attempt: AbortSignal | undefined }[] = []
const usage = { inputTokens: 1, outputTokens: 1 }

/** One call of the tool `Wait`. */
const TOOL_REPLY: CanonicalEvent[] = [
  { type: "message_start", messageId: "m1", modelId: "ts-model", initialUsage: usage },
  { type: "tool_use_start", index: 0, id: "a", name: "Wait" },
  { type: "tool_use_stop", index: 0, input: {} },
  { type: "message_delta", stopReason: "tool_use", usage },
  { type: "message_stop" },
]

beforeAll(() => {
  const { adapter } = registerTestProvider({ id: "ts-prov", models: [{ id: "ts-model" }] })
  adapter.run = async function* (req, _model, ctx) {
    seen.push({ ctx, attempt: req.signal })
    yield* TOOL_REPLY
  }
})

const auth: AuthResult = { type: "provider", auth: { kind: "api-key", key: "k" } }

/** Run one turn and call `stop` while its tool runs. */
async function abortDuringTool(stop: (session: Session) => void, signal?: AbortSignal) {
  seen.length = 0
  let before: boolean | undefined
  const runtime = createRuntime()
  const session: Session = runtime.openSession({
    auth,
    model: "ts-model",
    providerId: "ts-prov",
    toolRegistry: {
      list: () => [{ name: "Wait", description: "", input_schema: { type: "object" } }],
    },
    toolExecutor: {
      execute: async () => {
        before = seen[0]?.ctx.turnSignal?.aborted
        stop(session)
        return { content: "stopped", isError: true }
      },
    },
  })
  const run = session.run("go", signal ? { signal } : {})
  await run.result.catch(() => undefined)
  runtime.close()
  expect(seen).toHaveLength(1)
  return { before, after: seen[0]?.ctx.turnSignal?.aborted, attempt: seen[0]?.attempt?.aborted }
}

describe("RunContext.turnSignal", () => {
  it("aborts when session.abort() comes while a tool runs, and the attempt signal does not", async () => {
    const got = await abortDuringTool((session) => session.abort("stop"))
    expect(got).toEqual({ before: false, after: true, attempt: false })
  })

  it("aborts when the signal of the caller aborts while a tool runs", async () => {
    const caller = new AbortController()
    const got = await abortDuringTool(() => caller.abort(), caller.signal)
    expect(got).toEqual({ before: false, after: true, attempt: false })
  })

  it("is absent when the send has no signal", async () => {
    seen.length = 0
    const gen = canonicalAttemptFn({
      auth,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      model: "ts-model",
      selectedProviderId: "ts-prov",
      stream: true,
    })
    while (!(await gen.next()).done) {
      // drain
    }
    expect("turnSignal" in (seen[0]?.ctx ?? {})).toBe(false)
  })
})
