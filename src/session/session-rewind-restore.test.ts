/**
 * Undo and the list of removed chats (contracts 1.3, spec 5.3): U-CORE-02,
 * C-08, and the undo cases (a) to (h) of the work package, with real files.
 *
 * The invariant of each case: the chat that was active before an undo is in a
 * saved copy after it, and no saved copy is changed or deleted.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { appendRemovedLine, removedSidecarPath } from "./removed-index.ts"
import type { RewindExpect } from "./rewind-records.ts"
import { type PreparedRewind, type RewindDeps, rewindSession } from "./session-rewind.ts"
import { listRemovedChats, restoreRemovedChat } from "./session-rewind-restore.ts"
import { parseLines, type SessionRecord, SessionStore } from "./session-store.ts"

const SID = "undo-sid"
const IS_ROOT = process.getuid?.() === 0
const dirs: string[] = []
let clockMs = 0

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o755)
    } catch {
      // gone
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Each call is 1 second later. */
function tick(): Date {
  clockMs += 1000
  return new Date(Date.parse("2027-01-01T10:00:00.000Z") + clockMs)
}

function copyId(n: number, sid = SID): string {
  return `${sid}-backup-${String(n).padStart(2, "0")}`
}

interface Chat {
  dir: string
  path: string
  sid: string
}

function append(c: Chat, ...records: object[]): void {
  appendFileSync(c.path, records.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

/** One prompt `id` with a tool call `t-<id>`, its result and a reply. */
function prompt(c: Chat, id: string): void {
  append(
    c,
    { kind: "user", ts: tick().toISOString(), content: `prompt ${id}`, id },
    {
      kind: "assistant",
      ts: tick().toISOString(),
      content: [{ type: "tool_use", id: `t-${id}`, name: "Bash", input: {} }],
      stopReason: "tool_use",
    },
    {
      kind: "tool_result",
      ts: tick().toISOString(),
      tool_use_id: `t-${id}`,
      content: "ok",
      isError: false,
    },
    {
      kind: "assistant",
      ts: tick().toISOString(),
      content: [{ type: "text", text: `reply ${id}` }],
      stopReason: "end_turn",
    },
  )
}

function attach(c: Chat, pid: number): void {
  append(c, { kind: "attach", ts: tick().toISOString(), pid, startTime: "x", hostname: "h" })
}

/** A session with the prompts `ids`. */
function session(...ids: string[]): Chat {
  clockMs = 0
  const dir = mkdtempSync(join(tmpdir(), "ma-undo-"))
  dirs.push(dir)
  const c: Chat = { dir, path: join(dir, `${SID}.jsonl`), sid: SID }
  writeFileSync(c.path, "")
  append(c, {
    kind: "meta",
    formatVersion: 1,
    sid: SID,
    createdAt: tick().toISOString(),
    model: "test",
    cwd: "/project",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
  })
  attach(c, 1)
  for (const id of ids) prompt(c, id)
  return c
}

function read(path: string): SessionRecord[] {
  const out = parseLines(readFileSync(path, "utf8"))
  expect(out.dropped).toEqual([])
  return out.records
}

/** The chat of a file: no meta, attach, detach or audit record. */
function chat(path: string): SessionRecord[] {
  return read(path).filter(
    (r) => !["meta", "attach", "detach", "history_edit", "history_restore"].includes(r.kind),
  )
}

/** The ids of the prompts of a file, in order. */
function prompts(path: string): string[] {
  return read(path).flatMap((r) => (r.kind === "user" ? [r.id ?? "?"] : []))
}

function copyPath(c: Chat, n: number): string {
  return join(c.dir, `${copyId(n, c.sid)}.jsonl`)
}

/** Each saved copy of the folder with its bytes. */
function copies(c: Chat): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(c.dir).toSorted())
    if (/-backup-\d+\.jsonl$/.test(name)) out[name] = readFileSync(join(c.dir, name), "utf8")
  return out
}

/** Each file of the folder with its bytes. */
function snapshot(c: Chat): Record<string, string> {
  return Object.fromEntries(
    readdirSync(c.dir)
      .toSorted()
      .map((name) => [name, readFileSync(join(c.dir, name), "utf8")]),
  )
}

