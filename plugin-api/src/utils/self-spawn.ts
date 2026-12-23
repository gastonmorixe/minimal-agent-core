/**
 * How minimal-agent starts another copy of itself, the same way from source
 * and from a `bun build --compile` binary.
 *
 * Three things differ between the two run modes:
 *
 * | | source run (`bun src/index.ts`) | compiled binary |
 * |---|---|---|
 * | `process.argv` | `[<bun>, <abs entry .ts>, ...]` | `["bun", "/$bunfs/root/<name>", ...]` |
 * | `process.execPath` | the bun binary | the agent binary |
 * | a plugin script | a real `.ts` file on disk | an embedded module, no disk path |
 * | child argv | `[<bun>, ...flags, <script>]` | `[<binary>]` or `[<binary>, "__run", <id>]` |
 *
 * {@link selfSpawn} hides that. `agent()` is the argv prefix for a child
 * agent, and `script(id, devPath)` is the argv for a plugin entry script.
 * From source a script runs from its disk path. In a binary it runs through
 * the hidden `<binary> __run <id>` dispatch (the CLI owns it), because
 * `BUN_BE_BUN=1 <binary> /$bunfs/...` cannot load an embedded module.
 *
 * ## Why a source child gets {@link BUN_ISOLATION_FLAGS}
 *
 * Bun reads `tsconfig.json`, `bunfig.toml` and `.env` from the folder where it
 * starts, before the first line of the script. That folder is the project of
 * the user, and it can be untrusted. A child does not inherit the flags of its parent, so
 * each source argv carries them. A compiled binary does not need them.
 *
 * ## Why `childEnv` strips `BUN_BE_BUN`
 *
 * `BUN_BE_BUN=1` makes a compiled binary act as the plain `bun` CLI. Bun
 * reads it from the environment, so it leaks to every grandchild. If a user
 * command (a Bash tool call, a background job, a plugin subprocess) inherits
 * it and then starts `minimal-agent`, that binary runs as `bun` instead of
 * the agent. So any env that reaches a user command goes through
 * {@link childEnv} first.
 *
 * Every function takes its inputs as optional arguments (argv, execPath,
 * standalone flag, env), so a test drives both modes without touching the
 * real `process` globals.
 *
 * @module utils/self-spawn
 */

import fs from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"

function executable(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.X_OK)
    return fs.statSync(path).isFile()
  } catch {
    return false
  }
}

function trustedUserBun(path: string): boolean {
  try {
    // Use the account directory, not HOME or BUN_INSTALL from the environment.
    const home = userInfo().homedir
    return isAbsolute(home) && (path === join(home, ".bun/bin/bun") || path === join(home, ".local/bin/bun"))
  } catch {
    return false
  }
}

function trustedBun(path: string): boolean {
  return (
    path === "/usr/bin/bun" ||
    path === "/bin/bun" ||
    trustedUserBun(path) ||
    /^\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/(?:opt\/bun\/|Cellar\/bun\/[0-9][\w.+-]*\/)?bin\/bun$/.test(path)
  )
}

// Homebrew can remove the running Bun version between two child launches.
function sourceBun(opts: SelfSpawnOptions): string {
  if (opts.execPath !== undefined) return opts.execPath
  const current = process.execPath
  if (executable(current)) return current

  // PATH can include absolute project directories. Check both ends of each link.
  const path = (opts.env ?? process.env).PATH ?? ""
  for (const dir of path.split(delimiter)) {
    const candidate = join(dir, "bun")
    if (!trustedBun(candidate)) continue
    try {
      const target = fs.realpathSync(candidate)
      if (trustedBun(target) && executable(target)) return target
    } catch {
      // Skip missing or broken links.
    }
  }
  throw new Error(
    `Cannot run Bun at ${current}. Check the system or Homebrew Bun installation on PATH and restart minimal-agent.`,
  )
}

/** The env var that turns a compiled Bun binary into the plain `bun` CLI. */
export const BUN_BE_BUN_ENV = "BUN_BE_BUN"

