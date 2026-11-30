/**
 * The compact job of one {@link AgentCore}: compaction is an exclusive job
 * that only the user can abort (design 2026-11-29 "compact-no-abort").
 *
 * Rules:
 * 1. Jobs run one at a time, in request order. A second request waits for
 *    the first, then runs. It never fails with `CompactBusyError`, except
 *    a request from inside a running job (a compact hook that compacts),
 *    which would wait for itself.
 * 2. Each request owns a private `AbortController`. No caller signal, turn
 *    signal, timer, or wrap-up reaches it. Only {@link CompactJob.abort}
 *    (the host calls it for explicit user input) aborts it. Every request
 *    stays visible to `abort` until it settles.
 * 3. A compact never overlaps a turn step that changes `messages`. A request
 *    while a turn runs waits for the next safe point of that turn
 *    ({@link CompactJob.safePoint}: the loop top, or a recovery), or for the
 *    turn end. A request at a safe point (a queued plugin request, exceeded
 *    recovery) runs at once. A turn that starts while a job runs waits for
 *    the job ({@link CompactJob.enterTurn}).
 * 4. A request from inside a turn step (a tool or a hook that awaits it)
 *    fails at once with `CompactInTurnError`: it cannot wait for a safe
 *    point of the step that awaits it.
 * 5. A job that loses a race with a history change (`CompactRaceError`, for
 *    example a host rollback after the turn) runs again on the new history,
 *    up to {@link COMPACT_RACE_RETRIES} more times.
 *
 * The position of a caller (in a job, a safe point, or a turn step) rides an
 * `AsyncLocalStorage`, keyed by job, so a hook of one agent can still
 * compact another agent.
 *
 * @module sdk/compact-job
 */

import { AsyncLocalStorage } from "node:async_hooks"

import type { CompactRequestOpts, CompactStats } from "../agent/context-compact.ts"
import { CompactBusyError, CompactInTurnError, CompactRaceError } from "../errors/compact.ts"

/** Runs one compaction with the job signal (the core's compact body). */
export type CompactJobRunner = (
  opts: CompactRequestOpts | undefined,
  signal: AbortSignal,
) => Promise<CompactStats>

/** More runs of a job that lost a race with a history change. */
export const COMPACT_RACE_RETRIES = 2

/** The turn hold: one token per `run()`. */
export type TurnToken = object

/** Where the caller of `request` is, for one job. */
type Where = { kind: "job" } | { kind: "safe" | "step"; turn: TurnToken | null }

const scope = new AsyncLocalStorage<ReadonlyMap<CompactJob, Where>>()

/** One request, from `request` to its settle. */
interface Req {
  opts: CompactRequestOpts | undefined
  controller: AbortController
  resolve: (stats: CompactStats) => void
  reject: (error: unknown) => void
  /** True once it is in the chain (it runs, or waits for the jobs before it). */
  started: boolean
}

/** The abort error of a job that the user aborted. */
function abortError(): Error {
  return new DOMException("The compaction was aborted.", "AbortError")
}

/** The exclusive compact job of one agent. See the module doc. */
export class CompactJob {
  /** The end of the job chain. It never rejects. */
  private chain: Promise<void> = Promise.resolve()
  /** Every request that has not settled. */
  private readonly reqs = new Set<Req>()
  /** Requests that wait for the safe point of the running turn. */
  private deferred: Req[] = []
  /** The token of the running turn, or null. */
  private turn: TurnToken | null = null
  private userAborts = 0

  constructor(private readonly runner: CompactJobRunner) {}

  /** True while a compaction runs, waits in the chain, or waits for a safe point. */
  get compacting(): boolean {
    return this.reqs.size > 0
  }

  /** The number of `abort` calls that aborted a job (a turn reads it around a recovery). */
  get aborts(): number {
    return this.userAborts
  }

  /**
   * Abort every request (it runs, waits in the chain, or waits for a safe
   * point), for an explicit user request. History stays unchanged. Returns
   * true when a request was aborted.
   */
  abort(): boolean {
    if (this.reqs.size === 0) return false
    this.userAborts++
    this.deferred = []
    for (const r of this.reqs) {
      r.controller.abort()
      if (!r.started) {
        this.reqs.delete(r)
        r.reject(abortError())
      }
    }
    return true
  }