/**
 * The count rule of the plugin (`expectFor` for a removed chat), written here
 * again and not with `countTail`: the records after the last `history_edit` or
 * `history_restore` record, or from the file start with none.
 */
function pluginExpect(path: string): RewindExpect {
  let tailRecords = 0
  let lastTs: string | null = null
  for (const r of read(path)) {
    if (r.kind === "history_edit" || r.kind === "history_restore") {
      tailRecords = 0
      lastTs = null
    } else if (["user", "assistant", "tool_result", "compact"].includes(r.kind)) {
      tailRecords++
      lastTs = (r as { ts: string }).ts
    }
  }
  return { tailRecords, lastTs }
}

function rewind(c: Chat, targetUserId: string, deps: RewindDeps = {}) {
  const records = read(c.path)
  const from = records.findIndex((r) => r.kind === "user" && r.id === targetUserId)
  const tail = records
    .slice(from)
    .filter((r) => ["user", "assistant", "tool_result", "compact"].includes(r.kind))
  const last = tail.at(-1) as { ts: string } | undefined
  const out = rewindSession(
    {
      sid: c.sid,
      targetUserId,
      expect: { tailRecords: tail.length, lastTs: last?.ts ?? null },
      mode: "send",
    },
    { dir: c.dir, now: tick, ...deps },
  )
  if (!out.ok) throw new Error(`rewind refused: ${out.code}`)
  return out
}

/** An undo with the counts of the plugin rule. */
function undo(c: Chat, removedChatId: string, deps: RewindDeps = {}) {
  return restoreRemovedChat(
    { sid: c.sid, removedChatId, expect: pluginExpect(c.path) },
    { dir: c.dir, now: tick, ...deps },
  )
}

function newest(c: Chat): string {
  return listRemovedChats(c.sid, { dir: c.dir })[0]?.removedChatId ?? "none"
}

function ids(c: Chat): string[] {
  return listRemovedChats(c.sid, { dir: c.dir }).map((r) => r.removedChatId)
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

describe("listRemovedChats", () => {
  it("gives the rows of the sidecar, newest first, with the counts", () => {
    const c = session("u1", "u2", "u3")
    expect(ids(c)).toEqual([])
    rewind(c, "u3")
    prompt(c, "u4")
    rewind(c, "u2")
    expect(ids(c)).toEqual([copyId(2), copyId(1)])
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({
      by: "rewind",
      prompts: 2,
      replies: 4,
      toolCalls: 2,
      bytes: statSync(copyPath(c, 2)).size,
    })
  })

  it("a copy that the owner deleted by hand is not a row, and its number stays taken", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    rmSync(copyPath(c, 1))
    expect(ids(c)).toEqual([])
    prompt(c, "u3")
    expect(rewind(c, "u3").removedChatId).toBe(copyId(2))
  })
})

// ---------------------------------------------------------------------------
// (a) to (c), (g)
// ---------------------------------------------------------------------------

