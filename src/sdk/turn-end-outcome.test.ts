/**
 * `outcome`, `truncatedReason` and `stopReason` on the payload of
 * `turn.didEnd` and `turn.aborted`, as a plugin listener gets it: a real
 * plugin package with two manifest hooks, the real loader, the real hook bus
 * and the lifecycle port adapter.
 *
 * Each run end has two tests: the old part (`channel`, `ok`, `aborted`,
 * `error`), which must not change, and the new fields.
 *
 * @module sdk/turn-end-outcome.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type { SyntheticTextProvider } from "../../plugin-api/src/types/synthetic-text.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import { CORE_TOOLS, toolManifest, withHeadless, writePackage } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import { REPEATED_TOOL_ERROR } from "./agent-core-runaway.ts"
import type { AgentEvent } from "./events.ts"
import type { TurnEndPayload } from "./lifecycle.ts"
import { settleTurn } from "./turn-settle.ts"
import { WRAP_UP_REASON } from "./wrap-up.ts"

/** What the plugin listener got: the channel and the payload. */
interface Heard {
  channel: string
  payload: TurnEndPayload
}

const KEY = "__turnEndOutcomeTest"
const heard: Heard[] = []

let root: string
let loader: PluginLoader

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true })
  root = mkdtempSync(resolve("tmp/turn-end-outcome-"))
  Object.assign(globalThis, { [KEY]: heard })
  const manifest = withHeadless(toolManifest("turn-end", "Lookup", "./tool.ts"), {
    hooks: ["turn.didEnd", "turn.aborted"].map((channel, i) => ({
      id: `end-${i}`,
      channel,
      handler: { type: "module", path: "./hook.ts", export: "default" },
    })),
  })
  writePackage(
    root,
    "turn-end",
    { ...manifest, permissions: ["hooks:turn.didEnd", "hooks:turn.aborted"] },
    {
      "tool.ts": `
        export default async function handler() {
          return { kind: "tool_result", content: "no such id", is_error: true }
        }
      `,
      "hook.ts": `
        export default function onEnd(payload, ctx) {
          globalThis.${KEY}.push({ channel: ctx.channel, payload })
        }
      `,
    },
  )
  loader = await PluginLoader.load({
    userDir: root,
    roots: { project: [] },
    coreToolNames: CORE_TOOLS,
  })
  expect(loader.hasTool("Lookup")).toBe(true)
})

afterAll(() => {
  Reflect.deleteProperty(globalThis, KEY)
  rmSync(root, { recursive: true, force: true })
})

const say = (
  stopReason: string | null,
  stopDetails: StreamedResponse["stopDetails"] = null,
): StreamedResponse => ({
  blocks: [{ type: "text", text: "part" }],
  text: "part",
  stopReason,
  stopDetails,
})

/** The reply that the assembler makes of a stream that closed after text. */
const cut = say("end_turn", { type: "stream_closed_without_terminal", message: "cut" })

const call: StreamedResponse = {
  blocks: [{ type: "tool_use", name: "Lookup", id: "c", input: { id: "x" } }],
  text: "",
  stopReason: "tool_use",
}

const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" })

/** Texts of a continuation. Without them, a cut reply ends the turn at once. */
const CONTINUE_TEXTS: SyntheticTextProvider = {
  kinds: ["continue.max_tokens", "continue.stream_interrupted", "assistant.placeholder"],
  text: () => "go on",
}

interface Case {
  name: string
  /** Request `n` (from 1). `stop` aborts the run signal with a reason. */
  send: (n: number, stop: (reason?: unknown) => void) => StreamedResponse
  /** A `tool.didBatch` listener halts the turn. */
  haltBatch?: boolean
  /** The host gives texts for a continuation. */
  texts?: boolean
  requests: number
  /** The part of the payload that must not change. */
  old: { channel: string; ok: boolean; aborted?: true; error?: string }
  /** The new fields. An absent key must be absent in the payload. */
  added: { outcome: string; truncatedReason?: string; stopReason?: string | null }
}

const END = { channel: "turn.didEnd", ok: true } as const
const raise = (err: Error): never => {
  throw err
}

const settled = (
  name: string,
  reply: StreamedResponse,
  added: Case["added"],
  more: Partial<Case> = {},
): Case => ({ name, send: () => reply, requests: 1, old: END, added, ...more })

