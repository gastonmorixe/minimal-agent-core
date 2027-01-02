/**
 * What stays in the active file after a rewind or an undo, with real files:
 * the process records (M1 of the final review), and the current target (M2).
 * Also the side file for late lines that the saved copy cannot take (m2).
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { RewindExpect } from "./rewind-records.ts"
import { getSessionLiveness } from "./session-liveness.ts"
import { lastTargetSwitch, loadSession } from "./session-restore.ts"
import { type RewindDeps, rewindSession } from "./session-rewind.ts"
import { restoreRemovedChat } from "./session-rewind-restore.ts"
import { parseLines, type SessionRecord } from "./session-store.ts"

const SID = "stay-sid"
const IS_ROOT = process.getuid?.() === 0
const COUNTED = ["user", "assistant", "tool_result", "compact"]
const dirs: string[] = []
let seconds = 0

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Each call is 1 second later. */
function tick(): Date {
  seconds++
  return new Date(Date.parse("2027-01-01T10:00:00.000Z") + seconds * 1000)
}

const now = (): string => tick().toISOString()

const attach = (pid: number) => ({
  kind: "attach",
  ts: now(),
  pid,
  ppid: 1,
  startTime: `start-${pid}`,
  hostname: "h",
  agentVersion: "0",
})
const detach = (pid: number) => ({ kind: "detach", ts: now(), pid, reason: "exit" })
const user = (id: string) => ({ kind: "user", ts: now(), content: `prompt ${id}`, id })
/** A reply with a thinking block that names the model that made it. */
const reply = (model: string, text: string) => ({
  kind: "assistant",
  ts: now(),
  content: [
    { type: "thinking", thinking: `thinking of ${model}`, signature: "sig" },
    { type: "text", text },
  ],
  stopReason: "end_turn",
})
const switchTo = (model: string, discardedThinking = true) => ({
  kind: "target_switch",
  ts: now(),
  providerId: `p-${model}`,
  credentialName: `c-${model}`,
  model,
  effort: "high",
  discardedThinking,
})

interface Chat {
  dir: string
  path: string
}

/** A session on model A with the records of `build`. */
function session(build: () => object[]): Chat {
  seconds = 0
  const dir = mkdtempSync(join(tmpdir(), "ma-rewind-stay-"))
  dirs.push(dir)
  const meta = {
    kind: "meta",
    formatVersion: 1,
    sid: SID,
    createdAt: now(),
    model: "A",
    provider: "p-A",
    credentialName: "c-A",
    cwd: "/project",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
  }
  const c = { dir, path: join(dir, `${SID}.jsonl`) }
  writeFileSync(c.path, "")
  append(c, meta, ...build())
  return c
}

function append(c: Chat, ...records: object[]): void {
  appendFileSync(c.path, records.map((r) => `${JSON.stringify(r)}\n`).join(""))
}

function read(path: string): SessionRecord[] {
  const out = parseLines(readFileSync(path, "utf8"))
  expect(out.dropped).toEqual([])
  return out.records
}

const kinds = (c: Chat): string[] => read(c.path).map((r) => r.kind)

/** The counts of the plugin, by its own rule and not with `countTail`. */
function expectFrom(c: Chat, isStart: (r: SessionRecord) => boolean): RewindExpect {
  const records = read(c.path)
  const tail = records.slice(records.findLastIndex(isStart)).filter((r) => COUNTED.includes(r.kind))
  return {
    tailRecords: tail.length,
    lastTs: (tail.at(-1) as { ts: string } | undefined)?.ts ?? null,
  }
}

function rewind(c: Chat, targetUserId: string, deps: RewindDeps = {}) {
  const out = rewindSession(
    {
      sid: SID,
      targetUserId,
      expect: expectFrom(c, (r) => r.kind === "user" && r.id === targetUserId),
      mode: "send",
    },
    { dir: c.dir, now: tick, ...deps },
  )
  if (!out.ok) throw new Error(`rewind refused: ${out.code}`)
  return out
}

