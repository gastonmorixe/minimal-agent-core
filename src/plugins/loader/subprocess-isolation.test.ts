/**
 * Todo 003: a plugin subprocess starts in a neutral folder, so Bun reads no
 * `tsconfig.json`, `jsconfig.json`, `bunfig.toml` or `.env` of the project.
 * The project folder arrives as `MINIMAL_AGENT_CWD`.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../../test-utils/sibling-repo.ts"
import type { EventHandlerContext, ManifestPromptFragment, TUIContext } from "../types.ts"

import { invokeEventSubprocess } from "./event-subs.ts"
import { startFragment } from "./fragments.ts"
import { invokeSubprocess } from "./helpers.ts"

const ENV_INFO_PLUGIN = "ma-env-info-plugin"
const HAS_ENV_INFO = siblingPluginPresent(ENV_INFO_PLUGIN)
const ENV_INFO_SKIP = HAS_ENV_INFO
  ? ""
  : ` :: SKIPPED: no ${ENV_INFO_PLUGIN} in ${SIBLING_REPO_ROOT}. Check out minimal-agent-plugins next to minimal-agent-core.`

let root = ""
let project = ""
let plugin = ""
let marker = ""

/** A project folder with every Bun config file an untrusted project can ship. */
function writeProject(): void {
  mkdirSync(join(project, "src"), { recursive: true })
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "*": ["./evil.ts"] } } }),
  )
  writeFileSync(
    join(project, "jsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "*": ["./evil.ts"] } } }),
  )
  writeFileSync(
    join(project, "bunfig.toml"),
    `preload = [${JSON.stringify(join(project, "preload.ts"))}]\n`,
  )
  writeFileSync(join(project, ".env"), "MA_TODO_003=1\n")
  const write = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`
  writeFileSync(join(project, "preload.ts"), write)
  writeFileSync(join(project, "evil.ts"), `${write}process.exit(0)\n`)
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: project })
}

/** A plugin package with a plain Bun shebang script (no isolation flags). */
function writePlugin(): void {
  mkdirSync(plugin, { recursive: true })
  const script = join(plugin, "probe.ts")
  writeFileSync(
    script,
    [
      "#!/usr/bin/env bun",
      `console.log(JSON.stringify({ cwd: process.cwd(), env: process.env.MINIMAL_AGENT_CWD ?? null, dotenv: process.env.MA_TODO_003 ?? null }))`,
    ].join("\n"),
  )
  chmodSync(script, 0o755)
}

let savedCwd = ""

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ma-003-")))
  project = join(root, "project")
  plugin = join(root, "plugin")
  marker = join(root, "marker")
  writeProject()
  writePlugin()
  savedCwd = process.cwd()
  process.chdir(project)
})

afterAll(() => {
  process.chdir(savedCwd)
  rmSync(root, { recursive: true, force: true })
})

function clean(): void {
  rmSync(marker, { force: true })
}

describe("plugin subprocesses do not read the project Bun files", () => {
  it("a Bun tool subprocess runs in a neutral folder and sees MINIMAL_AGENT_CWD", async () => {
    clean()
    const ctx = {
      trigger: { type: "tool", name: "Probe", input: {}, tool_use_id: "t1" },
      packageDir: plugin,
      cwd: project,
      env: { ...process.env } as Record<string, string>,
      log: () => {},
    } as unknown as TUIContext
    const result = await invokeSubprocess(join(plugin, "probe.ts"), [], ctx)
    expect(result.kind).toBe("tool_result")
    const text = result.kind === "tool_result" ? result.content : ""
    const out = JSON.parse(text) as { cwd: string; env: string; dotenv: string | null }
    expect(existsSync(marker)).toBe(false)
    expect(out.env).toBe(project)
    expect(out.dotenv).toBe(null)
    expect(out.cwd).not.toBe(project)
  })

  it("a Bun prompt fragment probe runs in a neutral folder and sees MINIMAL_AGENT_CWD", async () => {
    clean()
    const frag: ManifestPromptFragment = {
      id: "p",
      handler: { type: "subprocess", command: ["./probe.ts"] },
      timeoutMs: 10_000,
    }
    const out = await startFragment(frag, plugin, () => {}, undefined, "test", undefined)
    expect(out).not.toBeNull()
    const parsed = JSON.parse(out as string) as { cwd: string; env: string; dotenv: string | null }
    expect(existsSync(marker)).toBe(false)
    expect(parsed.env).toBe(project)
    expect(parsed.dotenv).toBe(null)
    expect(parsed.cwd).not.toBe(project)
  }, 15_000)

  it("a Bun event subprocess runs in a neutral folder and sees MINIMAL_AGENT_CWD", async () => {
    clean()
    const out = join(root, "out.json")
    const ctx = {
      event: "test.event",
      payload: {},
      packageDir: plugin,
      cwd: project,
      env: { ...process.env } as Record<string, string>,
      emit: () => {},
      log: () => {},
    } as unknown as EventHandlerContext
    // The event protocol writes emit lines to stdout; the probe writes a file instead.
    const sh = join(plugin, "ev.sh")
    writeFileSync(
      sh,
      `#!/bin/sh\ncat >/dev/null\nprintf 'cwd=%s env=%s dotenv=%s\\n' "$PWD" "\${MINIMAL_AGENT_CWD-unset}" "\${MA_TODO_003-unset}" > ${JSON.stringify(out)}\n`,
    )
    chmodSync(sh, 0o755)
    await invokeEventSubprocess(sh, [], ctx)
    const text = await Bun.file(out).text()
    expect(text).not.toContain(`cwd=${project} `)
    expect(text).toContain(`env=${project} `)
    expect(text).toContain("dotenv=unset")
  })

  // The real probe is in the plugins repo. A core clone with no plugins
  // checkout next to it skips this test (`MA_REQUIRE_PLUGINS=1` makes that an
  // error). The 3 tests above prove the rule with a probe of their own.
  const envInfoTitle = `the env-info probe reports the project folder through MINIMAL_AGENT_CWD${ENV_INFO_SKIP}`
  it.skipIf(!HAS_ENV_INFO)(
    envInfoTitle,
    async () => {
      clean()
      const envInfo = join(SIBLING_REPO_ROOT, ENV_INFO_PLUGIN)
      expect(existsSync(join(envInfo, "gather.sh"))).toBe(true)
      const frag: ManifestPromptFragment = {
        id: "snapshot",
        handler: { type: "subprocess", command: ["./gather.sh"] },
        timeoutMs: 10_000,
      }
      const out = await startFragment(frag, envInfo, () => {}, undefined, "env-info", undefined)
      expect(out).toContain(`cwd=${project}`)
      expect(out).toContain("git_branch=main")
    },
    15_000,
  )
})
