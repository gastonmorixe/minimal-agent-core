/**
 * Tool dispatch abort/timeout race, bounded tool-layer recovery, and
 * `PluginLoader.dispose()` teardown helpers. Split out of `loader.ts` to keep
 * `loader.ts` under the `max-lines` lint budget.
 *
 * Uses `AbortSignal.timeout` / `AbortSignal.any` exclusively (zero `setTimeout`
 * calls for `timer-inventory.test.ts`).
 *
 * @module plugins/loader/dispatch-lifecycle
 */

import type { SyntheticTextResolver } from "../../agent/synthetic-text.ts"
import { createPluginLogger } from "../../bus/diagnostic-bus.ts"
import type { Hooks } from "../hooks/hooks.ts"
import { createPluginPromptsContext } from "../prompts-context.ts"
import type {
  AgentContext,
  LoadedPlugin,
  PromptTemplateProvider,
  ResolvedHandler,
  RunModeFact,
  ToolHandlerContext,
  ToolHandlerResult,
  ToolTrigger,
} from "../types.ts"

import { decodeWire } from "./attachment-wire.ts"
import type { DiagnosticsRelay } from "./diagnostics-relay.ts"
import type { HandlerStdio } from "./handler-env.ts"
import { pluginHandlerErrorText } from "./helpers.ts"
import { type LoaderIdentity, scopedIdentity, withRunFact } from "./session-scope-ctx.ts"
import { scheduleCancelPort } from "./shape-emit.ts"

/** Default grace window (ms) for {@link runPluginDisposers}. */
export const DEFAULT_DISPOSE_GRACE_MS = 1500

/**
 * Brief settle window (ms) after `ctx.abort` fires before an uncooperative
 * module handler is forcefully superseded by the race. Allows cooperative
 * handlers that listen on `ctx.abort` to return their own clean result.
 */
const ABORT_SETTLE_GRACE_MS = 20

/** Context dependencies captured from `PluginLoader` for building `ToolHandlerContext`. */
export interface DispatchContextDeps {
  readonly stdio: HandlerStdio | undefined
  readonly promptProvider: () => PromptTemplateProvider | undefined
  readonly hostPolicySource: ToolHandlerContext["queryHostPolicy"]
  readonly startupProfile: ToolHandlerContext["startupProfile"]
  readonly identity: LoaderIdentity
  readonly sideband: ToolHandlerContext["sideband"]
  readonly hooksFacade: Hooks
  readonly runMode: (() => RunModeFact | undefined) | undefined
}

/** Inputs to {@link dispatchHandlerWithLifecycle}. */
export interface DispatchLifecycleInput {
  readonly handler: ResolvedHandler
  readonly trigger: ToolTrigger
  readonly agentCwd: string
  readonly pluginId: string
  readonly packageDir: string
  readonly defaultTimeoutMs: number
  readonly externalSignal?: AbortSignal
  readonly progress?: ToolHandlerContext["progress"]
  readonly contextDeps: DispatchContextDeps
  readonly syntheticText: () => SyntheticTextResolver
  readonly relay: DiagnosticsRelay
  readonly agent?: AgentContext
  readonly infraFailures: Map<string, number>
}

function buildToolHandlerContext(
  input: DispatchLifecycleInput,
  signal: AbortSignal,
  guardedProgress: ToolHandlerContext["progress"] | undefined,
): ToolHandlerContext {
  const { contextDeps, pluginId, packageDir, agentCwd, trigger, relay } = input
  const identity = scopedIdentity(contextDeps.identity)
  const ctx: ToolHandlerContext = {
    trigger,
    ...(guardedProgress ? { progress: guardedProgress } : {}),
    packageDir,
    cwd: agentCwd,
    abort: signal,
    ...(contextDeps.stdio?.stdout ? { stdout: contextDeps.stdio.stdout } : {}),
    ...(contextDeps.stdio?.stdin ? { stdin: contextDeps.stdio.stdin } : {}),
    ...(contextDeps.stdio?.stderr ? { stderr: contextDeps.stdio.stderr } : {}),
    log: createPluginLogger(pluginId, relay),
    ...(pluginId
      ? { prompts: createPluginPromptsContext(contextDeps.promptProvider, pluginId, packageDir) }
      : {}),
    ...(contextDeps.hostPolicySource ? { queryHostPolicy: contextDeps.hostPolicySource } : {}),
    ...(contextDeps.startupProfile ? { startupProfile: contextDeps.startupProfile } : {}),
    ...identity,
    ...(pluginId === "schedule" && contextDeps.hooksFacade?.eventBus
      ? scheduleCancelPort(pluginId, identity.agent?.sessionId, contextDeps.hooksFacade.eventBus)
      : {}),
    sideband: contextDeps.sideband,
    emitChain: (ch, payload) =>
      contextDeps.hooksFacade
        .emitChain(ch, payload)
        .catch(() => ({ payload, halted: false as const, additionalContext: [] })),
  }
  withRunFact(ctx, contextDeps.runMode)
  return ctx
}