function undo(c: Chat, removedChatId: string, deps: RewindDeps = {}) {
  const out = restoreRemovedChat(
    {
      sid: SID,
      removedChatId,
      expect: expectFrom(c, (r) => r.kind === "history_edit" || r.kind === "history_restore"),
    },
    { dir: c.dir, now: tick, ...deps },
  )
  if (!out.ok) throw new Error(`undo refused: ${out.code}`)
  return out
}

function copyOf(c: Chat, id: string): SessionRecord[] {
  return read(join(c.dir, `${id}.jsonl`))
}

/** The chat records of a list: what a saved copy must hold. */
function chatOf(records: readonly SessionRecord[]): SessionRecord[] {
  return records.filter((r) => !["meta", "attach", "detach"].includes(r.kind))
}

function liveness(c: Chat) {
  return getSessionLiveness(SID, {
    dir: c.dir,
    hostname: () => "h",
    probe: () => "alive",
    readStart: (pid) => `start-${pid}`,
  })
}

/** What a resume of the file sends to the model. */
const resumed = (c: Chat) => loadSession(SID, c.dir).messages

describe("M1: the process records stay after a rewind", () => {
  const resumedChat = () =>
    session(() => [
      attach(1),
      user("u1"),
      reply("A", "r1"),
      user("u2"),
      reply("A", "r2"),
      detach(1),
      attach(2),
      user("u3"),
      reply("A", "r3"),
    ])

  it("a rewind to a prompt from before the resume: the session still reads as live", () => {
    const c = resumedChat()
    const before = read(c.path)
    expect(liveness(c)).toMatchObject({ status: "live", pid: 2 })

    const out = rewind(c, "u2")

    expect(liveness(c)).toMatchObject({ status: "live", pid: 2 })
    expect(kinds(c)).toEqual([
      "meta",
      "attach",
      "user",
      "assistant",
      "detach",
      "attach",
      "history_edit",
    ])
    const isProcess = (r: SessionRecord) => r.kind === "attach" || r.kind === "detach"
    expect(read(c.path).filter(isProcess)).toEqual(before.filter(isProcess))
    // The saved copy has the full chat. A process record is not removed, so it does not count.
    expect(copyOf(c, out.removedChatId).slice(1)).toEqual(chatOf(before))
    expect(out.removedRecords).toBe(4)
    expect(read(c.path).at(-1)).toMatchObject({ kind: "history_edit", droppedRecordCount: 4 })
    expect(out.modelMessages).toEqual(resumed(c))
  })

  it("a second rewind and an undo keep them too, one time each", () => {
    const c = resumedChat()
    rewind(c, "u2")
    append(c, user("n1"), reply("A", "n1"))
    const second = rewind(c, "u1")
    expect(kinds(c)).toEqual(["meta", "attach", "detach", "attach", "history_edit"])
    undo(c, second.removedChatId)
    expect(kinds(c).filter((k) => k === "attach" || k === "detach")).toEqual([
      "attach",
      "detach",
      "attach",
    ])
    expect(liveness(c)).toMatchObject({ status: "live", pid: 2 })
  })
})

