import { createHash } from "node:crypto"
import * as fs from "node:fs"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"

import {
  commitSnapshot,
  readForDisplay,
  readSnapshot,
  StaleFileError,
  sameObservation,
} from "./file-observation.ts"

let dir: string
let path: string

beforeEach(() => {
  const root = join(import.meta.dir, "../../tmp")
  mkdirSync(root, { recursive: true })
  dir = mkdtempSync(join(root, "file-observation-"))
  path = join(dir, "file")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test("display recaptures an initially empty file after growth stops", () => {
  writeFileSync(path, "")
  const original = fs.openSync
  const spy = spyOn(fs, "openSync").mockImplementationOnce(
    afterCall(original, () => fs.appendFileSync(path, "grew")),
  )
  try {
    expect(readForDisplay(path, 4)).toEqual(readSnapshot(path))
  } finally {
    spy.mockRestore()
  }
})

function afterCall<T extends typeof fs.readSync | typeof fs.writeSync | typeof fs.openSync>(
  original: T,
  interfere: () => void,
): T {
  return new Proxy(original, {
    apply(target, receiver, args) {
      const count = Reflect.apply(target, receiver, args)
      interfere()
      return count
    },
  })
}

test.each(["openSync", "readSync"] as const)(
  "growth during %s rejects a strict snapshot but display retries for stable bytes",
  (operation) => {
    writeFileSync(path, "first")
    const inject = () => fs.appendFileSync(path, " next")
    const original = fs[operation]
    const spy = spyOn(fs, operation)
    try {
      spy.mockImplementationOnce(afterCall(original, inject))
      expect(() => readSnapshot(path, 5)).toThrow(StaleFileError)
      writeFileSync(path, "first")
      spy.mockImplementationOnce(afterCall(original, inject))
      expect(readForDisplay(path, 10)).toEqual(readSnapshot(path))
      spy.mockImplementationOnce(afterCall(original, inject))
      expect(() => readForDisplay(path, 10)).toThrow(
        expect.objectContaining({ code: "EFBIG", size: 15 }),
      )
    } finally {
      spy.mockRestore()
    }
  },
)

test("continuous growth returns only the third verified prefix without an observation", () => {
  writeFileSync(path, "first")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync")
  try {
    for (const value of ["a", "b", "c"]) {
      spy.mockImplementationOnce(afterCall(original, () => fs.appendFileSync(path, value)))
      spy.mockImplementationOnce(original)
    }
    expect(readForDisplay(path, 8)).toEqual({ bytes: Buffer.from("firstab") })
    expect(spy).toHaveBeenCalledTimes(6)
  } finally {
    spy.mockRestore()
  }
})

test("display captures a longer rewrite after stat and before the first byte read", () => {
  writeFileSync(path, "first")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync").mockImplementationOnce(
    new Proxy(original, {
      apply(target, receiver, args) {
        writeFileSync(path, "second")
        return Reflect.apply(target, receiver, args)
      },
    }),
  )
  try {
    const result = readForDisplay(path, 6)
    expect(result?.bytes.toString()).toBe("second")
    expect(result).toEqual(readSnapshot(path))
  } finally {
    spy.mockRestore()
  }
})

test("display discards mixed bytes after a partial read and a longer rewrite", () => {
  writeFileSync(path, "first")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync").mockImplementationOnce(
    new Proxy(original, {
      apply(target, receiver, args) {
        args[3] = 2
        const count = Reflect.apply(target, receiver, args)
        writeFileSync(path, "second")
        return count
      },
    }),
  )
  try {
    expect(readForDisplay(path, 6)?.bytes.toString()).toBe("second")
  } finally {
    spy.mockRestore()
  }
})

test("display stops after three inconsistent captures", () => {
  writeFileSync(path, "one")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync")
  try {
    for (const value of ["four", "seven", "eleven"]) {
      spy.mockImplementationOnce(afterCall(original, () => writeFileSync(path, value)))
      spy.mockImplementationOnce(original)
    }
    expect(() => readForDisplay(path, 6)).toThrow(StaleFileError)
    expect(spy).toHaveBeenCalledTimes(6)
  } finally {
    spy.mockRestore()
  }
})

