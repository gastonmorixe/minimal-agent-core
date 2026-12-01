/**
 * The background port provider of a load (background promotion design 7.4).
 *
 * A plugin declares one provider with the manifest key
 * `headless.backgroundPort` (a module entry). Its export is a
 * `BackgroundProviderFactory`. One provider per session: the first loaded
 * plugin wins, and a second one gets a load warning and is ignored.
 *
 * The loader only resolves the module. `attachBackgroundProvider` calls
 * the factory once per session, with the job-result sink of that session.
 *
 * @module plugins/loader/background-provider
 */

import type {
  BackgroundProviderFactory,
  JobsClient,
  ManifestBackgroundPolicy,
} from "../../../plugin-api/src/types/background.ts"
import { callControlOf } from "../../sdk/tool-call-control.ts"
import { pluginPackageFor } from "../source.ts"
import type { LoadedPlugin, ResolvedHandler } from "../types.ts"

/** The resolved provider of a load. */
export interface ResolvedBackgroundProvider {
  /** The plugin id of the provider. */
  readonly pluginId: string
  /** The package dir of the provider plugin. */
  readonly packageDir: string
  /** The factory export of the provider module. */
  readonly factory: BackgroundProviderFactory
}

/**
 * Find the one background provider of the loaded plugins. A missing or bad
 * module is logged and skipped. A second provider is logged and ignored.
 *
 * @param plugins - The final loaded plugins, in load order.
 * @param logger - The load diagnostics sink.
 * @returns The provider, or undefined when no plugin declares one.
 */
export async function collectBackgroundProvider(
  plugins: readonly LoadedPlugin[],
  logger: (msg: string) => void,
): Promise<ResolvedBackgroundProvider | undefined> {
  let found: ResolvedBackgroundProvider | undefined
  /** Plugins whose provider failed to load before one was found (review 1b1 m11). */
  const broken: string[] = []
  for (const pkg of plugins) {
    const entry = pkg.manifest.backgroundPort
    if (!entry) continue
    if (found) {
      logger(
        `${pkg.packageDir}: backgroundPort ignored: plugin "${found.pluginId}" already ` +
          "provides the background port (one provider per session)",
      )
      continue
    }
    if (entry.type !== "module") continue
    const source = pluginPackageFor(pkg.packageDir)
    if (!source.hasFile(entry.path)) {
      logger(`${pkg.packageDir}: backgroundPort module not found: ${source.resolve(entry.path)}`)
      broken.push(pkg.manifest.id)
      continue
    }
    try {
      const mod = (await source.importModule(entry.path)) as Record<string, unknown>
      const factory = mod[entry.export ?? "default"]
      if (typeof factory !== "function") {
        logger(
          `${pkg.packageDir}: backgroundPort export "${entry.export ?? "default"}" is not a function`,
        )
        broken.push(pkg.manifest.id)
        continue
      }
      found = {
        pluginId: pkg.manifest.id,
        packageDir: pkg.packageDir,
        factory: factory as BackgroundProviderFactory,
      }
      if (broken.length > 0) {
        logger(
          `${pkg.packageDir}: backgroundPort of "${pkg.manifest.id}" is used because the ` +
            `provider of ${broken.map((id) => `"${id}"`).join(", ")} failed to load`,
        )
      }
    } catch (e) {
      logger(
        `${pkg.packageDir}: failed to import backgroundPort: ${e instanceof Error ? e.message : String(e)}`,
      )
      broken.push(pkg.manifest.id)
    }
  }
  return found
}

/** The background facts of one plugin tool (from its manifest). */
export interface PluginToolBackground {
  /** The canonical tool name. */
  readonly name: string
  readonly aliases: readonly string[]
  /** The manifest `background` object, as declared. */
  readonly policy: ManifestBackgroundPolicy | undefined
}

/**
 * The background state of one plugin loader: the provider of the load, the
 * jobs client of each attached session (`ctx.jobs`), and the background
 * facts of the plugin tools.
 */
