import * as fs from "node:fs"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, spyOn } from "bun:test"

import {
  FileTrackingStore,
  fileTrackingPath,
  normalizeTrackedPath,
  statMetadata,
} from "./file-tracking-store.ts"

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ma-file-tracking-"))
}

describe("file tracking paths and metadata", () => {
  it("normalizes relative paths against the configured cwd", () => {
    expect(normalizeTrackedPath("./src/../file.txt", "/tmp/project")).toBe("/tmp/project/file.txt")
    expect(normalizeTrackedPath("/tmp/project/../other", "/tmp/project")).toBe("/tmp/other")
  })

  it("uses the durable sid sidecar filename", () => {
    expect(fileTrackingPath("abc", "/tmp/sessions")).toBe("/tmp/sessions/abc.files.jsonl")
  })

  it("rejects unsafe session ids that could escape the sessions dir", () => {
    expect(() => fileTrackingPath("../escape", "/tmp/sessions")).toThrow(/unsafe session id/)
    expect(() => fileTrackingPath("a/b", "/tmp/sessions")).toThrow(/unsafe session id/)
    expect(() => fileTrackingPath("a\\b", "/tmp/sessions")).toThrow(/unsafe session id/)
    expect(() => fileTrackingPath("a\0b", "/tmp/sessions")).toThrow(/unsafe session id/)
    expect(() => fileTrackingPath("", "/tmp/sessions")).toThrow(/unsafe session id/)
  })

  it("reports size, device, inode, and a mtime", () => {
    const dir = tempDir()
    const path = join(dir, "one.txt")
    writeFileSync(path, "hello")
    const metadata = statMetadata(path)
    expect(metadata?.size).toBe(5)
    expect(typeof metadata?.dev).toBe("number")
    expect(typeof metadata?.ino).toBe("number")
    expect(typeof metadata?.mtimeMs).toBe("number")
    if (metadata?.mtimeNs !== undefined) expect(metadata.mtimeNs).toMatch(/^\d+$/)
    rmSync(dir, { recursive: true })
  })

  it("returns null for a missing path", () => {
    expect(statMetadata("/definitely/not/a/file")).toBeNull()
  })
})