const CASES: Case[] = [
  settled("completed: a normal end", say("end_turn"), {
    outcome: "completed",
    stopReason: "end_turn",
  }),
  settled("completed: a refusal", say("refusal"), { outcome: "completed", stopReason: "refusal" }),
  settled("completed: a content filter", say("content_filter"), {
    outcome: "completed",
    stopReason: "content_filter",
  }),
  settled("completed: an unknown reason that an adapter mapped", say("error"), {
    outcome: "completed",
    stopReason: "error",
  }),
  settled("completed: tool_use with no tool call", say("tool_use"), {
    outcome: "completed",
    stopReason: "tool_use",
  }),
  settled("completed: no stop reason", say(null), { outcome: "completed", stopReason: null }),
  settled("truncated: a full context window", say("context_window_exceeded"), {
    outcome: "truncated",
    truncatedReason: "context_window_exceeded",
    stopReason: "context_window_exceeded",
  }),
  settled("truncated: pause_turn", say("pause_turn"), {
    outcome: "truncated",
    truncatedReason: "pause_turn",
    stopReason: "pause_turn",
  }),
  settled("truncated: response_incomplete", say("error", { type: "response_incomplete" }), {
    outcome: "truncated",
    truncatedReason: "response_incomplete",
    stopReason: "error",
  }),
  settled(
    "truncated: the output limit cap",
    say("max_tokens"),
    { outcome: "truncated", truncatedReason: "max_tokens" },
    { texts: true, requests: 6 },
  ),
  settled("truncated: the output limit, no text to continue", say("max_tokens"), {
    outcome: "truncated",
    truncatedReason: "max_tokens",
  }),
  settled(
    "truncated: a cut stream, two times",
    cut,
    { outcome: "truncated", truncatedReason: "interrupted_text" },
    { texts: true, requests: 2 },
  ),
  settled("truncated: a cut stream, no text to continue", cut, {
    outcome: "truncated",
    truncatedReason: "interrupted_text",
  }),
  {
    name: "failed: a repeated tool error",
    send: () => call,
    requests: 4,
    old: { channel: "turn.didEnd", ok: false, error: REPEATED_TOOL_ERROR },
    added: { outcome: "failed" },
  },
  {
    name: "failed: a tool.didBatch halt",
    send: () => call,
    haltBatch: true,
    requests: 1,
    old: { channel: "turn.didEnd", ok: false, error: "stop here" },
    added: { outcome: "failed" },
  },
  {
    // The reply of request 1 is not the reply that ended the run.
    name: "waiting: a permanent error after a tool round",
    send: (n) =>
      n === 1 ? call : raise(Object.assign(new Error("bad request"), { errorClass: "permanent" })),
    requests: 2,
    old: { channel: "turn.didEnd", ok: false, error: "bad request" },
    added: { outcome: "waiting" },
  },
  {
    name: "aborted: a user abort",
    send: (_n, stop) => {
      stop()
      throw abortError()
    },
    requests: 1,
    old: { channel: "turn.aborted", ok: false, aborted: true },
    added: { outcome: "aborted" },
  },
  {
    name: "failed: a thrown error",
    send: () => raise(new TypeError("boom")),
    requests: 1,
    old: { channel: "turn.aborted", ok: false, error: "boom" },
    added: { outcome: "failed" },
  },
  {
    name: "truncated: the wrap-up",
    send: (n, stop) => {
      if (n > 1) return say("end_turn")
      stop(WRAP_UP_REASON)
      throw abortError()
    },
    // No note text: the final request sends the history again.
    requests: 2,
    old: { channel: "turn.aborted", ok: false, aborted: true, error: "wrap_up" },
    added: { outcome: "truncated" },
  },
]

async function run(c: Case) {
  heard.length = 0
  const events: AgentEvent[] = []
  const ac = new AbortController()
  let requests = 0
  const sendFn: TransportFn = async function* () {
    requests++
    // A wrong script must not loop for ever.
    if (requests > 20) throw new TypeError("too many requests")
    yield ""
    return c.send(requests, (reason) => ac.abort(reason))
  }
  const off = c.haltBatch
    ? loader.hooks().on("tool.didBatch", () => ({ halt: true, reason: "stop here" }), {
        caller: "agent",
        label: "test-halt",
      })
    : undefined
  try {
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      eventSink: { emit: (e) => events.push(e) },
      retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0 },
      syntheticTextProviders: c.texts ? [CONTINUE_TEXTS] : [],
    })
    let returned: string | undefined
    try {
      const gen = core.run("go", { signal: ac.signal })
      let step = await gen.next()
      while (!step.done) step = await gen.next()
      returned = step.value.outcome
    } catch {
      // A thrown end: `run_finished` has the outcome.
    }
    // The bus is asynchronous: wait for the listener.
    for (let i = 0; i < 200 && heard.length === 0; i++) await Bun.sleep(5)
    await Bun.sleep(5)
    const finished = events.flatMap((e) => (e.type === "run_finished" ? [e.outcome] : []))
    const stops = events.flatMap((e) => (e.type === "turn_completed" ? [e.stopReason] : []))
    const notices = events.flatMap((e) => (e.type === "notice" ? [e.notice.kind] : []))
    return { requests, returned, finished, stops, notices, heard: [...heard] }
  } finally {
    off?.()
  }
}

