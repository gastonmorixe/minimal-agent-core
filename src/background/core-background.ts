/**
 * The background wiring of one `AgentCore` (background promotion design
 * 7.3, 7.4, 7.5 step 1).
 *
 * {@link CoreBackground.attach} takes a `BackgroundProvider` (the port and
 * the jobs client of the provider plugin). It maps the public
 * `BackgroundPort` onto the internal adopter of the call registry, sets the
 * tool policy (`resolveBackgroundPolicy`), and keeps the job-result ledger
 * of the session. With no provider, nothing here runs: no promote, no
 * records, no events.
 *
 * It is internal: `AgentCore` keeps it private (review 1b1 M6). The host
 * boot (`attachBackgroundProvider`) and tests reach it through
 * {@link coreBackgroundOf}. The public surface of a core is `jobs()` and
 * `hasPendingJobResults()`.
 *
 * @module background/core-background
 */

import type {
  BackgroundProvider,
  JobResultSink,
  JobsClient,
  ManifestBackgroundPolicy,
} from "../../plugin-api/src/types/background.ts"
import type { UserBackgroundConfig } from "../../plugin-api/src/types/background-policy.ts"
import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import type { AgentEvent } from "../sdk/events.ts"
import { type CallAdopter, CallRegistry, type RawToolResult } from "../sdk/tool-call-control.ts"
import type { BlobStore } from "../session/blob-store.ts"
import type { SessionRecord } from "../session/session-store.ts"

import {
  JobResultLedger,
  type JobResultStore,
  type JobResultTransform,
  memoryJobResultStore,
} from "./job-results.ts"
import { resolveBackgroundPolicy } from "./policy.ts"

/** The background facts of one tool (from its plugin manifest). */
export interface ToolBackgroundFacts {
  /** The canonical tool name. */
  readonly name: string
  readonly aliases: readonly string[]
  /** The manifest `background` object, as declared. Undefined: none. */
  readonly policy: ManifestBackgroundPolicy | undefined
}

/** Where the tool facts come from (the plugin loader). Built-in tools have none. */
export type ToolBackgroundSource = (tool: string) => ToolBackgroundFacts | undefined

/** What {@link CoreBackground.attach} needs. */
export interface AttachBackgroundOptions {
  /** The provider of the session. */
  readonly provider: BackgroundProvider
  /** The session id that the adopt requests carry. */
  readonly sessionId: string
  /** The tool facts. Omitted: no tool is promotable. */
  readonly tools?: ToolBackgroundSource
  /** The `background` block of the user config. */
  readonly userConfig?: UserBackgroundConfig
}

/** The session collaborators of the job-result ledger (`AgentCore.prepareBackground`). */
export interface CoreLedgerOptions {
  /** The body files and the `job_settled` records. Default: in memory (no session store). */
  readonly store?: JobResultStore
  /** The blob store of the session, for the raw full result. */
  readonly blobStore?: BlobStore | null
  /** The result transforms of the plugins. */
  readonly transform?: JobResultTransform
  /** The text resolver of the clamp notice (the core resolver). */
  readonly text?: SyntheticTextResolver
  readonly diagnostics?: Diagnostics
  /** The bus event `job.didSettle` (the plugin hooks). */
  readonly busEmit?: (channel: string, payload: unknown) => void
}

/** The diagnostic id of a second `attach` (the first provider stays). */
export const BACKGROUND_ATTACH_TWICE = "background.attach-twice"
/** The diagnostic id of a provider `dispose()` that threw. */
export const BACKGROUND_DISPOSE_FAILED = "background.dispose-failed"

/** The text of a raw result for the public `ToolResult` (text blocks joined). */
function textOf(r: RawToolResult): string {
  const c = r.content
  return typeof c === "string" ? c : c.map((b) => (b.type === "text" ? b.text : "")).join("")
}

/** The background state of one core. See the module doc. */
export class CoreBackground {
  private jobsClient: JobsClient | undefined
  private resultLedger: JobResultLedger | undefined
  private provider: BackgroundProvider | undefined
  private diagnostics: Diagnostics | undefined
  /** Run once at {@link dispose} (the `ctx.jobs` detach of the loader). */
  private disposers: (() => void)[] = []

  /** The per-call controls of the core: the adopter and the tool policy live here. */
  readonly calls = new CallRegistry()

  /**
   * Make the background state of one core.
   *
   * @param emit - The event sink of the core (`tool_call_promoted`, `job_settled`).
   */
  constructor(private readonly emit?: (event: AgentEvent) => void) {}

  /** The jobs client of the provider. Undefined with no provider. */
  jobs(): JobsClient | undefined {
    return this.jobsClient
  }

  /** The job-result ledger. Undefined with no provider. */
  ledger(): JobResultLedger | undefined {
    return this.resultLedger
  }

  /** The sink that the provider posts to (`ctx.agent.jobResults`). */
  sink(): JobResultSink {
    return { post: (c) => this.requireLedger().post(c) }
  }

  /** True when the ledger exists (prepared or attached). */
  get prepared(): boolean {
    return this.resultLedger !== undefined
  }