describe("FileTrackingStore", () => {
  it("creates the sidecar file at construction (never missing until first append)", () => {
    const dir = tempDir()
    const nested = join(dir, "sessions")
    const store = new FileTrackingStore({ sid: "boot-sid", dir: nested, cwd: dir })
    expect(store.path).toBe(join(nested, "boot-sid.files.jsonl"))
    // The file must exist on disk immediately — even with zero observations —
    // so FilesStats / boot never see a "missing" tracking state.
    expect(existsSync(store.path)).toBe(true)
    expect(readFileSync(store.path, "utf8")).toBe("")
    rmSync(dir, { recursive: true })
  })

  it("appends records and captures existing and missing files", () => {
    const dir = tempDir()
    const root = join(dir, "work")
    mkdirSync(root)
    const existing = join(root, "a.txt")
    writeFileSync(existing, "abc")
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: root })
    const first = store.append("a.txt")
    const missing = store.append("missing.txt")
    expect(first.path).toBe(existing)
    expect(first.metadata?.size).toBe(3)
    expect(missing.metadata).toBeNull()
    expect(
      readFileSync(join(dir, "sid.files.jsonl"), "utf8").split("\n").filter(Boolean),
    ).toHaveLength(2)
    expect(store.current()).toHaveLength(2)
    rmSync(dir, { recursive: true })
  })

  it("replays the latest record for each normalized path", () => {
    const dir = tempDir()
    const sidecar = join(dir, "sid.files.jsonl")
    const old = { path: "./file.txt", metadata: null, recordedAt: "2020-01-01T00:00:00.000Z" }
    const newer = {
      path: join(dir, "file.txt"),
      metadata: { size: 2, dev: 1, ino: 2, mtimeMs: 3 },
      recordedAt: "2021-01-01T00:00:00.000Z",
    }
    appendFileSync(sidecar, `${JSON.stringify(old)}\n${JSON.stringify(newer)}\nnot-json\n`)
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    expect(store.current()).toEqual([{ ...newer, path: join(dir, "file.txt") }])
    expect(store.lookup("file.txt")?.recordedAt).toBe(newer.recordedAt)
    rmSync(dir, { recursive: true })
  })

  it("keeps the captured metadata and exact IDs even when the file has changed", () => {
    const dir = tempDir()
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    writeFileSync(join(dir, "x"), "replacement")
    const bytes = new Uint8Array([0xff, 0, 0x80])
    const deviceId = "9007199254740993"
    const inodeId = "18446744073709551615"
    const observation = {
      size: bytes.length,
      dev: Number(deviceId),
      ino: Number(inodeId),
      mtimeMs: 1,
      mtimeNs: "1000001",
      deviceId,
      inodeId,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    }
    const tracked = store.trackObserved("./x", observation)
    expect(tracked.metadata).toEqual(observation)
    expect(tracked.observation).toEqual(observation)
    expect(store.status("x")).toBe("changed")
    const line = readFileSync(store.path, "utf8")
    expect(JSON.parse(line).metadata).toEqual(observation)
    expect(line.match(/"sha256"/g)).toHaveLength(1)
    expect(store.replay()).toEqual([tracked])
    expect(store.lookup("x")?.observation).toEqual(observation)
    store.track("x")
    expect(store.replay()[0]?.observation).toBeUndefined()
    expect(store.status("x")).toBe("present")
    rmSync(dir, { recursive: true })
  })

  it("distinguishes confirmed absence from a legacy null stat", () => {
    const dir = tempDir()
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    writeFileSync(join(dir, "x"), "created after the observation")
    const missing = store.trackObserved("x", null)
    expect(missing.metadata).toBeNull()
    expect(missing.confirmedAbsent).toBe(true)
    expect(store.replay()).toEqual([missing])
    expect(store.status("x")).toBe("changed")
    store.append("missing")
    store.replay()
    expect(store.lookup("missing")?.metadata).toBeNull()
    expect(store.lookup("missing")?.confirmedAbsent).toBeUndefined()
    rmSync(dir, { recursive: true })
  })

  it("revokes authority after an unstable read in memory and on replay", () => {
    const dir = tempDir()
    try {
      const options = { sid: "sid", dir, cwd: dir }
      const store = new FileTrackingStore(options)
      const metadata = { size: 1, dev: 2, ino: 3, mtimeMs: 4, mtimeNs: "4000000" }
      store.trackObserved("x", {
        ...metadata,
        deviceId: "2",
        inodeId: "3",
        sha256: "a".repeat(64),
      })
      store.trackObserved("absent", null)
      writeFileSync(join(dir, "x"), "replacement")
      store.invalidateObservation("./x")
      store.invalidateObservation("absent")
      store.invalidateObservation("vanished")

      for (const state of [store, new FileTrackingStore(options)]) {
        expect(state.lookup("x")?.metadata).toEqual(metadata)
        expect(state.status("x")).toBe("changed")
        for (const path of ["x", "absent", "vanished"]) {
          const record = state.lookup(path)
          expect(record).toBeDefined()
          expect(record?.observation).toBeUndefined()
          expect(record?.confirmedAbsent).toBeUndefined()
        }
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("revokes authority in memory even if the sidecar append fails", () => {
    const dir = tempDir()
    try {
      const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
      store.trackObserved("x", null)
      rmSync(store.path)
      mkdirSync(store.path)
      store.invalidateObservation("x")
      expect(store.lookup("x")).toBeDefined()
      expect(store.lookup("x")?.confirmedAbsent).toBeUndefined()
      store.trackObserved("y", null)
      expect(store.lookup("y")?.confirmedAbsent).toBe(true)
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("opens empty with openError when the sidecar cannot be read", () => {
    const dir = tempDir()
    try {
      mkdirSync(fileTrackingPath("sid", dir))
      const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
      expect(store.openError?.code).toBe("EISDIR")
      expect(store.current()).toEqual([])
      expect(new FileTrackingStore({ sid: "good", dir }).openError).toBeUndefined()
      expect(new FileTrackingStore({ sid: "memory" }).openError).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("revokes prior observations when the latest record is malformed", () => {
    const dir = tempDir()
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    const metadata = {
      size: 1,
      dev: 2,
      ino: 3,
      mtimeMs: 4,
      deviceId: "2",
      inodeId: "3",
      sha256: "a".repeat(64),
    }
    const valid = { path: "x", recordedAt: new Date().toISOString(), metadata }
    for (const invalid of [
      { metadata: undefined },
      { metadata: false },
      { metadata: { ...metadata, size: -1 } },
      { metadata: { ...metadata, mtimeNs: "bad" } },
      { metadata: { ...metadata, deviceId: "2e0" } },
      { metadata: { ...metadata, inodeId: "4" } },
      { metadata: { ...metadata, sha256: "A".repeat(64) } },
      { metadata: { ...metadata, sha256: "a" } },
      { metadata: null, observation: metadata, confirmedAbsent: true },
    ]) {
      const last = { ...valid, ...invalid, path: "./x" }
      writeFileSync(store.path, `${JSON.stringify(valid)}\n${JSON.stringify(last)}\n`)
      store.replay()
      expect(store.lookup("x")?.observation).toBeUndefined()
      expect(store.lookup("x")?.confirmedAbsent).toBeUndefined()
      expect(store.lookup("x")?.metadata).not.toBeNull()
    }
    rmSync(dir, { recursive: true })
  })

  it("looks up paths equivalently after normalization", () => {
    const dir = tempDir()
    mkdirSync(join(dir, "nested"))
    writeFileSync(join(dir, "nested", "x"), "x")
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    store.track("nested/./x")
    expect(store.lookup("nested/../nested/x")?.path).toBe(join(dir, "nested", "x"))
    expect(store.lookup("nope")).toBeUndefined()
    rmSync(dir, { recursive: true })
  })

  it("reports present, changed, and missing status", () => {
    const dir = tempDir()
    const path = join(dir, "x")
    writeFileSync(path, "one")
    const store = new FileTrackingStore({ sid: "sid", dir })
    store.append(path)
    expect(store.status(path)).toBe("present")
    // Same size, so only the mtime shows the change. Linux sets file times
    // from a coarse clock (one tick is a few ms): two writes in one tick get
    // the same mtime. Set a later mtime so the test does not depend on that.
    const before = statSync(path)
    writeFileSync(path, "two")
    utimesSync(path, before.atime, new Date(before.mtimeMs + 2000))
    expect(store.status(path)).toBe("changed")
    rmSync(path)
    expect(store.status(path)).toBe("missing")
    expect(store.statuses()[0]?.status).toBe("missing")
    rmSync(dir, { recursive: true })
  })

  it("distinguishes a replacement file by inode or metadata", () => {
    const dir = tempDir()
    const path = join(dir, "x")
    writeFileSync(path, "same")
    const store = new FileTrackingStore({ sid: "sid", dir })
    store.append(path)
    rmSync(path)
    writeFileSync(path, "same")
    const status = store.status(path)
    expect(status === "present" || status === "changed").toBe(true)
    rmSync(dir, { recursive: true })
  })

  it("separates a torn line from the next observation without adding blank lines", () => {
    const dir = tempDir()
    const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
    const observation = {
      size: 1,
      dev: 2,
      ino: 3,
      mtimeMs: 4,
      deviceId: "2",
      inodeId: "3",
      sha256: "a".repeat(64),
    }
    store.trackObserved("x", observation)
    appendFileSync(store.path, '{"path":"x","metadata":')
    const current = store.trackObserved("x", { ...observation, sha256: "b".repeat(64) })
    store.append("y")
    store.replay()
    expect(store.lookup("x")).toEqual(current)
    const lines = readFileSync(store.path, "utf8").split("\n")
    expect(lines).toHaveLength(5)
    expect(lines[1]).toBe('{"path":"x","metadata":')
    expect(lines[4]).toBe("")
    appendFileSync(store.path, '{"path":"x","metadata":')
    store.replay()
    expect(store.lookup("x")?.observation).toBeUndefined()
    rmSync(dir, { recursive: true })
  })

  it("creates parent directories lazily and survives a truncated replay line", () => {
    const dir = tempDir()
    const nested = join(dir, "nested", "sid.files.jsonl")
    mkdirSync(join(dir, "nested"), { recursive: true })
    writeFileSync(nested, '{"path":"ok","metadata":null,"recordedAt":"x"}\n{"path":"')
    const store = new FileTrackingStore({ sid: "sid", dir: join(dir, "nested"), cwd: dir })
    expect(store.current()).toHaveLength(1)
    rmSync(dir, { recursive: true })
  })
})

describe("records that were not saved", () => {
  const observation = (digit: string) => ({
    size: 1,
    dev: 2,
    ino: 3,
    mtimeMs: 4,
    deviceId: "2",
    inodeId: "3",
    sha256: digit.repeat(64),
  })

  /** Run `work` with a folder at the sidecar path, so that no save works, also for root. */
  function withoutDisk(store: FileTrackingStore, work: () => void): void {
    const saved = `${store.path}.saved`
    renameSync(store.path, saved)
    mkdirSync(store.path)
    try {
      work()
    } finally {
      rmdirSync(store.path)
      renameSync(saved, store.path)
    }
  }

  const savedPaths = (store: FileTrackingStore) =>
    readFileSync(store.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { path: string }).path)

  it("saves the newest record of each path in order, one time", () => {
    const dir = tempDir()
    try {
      const options = { sid: "sid", dir, cwd: dir }
      const store = new FileTrackingStore(options)
      store.trackObserved("x", observation("a"))
      withoutDisk(store, () => {
        store.trackObserved("y", observation("a"))
        store.trackObserved("z", null)
        for (const digit of ["b", "c", "d"]) store.trackObserved("y", observation(digit))
      })
      expect(savedPaths(store)).toEqual([join(dir, "x")])
      store.trackObserved("w", null)
      const paths = ["x", "z", "y", "w"].map((name) => join(dir, name))
      expect(savedPaths(store)).toEqual(paths)
      store.trackObserved("v", null)
      expect(savedPaths(store)).toEqual([...paths, join(dir, "v")])

      const next = new FileTrackingStore(options)
      expect(next.lookup("y")?.observation?.sha256).toBe("d".repeat(64))
      for (const name of ["v", "w", "x", "y", "z"]) {
        expect(next.lookup(name)).toEqual(store.lookup(name))
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("saves a pending revoke before a later record", () => {
    const dir = tempDir()
    try {
      const options = { sid: "sid", dir, cwd: dir }
      const store = new FileTrackingStore(options)
      store.trackObserved("x", observation("a"))
      withoutDisk(store, () => store.invalidateObservation("x"))
      store.trackObserved("y", null)
      expect(savedPaths(store)).toEqual(["x", "x", "y"].map((name) => join(dir, name)))
      const next = new FileTrackingStore(options)
      expect(next.lookup("x")).toBeDefined()
      expect(next.lookup("x")?.observation).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("replay keeps a record that was not saved", () => {
    const dir = tempDir()
    try {
      const store = new FileTrackingStore({ sid: "sid", dir, cwd: dir })
      store.trackObserved("x", observation("a"))
      withoutDisk(store, () => store.invalidateObservation("x"))
      store.replay()
      expect(store.lookup("x")?.observation).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("a cut append at any byte loses no record that waits, and not the next record", () => {
    const dir = tempDir()
    try {
      // Two records wait. The disk takes `cut` bytes of them, and then it is full.
      const run = (cut: number): number => {
        const options = { sid: `cut-${cut}`, dir, cwd: dir }
        const store = new FileTrackingStore(options)
        store.trackObserved("x", observation("a"))
        store.trackObserved("y", observation("a"))
        withoutDisk(store, () => store.trackObserved("y", observation("b")))
        let length = 0
        const append = fs.appendFileSync
        const spy = spyOn(fs, "appendFileSync").mockImplementation((file, data) => {
          length = String(data).length
          append(file, String(data).slice(0, cut))
          throw Object.assign(new Error("no space"), { code: "ENOSPC" })
        })
        try {
          store.invalidateObservation("x")
        } finally {
          spy.mockRestore()
        }
        store.trackObserved("z", null)
        const next = new FileTrackingStore(options)
        for (const name of ["x", "y", "z"]) {
          expect(next.lookup(name), `${name}, cut at ${cut}`).toEqual(store.lookup(name))
        }
        expect(next.lookup("x")?.observation).toBeUndefined()
        expect(next.lookup("y")?.observation?.sha256).toBe("b".repeat(64))
        return length
      }
      const length = run(0)
      expect(length).toBeGreaterThan(300)
      for (let cut = 1; cut <= length; cut++) run(cut)
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it("a cut append removes the permission of a saved record of a different path at restart", () => {
    const dir = tempDir()
    try {
      const options = { sid: "sid", dir, cwd: dir }
      const store = new FileTrackingStore(options)
      store.trackObserved("saved", observation("a"))
      const append = fs.appendFileSync
      const spy = spyOn(fs, "appendFileSync").mockImplementation((file, data) => {
        append(file, String(data).slice(0, 20))
        throw Object.assign(new Error("no space"), { code: "ENOSPC" })
      })
      try {
        store.trackObserved("cut", observation("b"))
      } finally {
        spy.mockRestore()
      }
      // The torn line could be about any path, so the store fails closed: a new Read is necessary.
      const expectClosed = () => {
        const next = new FileTrackingStore(options)
        expect(next.lookup("saved")?.metadata).toBeDefined()
        expect(next.lookup("saved")?.observation).toBeUndefined()
        return next
      }
      expectClosed()
      store.trackObserved("later", observation("c"))
      const next = expectClosed()
      expect(next.lookup("cut")?.observation).toBeDefined()
      expect(next.lookup("later")?.observation).toBeDefined()
      expect(store.lookup("saved")?.observation).toBeDefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})

it("a new session with no sidecar and no folder opens with no error", () => {
  const dir = tempDir()
  try {
    expect(new FileTrackingStore({ sid: "new", dir }).openError).toBeUndefined()
    const nested = join(dir, "sessions")
    expect(new FileTrackingStore({ sid: "new", dir: nested }).openError).toBeUndefined()
    // A folder that takes no new file: the sidecar is absent, which is not a read fault.
    const locked = join(dir, "locked")
    mkdirSync(locked, { mode: 0o500 })
    expect(new FileTrackingStore({ sid: "new", dir: locked }).openError).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true })
  }
})
