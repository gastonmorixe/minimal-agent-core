/**
 * Which input a tool call runs with, when the deltas and the stop event do not
 * agree. The final value of the server wins. A placeholder never replaces the
 * deltas. When the source of a different value is not known, no tool runs.
 *
 * @module llm/codec/stream-assembler.final-input.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent, StopReason, ToolInputSource } from "../canonical-events.ts"
import { resetStreamDeltaAccumulator } from "../transport/stream-delta.ts"

import { assembleStreamedResponse } from "./stream-assembler.ts"

afterEach(() => resetStreamDeltaAccumulator())

const start = (index: number): CanonicalEvent => ({
  type: "tool_use_start",
  index,
  id: `call_${index}`,
  name: "Probe",
})
const delta = (index: number, partialJson: string): CanonicalEvent => ({
  type: "tool_use_input_delta",
  index,
  partialJson,
})
/** A stop event. `[]` has no input. */
const stop = (
  index: number,
  value: [] | [unknown],
  inputSource?: ToolInputSource,
): CanonicalEvent => ({
  type: "tool_use_stop",
  index,
  ...(value.length > 0 ? { input: value[0] } : {}),
  ...(inputSource ? { inputSource } : {}),
})

async function run(events: CanonicalEvent[], stopReason: StopReason = "tool_use") {
  async function* source(): AsyncIterable<CanonicalEvent> {
    yield* events
    yield { type: "message_delta", stopReason, usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: "message_stop" }
  }
  const gen = assembleStreamedResponse(source())
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

/** The input of the one call, or `fault: <what>` when it does not run. */
async function chosen(raw: string, value: [] | [unknown], source?: ToolInputSource) {
  const deltas = raw === "" ? [] : [delta(0, raw)]
  const r = await run([start(0), ...deltas, stop(0, value, source)])
  const [block] = r.blocks
  const [fault] = r.toolInputFaults ?? []
  if (fault) return `fault: ${fault.got}`
  return block?.type === "tool_use" ? block.input : undefined
}

const CONFLICT = "fault: conflicting values"

describe("the final value of the server", () => {
  it("wins over different deltas", async () => {
    expect(await chosen('{"n":0}', [{ n: 1 }], "final")).toEqual({ n: 1 })
  })
  it("wins as an explicit {}", async () => {
    expect(await chosen('{"n":0}', [{}], "final")).toEqual({})
  })
  it("wins over broken deltas, also as {}", async () => {
    expect(await chosen('{"n":', [{ n: 1 }], "final")).toEqual({ n: 1 })
    expect(await chosen('{"n":', [{}], "final")).toEqual({})
  })
  it("that is not an object is a fault, also after valid deltas", async () => {
    expect(await chosen('{"n":0}', [null], "final")).toBe("fault: null")
    expect(await chosen('{"n":0}', [[1]], "final")).toBe("fault: array")
  })
  it("that is absent is a fault, also with no deltas or valid deltas", async () => {
    expect(await chosen("", [], "final")).toBe("fault: invalid JSON")
    expect(await chosen('{"n":0}', [], "final")).toBe("fault: invalid JSON")
    expect(await chosen("[1]", [], "final")).toBe("fault: array")
  })
})

describe("a placeholder", () => {
  it("never replaces the deltas", async () => {
    expect(await chosen('{"n":0}', [{}], "default")).toEqual({ n: 0 })
    expect(await chosen('{"n":', [{}], "default")).toBe("fault: invalid JSON")
  })
  it("is the input of a call with no deltas", async () => {
    for (const raw of ["", " "]) expect(await chosen(raw, [{}], "default")).toEqual({})
  })
})

describe("a source that is not known", () => {
  it("a different value rejects the call", async () => {
    expect(await chosen('{"n":0}', [{ n: 1 }])).toBe(CONFLICT)
    expect(await chosen('{"n":0}', [{}])).toBe(CONFLICT)
    expect(await chosen('{"n":0}', [null])).toBe(CONFLICT)
    expect(await chosen("{}", [{ n: 1 }])).toBe(CONFLICT)
    expect(await chosen('{"n":', [{ n: 1 }])).toBe("fault: invalid JSON")
  })
  it("a name from a newer plugin is not known", async () => {
    expect(await chosen('{"n":0}', [{ n: 1 }], "other" as ToolInputSource)).toBe(CONFLICT)
  })
  it("the value is used when no argument bytes arrived", async () => {
    expect(await chosen("", [{ n: 1 }])).toEqual({ n: 1 })
    expect(await chosen("", [{}])).toEqual({})
  })
  it("no value and a blank value do not change the deltas", async () => {
    for (const value of [[], [""], [{ _raw: "" }]] as Array<[] | [unknown]>) {
      expect(await chosen('{"n":0}', value)).toEqual({ n: 0 })
    }
  })
})

describe("equal values are not a conflict", () => {
  const raw = '{ "b": [1, {"y":2, "x":"é"}],\n "a": 1 }'
  const same = { a: 1, b: [1, { x: "é", y: 2 }] }
  for (const source of [undefined, "final", "default"] as const) {
    it(`a different key order and spaces, source ${source}`, async () => {
      expect(await chosen(raw, [same], source)).toEqual(same)
    })
  }
  it("an undefined property and an object with no prototype", async () => {
    const value = Object.assign(Object.create(null), { n: 1, gone: undefined })
    expect(await chosen('{"n":1}', [value])).toEqual({ n: 1 })
  })
  it("a different order in an array is a conflict", async () => {
    expect(await chosen('{"n":[1,2]}', [{ n: [2, 1] }])).toBe(CONFLICT)
  })
})

describe("overlapping calls and late events", () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`each call gets its own final value, stop order ${order.join(", ")}`, async () => {
      const r = await run([
        start(0),
        start(1),
        delta(0, '{"n":'),
        delta(1, '{"n":'),
        delta(0, "8}"),
        delta(1, "9}"),
        ...order.map((n) => stop(n, [{ n }], "final")),
      ])
      expect(r.blocks.map((b) => (b.type === "tool_use" ? [b.id, b.input] : []))).toEqual([
        ["call_0", { n: 0 }],
        ["call_1", { n: 1 }],
      ])
      expect(r.toolInputFaults).toBeUndefined()
    })
  }

  it("a conflict names only its own call", async () => {
    const r = await run([
      start(0),
      delta(0, '{"n":0}'),
      start(1),
      delta(1, '{"n":1}'),
      stop(1, [{ n: 1 }]),
      stop(0, [{ n: 5 }]),
    ])
    expect(r.toolInputFaults).toEqual([{ id: "call_0", got: "conflicting values" }])
  })

  it("a late delta does not change the final value", async () => {
    const events = [start(0), delta(0, '{"n":'), stop(0, [{ n: 1 }], "final"), delta(0, "2}")]
    const r = await run([...events, stop(0, [{ n: 2 }], "final")])
    expect(r.blocks).toEqual([{ type: "tool_use", id: "call_0", name: "Probe", input: { n: 1 } }])
    expect(r.toolInputFaults).toBeUndefined()
  })

  it("at max_tokens a conflict marks the batch, and a final value does not", async () => {
    const events = (source?: ToolInputSource) => [
      start(0),
      delta(0, '{"n":0}'),
      stop(0, [{ n: 1 }], source),
    ]
    expect((await run(events(), "max_tokens")).truncatedToolBatch).toBe(true)
    expect((await run(events("final"), "max_tokens")).truncatedToolBatch).toBeUndefined()
  })
})

