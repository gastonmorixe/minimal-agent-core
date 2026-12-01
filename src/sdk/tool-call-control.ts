/**
 * Per-call control of the tool step (background promotion design 7.1, 7.3,
 * 7.8). Core opens one {@link CallControl} for each tool call of a batch.
 * It has two channels:
 *
 * - abort: a signal for this call only. It follows the turn signal (or the
 *   wave signal) until a promote. A promoted call is not aborted by the turn.
 * - promote: a promise that resolves once, when a trigger promotes the call.
 *
 * The tool round races the run against the promote channel after admission
 * ({@link raceWithPromote}). When the promote wins, the call releases its
 * wave slot at once, an adopter takes the still-running promise, and core
 * persists ONE handle `tool_result` record at once. That record carries the
 * `promoted` field (job id, trigger), so the handle and the mark are one
 * atomic line.
 * The handle then goes through the wave gates in the call's slot, so the
 * in-memory message keeps call order.
 *
 * The {@link CallRegistry} keeps the controls of the current batch (for
 * `AgentCore.runningCalls` and `promoteToolCall`) and the handles of the
 * promoted calls until the next run start, so orphan repair and the close of
 * interrupted calls use the handle and never write a second result.
 *
 * The adopter is the `BackgroundPort` of the background provider plugin
 * (`attachBackgroundProvider`). With no provider, a promote answers
 * `no-background-port`.
 *
 * The handle record (review m2): core's tool round persists the handle
 * after the post-run steps (clamp, chain phases, notes, mode stamp), so a
 * resumed history equals the live one. {@link CallControl.commit} writes it
 * with the `promoted` mark. A host executor (no round) gets it at once.
 *
 * @module sdk/tool-call-control
 */

import type {
  JobsClient,
  PromoteOutcome,
  PromoteRequest,
  PromoteTrigger,
  RunningCallInfo,
  ToolCallPhase,
  ToolPromotion,
} from "../../plugin-api/src/types/background.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import type { ContentBlock, ToolResultBlock, ToolUseBlock } from "../llm/messages.ts"

import type { AgentEvent } from "./events.ts"
import type { SessionPersistence } from "./ports.ts"

/** The raw result of a tool run, before the post-run steps of the round. */
export interface RawToolResult {
  content: string | ContentBlock[]
  isError: boolean
}

/** What an adopter gets at promote. `pending` is the raw FINAL result of the run. */
export interface CallAdoptRequest {
  readonly callId: string
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly pending: Promise<RawToolResult>
  /** The per-call abort channel. It survives the promote. */
  readonly control: { readonly signal: AbortSignal; abort(reason: string): void }
  readonly trigger: PromoteTrigger
  readonly startedAt: number
}

/** The answer of an adopter: the job id and the one handle result of the call. */
export interface CallAdoptResult {
  readonly jobId: string
  readonly logPath: string
  readonly handle: RawToolResult
}

/**
 * Takes a promoted call (internal). `CoreBackground.attach` maps the
 * public `BackgroundPort` onto it. `adopt` has no refusal: a throw is a bug,
 * and the call stays in the foreground.
 */
export interface CallAdopter {
  adopt(req: CallAdoptRequest): Promise<CallAdoptResult>
}

/** The diagnostic id of an adopter that threw. */
export const TOOL_CALL_ADOPT_FAILED = "tool-call.adopt-failed"
/** The diagnostic id of a handle record that could not be written at the end of the batch. */
export const TOOL_CALL_HANDLE_WRITE_FAILED = "tool-call.handle-write-failed"

/** What the registry reads from the tool step of the current batch. */
export interface CallBatchHost {
  now(): number
  /** The session persistence that gets the handle record (with its `promoted` mark). */
  persistence: SessionPersistence | null
  /** Omitted: the process hub. */
  diagnostics?: Diagnostics
  /** The event sink of the core (`tool_call_promoted`). Omitted: no event. */
  emit?: (event: AgentEvent) => void
}

/** The wave slot hooks of one call (no-ops on the serial path). */
interface SlotHooks {
  /** Give the run slot back. True when the call held one. */
  release(): boolean
  /** Take the slot back (a failed adopt). Only after a `release` that freed one. */
  retake(): void
}

