/**
 * Tests for the generic `turnAttachments` extension point on `AgentCore.run`.
 *
 * `turnAttachments: Array<{toAttachment(): ContentBlock | null}>` are the open
 * slot for plugins (e.g. `sub-agents`) to surface live per-turn state without
 * the core knowing the producer's identity. In the product (the host entry point)
 * every producer, tasks included, reaches `buildAgentCore({ turnAttachments })`
 * through the registry (`instantiateTurnAttachments`), ordered by manifest
 * `order`; {@link wireTurnAttachments} replays that path with in-test fakes.
 *
 * Core-side seam test (Wave A unit A-4): this file exercises ONLY the
 * core↔producer seam contract through in-test FAKE producers — it does
 * not import any plugin (invariant I2). The real `SubagentsAttachment`
 * (active → block; idle → omitted) is characterized in the plugin's own
 * suite (`plugins/sub-agents/lib/attachment.test.ts`).
 *
 * Invariants, mirroring the tasks producer:
 *
 *   1. Injected AFTER tasks, BEFORE the user text, in array order.
 *   2. null-returning producers contribute nothing.
 *   3. Initial seam only (called once per run).
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { ContentBlock, SendOptions, StreamedResponse } from "../client/types.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import {
  clearTurnAttachmentFactories,
  instantiateTurnAttachments,
  registerTurnAttachmentFactory,
  type TurnAttachmentProducer,
} from "./turn-attachments.ts"

const auth: AuthResult = { type: "api-key", token: "test" }

class FakeProducer {
  callCount = 0
  constructor(private value: ContentBlock | null) {}
  toAttachment(): ContentBlock | null {
    this.callCount += 1
    return this.value
  }
}

/**
 * Wire the fakes into AgentCore exactly as the host entry point does: register each
 * producer in the turn-attachment registry, instantiate it, and return the
 * `turnAttachments` dep `buildAgentCore` receives. The tasks fake takes the
 * tasks plugin's manifest key + order (`ma-tasks-plugin/manifest.json`:
 * `tasks_snapshot` order 20). Generic producers take the registry default
 * order (100), so they sort after tasks and keep their array order through the
 * registration sequence. They are registered BEFORE tasks on purpose, so the
 * tasks-first order comes from the manifest order, not call order. The
 * registry is module-level, so it is cleared on both sides.
 */
async function wireTurnAttachments(fakes: {
  tasksAttachment?: TurnAttachmentProducer
  turnAttachments?: TurnAttachmentProducer[]
}): Promise<{ turnAttachments: TurnAttachmentProducer[] }> {
  clearTurnAttachmentFactories()
  const { tasksAttachment, turnAttachments = [] } = fakes
  turnAttachments.forEach((producer, i) => {
    registerTurnAttachmentFactory(`plugin-${i}/attachment`, (ctx) => {
      expect(ctx.deliveryReceipts).toBe(true)
      return producer
    })
  })
  if (tasksAttachment) {
    registerTurnAttachmentFactory("tasks/tasks_snapshot", () => tasksAttachment, { order: 20 })
  }
  const { producers } = await instantiateTurnAttachments({ sessionId: null })
  clearTurnAttachmentFactories()
  return { turnAttachments: producers }
}

function makeTextSendFn(records: Array<Record<string, unknown>>) {
  return async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse, undefined> {
    records.push(JSON.parse(JSON.stringify({ messages: opts.messages })))
    yield "ok"
    return {
      blocks: [{ type: "text" as const, text: "ok" }],
      text: "ok",
      stopReason: "end_turn",
    } as StreamedResponse
  }
}

