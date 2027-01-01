/**
 * The queue file keeps the source and the hold mark of a row (RW-160), so a
 * hold of the typed prompts stays after a restart.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  loadQueue,
  type QueueItem,
  QueueStore,
  queueFilePath,
  queueItemSource,
} from "./queue-store.ts"

const SID = "source-sid"
const tmp = (): string => mkdtempSync(join(tmpdir(), "ma-queue-source-"))
const row = (text: string, extra: Partial<QueueItem> = {}): QueueItem => ({
  text,
  commitLines: [],
  ...extra,
})
const schedule = { id: "a", instanceKey: "key", delivery: "latest", triggeredAt: 42 } as const

/** Save the rows, wait for the write, and give the raw JSON and the loaded rows. */
async function roundTrip(rows: QueueItem[]): Promise<{ disk: unknown; loaded: QueueItem[] }> {
  const dir = tmp()
  const store = new QueueStore(SID, { dir })
  store.save(rows)
  const limit = Date.now() + 1000
  while (store.isWriting()) {
    if (Date.now() > limit) throw new Error("queue store never quiesced")
    await Bun.sleep(1)
  }
  return { disk: JSON.parse(readFileSync(store.path, "utf8")), loaded: loadQueue(SID, dir) }
}

/** Load rows of a file that this build did not write. */
function loadRaw(rows: unknown[]): QueueItem[] {
  const dir = tmp()
  writeFileSync(queueFilePath(SID, dir), JSON.stringify(rows))
  return loadQueue(SID, dir)
}

describe("source", () => {
  it("is kept by the save and the load for each value", async () => {
    const rows = (["user", "command", "expand", "recovery", "continue", "inject"] as const).map(
      (source) => row(source, { source }),
    )
    const { disk, loaded } = await roundTrip(rows)
    expect(disk).toEqual(rows)
    expect(loaded).toEqual(rows)
  })

  it("is dropped by the load when the value is not known", () => {
    const rows = ["robot", "toString", 1, null].map((source) => Object.assign(row("x"), { source }))
    expect(loadRaw(rows)).toStrictEqual(rows.map(() => row("x")))
  })
})

describe("held", () => {
  it("is kept on typed rows, and the other rows have no mark", async () => {
    const rows = [
      row("typed", { source: "user", held: true }),
      row("edited", { source: "expand", commitLines: ["> edited"], held: true }),
      row("no source", { held: true }),
      row("report", { source: "inject", injectSource: "subagent:A4" }),
      row("free", { source: "user" }),
    ]
    const { disk, loaded } = await roundTrip(rows)
    expect(disk).toStrictEqual(rows)
    expect(loaded).toStrictEqual(rows)
  })

  it("is true or absent, never another value", async () => {
    const bad = [false, "true", 1, null].map((held) => Object.assign(row("x"), { held }))
    const clean = bad.map(() => row("x"))
    expect(loadRaw(bad)).toStrictEqual(clean)
    const { disk } = await roundTrip(bad as unknown as QueueItem[])
    expect(disk).toStrictEqual(clean)
  })

  it("is dropped from each row that is not typed, at the save and at the load", async () => {
    const clean = [
      row("tick", { source: "inject", injectSource: "cron:a", schedule }),
      row("tick with no label", { schedule }),
      row("peer", { injectSource: "intercom" }),
      row("no label", { source: "inject" }),
      row("own turn", { ownTurn: true }),
      row("retry", { source: "recovery" }),
    ]
    const marked = clean.map((item) => ({ ...item, held: true as const }))
    const { disk, loaded } = await roundTrip(marked)
    expect(disk).toStrictEqual(clean)
    expect(loaded).toStrictEqual(clean)
    expect(loadRaw(marked)).toStrictEqual(clean)
  })

  it("is not on a latest row that replaced a marked row, and the typed row keeps its mark", async () => {
    const typed = row("typed", { source: "user", held: true })
    const previous = row("old tick", { source: "inject", schedule, held: true })
    // The CLI makes the merged row from the previous row when the new tick is late.
    const merged = { ...previous, schedule: { ...schedule, firstQueuedAt: 42, coalescedCount: 1 } }
    const { loaded } = await roundTrip([typed, merged])
    expect(loaded).toStrictEqual([
      typed,
      row("old tick", { source: "inject", schedule: merged.schedule }),
    ])
  })
})

describe("old files and old builds", () => {
  it("a row with no new field loads and saves with no new field", async () => {
    const rows = [
      row("plain", { submittedAt: "2026-12-31T10:00:00.000Z" }),
      row("notice", { injectSource: "intercom", ownTurn: false }),
      row("/check", { schedule, kind: "command" }),
    ]
    const loaded = loadRaw(rows)
    expect(loaded).toStrictEqual(rows)
    expect((await roundTrip(loaded)).disk).toStrictEqual(rows)
  })

  it("a file with the new fields has the 2 fields that an old build requires", async () => {
    const { disk } = await roundTrip([row("typed", { source: "user", held: true })])
    // An old build reads known keys of each array row and ignores the others.
    expect(disk).toMatchObject([{ text: "typed", commitLines: [] }])
  })
})

describe("queueItemSource", () => {
  it("gives inject for a loaded row with an inject label or a schedule and no source", () => {
    const rows = loadRaw([row("peer", { injectSource: "intercom" }), row("tick", { schedule })])
    expect(rows.map(queueItemSource)).toEqual(["inject", "inject"])
  })

  it("gives user for a loaded row with none of the 3 fields", () => {
    expect(loadRaw([row("plain")]).map(queueItemSource)).toEqual(["user"])
  })

  it("gives the saved source when the row has one", () => {
    expect(loadRaw([row("x", { source: "expand" })]).map(queueItemSource)).toEqual(["expand"])
  })
})
