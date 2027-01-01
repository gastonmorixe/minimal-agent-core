/** Only the lines in the final text of a Read result permit a Write of the full file. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { ToolResultPhase } from "../../plugin-api/src/types/tool-result-chain.ts"
import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { runToolCalls } from "../sdk/tool-calls.ts"
import { BlobStore } from "../session/blob-store.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"
import { fixtureSidebandOrNone } from "../test-utils/sideband-fixture.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"
import { executeTool } from "../tools/tools.ts"

import { ToolExecutorAdapter } from "./assemble.ts"
import type { ToolResultChainEntry } from "./tool-result-chain.ts"
import { executeToolRound, type ToolRoundContext } from "./tool-round.ts"

const text: SyntheticTextResolver = {
  resolve: (kind, facts) => `${kind} ${facts.state ?? ""} ${facts.unread ?? ""}`.trim(),
}
const SB = fixtureSidebandOrNone()

let dir = ""
let file = ""
let n = 0

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-shown-lines-"))
  file = join(dir, "input.txt")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function session(more: Partial<ToolRoundContext> = {}) {
  const store = new FileTrackingStore({ sid: "memory" })
  const ctx: ToolRoundContext = {
    loader: null,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store: null,
    lifecycle: NOOP_LIFECYCLE,
    sidebandApi: SB,
    fileTrackingStore: store,
    text,
    ...more,
  }
  const run = async (
    name: string,
    input: Record<string, unknown> = {},
    call: Partial<ToolRoundContext> = {},
  ) => {
    const id = `tu_shown_${++n}`
    const tool = { type: "tool_use" as const, id, name, input: { file_path: file, ...input } }
    return String((await executeToolRound(tool, { ...ctx, ...call })).content)
  }
  return { store, run, unread: () => store.lookup(file)?.unread }
}

/** A stage of a plugin that changes the text of a Read. */
const stage = (phase: ToolResultPhase, change: (body: string) => string): ToolResultChainEntry => ({
  pluginId: "p",
  decl: {
    phase,
    order: 0,
    transform: (s) =>
      s.tool === "Read" ? { ...s, body: { ...s.body, text: change(s.body.text) } } : s,
  },
})

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("")

describe("lines of the final Read text", () => {
  test("a usual Read permits the Write", async () => {
    writeFileSync(file, "a\nb\n")
    const { run } = session()
    await run("Read")
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.written")
  })

  test("the full output in a blob does not count as shown", async () => {
    writeFileSync(file, lines(1500))
    const { run, unread } = session({ blobStore: new BlobStore({ sid: "blobs", dir }) })
    expect(await run("Read")).toContain("raw-output")
    expect(unread()).toEqual([1000, 1500])
    expect(await run("Write", { content: "new" })).toBe(
      "tool_text.Write.not_read partial 1001-1500",
    )
  })

  test("a binary body that the round removes counts for nothing", async () => {
    writeFileSync(file, `a\0b\n${lines(5)}`)
    const { run } = session()
    expect(await run("Read")).not.toContain("line 1")
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read cut 1")
    expect(readFileSync(file, "utf8")).toContain("line 5")
  })

  test("a data URI that the round removes counts for nothing, and the other lines count", async () => {
    writeFileSync(file, `a\ndata:image/png;base64,${"A".repeat(400)}\nb\n`)
    const { run, unread } = session()
    expect(await run("Read")).not.toContain("AAAA")
    expect(unread()).toEqual([1, 2])
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read cut 2")
  })

  for (const phase of ["clamp", "pre-outcome", "post-blob"] as const) {
    test(`a line that a ${phase} stage changes does not count`, async () => {
      writeFileSync(file, lines(5))
      const change = (body: string) => body.replace("line 3", "[removed]")
      const { run, unread } = session({ toolResultChain: [stage(phase, change)] })
      expect(await run("Read")).toContain("[removed]")
      expect(unread()).toEqual([2, 3])
      expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read partial 3")
    })
  }

  test("a body that a stage makes empty counts for nothing", async () => {
    writeFileSync(file, lines(5))
    const { run } = session({ toolResultChain: [stage("post-blob", () => "")] })
    await run("Read")
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read partial 1-5")
  })

  test("a NUL line is cut also when an earlier Read showed other lines", async () => {
    writeFileSync(file, `a\nb\0\nc\n`)
    const { run } = session()
    await run("Read", { limit: 1 })
    await run("Read", { offset: 2 })
    await run("Read", { offset: 1, limit: 1 })
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read cut 2")
  })

  test("a line that a stage hides one time is not called impossible", async () => {
    writeFileSync(file, lines(5))
    const { run } = session()
    const hide = stage("post-blob", (body) => body.replace("line 1\n", "?\n"))
    await run("Read", {}, { toolResultChain: [hide] })
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read partial 1")
    await run("Read")
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.written")
  })

  test("a data URI line that only the byte limit ends is not called impossible", async () => {
    const uri = `data:image/png;base64,${"A".repeat(400)}`
    writeFileSync(file, `${"x".repeat(7990)}\n`.repeat(7) + `${"y".repeat(7720)}${uri}\n`)
    // No codec: nothing removes the URI.
    const { run } = session({ sidebandApi: NO_SIDEBAND })
    await run("Read")
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.not_read partial 8")
    await run("Read", { offset: 7 })
    expect(await run("Write", { content: "new" })).toBe("tool_text.Write.written")
  })

  test("a row in an annotation does not count, also when it is equal to a hidden line", async () => {
    // The line limit hides the lines after 1000, and the Read asked for all of them.
    writeFileSync(file, lines(1200))
    const { run, unread } = session({
      lifecycle: {
        ...NOOP_LIFECYCLE,
        afterTool: async (p) => ({ ...p, notes: ["first", "1100\tline 1100", "last"] }),
      },
    })
    // The row is on its own line of the text that the model gets.
    expect((await run("Read")).split("\n")).toContain("1100\tline 1100")
    expect(unread()).toEqual([1000, 1200])
  })

  test("a row outside offset and limit does not count", async () => {
    writeFileSync(file, lines(9))
    const add = stage("post-blob", (body) => `1\tline 1\n${body}\n9\tline 9`)
    const { run, unread } = session({ toolResultChain: [add] })
    expect(await run("Read", { offset: 3, limit: 2 })).toContain("9\tline 9")
    expect(unread()).toEqual([0, 3, 5, 9])
  })

  test("a call that stops before its result is delivered counts for nothing", async () => {
    writeFileSync(file, lines(5))
    const { run, store } = session({
      gates: {
        admitted: async () => true,
        ran: async () => {
          throw new Error("aborted")
        },
        inCallOrder: async () => {},
      },
    })
    expect(await run("Read").catch((e: Error) => e.message)).toBe("aborted")
    expect(store.lookup(file)?.observation).toBeDefined()
    expect(store.lookup(file)?.unread).toBeUndefined()
  })
})

