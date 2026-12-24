/**
 * Filesystem + handler resolution helpers used by the plugin loader.
 * Pure functions; no class state. Split out of `src/plugins/loader.ts`
 * to keep that file under the `max-lines` lint budget.
 *
 * @module plugins/loader/helpers
 */

import { existsSync, readdirSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"

import {
  childEnv,
  PLUGIN_DIR_ENV,
  PROJECT_CWD_ENV,
  pluginExecArgv,
  pluginNeutralCwd,
} from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { consumeStreamBounded } from "../../../plugin-api/src/utils/bounded-drain.ts"
import type { SyntheticTextResolver } from "../../agent/synthetic-text.ts"
import type { Diagnostics } from "../../diagnostics/hub.ts"
import { childRegistry, registerChild } from "../../infra/child-registry.ts"
import { injectBinaryOptInArg } from "../../tools/binary-guard.ts"
import type { PluginToolConcurrency } from "../../tools/concurrency-safe.ts"
import type { PromptExpander } from "../prompt-expand.ts"
import { pluginPackageFor } from "../source.ts"
import type {
  LoadedPlugin,
  ManifestHandler,
  ResolvedHandler,
  ToolAvailability,
  ToolConcurrencySafe,
  ToolDispose,
  ToolHandler,
  ToolHandlerContext,
  ToolHandlerResult,
  ToolRecover,
} from "../types.ts"

import { parseJsonToolResult } from "./subprocess-json.ts"

/** Schema keys whose values are data, not prompt text: the walk does not enter them. */
const SCHEMA_DATA_KEYS: ReadonlySet<string> = new Set(["default", "const", "enum", "examples"])

/**
 * Render each `description` string of a JSON schema with `render`. The key
 * order stays. A schema with no change is returned as is (same object).
 */
export function expandSchemaDescriptions(
  schema: Record<string, unknown>,
  render: (text: string) => string,
): Record<string, unknown> {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const out = v.map(walk)
      return out.some((x, i) => x !== v[i]) ? out : v
    }
    if (v === null || typeof v !== "object") return v
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const y =
        k === "description" && typeof x === "string"
          ? render(x)
          : SCHEMA_DATA_KEYS.has(k)
            ? x
            : walk(x)
      if (y !== x) changed = true
      out[k] = y
    }
    return changed ? out : v
  }
  return walk(schema) as Record<string, unknown>
}

/** The trigger tool shape of {@link pluginToolDefinitionFromTrigger}. */
interface TriggerTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
  mayReturnBinary?: boolean
}

