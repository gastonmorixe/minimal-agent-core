/**
 * The tool pairing invariant (background promotion design 7.2) on the flows
 * of today: a normal tool round, a parallel wave, an abort in a batch, a
 * resume after a kill, and orphan repair. A fake model port checks every
 * request it gets with `findToolPairingViolations`. The core runs the check
 * in `throw` mode here (core's test preload sets
 * `MINIMAL_AGENT_DEBUG_PAIRING=1`), so a broken request also fails the run
 * itself. The warn mode of production is tested with the flag at `0`: the
 * request goes out unchanged, with one diagnostic.
 *
 * @module sdk/tool-pairing.invariant.test
 */

import { describe, expect, it } from "bun:test"

import { toolPairingMode } from "../agent/history-repair.ts"
import type { AuthResult } from "../auth/auth.ts"
import { type LogEvent, Severity } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { Message, ToolUseBlock } from "../llm/messages.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import type { AgentCoreConfig, ToolExecContext, ToolExecutor } from "./ports.ts"
import {
  enforceToolPairing,
  findToolPairingViolations,
  repairToolPairing,
  TOOL_PAIRING_VIOLATION,
  ToolPairingError,
} from "./tool-pairing.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }

const use = (id: string, name = "T"): ToolUseBlock => ({ type: "tool_use", id, name, input: {} })
const result = (id: string, content = "ok", isError?: boolean) => ({
  type: "tool_result" as const,
  tool_use_id: id,
  content,
  ...(isError === undefined ? {} : { is_error: isError }),
})
const text = (t: string) => ({ type: "text" as const, text: t })

/** A fake model port: scripted responses, every request checked. */
function port(script: ToolUseBlock[][]) {
  const requests: Message[][] = []
  const violations: unknown[] = []
  let call = 0
  const sendFn = async function* (opts: { messages: Message[] }) {
    const copy = JSON.parse(JSON.stringify(opts.messages)) as Message[]
    requests.push(copy)
    violations.push(...findToolPairingViolations(copy))
    const blocks = script[call++] ?? []
    yield ""
    return (
      blocks.length > 0
        ? { blocks, text: "", stopReason: "tool_use" }
        : { blocks: [text("done")], text: "done", stopReason: "end_turn" }
    ) as StreamedResponse
  }
  return { sendFn, requests, violations }
}

function core(sendFn: unknown, overrides: Partial<AgentCoreConfig> = {}): AgentCore {
  const executor: ToolExecutor = {
    execute: async (tool) => ({ content: `ok ${tool.id}`, isError: false }),
  }
  return new AgentCore({
    auth: AUTH,
    model: "pairing-test-model",
    systemPrompt: "",
    maxTokens: 1024,
    toolRegistry: { list: () => [] },
    toolExecutor: executor,
    sendFn: sendFn as never,
    ...overrides,
  })
}

/** A diagnostics handle that keeps every event. */
function recorder() {
  const events: LogEvent[] = []
  return { diagnostics: createDiagnostics({ emit: (e) => events.push(e) }), events }
}

/** Build a core with the pairing flag at `flag`, then put the env back. */
function withPairingFlag<T>(flag: string, build: () => T): T {
  const before = process.env.MINIMAL_AGENT_DEBUG_PAIRING
  process.env.MINIMAL_AGENT_DEBUG_PAIRING = flag
  try {
    return build()
  } finally {
    process.env.MINIMAL_AGENT_DEBUG_PAIRING = before
  }
}

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<unknown> {
  for (;;) {
    const { done, value } = await gen.next()
    if (done) return value
  }
}

describe("findToolPairingViolations", () => {
  it("accepts a valid history with system messages between turns", () => {
    const h: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [use("a"), use("b")] },
      { role: "system", content: "note" },
      { role: "user", content: [result("a"), result("b"), text("more")] },
    ]
    expect(findToolPairingViolations(h)).toEqual([])
  })

  it("finds a missing, a duplicate, a stray and a late result", () => {
    expect(
      findToolPairingViolations([{ role: "assistant", content: [use("a")] }]).map((v) => v.kind),
    ).toEqual(["missing-result"])
    const dup: Message[] = [
      { role: "assistant", content: [use("a")] },
      { role: "user", content: [result("a"), result("a")] },
    ]
    expect(findToolPairingViolations(dup).map((v) => v.kind)).toEqual(["duplicate-result"])
    const stray: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [text("x")] },
      { role: "user", content: [result("z")] },
    ]
    expect(findToolPairingViolations(stray).map((v) => v.kind)).toEqual(["stray-result"])
    const late: Message[] = [
      { role: "assistant", content: [use("a")] },
      { role: "user", content: [text("first"), result("a")] },
    ]
    expect(findToolPairingViolations(late).map((v) => v.kind)).toEqual(["result-not-first"])
  })

  it("accepts two results for an id that repeats inside one assistant message", () => {
    // Some OpenAI-compatible providers send one id twice in one message.
    const h: Message[] = [
      { role: "assistant", content: [use("a"), use("a")] },
      { role: "user", content: [result("a"), result("a")] },
    ]
    expect(findToolPairingViolations(h)).toEqual([])
  })
})