/** A Read that ends before its result is delivered. */
const STOPPED: Partial<ToolRoundContext> = {
  gates: {
    admitted: async () => true,
    ran: async () => {
      throw new Error("aborted")
    },
    inCallOrder: async () => {},
  },
}

describe("an image", () => {
  const modalities = { image: true, audio: false, pdf: true, video: false }
  const media = { modalities, limits: defaultMediaLimits(), modelId: "test-model" }
  const vision: Partial<ToolRoundContext> = {
    executeTool: (name, input, opts) => executeTool(name, input, { ...opts, media }),
  }
  const write = { content: "new" }

  beforeEach(() => {
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
    png[19] = 16
    png[23] = 16
    writeFileSync(file, png)
  })

  test("an aborted Read permits no Write, and a delivered Read does", async () => {
    const { run, unread } = session(vision)
    expect(await run("Read", {}, STOPPED).catch((e: Error) => e.message)).toBe("aborted")
    expect(unread()).toBeUndefined()
    expect(await run("Write", write)).toStartWith("tool_text.Write.not_read partial")
    await run("Read")
    expect(await run("Write", write)).toBe("tool_text.Write.written")
  })

  test("an aborted Read keeps the earlier full record", async () => {
    const { run, unread } = session(vision)
    await run("Read")
    await run("Read", {}, STOPPED).catch(() => {})
    expect(unread()).toEqual([])
    expect(await run("Write", write)).toBe("tool_text.Write.written")
  })

  test("a Write in the same answer as the Read is refused", async () => {
    const { run } = session({ ...vision, answerId: "a" })
    await run("Read")
    expect(await run("Write", write)).toBe("tool_text.Write.not_read same_answer")
    expect(await run("Write", write, { answerId: "b" })).toBe("tool_text.Write.written")
  })
})

