/**
 * Attach the background provider of a plugin load to one `AgentCore`
 * (background promotion design 7.4). The host boot calls it once per
 * session, after the core is built.
 *
 * Steps: build the job-result ledger of the session (bodies under
 * `<sid>.jobresults/`, records through the session store), rebuild the
 * queue from the records of a resumed session (the caller's records, else
 * the session file of the store), call the provider factory with
 * `ctx.agent.jobResults`, attach the port and the jobs client, and give
 * tool handlers `ctx.jobs`.
 *
 * The factory has 10 s. A factory that throws or takes longer leaves the
 * core with no provider (a warning). The returned dispose function detaches
 * `ctx.jobs` and calls the `dispose()` of the provider. The core keeps it
 * too, so a core with no session close still holds it.
 *
 * With no provider in the load, it does nothing: no ledger, no records,
 * no events.
 *
 * @module background/attach-provider
 */

import { readFileSync } from "node:fs"
import { dirname } from "node:path"

import type { BackgroundProvider, JobsClient } from "../../plugin-api/src/types/background.ts"
import type { UserBackgroundConfig } from "../../plugin-api/src/types/background-policy.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import type { ToolResultChainEntry } from "../loops/tool-result-chain.ts"
import type { ResolvedBackgroundProvider } from "../plugins/loader/background-provider.ts"
import type { AgentContext } from "../plugins/types.ts"
import type { AgentCore } from "../sdk/agent-core.ts"
import type { BlobStore } from "../session/blob-store.ts"
import { parseLines, type SessionRecord, type SessionStore } from "../session/session-store.ts"
import type { ReadonlySidebandRegistry } from "../sideband/types.ts"

import { coreBackgroundOf, type ToolBackgroundSource } from "./core-background.ts"
import { chainJobResultTransform } from "./job-result-transform.ts"
import { fileJobResultStore, memoryJobResultStore } from "./job-results.ts"

/** The time that a provider factory has (design 7.4). */
export const PROVIDER_FACTORY_TIMEOUT_MS = 10_000
/** The diagnostic id of a factory that threw or took too long. */
export const BACKGROUND_PROVIDER_FAILED = "background.provider-failed"

/** The loader surface that the attach reads. */
export interface BackgroundLoader {
  readonly background?: {
    readonly provider: ResolvedBackgroundProvider | undefined
    readonly toolFacts: ToolBackgroundSource
    setSessionJobs(sessionId: string, jobs: JobsClient): () => void
  }
  agentContext(): AgentContext | undefined
  toolResultChain?(): readonly ToolResultChainEntry[] | undefined
  sidebandRegistry?(): ReadonlySidebandRegistry
  /** The plugin hooks: `job.didSettle` goes out as a broadcast-async event. */
  hooks?(): { emitAsync(channel: string, payload: unknown): unknown }
}

/** What {@link attachBackgroundProvider} needs besides the core. */
export interface AttachProviderDeps {
  readonly loader: BackgroundLoader | null | undefined
  /** The session store. Null: bodies and records stay in memory. */
  readonly store?: SessionStore | null
  readonly blobStore?: BlobStore | null
  /** The `background` block of the user config. */
  readonly userConfig?: UserBackgroundConfig
  /**
   * The records of a resumed session, to rebuild the queue. Omitted: core
   * reads the session file of `store` (review 1b1 M3).
   */
  readonly records?: readonly SessionRecord[]
  /** Omitted: the process diagnostics. */
  readonly diagnostics?: Diagnostics
  /** The agent working dir. Default `process.cwd()`. */
  readonly cwd?: string
  /** The session id. Default: the store sid, else the loader agent sid. */
  readonly sessionId?: string
  /** The time of the factory. Default {@link PROVIDER_FACTORY_TIMEOUT_MS}. Tests set it. */
  readonly factoryTimeoutMs?: number
}

/** The records of the session file of `store`. Empty when the file cannot be read. */
function storeRecords(store: SessionStore | null): readonly SessionRecord[] {
  if (!store) return []
  try {
    return parseLines(readFileSync(store.path, "utf-8")).records
  } catch {
    return []
  }
}

