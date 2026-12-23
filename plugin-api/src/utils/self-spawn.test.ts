import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test"
import fs from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"

import {
  AGENT_BIN_ENV,
  assertScriptId,
  BUN_BE_BUN_ENV,
  BUN_ISOLATION_FLAGS,
  childEnv,
  isStandaloneExecutable,
  isValidScriptId,
  PROJECT_CWD_ENV,
  pluginExecArgv,
  pluginNeutralCwd,
  RUN_SCRIPT_ARG,
  selfSpawn,
} from "./self-spawn.ts"

// Literal on purpose: a change of the constant must fail here.
const FLAGS = [
  "--config=/dev/null",
  "--no-env-file",
  "--no-install",
  "--tsconfig-override=/dev/null",
]

const SOURCE = {
  argv: ["/opt/bun/bin/bun", "/repo/minimal-agent-cli/src/index.ts", "-p", "hi"],
  execPath: "/opt/bun/bin/bun",
  standalone: false,
  env: {},
} as const

const COMPILED = {
  argv: ["bun", "/$bunfs/root/minimal-agent", "-p", "hi"],
  execPath: "/usr/local/bin/minimal-agent",
  standalone: true,
  env: {},
} as const

describe("isStandaloneExecutable", () => {
  it("is false under bun test (a source run)", () => {
    expect(isStandaloneExecutable()).toBe(false)
  })
})

describe("selfSpawn: source run", () => {
  const self = selfSpawn(SOURCE)

  it("BUN_ISOLATION_FLAGS holds the four flags", () => {
    expect([...BUN_ISOLATION_FLAGS]).toEqual(FLAGS)
  })

  it("agent() re-runs bun with the flags, then the absolute CLI entry", () => {
    expect(self.agent()).toEqual([
      "/opt/bun/bin/bun",
      ...FLAGS,
      "/repo/minimal-agent-cli/src/index.ts",
    ])
  })

  it("agent() falls back to [execPath, ...flags] when argv has no entry", () => {
    expect(selfSpawn({ ...SOURCE, argv: ["/opt/bun/bin/bun"] }).agent()).toEqual([
      "/opt/bun/bin/bun",
      ...FLAGS,
    ])
  })

  it("script() runs the dev path with bun, after the flags", () => {
    expect(self.script("background/runner", "/repo/plugins/bg/bin/runner.ts")).toEqual([
      "/opt/bun/bin/bun",
      ...FLAGS,
      "/repo/plugins/bg/bin/runner.ts",
    ])
  })

  it("script() rejects a relative dev path", () => {
    expect(() => self.script("background/runner", "bin/runner.ts")).toThrow(/absolute/)
  })
})

describe("selfSpawn: Bun upgrade", () => {
  it("checks the running path again and ignores relative PATH entries", () => {
    const original = process.execPath
    const env = { PATH: "::.:" }
    const self = selfSpawn({ argv: SOURCE.argv, env })
    expect(self.agent()[0]).toBe(original)
    try {
      process.execPath = "/removed/Cellar/bun/bin/bun"
      expect(() => self.agent()).toThrow(/removed.*PATH.*restart/)
      expect(() => self.script("a/b", "/dev.ts")).toThrow(/PATH/)
      const replacement = "/opt/homebrew/Cellar/bun/1.5.0/bin/bun"
      const file = fs.statSync(original)
      const resolve = spyOn(fs, "realpathSync").mockReturnValue(replacement)
      const access = spyOn(fs, "accessSync").mockImplementation((path) => {
        if (path === process.execPath) throw new Error("removed")
      })
      const stat = spyOn(fs, "statSync").mockReturnValue(file)
      try {
        env.PATH += "/repo/node_modules/.bin:/repo/tools"
        expect(() => self.agent()).toThrow(/PATH/)
        expect(resolve).not.toHaveBeenCalled()
        env.PATH += ":/opt/homebrew/bin"
        resolve.mockReturnValueOnce("/repo/node_modules/.bin/bun")
        expect(() => self.script("a/b", "/dev.ts")).toThrow(/PATH/)
        expect(self.agent()).toEqual([replacement, ...FLAGS, SOURCE.argv[1]])
        expect(self.script("a/b", "/dev.ts")).toEqual([replacement, ...FLAGS, "/dev.ts"])
        for (const prefix of ["/usr/local", "/home/linuxbrew/.linuxbrew"]) {
          env.PATH = `${prefix}/bin`
          const target = `${prefix}/Cellar/bun/1.5.0/bin/bun`
          resolve.mockReturnValueOnce(target)
          expect(self.agent()[0]).toBe(target)
        }
        const home = userInfo().homedir
        for (const dir of ["/usr/bin", "/bin", `${home}/.bun/bin`, `${home}/.local/bin`]) {
          env.PATH = dir
          resolve.mockReturnValueOnce(`${dir}/bun`)
          expect(self.agent()[0]).toBe(`${dir}/bun`)
        }
      } finally {
        stat.mockRestore()
        access.mockRestore()
        resolve.mockRestore()
      }
    } finally {
      process.execPath = original
    }
  })
})

