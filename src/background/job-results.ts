/**
 * The core job-result ledger of one session (background promotion design
 * 7.5 step 1, 7.6, 8.1 "core side").
 *
 * The job service posts each job completion here ({@link JobResultLedger.post}).
 * The ledger:
 *
 * 1. answers `duplicate` when the job is already in the OPEN set (settled
 *    and not delivered, or parked),
 * 2. answers `orphan` when the call of the completion has no promote (and
 *    the job is not a `JobsClient.start` job), or the promote has another
 *    job id,
 * 3. PARKS the completion of a call that is promoted but has no handle
 *    record yet (the adopter still runs, or the round did not commit the
 *    handle). It answers `accepted`, and runs the durable steps when the
 *    handle record is written ({@link JobResultLedger.notePromoted}). When
 *    the call goes back to the foreground (the adopter threw), it drops the
 *    parked completion with a diagnostic: the foreground result has the
 *    same content (review 1b1 B1, M1). So a `job_settled` record always
 *    comes after its handle record.
 * 4. else runs the completion pipeline ONCE: the clamp with the foreground
 *    budget (`MAX_TOOL_OUTPUT_BYTES`), the raw blob for the rest, then the
 *    result transforms and the `job.didSettle` bus event,
 * 5. writes the body file `<sid>.jobresults/<seq>.json` (outside the blob
 *    LRU, named by the core seq: nothing from the provider is in the path)
 *    with `stage: "clamped"` BEFORE it appends the `job_settled` record,
 * 6. puts a reference into the FIFO of settled-not-delivered results,
 *    ordered by `(settledAt, seq)`, emits `job_settled`, and answers
 *    `accepted`.
 *
 * `post` is synchronous and never throws. A failed write answers `retry`:
 * the job service keeps the job and posts it again. The result transforms
 * are async: they run after the record, then core emits `job.didSettle` and
 * rewrites the body file with `stage: "final"` (one atomic rename). A drain
 * awaits them ({@link JobResultRef.ready}). A resume runs them again for a
 * body that is still `clamped` (review 1b1 M2).
 *
 * The queue holds references, not bodies. A resume rebuilds it from the
 * records ({@link JobResultLedger.restore}): pending = settled minus
 * delivered, and only for a call with a promoted handle record.
 *
 * TODO(bg-promote part 2): the drain (`takeQueueItems`), the token budget,
 * fitted items, the carrier record `jobDelivered`, `turn_rolled_back`, the
 * compact delivered set for the dedupe of delivered ids, and `job_pending`.
 * TODO(bg-promote part 3): the `watchPending` closure (core posts itself
 * when no post came 5 s after `pending` settled), the start-up `lost`
 * sweep, and the streaming JSONL parse for 100k jobs.
 *
 * @module background/job-results
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import type {
  JobCompletion,
  JobEndStatus,
  PostAnswer,
  ToolPromotion,
} from "../../plugin-api/src/types/background.ts"
import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import type { AgentEvent } from "../sdk/events.ts"
import type { BlobStore, BlobWriteResult } from "../session/blob-store.ts"
import type { JobSettledRecord, SessionRecord } from "../session/session-store.ts"
import { TRUNCATION_NOTICE_JOIN, truncateToolOutputParts } from "../tools/truncation-parts.ts"

/** The diagnostic id of an `orphan` answer. */
export const JOB_RESULT_ORPHAN = "job-result.orphan"
/** The diagnostic id of a failed body write or record append (the answer is `retry`). */
export const JOB_RESULT_WRITE_FAILED = "job-result.write-failed"
/** The diagnostic id of a failed result transform (the clamped body stays). */
export const JOB_RESULT_TRANSFORM_FAILED = "job-result.transform-failed"
/** The diagnostic id of a parked completion that core dropped (the adopt failed). */
export const JOB_RESULT_PARKED_DROPPED = "job-result.parked-dropped"
/** The diagnostic id of a `job_settled` record that a resume skips (no promoted handle). */
export const JOB_RESULT_RESTORE_SKIPPED = "job-result.restore-skipped"

/**
 * The stage of a body file: `clamped` after the sync steps (the clamp and
 * the raw blob), `final` after the transforms and `job.didSettle`.
 */
export type JobResultStage = "clamped" | "final"

/** The body of one accepted job result, as the body file holds it. */
export interface JobResultBody {
  readonly jobId: string
  readonly seq: number
  /** The text that the model gets inside the job-result block. */
  readonly text: string
  readonly isError: boolean
  /** `clamped`: a resume runs the transforms and `job.didSettle` again. */
  readonly stage: JobResultStage
  /** The raw blob of the full result, when the clamp cut it. */
  readonly rawPath?: string
  /** The note of the job service (`JobCompletion.note`). */
  readonly note?: string
}

