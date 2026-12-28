/**
 * The group `@writes` end to end: the real loader index gives the `readOnly`
 * value of a tool to the mode gate of the tool round. The tools register after
 * the loader exists, as a slow prompt fragment does.
 *
 * @module loops/tool-round-tool-groups.test
 */

import { mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { ToolUseBlock } from "../llm/messages.ts"
import { ModeManager } from "../modes/modes.ts"
import { PluginLoader } from "../plugins/loader.ts"
import type { ManifestMode, ResolvedHandler } from "../plugins/types.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { executeToolRound } from "./tool-round.ts"

const ROOT = resolve(import.meta.dir, "../../tmp/tool-round-tool-groups-test")
const HOME = join(ROOT, "home")

const ASK: ManifestMode = {
  id: "ask",
  label: "ASK",
  permissions: [
    { tool: "*", allow: true },
    { tool: "@writes", allow: false, refusalHint: "group hint" },
  ],
}

const TEXT = {
  resolve: (_kind: string, facts: Record<string, unknown>) => String(facts.hint ?? ""),
} as unknown as SyntheticTextResolver

/** Names of the tools that really ran. */
const ran: string[] = []

function notesTool(name: string, readOnly?: boolean): ResolvedHandler {
  return {
    definition: {
      id: name,
      interactive: false,
      trigger: {
        type: "tool",
        tool: {
          name,
          description: "A notes tool",
          input_schema: { type: "object", properties: {} },
          ...(readOnly === undefined ? {} : { readOnly }),
        },
      },
      handler: { type: "module", path: "./f.ts", export: "default" },
    },
    entryAbsolute: join(HOME, "f.ts"),
    invoke: async () => {
      ran.push(name)
      return { kind: "tool_result", content: `${name} ran` }
    },
  }
}

async function loaderWith(...tools: ResolvedHandler[]): Promise<PluginLoader> {
  const loader = await PluginLoader.load({
    userDir: HOME,
    roots: { project: [join(ROOT, "nope")] },
    coreToolNames: new Set(["Read"]),
    logger: () => {},
  })
  loader.registerDynamicTools("notes", tools)
  return loader
}

const notes = () => loaderWith(notesTool("NotesList", true), notesTool("NotesAdd", false))

function round(loader: PluginLoader, name: string, mode: string | null) {
  const modeManager = new ModeManager([ASK], mode, "dark")
  modeManager.bindSyntheticText(TEXT)
  const block: ToolUseBlock = { type: "tool_use", id: `tu_${name}`, name, input: {} }
  return executeToolRound(block, {
    loader,
    modeManager,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model: "test-model",
    store: null,
    lifecycle: NOOP_LIFECYCLE,
  })
}

describe("tool round with the group @writes", () => {
  beforeAll(() => mkdirSync(HOME, { recursive: true }))
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

  test("ASK refuses NotesAdd before it runs, and NotesList runs", async () => {
    const loader = await notes()
    ran.length = 0
    const add = await round(loader, "NotesAdd", "ask")
    const list = await round(loader, "NotesList", "ask")
    expect(ran).toEqual(["NotesList"])
    expect(add.is_error).toBe(true)
    expect(String(add.content)).toContain("group hint")
    expect(String(list.content)).toContain("NotesList ran")
  })

  test("with no mode NotesAdd runs", async () => {
    const loader = await notes()
    ran.length = 0
    await round(loader, "NotesAdd", null)
    expect(ran).toEqual(["NotesAdd"])
  })

  test("the Mode result names the members of a group that a rule uses", async () => {
    const out = await round(await notes(), "Mode", "ask")
    expect(String(out.content)).toContain('"groups"')
    expect(JSON.parse(String(out.content)).permissions.groups).toEqual({ "@writes": ["NotesAdd"] })
  })

  test("the Mode result has no groups key with no active mode", async () => {
    const out = await round(await notes(), "Mode", null)
    expect(String(out.content)).not.toContain("groups")
  })
})

describe("loader facts", () => {
  beforeAll(() => mkdirSync(HOME, { recursive: true }))
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

  test("toolReadOnly gives true, false or undefined", async () => {
    const loader = await loaderWith(
      notesTool("NotesList", true),
      notesTool("NotesAdd", false),
      notesTool("Plain"),
    )
    expect(["NotesList", "NotesAdd", "Plain", "Nope"].map((n) => loader.toolReadOnly(n))).toEqual([
      true,
      false,
      undefined,
      undefined,
    ])
  })

  test("writeToolNames reads the index at each call", async () => {
    const loader = await loaderWith(notesTool("NotesList", true))
    expect(loader.writeToolNames()).toEqual([])
    loader.registerDynamicTools("notes", [notesTool("NotesAdd", false)])
    expect(loader.writeToolNames()).toEqual(["NotesAdd"])
  })

  test("the tool list for the model is the same bytes with and without readOnly", async () => {
    const plain = await loaderWith(notesTool("NotesList"), notesTool("NotesAdd"))
    expect(JSON.stringify((await notes()).getExtraTools())).toBe(
      JSON.stringify(plain.getExtraTools()),
    )
  })
})