export class LoaderBackground {
  /** The provider of the load. Set once in `PluginLoader.load()`. */
  provider: ResolvedBackgroundProvider | undefined
  private readonly jobsBySession = new Map<string, JobsClient>()

  constructor(private readonly handlerOf: (tool: string) => ResolvedHandler | undefined) {}

  /**
   * Give tool handlers of `sessionId` the jobs client of its provider
   * (`ctx.jobs`). Returns the detach function.
   */
  setSessionJobs(sessionId: string, jobs: JobsClient): () => void {
    this.jobsBySession.set(sessionId, jobs)
    return () => {
      if (this.jobsBySession.get(sessionId) === jobs) this.jobsBySession.delete(sessionId)
    }
  }

  /** The jobs client of a session, or undefined (no provider attached). */
  jobsFor(sessionId: string | undefined): JobsClient | undefined {
    return sessionId === undefined ? undefined : this.jobsBySession.get(sessionId)
  }

  /** The number of attached sessions (for tests: a detach removes its entry). */
  get attachedSessions(): number {
    return this.jobsBySession.size
  }

  /**
   * The background facts of a plugin tool (canonical name or alias), or
   * undefined when no plugin has the tool.
   */
  readonly toolFacts = (tool: string): PluginToolBackground | undefined => {
    const trigger = this.handlerOf(tool)?.definition.trigger
    if (!trigger || trigger.type !== "tool") return undefined
    const t = trigger.tool
    return { name: t.name, aliases: t.aliases ?? [], policy: t.background }
  }

  /**
   * The `ctx.jobs` field of a handler context (empty with no provider). The
   * per-call signal of a core tool round names its core, so that core's
   * jobs client is the answer (review 1b1 m1: the loader agent sid can
   * differ from the session id of the attach). With no per-call control (a
   * host executor), the client of `sessionId`.
   */
  ctxFields(sessionId: string | undefined, signal?: AbortSignal): { jobs?: JobsClient } {
    const control = callControlOf(signal)
    const jobs = control ? control.jobs : this.jobsFor(sessionId)
    return jobs ? { jobs } : {}
  }
}

/** Arm a one-shot timer. Returns the clear function. */
export type ArmTimer = (fn: () => void, ms: number) => () => void

/**
 * Link the abort of one plugin dispatch: the caller signal (the per-call
 * signal of the tool round) aborts `ctrl`, and so does the dispatch timeout
 * of `timeoutMs`. A promoted call is a job, and the job service owns its
 * time limit: the timeout pauses when the promote wins the race (design
 * 7.1, review 1b1 m2), and arms the rest of the time again when the call
 * stays in the foreground (the adopter threw). The caller signal still
 * aborts the handler. Returns the unlink function: call it when the handler
 * ends, so a long-lived turn signal does not keep the listener.
 *
 * @param ctrl - The controller of `ctx.abort`.
 * @param timeoutMs - The dispatch timeout.
 * @param external - The caller signal.
 * @param arm - The timer (the loader gives an unref'd one).
 * @param now - The clock (epoch ms). Default `Date.now`.
 */
export function linkDispatchAbort(
  ctrl: AbortController,
  timeoutMs: number,
  external: AbortSignal | undefined,
  arm: ArmTimer,
  now: () => number = Date.now,
): () => void {
  const fire = () => ctrl.abort()
  const deadline = now() + timeoutMs
  let clear: (() => void) | undefined = arm(fire, timeoutMs)
  const control = callControlOf(external)
  if (control) {
    void control.promoted.then(() => {
      if (!clear) return
      clear()
      clear = undefined
      const left = Math.max(0, deadline - now())
      void control.whenForeground.then(() => {
        if (ctrl.signal.aborted || control.adopted) return
        clear = arm(fire, left)
      })
    })
  }
  if (!external) return () => {}
  if (external.aborted) {
    ctrl.abort()
    return () => {}
  }
  const onAbort = () => ctrl.abort()
  external.addEventListener("abort", onAbort, { once: true })
  return () => external.removeEventListener("abort", onAbort)
}
