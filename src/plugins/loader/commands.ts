/**
 * Command registry and dispatch for slash commands.
 *
 * Collects resolved commands from all loaded plugins, handles first-wins
 * collision dedupe, and provides the dispatch entry point the REPL calls
 * when the user submits a `/name` line.
 *
 * Extracted from `src/plugins/loader.ts` (T-8a0c44) to keep the loader
 * under its soft line-count limit.
 *
 * @module plugins/loader/commands
 */

import { createPluginLogger } from "../../bus/diagnostic-bus.ts"
import { type Diagnostics, processDiagnostics } from "../../diagnostics/hub.ts"
import { EventBus } from "../event-bus.ts"
import { CHANNEL_BY_NAME } from "../hooks/channels.ts"
import { Hooks } from "../hooks/hooks.ts"
import type { PluginHost } from "../host/capabilities.ts"
import type {
  AgentContext,
  CommandContext,
  CommandInfo,
  CommandResult,
  ResolvedCommand,
} from "../types.ts"

import { buildHandlerEnv } from "./handler-env.ts"
import { scopedAgent } from "./session-scope-ctx.ts"
import { parseCommandLine } from "./slash-command-parse.ts"

// S34 PORT fold #5: re-export the slash-command parser here so a caller
// that only needs "does this look like a command" (e.g. an autocomplete
// overlay reacting on every keystroke) never has to import
// `./slash-command-parse.ts` directly — `CommandRegistry`'s own
// `isCommand` / `dispatchCommand` cover the full parse-and-check case.
export {
  looksLikeCommand,
  type ParsedCommandLine,
  parseCommandLine,
} from "./slash-command-parse.ts"

/**
 * Per-dispatch options for {@link CommandRegistry.dispatchCommand}.
 *
 * `writeStream` / `onProgress` / `onSummaryAttempt` are host-side live-output
 * hooks. The `/compact` path forwards them so a long local summary streams
 * into the TUI; other commands ignore them.
 */
export interface CommandDispatchOptions {
  cwd?: string
  signal?: AbortSignal
  writeStream?: (chunk: string) => void
  onProgress?: (delta: { deltaTokens: number }) => void
  onSummaryAttempt?: (attempt: number) => void | Promise<void>
}

/** Options for constructing a {@link CommandRegistry}. */
export interface CommandRegistryOptions {
  /** Per-dispatch timeout in ms. */
  timeoutMs: number
  /** Main-agent identity, forwarded to every command context. */
  agent: AgentContext | undefined
  /** Session port for config event hooks. */
  hookEvents?: () => CommandContext["hookEvents"]
  /** Shared event bus for broadcast-async emits. */
  eventBus: EventBus
  /** Hooks facade for broadcast-sync / chain emits. */
  hooksFacade: Hooks
  /** Diagnostic sink for collision warnings. */
  logger: (msg: string) => void
  /** Diagnostics handle for emit failures and command `ctx.log` (S20). Default: the process handle. */
  diagnostics?: Diagnostics
  /**
   * Resolves a plugin's frozen capability host (deny-by-default: `undefined`
   * when the plugin declared no `capabilities`). Threaded into every command
   * context as `ctx.host` so a command can run a host-brokered read (e.g.
   * `/usage` → `ctx.host.usage.reports()`) without importing `src/`. Optional
   * for back-compat test callers that build a registry without a loader.
   */
  hostFor?: (pluginId: string) => PluginHost | undefined
}

/**
 * Registry of slash commands loaded from plugins.
 *
 * Built once at loader boot. Provides the dispatch entry point and
 * read-only query methods the host (REPL, slash-menu overlay) consumes.
 */
export class CommandRegistry {
  /** Command name → ResolvedCommand map (first-wins across plugins). */
  readonly index: Map<string, ResolvedCommand>
  private readonly timeoutMs: number
  private readonly agent: AgentContext | undefined
  private readonly hookEvents: CommandRegistryOptions["hookEvents"]
  private readonly eventBus: EventBus
  private readonly hooksFacade: Hooks
  private readonly logger: (msg: string) => void
  private readonly diagnostics: Diagnostics
  private readonly hostFor: ((pluginId: string) => PluginHost | undefined) | undefined

  constructor(
    /** Resolved commands from every loaded plugin (flattened). */
    commands: ResolvedCommand[],
    opts: CommandRegistryOptions,
  ) {
    this.timeoutMs = opts.timeoutMs
    this.agent = opts.agent
    this.hookEvents = opts.hookEvents
    this.eventBus = opts.eventBus
    this.hooksFacade = opts.hooksFacade
    this.logger = opts.logger
    this.diagnostics = opts.diagnostics ?? processDiagnostics()
    this.hostFor = opts.hostFor

    // Build the global command index, first-wins on cross-plugin name
    // collision (mirrors mode-id dedupe). A colliding command is dropped
    // with a diagnostic; the rest of the plugin is unaffected.
    this.index = new Map<string, ResolvedCommand>()
    for (const cmd of commands) {
      this.install(cmd)
    }
  }

  /**
   * Install a host-owned slash command after loader boot.
   *
   * Host commands are not declared in plugin manifests (they need a live
   * agent closure, e.g. `/compact` → `agent.compact`). Register them once
   * the agent exists so `listCommandInfo` / `hasCommand` / slash-menu /
   * `dispatchCommand` all see the same name.
   *
   * Returns `true` when installed. Returns `false` and logs when the name
   * already belongs to a plugin command (first-wins, same as load-time).
   */
  registerHostCommand(cmd: ResolvedCommand): boolean {
    return this.install(cmd)
  }