/**
 * Call the factory, with a time limit. Resolves undefined on a throw or a
 * timeout (a warning). A provider that comes after the timeout is disposed.
 */
async function callFactory(
  provider: ResolvedBackgroundProvider,
  ctx: Parameters<ResolvedBackgroundProvider["factory"]>[0],
  timeoutMs: number,
  diagnostics: Diagnostics,
): Promise<BackgroundProvider | undefined> {
  const warn = (detail: string) =>
    diagnostics.warn(BACKGROUND_PROVIDER_FAILED, "", { plugin: provider.pluginId, detail })
  const made = Promise.resolve().then(() => provider.factory(ctx))
  const timeout = AbortSignal.timeout(timeoutMs)
  let onTimeout: () => void = () => {}
  const timedOut = new Promise<"timeout">((resolve) => {
    onTimeout = () => resolve("timeout")
    timeout.addEventListener("abort", onTimeout, { once: true })
  })
  try {
    const winner = await Promise.race([made, timedOut])
    if (winner !== "timeout") return winner
    warn(`the provider factory took more than ${timeoutMs} ms`)
    // A provider that comes late is never attached: release it.
    void made
      .then((late) => late.dispose?.())
      .catch((error: unknown) => warn(`dispose of a late provider: ${String(error)}`))
    return undefined
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error))
    return undefined
  } finally {
    timeout.removeEventListener("abort", onTimeout)
  }
}

/**
 * Attach the provider of `deps.loader` to `core`. Returns the dispose
 * function (detach `ctx.jobs`, call the provider `dispose()`), or undefined
 * when no provider is attached.
 */
export async function attachBackgroundProvider(
  core: AgentCore,
  deps: AttachProviderDeps,
): Promise<(() => void) | undefined> {
  const loader = deps.loader
  const bg = loader?.background
  const provider = bg?.provider
  if (!loader || !bg || !provider) return undefined
  const background = coreBackgroundOf(core)
  const diagnostics = deps.diagnostics ?? processDiagnostics()
  const agent = loader.agentContext()
  const store = deps.store ?? null
  const sessionId = deps.sessionId ?? store?.sid ?? agent?.sessionId ?? "session"
  const chain = typeof loader.toolResultChain === "function" ? loader.toolResultChain() : undefined
  const transform = chainJobResultTransform(chain, {
    diagnostics,
    ...(typeof loader.sidebandRegistry === "function"
      ? { sidebandRegistry: loader.sidebandRegistry() }
      : {}),
  })
  const sink = background.prepare({
    store: store
      ? fileJobResultStore(dirname(store.path), store.sid, (rec) => store.appendJobSettled(rec))
      : memoryJobResultStore(),
    ...(deps.blobStore !== undefined ? { blobStore: deps.blobStore } : {}),
    ...(transform ? { transform } : {}),
    text: core.syntheticText,
    diagnostics,
    busEmit: (channel, payload) => {
      if (typeof loader.hooks === "function") loader.hooks().emitAsync(channel, payload)
    },
  })
  // The production order (review 1b1 t3): restore BEFORE the factory, so a
  // reconcile post from the factory sees the restored ids.
  background.restore(deps.records ?? storeRecords(store))
  const made = await callFactory(
    provider,
    {
      agent: {
        sessionId,
        pid: agent?.pid ?? process.pid,
        model: agent?.model ?? "",
        version: agent?.version ?? "",
        jobResults: sink,
      },
      packageDir: provider.packageDir,
      cwd: deps.cwd ?? process.cwd(),
    },
    deps.factoryTimeoutMs ?? PROVIDER_FACTORY_TIMEOUT_MS,
    diagnostics,
  )
  if (!made) return undefined
  const attached = background.attach({
    provider: made,
    sessionId,
    tools: bg.toolFacts,
    ...(deps.userConfig ? { userConfig: deps.userConfig } : {}),
  })
  if (!attached) {
    made.dispose?.()
    return undefined
  }
  // The core keeps the detach (review 1b1 M5): its dispose runs it once.
  background.onDispose(bg.setSessionJobs(sessionId, made.jobs))
  return () => background.dispose()
}