describe("AgentCore.run — generic turnAttachments", () => {
  for (const outcome of ["answered", "discarded"]) {
    it(`isolates a throwing producer on ${outcome}`, async () => {
      const calls: string[] = []
      const producers = ["bad", "good"].map((name) => ({
        toAttachment: () => ({ type: "text" as const, text: name }),
        onDelivery(_block: ContentBlock, result: string) {
          calls.push(`${name}:${result}`)
          if (name === "bad") throw new Error("receipt failed")
        },
      }))
      const agent = await buildTestCore({
        auth,
        model: "test",
        async *sendFn(opts) {
          if (outcome === "discarded") throw new Error("send failed")
          return yield* makeTextSendFn([])(opts)
        },
        ...(await wireTurnAttachments({ turnAttachments: producers })),
      })
      async function run() {
        const turn = agent.run("hi")
        for (;;) {
          const step = await turn.next()
          if (step.done) return step.value.text
        }
      }
      if (outcome === "discarded") {
        await expect(run()).rejects.toThrow("send failed")
        expect(agent.rollbackPendingTurn()).toBe(true)
      } else {
        expect(await run()).toBe("ok")
      }
      expect(calls).toEqual([`bad:${outcome}`, `good:${outcome}`])
    })
  }

  it("confirms a later batch even if the retained batch callback throws", async () => {
    const batches = ["batch-A", "batch-B"]
    const calls: string[] = []
    const producer = {
      toAttachment: () => ({ type: "text" as const, text: batches.shift() ?? "" }),
      onDelivery(block: ContentBlock, result: string) {
        if (block.type !== "text") return
        calls.push(`${block.text}:${result}`)
        if (block.text === "batch-A") throw new Error("receipt failed")
      },
    }
    const agent = await buildTestCore({
      auth,
      model: "test",
      async *sendFn(opts) {
        if (batches.length) throw new Error("send failed")
        expect(JSON.stringify(opts.messages).match(/batch-[AB]/g)).toEqual(["batch-A", "batch-B"])
        return yield* makeTextSendFn([])(opts)
      },
      ...(await wireTurnAttachments({ turnAttachments: [producer] })),
    })
    async function run() {
      for await (const _ of agent.run("hi")) {
        // Drain the turn.
      }
    }
    await expect(run()).rejects.toThrow("send failed")
    expect(calls).toEqual([])
    await run()
    expect(calls).toEqual(["batch-A:answered", "batch-B:answered"])
  })

  it("keeps a receipt through retry and releases it on rollback or history replacement", async () => {
    const block: ContentBlock = { type: "text", text: "pending" }
    const outcomes: string[] = []
    let pending = false
    const producer = {
      toAttachment() {
        if (pending) return null
        pending = true
        return block
      },
      onDelivery(original: ContentBlock, outcome: string) {
        expect(original).toBe(block)
        pending = false
        outcomes.push(outcome)
      },
    }
    let fail = true
    const agent = await buildTestCore({
      auth,
      model: "test",
      async *sendFn(opts) {
        if (fail) throw new Error("failed send")
        expect(JSON.stringify(opts.messages).match(/pending/g)).toHaveLength(1)
        return yield* makeTextSendFn([])(opts)
      },
      ...(await wireTurnAttachments({ turnAttachments: [producer] })),
    })
    async function run() {
      for await (const _ of agent.run("hi")) {
        // Drain the turn.
      }
    }
    await expect(run()).rejects.toThrow("failed send")
    expect(outcomes).toEqual([])
    agent.rollbackPendingTurn()
    expect(outcomes).toEqual(["discarded"])
    await expect(run()).rejects.toThrow("failed send")
    await agent.compact({ mode: "tail", keepTail: 0 })
    expect(outcomes).toEqual(["discarded", "discarded"])
    agent.replaceMessages([])
    await expect(run()).rejects.toThrow("failed send")
    fail = false
    await run()
    expect(outcomes).toEqual(["discarded", "discarded", "answered"])
  })

  it("settles a completed empty turn and confirms the next batch at the first tool call", async () => {
    const outcomes: string[] = []
    const producer = {
      toAttachment: () => ({ type: "text" as const, text: "batch" }),
      onDelivery: (_block: ContentBlock, outcome: string) => outcomes.push(outcome),
    }
    let round = 0
    const agent = await buildTestCore({
      auth,
      model: "test",
      async *sendFn(opts) {
        round++
        if (round === 1) return { blocks: [], text: "", stopReason: "end_turn" } as StreamedResponse
        if (round === 2) {
          expect(outcomes).toEqual(["answered"])
          return {
            blocks: [{ type: "tool_use", name: "missing", input: {}, id: "a" }],
            text: "",
            stopReason: "tool_use",
          } as StreamedResponse
        }
        expect(outcomes).toEqual(["answered", "answered"])
        return yield* makeTextSendFn([])(opts)
      },
      ...(await wireTurnAttachments({ turnAttachments: [producer] })),
    })
    for await (const _ of agent.run("hi")) {
      // Drain the empty response.
    }
    expect(outcomes).toEqual(["answered"])
    for await (const _ of agent.run("again")) {
      // Drain the tool round.
    }
    expect(outcomes).toEqual(["answered", "answered"])
  })

  it("injects producers after tasks, before user text, in order", async () => {
    const records: Array<Record<string, unknown>> = []
    const sendFn = makeTextSendFn(records)
    const tasks = new FakeProducer({ type: "text", text: "<ma::agent::tasks></ma::agent::tasks>" })
    const a = new FakeProducer({
      type: "text",
      text: "<ma::agent::subagents>A</ma::agent::subagents>",
    })
    const b = new FakeProducer({ type: "text", text: "<ma::agent::other>B</ma::agent::other>" })
    const agent = await buildTestCore({
      auth,
      model: "test",
      sendFn,
      ...(await wireTurnAttachments({ tasksAttachment: tasks, turnAttachments: [a, b] })),
    })

    for await (const _ of agent.run("hi")) {
      // drain
    }

    const messages = records[0]?.messages as Array<{ content: ContentBlock[] }>
    const content = messages[0]?.content ?? []
    expect(content.length).toBe(4)
    expect((content[0] as { text: string }).text).toContain("<ma::agent::tasks")
    expect((content[1] as { text: string }).text).toContain("<ma::agent::subagents>")
    expect((content[2] as { text: string }).text).toContain("<ma::agent::other>")
    expect((content[3] as { text: string }).text).toBe("hi")
  })

  it("skips null-returning producers (zero token cost when idle)", async () => {
    const records: Array<Record<string, unknown>> = []
    const sendFn = makeTextSendFn(records)
    const a = new FakeProducer(null)
    const agent = await buildTestCore({
      auth,
      model: "test",
      sendFn,
      ...(await wireTurnAttachments({ turnAttachments: [a] })),
    })

    for await (const _ of agent.run("hi")) {
      // drain
    }

    const messages = records[0]?.messages as Array<{ content: ContentBlock[] }>
    const content = messages[0]?.content ?? []
    expect(content.length).toBe(1)
    expect((content[0] as { text: string }).text).toBe("hi")
    expect(a.callCount).toBe(1) // called once at the initial seam
  })
})
