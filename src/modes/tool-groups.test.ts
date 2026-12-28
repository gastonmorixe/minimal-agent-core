/**
 * The mode group `@writes`: tools whose `readOnly` value is `false`. The
 * tests use the neutral tools `NotesList` (reads) and `NotesAdd` (changes).
 *
 * @module modes/tool-groups.test
 */

import { describe, expect, test } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import type { LogEvent } from "../bus/diagnostic-bus.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { ManifestMode } from "../plugins/types.ts"

import { ModeManager, type ModeUserOverride } from "./modes.ts"

const MODE_HINT = "Give the change as a diff."
const GROUP_HINT = "This mode does not allow a tool that can change data."

const ASK: ManifestMode = {
  id: "ask",
  label: "ASK",
  refusalHint: MODE_HINT,
  permissions: [
    { tool: "*", allow: true },
    { tool: "Edit", allow: false },
    { tool: "Write", allow: false },
    { tool: "@writes", allow: false, refusalHint: GROUP_HINT },
  ],
}

/** Gives the hint fact back, so a test needs no text plugin. */
const TEXT = {
  resolve: (_kind: string, facts: Record<string, unknown>) => String(facts.hint ?? ""),
} as unknown as SyntheticTextResolver

/** The `readOnly` value of each tool. A tool that is not here has none. */
const READ_ONLY: Record<string, boolean | undefined> = { NotesList: true, NotesAdd: false }

function manager(mode: ManifestMode, user?: ModeUserOverride["permissions"]): ModeManager {
  const mm = new ModeManager([mode], mode.id, "dark", undefined, () =>
    user ? { permissions: user } : null,
  )
  mm.bindSyntheticText(TEXT)
  return mm
}

/** The tools of `names` that the active mode lets run. */
function allowed(mm: ModeManager, names: readonly string[]): string[] {
  return names.filter((n) => mm.isToolAllowed(n, {}, READ_ONLY[n]).allowed)
}

const TOOLS = ["Read", "Bash", "Edit", "Write", "NotesList", "NotesAdd"]

describe("rule order: exact name, group, wildcard", () => {
  test("ASK refuses a readOnly:false tool and lets the other tools run", () => {
    expect(allowed(manager(ASK), TOOLS)).toEqual(["Read", "Bash", "NotesList"])
  })

  test("a tool with no value is in no group", () => {
    expect(manager(ASK).isToolAllowed("PluginTool", {}, undefined)).toEqual({ allowed: true })
  })

  test("an exact name wins over the group, in the two directions", () => {
    const open: ManifestMode = {
      id: "m",
      permissions: [
        { tool: "@writes", allow: false },
        { tool: "NotesAdd", allow: true },
        { tool: "*", allow: true },
      ],
    }
    expect(allowed(manager(open), ["NotesAdd"])).toEqual(["NotesAdd"])
    const shut: ManifestMode = {
      id: "m",
      permissions: [
        { tool: "@writes", allow: true },
        { tool: "NotesAdd", allow: false },
      ],
    }
    expect(allowed(manager(shut), ["NotesAdd"])).toEqual([])
    expect(manager(shut).isToolAllowed("OtherAdd", {}, false)).toEqual({ allowed: true })
  })

  test("no active mode: no gate", () => {
    const mm = new ModeManager([ASK], null)
    expect(mm.isToolAllowed("NotesAdd", {}, false)).toEqual({ allowed: true })
  })
})

describe("refusal hint", () => {
  const message = (name: string): string => {
    const r = manager(ASK).isToolAllowed(name, {}, READ_ONLY[name])
    return r.allowed ? "" : r.message
  }

  test("the hint of the rule wins over the hint of the mode", () => {
    expect(message("NotesAdd")).toContain(GROUP_HINT)
    expect(message("NotesAdd")).not.toContain(MODE_HINT)
  })

  test("a rule with no hint keeps the hint of the mode", () => {
    expect(message("Edit")).toContain(MODE_HINT)
  })
})

describe("user config", () => {
  const cases: [string, NonNullable<ModeUserOverride["permissions"]>, string[]][] = [
    [
      "allow [*, NotesAdd] opens one tool",
      { allow: ["*", "NotesAdd"] },
      ["Read", "Bash", "NotesList", "NotesAdd"],
    ],
    [
      "allow [*, Edit] opens one tool",
      { allow: ["*", "Edit"] },
      ["Read", "Bash", "Edit", "NotesList"],
    ],
    ["allow [Edit] stays a whitelist", { allow: ["Edit"] }, ["Edit"]],
    ["allow [@writes] is a whitelist", { allow: ["@writes"] }, ["NotesAdd"]],
    [
      "allow [*, @writes] opens the group",
      { allow: ["*", "@writes"] },
      ["Read", "Bash", "NotesList", "NotesAdd"],
    ],
    [
      "deny [Bash] keeps the group rule",
      { deny: ["Bash"] },
      ["Read", "Edit", "Write", "NotesList"],
    ],
    [
      "allow [*] with a deny keeps the group rule",
      { allow: ["*"], deny: ["Bash"] },
      ["Read", "Edit", "Write", "NotesList"],
    ],
    ["deny [] refuses nothing", { deny: [] }, TOOLS],
    [
      "deny wins for the same name",
      { allow: ["*", "Edit"], deny: ["Edit"] },
      ["Read", "Bash", "Write", "NotesList"],
    ],
  ]
  for (const [name, user, want] of cases) {
    test(name, () => {
      expect(allowed(manager(ASK, user), TOOLS)).toEqual(want)
    })
  }

  test("a user deny wins over a shipped allow of the same name", () => {
    expect(allowed(manager(ASK, { deny: ["*"] }), TOOLS)).toEqual([])
    const narrow: ManifestMode = {
      id: "m",
      permissions: [
        { tool: "Read", allow: true },
        { tool: "Bash", allow: true },
      ],
    }
    expect(allowed(manager(narrow, { deny: ["Bash"] }), TOOLS)).toEqual(["Read"])
  })

  test("a user deny of the group keeps the shipped hint", () => {
    const r = manager(ASK, { deny: ["@writes"] }).isToolAllowed("NotesAdd", {}, false)
    expect(r.allowed ? "" : r.message).toContain(GROUP_HINT)
  })
})

describe("unknown group", () => {
  test("it matches nothing and gives one warning", () => {
    const events: LogEvent[] = []
    const mode: ManifestMode = {
      id: "m",
      permissions: [
        { tool: "*", allow: true },
        { tool: "@write", allow: false },
      ],
    }
    const diagnostics = createDiagnostics({ emit: (e) => events.push(e) })
    const mm = new ModeManager([mode], "m", "dark", undefined, undefined, undefined, diagnostics)
    expect(mm.isToolAllowed("NotesAdd", {}, false)).toEqual({ allowed: true })
    mm.isToolAllowed("NotesAdd", {}, false)
    expect(events.map((e) => e.source)).toEqual(["modes.unknown-tool-group"])
  })
})

describe("policy snapshot", () => {
  test("it has the members of the group that the caller gives", () => {
    expect(manager(ASK).policySnapshot(["NotesAdd"]).writes).toEqual(["NotesAdd"])
    expect(manager(ASK).policySnapshot([]).writes).toEqual([])
  })
})
