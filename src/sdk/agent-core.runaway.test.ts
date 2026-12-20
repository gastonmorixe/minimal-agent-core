/**
 * D4: a runaway tool argument retries once, with a turn note. The retry
 * request differs from the first only by that note. A second runaway in the
 * same round pauses the run (`waiting`). With no note text (bare core) the
 * loop never resends the same request.
 *
 * @module sdk/agent-core.runaway.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type {
  SyntheticKind,
  SyntheticTextProvider,
} from "../../plugin-api/src/types/synthetic-text.ts"
import type { AuthResult } from "../auth/auth.ts"
import { ToolArgsRunawayError } from "../llm/codec/tool-arg-guard.ts"
import type { RetryClock } from "../llm/transport/retry-policy.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import type { TurnResult } from "./agent-core.ts"

const auth: AuthResult = { type: "api-key", token: "test-token" }
const RAW_CF = /\p{Cf}/u

const ok: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

function runaway(): ToolArgsRunawayError {
  return new ToolArgsRunawayError({
    tool: "Task",
    field: "id",
    bytes: 4096,
    codePoints: ["U+200B", "U+FEFF"],
    rule: "repeat",
  })
}

/** Fail `failures` times with a runaway, then answer. Records each request. */
function recording(failures: number): { sendFn: TransportFn; requests: SendOptions[] } {
  const requests: SendOptions[] = []
  const sendFn: TransportFn = async function* (opts) {
    // A JSON copy: the options hold functions (hooks, estimators), which
    // `structuredClone` cannot copy. JSON drops them, the wire data stays.
    requests.push(JSON.parse(JSON.stringify({ ...opts, signal: undefined })) as SendOptions)
    if (requests.length <= failures) throw runaway()
    return ok
  }
  return { sendFn, requests }
}

function fakeClock(): RetryClock {
  let now = 1_000_000
  return { now: () => now, sleep: async (ms) => void (now += ms) }
}

/** A stub provider for the runaway kind that renders its facts. */
function stub(kind: SyntheticKind): {
  provider: SyntheticTextProvider
  facts: Array<Readonly<Record<string, unknown>>>
} {
  const facts: Array<Readonly<Record<string, unknown>>> = []
  const provider: SyntheticTextProvider = {
    kinds: [kind],
    text: (_k, f) => {
      facts.push(f)
      return `NOTE ${JSON.stringify(f)}`
    },
  }
  return { provider, facts }
}

async function drain(gen: AsyncGenerator<string, TurnResult, undefined>): Promise<TurnResult> {
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

type Block = { type: string; text?: string }

/** The content of a message as blocks (a string is one text block). */
function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content) ? (content as Block[]) : []
}

/** A block with no `cache_control` (the per-request cache breakpoint). */
function uncached(b: Block): Block {
  const { cache_control: _c, ...rest } = b as Block & { cache_control?: unknown }
  return rest
}

/** Everything of a request except its messages, as JSON. */
function withoutMessages(r: SendOptions): string {
  const { messages: _m, ...rest } = r
  return JSON.stringify(rest)
}