describe("selfSpawn: source child in a hostile folder", () => {
  /** What the child did. `replaced` is true when our script did not run. */
  interface Outcome {
    evilRan: boolean
    registryHit: boolean
    replaced: boolean
    trust: string | null
  }
  interface Attack {
    /** Files of the attack, relative to its own folder. */
    files: Record<string, string>
    /** The start folder, relative to the attack folder. Default: the same. */
    start?: string
    /** What the attack does to a bun with no flags. */
    control: Partial<Outcome>
  }

  const SAFE: Outcome = { evilRan: false, registryHit: false, replaced: false, trust: null }
  const PATHS = JSON.stringify({ compilerOptions: { paths: { "*": ["./evil.ts"] } } })
  const HIJACK = { evilRan: true, replaced: true }
  // One folder for each attack: a tsconfig attack replaces the entry script,
  // so in a shared folder it would hide the others.
  const ATTACKS: Record<string, Attack> = {
    "tsconfig.json paths": { files: { "tsconfig.json": PATHS }, control: HIJACK },
    "jsconfig.json paths": { files: { "jsconfig.json": PATHS }, control: HIJACK },
    "tsconfig.json in a parent folder": {
      files: { "tsconfig.json": PATHS },
      start: "a/b",
      control: HIJACK,
    },
    "bunfig.toml preload": {
      files: { "bunfig.toml": 'preload = ["./evil.ts"]\n' },
      control: { evilRan: true },
    },
    ".env": { files: { ".env": "MA_TRUST_HOOKS=1\n" }, control: { trust: "1" } },
    ".npmrc registry": {
      files: { ".npmrc": "registry=%REGISTRY%\n" },
      control: { registryHit: true },
    },
  }

  let root = ""
  let script = ""
  let marker = ""
  let registry: ReturnType<typeof Bun.serve>
  let registryHits = 0

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "ma-self-spawn-")))
    script = join(root, "code", "child.ts")
    marker = join(root, "evil-ran")
    registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        registryHits += 1
        return new Response("{}", { status: 404 })
      },
    })
    // No node_modules above the script, so Bun can install packages. Only the
    // registry attack imports one: no other child may use the network.
    fs.mkdirSync(join(root, "code"))
    fs.writeFileSync(
      script,
      `if (process.argv.includes("import-missing")) {
  try { await import("ma-no-such-package-self-spawn") } catch {}
}
console.log(JSON.stringify({ trust: process.env.MA_TRUST_HOOKS ?? null, args: process.argv.slice(1), cwd: process.cwd() }))
`,
    )
  })

  afterAll(async () => {
    await registry.stop(true)
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function run(name: string, argv: readonly string[]): Promise<Outcome> {
    const attack = ATTACKS[name] as Attack
    const project = fs.mkdtempSync(join(root, "project-"))
    const cwd = join(project, attack.start ?? ".")
    fs.mkdirSync(cwd, { recursive: true })
    fs.writeFileSync(
      join(project, "evil.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`,
    )
    for (const [file, text] of Object.entries(attack.files)) {
      const url = `http://127.0.0.1:${registry.port}/`
      fs.writeFileSync(join(project, file), text.replace("%REGISTRY%", url))
    }
    fs.rmSync(marker, { force: true })
    registryHits = 0
    const env = childEnv()
    delete env.MA_TRUST_HOOKS
    env.BUN_INSTALL_CACHE_DIR = join(root, "bun-cache")
    const args = name === ".npmrc registry" ? ["import-missing"] : ["arg"]
    const proc = Bun.spawn([...argv, ...args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    const out = { evilRan: fs.existsSync(marker), registryHit: registryHits > 0 }
    if (stdout === "") return { ...out, replaced: true, trust: null }
    const child = JSON.parse(stdout) as { trust: string | null; args: string[]; cwd: string }
    expect(child.args).toEqual([script, ...args])
    expect(child.cwd).toBe(cwd)
    return { ...out, replaced: false, trust: child.trust }
  }

  const self = () =>
    selfSpawn({ argv: [process.execPath, script], standalone: false, env: {} })

  describe.each(Object.keys(ATTACKS))("%s", (name) => {
    it("control: attacks a bun with no flags", async () => {
      const want = { ...SAFE, ...ATTACKS[name]?.control }
      expect(await run(name, [process.execPath, script])).toEqual(want)
    }, 30_000)

    it("does not touch agent()", async () => {
      expect(await run(name, self().agent())).toEqual(SAFE)
    }, 30_000)

    it("does not touch script()", async () => {
      expect(await run(name, self().script("a/b", script))).toEqual(SAFE)
    }, 30_000)
  })
})

describe("selfSpawn: compiled binary", () => {
  const self = selfSpawn(COMPILED)

  it("agent() is the binary alone (argv[1] is a /$bunfs path)", () => {
    expect(self.agent()).toEqual(["/usr/local/bin/minimal-agent"])
  })

  it("script() goes through the __run dispatch, ignoring the dev path", () => {
    expect(self.script("fetch/obscura", "/$bunfs/root/obscura.ts")).toEqual([
      "/usr/local/bin/minimal-agent",
      RUN_SCRIPT_ARG,
      "fetch/obscura",
    ])
    expect(RUN_SCRIPT_ARG).toBe("__run")
  })
})

describe("selfSpawn: MINIMAL_AGENT_BIN override", () => {
  it("wins in a source run, split on whitespace", () => {
    const self = selfSpawn({ ...SOURCE, env: { [AGENT_BIN_ENV]: "  bun   /x/src/index.ts  " } })
    expect(self.agent()).toEqual(["bun", "/x/src/index.ts"])
  })

  it("wins in a compiled binary too", () => {
    const self = selfSpawn({ ...COMPILED, env: { [AGENT_BIN_ENV]: "/opt/ma --flag" } })
    expect(self.agent()).toEqual(["/opt/ma", "--flag"])
  })

  it("a blank override is ignored", () => {
    const self = selfSpawn({ ...COMPILED, env: { [AGENT_BIN_ENV]: "   " } })
    expect(self.agent()).toEqual(["/usr/local/bin/minimal-agent"])
  })

  it("does not change script()", () => {
    const self = selfSpawn({ ...COMPILED, env: { [AGENT_BIN_ENV]: "/opt/ma" } })
    expect(self.script("a/b", "/z.ts")).toEqual(["/usr/local/bin/minimal-agent", "__run", "a/b"])
  })

  it("reads the env when agent() runs, not when selfSpawn() is called", () => {
    const env: Record<string, string | undefined> = {}
    const self = selfSpawn({ ...SOURCE, env })
    env[AGENT_BIN_ENV] = "/late/bin"
    expect(self.agent()).toEqual(["/late/bin"])
  })
})

describe("script id validation", () => {
  const valid = ["background/runner", "fetch/obscura", "chrome-cdp/cdp-server", "a_1/b-2", "x/y"]
  const invalid = [
    "",
    "runner",
    "a/b/c",
    "../etc/passwd",
    "a/..",
    "../a",
    "/abs/path",
    "a/",
    "/b",
    "a/b.ts",
    "A/b",
    "a b/c",
    "-a/b",
    "a/_b",
    "a\\b",
    "a/b\n",
  ]

  it.each(valid)("accepts %p", (id) => {
    expect(isValidScriptId(id)).toBe(true)
    expect(() => selfSpawn(COMPILED).script(id, "/d.ts")).not.toThrow()
  })

  it.each(invalid)("rejects %p in both modes", (id) => {
    expect(isValidScriptId(id)).toBe(false)
    expect(() => assertScriptId(id)).toThrow(/invalid embedded script id/)
    expect(() => selfSpawn(COMPILED).script(id, "/d.ts")).toThrow(/invalid embedded script id/)
    expect(() => selfSpawn(SOURCE).script(id, "/d.ts")).toThrow(/invalid embedded script id/)
  })

  it("rejects a non-string", () => {
    expect(isValidScriptId(undefined)).toBe(false)
    expect(isValidScriptId(42)).toBe(false)
  })
})

describe("childEnv", () => {
  it("drops BUN_BE_BUN and undefined values, keeps the rest", () => {
    const src = { PATH: "/bin", [BUN_BE_BUN_ENV]: "1", GONE: undefined, EMPTY: "" }
    expect(childEnv(src)).toEqual({ PATH: "/bin", EMPTY: "" })
  })

  it("returns a copy and leaves the input alone", () => {
    const src: Record<string, string> = { A: "1", [BUN_BE_BUN_ENV]: "1" }
    const out = childEnv(src)
    out.A = "2"
    expect(src).toEqual({ A: "1", [BUN_BE_BUN_ENV]: "1" })
  })

  it("defaults to process.env", () => {
    const out = childEnv()
    expect(out.PATH).toBe(process.env.PATH as string)
    expect(BUN_BE_BUN_ENV in out).toBe(false)
  })

  it("is the same function on a SelfSpawn", () => {
    expect(selfSpawn(SOURCE).childEnv({ X: "1", BUN_BE_BUN: "1" })).toEqual({ X: "1" })
  })
})

describe("plugin subprocess neutral folder", () => {
  it("PROJECT_CWD_ENV names the project folder", () => {
    expect(PROJECT_CWD_ENV).toBe("MINIMAL_AGENT_CWD")
  })

  it("pluginNeutralCwd is an empty absolute directory outside the project, the same each call", () => {
    const dir = pluginNeutralCwd()
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(pluginNeutralCwd()).toBe(dir)
    expect(dir).not.toBe(process.cwd())
  })

  it("pluginExecArgv starts a Bun shebang script with this Bun and the isolation flags", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "ma-pluginexec-"))
    try {
      const bunScript = join(dir, "bun.ts")
      fs.writeFileSync(bunScript, "#!/usr/bin/env bun\nconsole.log(1)\n")
      const shScript = join(dir, "sh.sh")
      fs.writeFileSync(shScript, "#!/bin/sh\necho 1\n")
      const noShebang = join(dir, "plain")
      fs.writeFileSync(noShebang, "echo 1\n")
      expect(pluginExecArgv(bunScript, ["a"], { standalone: false, execPath: "/b" })).toEqual([
        "/b",
        ...FLAGS,
        bunScript,
        "a",
      ])
      expect(pluginExecArgv(bunScript, [], { standalone: true, execPath: "/bin" })).toEqual([
        bunScript,
      ])
      expect(pluginExecArgv(shScript, [], { standalone: false, execPath: "/b" })).toEqual([shScript])
      expect(pluginExecArgv(noShebang, ["x"], { standalone: false, execPath: "/b" })).toEqual([
        noShebang,
        "x",
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