const NO_SLOT: SlotHooks = { release: () => false, retake: () => {} }

/** The control of one tool call. See the module doc. */
export class CallControl {
  readonly callId: string
  readonly tool: string
  readonly startedAt: number
  private readonly controller = new AbortController()
  private parent: AbortSignal | undefined
  /** The turn signal aborted: abort this call with the same reason. */
  private readonly onParentAbort = () => {
    if (!this.controller.signal.aborted) this.controller.abort(this.parent?.reason)
  }
  private stage: ToolCallPhase = "waiting"
  private slot: SlotHooks = NO_SLOT
  private resolvePromoted: (req: PromoteRequest) => void = () => {}
  private request: PromoteRequest | undefined
  private outcome: Promise<PromoteOutcome> | undefined
  private resolveOutcome: (o: PromoteOutcome) => void = () => {}
  private adoptFailed = false
  /** The handle record is on disk (or the core has no persistence). */
  private committed = false
  private resolveAdopted: (r: CallAdoptResult) => void = () => {}
  private resolveForeground: () => void = () => {}
  /**
   * Resolves once, when an adopter took the call. It never rejects, and stays
   * pending when no adopter takes the call.
   */
  readonly whenAdopted: Promise<CallAdoptResult>
  /**
   * Resolves once, when a promote request ends with the call still in the
   * foreground: the adopter threw, or the real result won the race. The
   * loader pauses its dispatch timeout at {@link promoted} and arms the rest
   * of the time again here (review 1b1 m2).
   */
  readonly whenForeground: Promise<void>
  /** The handle result, set when an adopter took the call. */
  handle: ToolResultBlock | undefined
  /** The job id and the trigger, set when an adopter took the call. */
  promotion: ToolPromotion | undefined
  /** Resolves once, when a trigger promotes the call (before the adopter runs). */
  readonly promoted: Promise<PromoteRequest>

  constructor(
    tool: ToolUseBlock,
    parent: AbortSignal | undefined,
    private readonly registry: CallRegistry,
  ) {
    this.callId = tool.id
    this.tool = tool.name
    this.startedAt = registry.now()
    this.promoted = new Promise<PromoteRequest>((resolve) => {
      this.resolvePromoted = resolve
    })
    this.whenAdopted = new Promise<CallAdoptResult>((resolve) => {
      this.resolveAdopted = resolve
    })
    this.whenForeground = new Promise<void>((resolve) => {
      this.resolveForeground = resolve
    })
    this.link(parent)
  }

  /** Aborts this call only. Linked to the turn signal until promote. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  get phase(): ToolCallPhase {
    return this.stage
  }

  /** True from the promote request on. Core drops the live stream of the call then. */
  get isPromoted(): boolean {
    return this.request !== undefined && !this.adoptFailed
  }

  /** True when an adopter took the call: it has its handle. */
  get adopted(): boolean {
    return this.handle !== undefined
  }

  /** The jobs client of the core of this call (`ctx.jobs`). Undefined with no provider. */
  get jobs(): JobsClient | undefined {
    return this.registry.jobs
  }

  /**
   * True when a promote of this call can succeed now: it runs (an executor
   * that races it marked it running), an adopter exists, and the tool
   * policy allows it. A call of a host executor never runs in this sense.
   */
  get promotable(): boolean {
    return this.stage === "running" && !this.adoptFailed && this.registry.canPromote(this.tool)
  }

  /** Admission is done: the run starts now. */
  markRunning(): void {
    if (this.stage === "waiting") this.stage = "running"
  }

  /** The run ended: a promote is no longer possible. The turn signal stays linked. */
  settle(): void {
    if (this.stage !== "settled") this.stage = "settled"
    this.resolveOutcome({ ok: false, why: "already-settled" })
  }

  /** The batch ended: settle, and stop listening on the turn signal. */
  release(): void {
    this.settle()
    this.unlink()
  }

  /** The real result won the race: a pending promote request gets `already-settled`. */
  decline(): void {
    if (this.request !== undefined && this.handle === undefined) {
      this.request = undefined
      this.resolveForeground()
    }
    this.resolveOutcome({ ok: false, why: "already-settled" })
  }