test("display checks the last prefix chunk and enforces the cap on recapture", () => {
  const bytes = Buffer.alloc(128 * 1024 + 1, 65)
  writeFileSync(path, bytes)
  const original = fs.readSync
  const spy = spyOn(fs, "readSync").mockImplementationOnce(
    afterCall(original, () => {
      bytes[bytes.length - 1] = 66
      writeFileSync(path, bytes)
      fs.appendFileSync(path, "x")
    }),
  )
  try {
    expect(() => readForDisplay(path, bytes.length)).toThrow(
      expect.objectContaining({ code: "EFBIG", size: bytes.length + 1 }),
    )
  } finally {
    spy.mockRestore()
  }
})

test("display rejects replacement during the prefix check", () => {
  writeFileSync(path, "first")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync")
  try {
    spy.mockImplementationOnce(afterCall(original, () => fs.appendFileSync(path, " next")))
    spy.mockImplementationOnce(
      afterCall(original, () => {
        renameSync(path, join(dir, "old"))
        writeFileSync(path, "first next")
      }),
    )
    expect(() => readForDisplay(path, 10)).toThrow(StaleFileError)
  } finally {
    spy.mockRestore()
  }
})

test("only a stable display read supplies an observation within the byte limit", () => {
  expect(readForDisplay(path, 5)).toBeNull()
  writeFileSync(path, "first")
  expect(readForDisplay(path, 5)).toEqual(readSnapshot(path))
  expect(() => readForDisplay(path, 4)).toThrow(expect.objectContaining({ code: "EFBIG" }))
  const original = fs.readSync
  const spy = spyOn(fs, "readSync")
  try {
    spy.mockImplementationOnce(
      afterCall(original, () => {
        renameSync(path, join(dir, "other"))
        writeFileSync(path, "replacement")
      }),
    )
    expect(() => readForDisplay(path, 20)).toThrow(StaleFileError)
    spy.mockReturnValueOnce(0)
    expect(() => readForDisplay(path, 20)).toThrow(StaleFileError)
  } finally {
    spy.mockRestore()
  }
})

test.each(["new", "original", "a longer value"])(
  "preserve an external append after the last write of %s",
  (text) => {
    writeFileSync(path, "original")
    const snapshot = readSnapshot(path)
    const original = fs.writeSync
    const spy = spyOn(fs, "writeSync").mockImplementationOnce(
      afterCall(original, () => fs.appendFileSync(path, " external")),
    )
    try {
      expect(() => commitSnapshot(path, snapshot, text)).toThrow(/uncertain.*inspect the file/i)
    } finally {
      spy.mockRestore()
    }
    expect(readFileSync(path, "utf8")).toBe(text + "original".slice(text.length) + " external")
  },
)

test("short writes preserve mode and hard links without a redundant truncate", () => {
  writeFileSync(path, "old", { mode: 0o751 })
  const link = join(dir, "link")
  fs.linkSync(path, link)
  const mode = statSync(path).mode
  const snapshot = readSnapshot(path)
  const original = fs.writeSync
  const write = spyOn(fs, "writeSync").mockImplementationOnce(
    new Proxy(original, {
      apply(target, receiver, args) {
        args[3] = 1
        return Reflect.apply(target, receiver, args)
      },
    }),
  )
  const truncate = spyOn(fs, "ftruncateSync")
  try {
    commitSnapshot(path, snapshot, "longer")
    expect(write).toHaveBeenCalledTimes(2)
    expect(truncate).not.toHaveBeenCalled()
  } finally {
    truncate.mockRestore()
    write.mockRestore()
  }
  expect(statSync(path).mode).toBe(mode)
  expect(readFileSync(link, "utf8")).toBe("longer")
})