describe("AgentCore: runaway tool arguments (D4)", () => {
  it("retries once; the retry differs from the first request only by the turn note", async () => {
    const s = stub("runtime.tool_args_runaway")
    const { sendFn, requests } = recording(1)
    const core = await buildTestCore({
      auth,
      sendFn,
      syntheticTextProviders: [s.provider],
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("completed")
    expect(requests).toHaveLength(2)
    const [first, second] = requests as [SendOptions, SendOptions]
    expect(withoutMessages(second)).toBe(withoutMessages(first))
    // Same message count: the note joins the last user message (no two user turns).
    expect(second.messages).toHaveLength(first.messages.length)
    expect(second.messages.slice(0, -1)).toEqual(first.messages.slice(0, -1))
    const firstBlocks = blocksOf(first.messages.at(-1)?.content)
    const secondBlocks = blocksOf(second.messages.at(-1)?.content)
    // The last message keeps its blocks and gains exactly one text block.
    // The cache breakpoint moves to the new last block: that is the wire
    // cache mark of each request, not content, so the diff ignores it.
    expect(secondBlocks.slice(0, firstBlocks.length).map(uncached)).toEqual(
      firstBlocks.map(uncached),
    )
    const added = secondBlocks.slice(firstBlocks.length)
    expect(added).toHaveLength(1)
    expect(added[0]?.type).toBe("text")
    const note = String(added[0]?.text)
    expect(note.startsWith("NOTE ")).toBe(true)
    expect(RAW_CF.test(note)).toBe(false)
    expect(s.facts).toEqual([{ tool: "Task", field: "id", bytes: 4096 }])
  })

  it("a second runaway in the same round stops `waiting`", async () => {
    const s = stub("runtime.tool_args_runaway")
    const { sendFn, requests } = recording(5)
    const core = await buildTestCore({
      auth,
      sendFn,
      syntheticTextProviders: [s.provider],
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("waiting")
    expect(requests).toHaveLength(2)
  })

  it("with no note text (bare core) it never resends an identical request", async () => {
    const { sendFn, requests } = recording(5)
    const core = await buildTestCore({
      auth,
      sendFn,
      syntheticTextProviders: [],
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    expect(result.outcome).toBe("waiting")
    expect(requests).toHaveLength(1)
  })
})

describe("AgentCore: the runaway note in session history (D4)", () => {
  let dir: string
  beforeAll(() => {
    mkdirSync("tmp", { recursive: true })
    dir = mkdtempSync(resolve("tmp/runaway-note-"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  /** One run with a session store. `failures` runaways first. */
  async function persistedRun(sid: string, failures: number) {
    const s = stub("runtime.tool_args_runaway")
    const store = SessionStore.open({
      sid,
      model: "test-model",
      cwd: "/",
      systemHash: "x",
      toolsHash: "y",
      agentVersion: "0",
      dir,
      lineage: null,
    })
    const core = await buildTestCore({
      auth,
      sendFn: recording(failures).sendFn,
      store,
      syntheticTextProviders: [s.provider],
      retry: { clock: fakeClock(), random: () => 0 },
    })
    const result = await drain(core.run("go"))
    return { result, live: core.history(), rebuilt: loadSession(sid, dir).messages }
  }

  it("with no runaway, `--resume` rebuilds the live history (the baseline)", async () => {
    const r = await persistedRun("runaway-none", 0)
    expect(r.result.outcome).toBe("completed")
    expect(r.rebuilt).toEqual(r.live)
  })

  it("after a runaway retry, `--resume` rebuilds the live history with the note", async () => {
    const r = await persistedRun("runaway-once", 1)
    expect(r.result.outcome).toBe("completed")
    expect(JSON.stringify(r.live)).toContain("NOTE ")
    expect(r.rebuilt).toEqual(r.live)
  })

  it("an abort during the retry wait leaves no note in history or in the session", async () => {
    const sid = "runaway-abort"
    const s = stub("runtime.tool_args_runaway")
    const store = SessionStore.open({
      sid,
      model: "test-model",
      cwd: "/",
      systemHash: "x",
      toolsHash: "y",
      agentVersion: "0",
      dir,
      lineage: null,
    })
    const ac = new AbortController()
    // The user aborts while the loop waits to send the retry.
    const clock: RetryClock = {
      now: () => 1_000_000,
      sleep: async () => {
        ac.abort()
        throw Object.assign(new Error("aborted"), { name: "AbortError" })
      },
    }
    const core = await buildTestCore({
      auth,
      sendFn: recording(1).sendFn,
      store,
      syntheticTextProviders: [s.provider],
      retry: { clock, random: () => 0 },
    })
    await expect(drain(core.run("go", { signal: ac.signal }))).rejects.toThrow("aborted")
    expect(JSON.stringify(core.history())).not.toContain("NOTE ")
    expect(JSON.stringify(loadSession(sid, dir).messages)).not.toContain("NOTE ")
  })
})