  /** Abort this call only. */
  abort(reason: string): void {
    if (!this.controller.signal.aborted) this.controller.abort(new Error(reason))
  }

  /** Set the wave slot hooks of this call (the wave scheduler). */
  bindSlot(hooks: SlotHooks): void {
    this.slot = hooks
  }

  /**
   * Ask for a promote. Resolves `promoted` and returns the outcome, which
   * settles when the race of the round ends. A second request returns the
   * same outcome.
   */
  promote(req: PromoteRequest): Promise<PromoteOutcome> {
    if (this.outcome) return this.outcome
    this.outcome = new Promise<PromoteOutcome>((resolve) => {
      this.resolveOutcome = resolve
    })
    this.request = req
    this.resolvePromoted(req)
    return this.outcome
  }

  /**
   * The promote won the race: release the slot, unlink the turn signal,
   * call the adopter, then persist the handle record with its `promoted`
   * mark. Returns the handle block, or undefined when the adopter threw
   * (the slot is taken again and the call stays in the foreground).
   *
   * With `deferPersist` (core's tool round), the caller persists the handle
   * after its post-run steps through {@link commit}. The promote outcome
   * settles then. A batch that ends first commits the raw handle.
   */
  async adopt(
    pending: Promise<RawToolResult>,
    input: Record<string, unknown>,
    opts: { readonly deferPersist?: boolean } = {},
  ) {
    const adopter = this.registry.adopter
    const trigger = this.request?.trigger ?? "user"
    // Never an unhandled rejection: the adopter reads `pending` itself.
    pending.catch(() => {})
    // A serial call gave its slot back at admission: it frees none here.
    const freed = this.slot.release()
    const parent = this.parent
    this.unlink()
    let adopted: CallAdoptResult
    try {
      if (!adopter) throw new Error("no adopter")
      adopted = await adopter.adopt({
        callId: this.callId,
        tool: this.tool,
        input,
        pending,
        control: { signal: this.signal, abort: (reason) => this.abort(reason) },
        trigger,
        startedAt: this.startedAt,
      })
    } catch (error) {
      this.adoptFailed = true
      const detail = error instanceof Error ? error.message : String(error)
      this.registry.diagnostics().warn(TOOL_CALL_ADOPT_FAILED, "", {
        tool: this.tool,
        detail,
      })
      if (freed) this.slot.retake()
      this.link(parent)
      this.registry.onAdoptFailed?.(this.callId)
      this.resolveForeground()
      this.resolveOutcome({ ok: false, why: "no-background-port" })
      return undefined
    }
    const handle: ToolResultBlock = {
      type: "tool_result",
      tool_use_id: this.callId,
      content: adopted.handle.content,
      is_error: adopted.handle.isError,
    }
    this.handle = handle
    this.promotion = { jobId: adopted.jobId, trigger }
    this.stage = "settled"
    this.registry.noteAdopted(this, handle, input)
    this.resolveAdopted(adopted)
    if (!opts.deferPersist) this.commit(handle)
    return handle
  }

  /** True when the handle record is written. */
  get isCommitted(): boolean {
    return this.committed
  }

  /**
   * Persist the handle record of an adopted call, once, with its `promoted`
   * mark, then tell the registry ({@link CallRegistry.onCommitted}) and
   * settle the promote outcome `{ ok: true }`. `write` is the own store
   * write of the caller (core's tool round, with the outcome record and the
   * mark). It returns false when the caller has no store: then the batch
   * host persistence writes the record.
   *
   * A write that throws leaves the call not committed (review 1b1 m3): the
   * error goes to the caller, and {@link CallRegistry.endBatch} tries again.
   */
  commit(block: ToolResultBlock, write?: (promoted: ToolPromotion) => boolean): void {
    const promotion = this.promotion
    if (this.committed || !promotion) return
    this.registry.persistPromoted(block, promotion, write)
    this.markCommitted(promotion)
  }