/**
 * The Bun flags that keep a source run away from the files of the folder
 * where it starts. Without them, an untrusted project runs its own code or
 * sets env variables with no trust prompt:
 *
 * - `--config=/dev/null`: no project `bunfig.toml` (its `preload` runs code).
 * - `--no-env-file`: no project `.env`.
 * - `--no-install`: no automatic package install, for which a project
 *   `.npmrc` can name the registry.
 * - `--tsconfig-override=/dev/null`: no project `tsconfig.json` or
 *   `jsconfig.json`, also not from a parent folder. Its `paths` can map even
 *   the absolute path of the script to a file of the project. The override
 *   also applies to the script and its imports, so code that runs from source
 *   cannot use `paths` or other options of its own `tsconfig.json`.
 *
 * All four are necessary, and a new Bun version can read more files. The
 * tests start a real child against each attack, one folder for each.
 *
 * Put them BEFORE the script path: after it, they are arguments of the
 * script. The `=` is mandatory. Bun shows them in `process.execArgv`, not in
 * `process.argv`.
 */
export const BUN_ISOLATION_FLAGS: readonly string[] = [
  "--config=/dev/null",
  "--no-env-file",
  "--no-install",
  "--tsconfig-override=/dev/null",
]

/**
 * The env var that overrides the child-agent argv (whitespace-separated, for
 * example `"/path/to/minimal-agent"`). Kept from the sub-agents plugin. The
 * value is used as it is: an override that starts `bun` must carry
 * {@link BUN_ISOLATION_FLAGS} itself, before the script path.
 */
export const AGENT_BIN_ENV = "MINIMAL_AGENT_BIN"

/**
 * The env var that carries the project folder (the agent cwd) to a plugin
 * subprocess. A plugin subprocess starts in a neutral folder (see
 * {@link pluginNeutralCwd}) so Bun reads no `tsconfig.json`, `jsconfig.json`,
 * `bunfig.toml` or `.env` of the project. A probe that needs the project
 * reads this variable instead of `$PWD`.
 */
export const PROJECT_CWD_ENV = "MINIMAL_AGENT_CWD"

/**
 * The env var that names the plugin package dir to a subprocess started in
 * the neutral folder.
 */
export const PLUGIN_DIR_ENV = "TUI_PLUGIN_DIR"

let neutralDir: string | undefined

/**
 * A neutral folder to start plugin subprocesses in: a fresh empty directory
 * under the system temp dir, made once per process. It has no Bun config
 * files and no project above it.
 */
export function pluginNeutralCwd(): string {
  if (neutralDir === undefined) {
    neutralDir = fs.mkdtempSync(join(tmpdir(), "minimal-agent-neutral-"))
  }
  return neutralDir
}

/** True when the first line of the file is a shebang that names Bun. */
export function hasBunShebang(path: string): boolean {
  let fd: number | undefined
  try {
    fd = fs.openSync(path, "r")
    const buf = Buffer.alloc(256)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    const first = buf.subarray(0, n).toString("utf8").split("\n", 1)[0] ?? ""
    return first.startsWith("#!") && /\bbun\b/.test(first)
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/**
 * The argv to start a plugin command `exeAbs` with `args` from
 * {@link pluginNeutralCwd}. A script with a Bun shebang is started by this
 * Bun itself with {@link BUN_ISOLATION_FLAGS} before the script path, so a
 * third-party shebang without the flags is safe too. Any other command runs
 * as it is.
 */
export function pluginExecArgv(
  exeAbs: string,
  args: readonly string[],
  opts: { readonly standalone?: boolean; readonly execPath?: string } = {},
): string[] {
  const standalone = opts.standalone ?? isStandaloneExecutable()
  if (!standalone && hasBunShebang(exeAbs)) {
    return [opts.execPath ?? process.execPath, ...BUN_ISOLATION_FLAGS, exeAbs, ...args]
  }
  return [exeAbs, ...args]
}


/** The argv word that selects the CLI's embedded-script dispatch. */
export const RUN_SCRIPT_ARG = "__run"

/**
 * The shape of an embedded script id: `<plugin-id>/<script-name>`. Each part
 * uses the plugin-id charset (`[a-z0-9][a-z0-9_-]*`), so there is exactly one
 * slash and no `.` at all (no `..`, no extension, no path).
 */
export const SCRIPT_ID_RE = /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/

/**
 * True when this code runs from a `bun build --compile` binary. Read through
 * a narrow cast: hosts typecheck this file with their own (older) bun-types,
 * which may not declare `Bun.isStandaloneExecutable`.
 */
export function isStandaloneExecutable(): boolean {
  return (Bun as { isStandaloneExecutable?: boolean }).isStandaloneExecutable === true
}

/** True when `id` is a valid embedded script id (see {@link SCRIPT_ID_RE}). */
export function isValidScriptId(id: unknown): id is string {
  return typeof id === "string" && SCRIPT_ID_RE.test(id)
}

/**
 * Throw when `id` is not a valid embedded script id.
 *
 * @throws Error naming the bad id and the expected shape.
 */
export function assertScriptId(id: unknown): asserts id is string {
  if (!isValidScriptId(id)) {
    throw new Error(
      `invalid embedded script id ${JSON.stringify(id)}: expected "<plugin-id>/<script-name>" ` +
        `with each part matching [a-z0-9][a-z0-9_-]*`,
    )
  }
}

/**
 * A copy of `env` safe to hand to a child that may run user commands: every
 * `undefined` value dropped and `BUN_BE_BUN` deleted. See the module doc.
 */
export function childEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== BUN_BE_BUN_ENV) out[key] = value
  }
  return out
}