/** One settled-not-delivered result in the queue. Holds no body. */
export interface JobResultRef {
  readonly jobId: string
  readonly seq: number
  readonly settledAt: number
  /** The body file, relative to the sessions dir. */
  readonly bodyRef: string
  /** UTF-8 bytes of the body text (from the body, after the transforms once `ready` resolved). */
  bytes: number
  readonly callId?: string
  readonly tool: string
  readonly title: string
  readonly status: JobEndStatus
  readonly exitCode?: number
  readonly durationMs: number
  /** Resolves when the async pipeline steps are done. Never rejects. */
  readonly ready: Promise<void>
}

/** Where the ledger keeps bodies and records. */
export interface JobResultStore {
  /** Write the body file. Returns the `bodyRef`. Throws on a write error. */
  writeBody(body: JobResultBody): string
  /** Read a body file. Undefined when it is missing or bad. */
  readBody(bodyRef: string): JobResultBody | undefined
  /** Append the `job_settled` record. Throws on a write error. */
  appendSettled(rec: Omit<JobSettledRecord, "kind" | "ts">): void
}

/** The async result transforms of the pipeline (the tool-result chain). */
export type JobResultTransform = (
  body: { readonly text: string; readonly isError: boolean },
  meta: { readonly tool: string; readonly callId: string; readonly jobId: string },
) => Promise<{ readonly text: string; readonly isError: boolean }>

/** The live state of a call of the current batch, as the ledger reads it. */
export interface LiveCallState {
  /** The promote won the race, and the call did not go back to the foreground. */
  readonly promoted: boolean
  /** The job id, once the adopter answered. */
  readonly jobId?: string
}

/** What the ledger needs from its session. */
export interface JobResultLedgerDeps {
  readonly store: JobResultStore
  /** The blob store of the session (the raw full result when the clamp cuts). Null: none. */
  readonly blobStore?: BlobStore | null
  readonly text?: SyntheticTextResolver
  readonly transform?: JobResultTransform
  /** The bus event `job.didSettle`. */
  readonly busEmit?: (channel: string, payload: unknown) => void
  /** The event sink of the core (`job_settled`). */
  readonly emit?: (event: AgentEvent) => void
  readonly diagnostics?: Diagnostics
  readonly now?: () => number
  /**
   * The live state of a call of the current batch. A promoted call with no
   * handle record yet parks its completion until the commit.
   */
  readonly liveCall?: (callId: string) => LiveCallState | undefined
}

/** The facts of a result that the async pipeline steps need. */
interface PipelineMeta {
  readonly jobId: string
  readonly callId?: string
  readonly tool: string
  readonly status: JobEndStatus
}