  /**
   * Build the job-result ledger of this session and return its sink (the
   * `ctx.agent.jobResults` of the provider), before the provider exists, so
   * a post from the provider factory (a reconcile at start) has a sink.
   * `opts` gives the body store (default: in memory), the blob store and
   * the result transforms. A second call keeps the first ledger.
   */
  prepare(opts: CoreLedgerOptions = {}): JobResultSink {
    const { store, ...rest } = opts
    const emit = this.emit
    if (!this.resultLedger) {
      this.diagnostics = opts.diagnostics
      this.resultLedger = new JobResultLedger({
        ...rest,
        store: store ?? memoryJobResultStore(),
        ...(emit ? { emit } : {}),
        liveCall: (callId) => {
          const control = this.calls.get(callId)
          if (!control) return undefined
          const jobId = control.promotion?.jobId
          return { promoted: control.isPromoted, ...(jobId !== undefined ? { jobId } : {}) }
        },
      })
      // A completion that came while the call was promoted but not
      // committed runs its durable steps at the commit (review 1b1 B1).
      this.calls.onCommitted = (callId, promotion) =>
        this.resultLedger?.notePromoted(callId, promotion)
      this.calls.onAdoptFailed = (callId) => this.resultLedger?.dropParked(callId)
    }
    return this.sink()
  }

  /**
   * Rebuild the job-result queue from the records of a resumed session
   * (design 7.6): settled and not delivered. Call it before the first run.
   */
  restore(records: readonly SessionRecord[]): void {
    if (!this.resultLedger) this.prepare()
    this.resultLedger?.restore(records)
  }

  /**
   * Attach the provider of this session (design 7.4): its port adopts
   * promoted calls, its jobs client is {@link jobs}, and it posts job
   * completions to the sink of {@link prepare}. One provider per core: a
   * second call is refused with a warning, and the first provider stays.
   *
   * @returns True when the provider is attached.
   */
  attach(opts: AttachBackgroundOptions): boolean {
    if (!this.resultLedger) this.prepare()
    const { provider, sessionId, tools, userConfig } = opts
    if (this.provider) {
      ;(this.diagnostics ?? processDiagnostics()).warn(BACKGROUND_ATTACH_TWICE, "", { sessionId })
      return false
    }
    this.provider = provider
    this.jobsClient = provider.jobs
    this.calls.jobs = provider.jobs
    const policyOf = (tool: string) => {
      const facts = tools?.(tool)
      if (!facts) return undefined
      const resolved = resolveBackgroundPolicy(facts.name, facts.policy, userConfig, {
        aliases: facts.aliases,
      })
      return { facts, resolved }
    }
    this.calls.promotableTool = (tool) => policyOf(tool)?.resolved.promotable === true
    this.calls.adopter = portAdopter(provider, sessionId, (tool) => policyOf(tool)?.facts.policy)
    return true
  }

  /** Run `fn` once at {@link dispose}. */
  onDispose(fn: () => void): void {
    this.disposers.push(fn)
  }

  /**
   * The session closed: detach the provider, run the {@link onDispose}
   * functions, and call the `dispose()` of the provider, once. The ledger
   * stays, so a late post still has a sink. A throw is logged.
   */
  dispose(): void {
    const provider = this.provider
    const disposers = this.disposers
    this.disposers = []
    this.provider = undefined
    this.jobsClient = undefined
    this.calls.jobs = undefined
    this.calls.adopter = undefined
    this.calls.promotableTool = () => false
    for (const fn of disposers) this.safely(fn)
    if (provider?.dispose) this.safely(() => provider.dispose?.())
  }

  private safely(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      ;(this.diagnostics ?? processDiagnostics()).warn(BACKGROUND_DISPOSE_FAILED, "", {
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private requireLedger(): JobResultLedger {
    if (!this.resultLedger) throw new Error("job results: no background provider")
    return this.resultLedger
  }
}

/** Map the public port onto the internal adopter of the call registry. */
function portAdopter(
  provider: BackgroundProvider,
  sessionId: string,
  manifestPolicy: (tool: string) => ManifestBackgroundPolicy | undefined,
): CallAdopter {
  return {
    async adopt(req) {
      // The manifest object as declared. No object: the field is absent
      // (review 1b1 m11), and the job service picks its own defaults.
      const background = manifestPolicy(req.tool)
      const result = await provider.port.adopt({
        sessionId,
        callId: req.callId,
        tool: req.tool,
        input: req.input,
        // The raw FINAL result as a public ToolResult. Only post() runs the pipeline.
        pending: req.pending.then((r) => ({ content: textOf(r), isError: r.isError })),
        control: req.control,
        trigger: req.trigger,
        ...(background !== undefined ? { background } : {}),
        startedAt: req.startedAt,
      })
      return { jobId: result.jobId, logPath: result.logPath, handle: result.handle }
    },
  }
}

/** The background state of each core (review 1b1 M6: not a public field). */
const BACKGROUNDS = new WeakMap<object, CoreBackground>()

/**
 * Give `owner` (an `AgentCore`) its background state. The core calls it
 * once, when it builds its field. Returns `background`.
 *
 * @internal
 */
export function bindCoreBackground(owner: object, background: CoreBackground): CoreBackground {
  BACKGROUNDS.set(owner, background)
  return background
}

/**
 * The background state of a core: the seam of the host boot
 * (`attachBackgroundProvider`) and of tests. Not public API.
 *
 * @internal
 */
export function coreBackgroundOf(owner: object): CoreBackground {
  const background = BACKGROUNDS.get(owner)
  if (!background) throw new Error("coreBackgroundOf: not an AgentCore")
  return background
}