test("zero writes are uncertain and I/O errors include only the error code", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  const write = spyOn(fs, "writeSync").mockReturnValueOnce(0)
  try {
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(/uncertain/i)
    write.mockImplementationOnce(() => {
      throw Object.assign(new Error(`private detail ${path}`), { code: "ENOSPC" })
    })
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(
      /^(?!.*private detail)(?!.*file-observation-).*uncertain.*ENOSPC/i,
    )
  } finally {
    write.mockRestore()
  }
  expect(readFileSync(path, "utf8")).toBe("original")
})

test("a nonempty file that reports zero size cannot authorize an overwrite", () => {
  writeFileSync(path, "data")
  const stats = Object.assign(statSync(path, { bigint: true }), { size: 0n })
  const file = spyOn(fs, "fstatSync").mockReturnValue(stats)
  const name = spyOn(fs, "statSync").mockReturnValue(stats)
  try {
    expect(() => readSnapshot(path)).toThrow(StaleFileError)
    expect(() => readForDisplay(path, 4)).toThrow(StaleFileError)
  } finally {
    name.mockRestore()
    file.mockRestore()
  }
})

// A file in /proc reports size zero. A file in /sys reports one page. The two have no disk blocks.
test.each([0n, 4096n])(
  "a virtual file that reports size %d gives display bytes but cannot authorize an overwrite",
  (size) => {
    const data = Buffer.alloc(size === 0n ? 128 * 1024 + 1 : 5, "data ")
    writeFileSync(path, data)
    const stats = Object.assign(statSync(path, { bigint: true }), { size, blocks: 0n })
    const file = spyOn(fs, "fstatSync").mockReturnValue(stats)
    const name = spyOn(fs, "statSync").mockReturnValue(stats)
    try {
      expect(() => readSnapshot(path)).toThrow(StaleFileError)
      expect(readForDisplay(path, Math.max(data.length, Number(size)))).toEqual({ bytes: data })
    } finally {
      name.mockRestore()
      file.mockRestore()
    }
  },
)

test("the byte limit stops the read of a file that reports zero size", () => {
  writeFileSync(path, Buffer.alloc(1024 * 1024))
  const stats = Object.assign(statSync(path, { bigint: true }), { size: 0n, blocks: 0n })
  const file = spyOn(fs, "fstatSync").mockReturnValue(stats)
  const name = spyOn(fs, "statSync").mockReturnValue(stats)
  const read = spyOn(fs, "readSync")
  try {
    expect(() => readForDisplay(path, 100)).toThrow(expect.objectContaining({ code: "EFBIG" }))
    // One read finds the data. The next read goes over the limit.
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    read.mockRestore()
    name.mockRestore()
    file.mockRestore()
  }
})

test("display rejects a normal file that is cut during the read", () => {
  writeFileSync(path, "first")
  const original = fs.readSync
  const spy = spyOn(fs, "readSync").mockImplementationOnce(
    new Proxy(original, {
      apply(target, receiver, args) {
        args[3] = 2
        const count = Reflect.apply(target, receiver, args)
        fs.truncateSync(path, 2)
        return count
      },
    }),
  )
  try {
    expect(() => readForDisplay(path, 10)).toThrow(StaleFileError)
  } finally {
    spy.mockRestore()
  }
})

test.each(["", "first"])("display rejects one wrong read of a normal file with %j", (text) => {
  writeFileSync(path, text)
  // The metadata stays equal, as in a cut and a rewrite in one clock tick.
  const spy = spyOn(fs, "readSync").mockReturnValueOnce(text === "" ? 1 : 0)
  try {
    expect(() => readForDisplay(path, 10)).toThrow(StaleFileError)
  } finally {
    spy.mockRestore()
  }
})

test("a close failure cannot mask a lost lock, but makes a completed write uncertain", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  const original = fs.closeSync
  const close = spyOn(fs, "closeSync").mockImplementation((fd) => {
    original(fd)
    throw new Error("close failed")
  })
  try {
    let checks = 0
    expect(() =>
      commitSnapshot(path, snapshot, "new", () => {
        if (++checks === 2) throw new Error("lost lock")
      }),
    ).toThrow("lost lock")
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(/uncertain/i)
  } finally {
    close.mockRestore()
  }
  expect(readFileSync(path, "utf8")).toBe("new")
})

