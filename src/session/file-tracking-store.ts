/** Durable per-session tracking of files touched by tools. */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs"
import { dirname, isAbsolute, normalize, resolve } from "node:path"

import { processDiagnostics } from "../diagnostics/hub.ts"
import { currentDiagnosticsScope } from "../diagnostics/run-scope.ts"

import { assertSafeSessionId, isSafeSessionId } from "./session-id-safety.ts"

export type FileStatus = "present" | "missing" | "changed"

export interface FileMetadata {
  size: number
  dev: number
  ino: number
  mtimeMs: number
  /** Nanosecond mtime when the platform/runtime exposes it. */
  mtimeNs?: string
}

/** Metadata and digest from the same file read. IDs retain the full stat precision. */
export interface FileObservation extends FileMetadata {
  deviceId: string
  inodeId: string
  /** Lowercase SHA256 hex digest of the raw bytes. */
  sha256: string
}

/** What the model did not see of the observed version. Numbers only, no text of the file. */
export interface FileCoverage {
  /**
   * The lines that no Read showed, as flat pairs: start, then end (not
   * included), from 0. Empty: the model knows the full file. Absent: not known.
   */
  unread?: number[]
  /** The part of `unread` that Read cannot show, in the same form. Never on disk. */
  cut?: number[]
  /**
   * `unread` before the first Read of this model answer. The model wrote all
   * calls of one answer before it saw a result of them. Never on disk.
   */
  before?: { answerId: string; unread?: number[] }
}

export interface FileTrackingRecord extends FileCoverage {
  path: string
  metadata: FileMetadata | null
  observation?: FileObservation
  /** Only an explicit observation can confirm absence. A failed stat cannot. */
  confirmedAbsent?: true
  recordedAt: string
}

export interface TrackedFile extends FileCoverage {
  path: string
  metadata: FileMetadata | null
  observation?: FileObservation
  confirmedAbsent?: true
  recordedAt: string
}

export interface FileTrackingStoreOptions {
  sid: string
  /**
   * The sessions folder. Only an omitted value gives a memory-only store, which
   * uses no file. An empty string does not: it names the current directory.
   */
  dir?: string
  cwd?: string
}

/** Validate a canonical session id (UUID v4 shape). */
export function isValidSessionId(sid: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)
}

/** Resolve a path against cwd and normalize it to an absolute form. */
export function normalizeTrackedPath(path: string, cwd: string = process.cwd()): string {
  return normalize(isAbsolute(path) ? path : resolve(cwd, path))
}

/**
 * Reject sids that could escape the sessions dir. Same rule as
 * {@link isSafeSessionId}. Kept as a public name for host-kit consumers.
 */
export function isSafeSid(sid: string): boolean {
  return isSafeSessionId(sid)
}

/** Return the absolute path of the per-session JSONL tracking file. */
export function fileTrackingPath(sid: string, dir: string): string {
  assertSafeSessionId(sid, "file tracking")
  return resolve(dir, `${sid}.files.jsonl`)
}

/** Return stable, JSON-safe metadata. Missing files return null. */
export function statMetadata(path: string): FileMetadata | null {
  try {
    const stats = statSync(path, { bigint: true }) as unknown as {
      size: bigint
      dev: bigint
      ino: bigint
      mtimeMs: bigint
      mtimeNs?: bigint
    }
    const metadata: FileMetadata = {
      size: Number(stats.size),
      dev: Number(stats.dev),
      ino: Number(stats.ino),
      mtimeMs: Number(stats.mtimeMs),
    }
    if (typeof stats.mtimeNs === "bigint") metadata.mtimeNs = stats.mtimeNs.toString()
    return metadata
  } catch {
    return null
  }
}

function sameMetadata(a: FileMetadata | null, b: FileMetadata | null): boolean {
  if (a === null || b === null) return a === b
  return (
    a.size === b.size &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs &&
    a.mtimeNs === b.mtimeNs
  )
}

function isMetadata(value: unknown): value is FileMetadata {
  if (!value || typeof value !== "object") return false
  const { size, dev, ino, mtimeMs, mtimeNs } = value as Partial<FileMetadata>
  return (
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    Number.isInteger(dev) &&
    Number.isInteger(ino) &&
    Number.isFinite(mtimeMs) &&
    (mtimeNs === undefined || (typeof mtimeNs === "string" && /^-?\d+$/.test(mtimeNs)))
  )
}

function matchesId(id: unknown, numeric: number): boolean {
  return typeof id === "string" && /^(0|[1-9]\d*)$/.test(id) && Number(id) === numeric
}

function isObservation(metadata: FileMetadata): metadata is FileObservation {
  const { deviceId, inodeId, sha256 } = metadata as Partial<FileObservation>
  return (
    matchesId(deviceId, metadata.dev) &&
    matchesId(inodeId, metadata.ino) &&
    typeof sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(sha256)
  )
}

/** Sorted pairs of line indexes. All other values count as no data. */
function isUnread(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length % 2 === 0 &&
    value.every((n, i) => Number.isSafeInteger(n) && n >= 0 && (i === 0 || n > value[i - 1]))
  )
}

