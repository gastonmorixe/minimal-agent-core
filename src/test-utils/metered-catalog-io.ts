/**
 * A `SessionCatalogIo` that counts each call for each path.
 *
 * A test that guards the cost of `listSessions` asserts these counts, not a
 * time: a count is the same on each machine. A time limit depends on the
 * hardware and on the other work of the machine, so it fails for no code
 * cause (see `perf-budget.ts`).
 *
 * @module test-utils/metered-catalog-io
 */

import { defaultSessionCatalogIo, type SessionCatalogIo } from "../session/session-catalog.ts"

/** The calls of one io method: path, then the number of calls. */
export type PathCalls = Map<string, number>

/** The calls that a {@link meteredCatalogIo} recorded. */
export interface CatalogIoCalls {
  /** `readFile` calls. A call that throws (a missing file) counts too. */
  readFile: PathCalls
  /** `exists` calls. */
  exists: PathCalls
  /** `size` calls. */
  size: PathCalls
  /** `stat` calls. */
  stat: PathCalls
  /** `readHead` calls. */
  readHead: PathCalls
  /** The `bytes` argument of each `readHead` call. */
  headBytes: number[]
  /** The number of `appendSummary` calls. */
  appends: number
}

/** The result of {@link meteredCatalogIo}. */
export interface MeteredCatalogIo {
  /** The io to give to `listSessions`. */
  io: SessionCatalogIo
  /** The calls since the start or the last {@link MeteredCatalogIo.reset}. */
  calls: CatalogIoCalls
  /** Forget all recorded calls (for example after a warm-up call). */
  reset(): void
}

/** The number of calls of all paths together. */
export function totalCalls(calls: PathCalls): number {
  let n = 0
  for (const v of calls.values()) n += v
  return n
}

/** The largest number of calls of one path. 0 when there was no call. */
export function maxCallsOfOnePath(calls: PathCalls): number {
  let n = 0
  for (const v of calls.values()) n = Math.max(n, v)
  return n
}

/**
 * Wrap the default io (real files) with a counter for each method and path.
 * Each method is there, also the optional `stat` and `readHead`, so the
 * catalog does the same work as in the product.
 *
 * @returns The io, its recorded calls, and a reset function.
 */
export function meteredCatalogIo(): MeteredCatalogIo {
  const base = defaultSessionCatalogIo
  const calls: CatalogIoCalls = {
    readFile: new Map(),
    exists: new Map(),
    size: new Map(),
    stat: new Map(),
    readHead: new Map(),
    headBytes: [],
    appends: 0,
  }
  const note = (m: PathCalls, path: string): void => {
    m.set(path, (m.get(path) ?? 0) + 1)
  }
  const io: SessionCatalogIo = {
    readFile(path) {
      note(calls.readFile, path)
      return base.readFile(path)
    },
    exists(path) {
      note(calls.exists, path)
      return base.exists(path)
    },
    size(path) {
      note(calls.size, path)
      return base.size(path)
    },
    stat(path) {
      note(calls.stat, path)
      if (!base.stat) throw new Error("the default io has no stat")
      return base.stat(path)
    },
    readHead(path, bytes) {
      note(calls.readHead, path)
      calls.headBytes.push(bytes)
      if (!base.readHead) throw new Error("the default io has no readHead")
      return base.readHead(path, bytes)
    },
    appendSummary(indexPath, line) {
      calls.appends += 1
      return base.appendSummary(indexPath, line)
    },
  }
  const reset = (): void => {
    calls.readFile.clear()
    calls.exists.clear()
    calls.size.clear()
    calls.stat.clear()
    calls.readHead.clear()
    calls.headBytes.length = 0
    calls.appends = 0
  }
  return { io, calls, reset }
}
