/**
 * U-CORE-07: the stale check of the session file (spec 5.9, contracts 1.4).
 *
 * "Another process" is a real child process, or a plain rename that does not
 * call `adoptPath`, which is what this process sees of another process.
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { appendJsonlLine } from "./append-jsonl-line.ts"
import { beginHistoryEdit, commitHistoryEdit } from "./session-history-edit.ts"
import { parseLines, SessionStore } from "./session-store.ts"
import {
  adoptPath,
  isStalePath,
  SessionRewoundElsewhereError,
  sameFileIdentity,
  trackedIdentity,
  trackPath,
} from "./session-writer-guard.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-session-stale-"))
  dirs.push(dir)
  return dir
}

const SID = "ma-stale-sid"

function open(dir: string, staleCheck?: boolean): SessionStore {
  return SessionStore.open({
    sid: SID,
    dir,
    model: "test-model-1",
    cwd: "/p",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "0",
    existsOk: true,
    ...(staleCheck === undefined ? {} : { staleCheck }),
  })
}

/** Replace the file as another process does: a rename with no `adoptPath`. */
function replaceFile(path: string, text = readFileSync(path, "utf8")): void {
  const next = `${path}.next`
  writeFileSync(next, text)
  renameSync(next, path)
}

/** Run one history edit in a real child process. */
function rewindInChild(dir: string, targetUserId: string): void {
  const module = JSON.stringify(join(import.meta.dir, "session-history-edit.ts"))
  const script = `
    const { beginHistoryEdit, commitHistoryEdit } = await import(${module})
    const input = { sid: ${JSON.stringify(SID)}, targetUserId: ${JSON.stringify(targetUserId)} }
    const deps = { dir: ${JSON.stringify(dir)} }
    const begun = beginHistoryEdit(input, deps)
    if (!begun.ok) throw new Error(begun.message)
    const done = commitHistoryEdit({ ...input, backupSid: begun.backupSid }, deps)
    if (!done.ok) throw new Error(done.message)
  `
  const child = Bun.spawnSync([process.execPath, "-e", script])
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
}

/** Each append of the store that lets an error through. */
const APPENDS: ReadonlyArray<[string, (s: SessionStore) => void]> = [
  ["appendAttach", (s) => s.appendAttach()],
  ["appendUser", (s) => void s.appendUser("x")],
  ["appendAssistant", (s) => s.appendAssistant([{ type: "text", text: "x" }], "end_turn")],
  [
    "appendToolResult",
    (s) => s.appendToolResult({ type: "tool_result", tool_use_id: "t1", content: "x" }),
  ],
  ["appendNote", (s) => s.appendNote("x")],
  [
    "appendCompact",
    (s) =>
      s.appendCompact({
        reason: "manual",
        compactKind: "local",
        messagesBefore: 1,
        messagesAfter: 1,
        replacementMessages: [],
      }),
  ],
  ["appendRewind", (s) => s.appendRewind("u1", 0)],
  ["appendHistoryEdit", (s) => s.appendHistoryEdit("u1", "b1", 1)],
  [
    "appendRoundCheckpoint",
    (s) => s.appendRoundCheckpoint({ round: 1, maxTokensStreak: 0, interruptedStreak: 0 }),
  ],
  ["appendTargetSwitch", (s) => s.appendTargetSwitch({ model: "m", discardedThinking: false })],
  ["appendThinkingPolicy", (s) => s.appendThinkingPolicy({ mode: "keep", ladderStep: "keep" })],
  ["appendUserRollback", (s) => s.appendUserRollback({ reason: "turn_error" })],
]