describe("restoreRemovedChat", () => {
  it("(a) rewind, undo, undo: the old chat, then the try, and each swap makes a copy", () => {
    const c = session("u1", "u2", "u3")
    const old = chat(c.path)
    rewind(c, "u2")
    prompt(c, "try")
    const tried = chat(c.path)
    const copy1 = copies(c)
    const first = read(c.path).find((r) => r.kind === "user" && r.id === "try")

    const one = undo(c, newest(c))
    expect(one).toMatchObject({
      ok: true,
      kind: "undo",
      removedChatId: copyId(2),
      removedRecords: 4,
      cutTs: (first as { ts: string }).ts,
      removedToolUseIds: ["t-try"],
      restoredToolUseIds: ["t-u2", "t-u3"],
    })
    expect(chat(c.path)).toEqual(old)
    expect(chat(copyPath(c, 2))).toEqual(tried)
    expect(read(c.path).at(-1)).toMatchObject({
      kind: "history_restore",
      restoredFrom: copyId(1),
      savedAs: copyId(2),
      removed: { prompts: 1, replies: 2, toolCalls: 1 },
    })
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({
      removedChatId: copyId(2),
      by: "undo",
      backupSid: copyId(2),
      backupOfSid: SID,
      prompts: 1,
      bytes: statSync(copyPath(c, 2)).size,
    })

    const copy2 = copies(c)
    expect(copy2).toMatchObject(copy1)
    const two = undo(c, newest(c))
    expect(two).toMatchObject({
      ok: true,
      removedChatId: copyId(3),
      removedRecords: 0,
      removedToolUseIds: ["t-u2", "t-u3"],
      restoredToolUseIds: ["t-try"],
    })
    expect(chat(c.path)).toEqual(tried)
    expect(chat(copyPath(c, 3))).toEqual(old)
    expect(copies(c)).toMatchObject(copy2)
    expect(existsSync(join(c.dir, `${SID}.rewind.lock`))).toBe(false)
    expect(readdirSync(c.dir).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })

  it("(b) rewind, 3 new prompts, undo: the old chat is back and the 3 prompts are in a copy", () => {
    const c = session("u1", "u2", "u3")
    const old = chat(c.path)
    rewind(c, "u2")
    for (const id of ["n1", "n2", "n3"]) prompt(c, id)
    expect(undo(c, newest(c))).toMatchObject({ ok: true, removedRecords: 12 })
    expect(chat(c.path)).toEqual(old)
    expect(prompts(copyPath(c, 2))).toEqual(["u1", "n1", "n2", "n3"])
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({ prompts: 3 })
    expect(undo(c, newest(c))).toMatchObject({ ok: true })
    expect(prompts(c.path)).toEqual(["u1", "n1", "n2", "n3"])
  })

  it("(c) rewind A, rewind B, undo to the OLDER chat by its id, then one undo back", () => {
    const c = session("u1", "u2", "u3")
    const beforeA = chat(c.path)
    rewind(c, "u3")
    prompt(c, "a")
    rewind(c, "u2")
    prompt(c, "b")
    const present = chat(c.path)
    const kept = copies(c)
    expect(ids(c)).toEqual([copyId(2), copyId(1)])

    expect(undo(c, copyId(1))).toMatchObject({ ok: true, removedChatId: copyId(3) })
    expect(chat(c.path)).toEqual(beforeA)
    expect(ids(c)).toEqual([copyId(3), copyId(2), copyId(1)])
    expect(copies(c)).toMatchObject(kept)
    expect(undo(c, newest(c))).toMatchObject({ ok: true })
    expect(chat(c.path)).toEqual(present)
  })

  it("accepts EACH id of the list", () => {
    const build = () => {
      const c = session("u1", "u2", "u3")
      rewind(c, "u3")
      prompt(c, "a")
      rewind(c, "u2")
      prompt(c, "b")
      undo(c, copyId(2))
      prompt(c, "d")
      return c
    }
    const all = ids(build())
    expect(all.length).toBe(3)
    for (const id of all) {
      const c = build()
      const wanted = chat(join(c.dir, `${id}.jsonl`))
      expect(undo(c, id)).toMatchObject({ ok: true })
      expect(chat(c.path)).toEqual(wanted)
    }
  })

  it("6 rewinds and 6 undos give 12 rows and 12 copy files", () => {
    const c = session("u1", "u2")
    for (let i = 0; i < 6; i++) {
      rewind(c, "u2")
      prompt(c, `try${i}`)
      expect(undo(c, newest(c))).toMatchObject({ ok: true })
      expect(prompts(c.path)).toEqual(["u1", "u2"])
    }
    expect(ids(c).length).toBe(12)
    expect(Object.keys(copies(c)).length).toBe(12)
  })

  it("(g) a rewind past a compaction, then undo: the compact record comes back", () => {
    const c = session("u1", "u2")
    append(c, {
      kind: "compact",
      ts: tick().toISOString(),
      reason: "manual",
      compactKind: "local",
      messagesBefore: 8,
      messagesAfter: 1,
      replacementMessages: [{ role: "user", content: "the summary" }],
    })
    prompt(c, "u3")
    const old = chat(c.path)
    const cut = rewind(c, "u2")
    expect(JSON.stringify(cut.modelMessages)).not.toContain("the summary")
    expect(read(c.path).some((r) => r.kind === "compact")).toBe(false)

    const out = undo(c, newest(c))
    if (!out.ok) throw new Error(out.code)
    expect(chat(c.path)).toEqual(old)
    expect(read(c.path).filter((r) => r.kind === "compact").length).toBe(1)
    // The live messages come from the fold of the restored chat: summary, then u3.
    const model = JSON.stringify(out.modelMessages)
    expect(model).toContain("the summary")
    expect(model).toContain("prompt u3")
    expect(model).not.toContain("prompt u1")
  })

  it("(g) a compaction in the try counts, and goes to the saved copy", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    append(c, {
      kind: "compact",
      ts: tick().toISOString(),
      reason: "manual",
      compactKind: "local",
      messagesBefore: 4,
      messagesAfter: 1,
      replacementMessages: [{ role: "user", content: "the summary" }],
    })
    expect(pluginExpect(c.path).tailRecords).toBe(1)
    expect(undo(c, newest(c))).toMatchObject({ ok: true, removedRecords: 1 })
    expect(read(copyPath(c, 2)).some((r) => r.kind === "compact")).toBe(true)
    // The try has no prompt and no reply, but it has a record: it must stay a row.
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({
      removedChatId: copyId(2),
      noCounts: true,
    })
  })

  it("keeps the meta, attach and detach records of the active file", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    attach(c, 77)
    append(c, { kind: "detach", ts: tick().toISOString(), pid: 77, reason: "exit" })
    attach(c, 78)
    const meta = read(c.path)[0]
    const before = read(c.path).filter((r) => r.kind === "attach" || r.kind === "detach")
    expect(undo(c, newest(c))).toMatchObject({ ok: true, removedRecords: 0 })
    const now = read(c.path)
    expect(now[0]).toEqual(meta)
    expect(now.filter((r) => r.kind === "meta").length).toBe(1)
    expect(now.filter((r) => r.kind === "attach" || r.kind === "detach")).toEqual(before)
    expect(now.at(-1)?.kind).toBe("history_restore")
  })

  it("with no try: cutTs is the time of the act, and the empty try is not a row", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    const out = undo(c, newest(c))
    if (!out.ok) throw new Error(out.code)
    expect(out.cutTs).toBe((read(c.path).at(-1) as { ts: string }).ts)
    expect(existsSync(copyPath(c, 2))).toBe(true)
    expect(ids(c)).toEqual([copyId(1)])
  })

  it("with no try, but the source copy is gone: the saved copy is a row", () => {
    const c = session("u1", "u2", "u3")
    rewind(c, "u3")
    prompt(c, "a")
    rewind(c, "a")
    undo(c, copyId(1))
    const only = chat(c.path)
    // The owner deletes the copy that the active chat came from.
    rmSync(copyPath(c, 1))
    expect(undo(c, copyId(2))).toMatchObject({ ok: true, removedChatId: copyId(4) })
    expect(newest(c)).toBe(copyId(4))
    expect(undo(c, copyId(4))).toMatchObject({ ok: true })
    expect(chat(c.path)).toEqual(only)
  })

  it("writes the counts, the texts and the note of the caller", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    prompt(c, "try")
    const counts = {
      prompts: 1,
      replies: 2,
      toolCalls: 1,
      firstTs: "a",
      lastTs: "b",
      firstNumber: 2,
      lastNumber: 2,
    }
    const note = { firstRemoved: 2, lastRemoved: 2, filesThatStay: ["x.ts"], text: "M1" }
    const out = restoreRemovedChat(
      {
        sid: SID,
        removedChatId: copyId(1),
        expect: pluginExpect(c.path),
        removed: { counts, firstText: "f".repeat(300), lastText: "last" },
        note,
      },
      { dir: c.dir, now: tick },
    )
    expect(out).toMatchObject({ ok: true })
    expect(read(c.path).at(-1)).toMatchObject({ removed: counts, notePending: note })
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({
      ...counts,
      firstText: "f".repeat(200),
      lastText: "last",
    })
  })
})

