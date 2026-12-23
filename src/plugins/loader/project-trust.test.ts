/**
 * Tests for the trust check of project plugins.
 *
 * @module plugins/loader/project-trust.test
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { clearEmbeddedPlugins, registerEmbeddedPlugins } from "../source.ts"

import {
  approveProjectPlugins,
  gateProjectPlugins,
  type ProjectTrustResult,
  projectTrustPath,
  projectTrustValue,
} from "./project-trust.ts"

let dir: string
let home: string
let root: string

/** Write one plugin package below `at`. */
function plugin(at: string, id: string, code = "export default 1\n"): string {
  const pkg = join(at, id)
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, "manifest.json"), JSON.stringify({ id }))
  writeFileSync(join(pkg, "setup.ts"), code)
  return pkg
}

const gate = (project = root): ProjectTrustResult =>
  gateProjectPlugins({ embedded: [join(dir, "embedded")], project: [project] }, { agentHome: home })

/** Gate, then approve the one blocked root. */
function approve(project = root): void {
  const [blocked] = gate(project).blocked
  if (!blocked) throw new Error("nothing to approve")
  expect(approveProjectPlugins(home, blocked)).toBe(true)
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "project-trust-")))
  home = join(dir, "home")
  root = join(dir, "project", ".agents", "minimal-agent", "plugins")
  mkdirSync(root, { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("gateProjectPlugins", () => {
  it("removes a new project root and keeps the other tiers", () => {
    plugin(root, "probe")
    const result = gate()
    expect(result.roots.project).toEqual([])
    expect(result.roots.embedded).toEqual([join(dir, "embedded")])
    expect(result.blocked).toMatchObject([{ root, ids: ["probe"], replaces: [], reason: "new" }])
  })

  it("reports nothing for a root with no plugin", () => {
    expect(gate()).toEqual({
      roots: { embedded: [join(dir, "embedded")], project: [] },
      blocked: [],
    })
    expect(gate(join(dir, "absent")).blocked).toEqual([])
  })

  it("names a plugin that replaces a plugin of a different tier", () => {
    plugin(join(dir, "embedded"), "ma-tasks")
    plugin(root, "ma-tasks")
    plugin(root, "probe")
    expect(gate().blocked[0]?.replaces).toEqual(["ma-tasks"])
  })

  it("keeps an approved root, also through a different path to it", () => {
    plugin(root, "probe")
    approve()
    expect(gate()).toMatchObject({ roots: { project: [root] }, blocked: [] })
    const link = join(dir, "link")
    symlinkSync(root, link)
    expect(gate(link).roots.project).toEqual([link])
  })

  it("does not use the approval of a copy in a different folder", () => {
    plugin(root, "probe")
    approve()
    const copy = join(dir, "copy")
    plugin(copy, "probe")
    expect(gate(copy).blocked[0]?.reason).toBe("new")
  })

  const changes: Record<string, (pkg: string) => void> = {
    "a changed file": (pkg) => writeFileSync(join(pkg, "setup.ts"), "export default 2\n"),
    "a new file": (pkg) => writeFileSync(join(pkg, "x.ts"), ""),
    "a removed file": (pkg) => rmSync(join(pkg, "setup.ts")),
    "a renamed file": (pkg) => renameSync(join(pkg, "setup.ts"), join(pkg, "b.ts")),
    "a file in node_modules": (pkg) => {
      mkdirSync(join(pkg, "node_modules", "a"), { recursive: true })
      writeFileSync(join(pkg, "node_modules", "a", "index.js"), "")
    },
    "a new plugin": () => plugin(root, "second"),
  }
  for (const [name, change] of Object.entries(changes)) {
    it(`blocks an approved root after ${name}`, () => {
      const pkg = plugin(root, "probe")
      approve()
      change(pkg)
      expect(gate().roots.project).toEqual([])
      expect(gate().blocked[0]?.reason).toBe("changed")
    })
  }

  it("covers the content behind a symlink", () => {
    const pkg = plugin(root, "probe")
    const outside = join(dir, "outside.ts")
    writeFileSync(outside, "1")
    symlinkSync(outside, join(pkg, "linked.ts"))
    const real = plugin(join(dir, "elsewhere"), "linked-plugin")
    symlinkSync(real, join(root, "linked-plugin"))
    approve()
    writeFileSync(outside, "2")
    expect(gate().blocked[0]?.reason).toBe("changed")
    approve()
    writeFileSync(join(real, "setup.ts"), "changed")
    expect(gate().blocked[0]?.reason).toBe("changed")
  })

  it("ends on a symlink loop", () => {
    const pkg = plugin(root, "probe")
    symlinkSync(root, join(pkg, "loop"))
    approve()
    expect(gate().blocked).toEqual([])
  })

  it.skipIf(process.getuid?.() === 0)("blocks an unreadable file and cannot approve it", () => {
    const pkg = plugin(root, "probe")
    chmodSync(join(pkg, "setup.ts"), 0)
    const [blocked] = gate().blocked
    expect(blocked).toMatchObject({ ids: ["probe"], reason: "unreadable" })
    expect(blocked && approveProjectPlugins(home, blocked)).toBe(false)
    expect(gate().roots.project).toEqual([])
  })

  it("the value 1 keeps all roots and records nothing", () => {
    plugin(root, "probe")
    const roots = { project: [root] }
    expect(gateProjectPlugins(roots, { agentHome: home, trust: "1" }).roots).toEqual(roots)
    expect(gate().blocked).toHaveLength(1)
  })

  it("a path value trusts only that root", () => {
    plugin(root, "probe")
    const second = join(dir, "second")
    plugin(second, "probe")
    const trust = projectTrustValue(root)
    const result = gateProjectPlugins({ project: [root, second] }, { agentHome: home, trust })
    expect(result.roots.project).toEqual([root])
    expect(result.blocked.map((b) => b.root)).toEqual([second])
    for (const bad of ["", "0", "true", dir]) {
      const none = gateProjectPlugins({ project: [root] }, { agentHome: home, trust: bad })
      expect(none.roots.project).toEqual([])
    }
  })

  it("names a plugin that replaces a built-in plugin of a compiled host", () => {
    plugin(root, "fetch")
    registerEmbeddedPlugins({
      buildId: "test",
      packages: {
        "ma-fetch-plugin": { texts: { "manifest.json": '{"id":"fetch"}' }, modules: {}, files: {} },
      },
    })
    try {
      expect(gate().blocked[0]?.replaces).toEqual(["fetch"])
    } finally {
      clearEmbeddedPlugins()
    }
  })

  const outside: Record<string, object> = {
    "a handler path": { headless: { hooks: [{ handler: { path: "../../out.ts" } }] } },
    "an entry": { promptTemplate: { entry: "./a/../../../out.ts" } },
    "an absolute entry": { promptTemplate: { entry: "/tmp/out.ts" } },
    "a script": { scripts: { run: "../../out.ts" } },
    "a command": { promptFragments: [{ command: ["../../out.sh", "x"] }] },
    "a prompt file": { prompt: "../../OUT.md" },
    "a tool handler": {
      headless: {
        tools: [{ trigger: { tool: { input_schema: {} } }, handler: { path: "../../out.ts" } }],
      },
    },
    "a script with the name input_schema": { scripts: { input_schema: "../../out.ts" } },
    "an input_schema that is not in a tool": { ui: { input_schema: { path: "../../out.ts" } } },
  }
  for (const [name, extra] of Object.entries(outside)) {
    it(`refuses ${name} that leaves the root`, () => {
      const pkg = plugin(root, "probe")
      writeFileSync(join(pkg, "manifest.json"), JSON.stringify({ id: "probe", ...extra }))
      const [blocked] = gate().blocked
      expect(blocked?.reason).toBe("outside")
      expect(blocked && approveProjectPlugins(home, blocked)).toBe(false)
      expect(gate().roots.project).toEqual([])
    })
  }

  it("does not read the example values of a tool schema as paths", () => {
    const pkg = plugin(root, "probe")
    const input_schema = { type: "object", examples: [{ path: "/tmp/a.txt", entry: "../../x" }] }
    const manifest = { id: "probe", headless: { tools: [{ trigger: { tool: { input_schema } } }] } }
    writeFileSync(join(pkg, "manifest.json"), JSON.stringify(manifest))
    expect(gate().blocked[0]?.reason).toBe("new")
  })

  it("permits a path to a different package in the same root", () => {
    plugin(root, "lib")
    const pkg = plugin(root, "probe")
    const manifest = {
      id: "probe",
      description: "../../x",
      ui: { setup: { path: "../lib/setup.ts" } },
    }
    writeFileSync(join(pkg, "manifest.json"), JSON.stringify(manifest))
    expect(gate().blocked[0]?.reason).toBe("new")
  })

  it.skipIf(process.platform === "win32")("cannot approve a root with a FIFO", () => {
    const pkg = plugin(root, "probe")
    expect(Bun.spawnSync(["mkfifo", join(pkg, "pipe")]).exitCode).toBe(0)
    expect(gate().blocked[0]?.reason).toBe("unreadable")
  })

  it("blocks with no agent home", () => {
    plugin(root, "probe")
    const result = gateProjectPlugins({ project: [root] }, { agentHome: undefined })
    expect(result.roots.project).toEqual([])
    expect(result.blocked).toHaveLength(1)
  })
})

describe("the approval file", () => {
  it("is private, and keeps the approvals of other projects", () => {
    plugin(root, "probe")
    const second = join(dir, "second")
    plugin(second, "probe")
    approve()
    approve(second)
    expect(gate().blocked).toEqual([])
    expect(gate(second).blocked).toEqual([])
    expect(statSync(projectTrustPath(home)).mode & 0o777).toBe(0o600)
  })

  it("records the hash that the user saw, not a later one", () => {
    const pkg = plugin(root, "probe")
    const [seen] = gate().blocked
    writeFileSync(join(pkg, "setup.ts"), "changed after the question")
    if (seen) approveProjectPlugins(home, seen)
    expect(gate().blocked[0]?.reason).toBe("changed")
  })

  for (const text of ["", "{", "[]", "null", '{"version":2,"projects":{}}', '{"version":1}']) {
    it(`gives no approval for the bad content ${JSON.stringify(text)}`, () => {
      plugin(root, "probe")
      mkdirSync(home, { recursive: true })
      writeFileSync(projectTrustPath(home), text)
      expect(gate().blocked[0]?.reason).toBe("new")
      approve()
      expect(gate().blocked).toEqual([])
      expect(JSON.parse(readFileSync(projectTrustPath(home), "utf8")).version).toBe(1)
    })
  }
})
