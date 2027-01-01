import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type * as Leaf from "@minimal-agent/core/plugin-api/types/host-capabilities"

import type { RemovedChatInfo } from "../../../session/removed-index.ts"
import type { RewindDeps, RewindDone, RewindFailure } from "../../../session/session-rewind.ts"
import { SessionStore } from "../../../session/session-store.ts"
import type * as Host from "../capabilities.ts"

import {
  createSessionsWriteApi,
  type RewindHostHandler,
  type RewindImpl,
  type SessionsWriteDeps,
} from "./sessions-write.ts"

// Drift guard: the plugin API copy of each rewind type equals the host type.
// `tsc` fails when one side adds, drops or changes a field. The `Required` pair
// finds an optional field that only one side has.
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Same<A, B> = Eq<A, B> extends true ? Eq<Required<A>, Required<B>> : false
type Assert<T extends true> = T
export type _Expect = Assert<Same<Host.RewindExpect, Leaf.RewindExpect>>
export type _Counts = Assert<Same<Host.RemovedCounts, Leaf.RemovedCounts>>
export type _Summary = Assert<Same<Host.RemovedSummary, Leaf.RemovedSummary>>
export type _Note = Assert<Same<Host.RewindNote, Leaf.RewindNote>>
export type _Chat = Assert<Same<Host.RemovedChatInfo, Leaf.RemovedChatInfo>>
export type _Code = Assert<Same<Host.RewindFailureCode, Leaf.RewindFailureCode>>
export type _Failure = Assert<Same<Host.RewindFailure, Leaf.RewindFailure>>
export type _Input = Assert<Same<Host.RewindInput, Leaf.RewindInput>>
export type _Result = Assert<Same<Host.RewindResult, Leaf.RewindResult>>
export type _Api = Assert<Same<Host.SessionsWriteApi, Leaf.SessionsWriteApi>>

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function seed(): { dir: string; id: string } {
  const dir = mkdtempSync(join(tmpdir(), "sessions-write-"))
  dirs.push(dir)
  const store = SessionStore.open({
    sid: "active",
    model: "m",
    cwd: "/p",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
    dir,
  })
  const id = store.appendUser("first")
  store.appendUser("second")
  return { dir, id }
}

const EXPECT = { tailRecords: 2, lastTs: "2027-01-01T00:00:00.000Z" }
const COUNTS = {
  prompts: 1,
  replies: 1,
  toolCalls: 0,
  firstTs: "a",
  lastTs: "b",
  firstNumber: 1,
  lastNumber: 1,
}
const NOTE = { firstRemoved: 1, lastRemoved: 1, filesThatStay: ["a.ts"] }

function chat(n: number): RemovedChatInfo {
  const id = `active-backup-0${n}`
  return {
    ...COUNTS,
    removedChatId: id,
    by: "rewind",
    at: `t${n}`,
    backupSid: id,
    backupOfSid: "active",
  }
}

function done(kind: "rewind" | "undo"): RewindDone {
  return {
    ok: true,
    kind,
    removedChatId: "active-backup-01",
    removedRecords: 2,
    cutTs: "2027-01-01T00:00:01.000Z",
    modelMessages: [{ role: "user", content: "kept" }],
    removedToolUseIds: ["t1"],
    restoredToolUseIds: kind === "undo" ? ["t2"] : [],
  }
}

/** A provider with a fake transaction. `log` holds the order of the calls. */
function rewindRig(opts: {
  handler?: Partial<RewindHostHandler> | null
  impl?: Partial<RewindImpl>
  emit?: SessionsWriteDeps["emitDidRewind"]
}) {
  const log: string[] = []
  const calls: unknown[] = []
  const written: unknown[] = []
  const events: unknown[] = []
  const act = (kind: "rewind" | "undo", input: unknown, deps?: RewindDeps) => {
    calls.push({ input, dir: deps?.dir })
    deps?.beforeWrite?.({ kind, removedRecords: 2, modelMessages: [] })
    log.push("write")
    return done(kind)
  }
  const handler: RewindHostHandler = {
    beforeWrite: (p) => void log.push(`before ${p.kind}`),
    afterWrite: async (d) => {
      await Promise.resolve()
      written.push(d)
      log.push("after")
      return false
    },
    ...opts.handler,
  }
  const api = createSessionsWriteApi({
    dir: "/fake",
    activeSessionId: "active",
    rewindHandler: () => (opts.handler === null ? undefined : handler),
    emitDidRewind:
      opts.emit ??
      ((p) => {
        events.push(p)
        log.push("emit")
      }),
    impl: {
      rewindSession: (input, deps) => act("rewind", input, deps),
      restoreRemovedChat: (input, deps) => act("undo", input, deps),
      listRemovedChats: () => [],
      ...opts.impl,
    },
  })
  const rewind = () =>
    api.rewind({
      targetUserId: "u1",
      expect: EXPECT,
      mode: "send",
      removed: { counts: COUNTS, firstText: "first" },
      note: NOTE,
    })
  const undo = () =>
    api.restoreRemovedChat({ removedChatId: "active-backup-03", expect: EXPECT, note: NOTE })
  return { api, log, calls, written, events, rewind, undo }
}