// ---------------------------------------------------------------------------
// The count rule
// ---------------------------------------------------------------------------

describe("the count rule: after the last audit record, or from the file start", () => {
  /** 2 prompts (8 counted records), and one removed chat that no audit record of the file names. */
  function noAudit(): Chat {
    const c = session("u1", "u2")
    rewind(c, "u2")
    const lines = readFileSync(c.path, "utf8").split("\n")
    writeFileSync(c.path, lines.filter((l) => !l.includes('"history_edit"')).join("\n"))
    prompt(c, "x")
    return c
  }

  it("0 audit records: from the file start", () => {
    const c = noAudit()
    const expected = pluginExpect(c.path)
    expect(expected.tailRecords).toBe(8)
    expect(undo(c, copyId(1))).toMatchObject({ ok: true })
  })

  it("1 audit record: after the history_edit record", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    prompt(c, "x")
    append(c, { kind: "note", ts: tick().toISOString(), text: "not counted" })
    attach(c, 9)
    expect(pluginExpect(c.path).tailRecords).toBe(4)
    expect(undo(c, copyId(1))).toMatchObject({ ok: true })
  })

  it("2 audit records: after the last one, the history_restore record", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    prompt(c, "x")
    rewind(c, "x")
    prompt(c, "y")
    undo(c, copyId(2))
    prompt(c, "z")
    prompt(c, "z2")
    const audits = read(c.path).filter(
      (r) => r.kind === "history_edit" || r.kind === "history_restore",
    )
    expect(audits.map((r) => r.kind)).toEqual(["history_edit", "history_restore"])
    expect(pluginExpect(c.path).tailRecords).toBe(8)
    expect(undo(c, copyId(1))).toMatchObject({ ok: true })
  })

  it.each([
    ["a count that is too low", { tailRecords: 3 }],
    ["a count from the file start", { tailRecords: 8 }],
    ["another last time", { lastTs: "2027-01-01T00:00:00.000Z" }],
  ])("%s gives `changed` with the counts of now, and nothing changes", (_name, wrong) => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    prompt(c, "x")
    const now = pluginExpect(c.path)
    const before = snapshot(c)
    const out = restoreRemovedChat(
      { sid: SID, removedChatId: copyId(1), expect: { ...now, ...wrong } },
      { dir: c.dir, now: tick },
    )
    expect(out).toMatchObject({ ok: false, code: "changed", now })
    expect(snapshot(c)).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// (d) Refusals
// ---------------------------------------------------------------------------

describe("(d) a refused undo changes nothing", () => {
  function ready(): Chat {
    const c = session("u1", "u2", "u3")
    rewind(c, "u2")
    prompt(c, "try")
    return c
  }

  it.each(["nope", copyId(9), "../x", "", SID])("the id %p gives `copy_missing`", (id) => {
    const c = ready()
    const before = snapshot(c)
    expect(undo(c, id)).toMatchObject({ ok: false, code: "copy_missing" })
    expect(snapshot(c)).toEqual(before)
  })

  it("a copy file that is absent gives `copy_missing`", () => {
    const c = ready()
    rmSync(copyPath(c, 1))
    const before = snapshot(c)
    expect(undo(c, copyId(1))).toMatchObject({ ok: false, code: "copy_missing" })
    expect(snapshot(c)).toEqual(before)
  })

  it.each([
    ["cut in the middle of a line", (t: string) => t.slice(0, Math.floor(t.length / 2))],
    ["cut at the end of a line", (t: string) => `${t.split("\n").slice(0, 4).join("\n")}\n`],
    ["a bad line in the middle", (t: string) => t.replace('{"kind":"user"', '{"kind":"us\n"er"')],
    ["empty", () => ""],
    ["no meta record", (t: string) => `${t.split("\n").slice(1).join("\n")}${" ".repeat(999)}\n`],
  ])("C-08: a copy that is damaged (%s) gives `copy_missing` and stays", (_name, damage) => {
    const c = ready()
    const text = readFileSync(copyPath(c, 1), "utf8")
    writeFileSync(copyPath(c, 1), damage(text))
    const before = snapshot(c)
    expect(undo(c, copyId(1))).toMatchObject({ ok: false, code: "copy_missing" })
    expect(snapshot(c)).toEqual(before)
  })

  it("a torn line AFTER the recorded size of the copy does not block the undo", () => {
    const c = ready()
    const wanted = chat(copyPath(c, 1))
    // A crash while the late lines of another process went to the copy.
    appendFileSync(copyPath(c, 1), '{"kind":"user","ts":"torn')
    expect(undo(c, copyId(1))).toMatchObject({ ok: true })
    expect(chat(c.path)).toEqual(wanted)
  })

  it("an absent session gives `not_found`, and an unsafe id `invalid_input`", () => {
    const c = ready()
    const none = { removedChatId: copyId(1), expect: { tailRecords: 0, lastTs: null } }
    expect(restoreRemovedChat({ sid: "absent", ...none }, { dir: c.dir })).toMatchObject({
      code: "not_found",
    })
    expect(restoreRemovedChat({ sid: "../x", ...none }, { dir: c.dir })).toMatchObject({
      code: "invalid_input",
    })
  })

  it("the host check sees the restored chat, and its throw refuses the undo", () => {
    const c = ready()
    const before = snapshot(c)
    const seen: PreparedRewind[] = []
    const refuse = (code?: string) =>
      undo(c, copyId(1), {
        beforeWrite: (p) => {
          seen.push(p)
          throw Object.assign(new Error("no"), code ? { code } : {})
        },
      })
    expect(refuse("compacting")).toMatchObject({ ok: false, code: "compacting" })
    expect(refuse("busy")).toMatchObject({ ok: false, code: "busy" })
    expect(refuse()).toMatchObject({ ok: false, code: "busy" })
    const withoutLock = Object.fromEntries(
      Object.entries(snapshot(c)).filter(([n]) => !n.endsWith(".lock")),
    )
    expect(withoutLock).toEqual(before)
    expect(seen[0]).toMatchObject({ kind: "undo", removedRecords: 4 })
    expect(seen[0]?.targetUserId).toBeUndefined()
    expect(JSON.stringify(seen[0]?.modelMessages)).toContain("prompt u3")
    expect(JSON.stringify(seen[0]?.modelMessages)).not.toContain("prompt try")
  })

  it("an async host check gives `handler_unavailable`", () => {
    const c = ready()
    const before = snapshot(c)
    const out = undo(c, copyId(1), {
      beforeWrite: (async () => {
        throw new Error("late")
      }) as unknown as () => void,
    })
    expect(out).toMatchObject({ ok: false, code: "handler_unavailable" })
    expect(snapshot(c)).toEqual(before)
  })

  it("a call during another call gets `locked`", () => {
    const c = ready()
    let inner: unknown
    const outer = undo(c, copyId(1), {
      beforeWrite: () => {
        inner = undo(c, copyId(1))
      },
    })
    expect(inner).toMatchObject({ ok: false, code: "locked" })
    expect(outer).toMatchObject({ ok: true })
  })

  it.skipIf(IS_ROOT)("a folder that becomes read-only gives `save_failed`", () => {
    const c = ready()
    const before = snapshot(c)
    const out = undo(c, copyId(1), { beforeWrite: () => chmodSync(c.dir, 0o555) })
    chmodSync(c.dir, 0o755)
    rmSync(join(c.dir, `${SID}.rewind.lock`), { force: true })
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(snapshot(c)).toEqual(before)
  })

  it("a sidecar that cannot be written gives `save_failed` and leaves no new copy", () => {
    const c = ready()
    const before = copies(c)
    const active = readFileSync(c.path, "utf8")
    const out = undo(c, copyId(1), {
      beforeWrite: () => chmodSync(removedSidecarPath(SID, c.dir), 0o444),
    })
    chmodSync(removedSidecarPath(SID, c.dir), 0o644)
    if (IS_ROOT) return
    expect(out).toMatchObject({ ok: false, code: "save_failed" })
    expect(readFileSync(c.path, "utf8")).toBe(active)
    expect(copies(c)).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// (e) A copy of a parent session
// ---------------------------------------------------------------------------

describe("(e) a fork uses the copy of its parent", () => {
  function fork(c: Chat): Chat {
    const store = SessionStore.fork({
      srcSid: c.sid,
      dstSid: "fork-sid",
      model: "test",
      cwd: "/project",
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
      dir: c.dir,
      now: tick,
      lineage: null,
    })
    return { dir: c.dir, path: store.path, sid: "fork-sid" }
  }

  it("reads the copy of the parent, and never writes or deletes it", () => {
    const p = session("u1", "u2")
    const old = chat(p.path)
    rewind(p, "u2")
    const f = fork(p)
    prompt(f, "in-fork")
    const parentFiles = snapshot(p)
    expect(listRemovedChats(f.sid, { dir: f.dir })[0]).toMatchObject({
      removedChatId: copyId(1),
      backupOfSid: SID,
    })

    expect(undo(f, copyId(1))).toMatchObject({ ok: true, removedChatId: copyId(1, f.sid) })
    expect(chat(f.path)).toEqual(old)
    expect(read(f.path)[0]).toMatchObject({ kind: "meta", sid: f.sid, parentSid: SID })
    expect(read(copyPath(f, 1))[0]).toMatchObject({ backup: true, backupOfSid: f.sid })
    expect(undo(f, newest(f))).toMatchObject({ ok: true })
    expect(prompts(f.path)).toEqual(["u1", "in-fork"])

    const after = snapshot(p)
    for (const name of [`${SID}.jsonl`, `${copyId(1)}.jsonl`, `${SID}.removed.jsonl`])
      expect(after[name]).toBe(parentFiles[name] ?? "absent before")
  })

  it("review B-2: P rewinds, F forks, P undoes and rewinds again, an undo in F works", () => {
    const p = session("u1", "u2")
    const first = chat(p.path)
    rewind(p, "u2")
    const f = fork(p)
    prompt(p, "p1")
    undo(p, copyId(1))
    prompt(p, "p2")
    rewind(p, "u1")
    expect(ids(f)).toEqual([copyId(1)])
    expect(undo(f, newest(f))).toMatchObject({ ok: true })
    expect(chat(f.path)).toEqual(first)
  })
})

// ---------------------------------------------------------------------------
// (f) Crash and concurrency
// ---------------------------------------------------------------------------

describe("(f) a crash after a step of the undo", () => {
  function ready() {
    const c = session("u1", "u2", "u3")
    const old = chat(c.path)
    rewind(c, "u2")
    prompt(c, "try")
    return { c, old, tried: chat(c.path), active: readFileSync(c.path, "utf8"), kept: copies(c) }
  }
  const late = { kind: "user", ts: "2027-01-01T11:00:00.000Z", content: "late", id: "late" }

  it.each([4, 5, 6, 7, 8] as const)(
    "step %i: one full chat, each copy, and a next undo",
    (step) => {
      const { c, old, tried, active, kept } = ready()
      const seen: number[] = []
      expect(() =>
        undo(c, copyId(1), {
          fault: (s) => {
            seen.push(s)
            if (s === step) throw new Error("crash")
          },
        }),
      ).toThrow("crash")
      expect(seen).toEqual([4, 5, 6, 7, 8].filter((s) => s <= step))
      // The active file is the full present chat (the same bytes), or the full restored chat.
      if (step < 8) expect(readFileSync(c.path, "utf8")).toBe(active)
      else expect(chat(c.path)).toEqual(old)
      // No copy is lost, and the new copy holds the full present chat.
      expect(copies(c)).toMatchObject(kept)
      expect(chat(copyPath(c, 2))).toEqual(tried)

      // A later process takes the stale lock.
      const id = step < 8 ? copyId(1) : copyId(2)
      expect(undo(c, id, { pidAlive: () => true })).toMatchObject({ code: "locked" })
      expect(undo(c, id, { pidAlive: () => false })).toMatchObject({
        ok: true,
        removedChatId: copyId(3),
      })
      expect(chat(c.path)).toEqual(step < 8 ? old : tried)
      expect(copies(c)).toMatchObject(kept)
    },
  )

  it.each([4, 5, 6] as const)(
    "an append after step %i gives `changed`, with no new copy",
    (step) => {
      const { c, active, kept } = ready()
      const out = undo(c, copyId(1), {
        fault: (s) => {
          if (s === step) append(c, late)
        },
      })
      expect(out).toMatchObject({ ok: false, code: "changed", now: { tailRecords: 5 } })
      expect(readFileSync(c.path, "utf8")).toBe(`${active}${JSON.stringify(late)}\n`)
      expect(copies(c)).toEqual(kept)
      expect(ids(c)).toEqual([copyId(1)])
      // The next act takes a new number.
      expect(undo(c, copyId(1))).toMatchObject({ ok: true, removedChatId: copyId(3) })
    },
  )

  it("an append after step 7 goes to the saved copy, with a new sidecar line", () => {
    const { c, old, tried } = ready()
    const out = undo(c, copyId(1), {
      fault: (s) => {
        if (s === 7) append(c, late)
      },
    })
    expect(out).toMatchObject({ ok: true, removedRecords: 5 })
    expect(chat(c.path)).toEqual(old)
    expect(chat(copyPath(c, 2))).toEqual([...tried, late as SessionRecord])
    expect(listRemovedChats(SID, { dir: c.dir })[0]).toMatchObject({
      removedChatId: copyId(2),
      prompts: 2,
      bytes: statSync(copyPath(c, 2)).size,
    })
  })

  it("an append after step 7 makes an empty try a row", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    undo(c, copyId(1), {
      fault: (s) => {
        if (s === 7) append(c, late)
      },
    })
    expect(newest(c)).toBe(copyId(2))
    expect(prompts(copyPath(c, 2))).toEqual(["u1", "late"])
  })

  it("2 processes undo at the same time: one ok, the other refused, each chat is there", async () => {
    const { c, old, tried, kept } = ready()
    const input = { sid: SID, removedChatId: copyId(1), expect: pluginExpect(c.path) }
    const script = `
      const { restoreRemovedChat } = await import(${JSON.stringify(join(import.meta.dir, "session-rewind-restore.ts"))})
      const out = restoreRemovedChat(${JSON.stringify(input)}, {
        dir: ${JSON.stringify(c.dir)},
        beforeWrite: () => { const end = Date.now() + 400; while (Date.now() < end) {} },
      })
      process.stdout.write(JSON.stringify({ ok: out.ok, code: out.code }))
    `
    const run = async () => {
      const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
      const out = await new Response(proc.stdout).text()
      await proc.exited
      return JSON.parse(out) as { ok: boolean; code?: string }
    }
    const results = await Promise.all([run(), run()])
    expect(results.filter((r) => r.ok).length).toBe(1)
    expect(["locked", "changed"]).toContain(results.find((r) => !r.ok)?.code ?? "")
    expect(chat(c.path)).toEqual(old)
    expect(chat(copyPath(c, 2))).toEqual(tried)
    expect(copies(c)).toMatchObject(kept)
    expect(Object.keys(copies(c)).length).toBe(2)
  }, 30_000)

  it("a same-size replace between the read and the first write gives `changed`", () => {
    const { c, active, kept } = ready()
    const other = active.replace("prompt try", "PROMPT TRY")
    expect(other.length).toBe(active.length)
    const out = undo(c, copyId(1), {
      beforeWrite: () => {
        writeFileSync(join(c.dir, "other"), other)
        renameSync(join(c.dir, "other"), c.path)
      },
    })
    expect(out).toMatchObject({ ok: false, code: "changed" })
    expect(readFileSync(c.path, "utf8")).toBe(other)
    expect(copies(c)).toEqual(kept)
  })
})

// ---------------------------------------------------------------------------
// (h) The stale check, and the line of a hostile sidecar
// ---------------------------------------------------------------------------

describe("(h) the stale check", () => {
  it("a store with staleCheck appends after an undo, and the prompt is in the restored chat", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    const store = SessionStore.open({
      sid: SID,
      dir: c.dir,
      model: "test",
      cwd: "/project",
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "0",
      existsOk: true,
      staleCheck: true,
      now: tick,
    })
    store.appendUser("before the undo", tick())
    expect(undo(c, copyId(1))).toMatchObject({ ok: true })
    expect(store.isStale()).toBe(false)
    const id = store.appendUser("after the undo", tick())
    expect(prompts(c.path)).toEqual(["u1", "u2", id])
  })
})

describe("the sidecar names a file that is not a saved copy", () => {
  it("gives `copy_missing` and changes nothing", () => {
    const c = session("u1", "u2")
    rewind(c, "u2")
    const row = listRemovedChats(SID, { dir: c.dir })[0]
    if (!row) throw new Error("no row")
    // `other` is a normal session, not a saved copy.
    writeFileSync(join(c.dir, "other.jsonl"), readFileSync(c.path, "utf8"))
    const { bytes: _bytes, ...rest } = row
    appendRemovedLine(SID, c.dir, { ...rest, removedChatId: "other", backupSid: "other" })
    const before = snapshot(c)
    expect(ids(c)).toContain("other")
    expect(undo(c, "other")).toMatchObject({ ok: false, code: "copy_missing" })
    expect(snapshot(c)).toEqual(before)
  })
})