type AbortRaceOutcome<T> =
  | { readonly kind: "result"; readonly value: T }
  | { readonly kind: "aborted" }

async function raceWithAbort<T>(
  run: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<AbortRaceOutcome<T>> {
  const workPromise = Promise.resolve().then(run)
  // Suppress late rejections if the abort race settles first.
  workPromise.catch(() => {})

  let onAbort: (() => void) | undefined
  let graceSignal: AbortSignal | undefined
  let onGrace: (() => void) | undefined
  const abortWinner = new Promise<{ readonly kind: "aborted" }>((resolve) => {
    const startGrace = (): void => {
      graceSignal = AbortSignal.timeout(ABORT_SETTLE_GRACE_MS)
      onGrace = () => resolve({ kind: "aborted" })
      graceSignal.addEventListener("abort", onGrace, { once: true })
    }
    if (signal.aborted) {
      startGrace()
      return
    }
    onAbort = startGrace
    signal.addEventListener("abort", onAbort, { once: true })
  })

  try {
    return await Promise.race([
      workPromise.then((value) => ({ kind: "result" as const, value })),
      abortWinner,
    ])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    if (graceSignal && onGrace) graceSignal.removeEventListener("abort", onGrace)
  }
}

/** The queued callback did not start its handler. */
const NOT_STARTED = Symbol("handler not started")

/**
 * Start the handler and race it with the abort. The start is in a queued
 * callback, so the user can abort first. A tool call then does not start. A tag
 * handler only draws, and starts as before.
 */
async function invokeWithAbortRace(
  { handler, trigger, externalSignal }: DispatchLifecycleInput,
  ctx: ToolHandlerContext,
  signal: AbortSignal,
): Promise<AbortRaceOutcome<ToolHandlerResult>> {
  const outcome = await raceWithAbort<ToolHandlerResult | typeof NOT_STARTED>(
    () => (trigger.type === "tool" && externalSignal?.aborted ? NOT_STARTED : handler.invoke(ctx)),
    signal,
  )
  if (outcome.kind === "aborted" || outcome.value === NOT_STARTED) return { kind: "aborted" }
  return { kind: "result", value: outcome.value }
}

function abortedToolResult(
  text: SyntheticTextResolver,
  timedOut: boolean,
  effectiveTimeoutMs: number,
): ToolHandlerResult {
  if (timedOut) {
    const detail = `timeout (${effectiveTimeoutMs}ms)`
    return {
      kind: "tool_result",
      content: pluginHandlerErrorText(text, detail) || detail,
      is_error: true,
      infraError: "timeout",
    }
  }
  return {
    kind: "tool_result",
    content: text.resolve("tool_result.canceled", { site: "module" }) || "canceled",
    is_error: true,
  }
}

async function runSingleAttempt(
  input: DispatchLifecycleInput,
  effectiveTimeoutMs: number,
): Promise<ToolHandlerResult> {
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs)
  const signal = input.externalSignal
    ? AbortSignal.any([timeoutSignal, input.externalSignal])
    : timeoutSignal

  let activeProgress = input.progress
  const guardedProgress: ToolHandlerContext["progress"] | undefined = activeProgress
    ? (update) => {
        if (!signal.aborted) activeProgress?.(update)
      }
    : undefined
  const ctx = buildToolHandlerContext(input, signal, guardedProgress)

  try {
    const outcome = await invokeWithAbortRace(input, ctx, signal)
    if (outcome.kind === "aborted") {
      if (input.trigger.type !== "tool") return { kind: "rendered", ansi: "" }
      const timedOut = timeoutSignal.aborted && !input.externalSignal?.aborted
      return abortedToolResult(input.syntheticText(), timedOut, effectiveTimeoutMs)
    }
    return decodeWire(outcome.value, input.relay, input.pluginId, input.trigger.name)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (input.trigger.type === "tool") {
      return {
        kind: "tool_result",
        content: pluginHandlerErrorText(input.syntheticText(), msg),
        is_error: true,
      }
    }
    return { kind: "rendered", ansi: "" }
  } finally {
    activeProgress = undefined
  }
}