describe("M2: the current target stays after a rewind", () => {
  const switched = () =>
    session(() => [
      attach(1),
      user("u1"),
      reply("A", "r1"),
      user("u2"),
      reply("A", "r2"),
      switchTo("B"),
      user("u3"),
      reply("B", "r3"),
    ])

  it("a rewind past the switch: a resume takes the target of now, with no old thinking", () => {
    const c = switched()
    const before = read(c.path)
    const target = lastTargetSwitch(before)
    expect(target?.model).toBe("B")

    const out = rewind(c, "u2")

    expect(kinds(c)).toEqual([
      "meta",
      "attach",
      "user",
      "assistant",
      "target_switch",
      "history_edit",
    ])
    expect(lastTargetSwitch(read(c.path))).toEqual(target)
    expect(JSON.stringify(out.modelMessages)).toContain("r1")
    expect(JSON.stringify(out.modelMessages)).not.toContain("thinking of A")
    expect(out.modelMessages).toEqual(resumed(c))
    expect(copyOf(c, out.removedChatId).slice(1)).toEqual(chatOf(before))
  })

  it("2 switches in the cut part: only the last one, and a discard of the first stays true", () => {
    const c = session(() => [
      user("u1"),
      reply("A", "r1"),
      user("u2"),
      switchTo("B", true),
      reply("B", "r2"),
      switchTo("C", false),
      user("u3"),
    ])
    const out = rewind(c, "u2")
    const switches = read(c.path).filter((r) => r.kind === "target_switch")
    expect(switches.length).toBe(1)
    expect(switches[0]).toMatchObject({ model: "C", providerId: "p-C", discardedThinking: true })
    expect(JSON.stringify(out.modelMessages)).not.toContain("thinking of A")
    expect(out.modelMessages).toEqual(resumed(c))
    // The copy has the 2 records as they were.
    expect(
      copyOf(c, out.removedChatId).flatMap((r) =>
        r.kind === "target_switch" ? [[r.model, r.discardedThinking]] : [],
      ),
    ).toEqual([
      ["B", true],
      ["C", false],
    ])
  })

  it("no switch in the cut part: no new record, and the thinking stays", () => {
    const c = switched()
    const out = rewind(c, "u3")
    expect(kinds(c).filter((k) => k === "target_switch").length).toBe(1)
    expect(kinds(c).at(-1)).toBe("history_edit")
    expect(JSON.stringify(out.modelMessages)).not.toContain("thinking of A")

    const plain = session(() => [user("u1"), reply("A", "r1"), user("u2"), reply("A", "r2")])
    const cut = rewind(plain, "u2")
    expect(kinds(plain)).toEqual(["meta", "user", "assistant", "history_edit"])
    expect(JSON.stringify(cut.modelMessages)).toContain("thinking of A")
    expect(cut.modelMessages).toEqual(resumed(plain))
  })

  it("the saved copy does not change when a tool result follows a prompt with blocks", () => {
    const c = session(() => [
      { ...user("u1"), content: [{ type: "text", text: "one" }] },
      {
        kind: "assistant",
        ts: now(),
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
        stopReason: "tool_use",
      },
      // A queued prompt can come between the call and its result.
      { ...user("q1"), content: [{ type: "text", text: "queued" }] },
      { kind: "tool_result", ts: now(), tool_use_id: "t1", content: "ok", isError: false },
      reply("A", "r1"),
      user("u2"),
    ])
    const before = read(c.path)
    const out = rewind(c, "u2")
    expect(copyOf(c, out.removedChatId).slice(1)).toEqual(chatOf(before))
  })
})

