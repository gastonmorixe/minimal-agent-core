import { describe, expect, test } from "bun:test"

import type { SidebandKind } from "../../plugin-api/src/types/sideband.ts"
import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { StructuredData } from "../bus/diagnostic-bus.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"
import {
  fixtureSideband,
  fixtureSidebandRegistry,
  sidebandFixturePresent,
} from "../test-utils/sideband-fixture.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { REPEAT_STOP_AT, RepeatBreaker } from "./repeat-breaker.ts"
import { executeToolRound, type ToolRoundContext } from "./tool-round.ts"

const CF = /\p{Cf}/u
const PATTERN = "^#?(?:[1-9][0-9]*)(?:[a-z]+)?$"
const TASK_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string" },
    id: { type: ["string", "integer"], pattern: PATTERN, "x-ma-repair": "identifier" },
  },
}

/** The two U3 kinds, registered here until the owner plugin declares them. */
function kind(name: string, attrs: SidebandKind["attrs"]): SidebandKind {
  return {
    kind: name,
    owner: "",
    direction: "to-model",
    placement: "tool-result",
    attrs,
    body: "text",
    trust: "harness",
    summary: name,
  }
}
const U3_KINDS: [SidebandKind, string][] = [
  [
    kind("input-repaired", {
      field: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
    }),
    "t",
  ],
  [kind("repeated-tool-error", { tool: { type: "string" }, count: { type: "int" } }), "t"],
]
const declared = sidebandFixturePresent() ? fixtureSidebandRegistry() : null
const SB = sidebandFixturePresent()
  ? fixtureSideband({ extraKinds: U3_KINDS.filter(([k]) => !declared?.kind(k.kind)) })
  : NO_SIDEBAND

const TEXT: SyntheticTextResolver = {
  resolve: (k, f) =>
    k === "tool_output.input_repaired"
      ? `used ${String(f.to)} for ${String(f.field)}`
      : k === "tool_output.repeated_error"
        ? `repeated ${String(f.tool)} ${String(f.count)}`
        : "",
}

interface Seen {
  input: Record<string, unknown>
  rawInput?: Record<string, unknown>
}

function fakeLoader(seen: Seen[], fail: (input: Record<string, unknown>) => boolean): PluginLoader {
  return {
    hasTool: (name: string) => name === "Task",
    dispatch: async (trigger: Seen) => {
      seen.push(structuredClone(trigger))
      const bad = fail(trigger.input)
      return { kind: "tool_result", content: bad ? "no such id" : "ok", is_error: bad }
    },
  } as unknown as PluginLoader
}

function fakeDiagnostics(events: { source: string; data?: StructuredData }[]): Diagnostics {
  const fn = (source: string, _m: string, data?: StructuredData) => {
    events.push({ source, ...(data ? { data } : {}) })
  }
  return {
    sessionId: undefined,
    emit: () => {},
    emergency: fn,
    alert: fn,
    critical: fn,
    error: fn,
    warn: fn,
    notice: fn,
    info: fn,
    debug: fn,
  }
}

function ctx(loader: PluginLoader, over: Partial<ToolRoundContext> = {}): ToolRoundContext {
  return {
    sidebandApi: SB,
    loader,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(["Task"]),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store: null,
    lifecycle: NOOP_LIFECYCLE,
    text: TEXT,
    toolSchema: (name) => (name === "Task" ? TASK_SCHEMA : undefined),
    ...over,
  }
}

function call(id: unknown, n = 1): ToolUseBlock {
  return { type: "tool_use", id: `tu_${n}`, name: "Task", input: { action: "start", id } }
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1
}