/** The order of the queue: `(settledAt, seq)`. */
function byDeliveryOrder(a: JobResultRef, b: JobResultRef): number {
  return a.settledAt - b.settledAt || a.seq - b.seq
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8")

/** The core job-result ledger of one session. See the module doc. */
export class JobResultLedger {
  /**
   * Promoted calls with a handle record and no settled result yet: callId
   * → jobId. A settle deletes the entry (review 1b1 m4).
   */
  private readonly promoted = new Map<string, string>()
  /** Completions of promoted calls with no handle record yet: callId → completion. */
  private readonly parked = new Map<string, JobCompletion>()
  /** Settled, not delivered, by job id. */
  private readonly pending = new Map<string, JobResultRef>()
  /** The FIFO of settled-not-delivered results, in `(settledAt, seq)` order. */
  private queue: JobResultRef[] = []
  private nextSeq = 1
  /** The number of `post` calls that ran the pipeline (for tests). */
  pipelineRuns = 0

  constructor(private readonly deps: JobResultLedgerDeps) {}

  private get diagnostics(): Diagnostics {
    return this.deps.diagnostics ?? processDiagnostics()
  }

  /**
   * A handle record with its `promoted` mark is on disk (live or restored).
   * A parked completion of the call runs its durable steps now.
   */
  notePromoted(callId: string, promotion: ToolPromotion): void {
    this.promoted.set(callId, promotion.jobId)
    const c = this.parked.get(callId)
    if (!c) return
    this.parked.delete(callId)
    if (c.jobId !== promotion.jobId) {
      this.diagnostics.warn(JOB_RESULT_PARKED_DROPPED, "", {
        jobId: c.jobId,
        callId,
        detail: `the handle names job ${promotion.jobId}`,
      })
      return
    }
    if (this.settle(c) === "retry") {
      // The answer `accepted` is already out: keep the result for this
      // process (in memory only), so the live session still gets it.
      this.settleInMemory(c)
    }
  }

  /**
   * The call went back to the foreground (the adopter threw): drop its
   * parked completion. The foreground result has the same content.
   */
  dropParked(callId: string): void {
    const c = this.parked.get(callId)
    if (!c) return
    this.parked.delete(callId)
    this.diagnostics.warn(JOB_RESULT_PARKED_DROPPED, "", {
      jobId: c.jobId,
      callId,
      detail: "the call stayed in the foreground",
    })
  }

  /** True when settled job results wait for delivery. */
  hasPending(): boolean {
    return this.queue.length > 0
  }

  /** The settled-not-delivered references, in delivery order (a copy). */
  pendingRefs(): readonly JobResultRef[] {
    return [...this.queue]
  }

  /** The ids of promoted jobs with no settled result yet (the running set). */
  runningJobIds(): string[] {
    return [...this.promoted.values()]
  }

  /** Read the body of a reference (part 2: the drain). */
  readBody(ref: JobResultRef): JobResultBody | undefined {
    return this.memoryBodies.get(ref.bodyRef) ?? this.deps.store.readBody(ref.bodyRef)
  }

  /** Bodies that core could not write (a parked completion, see {@link notePromoted}). */
  private readonly memoryBodies = new Map<string, JobResultBody>()

  /**
   * Rebuild the state from the records of a resumed session: the promoted
   * calls, and the queue (settled minus delivered). A `job_settled` record
   * of a call with no promoted handle record for its job is skipped (the
   * model saw the call end, design 13 `orphan`). A body that is still
   * `clamped` runs the transforms and `job.didSettle` again.
   *
   * TODO(bg-promote part 2): subtract the ids of `jobDelivered` user
   * records, then add back the ids of later `turn_rolled_back` records.
   */
  restore(records: readonly SessionRecord[]): void {
    for (const r of records) {
      if (r.kind === "tool_result" && r.promoted) this.promoted.set(r.tool_use_id, r.promoted.jobId)
    }
    for (const r of records) {
      if (r.kind !== "job_settled") continue
      this.nextSeq = Math.max(this.nextSeq, r.seq + 1)
      if (this.pending.has(r.jobId)) continue
      if (r.callId !== undefined) {
        if (this.promoted.get(r.callId) !== r.jobId) {
          this.diagnostics.warn(JOB_RESULT_RESTORE_SKIPPED, "", {
            jobId: r.jobId,
            callId: r.callId,
          })
          continue
        }
        this.promoted.delete(r.callId)
      }
      this.restoreRef(r)
    }
    this.queue.sort(byDeliveryOrder)
  }

  /** Re-queue one restored record. The byte count comes from the body. */
  private restoreRef(r: JobSettledRecord): void {
    const body = this.deps.store.readBody(r.bodyRef)
    const meta: PipelineMeta = {
      jobId: r.jobId,
      ...(r.callId !== undefined ? { callId: r.callId } : {}),
      tool: r.tool,
      status: r.status,
    }
    const ref = this.makeRef(meta, {
      seq: r.seq,
      settledAt: r.settledAt,
      bodyRef: r.bodyRef,
      bytes: body ? utf8Bytes(body.text) : r.bytes,
      title: r.title,
      durationMs: r.durationMs,
      ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
      ...(body && body.stage !== "final" ? { rerun: body } : {}),
    })
    this.pending.set(r.jobId, ref)
    this.queue.push(ref)
  }

  /**
   * Take one job completion (the `JobResultSink.post` of the provider).
   * Synchronous, idempotent by `jobId`, and never throws. See the module doc.
   */
  post(c: JobCompletion): PostAnswer {
    try {
      return this.postUnsafe(c)
    } catch (error) {
      this.diagnostics.warn(JOB_RESULT_WRITE_FAILED, "", { jobId: c.jobId, detail: String(error) })
      return "retry"
    }
  }

  private postUnsafe(c: JobCompletion): PostAnswer {
    // Dedupe against the OPEN set: settled and not delivered, or parked.
    // TODO(bg-promote part 2): also the delivered set.
    if (this.pending.has(c.jobId)) return "duplicate"
    if (c.callId === undefined) return this.settle(c)
    const parked = this.parked.get(c.callId)
    if (parked) return parked.jobId === c.jobId ? "duplicate" : this.orphan(c)
    const owner = this.promoted.get(c.callId)
    if (owner !== undefined) return owner === c.jobId ? this.settle(c) : this.orphan(c)
    const live = this.deps.liveCall?.(c.callId)
    if (!live?.promoted) return this.orphan(c)
    // Review 1b1 m5: once the adopter answered, the job id must match.
    if (live.jobId !== undefined && live.jobId !== c.jobId) return this.orphan(c)
    // The handle record is not written yet: park, and settle at the commit.
    this.parked.set(c.callId, c)
    return "accepted"
  }

  private orphan(c: JobCompletion): PostAnswer {
    this.diagnostics.warn(JOB_RESULT_ORPHAN, "", {
      jobId: c.jobId,
      callId: c.callId ?? "",
      tool: c.tool,
    })
    return "orphan"
  }

  /** The durable steps: body file, record, queue, event. `retry` when a write failed. */
  private settle(c: JobCompletion): PostAnswer {
    const seq = this.nextSeq
    const body = this.clampAndBlob(c, seq)
    let bodyRef: string
    try {
      bodyRef = this.deps.store.writeBody(body)
      this.deps.store.appendSettled(this.recordOf(c, seq, bodyRef, body))
    } catch (error) {
      // Not durable: the job service keeps the job and posts it again. The
      // same seq names the next try, so it overwrites this body file.
      this.diagnostics.warn(JOB_RESULT_WRITE_FAILED, "", { jobId: c.jobId, detail: String(error) })
      return "retry"
    }
    this.nextSeq = seq + 1
    this.pipelineRuns++
    this.accept(c, seq, bodyRef, body)
    return "accepted"
  }

  /** A parked completion whose write failed: keep it in this process only. */
  private settleInMemory(c: JobCompletion): void {
    const seq = this.nextSeq++
    const body = this.clampAndBlob(c, seq)
    const bodyRef = `memory/${seq}.json`
    this.memoryBodies.set(bodyRef, body)
    this.pipelineRuns++
    this.accept(c, seq, bodyRef, body)
  }

  private recordOf(
    c: JobCompletion,
    seq: number,
    bodyRef: string,
    body: JobResultBody,
  ): Omit<JobSettledRecord, "kind" | "ts"> {
    return {
      jobId: c.jobId,
      ...(c.callId !== undefined ? { callId: c.callId } : {}),
      tool: c.tool,
      title: c.title,
      status: c.status,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      durationMs: Math.max(0, c.settledAt - c.startedAt),
      bodyRef,
      bytes: utf8Bytes(body.text),
      settledAt: c.settledAt,
      seq,
      at: (this.deps.now ?? Date.now)(),
    }
  }

  /** Queue the result, run the async steps, and emit `job_settled`. */
  private accept(c: JobCompletion, seq: number, bodyRef: string, body: JobResultBody): void {
    if (c.callId !== undefined) this.promoted.delete(c.callId)
    const meta: PipelineMeta = {
      jobId: c.jobId,
      ...(c.callId !== undefined ? { callId: c.callId } : {}),
      tool: c.tool,
      status: c.status,
    }
    const ref = this.makeRef(meta, {
      seq,
      settledAt: c.settledAt,
      bodyRef,
      bytes: utf8Bytes(body.text),
      title: c.title,
      durationMs: Math.max(0, c.settledAt - c.startedAt),
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
      rerun: body,
    })
    this.pending.set(c.jobId, ref)
    this.queue.push(ref)
    this.queue.sort(byDeliveryOrder)
    try {
      this.deps.emit?.({
        type: "job_settled",
        jobId: c.jobId,
        ...(c.callId !== undefined ? { callId: c.callId } : {}),
        tool: c.tool,
        title: c.title,
        status: c.status,
        ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
        durationMs: ref.durationMs,
      })
    } catch {
      /* the result is durable: an event sink never breaks the ledger */
    }
  }

  /** Build a reference. With `rerun`, the async steps run on that body. */
  private makeRef(
    meta: PipelineMeta,
    f: {
      seq: number
      settledAt: number
      bodyRef: string
      bytes: number
      title: string
      durationMs: number
      exitCode?: number
      rerun?: JobResultBody
    },
  ): JobResultRef {
    let markReady: () => void = () => {}
    const ready = f.rerun
      ? new Promise<void>((resolve) => {
          markReady = resolve
        })
      : Promise.resolve()
    const ref: JobResultRef = {
      jobId: meta.jobId,
      seq: f.seq,
      settledAt: f.settledAt,
      bodyRef: f.bodyRef,
      bytes: f.bytes,
      ...(meta.callId !== undefined ? { callId: meta.callId } : {}),
      tool: meta.tool,
      title: f.title,
      status: meta.status,
      ...(f.exitCode !== undefined ? { exitCode: f.exitCode } : {}),
      durationMs: f.durationMs,
      ready,
    }
    if (f.rerun) void this.finishPipeline(meta, ref, f.rerun).finally(markReady)
    return ref
  }

  /** The sync pipeline steps: the clamp, and the raw blob of the full text when it cut. */
  private clampAndBlob(c: JobCompletion, seq: number): JobResultBody {
    const R = this.deps.text ?? EMPTY_SYNTHETIC_TEXT
    const parts = truncateToolOutputParts(c.result.content, { tool: c.tool }, R)
    let blob: BlobWriteResult | null = null
    if (parts.facts.truncated && this.deps.blobStore) {
      try {
        // Named by the core seq: nothing from the provider is in the path.
        blob = this.deps.blobStore.write(`job-${seq}`, c.result.content)
      } catch {
        blob = null
      }
    }
    const notice =
      parts.facts.truncated && parts.notice ? `${TRUNCATION_NOTICE_JOIN}${parts.notice}` : ""
    return {
      jobId: c.jobId,
      seq,
      text: `${parts.kept}${notice}`,
      isError: c.result.isError,
      stage: "clamped",
      ...(blob ? { rawPath: blob.path } : {}),
      ...(c.note !== undefined ? { note: c.note } : {}),
    }
  }

  /**
   * The async pipeline steps: the result transforms, then `job.didSettle`,
   * then the body file with `stage: "final"`.
   */
  private async finishPipeline(meta: PipelineMeta, ref: JobResultRef, body: JobResultBody) {
    let out: JobResultBody = body
    const transform = this.deps.transform
    if (transform) {
      try {
        const callId = meta.callId ?? ""
        const t = await transform(
          { text: body.text, isError: body.isError },
          { tool: meta.tool, callId, jobId: meta.jobId },
        )
        out = { ...body, text: t.text, isError: t.isError }
      } catch (error) {
        this.diagnostics.warn(JOB_RESULT_TRANSFORM_FAILED, "", {
          jobId: meta.jobId,
          detail: String(error),
        })
      }
    }
    try {
      this.deps.busEmit?.("job.didSettle", {
        jobId: meta.jobId,
        ...(meta.callId !== undefined ? { callId: meta.callId } : {}),
        tool: meta.tool,
        status: meta.status,
      })
    } catch {
      /* a bus listener never breaks the ledger */
    }
    const final: JobResultBody = { ...out, stage: "final" }
    try {
      if (this.memoryBodies.has(ref.bodyRef)) this.memoryBodies.set(ref.bodyRef, final)
      else this.deps.store.writeBody(final)
      ref.bytes = utf8Bytes(final.text)
    } catch (error) {
      // The clamped body stays: a resume runs the steps again.
      this.diagnostics.warn(JOB_RESULT_WRITE_FAILED, "", {
        jobId: meta.jobId,
        detail: String(error),
      })
    }
  }
}

/**
 * The body file of a result, relative to the sessions dir. Named by the core
 * seq (design 7.5): nothing from the provider is in the path (review 1b1 M7).
 */
export function jobResultBodyRef(sid: string, seq: number): string {
  return `${sid}.jobresults/${seq}.json`
}

/**
 * The file store of the ledger: bodies under `<dir>/<sid>.jobresults/`, and
 * the `job_settled` record through `append`. A body write is atomic (a temp
 * file, then a rename).
 */
export function fileJobResultStore(
  dir: string,
  sid: string,
  append: (rec: Omit<JobSettledRecord, "kind" | "ts">) => void,
): JobResultStore {
  return {
    writeBody(body) {
      const ref = jobResultBodyRef(sid, body.seq)
      const path = join(dir, ref)
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(body))
      renameSync(tmp, path)
      return ref
    },
    readBody(ref) {
      try {
        return JSON.parse(readFileSync(join(dir, ref), "utf-8")) as JobResultBody
      } catch {
        return undefined
      }
    },
    appendSettled: append,
  }
}

/** A store in memory, for a core with no session store (the records go nowhere). */
export function memoryJobResultStore(): JobResultStore & {
  readonly records: Omit<JobSettledRecord, "kind" | "ts">[]
} {
  const bodies = new Map<string, JobResultBody>()
  const records: Omit<JobSettledRecord, "kind" | "ts">[] = []
  return {
    records,
    writeBody(body) {
      const ref = `memory/${body.seq}.json`
      bodies.set(ref, body)
      return ref
    },
    readBody: (ref) => bodies.get(ref),
    appendSettled: (rec) => {
      records.push(rec)
    },
  }
}