describe("calls of one model answer", () => {
  const write = { content: "new\n" }
  const REFUSED = "tool_text.Write.not_read same_answer"
  const WRITTEN = "tool_text.Write.written"
  const a = { answerId: "a" }
  const b = { answerId: "b" }

  beforeEach(() => writeFileSync(file, lines(9)))

  test("a Read permits a Write only in a later answer", async () => {
    const { run } = session()
    await run("Read", {}, a)
    expect(await run("Write", write, a)).toBe(REFUSED)
    expect(readFileSync(file, "utf8")).toBe(lines(9))
    expect(await run("Write", write, b)).toBe(WRITTEN)
  })

  test("the last part of the file in the same answer does not count", async () => {
    const { run } = session()
    await run("Read", { limit: 5 }, a)
    await run("Read", { offset: 5, limit: 2 }, b)
    await run("Read", { offset: 7 }, b)
    expect(await run("Write", write, b)).toBe(REFUSED)
    expect(await run("Write", write, { answerId: "c" })).toBe(WRITTEN)
  })

  test("two full Reads in the same answer do not count", async () => {
    const { run } = session()
    await run("Read", {}, a)
    await run("Read", {}, a)
    expect(await run("Write", write, a)).toBe(REFUSED)
  })

  test("a second Read of a known file does not stop a Write", async () => {
    const { run } = session()
    await run("Read", {}, a)
    await run("Read", {}, b)
    expect(await run("Write", write, b)).toBe(WRITTEN)
  })

  test("a Read of a version that a peer changed does not permit a Write in that answer", async () => {
    const { run } = session()
    await run("Read", {}, a)
    writeFileSync(file, lines(12))
    await run("Read", {}, b)
    expect(await run("Write", write, b)).toBe(REFUSED)
  })

  test("two Writes, also with a Read between them, work in one answer", async () => {
    const { run } = session()
    await run("Read", {}, a)
    expect(await run("Write", write, b)).toBe(WRITTEN)
    expect(await run("Write", { content: "x\n" }, b)).toBe(WRITTEN)
    await run("Read", {}, b)
    expect(await run("Write", write, b)).toBe(WRITTEN)
  })

  test("an Edit after the Read does not hide that the model did not see the file", async () => {
    const { run } = session()
    await run("Read", {}, a)
    const change = { old_string: "line 2\n", new_string: "x\n" }
    expect(await run("Edit", change, a)).toStartWith("tool_text.Edit.edited")
    expect(await run("Write", write, a)).toBe(REFUSED)
    expect(await run("Write", write, b)).toBe(WRITTEN)
  })

  test("an Edit of a known file permits a Write in the same answer", async () => {
    const { run } = session()
    await run("Read", {}, a)
    const change = { old_string: "line 2\n", new_string: "x\n" }
    expect(await run("Edit", change, b)).toStartWith("tool_text.Edit.edited")
    expect(await run("Write", write, b)).toBe(WRITTEN)
  })

  test("with no answer id, a Read and then a Write work as before", async () => {
    const { run } = session()
    await run("Read")
    expect(await run("Write", write)).toBe(WRITTEN)
  })
})

describe("the disk", () => {
  const records = () =>
    readFileSync(join(dir, "sid.files.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  test("each delivered Read makes one line, an aborted Read makes none", async () => {
    writeFileSync(file, lines(9))
    const { run } = session({ fileTrackingStore: new FileTrackingStore({ sid: "sid", dir }) })
    await run("Read", { limit: 2 }, { answerId: "a" })
    expect(records()).toHaveLength(1)
    await run("Read", {}, STOPPED).catch(() => {})
    expect(records()).toHaveLength(1)
    await run("Read", {}, { answerId: "b" })
    expect(records().map((r) => r.unread)).toEqual([[2, 9], []])
    expect(Object.keys(records()[1] ?? {}).sort()).toEqual([
      "metadata",
      "path",
      "recordedAt",
      "unread",
    ])
  })
})

describe("the tool calls of the real loop", () => {
  /** Run the calls of one model answer, and give their texts. */
  function agent() {
    const executor = new ToolExecutorAdapter({
      loader: null,
      modeManager: null,
      blobStore: null,
      blobSkipTools: new Set(),
      feedbackTracker: new ToolFeedbackTracker(),
      model: "test-model",
      fileTrackingStore: new FileTrackingStore({ sid: "memory" }),
    })
    const host = {
      executor,
      persistence: null,
      emit: () => {},
      wantsToolOutput: false,
      now: () => 0,
      context: () => ({ text }),
    }
    return async (...calls: [name: string, input?: Record<string, unknown>][]) => {
      const blocks = calls.map(([name, input]) => ({
        type: "tool_use" as const,
        id: `tu_loop_${++n}`,
        name,
        input: { file_path: file, ...input },
      }))
      const results = await runToolCalls(host, blocks, undefined)
      return results.map((r) => String(r.content))
    }
  }
  const write: [string, Record<string, unknown>] = ["Write", { content: "new\n" }]

  test("a Read and a Write in one answer: refused, and the next answer can write", async () => {
    writeFileSync(file, lines(9))
    const answer = agent()
    expect((await answer(["Read"], write))[1]).toBe("tool_text.Write.not_read same_answer")
    expect(readFileSync(file, "utf8")).toBe(lines(9))
    expect(await answer(write, write)).toEqual(Array(2).fill("tool_text.Write.written"))
  })

  test("parallel Reads and a Write in one answer: refused, and the lines count later", async () => {
    writeFileSync(file, lines(9))
    const answer = agent()
    const reads: [string, Record<string, unknown>][] = [
      ["Read", { limit: 4 }],
      ["Read", { offset: 3 }],
    ]
    expect((await answer(...reads, write))[2]).toBe("tool_text.Write.not_read same_answer")
    expect(await answer(write)).toEqual(["tool_text.Write.written"])
  })

  test("two Writes of a new file in one answer work", async () => {
    expect(await agent()(write, write)).toEqual(Array(2).fill("tool_text.Write.written"))
  })
})