/** The model-facing definition of a plugin tool. */
interface PluginToolDef {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

/** Rendered definitions, per expander and per trigger tool object (S6 runs each turn). */
const renderedDefs = new WeakMap<PromptExpander, WeakMap<TriggerTool, PluginToolDef>>()

/**
 * Build the model-facing tool definition for a plugin tool trigger.
 * Injects the `binary` opt-in arg when the tool declared `mayReturnBinary`.
 * With `expand` (S6, design 50 §2), core renders the tool `description` and
 * each schema `description` (static prompt text). The binary opt-in arg is
 * core text and is not rendered. The result is memoized per tool object.
 * Lives here (not in loader.ts) to keep that file under the max-lines budget.
 */
export function pluginToolDefinitionFromTrigger(
  tool: TriggerTool,
  expand?: PromptExpander,
): PluginToolDef {
  if (expand === undefined) return toolDef(tool, tool.description, tool.input_schema)
  let memo = renderedDefs.get(expand)
  if (memo === undefined) {
    memo = new WeakMap()
    renderedDefs.set(expand, memo)
  }
  const hit = memo.get(tool)
  if (hit !== undefined) return hit
  const source = `tool:${tool.name}`
  const render = (text: string): string => (text === "" ? text : expand(text, { source }))
  const def = toolDef(
    tool,
    typeof tool.description === "string" ? render(tool.description) : tool.description,
    expandSchemaDescriptions(tool.input_schema, render),
  )
  memo.set(tool, def)
  return def
}

function toolDef(
  tool: TriggerTool,
  description: string,
  schema: Record<string, unknown>,
): PluginToolDef {
  return {
    name: tool.name,
    description,
    input_schema: tool.mayReturnBinary ? injectBinaryOptInArg(schema) : schema,
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Lists plugin package directories under `rootDir/sub`: every immediate
 * subdirectory containing a `manifest.json`, sorted by name. Returns `[]`
 * when the base directory does not exist, so missing plugin roots are not an
 * error. Sorting keeps first-wins collisions the same on every filesystem
 * (readdir order is sorted on APFS but not on ext4).
 */
export function discoverPackageDirs(rootDir: string, sub: string): string[] {
  const base = join(rootDir, sub)
  if (!existsSync(base) || !statSync(base).isDirectory()) return []
  const out: string[] = []
  for (const entry of readdirSync(base).sort()) {
    const full = join(base, entry)
    if (!statSync(full).isDirectory()) continue
    if (!existsSync(join(full, "manifest.json"))) continue
    out.push(full)
  }
  return out
}

/** Resolves a manifest-declared path against the package dir, passing absolute paths through untouched. */
export function resolvePath(pkgDir: string, rel: string): string {
  return isAbsolute(rel) ? rel : resolve(pkgDir, rel)
}

/**
 * Strip a single leading ATX-style top-level heading (`# ...`) from a
 * Markdown body, plus any blank lines that follow it. Used when embedding a
 * plugin's `PROMPT.md` inside a `<plugin id="...">` wrapper so the plugin id
 * doesn't appear twice (once as the XML attribute, once as a stray H1) and
 * so plugin authors don't accidentally inject a top-level heading into the
 * host system prompt's outline.
 *
 * Only the first heading is removed, and only if it is the very first
 * non-empty line. Deeper headings (`##`, `###`, ...) and headings that appear
 * later in the body are left untouched.
 */
export function stripLeadingHeading(body: string): string {
  // Tolerate a UTF-8 BOM and any leading blank lines before the heading.
  const match = body.match(/^\uFEFF?\s*#[ \t]+[^\n]*\n+/)
  if (!match) return body.trim()
  return body.slice(match[0].length).trim()
}

/**
 * Semantic role of a plugin's system-prompt contribution. Determines the
 * `<ma::sys::ROLE …>` wrapper the composer emits and the ordering group the
 * section sorts into. The role describes WHAT the content is to the model
 * (a behavioral mandate, guidance for a tool, the syntax of an inline emit
 * directive, mode-specific behavior, or session reference data) — never
 * WHICH plugin produced it. The word "plugin" never reaches the model.
 */
export type PromptRole = "behavior" | "tool" | "emit" | "mode" | "context"

/**
 * Stable render order across roles. Behavioral mandates lead (they shape
 * every response), then per-tool guidance, then inline-emit syntax, then
 * mode rules, then session-context data last. Within a role, sections sort
 * by `name` so the composed block is byte-stable for a given plugin set
 * regardless of filesystem discovery order (the system prompt sits on a
 * cache breakpoint and must not churn turn-to-turn).
 */
export const PROMPT_ROLE_ORDER: Record<PromptRole, number> = {
  behavior: 0,
  tool: 1,
  emit: 2,
  mode: 3,
  context: 4,
}

/**
 * Extract the text of a single leading ATX-style H1 (`# Heading`), trailing
 * `#` run tolerated, or `null` when the body does not open with one. Used to
 * derive a human-meaningful section `name` for `behavior`/`context` sections
 * (which have no tool/tag/mode identifier to borrow). Pairs with
 * {@link stripLeadingHeading}, which removes the same heading from the body.
 */
export function leadingHeadingText(body: string): string | null {
  const m = body.match(/^\uFEFF?\s*#[ \t]+(.*?)[ \t]*#*[ \t]*\n/)
  return m && m[1] ? m[1].trim() : null
}

/**
 * Slugify a free-form label into a tag-attribute-safe token: lowercased,
 * runs of non-alphanumerics collapsed to single hyphens, ends trimmed.
 */
export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * Infer a plugin's prompt {@link PromptRole} and section `name` from its
 * manifest shape — no manifest field required. Precedence:
 *
 * 1. declares a mode            → `mode`,  name = first mode id
 * 2. contributes ONE tool       → `tool`,  name = that tool's name
 *    contributes \>1 tool        → `tool`,  name = slug(H1 | display name)
 * 3. contributes only inline tag→ `emit`,  name = first inline-tag name
 * 4. PROMPT.md only (no frags)  → `behavior`, name = slug(H1 | display name)
 * 5. PROMPT.md + prompt fragment→ `context`,  name = slug(H1 | display name)
 *
 * For a single-tool plugin the tool name is the exact identifier the model
 * already sees in the `tools[]` array, so the section label binds the
 * guidance to the thing it describes. A multi-tool plugin ships ONE PROMPT.md
 * covering several tools (e.g. schedule = CronCreate/CronList/CronDelete,
 * sub-agents = SpawnAgent/…/StopAgent); naming the section after only the
 * first tool would understate its coverage, so it falls back to the plugin's
 * H1/display-name slug, same as a behavior section. Mode/emit names likewise
 * mirror identifiers the model sees elsewhere (mode-change signals, emit
 * syntax).
 */
export function classifyPluginPrompt(pkg: LoadedPlugin): { role: PromptRole; name: string } {
  const m = pkg.manifest
  const firstMode = m.modes?.[0]
  if (firstMode) return { role: "mode", name: firstMode.id }
  const toolHandlers = (m.tools ?? []).filter((h) => h.trigger.type === "tool")
  if (toolHandlers.length === 1) {
    const h = toolHandlers[0]
    // Narrow the union; this branch only runs for tool-trigger handlers.
    if (h.trigger.type === "tool") return { role: "tool", name: h.trigger.tool.name }
  }
  if (toolHandlers.length > 1) {
    const label = (pkg.prompt ? leadingHeadingText(pkg.prompt) : null) ?? m.name ?? m.id
    return { role: "tool", name: slugify(label) || m.id }
  }
  for (const h of m.tools ?? []) {
    if (h.trigger.type === "inline_tag") return { role: "emit", name: h.trigger.tag }
  }
  const hasFragments = (m.promptFragments?.length ?? 0) > 0
  const label = (pkg.prompt ? leadingHeadingText(pkg.prompt) : null) ?? m.name ?? m.id
  const name = slugify(label) || m.id
  return { role: hasFragments ? "context" : "behavior", name }
}

/**
 * Materializes one manifest handler declaration into an invokable
 * {@link ResolvedHandler}: imports `module` handlers (validating the default
 * export and optional `available` gate) or wraps `command` handlers in a
 * subprocess runner. Returns `null` and logs instead of throwing when the
 * module is missing or malformed, so one bad handler cannot take down the
 * plugin load.
 *
 * `text` reads the loader's synthetic text resolver at call time (the
 * loader is built after the handlers). Omitted: "" (no provider).
 */
export async function resolveHandler(
  h: ManifestHandler,
  packageDir: string,
  logger: (msg: string) => void,
  text?: () => SyntheticTextResolver | undefined,
  diagnostics?: Pick<Diagnostics, "warn">,
): Promise<ResolvedHandler | null> {
  // Disk or embedded package; a disk package reads the filesystem as before.
  const pkg = pluginPackageFor(packageDir)
  if (h.handler.type === "module") {
    const rel = h.handler.path
    const abs = pkg.resolve(rel)
    if (!pkg.hasFile(rel)) {
      logger(`${packageDir}: module handler not found: ${abs}`)
      return null
    }
    let mod: {
      default?: ToolHandler
      available?: ToolAvailability
      concurrencySafe?: ToolConcurrencySafe
      recover?: ToolRecover
      dispose?: ToolDispose
    }
    try {
      mod = (await pkg.importModule(rel)) as typeof mod
    } catch (e) {
      logger(
        `${packageDir}: failed to import ${abs}: ${e instanceof Error ? e.message : String(e)}`,
      )
      return null
    }
    const fn = mod.default
    if (typeof fn !== "function") {
      logger(`${packageDir}: ${abs} has no default export function`)
      return null
    }
    // Capture an optional `available` predicate (tool triggers only). It gates
    // whether the loader ADVERTISES this tool to the model each turn; it never
    // gates dispatch. A non-function export is ignored (defensive).
    const available =
      h.trigger.type === "tool" && typeof mod.available === "function" ? mod.available : undefined
    // Capture an optional `concurrencySafe(input)` function (tool triggers
    // only). The scheduler calls it after admission. A non-function export
    // is ignored.
    const concurrencySafe =
      h.trigger.type === "tool" && typeof mod.concurrencySafe === "function"
        ? mod.concurrencySafe
        : undefined
    const recover =
      h.trigger.type === "tool" && typeof mod.recover === "function" ? mod.recover : undefined
    const dispose = typeof mod.dispose === "function" ? mod.dispose : undefined
    return {
      definition: h,
      entryAbsolute: abs,
      invoke: async (ctx) => fn(ctx),
      ...(available ? { available } : {}),
      ...(concurrencySafe ? { concurrencySafe } : {}),
      ...(recover ? { recover } : {}),
      ...(dispose ? { dispose } : {}),
    }
  }

  // subprocess
  const cmd = h.handler.command
  const output = h.handler.output
  const exe = cmd[0]
  const exeAbs = pkg.resolve(exe)
  if (!pkg.hasFile(exe)) {
    logger(`${packageDir}: subprocess executable not found: ${exeAbs}`)
    return null
  }
  return {
    definition: h,
    entryAbsolute: exeAbs,
    // `execPath` extracts an embedded file on first use. Disk: `exeAbs`.
    invoke: async (ctx) =>
      invokeSubprocess(pkg.execPath(exe), cmd.slice(1), ctx, text?.(), {
        ...(output ? { output } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      }),
  }
}

/** Options of {@link invokeSubprocess}. */
export interface SubprocessOptions {
  /** How to read the stdout of a tool handler. Default `"text"`. */
  readonly output?: "text" | "json"
  /** Gets `subprocess.json-invalid` when a JSON handler prints a bad result. */
  readonly diagnostics?: Pick<Diagnostics, "warn">
}

/**
 * Spawn a subprocess handler with the v1 stdio protocol.
 *
 * The subprocess receives a JSON envelope on stdin and writes its response
 * to stdout. Tool-call non-interactive handlers return stdout as
 * `tool_result.content`. Inline handlers return stdout as `rendered.ansi`.
 * Interactive handlers are not yet supported via subprocess; they fall back
 * to the module-handler path.
 *
 * `text` is the loader's synthetic text resolver for the
 * `tool_result.subprocess_overflow` text. Omitted: "" (no provider).
 *
 * With `opts.output: "json"`, a tool handler prints one JSON `tool_result`
 * object ({@link parseJsonToolResult}). Bad JSON: stdout is the `content`,
 * with `is_error: true` and a `subprocess.json-invalid` warning.
 */
export async function invokeSubprocess(
  exe: string,
  args: string[],
  ctx: ToolHandlerContext,
  text?: SyntheticTextResolver,
  opts: SubprocessOptions = {},
): Promise<ToolHandlerResult> {
  const signal = ctx.abort
  const isTool = ctx.trigger.type === "tool"
  const abortedResult = (): ToolHandlerResult =>
    isTool
      ? {
          kind: "tool_result",
          content: text?.resolve("tool_result.canceled", { site: "subprocess" }) || "canceled",
          is_error: true,
        }
      : // Inline handlers render their output; an aborted one renders nothing.
        { kind: "rendered", ansi: "" }

  // Fail closed if the signal already fired before we spawned anything:
  // don't launch a child only to immediately kill it.
  if (signal?.aborted) return abortedResult()

  // The handler starts in a neutral folder, so Bun reads no tsconfig.json,
  // jsconfig.json, bunfig.toml or .env of the project. A Bun shebang script
  // runs through this Bun with the isolation flags. The project folder is
  // `MINIMAL_AGENT_CWD`; the package dir is `TUI_PLUGIN_DIR`.
  const proc = Bun.spawn(pluginExecArgv(exe, args), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    cwd: pluginNeutralCwd(),
    // `childEnv` drops `BUN_BE_BUN` even when a caller built `ctx.env` itself.
    env: childEnv({
      ...ctx.env,
      [PROJECT_CWD_ENV]: ctx.cwd,
      [PLUGIN_DIR_ENV]: ctx.packageDir,
    }),
    // Own process group so an abort can group-kill any descendants the
    // handler forked (mirrors core's execBash in src/tools.ts). Without
    // this, a double-forked grandchild keeps the stdout pipe open and the
    // drain below blocks forever even after we SIGTERM the direct child.
    detached: true,
  })
  // Kill this group when the host process exits (infra/child-registry).
  // When the handler exits (normal end, abort, or output cap), the entry is
  // released only if the group is gone: a forked grandchild keeps it.
  registerChild(proc.pid, { group: true })
  void proc.exited.then(() => childRegistry.releaseIfGone(proc.pid))

  // Group-kill helper + SIGTERM→SIGKILL escalation, same shape as execBash.
  const killTree = (sig: "SIGTERM" | "SIGKILL") => {
    try {
      if (typeof proc.pid === "number" && proc.pid > 0) {
        process.kill(-proc.pid, sig)
        return
      }
    } catch {
      // group lookup failed (already reaped, or non-POSIX) — fall through
    }
    try {
      proc.kill(sig)
    } catch {
      /* already exited */
    }
  }

  const envelope = JSON.stringify({
    trigger: ctx.trigger,
    cwd: ctx.cwd,
    env: ctx.env,
  })
  void proc.stdin.write(envelope + "\n")
  void proc.stdin.end()

  // Race the normal completion (drain stdout + wait for exit) against the
  // abort signal. Whichever settles first wins. Before this fix the call
  // awaited the child unconditionally, so an ignored abort meant the turn
  // never ended and the REPL froze. See helpers.abort.test.ts.
  let onAbort: (() => void) | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const abortPromise = new Promise<"aborted">((resolve) => {
    if (!signal) return // never settles; the completion path drives the result
    onAbort = () => {
      // SIGTERM now, escalate to SIGKILL after a short grace so a handler
      // that traps SIGTERM still dies and can't pin the event loop.
      killTree("SIGTERM")
      killTimer = setTimeout(() => {
        if (proc.exitCode == null && proc.signalCode == null) killTree("SIGKILL")
      }, 2000)
      killTimer.unref?.()
      resolve("aborted")
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })

  const completion = (async (): Promise<ToolHandlerResult> => {
    const MAX_STDOUT_BYTES = 5 * 1024 * 1024 // 5MB cap
    let out: string
    try {
      out = await consumeStreamBounded(proc.stdout, MAX_STDOUT_BYTES)
    } catch (err: any) {
      killTree("SIGKILL")
      out = subprocessOverflowText(text, MAX_STDOUT_BYTES, String(err?.message))
      if (isTool) return { kind: "tool_result", content: out, is_error: true }
      return { kind: "rendered", ansi: out }
    }
    const code = await proc.exited
    if (isTool && opts.output === "json") {
      const r = parseJsonToolResult(out, code)
      if (r !== null) return r
      opts.diagnostics?.warn("subprocess.json-invalid", "", {
        exe,
        bytes: Buffer.byteLength(out),
        code,
      })
      return { kind: "tool_result", content: out, is_error: true }
    }
    if (isTool) return { kind: "tool_result", content: out, is_error: code !== 0 }
    return { kind: "rendered", ansi: out }
  })()

  try {
    const winner = await Promise.race([completion, abortPromise])
    if (winner === "aborted") return abortedResult()
    return winner
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
    if (killTimer) clearTimeout(killTimer)
  }
}

/**
 * Locates the package directory of the plugin that owns the given handler
 * instance, falling back to `process.cwd()` when no plugin matches (test
 * fixtures constructing handlers by hand).
 */
export function findPackageDirFor(plugins: LoadedPlugin[], handler: ResolvedHandler): string {
  for (const pkg of plugins) {
    if (pkg.handlers.includes(handler)) return pkg.packageDir
  }
  return process.cwd()
}

/**
 * Locate the plugin id that owns the given handler instance. Returns
 * an empty string when no plugin matches (a degenerate test-fixture
 * case; the resulting logger emits with an unprefixed source).
 */
export function findPluginIdFor(plugins: LoadedPlugin[], handler: ResolvedHandler): string {
  for (const pkg of plugins) {
    if (pkg.handlers.includes(handler)) return pkg.manifest.id
  }
  return ""
}

/**
 * Derive CamelCase prefix from a plugin's display name.
 *
 * Splits on word boundaries (spaces and hyphens), capitalizes each token,
 * and joins. The plugin author can override this via `manifest.camelName`.
 *
 * Examples:
 *   "Background Jobs"  → "BackgroundJobs"
 *   "Sub-agents"       → "SubAgents"
 *   "Diff Viewer"      → "DiffViewer"
 *
 * Moved here from `loader.ts` (not this file originally) to keep that file
 * under the max-lines budget — same reason every other helper in this file
 * lives here.
 */
export function deriveCamelName(name: string): string {
  return name
    .split(/[\s-]+/)
    .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
    .join("")
}

/**
 * Compute the effective canonical tool name after applying the auto-prefix
 * convention.
 *
 * Rules:
 * 1. If `explicitName` is `true`, the tool name passes through unchanged.
 * 2. Otherwise, the name is prefixed with the plugin's CamelCase name
 *    (from `manifest.camelName` if set, else derived from `manifest.name`).
 * 3. Automated migration alias: the ORIGINAL `tool.name` is returned as
 *    `migrationAlias` so the loader can register it as a deprecation alias.
 */
export function computeEffectiveName(
  toolName: string,
  explicitName: boolean | undefined,
  manifestName: string,
  camelNameOverride: string | undefined,
): { canonical: string; migrationAlias: string | null } {
  if (explicitName === true) {
    return { canonical: toolName, migrationAlias: null }
  }
  const prefix = camelNameOverride ?? deriveCamelName(manifestName)
  const canonical = `${prefix}${toolName}`
  if (canonical === toolName) {
    // Perfect collision — the tool name already matches the convention.
    // Don't rewrite, don't alias.
    return { canonical: toolName, migrationAlias: null }
  }
  return { canonical, migrationAlias: toolName }
}

/**
 * `tool_result.subprocess_overflow` with facts `maxBytes` and `detail`.
 * Omitted resolver or no provider: "".
 */
export function subprocessOverflowText(
  text: SyntheticTextResolver | undefined,
  maxBytes: number,
  detail: string,
): string {
  return text?.resolve("tool_result.subprocess_overflow", { maxBytes, detail }) ?? ""
}

/** `tool_result.unknown_tool` with facts `name` and `plugin: true`. */
export function unknownPluginToolText(text: SyntheticTextResolver, name: string): string {
  return text.resolve("tool_result.unknown_tool", { name, plugin: true })
}

/** `tool_result.handler_error` with fact `detail` (the thrown message). */
export function pluginHandlerErrorText(text: SyntheticTextResolver, detail: string): string {
  return text.resolve("tool_result.handler_error", { detail })
}

/**
 * The concurrency facts of one resolved plugin tool handler. `flag` is the
 * manifest `concurrencySafe` value, and is always false for an
 * `interactive` handler. `perInput` is the optional `concurrencySafe(input)`
 * export of the handler module. `undefined` when there is no handler.
 */
export function toolConcurrencyOf(
  handler: ResolvedHandler | undefined,
): PluginToolConcurrency | undefined {
  if (!handler) return undefined
  const def = handler.definition
  const flag =
    def.trigger.type === "tool" &&
    def.trigger.tool.concurrencySafe === true &&
    def.interactive !== true
  return { flag, ...(handler.concurrencySafe ? { perInput: handler.concurrencySafe } : {}) }
}