describe("repairToolPairing and enforceToolPairing", () => {
  it("repairs every kind so the check passes", () => {
    const h: Message[] = [
      { role: "assistant", content: [use("a"), use("b")] },
      { role: "user", content: [text("q"), result("a"), result("a"), result("zz")] },
      { role: "assistant", content: [use("c")] },
    ]
    expect(repairToolPairing(h)).toBeGreaterThan(0)
    expect(findToolPairingViolations(h)).toEqual([])
    const first = h[1]?.content as { type: string; tool_use_id?: string }[]
    expect(first.map((b) => b.tool_use_id ?? b.type)).toEqual(["b", "a", "text"])
    expect(h[3]).toMatchObject({ role: "user", content: [{ tool_use_id: "c", is_error: true }] })
  })

  it("keeps the result with no error of two results for one id, wherever it is", () => {
    const h: Message[] = [
      { role: "assistant", content: [use("a")] },
      { role: "user", content: [result("a", "aborted", true), result("a", "real")] },
    ]
    repairToolPairing(h)
    expect(h[1]?.content).toEqual([result("a", "real")])
  })

  it("keeps both results of an id that repeats inside one assistant message", () => {
    const h: Message[] = [
      { role: "assistant", content: [use("a"), use("a")] },
      { role: "user", content: [result("a", "one"), result("a", "two")] },
    ]
    expect(repairToolPairing(h)).toBe(0)
    expect(h[1]?.content).toEqual([result("a", "one"), result("a", "two")])
  })

  it("throws in throw mode, and warns once with no change in warn mode", () => {
    const broken = (): Message[] => [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [use("a"), use("b")] },
      { role: "user", content: [text("late"), result("a")] },
    ]
    expect(() => enforceToolPairing(broken(), "throw")).toThrow(ToolPairingError)
    const r = recorder()
    const h = broken()
    enforceToolPairing(h, "warn", r.diagnostics)
    // The history is unchanged: warn mode never repairs.
    expect(h).toEqual(broken())
    expect(r.events.map((e) => e.source)).toEqual([TOOL_PAIRING_VIOLATION])
    expect(r.events[0]?.severity).toBe(Severity.Warning)
    expect(r.events[0]?.structuredData).toMatchObject({
      violations: 2,
      kind: "missing-result",
      toolUseId: "b",
      at: 2,
    })
    // A valid history writes nothing.
    enforceToolPairing([{ role: "user", content: [text("ok")] }], "warn", r.diagnostics)
    expect(r.events).toHaveLength(1)
  })

  it("resolves the mode from MINIMAL_AGENT_DEBUG_PAIRING only", () => {
    expect(toolPairingMode({})).toBe("warn")
    expect(toolPairingMode({ MINIMAL_AGENT_DEBUG_PAIRING: "1" })).toBe("throw")
    expect(toolPairingMode({ MINIMAL_AGENT_DEBUG_PAIRING: "0" })).toBe("warn")
    // A downstream test run (NODE_ENV or BUN_ENV is test) is warn mode.
    expect(toolPairingMode({ NODE_ENV: "test" })).toBe("warn")
    expect(toolPairingMode({ BUN_ENV: "test" })).toBe("warn")
    // Core's test preload turns on throw mode for this suite.
    expect(toolPairingMode()).toBe("throw")
  })
})