/** Inputs of {@link selfSpawn}. Each one defaults to the running process. */
export interface SelfSpawnOptions {
  /** Default `process.argv`. `argv[1]` is the CLI entry in a source run. */
  readonly argv?: readonly string[]
  /** Default `process.execPath`: bun from source, the binary when compiled. */
  readonly execPath?: string
  /** Default {@link isStandaloneExecutable}(). */
  readonly standalone?: boolean
  /** Env read for the `MINIMAL_AGENT_BIN` override. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** How to start another minimal-agent process. See {@link selfSpawn}. */
export interface SelfSpawn {
  /**
   * The argv prefix that starts another minimal-agent. Append normal CLI
   * flags. `MINIMAL_AGENT_BIN` wins when set (split on whitespace). Else
   * `[execPath, ...BUN_ISOLATION_FLAGS, <abs cli entry>]` from source and
   * `[execPath]` compiled.
   */
  agent(): string[]
  /**
   * The argv that runs the plugin entry script `id` (`"<plugin-id>/<name>"`).
   * From source: `[execPath, ...BUN_ISOLATION_FLAGS, devPath]`, Bun runs the
   * file. Compiled: `[execPath, "__run", id]`, the CLI dispatch imports the
   * embedded module.
   * Append the script's own arguments.
   *
   * @throws Error when `id` is not a valid script id, or `devPath` is not
   *   absolute.
   */
  script(id: string, devPath: string): string[]
  /** {@link childEnv}: a copy of `env` (default `process.env`) without `BUN_BE_BUN`. */
  childEnv(env?: Readonly<Record<string, string | undefined>>): Record<string, string>
}

/**
 * Build a {@link SelfSpawn} for this process. Inputs are read when a method
 * runs, not when this is called, so a later env change is seen.
 *
 * @example
 * ```ts
 * const self = selfSpawn()
 * Bun.spawn([...self.agent(), "-p", "hi"], { env: self.childEnv() })
 * Bun.spawn(self.script("background/runner", join(import.meta.dir, "bin/runner.ts")))
 * ```
 */
export function selfSpawn(opts: SelfSpawnOptions = {}): SelfSpawn {
  const execPath = (): string => opts.execPath ?? process.execPath
  const argv = (): readonly string[] => opts.argv ?? process.argv
  const standalone = (): boolean => opts.standalone ?? isStandaloneExecutable()
  return {
    agent() {
      const override = (opts.env ?? process.env)[AGENT_BIN_ENV]?.trim()
      if (override) return override.split(/\s+/)
      if (standalone()) return [execPath()]
      const entry = argv()[1]
      const bun = sourceBun(opts)
      return entry ? [bun, ...BUN_ISOLATION_FLAGS, entry] : [bun, ...BUN_ISOLATION_FLAGS]
    },
    script(id, devPath) {
      assertScriptId(id)
      if (standalone()) return [execPath(), RUN_SCRIPT_ARG, id]
      if (typeof devPath !== "string" || !isAbsolute(devPath)) {
        throw new Error(
          `selfSpawn().script(${JSON.stringify(id)}): devPath must be absolute, got ${JSON.stringify(devPath)}`,
        )
      }
      return [sourceBun(opts), ...BUN_ISOLATION_FLAGS, devPath]
    },
    childEnv(env) {
      return childEnv(env)
    },
  }
}