describe("executeToolRound: identifier repair (U2)", () => {
  for (const raw of ["1a' ", "1c  ", "2a.", "1a\u200b\ufeff"]) {
    test(`repairs ${JSON.stringify(raw)}: the handler sees the ID, history keeps the raw value`, async () => {
      const seen: Seen[] = []
      const events: { source: string; data?: StructuredData }[] = []
      const tool = call(raw)
      const res = await executeToolRound(
        tool,
        ctx(
          fakeLoader(seen, () => false),
          { diagnostics: fakeDiagnostics(events) },
        ),
      )
      const want = raw.startsWith("1c") ? "1c" : raw.startsWith("2a") ? "2a" : "1a"
      expect(seen[0]?.input.id).toBe(want)
      expect(seen[0]?.rawInput).toEqual({ action: "start", id: raw })
      expect(tool.input).toEqual({ action: "start", id: raw })
      const content = String(res.content)
      expect(res.is_error).toBe(false)
      expect(count(content, `used ${want} for id`)).toBe(1)
      if (sidebandFixturePresent()) expect(count(content, "input-repaired")).toBe(2)
      expect(CF.test(content)).toBe(false)
      const repaired = events.filter((e) => e.source === "tool.input.repaired")
      expect(repaired).toHaveLength(1)
      expect(repaired[0]?.data?.tool).toBe("Task")
      expect(repaired[0]?.data?.field).toBe("id")
      expect(repaired[0]?.data?.model).toBe("test-model")
      expect(JSON.parse(String(repaired[0]?.data?.removed))).toEqual(
        expect.arrayContaining([expect.stringMatching(/^U\+[0-9A-F]{4}$/)]),
      )
      expect(CF.test(JSON.stringify(repaired[0]?.data))).toBe(false)
      const kinds = res.outcome?.annotations.map((a) => a.kind) ?? ["input-repaired"]
      expect(kinds).toContain("input-repaired")
    })
  }

  test("no repair when the raw value passes: no rawInput, no tag, no diagnostic", async () => {
    const seen: Seen[] = []
    const events: { source: string; data?: StructuredData }[] = []
    const res = await executeToolRound(
      call("1a"),
      ctx(
        fakeLoader(seen, () => false),
        { diagnostics: fakeDiagnostics(events) },
      ),
    )
    expect(seen[0]?.input.id).toBe("1a")
    expect(seen[0] && "rawInput" in seen[0]).toBe(false)
    expect(String(res.content)).toBe("ok")
    expect(events.filter((e) => e.source === "tool.input.repaired")).toHaveLength(0)
  })

  test("no repair when the repaired value still fails", async () => {
    const seen: Seen[] = []
    const res = await executeToolRound(call("zz'"), ctx(fakeLoader(seen, () => false)))
    expect(seen[0]?.input.id).toBe("zz'")
    expect(seen[0] && "rawInput" in seen[0]).toBe(false)
    expect(String(res.content)).toBe("ok")
  })

  test("no repair with no schema for the tool", async () => {
    const seen: Seen[] = []
    await executeToolRound(
      call("1a' "),
      ctx(
        fakeLoader(seen, () => false),
        { toolSchema: () => undefined },
      ),
    )
    expect(seen[0]?.input.id).toBe("1a' ")
  })
})

describe("executeToolRound: repeat breaker (U2, D3)", () => {
  test("no tag on the 1st failure, tag from the 2nd, trip on the 4th, reset on success", async () => {
    const seen: Seen[] = []
    const breaker = new RepeatBreaker()
    const loader = fakeLoader(seen, (i) => i.id === "9z")
    const c = ctx(loader, { repeatBreaker: breaker })
    const texts: string[] = []
    for (let n = 1; n <= REPEAT_STOP_AT; n++) {
      const res = await executeToolRound(call("9z", n), c)
      expect(res.is_error).toBe(true)
      texts.push(String(res.content))
      expect(breaker.tripped() !== null).toBe(n >= REPEAT_STOP_AT)
    }
    expect(texts[0]).toBe("no such id")
    expect(count(texts[1] ?? "", "repeated Task 2")).toBe(1)
    expect(count(texts[3] ?? "", "repeated Task 4")).toBe(1)
    if (sidebandFixturePresent()) expect(texts[1]).toContain("repeated-tool-error")
    expect(breaker.tripped()).toEqual({ tool: "Task", count: REPEAT_STOP_AT })

    const ok = await executeToolRound(call("1a", 9), c)
    expect(ok.is_error).toBe(false)
    expect(breaker.tripped()).toBeNull()
    const again = await executeToolRound(call("9z", 10), c)
    expect(String(again.content)).toBe("no such id")
  })

  test("the key is the repaired input: two noisy forms of one ID count together", async () => {
    const breaker = new RepeatBreaker()
    const c = ctx(
      fakeLoader([], () => true),
      { repeatBreaker: breaker },
    )
    await executeToolRound(call("1a' "), c)
    const res = await executeToolRound(call("1a."), c)
    expect(String(res.content)).toContain("repeated Task 2")
  })
})