test("read keeps raw bytes and accepts the exact byte limit", () => {
  const bytes = Buffer.from([0, 255, 254, 13, 10])
  writeFileSync(path, bytes)
  expect(() => readSnapshot(path, bytes.length - 1)).toThrow(
    expect.objectContaining({ code: "EFBIG", size: bytes.length }),
  )
  const snapshot = readSnapshot(path, bytes.length)
  const stats = statSync(path, { bigint: true })
  expect(snapshot?.bytes).toEqual(bytes)
  expect(snapshot?.observation).toMatchObject({
    deviceId: String(stats.dev),
    inodeId: String(stats.ino),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  })
})

test("only absent paths return null, and a dangling link blocks creation", () => {
  const target = join(dir, "target")
  expect(readSnapshot(path)).toBeNull()
  symlinkSync(target, path)
  expect(() => readSnapshot(path)).toThrow()
  expect(() => commitSnapshot(path, null, "new")).toThrow(StaleFileError)
  expect(readSnapshot(target)).toBeNull()
  expect(() => readSnapshot(dir)).toThrow()
})

test("exclusive create never overwrites a competing file", () => {
  expect(() => commitSnapshot(path, null, "new", () => writeFileSync(path, "other"))).toThrow(
    StaleFileError,
  )
  expect(readFileSync(path, "utf8")).toBe("other")
})

test("check the last chunk even when the size and time match", () => {
  const bytes = Buffer.alloc(256 * 1024 + 1, 65)
  writeFileSync(path, bytes)
  utimesSync(path, 1000, 1000)
  const expected = readSnapshot(path)
  if (!expected) throw new Error("Missing fixture")
  bytes[bytes.length - 1] = 66
  writeFileSync(path, bytes)
  utimesSync(path, 1000, 1000)
  const current = readSnapshot(path)
  if (!current) throw new Error("Missing fixture")
  expect(current.observation).toEqual({
    ...expected.observation,
    sha256: current.observation.sha256,
  })
  expect(sameObservation(expected.observation, current.observation)).toBe(false)
  expect(() => commitSnapshot(path, expected, "new")).toThrow(StaleFileError)
  expect(readFileSync(path)).toEqual(bytes)
})

test("refuse a replacement symlink even when bytes and times match", () => {
  const target = join(dir, "target")
  for (const file of [path, target]) {
    writeFileSync(file, "original")
    utimesSync(file, 1000, 1000)
  }
  const expected = readSnapshot(path)
  renameSync(path, join(dir, "old"))
  expect(() => commitSnapshot(path, expected, "new")).toThrow(
    expect.objectContaining({ status: "missing" }),
  )
  symlinkSync(target, path)
  expect(() => commitSnapshot(path, expected, "new")).toThrow(
    expect.objectContaining({ status: "changed" }),
  )
  expect(readFileSync(target, "utf8")).toBe("original")
})

test("a partial snapshot cannot authorize an overwrite", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  if (!snapshot) throw new Error("Missing fixture")
  const partial = { ...snapshot, bytes: snapshot.bytes.subarray(0, 2) }
  expect(() => commitSnapshot(path, partial, "new")).toThrow(StaleFileError)
  expect(readFileSync(path, "utf8")).toBe("original")
})

test("a lost lock blocks creation and update", () => {
  const lost = () => {
    throw new Error("lost lock")
  }
  expect(() => commitSnapshot(path, null, "new", lost)).toThrow("lost lock")
  expect(readSnapshot(path)).toBeNull()
  writeFileSync(path, "old")
  expect(() => commitSnapshot(path, readSnapshot(path), "new", lost)).toThrow("lost lock")
  expect(readFileSync(path, "utf8")).toBe("old")
})