/** Append-only per-session file tracking sidecar. */
export class FileTrackingStore {
  readonly sid: string
  /** The sidecar file, or `""` for a memory-only store. */
  readonly path: string
  readonly cwd: string
  /**
   * The error when the sidecar exists but cannot be read. The store is then
   * empty, so each change needs a new Read. The host must show this error.
   */
  readonly openError?: NodeJS.ErrnoException
  private readonly records = new Map<string, TrackedFile>()
  /** The newest record of each path that is not on disk yet, oldest first. */
  private readonly unsaved = new Map<string, FileTrackingRecord>()
  /** Requested name to the file with a similar name that a Read opened. Never on disk. */
  private readonly similarNames = new Map<string, string>()
  private faultReported = false

  constructor(options: FileTrackingStoreOptions) {
    this.sid = options.sid
    this.path = options.dir === undefined ? "" : fileTrackingPath(options.sid, options.dir)
    this.cwd = options.cwd ?? process.cwd()
    if (!this.path) return
    this.ensureFile()
    try {
      this.replay()
    } catch (error) {
      this.openError = error as NodeJS.ErrnoException
      this.faultReported = true
    }
  }

  /**
   * Create the sidecar file up front (empty when no observation exists yet)
   * so the tracking state for a session is ALWAYS present on disk from boot
   * onward — never "missing until the first Read/Edit/Write". Best-effort:
   * if the dir is unwritable here, {@link append} retries on first use.
   */
  private ensureFile(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      if (!existsSync(this.path)) appendFileSync(this.path, "", "utf8")
    } catch {
      // best-effort; append() retries
    }
  }

  /**
   * Re-read all valid JSONL records, retaining the newest record per path. A
   * record that is not saved yet is newer than each record on disk.
   */
  replay(): TrackedFile[] {
    if (!this.path) return this.current()
    const text = this.readSidecar()
    this.records.clear()
    this.similarNames.clear()
    const observedPaths = new Set<string>()
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        const value = JSON.parse(line) as Partial<FileTrackingRecord>
        if (typeof value.path !== "string") continue
        const path = normalizeTrackedPath(value.path, this.cwd)
        const { metadata, recordedAt } = value
        // An invalid update must not leave a previous observation active.
        if (
          typeof recordedAt !== "string" ||
          (metadata !== null && !isMetadata(metadata)) ||
          (metadata === null && value.observation !== undefined)
        ) {
          this.records.delete(path)
          continue
        }
        const record: TrackedFile = { path, metadata, recordedAt }
        if (metadata === null) {
          if (value.confirmedAbsent === true) record.confirmedAbsent = true
        } else if (value.observation === undefined && isObservation(metadata)) {
          record.observation = metadata
          if (isUnread(value.unread)) record.unread = value.unread
        }
        if (record.observation || record.confirmedAbsent) observedPaths.add(path)
        this.records.set(path, record)
      } catch {
        // A torn line could supersede any path. Keep stats, but revoke only
        // observations since the previous torn line so replay stays linear.
        for (const path of observedPaths) {
          const record = this.records.get(path)
          if (record) {
            delete record.observation
            delete record.confirmedAbsent
          }
        }
        observedPaths.clear()
      }
    }
    for (const [path, record] of this.unsaved) this.records.set(path, record)
    return this.current()
  }

  /** Only an absent sidecar is empty. Each other fault must reach the caller. */
  private readSidecar(): string {
    try {
      return readFileSync(this.path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
      throw error
    }
  }

  /**
   * Set the record in memory, then save it with each record that waits. A
   * failed save keeps the records for the next save.
   *
   * If no later save works before a restart, the records are lost, and the new
   * process sees only the older state on disk. This cannot make Edit or Write
   * change a different file: the digest refuses changed bytes at the same path,
   * and Edit uses a similar name only after a Read in the same process (see
   * {@link similarName}). A lost record, also one of a confirmed absence, can
   * make a new Read necessary. An old confirmed absence on disk permits Write to
   * create the file again when it was created and then deleted.
   */
  private persist(record: FileTrackingRecord, save = true): TrackedFile {
    this.records.set(record.path, record)
    this.similarNames.delete(record.path)
    if (!record.observation) {
      for (const [name, target] of this.similarNames) {
        if (target === record.path) this.similarNames.delete(name)
      }
    }
    if (!this.path || !save) return record
    // Delete first, so that the newest record is the last one.
    this.unsaved.delete(record.path)
    this.unsaved.set(record.path, record)
    try {
      this.appendUnsaved()
      this.unsaved.clear()
    } catch (error) {
      this.reportSaveFault(error as NodeJS.ErrnoException)
    }
    return record
  }

  /** Give one warning for each store, not one for each record. */
  private reportSaveFault(error: NodeJS.ErrnoException): void {
    if (this.faultReported) return
    this.faultReported = true
    const diagnostics = currentDiagnosticsScope() ?? processDiagnostics()
    diagnostics.warn(
      "file-tracking.save-failed",
      `Cannot save the file records of this session to ${this.path} (${error.code ?? error.message}). ` +
        "Edit and Write still check each file. After a restart, a new Read can be necessary.",
    )
  }

  /** After a cut append, the next one writes all lines again: the last line of a path wins. */
  private appendUnsaved(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    let lines = ""
    for (const record of this.unsaved.values()) {
      const { observation: _observation, cut: _cut, before: _before, ...line } = record
      // An observation already contains all stat fields. Store it once as metadata.
      lines += `${JSON.stringify(line)}\n`
    }
    const fd = openSync(this.path, "a+")
    try {
      // Separate a torn final line from the new records in the same append.
      const { size } = fstatSync(fd)
      const tail = new Uint8Array(1)
      if (size > 0) readSync(fd, tail, 0, 1, size - 1)
      const separator = size > 0 && tail[0] !== 10 ? "\n" : ""
      appendFileSync(fd, `${separator}${lines}`, "utf8")
    } finally {
      closeSync(fd)
    }
  }

  /** Record the current stat (or missing state) for a path. */
  append(path: string): TrackedFile {
    const normalized = normalizeTrackedPath(path, this.cwd)
    return this.persist({
      path: normalized,
      metadata: statMetadata(normalized),
      recordedAt: new Date().toISOString(),
    })
  }

  /**
   * Record the captured metadata or confirmed absence without another stat.
   *
   * @param path - the file that was read or written.
   * @param observation - the captured metadata and digest, or null for absence.
   * @param requested - the name that the Read used. When it is not `path`, Edit
   *   can use the same name again in this process, see {@link similarName}.
   * @param coverage - what the model did not see. Omitted: not known, so Write
   *   needs a new Read.
   * @param save - false for a Read that is not delivered yet. The record is then
   *   in memory only. The delivery makes the call that saves. An aborted Read has
   *   no delivery, so the disk keeps the older record of the path.
   */
  trackObserved(
    path: string,
    observation: FileObservation | null,
    requested: string = path,
    coverage: FileCoverage = {},
    save = true,
  ): TrackedFile {
    const record = {
      path: normalizeTrackedPath(path, this.cwd),
      recordedAt: new Date().toISOString(),
    }
    if (observation === null) {
      return this.persist({ ...record, metadata: null, confirmedAbsent: true })
    }
    const metadata = { ...observation }
    const { unread, cut, before } = coverage
    const tracked = this.persist(
      {
        ...record,
        metadata,
        observation: metadata,
        ...(unread ? { unread } : {}),
        ...(cut?.length ? { cut } : {}),
        ...(before ? { before } : {}),
      },
      save,
    )
    const name = normalizeTrackedPath(requested, this.cwd)
    if (name !== record.path) this.similarNames.set(name, record.path)
    return tracked
  }

  /**
   * The file with a similar name that a Read of `requested` opened in this
   * process. A record of `requested`, or a lost observation of the file,
   * removes it. A new store has none, also after a restart or a fork.
   *
   * A record removes it only for the same spelling in the same store. A record
   * with a different spelling (a linked folder, other letter case) or from a
   * second process can leave it. This is accepted: a Read by this name opened
   * the file before, and Edit checks the digest of the file.
   */
  similarName(requested: string): string | undefined {
    return this.similarNames.get(normalizeTrackedPath(requested, this.cwd))
  }

  /** Revoke write authority after an unstable read, even for a new path. */
  invalidateObservation(path: string): void {
    const normalized = normalizeTrackedPath(path, this.cwd)
    const previous = this.records.get(normalized)?.metadata
    const record: TrackedFile = {
      path: normalized,
      metadata: null,
      recordedAt: new Date().toISOString(),
    }
    if (previous) {
      // Replay restores observations from metadata, so copy only stat fields.
      const { size, dev, ino, mtimeMs, mtimeNs } = previous
      record.metadata = { size, dev, ino, mtimeMs }
      if (mtimeNs !== undefined) record.metadata.mtimeNs = mtimeNs
    }
    this.persist(record)
  }

  /** Alias for append, useful at call sites that describe the operation as tracking. */
  track(path: string): TrackedFile {
    return this.append(path)
  }

  lookup(path: string): TrackedFile | undefined {
    return this.records.get(normalizeTrackedPath(path, this.cwd))
  }

  current(): TrackedFile[] {
    return [...this.records.values()]
  }

  /** Compare the recorded snapshot with the file as it exists now. */
  status(path: string): FileStatus | undefined {
    const tracked = this.lookup(path)
    if (!tracked) return undefined
    const actual = statMetadata(tracked.path)
    if (actual === null) return "missing"
    return sameMetadata(tracked.metadata, actual) ? "present" : "changed"
  }

  /** Return statuses for every currently tracked path. */
  statuses(): Array<TrackedFile & { status: FileStatus }> {
    const files: Array<TrackedFile & { status: FileStatus }> = []
    for (const file of this.current()) {
      files.push({
        path: file.path,
        metadata: file.metadata,
        recordedAt: file.recordedAt,
        status: this.status(file.path) as FileStatus,
      })
    }
    return files
  }
}

export const FileTracking = FileTrackingStore
