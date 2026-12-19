/**
 * The privacy pass of the live fork (fork API contract section 2, phase 5d):
 * the fork emits `message.willSend` with the full request before it sends.
 *
 * 1. A halt or a throw gives `privacy-blocked` with nothing sent.
 * 2. A change to a byte of the frozen prefix gives `prefix-changed`.
 * 3. An idempotent prefix redactor and a tail edit send.
 * 4. A port with no `beforeSend` sends as before.
 *
 * @module sdk/live-fork.privacy.test
 */

import { describe, expect, it } from "bun:test"

import type { LlmForkRequest } from "@minimal-agent/core/plugin-api/types/host-capabilities"

import type { Message } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"

import { allowDecision, denyDecision, type LifecyclePort, type SendSnapshot } from "./lifecycle.ts"
import { liveForkPortOf } from "./live-fork.ts"
import { LiveSnapshotHolder, withLiveSnapshot } from "./live-snapshot.ts"

const REQ: LlmForkRequest = {
  instruction: "Summarize the session.",
  purpose: "summary",
  tail: "prefix",
  minPrefixTokens: 0,
}

const HISTORY: Message[] = [
  { role: "user", content: [{ type: "text", text: "secret question" }] },
  { role: "assistant", content: [{ type: "text", text: "an answer" }] },
  { role: "user", content: [{ type: "text", text: "go on" }] },
]

const RESPONSE: StreamedResponse = {
  blocks: [{ type: "text", text: "ok" }],
  text: "ok",
  stopReason: "end_turn",
  usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
}

/** A holder with one committed live send, and the fake transport under it. */
async function setup(lifecycle: LifecyclePort | undefined) {
  const sent: SendOptions[] = []
  const holder = new LiveSnapshotHolder()
  const live = withLiveSnapshot(async function* (opts: SendOptions) {
    sent.push(opts)
    yield RESPONSE.text
    return RESPONSE
  }, holder)
  const gen = live({
    messages: structuredClone(HISTORY),
    system: [
      { type: "text", text: "You are a test." },
      { type: "text", text: "Second block.", cache_control: { type: "ephemeral" } },
    ],
    tools: [{ name: "Read", description: "read", input_schema: { type: "object" } }],
    maxTokens: 1000,
    model: "privacy-test-model",
    auth: { type: "api-key", token: "t" },
  } as SendOptions)
  while (!(await gen.next()).done) {
    // drain
  }
  sent.length = 0
  const port = liveForkPortOf(holder, () => lifecycle)()
  return { sent, port }
}

const textOf = (m: Message | undefined): string =>
  m && typeof m.content !== "string" && m.content[0]?.type === "text" ? m.content[0].text : ""

const port = (
  beforeSend: (s: SendSnapshot) => ReturnType<NonNullable<LifecyclePort["beforeSend"]>>,
) => ({ beforeSend }) as LifecyclePort

/**
 * A class port whose `beforeSend` reads `this`, like the real
 * `LifecyclePortAdapter` (it calls `this.emitChain`). An object-literal fake
 * hides a detached-method bug, so this one keeps state on the instance.
 */
class ThisBoundPort implements LifecyclePort {
  calls = 0
  async beforeSend(s: SendSnapshot) {
    this.calls += 1
    return allowDecision(s)
  }
}

describe("live fork privacy pass (phase 5d)", () => {
  it("calls beforeSend with its own port as this, like the real adapter", async () => {
    const lifecycle = new ThisBoundPort()
    const { sent, port: fork } = await setup(lifecycle)
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("ok")
    expect(lifecycle.calls).toBe(1)
    expect(sent.length).toBe(1)
  })

  it("tags the willSend payload as a fork with its purpose", async () => {
    const seen: SendSnapshot[] = []
    const { port: fork } = await setup(
      port(async (s) => {
        seen.push(s)
        return allowDecision(s)
      }),
    )
    await fork.forkLive(REQ)
    expect(seen[0]?.fork).toEqual({ purpose: REQ.purpose })
  })

  it("a halt gives privacy-blocked and sends nothing", async () => {
    const { sent, port: fork } = await setup(port(async () => denyDecision("no fork")))
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("privacy-blocked")
    expect(result.detail).toContain("no fork")
    expect(sent.length).toBe(0)
  })

  it("a prefix edit gives prefix-changed and sends nothing", async () => {
    const { sent, port: fork } = await setup(
      port(async (s) => {
        const messages = structuredClone(s.messages)
        messages[0] = { role: "user", content: [{ type: "text", text: "[redacted]" }] }
        return allowDecision({ ...s, messages })
      }),
    )
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("prefix-changed")
    expect(sent.length).toBe(0)
  })

  it("a system edit gives prefix-changed and sends nothing", async () => {
    const { sent, port: fork } = await setup(
      port(async (s) => allowDecision({ ...s, system: "another system" })),
    )
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("prefix-changed")
    expect(sent.length).toBe(0)
  })

  it("an idempotent prefix redactor sends, and sees the full request", async () => {
    const seen: SendSnapshot[] = []
    const { sent, port: fork } = await setup(
      port(async (s) => {
        seen.push(s)
        return allowDecision({ ...s, messages: structuredClone(s.messages) })
      }),
    )
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("ok")
    expect(seen.length).toBe(1)
    expect(seen[0]?.messages.length).toBe(HISTORY.length + 1)
    expect(textOf(seen[0]?.messages.at(-1))).toBe(REQ.instruction)
    expect(seen[0]?.request?.tools?.length).toBe(1)
    expect(sent.length).toBe(1)
  })

  it("a tail edit sends the edited tail", async () => {
    const { sent, port: fork } = await setup(
      port(async (s) => {
        const messages = [...s.messages]
        messages[messages.length - 1] = {
          role: "user",
          content: [{ type: "text", text: "Summarize [redacted]." }],
        }
        return allowDecision({ ...s, messages })
      }),
    )
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("ok")
    expect(sent.length).toBe(1)
    expect(textOf(sent[0]?.messages.at(-1))).toBe("Summarize [redacted].")
    expect(sent[0]?.messages.slice(0, HISTORY.length)).toEqual(HISTORY)
  })

  it("a port with no beforeSend sends the request unchanged", async () => {
    const { sent, port: fork } = await setup({} as LifecyclePort)
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("ok")
    expect(sent.length).toBe(1)
    expect(sent[0]?.messages.slice(0, HISTORY.length)).toEqual(HISTORY)
    expect(textOf(sent[0]?.messages.at(-1))).toBe(REQ.instruction)
  })

  it("an abort during the pass gives aborted, sends nothing and frees the port", async () => {
    let calls = 0
    const { sent, port: fork } = await setup(
      port(async (s) => {
        calls++
        // The first pass never ends. The second one allows.
        if (calls === 1) await new Promise<never>(() => {})
        return allowDecision(s)
      }),
    )
    const ctrl = new AbortController()
    const pending = fork.forkLive({ ...REQ, signal: ctrl.signal })
    ctrl.abort()
    expect((await pending).kind).toBe("aborted")
    expect(sent.length).toBe(0)
    expect((await fork.forkLive(REQ)).kind).toBe("ok")
    expect(sent.length).toBe(1)
  })

  it("a throw in the listener path gives privacy-blocked and sends nothing", async () => {
    const { sent, port: fork } = await setup(
      port(async () => {
        throw new Error("redactor broke")
      }),
    )
    const result = await fork.forkLive(REQ)
    expect(result.kind).toBe("privacy-blocked")
    expect(result.detail).toContain("redactor broke")
    expect(sent.length).toBe(0)
  })
})
