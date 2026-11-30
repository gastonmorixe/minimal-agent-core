/**
 * The compact job (spec 06, tests 1 to 5 and 7): a compaction is an
 * exclusive job per agent. Only `abortCompact()` (user intent) aborts it.
 * The turn signal, a caller signal (the command timer), and a throwing
 * `compact.willRun` hook do not. A second compact waits for the first. A
 * compact never overlaps a turn step.
 *
 * @module sdk/compact-job.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { CanonicalEvent } from "../llm/canonical-events.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, sseBodyFromEvents } from "../llm/test-fixtures.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import {
  NetworkClient,
  type NetworkRequest,
  NetworkResponse,
  type NetworkTransport,
} from "../network/index.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { AgentCore, type TurnResult } from "./agent-core.ts"
import { CompactJob } from "./compact-job.ts"
import type { PendingCompact } from "./host-ports.ts"
import { denyDecision, type LifecyclePort, NOOP_LIFECYCLE } from "./lifecycle.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const PROV = "job-prov"
const MODEL = "job-model"

const done: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function history(): Message[] {
  const out: Message[] = []
  for (let i = 0; i < 6; i++) {
    out.push({ role: "user", content: `u${i}` })
    out.push({ role: "assistant", content: `a${i}` })
  }
  return out
}

function summaryResponse(text: string): NetworkResponse {
  const events: CanonicalEvent[] = [
    {
      type: "message_start",
      messageId: "msg_job",
      modelId: MODEL,
      initialUsage: { inputTokens: 1, outputTokens: 0 },
    },
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    { type: "message_stop" },
  ]
  return new NetworkResponse({
    status: 200,
    headers: { "content-type": "text/event-stream", "request-id": "req_job" },
    transport: { id: "fake", protocol: "h2" },
    body: sseBodyFromEvents(events),
  })
}

interface CoreOpts {
  /** The summary transport (local mode). */
  summary?: (req: NetworkRequest) => Promise<NetworkResponse>
  sendFn?: TransportFn
  lifecycle?: LifecyclePort
  pending?: PendingCompact
}