  /**
   * The last try at the end of a batch: commit the handle, and when the
   * write fails again, keep the promote in memory only (a diagnostic). The
   * live session still gets the job result. A resume has no handle record,
   * so it closes the call and skips the result of the job.
   */
  commitLast(block: ToolResultBlock): void {
    const promotion = this.promotion
    if (this.committed || !promotion) return
    try {
      this.registry.persistPromoted(block, promotion)
    } catch (error) {
      this.registry.diagnostics().warn(TOOL_CALL_HANDLE_WRITE_FAILED, "", {
        tool: this.tool,
        jobId: promotion.jobId,
        detail: error instanceof Error ? error.message : String(error),
      })
    }
    this.markCommitted(promotion)
  }

  private markCommitted(promotion: ToolPromotion): void {
    this.committed = true
    try {
      this.registry.onCommitted?.(this.callId, promotion)
    } finally {
      this.resolveOutcome({ ok: true, jobId: promotion.jobId })
    }
  }

  private link(parent: AbortSignal | undefined): void {
    this.parent = parent
    if (parent?.aborted) this.onParentAbort()
    else parent?.addEventListener("abort", this.onParentAbort, { once: true })
  }

  /** The job id and the trigger of an adopted call, for the result event. */
  get promotionFacts(): ToolPromotion | undefined {
    return this.promotion
  }

  private unlink(): void {
    this.parent?.removeEventListener("abort", this.onParentAbort)
    this.parent = undefined
  }
}

/** The controls of the current batch and the handles of promoted calls. */
export class CallRegistry {
  private calls = new Map<string, CallControl>()
  /** Handles of promoted calls, by call id, until the next run start (design 7.8). */
  readonly handles = new Map<string, ToolResultBlock>()
  /** The adopter: the background port of the provider plugin. Undefined: no provider. */
  adopter: CallAdopter | undefined
  /** The tool policy: may this tool be promoted? Default: no tool. */
  promotableTool: (tool: string) => boolean = () => false
  /**
   * Called after a handle record (with its `promoted` mark) is written, or
   * after the last try of a failed write ({@link CallControl.commitLast}).
   */
  onCommitted: ((callId: string, promotion: ToolPromotion) => void) | undefined
  /** Called when the adopter of a promoted call threw: the call stays in the foreground. */
  onAdoptFailed: ((callId: string) => void) | undefined
  /** The jobs client of the provider (`ctx.jobs` of a call). Undefined: no provider. */
  jobs: JobsClient | undefined
  private host: CallBatchHost | undefined

  /** The clock of the batch host (epoch ms). */
  now(): number {
    return this.host?.now() ?? Date.now()
  }

  /** The diagnostics of the batch host, else the process hub. */
  diagnostics(): Diagnostics {
    return this.host?.diagnostics ?? processDiagnostics()
  }

  /** True when an adopter exists and the tool policy allows a promote. */
  canPromote(tool: string): boolean {
    return this.adopter !== undefined && this.promotableTool(tool)
  }

  /** A new batch: forget the controls of the previous batch. */
  beginBatch(host: CallBatchHost): void {
    this.host = host
    this.calls = new Map()
  }

  /**
   * The batch ended: every control stops listening on the turn signal. An
   * adopted call whose round did not persist its handle (a failed batch)
   * gets its raw handle record now, so orphan repair never writes a second.
   */
  endBatch(): void {
    for (const c of this.calls.values()) {
      if (c.adopted && !c.isCommitted && c.handle) c.commitLast(c.handle)
      c.release()
    }
  }

  /** An adopter took `control`: keep its handle and tell the host (`tool_call_promoted`). */
  noteAdopted(
    control: CallControl,
    handle: ToolResultBlock,
    _input: Record<string, unknown>,
  ): void {
    this.handles.set(handle.tool_use_id, handle)
    const promotion = control.promotion
    if (!promotion) return
    this.host?.emit?.({
      type: "tool_call_promoted",
      id: control.callId,
      tool: control.tool,
      jobId: promotion.jobId,
      trigger: promotion.trigger,
    })
  }

  /** The control of one call of the current batch. */
  get(callId: string): CallControl | undefined {
    return this.calls.get(callId)
  }

  /** Open the control of one call. `parent` is the turn (or wave) signal. */
  open(tool: ToolUseBlock, parent: AbortSignal | undefined): CallControl {
    const control = new CallControl(tool, parent, this)
    this.calls.set(tool.id, control)
    return control
  }

