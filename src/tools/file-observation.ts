import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, sep } from "node:path"

import type { FileObservation } from "../session/file-tracking-store.ts"

export type FileSnapshot = { bytes: Buffer; observation: FileObservation }

/** The path no longer names the file and bytes that the caller saw. */
export class StaleFileError extends Error {
  readonly status: "changed" | "missing"

  constructor(status: "changed" | "missing", detail = `File ${status}`) {
    super(detail)
    this.name = "StaleFileError"
    this.status = status
  }
}

type Identity = Omit<FileObservation, "sha256">

function identity(stats: BigIntStats): Identity {
  return {
    deviceId: String(stats.dev),
    inodeId: String(stats.ino),
    dev: Number(stats.dev),
    ino: Number(stats.ino),
    size: Number(stats.size),
    mtimeMs: Number(stats.mtimeMs),
    ...(typeof stats.mtimeNs === "bigint" ? { mtimeNs: String(stats.mtimeNs) } : {}),
  }
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inodeId === b.inodeId &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.mtimeNs === b.mtimeNs
  )
}

/** Compare lossless file identity, metadata and the digest of the raw bytes. */
export function sameObservation(a: FileObservation, b: FileObservation): boolean {
  return sameIdentity(a, b) && a.sha256 === b.sha256
}

function observe(file: Identity, bytes: Buffer): FileObservation {
  return { ...file, sha256: createHash("sha256").update(bytes).digest("hex") }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

/** The error detail for a symbolic link with no target. All other paths give undefined. */
export function missingTargetDetail(path: string): string | undefined {
  let target = path
  // A link can point to a link. The limit stops a loop of links.
  for (let links = 0; links < 40; links++) {
    try {
      // The file system must resolve "..", because a parent can be a link.
      target = join(realpathSync.native(dirname(target)), basename(target))
      const next = readlinkSync(target)
      target = isAbsolute(next) ? next : dirname(target) + sep + next
    } catch (error) {
      if (links === 0 || !hasCode(error, "ENOENT")) return undefined
      return `'${path}' is a symbolic link, and its target '${target}' does not exist. To create the target, use Write with the target path.`
    }
  }
  return undefined
}

function pathIdentity(path: string, committing = false): Identity | null {
  let stats: BigIntStats
  try {
    stats = statSync(path, { bigint: true })
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
    // A dangling link occupies the name even when stat cannot follow it.
    try {
      lstatSync(path)
    } catch (linkError) {
      if (hasCode(linkError, "ENOENT")) return null
      throw linkError
    }
    throw new StaleFileError("changed", missingTargetDetail(path))
  }
  if (!stats.isFile()) {
    if (committing) throw new StaleFileError("changed")
    throw Object.assign(new Error("Not a regular file"), {
      code: stats.isDirectory() ? "EISDIR" : "EINVAL",
    })
  }
  return identity(stats)
}

function checkIdentity(expected: Identity, current: Identity | null): void {
  if (!current) throw new StaleFileError("missing")
  if (!sameIdentity(expected, current)) throw new StaleFileError("changed")
}

function checkStable(path: string, fd: number, expected: Identity, committing = false): void {
  checkIdentity(expected, identity(fstatSync(fd, { bigint: true })))
  checkIdentity(expected, pathIdentity(path, committing))
}

function readExact(fd: number, bytes: Buffer, position: number): void {
  let offset = 0
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, position + offset)
    if (count === 0) throw new StaleFileError("changed")
    offset += count
  }
}

/** Capture one regular file. Only a confirmed absent path returns null. */
export function readSnapshot(path: string, maxBytes?: number): FileSnapshot | null {
  const result = capture(path, maxBytes, "snapshot")
  if (result && !result.observation) throw new StaleFileError("changed")
  return result
}

/** Retry growth for display. Only a stable capture can authorize a mutation. */
export function readForDisplay(
  path: string,
  maxBytes: number,
): { bytes: Buffer; observation?: FileObservation } | null {
  try {
    return capture(path, maxBytes, "display")
  } catch (error) {
    const bytes = error instanceof StaleFileError ? readVirtual(path, maxBytes) : null
    if (!bytes) throw error
    return { bytes }
  }
}

/**
 * Read a virtual file (/proc, /sys) to its end. It has no disk blocks, and its
 * stable size is not the size of its data. For all other files the result is
 * null, so that a real change stays an error.
 */
function readVirtual(path: string, maxBytes: number): Buffer | null {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const stats = fstatSync(fd, { bigint: true })
    if (!stats.isFile() || stats.blocks !== 0n) return null
    const bytes = readToEnd(fd, maxBytes)
    checkStable(path, fd, identity(stats))
    return BigInt(bytes.length) === stats.size ? null : bytes
  } catch (error) {
    if (hasCode(error, "EFBIG")) throw error
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function readToEnd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = []
  let size = 0
  for (;;) {
    // Ask for one byte more than the limit permits, to find a file that is too large.
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - size + 1))
    const count = readSync(fd, chunk, 0, chunk.length, size)
    if (count === 0) return Buffer.concat(chunks, size)
    size += count
    if (size > maxBytes) {
      // The full size is not known, so the error has no `size`.
      const message = `The file has more data than the read limit of ${maxBytes} bytes`
      throw Object.assign(new Error(message), { code: "EFBIG" })
    }
    chunks.push(chunk.subarray(0, count))
  }
}

function checkRead(previous: Identity, current: Identity | null): Identity {
  if (!current) throw new StaleFileError("missing")
  if (
    current.deviceId !== previous.deviceId ||
    current.inodeId !== previous.inodeId ||
    (current.size <= previous.size && !sameIdentity(previous, current))
  ) {
    throw new StaleFileError("changed")
  }
  return current
}