describe("M2: the current target stays after an undo", () => {
  const plain = () =>
    session(() => [attach(1), user("u1"), reply("A", "r1"), user("u2"), reply("A", "r2")])

  it("a switch in the try: the restored chat ends on the target of now", () => {
    const c = plain()
    const cut = rewind(c, "u2")
    append(c, switchTo("B"), user("n1"), reply("B", "n1"))
    const out = undo(c, cut.removedChatId)
    expect(lastTargetSwitch(read(c.path))).toMatchObject({
      providerId: "p-B",
      credentialName: "c-B",
      model: "B",
      effort: "high",
      discardedThinking: true,
    })
    expect(kinds(c).slice(-2)).toEqual(["target_switch", "history_restore"])
    expect(JSON.stringify(out.modelMessages)).toContain("r2")
    expect(JSON.stringify(out.modelMessages)).not.toContain("thinking of A")
    expect(out.modelMessages).toEqual(resumed(c))
    // The copy that the undo used and the copy of the try do not change.
    expect(copyOf(c, cut.removedChatId).some((r) => r.kind === "target_switch")).toBe(false)
    expect(copyOf(c, out.removedChatId).filter((r) => r.kind === "target_switch").length).toBe(1)
  })

  it("rewind past a switch, then undo: the restored chat has its own switch, and no second one", () => {
    const c = session(() => [
      user("u1"),
      reply("A", "r1"),
      user("u2"),
      switchTo("B"),
      reply("B", "r2"),
    ])
    const before = read(c.path)
    const out = undo(c, rewind(c, "u2").removedChatId)
    expect(chatOf(read(c.path)).slice(0, -1)).toEqual(chatOf(before))
    // The thinking of B is still good: the target is B.
    expect(JSON.stringify(out.modelMessages)).toContain("thinking of B")
    expect(out.modelMessages).toEqual(resumed(c))
  })

  it("an undo to a chat with a switch, while the session is on its first target", () => {
    const c = session(() => [
      user("u1"),
      reply("A", "r1"),
      user("u2"),
      switchTo("B"),
      reply("B", "r2"),
    ])
    const cut = rewind(c, "u2")
    // A file of a build before this fix: the rewind did not keep the switch.
    const old = readFileSync(c.path, "utf8").split("\n")
    writeFileSync(c.path, old.filter((l) => !l.includes('"target_switch"')).join("\n"))
    const out = undo(c, cut.removedChatId)
    expect(lastTargetSwitch(read(c.path))).toMatchObject({
      providerId: "p-A",
      credentialName: "c-A",
      model: "A",
      discardedThinking: true,
    })
    expect(out.modelMessages).toEqual(resumed(c))
  })

  it("a switch and a switch back in the try: the file still names the target, and the thinking stays", () => {
    const c = plain()
    const cut = rewind(c, "u2")
    append(c, switchTo("B"), user("n1"), reply("B", "n1"), switchTo("A"))
    const out = undo(c, cut.removedChatId)
    // A resume takes no target from the meta record, so the file must have a switch record.
    expect(lastTargetSwitch(read(c.path))).toMatchObject({ model: "A", discardedThinking: false })
    expect(JSON.stringify(out.modelMessages)).toContain("thinking of A")
    expect(out.modelMessages).toEqual(resumed(c))
  })

  it("no switch at all: no new record, and the thinking stays", () => {
    const c = plain()
    const out = undo(c, rewind(c, "u2").removedChatId)
    expect(kinds(c)).not.toContain("target_switch")
    expect(JSON.stringify(out.modelMessages)).toContain("thinking of A")
    expect(out.modelMessages).toEqual(resumed(c))
  })
})

describe("m2: late lines that the saved copy cannot take", () => {
  const late = { kind: "user", ts: "2027-01-01T11:00:00.000Z", content: "late", id: "late" }

  /** Another process appends after step 7, and the new copy cannot be written. */
  const blocked = (c: Chat, copy: string): RewindDeps => ({
    fault: (step) => {
      if (step !== 7) return
      append(c, late)
      chmodSync(join(c.dir, `${copy}.jsonl`), 0o444)
    },
  })

  it.skipIf(IS_ROOT)("go to a side file next to the copy, for a rewind and for an undo", () => {
    const c = session(() => [user("u1"), reply("A", "r1"), user("u2"), reply("A", "r2")])
    const text = `${JSON.stringify(late)}\n`
    const cut = rewind(c, "u2", blocked(c, `${SID}-backup-01`))
    expect(readFileSync(join(c.dir, `${SID}-backup-01.late.jsonl`), "utf8")).toBe(text)

    undo(c, cut.removedChatId, blocked(c, `${SID}-backup-02`))
    expect(readFileSync(join(c.dir, `${SID}-backup-02.late.jsonl`), "utf8")).toBe(text)
    // The side file is not a chat, and it does not take a number.
    expect(rewind(c, "u2").removedChatId).toBe(`${SID}-backup-03`)
  })

  it("there is no side file when the copy takes them", () => {
    const c = session(() => [user("u1"), reply("A", "r1"), user("u2")])
    const cut = rewind(c, "u2", {
      fault: (step) => {
        if (step === 7) append(c, late)
      },
    })
    expect(copyOf(c, cut.removedChatId).at(-1)).toEqual(late as SessionRecord)
    expect(existsSync(join(c.dir, `${cut.removedChatId}.late.jsonl`))).toBe(false)
  })
})
