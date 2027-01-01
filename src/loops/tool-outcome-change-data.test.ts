/**
 * The data that a completed Edit or Write leaves in the tool outcome. Session
 * records can leave the computer, so the data holds numbers and flags only,
 * never text of the file and never its path.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { ToolUseBlock } from "../llm/messages.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"
import { SessionStore } from "../session/session-store.ts"
import { buildTestCore } from "../test-utils/test-core.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { executeToolRound, type ToolRoundContext } from "./tool-round.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-change-data-"))
  dirs.push(dir)
  return dir
}

type Input = Record<string, unknown>

/** Run one real call on a file with `before` through the tool round. */
function round(name: string, before: string, input: Input, over: Partial<ToolRoundContext> = {}) {
  const file = join(tempDir(), "a.txt")
  writeFileSync(file, before)
  const tool: ToolUseBlock = {
    type: "tool_use",
    id: "t",
    name,
    input: { file_path: file, ...input },
  }
  return executeToolRound(tool, {
    loader: null,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store: null,
    lifecycle: NOOP_LIFECYCLE,
    ...over,
  })
}
const editData = async (before: string, from: string, to: string, replace_all = false) =>
  (await round("Edit", before, { old_string: from, new_string: to, replace_all })).outcome?.data

describe("privacy guard: outcome.data of a completed change", () => {
  const LINES = ["mark1 tok", "mark2 tok", "mark3 tok", "mark4 tok", "mark5 tok", "mark6 tok"]
  const FORBIDDEN = /mark|tok|fresh|pathdir|pathfile|[/\\]/

  /** Each value in `data` that is not a number or a boolean. */
  const otherLeaves = (data: unknown): unknown[] =>
    typeof data === "object" && data !== null
      ? Object.values(data).flatMap(otherLeaves)
      : typeof data === "number" || typeof data === "boolean"
        ? []
        : [data]

  const changes: [string, string, Input, unknown][] = [
    [
      "Edit",
      "Edit",
      { old_string: "mark2 tok", new_string: "mark2 fresh" },
      { v: 1, matches: 1, lines: [2] },
    ],
    [
      "Edit with replace_all",
      "Edit",
      { old_string: "tok", new_string: "fresh", replace_all: true },
      { v: 1, matches: 6, lines: [1, 2, 3, 4, 5, 6] },
    ],
    [
      "Write on an existing file",
      "Write",
      { content: "fresh1\nfresh2\n" },
      { v: 1, added: 2, removed: 6 },
    ],
  ]
  for (const [title, name, input, expected] of changes) {
    for (const partial of [false, true]) {
      it(`${title} after a ${partial ? "partial" : "full"} Read`, async () => {
        const dir = join(tempDir(), "pathdir")
        mkdirSync(dir)
        const file = join(dir, "pathfile.txt")
        writeFileSync(file, `${LINES.join("\n")}\n`)
        const calls = [
          { name: "Read", input: { file_path: file, ...(partial ? { offset: 0, limit: 2 } : {}) } },
          { name, input: { file_path: file, ...input } },
        ]
        let turn = 0
        const viewData: unknown[] = []
        const events: unknown[] = []
        const core = await buildTestCore({
          auth: { type: "api-key", token: "test-token" },
          sendFn: async function* () {
            yield ""
            const call = calls[turn++]
            return call === undefined
              ? { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
              : {
                  blocks: [{ type: "tool_use", id: `c${turn}`, ...call }],
                  text: "",
                  stopReason: "tool_use",
                }
          } as never,
          store: SessionStore.open({
            sid: "guard",
            dir,
            model: "test-model",
            cwd: dir,
            systemHash: "h",
            toolsHash: "h",
            agentVersion: "test",
          }),
          fileTrackingStore: new FileTrackingStore({ sid: "guard", dir, cwd: dir }),
          eventSink: { emit: (e) => events.push(e) },
          toolView: {
            onToolEvent(e) {
              if (e.type === "outcome" && e.tool.id === "c2") viewData.push(e.outcome.outcome?.data)
            },
          },
        })
        for await (const _ of core.run("go")) {
          // drain
        }
        const event = events.find((e) => {
          const { type, id } = e as { type: string; id?: string }
          return type === "tool_result" && id === "c2"
        }) as { data?: unknown; isError: boolean }
        const text = readFileSync(join(dir, "guard.jsonl"), "utf8")
        const record = text
          .trimEnd()
          .split("\n")
          .map((l) => JSON.parse(l) as { tool_use_id?: string; outcome?: { data?: unknown } })
          .find((r) => r.tool_use_id === "c2")

        // A Write needs all lines of the file, so after a partial Read it changes nothing.
        const refused = partial && name === "Write"
        expect(event.isError).toBe(refused)
        if (refused) {
          expect(record).toBeDefined()
          expect(viewData).toHaveLength(1)
          expect(readFileSync(file, "utf8")).toBe(`${LINES.join("\n")}\n`)
          expect([event.data, record?.outcome?.data, viewData[0]]).toEqual(Array(3).fill(undefined))
          expect(JSON.stringify(record?.outcome) ?? "").not.toMatch(FORBIDDEN)
          expect(JSON.stringify(events) + text).not.toMatch(/mark[3-6]/)
          return
        }
        for (const data of [event.data, record?.outcome?.data, viewData[0]]) {
          expect(JSON.stringify(data)).not.toMatch(FORBIDDEN)
          expect(otherLeaves(data)).toEqual([])
          expect(data).toEqual(expected)
        }
        expect(JSON.stringify(record?.outcome)).not.toMatch(FORBIDDEN)
        // Text that the model never read is in no event and no record.
        if (partial) expect(JSON.stringify(events) + text).not.toMatch(/mark[3-6]/)
      })
    }
  }
})

describe("line data of a completed Edit", () => {
  it("has the old start line of each match", async () => {
    const at = (...lines: number[]) => ({ v: 1, matches: lines.length, lines })
    expect(await editData("1\n2\n3\n4\n", "4", "x")).toEqual(at(4))
    expect(await editData("top\nx x\nmid\nx\n", "x", "y\nz", true)).toEqual(at(2, 2, 4))
    expect(await editData("x\nx\nx\n", "x\n", "y\n", true)).toEqual(at(1, 2, 3))
    expect(await editData("a\r\nb\r\nc\r\nb", "b", "B", true)).toEqual(at(2, 4))
    expect(await editData("\uFEFFa\nb\n", "\nb", "\nc")).toEqual(at(1))
  })

  it("has no data above 100 matches", async () => {
    expect(await editData("x\n".repeat(100), "x", "y", true)).toMatchObject({ matches: 100 })
    expect(await editData("x\n".repeat(101), "x", "y", true)).toBeUndefined()
  })

  it("has no line data for a failed Edit", async () => {
    expect(await editData("a\n", "absent", "x")).toEqual({ reason: "absent" })
  })

  it("has no data when a hook changed the input, because the record has the old input", async () => {
    const lifecycle: ToolRoundContext["lifecycle"] = {
      ...NOOP_LIFECYCLE,
      beforeTool: async (payload) => ({
        action: "allow",
        payload: { ...payload, input: { ...payload.input, old_string: "b" } },
      }),
    }
    const block = await round("Edit", "a\nb\n", { old_string: "a", new_string: "c" }, { lifecycle })
    expect(block.is_error).toBeFalsy()
    expect(block.outcome?.data).toBeUndefined()
  })
})

it("a Write tells a new file from a file with text", async () => {
  const data = async (before: string, content: string) =>
    (await round("Write", before, { content })).outcome?.data
  expect(await data("", "a\nb\n")).toEqual({ v: 1, newFile: true })
  expect(await data("a\nb\n", "a\nc\nd\n")).toEqual({ v: 1, added: 2, removed: 1 })
})

it("a Write has no line counts when its diff is partial, and the file is complete", async () => {
  const lines = (word: string) => `${Array.from({ length: 5000 }, (_, i) => word + i).join("\n")}\n`
  const file = join(tempDir(), "big.txt")
  writeFileSync(file, lines("old"))
  const block = await round("Write", "", { file_path: file, content: lines("new") })
  expect(block.is_error).toBeFalsy()
  expect(readFileSync(file, "utf8")).toBe(lines("new"))
  expect(block.outcome).toBeDefined()
  expect(block.outcome?.data).toBeUndefined()
})

it("a Write has no line counts above the limit of changed lines", async () => {
  const content = "line\n".repeat(20_000)
  const block = await round("Write", "old\n", { content })
  expect(block.is_error).toBeFalsy()
  expect(block.outcome).toBeDefined()
  expect(block.outcome?.data).toBeUndefined()
  // A new file has its flag at each size.
  const made = await round("Write", "", { content: content + content })
  expect(made.outcome?.data).toEqual({ v: 1, newFile: true })
})

it("a Write that changes only the final line break has its line counts", async () => {
  const block = await round("Write", "a\nb", { content: "a\nb\n" })
  expect(block.outcome?.data).toEqual({ v: 1, added: 1, removed: 1 })
})

it("a Write has true line counts when its path has a line break", async () => {
  for (const name of [
    "a\nb.txt",
    "a\n+b.txt",
    "a\n@@ -1,1 +1,1 @@\n-b.txt",
    "a\r\n-b.txt",
    "a\r-b.txt",
  ]) {
    const file = join(tempDir(), name)
    writeFileSync(file, "one\ntwo\n")
    const block = await round("Write", "", { file_path: file, content: "one\nTWO\n" })
    expect(block.is_error).toBeFalsy()
    expect(block.outcome?.data).toEqual({ v: 1, added: 1, removed: 1 })
  }
})

describe("privacy guard: calls that keep no text", () => {
  /** The outcome of a call, and proof that it holds no text of the file, the input or the path. */
  const dataOf = async (
    name: string,
    before: string,
    input: Input,
    over: Partial<ToolRoundContext> = {},
  ) => {
    const block = await round(name, before, input, over)
    const data = block.outcome?.data
    expect(JSON.stringify(data) ?? "").not.toMatch(/secret|fresh|a\.txt|other|[/\\]/)
    return { failed: block.is_error === true, data }
  }
  const hook = (change: Input): Partial<ToolRoundContext> => ({
    lifecycle: {
      ...NOOP_LIFECYCLE,
      beforeTool: async (payload) => ({
        action: "allow",
        payload: { ...payload, input: { ...payload.input, ...change } },
      }),
    },
  })
  const edit = { old_string: "secret", new_string: "fresh" }

  it("a Write with the same content has no data", async () => {
    const same = await dataOf("Write", "secret\n", { content: "secret\n" })
    expect(same).toEqual({ failed: false, data: undefined })
  })

  it("a Write of a new file has the flag only", async () => {
    const file = join(tempDir(), "other.txt")
    const made = await dataOf("Write", "", { file_path: file, content: "secret\n" })
    expect(made).toEqual({ failed: false, data: { v: 1, newFile: true } })
  })

  it("a failed Edit has its reason only, and a failed Write has no data", async () => {
    const absent = await dataOf("Edit", "secret\n", { ...edit, old_string: "secret2" })
    expect(absent).toEqual({ failed: true, data: { reason: "absent" } })
    // The path is a directory.
    const write = await dataOf("Write", "", { file_path: tempDir(), content: "secret\n" })
    expect(write).toEqual({ failed: true, data: undefined })
  })

  it("a call with an input that a hook changed has no data", async () => {
    for (const [name, input, change] of [
      ["Edit", edit, { new_string: "fresh2" }],
      ["Edit", edit, { replace_all: true }],
      ["Write", { content: "fresh\n" }, { content: "fresh2\n" }],
    ] as const) {
      const result = await dataOf(name, "secret\n", input, hook(change))
      expect({ name, change, ...result }).toEqual({ name, change, failed: false, data: undefined })
    }
  })

  it("a call with only another path has the numbers of the file that changed", async () => {
    const other = join(tempDir(), "other.txt")
    writeFileSync(other, "top\nsecret secret\n")
    const all = { ...edit, replace_all: true }
    const edited = await dataOf("Edit", "secret\n", all, hook({ file_path: other }))
    expect(edited).toEqual({ failed: false, data: { v: 1, matches: 2, lines: [2, 2] } })
    const written = await dataOf(
      "Write",
      "secret\n",
      { content: "top\n" },
      hook({ file_path: other }),
    )
    expect(written).toEqual({ failed: false, data: { v: 1, added: 0, removed: 1 } })
  })
})

describe("change data in the tool round", () => {
  const input = { old_string: "a", new_string: "b" }
  const stage = (extra: object): Partial<ToolRoundContext> => ({
    toolResultChain: [
      {
        pluginId: "fail",
        decl: {
          phase: "pre-outcome",
          order: 0,
          transform: (s) => {
            const body = structuredClone(s.body)
            const data = "data" in body ? { ...(body.data as object), ...extra } : extra
            return { ...s, isError: true, body: { ...body, data } }
          },
        },
      },
    ],
  })

  it("is dropped when a stage turns the change into a failure", async () => {
    for (const [name, args] of [
      ["Edit", input],
      ["Write", { content: "z" }],
    ] as const) {
      const failed = await round(name, "a\n", args, stage({}))
      expect(failed.is_error).toBe(true)
      expect(failed.outcome?.data).toBeUndefined()
      const extended = await round(name, "a\n", args, stage({ code: 1 }))
      expect(extended.outcome?.data).toEqual({ code: 1 })
    }
  })

  it("does not change when a listener writes to its copy", async () => {
    const block = await round("Edit", "a\n", input, {
      toolView: {
        onToolEvent(e) {
          const data = e.type === "outcome" ? (e.outcome.outcome?.data as Input) : undefined
          if (Array.isArray(data?.lines)) data.lines[0] = 99
          if (data) data.matches = 7
        },
      },
    })
    expect(block.outcome?.data).toEqual({ v: 1, matches: 1, lines: [1] })
  })
})