test("loss of the lock after byte verification blocks the write", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  let checks = 0
  expect(() =>
    commitSnapshot(path, snapshot, "new", () => {
      if (++checks === 2) throw new Error("lost after verification")
    }),
  ).toThrow("lost after verification")
  expect(readFileSync(path, "utf8")).toBe("original")
})

test("a replaced parent is stale, not a generic open error", () => {
  writeFileSync(path, "original")
  expect(() => commitSnapshot(join(path, "child"), null, "new")).toThrow(StaleFileError)
})

test("a directory or loop at the final path check is stale", () => {
  for (const kind of ["directory", "loop"]) {
    const file = join(dir, kind)
    const old = `${file}.old`
    writeFileSync(file, "original")
    const snapshot = readSnapshot(file)
    let checks = 0
    expect(() =>
      commitSnapshot(file, snapshot, "new", () => {
        if (++checks !== 2) return
        renameSync(file, old)
        if (kind === "directory") mkdirSync(file)
        else symlinkSync(file, file)
      }),
    ).toThrow(StaleFileError)
    expect(readFileSync(old, "utf8")).toBe("original")
  }
})

test("a nonregular replacement is stale, but access errors propagate", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  const stats = statSync(path, { bigint: true })
  const denied = Object.assign(new Error("denied"), { code: "EACCES" })
  const spy = spyOn(fs, "statSync")
  try {
    spy.mockImplementationOnce(() => {
      throw denied
    })
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(denied)
    spy.mockReturnValueOnce(Object.assign(stats, { isFile: () => false, isFIFO: () => true }))
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(StaleFileError)
  } finally {
    spy.mockRestore()
  }
  expect(readFileSync(path, "utf8")).toBe("original")
})

test("omit nanoseconds if the runtime supplies only milliseconds", () => {
  writeFileSync(path, "original")
  const stats = Object.assign(statSync(path, { bigint: true }), { mtimeNs: undefined })
  const file = spyOn(fs, "fstatSync").mockReturnValue(stats)
  const name = spyOn(fs, "statSync").mockReturnValue(stats)
  try {
    expect(readSnapshot(path)?.observation).not.toHaveProperty("mtimeNs")
  } finally {
    name.mockRestore()
    file.mockRestore()
  }
})

test.each(["replace", "extend", "same size"])(
  "post-write uncertainty: %s after exclusive create",
  (action) => {
    const prefix = "x".repeat(128 * 1024)
    const interference = prefix + (action === "extend" ? "longer" : "alt")
    // Interfere before the first post-write stat. Both stats see the same changed bytes.
    const original = fs.fstatSync
    const spy = spyOn(fs, "fstatSync").mockImplementationOnce(
      new Proxy(original, {
        apply(target, receiver, args) {
          if (action === "replace") renameSync(path, join(dir, "old"))
          writeFileSync(path, interference)
          return Reflect.apply(target, receiver, args)
        },
      }),
    )
    try {
      expect(() => commitSnapshot(path, null, prefix + "new")).toThrow(
        /uncertain.*changed.*inspect the file before any further action/i,
      )
    } finally {
      spy.mockRestore()
    }
    expect(readFileSync(path, "utf8")).toBe(interference)
  },
)

test("a truncate failure after a write is not a stale refusal", () => {
  writeFileSync(path, "original")
  const snapshot = readSnapshot(path)
  const spy = spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("I/O failure"), { code: "EIO" })
  })
  try {
    expect(() => commitSnapshot(path, snapshot, "new")).toThrow(/uncertain.*inspect the file/i)
  } finally {
    spy.mockRestore()
  }
  expect(readFileSync(path, "utf8")).toBe("newginal")
})

test("create, shorten, empty and extend a file with matching observations", () => {
  let previous = readSnapshot(path)
  for (const text of ["longer text", "\u00e9", "", "extended"]) {
    const observation = commitSnapshot(path, previous, text)
    const next = readSnapshot(path)
    expect(next?.bytes).toEqual(Buffer.from(text))
    expect(next?.observation).toEqual(observation)
    if (previous) expect(observation.inodeId).toBe(previous.observation.inodeId)
    previous = next
  }
})