/**
 * Dispatch a resolved plugin handler with:
 * 1. Effective timeout `handler.definition.timeoutMs ?? defaultTimeoutMs` via
 *    `AbortSignal.timeout` + `AbortSignal.any` (no leaked timers).
 * 2. Module-handler abort race so uncooperative handlers cannot hang past
 *    timeout or caller abort.
 * 3. Bounded tool-layer recovery: when a tool returns `infraError` (or times
 *    out) and exports `recover()`, calls `recover()` and retries AT MOST ONCE
 *    if `recovered === true`. Resets consecutive failure counter on success.
 */
export async function dispatchHandlerWithLifecycle(
  input: DispatchLifecycleInput,
): Promise<ToolHandlerResult> {
  const effectiveTimeoutMs = input.handler.definition.timeoutMs ?? input.defaultTimeoutMs
  const result = await runSingleAttempt(input, effectiveTimeoutMs)

  if (input.trigger.type !== "tool" || result.kind !== "tool_result") return result

  const toolKey =
    input.handler.definition.trigger.type === "tool"
      ? input.handler.definition.trigger.tool.name
      : input.trigger.name

  if (!result.is_error && !result.infraError) {
    input.infraFailures.delete(toolKey)
    return result
  }

  const infraCode = result.infraError
  if (!infraCode) return result

  const consecutiveFailures = (input.infraFailures.get(toolKey) ?? 0) + 1
  input.infraFailures.set(toolKey, consecutiveFailures)

  const recoverFn = input.handler.recover
  if (!recoverFn || input.externalSignal?.aborted) return result

  const recoverTimeout = AbortSignal.timeout(effectiveTimeoutMs)
  const recoverAbort = input.externalSignal
    ? AbortSignal.any([recoverTimeout, input.externalSignal])
    : recoverTimeout

  let recovered = false
  try {
    const recOutcome = await raceWithAbort(
      () =>
        recoverFn({
          trigger: input.trigger,
          infraError: infraCode,
          consecutiveFailures,
          packageDir: input.packageDir,
          cwd: input.agentCwd,
          abort: recoverAbort,
          log: createPluginLogger(input.pluginId, input.relay),
          ...(input.agent ? { agent: input.agent } : {}),
        }),
      recoverAbort,
    )
    recovered = recOutcome.kind === "result" && recOutcome.value?.recovered === true
  } catch {
    recovered = false
  }

  if (!recovered || input.externalSignal?.aborted) return result

  // Bounded anti-loop retry: at most 1 retry per dispatch call, never recursive.
  const retryResult = await runSingleAttempt(input, effectiveTimeoutMs)
  if (retryResult.kind === "tool_result" && !retryResult.is_error && !retryResult.infraError) {
    input.infraFailures.delete(toolKey)
  }
  return retryResult
}

/**
 * Run all unique module `dispose()` hooks across `plugins` plus any registered
 * host/plugin disposer callbacks, bounded by `graceMs` via `AbortSignal.timeout`.
 * Errors in one disposer never reject or block other disposers.
 */
export async function runPluginDisposers(
  plugins: readonly LoadedPlugin[],
  extraDisposers: ReadonlySet<() => void | Promise<void>>,
  graceMs: number = DEFAULT_DISPOSE_GRACE_MS,
): Promise<void> {
  const unique = new Set<() => void | Promise<void>>()
  for (const fn of extraDisposers) unique.add(fn)
  for (const pkg of plugins) {
    for (const h of pkg.handlers) {
      if (h.dispose) unique.add(h.dispose)
    }
  }
  if (unique.size === 0) return

  const settled = Promise.allSettled([...unique].map((fn) => Promise.resolve().then(() => fn())))
  const budget = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : 0
  if (budget <= 0) {
    await settled
    return
  }

  const deadline = AbortSignal.timeout(budget)
  let onDeadline: (() => void) | undefined
  const timeoutWinner = new Promise<void>((resolve) => {
    onDeadline = () => resolve()
    deadline.addEventListener("abort", onDeadline, { once: true })
  })
  try {
    await Promise.race([settled.then(() => undefined), timeoutWinner])
  } finally {
    if (onDeadline) deadline.removeEventListener("abort", onDeadline)
  }
}