  /** The open (not settled) calls of the current batch, in call order. */
  running(): RunningCallInfo[] {
    return [...this.calls.values()]
      .filter((c) => c.phase !== "settled")
      .map((c) => ({
        callId: c.callId,
        tool: c.tool,
        phase: c.phase,
        promotable: c.promotable,
        startedAt: c.startedAt,
      }))
  }

  /** Promote one call. See `AgentCore.promoteToolCall`. The default trigger is `user`. */
  promote(callId: string, request?: Partial<PromoteRequest>): Promise<PromoteOutcome> {
    const trigger = request?.trigger ?? "user"
    const req = request?.reason ? { trigger, reason: request.reason } : { trigger }
    const refuse = (why: Extract<PromoteOutcome, { ok: false }>["why"]) =>
      Promise.resolve<PromoteOutcome>({ ok: false, why })
    const control = this.calls.get(callId)
    if (!control) return refuse("unknown-call")
    if (control.phase === "settled") return refuse("already-settled")
    if (this.adopter === undefined) return refuse("no-background-port")
    if (control.phase !== "running") return refuse("not-running")
    if (!control.promotable) return refuse("not-promotable")
    return control.promote(req)
  }

  /**
   * Persist the handle as ONE record with its `promoted` mark, then keep
   * the handle (the final block, for orphan repair). `write` is the own
   * store write of the caller: when it returns true, the record is written.
   * Else the batch host persistence writes it. A persistence with no
   * `appendSyntheticToolResult` gets a plain result with no mark. A write
   * error goes to the caller.
   */
  persistPromoted(
    handle: ToolResultBlock,
    promoted: ToolPromotion,
    write?: (promoted: ToolPromotion) => boolean,
  ): void {
    this.handles.set(handle.tool_use_id, handle)
    if (write?.(promoted)) return
    const persistence = this.host?.persistence
    if (!persistence) return
    if (persistence.appendSyntheticToolResult)
      persistence.appendSyntheticToolResult(handle, promoted)
    else persistence.appendToolResult(handle)
  }
}

/** The control of a per-call signal (an internal channel, like the outcome record). */
const CONTROLS = new WeakMap<AbortSignal, CallControl>()

/** Remember `control` under its signal, so the executor of core finds it. */
export function registerCallSignal(control: CallControl): AbortSignal {
  CONTROLS.set(control.signal, control)
  return control.signal
}

/** The control behind a per-call signal, or undefined (a host signal). */
export function callControlOf(signal: AbortSignal | undefined): CallControl | undefined {
  return signal ? CONTROLS.get(signal) : undefined
}

/** The result of {@link raceWithPromote}. */
export type RaceOutcome<T> =
  | { kind: "done"; value: T }
  | { kind: "promoted"; handle: ToolResultBlock }

/**
 * Race the run of a call against its promote channel (design 7.1). With no
 * control: wait for the run. The real result wins when the run settled
 * before the race ends. When the adopter throws, the call stays in the
 * foreground and the run result comes back as `done`. `final` maps the run
 * value to the raw final result that the adopter gets.
 */
export async function raceWithPromote<T>(
  control: CallControl | undefined,
  run: Promise<T>,
  final: (value: T) => RawToolResult,
  input: Record<string, unknown>,
  opts: { readonly deferPersist?: boolean } = {},
): Promise<RaceOutcome<T>> {
  if (!control) return { kind: "done", value: await run }
  let settled = false
  const mark = () => {
    settled = true
  }
  run.then(mark, mark)
  try {
    const winner = await Promise.race([
      run.then((value) => ({ kind: "done" as const, value })),
      control.promoted.then(() => ({ kind: "promoted" as const })),
    ])
    if (winner.kind === "promoted" && !settled) {
      const handle = await control.adopt(run.then(final), input, opts)
      if (handle) return { kind: "promoted", handle }
    }
    // The real result wins (it settled first, or the adopter threw).
    return { kind: "done", value: await run }
  } finally {
    // Also when the run rejects: the call is no longer promotable.
    if (!control.adopted) {
      control.decline()
      control.settle()
    }
  }
}