describe("the turn end payload that a plugin listener gets", () => {
  for (const c of CASES) {
    it(`${c.name}: channel, ok, aborted and error do not change`, async () => {
      const r = await run(c)
      expect(r.requests).toBe(c.requests)
      expect(r.heard).toHaveLength(1)
      const { channel, payload } = r.heard[0]!
      const { ok, aborted, error } = payload
      expect({
        channel,
        ok,
        ...(aborted !== undefined ? { aborted } : {}),
        ...(error !== undefined ? { error } : {}),
      } as Case["old"]).toEqual(c.old)
    })

    it(`${c.name}: the outcome fields`, async () => {
      const r = await run(c)
      const payload = r.heard[0]!.payload as unknown as Record<string, unknown>
      const names = ["outcome", "truncatedReason", "stopReason"].filter((k) => k in payload)
      expect(Object.fromEntries(names.map((k) => [k, payload[k]]))).toEqual({ ...c.added })
      // Equal to what the run reports, and to what it returns.
      expect(r.finished).toEqual([c.added.outcome as (typeof r.finished)[number]])
      if (r.returned !== undefined) expect(r.returned).toBe(c.added.outcome)
      // Equal to the last `turn_completed` event, which the cli result line reads.
      if ("stopReason" in payload) expect(payload.stopReason).toBe(r.stops.at(-1))
    })
  }
})

describe("the warning for an unknown stop reason", () => {
  const text = { type: "text" as const, text: "report" }
  const tool = { type: "tool_use" as const, name: "Lookup", id: "c", input: {} }

  function settle(last: StreamedResponse) {
    const events: AgentEvent[] = []
    const ends: TurnEndPayload[] = []
    const result = settleTurn(
      (e) => events.push(e),
      { turnEnd: (p) => void ends.push(p) },
      { outcome: "completed", pausedOn: undefined, lastResponse: last, aborted: false },
    )
    return { events, ends, outcome: result.outcome }
  }

  it("does not come when a tool ended the run: the last reply has a tool call", () => {
    const r = settle({ blocks: [text, tool], text: "report", stopReason: "tool_use" })
    expect(r.events).toEqual([])
    expect(r.outcome).toBe("completed")
    expect(r.ends).toEqual([{ ok: true, outcome: "completed", stopReason: "tool_use" }])
  })

  it("comes for tool_use with no tool call", () => {
    const r = settle({ blocks: [text], text: "report", stopReason: "tool_use" })
    expect(r.events).toEqual([
      {
        type: "notice",
        notice: { kind: "stop_reason_unknown", severity: "warn", stopReason: "tool_use" },
      },
    ])
    expect(r.ends).toEqual([{ ok: true, outcome: "completed", stopReason: "tool_use" }])
  })

  it("does not come after a tool.didBatch halt", async () => {
    const halt = CASES.find((c) => c.haltBatch)!
    expect((await run(halt)).notices).toEqual([])
  })

  it("does not come when the output limit cut the tool call", async () => {
    const reply: StreamedResponse = {
      blocks: [text, tool],
      text: "report",
      stopReason: "max_tokens",
      truncatedToolBatch: true,
    }
    const added = { outcome: "truncated", truncatedReason: "max_tokens" }
    const r = await run(settled("cut call", reply, added, { texts: true }))
    expect(r.requests).toBe(6)
    // Its own path: each reply tells that the call was dropped, then the cap.
    const kinds: string[] = [...new Set(r.notices)]
    expect(kinds).toEqual([
      "max_tokens_tool_rejected",
      "max_tokens_continuing",
      "max_tokens_capped",
    ])
    expect(r.notices.at(-1)).toBe("max_tokens_capped")
    expect(r.heard[0]!.payload).toMatchObject({ ok: true, ...added })
  })
})