describe("executeToolRound: review fixes (U2)", () => {
  /** Bash fails with one body, Edit and Read pass, Task fails on `9z`. */
  function multiLoader(): PluginLoader {
    return {
      hasTool: (name: string) => ["Task", "Bash", "Edit", "Read"].includes(name),
      dispatch: async (trigger: { name: string; input: Record<string, unknown> }) => {
        const bad =
          trigger.name === "Bash" || (trigger.name === "Task" && trigger.input.id === "9z")
        return { kind: "tool_result", content: bad ? "1 fail" : "ok", is_error: bad }
      },
    } as unknown as PluginLoader
  }
  const use = (name: string, input: Record<string, unknown>, n: number): ToolUseBlock => ({
    type: "tool_use",
    id: `tu_${name}_${n}`,
    name,
    input,
  })
  const safe = (name: string) => name === "Read"

  test("the diagnostic gives `removed` as the JSON text of a U+XXXX array", async () => {
    const events: { source: string; data?: StructuredData }[] = []
    await executeToolRound(
      call("1a' "),
      ctx(
        fakeLoader([], () => false),
        { diagnostics: fakeDiagnostics(events) },
      ),
    )
    const removed = (
      events.find((e) => e.source === "tool.input.repaired")?.data as
        | Record<string, unknown>
        | undefined
    )?.removed
    expect(typeof removed).toBe("string")
    expect(JSON.parse(String(removed))).toEqual(["U+0027", "U+0020"])
  })

  test("Bash fails the same way 4 times with a serial Edit success after each: no trip", async () => {
    const breaker = new RepeatBreaker()
    const c = ctx(multiLoader(), { repeatBreaker: breaker, isCallConcurrencySafe: safe })
    for (let n = 1; n <= REPEAT_STOP_AT; n++) {
      const res = await executeToolRound(use("Bash", { command: "bun test" }, n), c)
      expect(String(res.content)).not.toContain("repeated Bash")
      await executeToolRound(
        use("Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }, n),
        c,
      )
    }
    expect(breaker.tripped()).toBeNull()
  })

  test("the Astra loop trips at 4 with only concurrency-safe successes between", async () => {
    const breaker = new RepeatBreaker()
    const c = ctx(multiLoader(), { repeatBreaker: breaker, isCallConcurrencySafe: safe })
    for (let n = 1; n <= REPEAT_STOP_AT; n++) {
      await executeToolRound(use("Task", { action: "start", id: "9z" }, n), c)
      await executeToolRound(use("Read", { file_path: "a.ts" }, n), c)
    }
    expect(breaker.tripped()).toEqual({ tool: "Task", count: REPEAT_STOP_AT })
  })
})

describe("executeToolRound: the breaker key uses the full error body", () => {
  test("two bodies with one 256-char prefix count apart", async () => {
    const head = "x".repeat(300)
    let n = 0
    const loader = {
      hasTool: (name: string) => name === "Task",
      dispatch: async () => {
        n++
        return {
          kind: "tool_result",
          content: `${head} ${n % 2 === 0 ? "A" : "B"}`,
          is_error: true,
        }
      },
    } as unknown as PluginLoader
    const breaker = new RepeatBreaker()
    const c = ctx(loader, { repeatBreaker: breaker, blobSkipTools: new Set(["Task"]) })
    for (let i = 1; i <= REPEAT_STOP_AT; i++) await executeToolRound(call("9z", i), c)
    expect(breaker.tripped()).toBeNull()
  })
})
