/**
 * The core job-result ledger (background promotion design 7.5 step 1, 7.6):
 * the post answers (with `retry`, post never throws), the parked post of a
 * promoted call with no handle record yet, the body file before the record
 * (named by the core seq, with its stage), the pipeline runs once, the
 * open-set dedupe, the clamp and the raw blob, the queue order, and the
 * resume re-queue from the records (only with a promoted handle record, and
 * the transforms again for a `clamped` body).
 *
 * @module background/job-results.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { JobCompletion } from "../../plugin-api/src/types/background.ts"
import type { AgentEvent } from "../sdk/events.ts"
import { BlobStore } from "../session/blob-store.ts"
import { loadSession } from "../session/session-restore.ts"
import { SessionStore } from "../session/session-store.ts"
import { MAX_TOOL_OUTPUT_BYTES } from "../tools/truncation-parts.ts"

import {
  fileJobResultStore,
  JOB_RESULT_ORPHAN,
  JOB_RESULT_PARKED_DROPPED,
  JOB_RESULT_RESTORE_SKIPPED,
  JOB_RESULT_WRITE_FAILED,
  JobResultLedger,
  type JobResultLedgerDeps,
  type JobResultStore,
  memoryJobResultStore,
} from "./job-results.ts"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ma-job-results-"))
  dirs.push(d)
  return d
}

function completion(over: Partial<JobCompletion> = {}): JobCompletion {
  return {
    jobId: "j1",
    callId: "c1",
    tool: "Grep",
    title: "Grep TODO",
    status: "done",
    result: { content: "found 3", isError: false },
    exitCode: 0,
    startedAt: 1_000,
    settledAt: 5_000,
    ...over,
  }
}

function ledger(over: Partial<JobResultLedgerDeps> = {}) {
  const events: AgentEvent[] = []
  const bus: { channel: string; payload: unknown }[] = []
  const warns: string[] = []
  const store = memoryJobResultStore()
  const l = new JobResultLedger({
    store,
    emit: (e) => events.push(e),
    busEmit: (channel, payload) => bus.push({ channel, payload }),
    diagnostics: { warn: (id: string) => warns.push(id) } as never,
    ...over,
  })
  l.notePromoted("c1", { jobId: "j1", trigger: "user" })
  return { l, events, bus, warns, store }
}

describe("JobResultLedger.post", () => {
  it("accepted: a promoted call gets its result queued, a record, and job_settled", async () => {
    const s = ledger()
    expect(s.l.post(completion())).toBe("accepted")
    expect(s.l.hasPending()).toBe(true)
    expect(s.store.records).toMatchObject([
      { jobId: "j1", callId: "c1", tool: "Grep", status: "done", durationMs: 4_000, seq: 1 },
    ])
    expect(s.events).toEqual([
      {
        type: "job_settled",
        jobId: "j1",
        callId: "c1",
        tool: "Grep",
        title: "Grep TODO",
        status: "done",
        exitCode: 0,
        durationMs: 4_000,
      },
    ])
    await s.l.pendingRefs()[0]?.ready
    expect(s.bus).toEqual([
      {
        channel: "job.didSettle",
        payload: { jobId: "j1", callId: "c1", tool: "Grep", status: "done" },
      },
    ])
  })

  it("duplicate: a second post of an open job runs nothing again", async () => {
    let transforms = 0
    const s = ledger({
      transform: async (b) => {
        transforms++
        return b
      },
    })
    expect(s.l.post(completion())).toBe("accepted")
    expect(s.l.post(completion())).toBe("duplicate")
    expect(s.l.post(completion({ status: "lost" }))).toBe("duplicate")
    await s.l.pendingRefs()[0]?.ready
    // The pipeline ran once: one record, one event, one transform, one bus event.
    expect(s.l.pipelineRuns).toBe(1)
    expect(s.store.records).toHaveLength(1)
    expect(s.events).toHaveLength(1)
    expect(transforms).toBe(1)
    expect(s.bus).toHaveLength(1)
  })

  it("orphan: a call with no persisted promote, and a job of another call", () => {
    const s = ledger()
    expect(s.l.post(completion({ jobId: "j9", callId: "c9" }))).toBe("orphan")
    expect(s.l.post(completion({ jobId: "j2", callId: "c1" }))).toBe("orphan")
    expect(s.warns).toEqual([JOB_RESULT_ORPHAN, JOB_RESULT_ORPHAN])
    expect(s.l.hasPending()).toBe(false)
    expect(s.store.records).toEqual([])
    expect(s.events).toEqual([])
  })

  it("a promoted call with no handle record parks the post: accepted, durable at the commit", () => {
    const s = ledger({ liveCall: (id) => (id === "c5" ? { promoted: true } : undefined) })
    expect(s.l.post(completion({ jobId: "j5", callId: "c5" }))).toBe("accepted")
    // Parked: no body, no record, no event, not pending yet.
    expect(s.store.records).toEqual([])
    expect(s.events).toEqual([])
    expect(s.l.hasPending()).toBe(false)
    // A second post while parked is a duplicate.
    expect(s.l.post(completion({ jobId: "j5", callId: "c5" }))).toBe("duplicate")
    // The handle record is written: the durable steps run now, once.
    s.l.notePromoted("c5", { jobId: "j5", trigger: "user" })
    expect(s.store.records).toMatchObject([{ jobId: "j5", callId: "c5", seq: 1 }])
    expect(s.events.map((e) => e.type)).toEqual(["job_settled"])
    expect(s.l.pendingRefs().map((r) => r.jobId)).toEqual(["j5"])
    expect(s.l.pipelineRuns).toBe(1)
  })

  it("a parked post is dropped with a diagnostic when the call stays in the foreground", () => {
    const s = ledger({ liveCall: (id) => (id === "c5" ? { promoted: true } : undefined) })
    expect(s.l.post(completion({ jobId: "j5", callId: "c5" }))).toBe("accepted")
    s.l.dropParked("c5")
    expect(s.warns).toEqual([JOB_RESULT_PARKED_DROPPED])
    expect(s.store.records).toEqual([])
    expect(s.l.hasPending()).toBe(false)
    // A commit after the drop finds nothing parked.
    s.l.notePromoted("c5", { jobId: "j5", trigger: "user" })
    expect(s.store.records).toEqual([])
  })

  it("review m5: a live call whose adopter answered another job id is an orphan", () => {
    const s = ledger({
      liveCall: (id) => (id === "c5" ? { promoted: true, jobId: "j6" } : undefined),
    })
    expect(s.l.post(completion({ jobId: "j5", callId: "c5" }))).toBe("orphan")
    expect(s.warns).toEqual([JOB_RESULT_ORPHAN])
  })

  it("a live call that is not promoted is an orphan", () => {
    const s = ledger({ liveCall: () => ({ promoted: false }) })
    expect(s.l.post(completion({ jobId: "j5", callId: "c5" }))).toBe("orphan")
  })

  it("a job with no tool call (JobsClient.start) is accepted", () => {
    const s = ledger()
    const { callId: _none, ...noCall } = completion({ jobId: "j3" })
    expect(s.l.post(noCall)).toBe("accepted")
    expect(s.events[0]).not.toHaveProperty("callId")
  })

  it("writes the body file before it appends the job_settled record", async () => {
    const order: string[] = []
    const inner = memoryJobResultStore()
    const store: JobResultStore = {
      writeBody: (b) => {
        order.push("body")
        return inner.writeBody(b)
      },
      readBody: inner.readBody,
      appendSettled: (r) => {
        order.push("record")
        inner.appendSettled(r)
      },
    }
    const s = ledger({ store })
    s.l.post(completion())
    await s.l.pendingRefs()[0]?.ready
    // The clamped body, the record, then the final body (stage "final").
    expect(order).toEqual(["body", "record", "body"])
  })

  it("a failed body write appends no record and answers retry (post never throws)", () => {
    let fail = true
    const inner = memoryJobResultStore()
    const store: JobResultStore = {
      writeBody: (b) => {
        if (fail) throw new Error("ENOSPC")
        return inner.writeBody(b)
      },
      readBody: inner.readBody,
      appendSettled: inner.appendSettled,
    }
    const s = ledger({ store })
    expect(s.l.post(completion())).toBe("retry")
    expect(s.warns).toEqual([JOB_RESULT_WRITE_FAILED])
    expect(s.l.hasPending()).toBe(false)
    expect(s.events).toEqual([])
    expect(inner.records).toEqual([])
    // The job service posts again later: now it is durable, with seq 1.
    fail = false
    expect(s.l.post(completion())).toBe("accepted")
    expect(inner.records).toMatchObject([{ jobId: "j1", seq: 1 }])
  })

  it("a failed record append answers retry", () => {
    const inner = memoryJobResultStore()
    const store: JobResultStore = {
      writeBody: inner.writeBody,
      readBody: inner.readBody,
      appendSettled: () => {
        throw new Error("EIO")
      },
    }
    const s = ledger({ store })
    expect(s.l.post(completion())).toBe("retry")
    expect(s.l.hasPending()).toBe(false)
  })

  it("a throwing event sink does not make post throw", () => {
    const s = ledger({
      emit: () => {
        throw new Error("sink")
      },
    })
    expect(s.l.post(completion())).toBe("accepted")
    expect(s.l.hasPending()).toBe(true)
  })

  it("clamps a large result to the foreground budget and keeps the raw blob", () => {
    const dir = tempDir()
    const blobStore = new BlobStore({
      sid: "s",
      dir: join(dir, "s.blobs"),
      config: {
        enabled: true,
        minBytesToPersist: 0,
        maxBlobsPerSession: 100,
        maxBytesPerSession: 100 * 1024 * 1024,
      },
    })
    const big = `${"x".repeat(80)}\n`.repeat(2_000)
    const s = ledger({ blobStore })
    expect(s.l.post(completion({ result: { content: big, isError: false } }))).toBe("accepted")
    const ref = s.l.pendingRefs()[0]
    const body = ref ? s.l.readBody(ref) : undefined
    expect(Buffer.byteLength(body?.text ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_TOOL_OUTPUT_BYTES + 1024,
    )
    expect(body?.text.length).toBeLessThan(big.length)
    expect(body?.rawPath).toBeDefined()
    expect(readFileSync(body?.rawPath as string, "utf-8")).toBe(big)
  })

  it("the result transforms rewrite the body once, after the record, with stage final", async () => {
    const s = ledger({
      transform: async (b) => ({ text: `${b.text} [checked]`, isError: b.isError }),
    })
    s.l.post(completion())
    const ref = s.l.pendingRefs()[0]
    if (!ref) throw new Error("no ref")
    expect(s.l.readBody(ref)?.stage).toBe("clamped")
    await ref.ready
    expect(s.l.readBody(ref)).toMatchObject({ text: "found 3 [checked]", stage: "final" })
    expect(ref.bytes).toBe(Buffer.byteLength("found 3 [checked]"))
  })

  it("review m8: the note of the completion is in the body", () => {
    const s = ledger()
    s.l.post(completion({ note: "the harness stopped before the job finished" }))
    const ref = s.l.pendingRefs()[0]
    expect(ref ? s.l.readBody(ref)?.note : undefined).toBe(
      "the harness stopped before the job finished",
    )
  })

  it("review m4: a settle removes the call from the running set", () => {
    const s = ledger()
    expect(s.l.runningJobIds()).toEqual(["j1"])
    s.l.post(completion())
    expect(s.l.runningJobIds()).toEqual([])
    // The settled job is still a duplicate (the open set).
    expect(s.l.post(completion())).toBe("duplicate")
  })

  it("the queue order is (settledAt, seq)", () => {
    const s = ledger()
    for (const [id, at] of [
      ["j1", 300],
      ["j2", 100],
      ["j3", 300],
      ["j4", 200],
    ] as const) {
      s.l.notePromoted(`c-${id}`, { jobId: id, trigger: "user" })
      s.l.post(completion({ jobId: id, callId: `c-${id}`, settledAt: at, startedAt: 0 }))
    }
    expect(s.l.pendingRefs().map((r) => r.jobId)).toEqual(["j2", "j4", "j1", "j3"])
  })
})

describe("job results on disk and resume", () => {
  /** A handle record with its `promoted` mark. */
  function handleRecord(store: SessionStore, callId: string, jobId: string) {
    store.appendToolResult(
      { type: "tool_result", tool_use_id: callId, content: "moved" },
      new Date(),
      undefined,
      undefined,
      { jobId, trigger: "user" },
    )
  }

  function openStore(dir: string, sid: string) {
    return SessionStore.open({
      sid,
      model: "m",
      cwd: "/tmp",
      systemHash: "h",
      toolsHash: "h",
      agentVersion: "test",
      dir,
      existsOk: true,
    })
  }

  it("the body file is under <sid>.jobresults/ and exists when the record is appended", () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-file")
    let bodyAtRecord = false
    const files = fileJobResultStore(dir, "jr-file", (rec) => {
      bodyAtRecord = existsSync(join(dir, rec.bodyRef))
      store.appendJobSettled(rec)
    })
    const l = new JobResultLedger({ store: files })
    l.notePromoted("c1", { jobId: "j1", trigger: "model" })
    expect(l.post(completion())).toBe("accepted")
    expect(bodyAtRecord).toBe(true)
    // Review M7: the file is named by the core seq, not by the job id.
    expect(existsSync(join(dir, "jr-file.jobresults", "1.json"))).toBe(true)
    const rec = loadSession("jr-file", dir).records.find((r) => r.kind === "job_settled")
    expect(rec).toMatchObject({
      kind: "job_settled",
      jobId: "j1",
      bodyRef: "jr-file.jobresults/1.json",
    })
    // A job_settled record never reaches the model history.
    expect(loadSession("jr-file", dir).messages).toEqual([])
  })

  it("resume re-queues settled-not-delivered ids, in order, and dedupes against them", () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-resume")
    const append = (rec: Parameters<typeof store.appendJobSettled>[0]) =>
      store.appendJobSettled(rec)
    const first = new JobResultLedger({ store: fileJobResultStore(dir, "jr-resume", append) })
    for (const [callId, jobId] of [
      ["c1", "j1"],
      ["c2", "j2"],
      ["c3", "j3"],
    ] as const) {
      handleRecord(store, callId, jobId)
      first.notePromoted(callId, { jobId, trigger: "user" })
    }
    first.post(completion({ jobId: "j2", callId: "c2", settledAt: 9_000 }))
    first.post(completion({ jobId: "j1", callId: "c1", settledAt: 2_000 }))
    // The "resumed process": a new ledger from the records.
    const records = loadSession("jr-resume", dir).records
    const resumed = new JobResultLedger({ store: fileJobResultStore(dir, "jr-resume", append) })
    resumed.restore(records)
    expect(resumed.hasPending()).toBe(true)
    expect(resumed.pendingRefs().map((r) => r.jobId)).toEqual(["j1", "j2"])
    const ref = resumed.pendingRefs()[0]
    expect(ref ? resumed.readBody(ref)?.text : undefined).toBe("found 3")
    // A post again after resume (a reconcile) is a duplicate.
    expect(resumed.post(completion({ jobId: "j1", callId: "c1" }))).toBe("duplicate")
    // A new seq continues after the restored ones. c3 is known from its handle record.
    expect(resumed.post(completion({ jobId: "j3", callId: "c3" }))).toBe("accepted")
    expect(resumed.pendingRefs().find((r) => r.jobId === "j3")?.seq).toBe(3)
  })

  it("review M1: resume skips a job_settled record with no promoted handle record", () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-skip")
    // A job_settled for c1 with no handle record (the crash of design 13).
    store.appendJobSettled({
      jobId: "j1",
      callId: "c1",
      tool: "Grep",
      title: "t",
      status: "done",
      durationMs: 1,
      bodyRef: "jr-skip.jobresults/1.json",
      bytes: 3,
      settledAt: 1,
      seq: 1,
      at: 1,
    })
    // A handle record for c2 with another job id: skipped too.
    handleRecord(store, "c2", "j9")
    store.appendJobSettled({
      jobId: "j2",
      callId: "c2",
      tool: "Grep",
      title: "t",
      status: "done",
      durationMs: 1,
      bodyRef: "jr-skip.jobresults/2.json",
      bytes: 3,
      settledAt: 1,
      seq: 2,
      at: 1,
    })
    const warns: string[] = []
    const l = new JobResultLedger({
      store: memoryJobResultStore(),
      diagnostics: { warn: (id: string) => warns.push(id) } as never,
    })
    l.restore(loadSession("jr-skip", dir).records)
    expect(l.hasPending()).toBe(false)
    expect(warns).toEqual([JOB_RESULT_RESTORE_SKIPPED, JOB_RESULT_RESTORE_SKIPPED])
  })

  it("review M2: resume runs the transforms and job.didSettle again for a clamped body", async () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-stage")
    const append = (rec: Parameters<typeof store.appendJobSettled>[0]) =>
      store.appendJobSettled(rec)
    handleRecord(store, "c1", "j1")
    // The first process: the transform never ends (a crash before the rewrite).
    const first = new JobResultLedger({
      store: fileJobResultStore(dir, "jr-stage", append),
      transform: () => new Promise(() => {}),
    })
    first.notePromoted("c1", { jobId: "j1", trigger: "user" })
    expect(first.post(completion())).toBe("accepted")
    const files = fileJobResultStore(dir, "jr-stage", append)
    expect(files.readBody("jr-stage.jobresults/1.json")?.stage).toBe("clamped")
    // The resumed process: the transform runs again, then the bus event.
    const bus: string[] = []
    const resumed = new JobResultLedger({
      store: files,
      transform: async (b) => ({ text: `${b.text} [redacted]`, isError: b.isError }),
      busEmit: (channel) => bus.push(channel),
    })
    resumed.restore(loadSession("jr-stage", dir).records)
    const ref = resumed.pendingRefs()[0]
    if (!ref) throw new Error("no ref")
    await ref.ready
    expect(resumed.readBody(ref)).toMatchObject({ text: "found 3 [redacted]", stage: "final" })
    expect(ref.bytes).toBe(Buffer.byteLength("found 3 [redacted]"))
    expect(bus).toEqual(["job.didSettle"])
    // A second resume of a final body runs nothing again.
    const bus2: string[] = []
    const again = new JobResultLedger({
      store: files,
      transform: async () => {
        throw new Error("never")
      },
      busEmit: (channel) => bus2.push(channel),
    })
    again.restore(loadSession("jr-stage", dir).records)
    const ref2 = again.pendingRefs()[0]
    await ref2?.ready
    expect(bus2).toEqual([])
    // The byte count comes from the body, not from the record.
    expect(ref2?.bytes).toBe(Buffer.byteLength("found 3 [redacted]"))
  })

  it("review M7: a job id with a path in it never leaves the jobresults dir", () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-path")
    const files = fileJobResultStore(dir, "jr-path", (rec) => store.appendJobSettled(rec))
    const l = new JobResultLedger({ store: files })
    const { callId: _none, ...noCall } = completion({ jobId: "../../escape/x" })
    expect(l.post(noCall)).toBe("accepted")
    expect(existsSync(join(dir, "jr-path.jobresults", "1.json"))).toBe(true)
    expect(existsSync(join(dir, "..", "escape"))).toBe(false)
  })

  it("a handle record with a promoted mark makes its call known after resume", () => {
    const dir = tempDir()
    const store = openStore(dir, "jr-handle")
    store.appendToolResult(
      { type: "tool_result", tool_use_id: "c7", content: "moved" },
      new Date(),
      undefined,
      undefined,
      { jobId: "j7", trigger: "policy" },
    )
    const l = new JobResultLedger({ store: memoryJobResultStore() })
    l.restore(loadSession("jr-handle", dir).records)
    expect(l.runningJobIds()).toEqual(["j7"])
    expect(l.post(completion({ jobId: "j7", callId: "c7" }))).toBe("accepted")
    expect(l.runningJobIds()).toEqual([])
  })
})