describe("the guard reads the value that runs", () => {
  it("a runaway final value after clean deltas", async () => {
    const input = { id: String.fromCodePoint(0x200b).repeat(300) }
    await expect(
      run([start(0), delta(0, '{"id":"a"}'), stop(0, [input], "final")]),
    ).rejects.toMatchObject({ streamErrorType: "tool_args_runaway" })
  })
})

describe("arguments that are deeper than the call stack", () => {
  const DEPTH = 90_000
  /** The most objects that stay below the byte limit of the guard. */
  const OBJECTS = 40_000
  const FORMS = {
    list: (leaf: string) => `{"a":${"[".repeat(DEPTH)}${leaf}${"]".repeat(DEPTH)}}`,
    object: (leaf: string) => `${'{"a":'.repeat(OBJECTS)}${leaf}${"}".repeat(OBJECTS)}`,
  }
  /** The leaf of the input that runs and its depth, or the fault. */
  async function leafOf(raw: string, value: [] | [unknown], source?: ToolInputSource) {
    let at: unknown = await chosen(raw, value, source)
    let depth = 0
    for (; typeof at === "object" && at !== null; depth++) at = Object.values(at)[0]
    return depth === 0 ? at : [at, depth]
  }

  for (const [name, form] of Object.entries(FORMS)) {
    const full = [1, name === "list" ? DEPTH + 1 : OBJECTS]
    const [one, two] = [form("1"), form("2")]

    it(`${name}: the input survives, and the leaf decides a conflict`, async () => {
      const t = performance.now()
      expect(await leafOf(one, [JSON.parse(one)])).toEqual(full)
      expect(await leafOf(one, [JSON.parse(two)])).toBe(CONFLICT)
      expect(await leafOf(one, [JSON.parse(two)], "default")).toEqual(full)
      expect(await leafOf(two, [JSON.parse(one)], "final")).toEqual(full)
      expect(performance.now() - t).toBeLessThan(4000)
    })

    it(`${name}: only on the stop event`, async () => {
      for (const source of [undefined, "final", "default"] as const) {
        expect(await leafOf("", [JSON.parse(one)], source)).toEqual(full)
      }
    })

    it(`${name}: the guard reads the deepest value`, async () => {
      const bad = JSON.parse(form(JSON.stringify(String.fromCodePoint(0x200b).repeat(300))))
      await expect(run([start(0), stop(0, [bad], "final")])).rejects.toMatchObject({
        streamErrorType: "tool_args_runaway",
      })
    })
  }

  it("the key order does not count at depth", async () => {
    const [ab, ba] = [FORMS.list('{"x":1,"y":2}'), FORMS.list('{"y":2,"x":1}')]
    expect(await leafOf(ab, [JSON.parse(ba)])).toEqual([1, DEPTH + 2])
  })
})