describe("sessions:write rewind and undo", () => {
  it("rewind: check, write, afterWrite, then one event", async () => {
    const r = rewindRig({})
    expect(await r.rewind()).toEqual({
      ok: true,
      removedChatId: "active-backup-01",
      removedRecords: 2,
      liveCut: false,
    })
    expect(r.log).toEqual(["before rewind", "write", "after", "emit"])
    expect(r.calls).toEqual([
      {
        input: {
          sid: "active",
          targetUserId: "u1",
          expect: EXPECT,
          mode: "send",
          removed: { counts: COUNTS, firstText: "first" },
          note: NOTE,
        },
        dir: "/fake",
      },
    ])
    expect(r.written).toEqual([{ ...done("rewind"), mode: "send" }])
    expect(r.events).toEqual([
      {
        sid: "active",
        kind: "rewind",
        targetUserId: "u1",
        cutTs: "2027-01-01T00:00:01.000Z",
        removedChatId: "active-backup-01",
        removedToolUseIds: ["t1"],
        restoredToolUseIds: [],
      },
    ])
  })

  it("restoreRemovedChat: the same order, mode stop, and no targetUserId", async () => {
    const r = rewindRig({})
    expect(await r.undo()).toMatchObject({ ok: true, liveCut: false })
    expect(r.log).toEqual(["before undo", "write", "after", "emit"])
    expect(r.calls).toEqual([
      {
        input: {
          sid: "active",
          removedChatId: "active-backup-03",
          expect: EXPECT,
          note: NOTE,
        },
        dir: "/fake",
      },
    ])
    expect(r.written).toEqual([{ ...done("undo"), mode: "stop" }])
    expect(r.events).toHaveLength(1)
    expect(r.events[0]).toMatchObject({ kind: "undo", restoredToolUseIds: ["t2"] })
    expect(r.events[0]).not.toHaveProperty("targetUserId")
  })

  it("a plugin cannot name another session", async () => {
    const r = rewindRig({})
    const input = { targetUserId: "u1", expect: EXPECT, mode: "stop" as const, sid: "other" }
    await r.api.rewind(input)
    await r.api.restoreRemovedChat({ removedChatId: "x", expect: EXPECT, ...{ sid: "other" } })
    expect(r.calls).toMatchObject([{ input: { sid: "active" } }, { input: { sid: "active" } }])
  })

  it("no handler gives handler_unavailable and starts no transaction", async () => {
    const r = rewindRig({ handler: null })
    expect(await r.rewind()).toMatchObject({ ok: false, code: "handler_unavailable" })
    expect(await r.undo()).toMatchObject({ ok: false, code: "handler_unavailable" })
    const bare = createSessionsWriteApi({ activeSessionId: "active" })
    expect(await bare.rewind({ targetUserId: "u1", expect: EXPECT, mode: "send" })).toMatchObject({
      ok: false,
      code: "handler_unavailable",
    })
    expect(r.log).toEqual([])
    expect(r.calls).toEqual([])
  })

  it("a refusal goes back as it is, with no afterWrite and no event", async () => {
    const refusal: RewindFailure = {
      ok: false,
      code: "changed",
      message: "m",
      now: { tailRecords: 3, lastTs: "z" },
    }
    const r = rewindRig({
      impl: { rewindSession: () => refusal, restoreRemovedChat: () => refusal },
    })
    expect(await r.rewind()).toEqual(refusal)
    expect(await r.undo()).toEqual(refusal)
    expect(r.log).toEqual([])
  })

  it("the transaction sees the throw and the return value of beforeWrite", async () => {
    const busy = Object.assign(new Error("a turn runs"), { code: "busy" })
    const seen: unknown[] = []
    const impl: Partial<RewindImpl> = {
      rewindSession: (_input, deps) => {
        try {
          seen.push(deps?.beforeWrite?.({ kind: "rewind", removedRecords: 0, modelMessages: [] }))
        } catch (err) {
          seen.push(err)
        }
        return { ok: false, code: "busy", message: "m" }
      },
    }
    const throws = () => {
      throw busy
    }
    await rewindRig({ impl, handler: { beforeWrite: throws } }).rewind()
    expect(seen[0]).toBe(busy)
    // An async function fits the type `void`. Core must get its promise to refuse it.
    const promise = Promise.resolve()
    await rewindRig({ impl, handler: { beforeWrite: () => promise } }).rewind()
    expect(seen[1]).toBe(promise)
  })

  it("a throw of afterWrite still gives ok, and the event still goes out one time", async () => {
    for (const afterWrite of [
      () => Promise.reject(new Error("no reload")),
      () => {
        throw new Error("no reload")
      },
    ]) {
      const r = rewindRig({ handler: { afterWrite } })
      expect(await r.rewind()).toMatchObject({ ok: true, liveCut: false })
      expect(r.events).toHaveLength(1)
    }
  })

  it("liveCut is the answer of afterWrite, and a throw of the emitter changes nothing", async () => {
    const r = rewindRig({
      handler: { afterWrite: async () => true },
      emit: () => {
        throw new Error("bus")
      },
    })
    expect(await r.rewind()).toMatchObject({ ok: true, liveCut: true })
  })

  it("removedChats gives the list of the active session, and removedChat the newest or null", async () => {
    const asked: unknown[] = []
    const list = [chat(2), chat(1)]
    const r = rewindRig({
      handler: null,
      impl: {
        listRemovedChats: (sid, deps) => {
          asked.push([sid, deps?.dir])
          return list
        },
      },
    })
    expect(await r.api.removedChats()).toEqual(list)
    expect(await r.api.removedChat()).toEqual(chat(2))
    expect(asked).toEqual([
      ["active", "/fake"],
      ["active", "/fake"],
    ])
    expect(await rewindRig({}).api.removedChat()).toBeNull()
  })
})

