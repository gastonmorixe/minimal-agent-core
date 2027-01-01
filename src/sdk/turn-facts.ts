/**
 * The facts of one `AgentCore.run` on its lifecycle payloads (memory summary
 * fork API contract 3 and 4), kept out of `agent-core.ts` to stay under the
 * max-lines budget.
 *
 * - `source`: the run option, on `turn.willStart` (the core port) and on
 *   `turnEnd` / `turnFailed`.
 * - `usage`, `costUsd`, `durationMs` on `turnEnd` / `turnFailed`: the main
 *   turn only. The count reads the live send chain of the core, so a side
 *   call (title, quota) and a fork are never in it: they do not use that
 *   chain, and a non-conversation `requestType` is skipped.
 * - One end for each run: the first `turnEnd` or `turnFailed` of the run
 *   wins. An abort or an error that ends the run with no end yet emits one
 *   ({@link TurnFacts.fail}).
 *
 * @module sdk/turn-facts
 */

import type { CanonicalUsage } from "../llm/canonical-events.ts"
import { usageRecordToCanonical } from "../llm/codec/usage-record.ts"
import { findModel, findModelForProvider } from "../llm/model-registry.ts"
import { calculateUsageCost, mergeUsage } from "../llm/pricing.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import type { LifecyclePort, TurnEndPayload, TurnWillStartPayload } from "./lifecycle.ts"

/** The state of the run that is active now. */
interface RunFacts {
  readonly source: string | undefined
  readonly startedAt: number
  usage: CanonicalUsage | undefined
  costUsd: number | undefined
  /** True when one counted response had no price: then no `costUsd`. */
  unpriced: boolean
  ended: boolean
}

/** A copy with no `undefined` values. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

/** The price in USD of one response, or `undefined` when the model has no price. */
function priceOf(opts: SendOptions, usage: CanonicalUsage): number | undefined {
  try {
    const model = opts.model ?? ""
    const entry =
      (opts.selectedProviderId
        ? findModelForProvider(model, opts.selectedProviderId)
        : undefined) ?? findModel(model)
    if (!entry) return undefined
    const usd = calculateUsageCost(usage, entry.pricing).totalUSD
    return Number.isFinite(usd) ? usd : undefined
  } catch {
    return undefined
  }
}

const isLive = (opts: SendOptions): boolean =>
  opts.requestType === undefined || opts.requestType === "conversation"

/** The run facts of one core. */
export class TurnFacts {
  private run: RunFacts | undefined

  /**
   * Make the facts of one core.
   *
   * @param now - The clock of `durationMs`, in ms.
   */
  constructor(private readonly now: () => number = () => performance.now()) {}

  /**
   * Start a run.
   *
   * @param source - The `source` run option.
   */
  start(source: string | undefined): void {
    this.run = {
      source,
      startedAt: this.now(),
      usage: undefined,
      costUsd: undefined,
      unpriced: false,
      ended: false,
    }
  }

  /** End the run: payloads after it get no facts. */
  end(): void {
    this.run = undefined
  }

  /**
   * The run ends with a throw and no `turnEnd` yet: emit one. An
   * `AbortError` is an aborted turn, any other throw a failed turn.
   *
   * @param port - The wrapped port ({@link TurnFacts.port}).
   * @param err - The thrown value.
   */
  fail(port: LifecyclePort, err: unknown): void {
    if (!this.run || this.run.ended) return
    const aborted = err instanceof Error && err.name === "AbortError"
    const error = err instanceof Error ? err.message : String(err)
    // A user abort ends the turn. A throw is a failed turn: `turnFailed`
    // reaches `turn.aborted`, not `turn.didEnd` (fork API contract 3.5).
    if (aborted) void port.turnEnd?.({ ok: false, aborted: true, outcome: "aborted" })
    else void port.turnFailed?.({ ok: false, error, outcome: "failed" })
  }

  /**
   * Wrap the live send chain: count the usage of each main-turn response.
   *
   * @param inner - The live send chain of the core.
   * @returns The transport that the core sends with.
   */
  wrapSend(inner: TransportFn): TransportFn {
    const count = (opts: SendOptions, response: StreamedResponse): void =>
      this.count(opts, response)
    return async function* turnFactsSend(opts: SendOptions) {
      const response = yield* inner(opts)
      count(opts, response)
      return response
    }
  }

  /**
   * Wrap the lifecycle port: `beforeTurn` gets the source, `turnEnd` and
   * `turnFailed` get the facts. Every other member is the inner member.
   *
   * @param inner - The host lifecycle port.
   * @returns The port that the core calls.
   */
  port(inner: LifecyclePort): LifecyclePort {
    const beforeTurn = (p: TurnWillStartPayload) => {
      const source = this.run?.source
      return inner.beforeTurn!(
        source !== undefined && p.source === undefined ? { ...p, source } : p,
      )
    }
    const turnEnd = (p: TurnEndPayload) => this.ending(p, (q) => inner.turnEnd?.(q))
    const turnFailed = (p: TurnEndPayload) => this.ending(p, (q) => inner.turnFailed?.(q))
    const own: Partial<LifecyclePort> = { beforeTurn, turnEnd, turnFailed }
    // The proxy target is an empty object, so a frozen host port breaks no
    // proxy invariant. A member that the host port lacks stays absent.
    return new Proxy({} as LifecyclePort, {
      get: (_t, key, receiver) => {
        const value: unknown = Reflect.get(inner, key, receiver)
        if (typeof key === "string" && Object.hasOwn(own, key) && value !== undefined) {
          return own[key as keyof LifecyclePort]
        }
        return value
      },
      has: (_t, key) => Reflect.has(inner, key),
      set: (_t, key, value) => Reflect.set(inner, key, value),
    })
  }

  private ending(
    p: TurnEndPayload,
    emit: (q: TurnEndPayload) => void | Promise<void>,
  ): void | Promise<void> {
    const r = this.run
    if (!r) return emit(p)
    if (r.ended) return undefined
    r.ended = true
    return emit({
      ...p,
      ...(r.usage ? { usage: { ...r.usage } } : {}),
      ...(r.usage && !r.unpriced && r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
      durationMs: Math.max(0, this.now() - r.startedAt),
      ...(r.source !== undefined ? { source: r.source } : {}),
    })
  }

  private count(opts: SendOptions, response: StreamedResponse | undefined): void {
    const r = this.run
    if (!r || r.ended || !response?.usage || !isLive(opts)) return
    const usage = usageRecordToCanonical(response.usage)
    r.usage = r.usage ? defined(mergeUsage(r.usage, usage)) : usage
    const usd = priceOf(opts, usage)
    if (usd === undefined) r.unpriced = true
    else r.costUsd = (r.costUsd ?? 0) + usd
  }
}