describe("the pairing invariant on today's flows", () => {
  it("holds for normal tool rounds", async () => {
    const p = port([[use("a")], [use("b"), use("c")]])
    await drain(core(p.sendFn).run("go"))
    expect(p.requests).toHaveLength(3)
    expect(p.violations).toEqual([])
  })

  it("holds for a parallel wave", async () => {
    const p = port([[use("a", "S1"), use("b", "S2"), use("c", "S3"), use("d", "X")]])
    let running = 0
    let peak = 0
    const executor: ToolExecutor = {
      concurrency: {
        toolFlag: (n) => ({ flag: n.startsWith("S") }),
        isCallConcurrencySafe: (n) => n.startsWith("S"),
      },
      async execute(tool, _signal, ctx?: ToolExecContext) {
        await ctx?.gates?.admitted({})
        running++
        peak = Math.max(peak, running)
        await new Promise<void>((r) => setTimeout(r, 2))
        running--
        await ctx?.gates?.ran()
        await ctx?.gates?.inCallOrder()
        return { content: `ok ${tool.id}`, isError: false }
      },
    }
    await drain(core(p.sendFn, { toolExecutor: executor, maxConcurrentToolCalls: 3 }).run("go"))
    expect(peak).toBeGreaterThan(1)
    expect(p.violations).toEqual([])
  })

  it("holds after an abort in a batch and the next run", async () => {
    const ac = new AbortController()
    const p = port([[use("a"), use("b")], [], []])
    const executor: ToolExecutor = {
      execute: async (tool) => {
        if (tool.id === "a") ac.abort()
        return { content: `ok ${tool.id}`, isError: false }
      },
    }
    const c = core(p.sendFn, { toolExecutor: executor })
    await expect(drain(c.run("go", { signal: ac.signal }))).rejects.toThrow("aborted")
    await drain(c.run("again"))
    // One request per run: the abort stops run 1 at the next loop top.
    expect(p.requests).toHaveLength(2)
    expect(p.violations).toEqual([])
    const last = p.requests.at(-1) as Message[]
    expect(JSON.stringify(last)).toContain('"tool_use_id":"b"')
  })

  it("holds when a run ends with an orphan tool_use (orphan repair)", async () => {
    const p = port([])
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [use("o1"), use("o2")] },
    ]
    await drain(core(p.sendFn, { initialMessages }).run("next"))
    expect(p.violations).toEqual([])
    const sent = p.requests[0] as Message[]
    const blocks = sent[2]?.content as { tool_use_id?: string }[]
    expect(blocks.slice(0, 2)).toMatchObject([{ tool_use_id: "o1" }, { tool_use_id: "o2" }])
  })

  it("holds on a resume after a kill cut off a tool round", async () => {
    const p = port([])
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [use("k1"), use("k2")] },
      { role: "user", content: [result("k1")] },
    ]
    const c = core(p.sendFn, {
      initialMessages,
      initialCheckpoint: { round: 1, streaks: { maxTokens: 0, interrupted: 0 } },
    })
    await drain(c.run("", { resume: true }))
    expect(p.violations).toEqual([])
  })

  it("holds when a new prompt follows a kill that cut off a tool round (the tail fix)", async () => {
    const p = port([])
    const saved: string[] = []
    const persistence = {
      appendUser: () => "u",
      appendAssistant: () => {},
      appendToolResult: (b: { tool_use_id: string }) => saved.push(`result:${b.tool_use_id}`),
      appendNote: () => {},
      appendRewind: () => {},
    }
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [use("k1"), use("k2")] },
      { role: "user", content: [result("k1")] },
    ]
    // The load kept the round (a checkpoint), but the user types a new
    // prompt instead of /continue: a new turn, no resume.
    const c = core(p.sendFn, {
      initialMessages,
      initialCheckpoint: { round: 1, streaks: { maxTokens: 0, interrupted: 0 } },
      sessionPersistence: persistence,
    })
    await drain(c.run("next"))
    expect(p.violations).toEqual([])
    const sent = p.requests[0] as Message[]
    expect(sent[2]?.content).toMatchObject([
      { tool_use_id: "k1" },
      { tool_use_id: "k2", is_error: true },
      { type: "text" },
    ])
    // The closing of k2 is on disk, so a later load has the same round.
    expect(saved).toEqual(["result:k2"])
  })

  it("throws in a test when a request would break the invariant", async () => {
    const p = port([])
    // A history no core path builds: a stray result in the middle.
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [text("x")] },
      { role: "user", content: [result("ghost")] },
      { role: "assistant", content: [text("y")] },
    ]
    await expect(drain(core(p.sendFn, { initialMessages }).run("next"))).rejects.toThrow(
      ToolPairingError,
    )
    expect(p.requests).toHaveLength(0)
  })

  it("warn mode sends the same request as before the check, with one diagnostic", async () => {
    const p = port([])
    const r = recorder()
    // The same bad history: a stray result in the middle.
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [text("x")] },
      { role: "user", content: [result("ghost")] },
      { role: "assistant", content: [text("y")] },
    ]
    const expected = JSON.parse(JSON.stringify(initialMessages)) as Message[]
    // The cache policy marks blocks for the provider. The check adds nothing.
    const noCache = (m: unknown) =>
      JSON.parse(JSON.stringify(m, (k, v) => (k === "cache_control" ? undefined : v)))
    const c = withPairingFlag("0", () =>
      core(p.sendFn, { initialMessages, diagnostics: r.diagnostics }),
    )
    await drain(c.run("next"))
    expect(p.requests).toHaveLength(1)
    // The history plus the new prompt: no repair, no drop, no new block.
    const sent = p.requests[0] as Message[]
    expect(noCache(sent.slice(0, 4))).toEqual(expected)
    expect(JSON.stringify(sent[4])).toContain("next")
    expect(sent).toHaveLength(5)
    const warns = r.events.filter((e) => e.source === TOOL_PAIRING_VIOLATION)
    expect(warns).toHaveLength(1)
    expect(warns[0]?.structuredData).toMatchObject({
      kind: "stray-result",
      toolUseId: "ghost",
      at: 2,
    })
  })

  it("a compaction with a bad history warns once and is not stopped (warn mode, throw core)", async () => {
    const r = recorder()
    const initialMessages: Message[] = [
      { role: "user", content: [text("hi")] },
      { role: "assistant", content: [text("x")] },
      { role: "user", content: [result("ghost")] },
      { role: "assistant", content: [text("y")] },
    ]
    // Throw mode for turns, but the summary request only warns.
    const c = core(port([]).sendFn, { initialMessages, diagnostics: r.diagnostics })
    await c.compact({ mode: "local" }).catch(() => {})
    const warns = r.events.filter((e) => e.source === TOOL_PAIRING_VIOLATION)
    expect(warns).toHaveLength(1)
    expect(warns[0]?.structuredData).toMatchObject({ kind: "stray-result", toolUseId: "ghost" })
  })
})