function checkSize(file: Identity, maxBytes: number | undefined): void {
  if (maxBytes !== undefined && file.size > maxBytes) {
    throw Object.assign(new Error("File too large"), { code: "EFBIG", size: file.size })
  }
}

function capture(
  path: string,
  maxBytes: number | undefined,
  mode: "display" | "snapshot",
): FileSnapshot | { bytes: Buffer; observation?: never } | null {
  let file = pathIdentity(path)
  if (!file) return null
  checkSize(file, maxBytes)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    for (let attempt = 1; ; attempt++) {
      const opened = checkRead(file, identity(fstatSync(fd, { bigint: true })))
      const bytes = Buffer.allocUnsafe(file.size)
      readExact(fd, bytes, 0)
      // Some virtual files report size zero even when they contain data.
      const unexpectedData = file.size === 0 && readSync(fd, Buffer.alloc(1), 0, 1, 0) !== 0
      const after = checkRead(opened, identity(fstatSync(fd, { bigint: true })))
      const current = checkRead(after, pathIdentity(path))
      if (current.size === file.size) {
        if (unexpectedData) throw new StaleFileError("changed")
        return { bytes, observation: observe(file, bytes) }
      }
      if (mode === "snapshot") throw new StaleFileError("changed")
      // A longer rewrite before the first read can also yield a matching prefix.
      const matches = matchesPrefix(fd, bytes)
      const checked = checkRead(current, identity(fstatSync(fd, { bigint: true })))
      file = checkRead(checked, pathIdentity(path))
      if (attempt === 3) {
        if (!matches) throw new StaleFileError("changed")
        return { bytes }
      }
      checkSize(file, maxBytes)
    }
  } finally {
    closeSync(fd)
  }
}

function matchesPrefix(fd: number, bytes: Buffer, hash?: ReturnType<typeof createHash>): boolean {
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bytes.length))
  for (let offset = 0; offset < bytes.length; offset += chunk.length) {
    const end = Math.min(offset + chunk.length, bytes.length)
    const part = chunk.subarray(0, end - offset)
    readExact(fd, part, offset)
    if (!part.equals(bytes.subarray(offset, end))) return false
    hash?.update(part)
  }
  return true
}

function verifyBytes(fd: number, bytes: Buffer, file: Identity): FileObservation {
  if (bytes.length !== file.size) throw new StaleFileError("changed")
  const hash = createHash("sha256")
  if (!matchesPrefix(fd, bytes, hash)) throw new StaleFileError("changed")
  return { ...file, sha256: hash.digest("hex") }
}

function checkOccupancy<T>(check: () => T): T {
  try {
    return check()
  } catch (error) {
    if (["EEXIST", "ENOTDIR", "EISDIR", "ELOOP"].some((code) => hasCode(error, code))) {
      throw new StaleFileError("changed")
    }
    throw error
  }
}

function openForCommit(path: string, expected: FileSnapshot | null): number {
  if (!expected) return openSync(path, "wx+")
  checkIdentity(expected.observation, pathIdentity(path, true))
  try {
    return openSync(path, constants.O_RDWR | constants.O_NONBLOCK)
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new StaleFileError("missing")
    throw error
  }
}

function writeAndObserve(
  path: string,
  fd: number,
  bytes: Buffer,
  oldSize: number,
): FileObservation {
  let offset = 0
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, offset)
    if (count === 0) throw new Error("File write made no progress")
    offset += count
  }
  if (offset < oldSize) {
    // A crash before truncation leaves the old tail after the new bytes.
    if (fstatSync(fd, { bigint: true }).size !== BigInt(oldSize)) {
      throw new StaleFileError("changed")
    }
    // An external append between the size check and truncation can still be lost.
    ftruncateSync(fd, offset)
  }
  const file = identity(fstatSync(fd, { bigint: true }))
  checkIdentity(file, pathIdentity(path))
  const observation = verifyBytes(fd, bytes, file)
  checkStable(path, fd, file)
  return observation
}

/** Recheck and update the same descriptor. A new file requires exclusive creation. */
export function commitSnapshot(
  path: string,
  expected: FileSnapshot | null,
  content: string,
  assertHeld?: () => void,
): FileObservation {
  const bytes = Buffer.from(content)
  assertHeld?.()
  const fd = checkOccupancy(() => openForCommit(path, expected))
  let mutationStarted = expected === null
  let closing = false
  try {
    if (expected) {
      const file = identity(fstatSync(fd, { bigint: true }))
      checkIdentity(expected.observation, file)
      const current = verifyBytes(fd, expected.bytes, file)
      if (current.sha256 !== expected.observation.sha256) throw new StaleFileError("changed")
      assertHeld?.()
      checkOccupancy(() => checkStable(path, fd, expected.observation, true))
    }
    mutationStarted = true
    const result = writeAndObserve(path, fd, bytes, expected?.bytes.length ?? 0)
    closing = true
    closeSync(fd)
    return result
  } catch (cause) {
    if (!closing) {
      try {
        closeSync(fd)
      } catch {
        // Preserve the first failure, including a lost lock before mutation.
      }
    }
    if (!mutationStarted) throw cause
    const code = cause instanceof Error && "code" in cause ? cause.code : undefined
    const detail =
      cause instanceof StaleFileError
        ? ` (${cause.status})`
        : typeof code === "string" && /^E[A-Z0-9]+$/.test(code)
          ? ` (${code})`
          : ""
    throw new Error(
      `Write result uncertain${detail}. Inspect the file before any further action.`,
      { cause },
    )
  }
}