function core(opts: CoreOpts = {}) {
  let queued: PendingCompact | null = opts.pending ?? null
  const warnings: string[] = []
  const transport: NetworkTransport = {
    id: "fake",
    request: opts.summary ?? (async () => summaryResponse("SUMMARY-OK")),
  }
  const agent = new AgentCore({
    syntheticTextResolver: COMPACT_TEST_TEXT,
    auth: AUTH,
    model: MODEL,
    providerId: PROV,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
    sendFn:
      opts.sendFn ??
      async function* () {
        yield "done"
        return done
      },
    cacheAnchor: false,
    networkClient: new NetworkClient({ primary: transport }),
    diagnostics: createDiagnostics({
      emit: (e) => {
        if (e.source.startsWith("compact.")) warnings.push(e.source)
      },
    }),
    lifecycle: opts.lifecycle ?? NOOP_LIFECYCLE,
    ports: {
      compactSource: {
        take: () => {
          const next = queued
          queued = null
          return next
        },
      },
    },
  })
  for (const m of history()) agent.messages.push(m)
  return { agent, warnings }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

/** A promise with its resolve function. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

function committed(agent: AgentCore, text: string): boolean {
  return JSON.stringify(agent.messages).includes(text)
}

describe("compact job: nothing but abortCompact() aborts a compaction", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    registerTestProvider({
      id: PROV,
      displayName: "Job Prov",
      shortCode: "jbp",
      models: [{ id: MODEL }],
    })
  })
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  it("1: a turn abort during a queued compact summary does not abort the compact", async () => {
    const turn = new AbortController()
    const { agent, warnings } = core({
      pending: { reason: "manual", mode: "local" },
      summary: async (req) => {
        // Esc, steer or wrap-up aborts the turn while the summary streams.
        turn.abort()
        await Bun.sleep(5)
        // A real transport rejects when its request signal aborts.
        if (req.signal?.aborted) throw new DOMException("aborted", "AbortError")
        return summaryResponse("SUMMARY-QUEUED")
      },
    })
    const result = drain(agent.run("go", { signal: turn.signal })).catch((e: unknown) => e)
    const outcome = await result
    // The checkpoint committed. The turn then stops for the abort.
    expect(committed(agent, "SUMMARY-QUEUED")).toBe(true)
    expect(warnings).not.toContain("compact.pending_failed")
    expect((outcome as Error).name).toBe("AbortError")
  })

  it("2: a manual compact with an aborted caller signal (command timer) still commits", async () => {
    const { agent } = core({
      summary: async (req) => {
        if (req.signal?.aborted) throw new DOMException("aborted", "AbortError")
        return summaryResponse("SUMMARY-OK")
      },
    })
    const timer = new AbortController()
    timer.abort()
    const stats = await agent.compact({ reason: "manual", mode: "local", signal: timer.signal })
    expect(stats.summaryText).toBe("SUMMARY-OK")
    expect(committed(agent, "SUMMARY-OK")).toBe(true)
  })

  it("3: abortCompact() during the summary throws an abort error, history unchanged", async () => {
    const started = gate()
    const { agent } = core({
      summary: (req) => {
        started.open()
        return new Promise((_resolve, reject) => {
          const sig = req.signal
          if (!sig) return
          sig.addEventListener("abort", () => reject(new Error("summary aborted")), { once: true })
        })
      },
    })
    const before = agent.messages.slice()
    expect(agent.compacting).toBe(false)
    expect(agent.abortCompact()).toBe(false)
    const pending = agent.compact({ reason: "manual", mode: "local" })
    await started.promise
    expect(agent.compacting).toBe(true)
    expect(agent.abortCompact()).toBe(true)
    await expect(pending).rejects.toThrow()
    expect(agent.messages).toEqual(before)
    expect(agent.compacting).toBe(false)
    await agent.whenCompactIdle()
  })

  it("4: a second compact waits for the first, then runs (no CompactBusyError)", async () => {
    const release = gate()
    const started = gate()
    const { agent } = core({
      summary: async () => {
        started.open()
        await release.promise
        return summaryResponse("SUMMARY-FIRST")
      },
    })
    const first = agent.compact({ reason: "manual", mode: "local" })
    await started.promise
    const second = agent.compact({ reason: "manual", mode: "tail", keepTail: 1 })
    let secondDone = false
    void second.then(() => {
      secondDone = true
    })
    await Bun.sleep(5)
    expect(secondDone).toBe(false)
    release.open()
    const s1 = await first
    const s2 = await second
    expect(s1.summaryText).toBe("SUMMARY-FIRST")
    expect(s2.kind).toBe("local")
    expect(s2.messagesBefore).toBe(s1.messagesAfter)
  })

  it("5: compact() while a turn step runs waits for the loop-top safe point", async () => {
    const order: string[] = []
    let round = 0
    let compactCall: Promise<unknown> | undefined
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      async beforeCompact(p) {
        order.push("compact")
        return NOOP_LIFECYCLE.beforeCompact!(p)
      },
    }
    const inSend = gate()
    const release = gate()
    const sendFn: TransportFn = async function* () {
      round++
      order.push(`send${round}-start`)
      if (round === 1) {
        inSend.open()
        await release.promise
        order.push("send1-end")
        return {
          blocks: [{ type: "tool_use" as const, id: "t1", name: "Noop", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      order.push(`send${round}-end`)
      return done
    }
    const { agent } = core({ sendFn, lifecycle })
    const run = drain(agent.run("go"))
    // The host (outside the turn) asks for a compact while round 1 sends.
    await inSend.promise
    compactCall = agent.compact({ reason: "manual", mode: "tail", keepTail: 2 })
    await Bun.sleep(5)
    release.open()
    const result = await run
    expect(result.outcome).toBe("completed")
    const stats = (await compactCall) as { kind: string }
    expect(stats.kind).toBe("local")
    // The compact ran between round 1 and round 2, never inside a send.
    expect(order).toEqual(["send1-start", "send1-end", "compact", "send2-start", "send2-end"])
  })

  it("5b: a run() that starts while a compact runs waits for the compact", async () => {
    const release = gate()
    const started = gate()
    const order: string[] = []
    const { agent } = core({
      summary: async () => {
        started.open()
        await release.promise
        order.push("compact-end")
        return summaryResponse("SUMMARY-BEFORE-RUN")
      },
      sendFn: async function* () {
        order.push("send")
        yield "done"
        return done
      },
    })
    const compact = agent.compact({ reason: "manual", mode: "local" })
    await started.promise
    const run = drain(agent.run("go"))
    await Bun.sleep(5)
    expect(order).toEqual([])
    release.open()
    await compact
    await run
    expect(order).toEqual(["compact-end", "send"])
  })

  it("7: a throwing compact.willRun hook does not stop the compact, a deny does", async () => {
    const throwing: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      beforeCompact: async () => {
        throw new Error("hook bug")
      },
    }
    const { agent, warnings } = core({ lifecycle: throwing })
    const stats = await agent.compact({ reason: "manual", mode: "tail", keepTail: 2 })
    expect(stats.messagesAfter).toBeLessThan(stats.messagesBefore)
    expect(warnings).toContain("compact.will_run_failed")

    const denying: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      beforeCompact: async () => denyDecision("policy"),
    }
    const denied = core({ lifecycle: denying }).agent
    const before = denied.messages.slice()
    await expect(
      denied.compact({ reason: "manual", mode: "tail", keepTail: 2 }),
    ).rejects.toMatchObject({ kind: "LifecycleDeniedError" })
    expect(denied.messages).toEqual(before)
  })
})

/** `p`, or "TIMEOUT" after `ms`: a deadlock fails the test, it does not hang it. */
async function within<T>(p: Promise<T>, ms = 300): Promise<T | "TIMEOUT"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"TIMEOUT">((resolve) => {
    timer = setTimeout(() => resolve("TIMEOUT"), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** An error the classifier maps to the exceeded-context recovery. */
function exceededError(): Error {
  return Object.assign(new Error("prompt too long"), {
    errorClass: "recoverable",
    recovery: "compact",
  })
}

describe("compact job, review round 2 (F1 to F7)", () => {
  beforeEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
    registerTestProvider({
      id: PROV,
      displayName: "Job Prov",
      shortCode: "jbp",
      models: [{ id: MODEL }],
    })
  })
  afterEach(() => {
    clearModelRegistry()
    clearProviderRegistry()
    clearProviderPlugins()
  })

  it("F1: a compact hook that compacts gets CompactBusyError, the outer compact commits", async () => {
    const holder: { agent?: AgentCore; inner?: Promise<unknown> } = {}
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      async beforeCompact(p) {
        if (!holder.inner) {
          holder.inner = holder.agent!.compact({ reason: "manual", mode: "tail", keepTail: 2 })
          await holder.inner.catch(() => {})
        }
        return NOOP_LIFECYCLE.beforeCompact!(p)
      },
    }
    const { agent } = core({ lifecycle })
    holder.agent = agent
    const outer = await within(agent.compact({ reason: "manual", mode: "tail", keepTail: 2 }))
    expect(outer).not.toBe("TIMEOUT")
    await expect(holder.inner).rejects.toMatchObject({ kind: "CompactBusyError" })
  })

  it("F2: abortCompact() rejects every waiting request, also the ones a safe point took", async () => {
    let summaries = 0
    const started = gate()
    const inSend = gate()
    const release = gate()
    let round = 0
    const sendFn: TransportFn = async function* () {
      round++
      if (round === 1) {
        inSend.open()
        await release.promise
        return {
          blocks: [{ type: "tool_use" as const, id: "t1", name: "Noop", input: {} }],
          text: "",
          stopReason: "tool_use",
        } as StreamedResponse
      }
      return done
    }
    const { agent } = core({
      sendFn,
      summary: (req) => {
        summaries++
        started.open()
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () => reject(new Error("summary aborted")), {
            once: true,
          })
        })
      },
    })
    const run = drain(agent.run("go"))
    await inSend.promise
    const name = (e: unknown) => (e instanceof Error ? e.name : String(e))
    const a = agent.compact({ reason: "manual", mode: "local" }).catch(name)
    const b = agent.compact({ reason: "manual", mode: "local" }).catch(name)
    release.open()
    await started.promise
    expect(agent.abortCompact()).toBe(true)
    expect(typeof (await a)).toBe("string")
    expect(await b).toBe("AbortError")
    expect(summaries).toBe(1)
    expect((await run).outcome).toBe("completed")
  })

  it("F3: compact() awaited inside a turn step fails at once with CompactInTurnError", async () => {
    const holder: { agent?: AgentCore; got?: unknown } = {}
    const sendFn: TransportFn = async function* () {
      holder.got = await within(
        holder
          .agent!.compact({ reason: "manual", mode: "tail", keepTail: 2 })
          .catch((e: unknown) => e),
      )
      return done
    }
    const { agent } = core({ sendFn })
    holder.agent = agent
    const result = await within(drain(agent.run("go")), 1000)
    expect(holder.got).toMatchObject({ kind: "CompactInTurnError" })
    expect(result).toMatchObject({ outcome: "completed" })
  })

  it("F4: a deferred compact that races a host rollback after the turn runs again and commits", async () => {
    const inSend = gate()
    const release = gate()
    let summaries = 0
    const sendFn: TransportFn = async function* () {
      inSend.open()
      await release.promise
      return done
    }
    const { agent } = core({
      sendFn,
      summary: async () => {
        summaries++
        // The host rolls the turn back while the first summary streams.
        if (summaries === 1) agent.messages.splice(agent.messages.length - 2, 2)
        return summaryResponse(`SUMMARY-${summaries}`)
      },
    })
    const run = drain(agent.run("go"))
    await inSend.promise
    const compact = agent.compact({ reason: "manual", mode: "local" })
    release.open()
    await run
    const stats = await within(compact)
    expect(stats).toMatchObject({ summaryText: "SUMMARY-2" })
    expect(committed(agent, "SUMMARY-2")).toBe(true)
  })

  it("F5: a request in the tick after a job ends never overlaps the turn that waited", async () => {
    for (let ticks = 0; ticks <= 6; ticks++) {
      let held = false
      let overlap = false
      const release = gate()
      const job = new CompactJob(async (o) => {
        if (o?.focus === "A") await release.promise
        overlap ||= held
        await Bun.sleep(1)
        overlap ||= held
        return { kind: "local", reason: "manual", messagesBefore: 0, messagesAfter: 0 }
      })
      const a = job.request({ focus: "A" })
      const enter = job.enterTurn().then((t) => {
        held = true
        return t
      })
      release.open()
      await a
      for (let i = 0; i < ticks; i++) await Promise.resolve()
      const b = job.request({ focus: "B" })
      const turn = await enter
      await Bun.sleep(3)
      held = false
      job.leaveTurn(turn)
      await b
      expect({ ticks, overlap }).toEqual({ ticks, overlap: false })
    }
  })

  it("F6: a compact that waits behind a dropped run() is rejected by abortCompact()", async () => {
    const { agent } = core()
    const gen = agent.run("go")
    await gen.next()
    // The host drops the generator without return(): the turn hold stays.
    const waiting = agent.compact({ reason: "manual", mode: "tail", keepTail: 2 })
    expect(agent.abortCompact()).toBe(true)
    expect(await within(waiting.catch((e: unknown) => (e as Error).name))).toBe("AbortError")
    // The next run replaces the stale hold, and compaction works again.
    await drain(agent.run("again"))
    const stats = await within(agent.compact({ reason: "manual", mode: "tail", keepTail: 2 }))
    expect(stats).toMatchObject({ kind: "local" })
  })

  it("F7: abortCompact() during exceeded recovery ends the turn as aborted, not waiting", async () => {
    const inHook = gate()
    const release = gate()
    const lifecycle: LifecyclePort = {
      ...NOOP_LIFECYCLE,
      async beforeCompact(p) {
        inHook.open()
        await release.promise
        return NOOP_LIFECYCLE.beforeCompact!(p)
      },
    }
    const sendFn: TransportFn = async function* () {
      throw exceededError()
    }
    const { agent } = core({ sendFn, lifecycle })
    const before = agent.messages.length
    const run = drain(agent.run("go")).catch((e: unknown) => e)
    await inHook.promise
    expect(agent.abortCompact()).toBe(true)
    release.open()
    const outcome = await within(run)
    expect((outcome as Error).name).toBe("AbortError")
    expect(agent.messages.length).toBeGreaterThanOrEqual(before)
    expect(committed(agent, "compaction")).toBe(false)
  })
})