  /** Resolves when no compaction runs or waits in the chain. Never rejects. */
  async whenIdle(): Promise<void> {
    while (this.hasStarted()) await this.chain
  }

  /**
   * A compaction request (`AgentCore.compact`). See the module doc for when
   * it runs, waits, or fails at once.
   */
  request(opts: CompactRequestOpts | undefined): Promise<CompactStats> {
    const where = scope.getStore()?.get(this)
    if (where?.kind === "job") return Promise.reject(new CompactBusyError())
    const here = where !== undefined && where.turn === this.turn && this.turn !== null
    if (here && where.kind === "step") return Promise.reject(new CompactInTurnError())
    return new Promise((resolve, reject) => {
      const r: Req = { opts, controller: new AbortController(), resolve, reject, started: false }
      this.reqs.add(r)
      if (this.turn === null || here) this.start(r)
      else this.deferred.push(r)
    })
  }

  /**
   * A turn starts: wait until no job runs, then hold the turn. The check and
   * the hold happen in one tick. A new turn replaces the hold of a turn that
   * never ended (a dropped `run()` generator).
   */
  async enterTurn(): Promise<TurnToken> {
    for (;;) {
      if (!this.hasStarted()) {
        const token: TurnToken = {}
        this.turn = token
        return token
      }
      await this.chain
    }
  }

  /**
   * Run each step of a turn generator in the step scope of `turn`, so a
   * compact request from inside a step fails at once (rule 4).
   */
  async *scopeTurn<Y, R>(
    turn: TurnToken,
    inner: AsyncGenerator<Y, R, undefined>,
  ): AsyncGenerator<Y, R, undefined> {
    const store = this.withWhere({ kind: "step", turn })
    let done = false
    try {
      for (;;) {
        const step = await scope.run(store, () => inner.next())
        if (step.done) {
          done = true
          return step.value
        }
        yield step.value
      }
    } finally {
      if (!done) await inner.return(undefined as R)
    }
  }

  /**
   * A safe point of the running turn (no request in flight, no step that
   * changes `messages`): the loop top, or a recovery. Runs `work` (a compact
   * request in it runs at once), then the deferred requests in order, then
   * waits until no job runs. Errors of the requests go to their callers,
   * never to the turn.
   */
  safePoint<T>(work: () => Promise<T>): Promise<T> {
    return scope.run(this.withWhere({ kind: "safe", turn: this.turn }), async () => {
      const result = await work()
      for (;;) {
        for (const r of this.takeDeferred()) this.start(r)
        if (!this.hasStarted()) return result
        await this.chain
      }
    })
  }

  /** A turn ends: release its hold, then start the deferred requests in order. */
  leaveTurn(turn: TurnToken): void {
    if (this.turn !== turn) return
    this.turn = null
    for (const r of this.takeDeferred()) this.start(r)
  }

  private hasStarted(): boolean {
    for (const r of this.reqs) if (r.started) return true
    return false
  }

  private takeDeferred(): Req[] {
    const waiting = this.deferred
    this.deferred = []
    return waiting
  }

  private withWhere(where: Where): ReadonlyMap<CompactJob, Where> {
    return new Map(scope.getStore() ?? []).set(this, where)
  }

  /** Put `r` at the end of the chain. It stays in `reqs` until it settles. */
  private start(r: Req): void {
    r.started = true
    const job = this.chain.then(() => {
      if (r.controller.signal.aborted) throw abortError()
      return scope.run(this.withWhere({ kind: "job" }), () => this.runRetryingRace(r))
    })
    this.chain = job.then(
      (stats) => {
        this.reqs.delete(r)
        r.resolve(stats)
      },
      (error: unknown) => {
        this.reqs.delete(r)
        r.reject(error)
      },
    )
  }

  private async runRetryingRace(r: Req): Promise<CompactStats> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.runner(r.opts, r.controller.signal)
      } catch (error) {
        const again = error instanceof CompactRaceError && attempt < COMPACT_RACE_RETRIES
        if (!again || r.controller.signal.aborted) throw error
      }
    }
  }
}
