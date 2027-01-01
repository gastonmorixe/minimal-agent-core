/**
 * Keeps the process listeners of the file lock inside one test file.
 *
 * The first acquire in a process adds `exit`, SIGINT and SIGTERM listeners that
 * stay. A test file that runs later in the same process would see them.
 *
 * @module test-utils/lock-listeners
 */

import { afterAll, beforeAll } from "bun:test"

import { _resetForTests } from "../infra/file-lock.ts"

const EVENTS = ["exit", "SIGINT", "SIGTERM"]

/** The listeners of each event, in their order. */
function listenerLists(): unknown[][] {
  return EVENTS.map((event) => process.listeners(event as NodeJS.Signals))
}

/**
 * Call it at the top level of a test file. After its tests, it removes the
 * listeners that they added. It also resets the lock library, so that the next
 * acquire in this process adds its listeners again. Throws when the lists are
 * not the same as before the tests.
 */
export function restoreLockListeners(): void {
  let before: unknown[][] = []
  beforeAll(() => {
    before = listenerLists()
  })
  afterAll(() => {
    _resetForTests()
    for (const [i, now] of listenerLists().entries()) {
      for (const listener of now) {
        if (before[i]?.includes(listener)) continue
        process.removeListener(EVENTS[i] as string, listener as () => void)
      }
    }
    const same = listenerLists().every(
      (now, i) => now.length === before[i]?.length && now.every((l, j) => l === before[i]?.[j]),
    )
    if (!same) throw new Error("the tests removed or moved a listener of a different owner")
  })
}