describe("sessions:write", () => {
  it("passes strict-prefix model messages to preflight before committing", async () => {
    const { dir, id } = seed()
    const seen: string[] = []
    const api = createSessionsWriteApi({
      dir,
      activeSessionId: "active",
      canCommit: () => true,
      beforeCommit: async ({ modelMessages }) => {
        for (const message of modelMessages)
          seen.push(typeof message.content === "string" ? message.content : "blocks")
      },
      onCommitted: async () => {},
    })
    const begun = await api.beginHistoryEdit({ targetUserId: id })
    if (!begun.ok) throw new Error(begun.message)
    expect(
      await api.commitHistoryEdit({ targetUserId: id, backupSid: begun.backupSid }),
    ).toMatchObject({ ok: true })
    expect(seen).toEqual([])
  })

  it("refuses a failing preflight without changing active bytes", async () => {
    const { dir, id } = seed()
    const api = createSessionsWriteApi({
      dir,
      activeSessionId: "active",
      canCommit: () => true,
      beforeCommit: async () => {
        throw new Error("cannot reload")
      },
      onCommitted: async () => {},
    })
    const begun = await api.beginHistoryEdit({ targetUserId: id })
    if (!begun.ok) throw new Error(begun.message)
    const path = join(dir, "active.jsonl")
    const before = readFileSync(path, "utf8")
    expect(
      await api.commitHistoryEdit({ targetUserId: id, backupSid: begun.backupSid }),
    ).toMatchObject({ ok: false, code: "commit_preflight_failed" })
    expect(readFileSync(path, "utf8")).toBe(before)
  })

  it("refuses a missing preflight without changing active bytes", async () => {
    const { dir, id } = seed()
    const api = createSessionsWriteApi({
      dir,
      activeSessionId: "active",
      canCommit: () => true,
      onCommitted: async () => {},
    })
    const begun = await api.beginHistoryEdit({ targetUserId: id })
    if (!begun.ok) throw new Error(begun.message)
    const path = join(dir, "active.jsonl")
    const before = readFileSync(path, "utf8")
    expect(
      await api.commitHistoryEdit({ targetUserId: id, backupSid: begun.backupSid }),
    ).toMatchObject({ ok: false, code: "commit_handler_unavailable" })
    expect(readFileSync(path, "utf8")).toBe(before)
  })

  it("refuses unavailable reload coordination without changing active bytes", async () => {
    const { dir, id } = seed()
    const api = createSessionsWriteApi({
      dir,
      activeSessionId: "active",
      onCommitted: async () => {},
      canCommit: () => false,
    })
    const begun = await api.beginHistoryEdit({ targetUserId: id })
    if (!begun.ok) throw new Error(begun.message)
    const path = join(dir, "active.jsonl")
    const before = readFileSync(path, "utf8")
    expect(
      await api.commitHistoryEdit({ targetUserId: id, backupSid: begun.backupSid }),
    ).toMatchObject({ ok: false, code: "commit_handler_unavailable" })
    expect(readFileSync(path, "utf8")).toBe(before)
  })
})