  /**
   * All registered slash commands (post collision-dedupe), sorted by
   * name for stable display. The host's command dispatcher and the
   * `slash-menu` overlay both read this.
   */
  getCommands(): ReadonlyArray<ResolvedCommand> {
    return [...this.index.values()].sort((a, b) => a.spec.name.localeCompare(b.spec.name))
  }

  /** First-wins insert into the index. Shared by ctor + host registration. */
  private install(cmd: ResolvedCommand): boolean {
    const name = cmd.spec.name
    const existing = this.index.get(name)
    if (existing) {
      this.logger(
        `command "/${name}" from "${cmd.pluginId}" collides with "${existing.pluginId}"; ` +
          `keeping the first and skipping`,
      )
      return false
    }
    this.index.set(name, cmd)
    return true
  }

  /**
   * O(1) check whether a command name is registered. The REPL uses this
   * to decide, synchronously at submit time, whether a `/<name>` line is
   * a command (dispatch it) or just text (queue it as a prompt).
   *
   * @param name - Command name without the leading slash.
   */
  hasCommand(name: string): boolean {
    return this.index.has(name)
  }

  /**
   * Synchronous "is this submitted text a dispatchable command" check
   * (S34 PORT fold #5): parses `text` and checks the parsed name against
   * the registry, without constructing a `CommandContext` or running any
   * handler. Lets a caller branch (dispatch vs. plain prompt) before
   * calling {@link dispatchCommand}, with no separate import of the
   * slash-command parser.
   */
  isCommand(text: string): boolean {
    const parsed = parseCommandLine(text)
    return parsed !== null && this.index.has(parsed.name)
  }

  /**
   * Read-only metadata view of every registered command. This is the
   * shape exposed to plugin handler contexts via `listCommands()` so the
   * `slash-menu` overlay can render/filter without importing the loader.
   */
  listCommandInfo(): CommandInfo[] {
    return this.getCommands().map((c) => {
      const info: CommandInfo = {
        name: c.spec.name,
        summary: c.spec.summary,
        pluginId: c.pluginId,
      }
      if (c.spec.argHint != null) info.argHint = c.spec.argHint
      if (c.spec.control === true) info.control = true
      return info
    })
  }

  /**
   * Dispatch a submitted line as a slash command.
   *
   * Returns `null` when `line` is not a command line OR names an
   * unregistered command — in both cases the host treats the text as an
   * ordinary prompt (so pasted paths like `/usr/bin` and unknown `/foo`
   * fall through untouched). Returns a {@link CommandResult} otherwise;
   * a handler throw (or malformed return) is caught and surfaced as
   * `{kind:"error"}` so a buggy command never crashes the REPL.
   *
   * The `opts` bag carries `cwd` (defaults to `process.cwd()`) and an
   * optional external abort `signal` composed with the per-call timeout.
   *
   * @param line - Raw submitted text.
   */
  async dispatchCommand(
    line: string,
    opts: CommandDispatchOptions = {},
  ): Promise<CommandResult | null> {
    const parsed = parseCommandLine(line)
    if (!parsed) return null
    const cmd = this.index.get(parsed.name)
    if (!cmd) return null

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs)
    timer.unref?.()
    let externalAbortListener: (() => void) | undefined
    if (opts.signal) {
      if (opts.signal.aborted) ctrl.abort()
      else {
        externalAbortListener = () => ctrl.abort()
        opts.signal.addEventListener("abort", externalAbortListener, { once: true })
      }
    }

    const agent = scopedAgent(this.agent)
    const hookEvents = this.hookEvents?.()
    const ctx: CommandContext = {
      ...(hookEvents ? { hookEvents } : {}),
      name: parsed.name,
      argv: parsed.argv,
      rawLine: line,
      cwd: opts.cwd ?? process.cwd(),
      env: buildHandlerEnv(agent),
      abort: ctrl.signal,
      log: createPluginLogger(cmd.pluginId, this.diagnostics),
      // Shape-aware emit so a command can fan out to ANY channel
      // regardless of bus. Declared channels route via the channel
      // catalog's shape: `broadcast-async` (and ad-hoc, undeclared
      // names) go straight to the EventBus; `broadcast-sync` / `chain`
      // / `stream` route through the Hooks facade onto the HookBus.
      // Without this an interactive command (e.g. `/config` painting
      // its overlay via `editor.footer.set`, a broadcast-sync channel)
      // would silently emit into the void — the host listener lives on
      // the HookBus, not the EventBus. Mirrors the event-sub / hook-sub
      // emit in `src/plugins/loader/event-subs.ts`.
      emit: (channel: string, payload?: unknown) => {
        const shape = CHANNEL_BY_NAME.get(channel)?.shape
        try {
          if (shape === "broadcast-async" || shape === undefined) {
            this.eventBus.emit(channel, payload)
            return
          }
          this.hooksFacade.emitSync(channel, payload)
        } catch (e) {
          this.diagnostics.warn(
            "plugins",
            `command "/${parsed.name}" emit("${channel}") failed: ${
              e instanceof Error ? e.message : String(e)
            }`,
          )
        }
      },
      agent,
      ...(this.hostFor?.(cmd.pluginId) ? { host: this.hostFor(cmd.pluginId) } : {}),
      ...(opts.writeStream ? { writeStream: opts.writeStream } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      ...(opts.onSummaryAttempt ? { onSummaryAttempt: opts.onSummaryAttempt } : {}),
    } as CommandContext

    try {
      return await cmd.invoke(ctx)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { kind: "error", message: `/${parsed.name} failed: ${msg}` }
    } finally {
      clearTimeout(timer)
      if (opts.signal && externalAbortListener) {
        opts.signal.removeEventListener("abort", externalAbortListener)
      }
    }
  }
}