describe("a second process rewinds the session", () => {
  it("isStale is false, then true, and the next append writes nothing", () => {
    const dir = tmp()
    const store = open(dir, true)
    store.appendUser("first")
    const second = store.appendUser("second")
    expect(store.isStale()).toBe(false)

    rewindInChild(dir, second)

    expect(store.isStale()).toBe(true)
    const before = readFileSync(store.path, "utf8")
    expect(() => store.appendUser("third")).toThrow(SessionRewoundElsewhereError)
    expect(readFileSync(store.path, "utf8")).toBe(before)
  })

  it("finds 2 rewinds, and the kept handle stops a reuse of the old inode", () => {
    const dir = tmp()
    const store = open(dir, true)
    const first = store.appendUser("first")
    const second = store.appendUser("second")
    rewindInChild(dir, second)
    rewindInChild(dir, first)
    expect(store.isStale()).toBe(true)
    expect(() => store.appendNote("x")).toThrow(SessionRewoundElsewhereError)
  })

  for (const [name, append] of APPENDS) {
    it(`${name} throws and the file keeps its bytes`, () => {
      const store = open(tmp(), true)
      append(store)
      replaceFile(store.path)
      const before = readFileSync(store.path, "utf8")
      let error: unknown
      try {
        append(store)
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(SessionRewoundElsewhereError)
      expect((error as SessionRewoundElsewhereError).code).toBe("rewound_elsewhere")
      expect(readFileSync(store.path, "utf8")).toBe(before)
    })
  }

  it("appendDetach is best-effort: it does not throw, and it writes nothing", () => {
    const store = open(tmp(), true)
    store.appendUser("first")
    replaceFile(store.path)
    const before = readFileSync(store.path, "utf8")
    store.appendDetach("exit", 0)
    expect(readFileSync(store.path, "utf8")).toBe(before)
  })

  it("a file that is gone is stale, and an append does not make it again", () => {
    const store = open(tmp(), true)
    store.appendUser("first")
    unlinkSync(store.path)
    expect(store.isStale()).toBe(true)
    expect(() => store.appendUser("second")).toThrow(SessionRewoundElsewhereError)
    expect(existsSync(store.path)).toBe(false)
  })
})

describe("the process that did the rename", () => {
  it("appends after commitHistoryEdit, which adopts the file itself", () => {
    const dir = tmp()
    const store = open(dir, true)
    store.appendUser("first")
    const target = store.appendUser("second")
    const begun = beginHistoryEdit({ sid: SID, targetUserId: target }, { dir })
    if (!begun.ok) throw new Error(begun.message)
    expect(
      commitHistoryEdit({ sid: SID, targetUserId: target, backupSid: begun.backupSid }, { dir }).ok,
    ).toBe(true)
    expect(store.isStale()).toBe(false)
    store.appendUser("third")
    const { records } = parseLines(readFileSync(store.path, "utf8"))
    expect(records.map((r) => r.kind)).toEqual(["meta", "user", "history_edit", "user"])
  })

  it("appends after adoptFile for a rewind, then an undo", () => {
    const store = open(tmp(), true)
    store.appendUser("first")
    for (const text of ["after the rewind", "after the undo"]) {
      replaceFile(store.path)
      expect(store.isStale()).toBe(true)
      store.adoptFile()
      expect(store.isStale()).toBe(false)
      store.appendUser(text)
    }
    expect(parseLines(readFileSync(store.path, "utf8")).records.length).toBe(4)
  })

  it("is refused again when another process replaces the adopted file", () => {
    const store = open(tmp(), true)
    replaceFile(store.path)
    store.adoptFile()
    replaceFile(store.path)
    expect(() => store.appendUser("x")).toThrow(SessionRewoundElsewhereError)
  })

  it("a new open of the session takes the file that is there now", () => {
    const dir = tmp()
    const old = open(dir, true)
    old.appendUser("first")
    replaceFile(old.path)
    const store = open(dir, true)
    expect(store.isStale()).toBe(false)
    store.appendUser("second")
  })
})

describe("the check is off by default", () => {
  it("nothing is tracked, nothing is stale, and nothing throws after a rename", () => {
    for (const staleCheck of [undefined, false]) {
      const store = open(tmp(), staleCheck)
      store.appendUser("first")
      replaceFile(store.path)
      expect(trackedIdentity(store.path)).toBeUndefined()
      expect(store.isStale()).toBe(false)
      store.adoptFile()
      expect(trackedIdentity(store.path)).toBeUndefined()
      const before = readFileSync(store.path, "utf8")
      for (const [, append] of APPENDS) append(store)
      const after = readFileSync(store.path, "utf8")
      expect(after.startsWith(before)).toBe(true)
      expect(parseLines(after).records.length).toBe(2 + APPENDS.length)
    }
  })

  it("appendJsonlLine with no identity makes the file, repairs a torn tail, and appends", () => {
    const path = join(tmp(), "a.jsonl")
    appendJsonlLine(path, '{"a":1}')
    expect(readFileSync(path, "utf8")).toBe('{"a":1}\n')
    writeFileSync(path, '{"a":1}\n{"to')
    appendJsonlLine(path, '{"a":2}')
    expect(readFileSync(path, "utf8")).toBe('{"a":1}\n{"to\n{"a":2}\n')
    replaceFile(path)
    appendJsonlLine(path, '{"a":3}', undefined)
    expect(readFileSync(path, "utf8")).toBe('{"a":1}\n{"to\n{"a":2}\n{"a":3}\n')
  })
})

describe("the guard functions", () => {
  it("appendJsonlLine accepts the right identity, and repairs a torn tail", () => {
    const path = join(tmp(), "a.jsonl")
    writeFileSync(path, '{"to')
    const { dev, ino } = statSync(path)
    appendJsonlLine(path, '{"a":1}', { dev, ino })
    expect(readFileSync(path, "utf8")).toBe('{"to\n{"a":1}\n')
    expect(() => appendJsonlLine(path, '{"a":2}', { dev, ino: ino + 1 })).toThrow(
      SessionRewoundElsewhereError,
    )
    expect(readFileSync(path, "utf8")).toBe('{"to\n{"a":1}\n')
  })

  it("appendJsonlLine throws when the file is replaced between its check and its write", () => {
    const path = join(tmp(), "a.jsonl")
    writeFileSync(path, "{}\n")
    const { dev, ino } = statSync(path)
    const append = (beforeWrite: () => void) => () =>
      appendJsonlLine(path, '{"a":1}', { dev, ino }, beforeWrite)
    // The line goes to the old file, which has no name now: the caller must know it.
    expect(append(() => replaceFile(path))).toThrow(SessionRewoundElsewhereError)
    expect(readFileSync(path, "utf8")).toBe("{}\n")
  })

  it("appendJsonlLine throws when the file goes away between its check and its write", () => {
    const path = join(tmp(), "a.jsonl")
    writeFileSync(path, "{}\n")
    const { dev, ino } = statSync(path)
    expect(() => appendJsonlLine(path, '{"a":1}', { dev, ino }, () => unlinkSync(path))).toThrow(
      SessionRewoundElsewhereError,
    )
    expect(existsSync(path)).toBe(false)
  })

  it("trackPath and adoptPath never throw, and adoptPath tracks no new path", () => {
    const dir = tmp()
    const absent = join(dir, "absent.jsonl")
    trackPath(absent)
    expect(trackedIdentity(absent)).toBeUndefined()
    expect(isStalePath(absent)).toBe(false)

    const path = join(dir, "a.jsonl")
    writeFileSync(path, "{}\n")
    adoptPath(path)
    expect(trackedIdentity(path)).toBeUndefined()

    trackPath(path)
    unlinkSync(path)
    adoptPath(path)
    expect(isStalePath(path)).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  it("the same file under another spelling of its path is the same entry", () => {
    const dir = tmp()
    const path = join(dir, "a.jsonl")
    writeFileSync(path, "{}\n")
    trackPath(path)
    expect(trackedIdentity(`${dir}/./a.jsonl`)).toEqual(trackedIdentity(path))
  })
})

describe("a file system with no stable inode numbers", () => {
  it("an inode of 0 says nothing, so the check never refuses the session", () => {
    expect(sameFileIdentity({ dev: 0, ino: 0 }, { dev: 0, ino: 0 })).toBe(true)
    expect(sameFileIdentity({ dev: 0, ino: 0 }, { dev: 1, ino: 7 })).toBe(true)
    expect(sameFileIdentity({ dev: 1, ino: 7 }, { dev: 0, ino: 0 })).toBe(true)
    const path = join(tmp(), "a.jsonl")
    writeFileSync(path, "{}\n")
    appendJsonlLine(path, '{"a":1}', { dev: 0, ino: 0 })
    expect(readFileSync(path, "utf8")).toBe('{}\n{"a":1}\n')
  })

  it("2 files with equal numbers look the same: a rewind is missed, a good session is not refused", () => {
    expect(sameFileIdentity({ dev: 3, ino: 7 }, { dev: 3, ino: 7 })).toBe(true)
  })

  it("a device number of 0 with a real inode still finds a replaced file", () => {
    expect(sameFileIdentity({ dev: 0, ino: 7 }, { dev: 0, ino: 8 })).toBe(false)
  })
})
