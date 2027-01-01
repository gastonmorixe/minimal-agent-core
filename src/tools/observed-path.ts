import { lstatSync, realpathSync } from "node:fs"
import { basename, isAbsolute, join, sep } from "node:path"

import {
  type FileObservation,
  type FileTrackingStore,
  normalizeTrackedPath,
} from "../session/file-tracking-store.ts"

import {
  type FileSnapshot,
  readSnapshot,
  StaleFileError,
  sameObservation,
} from "./file-observation.ts"
import { resolveWhitespaceConfusablePath } from "./path-heal.ts"

/** Only errors from the target read can indicate a change to the observed file. */
export function readMutationSnapshot(target: string, prior?: FileObservation): FileSnapshot | null {
  if (!prior) return readSnapshot(target)
  let snapshot: FileSnapshot | null
  try {
    snapshot = readSnapshot(target, prior.size)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? ""
    if (code === "ENOENT") throw new StaleFileError("missing")
    if (["EFBIG", "EISDIR", "ENOTDIR", "ELOOP", "EINVAL"].includes(code)) {
      throw new StaleFileError("changed")
    }
    throw error
  }
  if (!snapshot) throw new StaleFileError("missing")
  if (!sameObservation(prior, snapshot.observation)) throw new StaleFileError("changed")
  return snapshot
}

function fileTarget(requested: string, cwd = process.cwd()): string {
  const path = sep === "\\" ? requested.replaceAll("/", sep) : requested
  const leaf = path.slice(path.lastIndexOf(sep) + 1)
  if (!leaf || leaf === "." || leaf === "..") throw new Error(`EISDIR: '${requested}'`)

  // Let the filesystem traverse symlinks and reject missing or non-directory
  // components before any lexical normalization can erase them with "..".
  const raw = isAbsolute(path) ? path : `${cwd}${sep}${path}`
  const parent = raw.lastIndexOf(`${sep}..${sep}`)
  if (parent < 0) return normalizeTrackedPath(path, cwd)
  const end = parent + 3
  return join(realpathSync.native(raw.slice(0, end)), raw.slice(end + 1))
}

/** Select one absolute path for locking, tracking and file operations. */
export function observedPath(
  tool: "Read" | "Write" | "Edit",
  requested: string,
  store?: FileTrackingStore,
) {
  const path = fileTarget(requested, store?.cwd)
  const similar = tool === "Write" ? null : resolveWhitespaceConfusablePath(path)
  // Edit can use a similar name only when a Read of this name opened the same file in this process.
  // Any exact record blocks it, even without a digest.
  const permitted = () =>
    tool === "Read" ||
    (similar !== null &&
      !store?.lookup(path) &&
      store?.similarName(path) === normalizeTrackedPath(similar))
  const target = similar !== null && permitted() ? similar : path
  const healed = target !== path
  const display = healed
    ? requested.slice(0, -basename(requested).length) + basename(target)
    : requested
  return { target, display, healed, requested: path, permitted }
}

/** Only a confirmed missing name with no new record still permits an Edit of the original alias. */
export function assertAliasValid(path: ReturnType<typeof observedPath>): void {
  if (!path.healed) return
  if (!path.permitted()) throw new StaleFileError("changed")
  // An outside writer can still create the exact name between the final check and the write.
  try {
    lstatSync(path.requested)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return
  }
  throw new StaleFileError("changed")
}
