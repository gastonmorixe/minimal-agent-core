import { describe, expect, it } from "bun:test"

import { REPEAT_HINT_AT, REPEAT_RUN_CAP, REPEAT_STOP_AT, RepeatBreaker } from "./repeat-breaker.ts"

describe("RepeatBreaker (D3)", () => {
  it("has the D3 limits", () => {
    expect(REPEAT_HINT_AT).toBe(2)
    expect(REPEAT_STOP_AT).toBe(4)
    expect(REPEAT_RUN_CAP).toBe(8)
  })

  it("counts the same failure and trips at the 4th", () => {
    const b = new RepeatBreaker()
    const counts = [1, 2, 3, 4].map(() => b.record("Task", { id: "9z" }, "not found", false).count)
    expect(counts).toEqual([1, 2, 3, 4])
    expect(b.tripped()).toEqual({ tool: "Task", count: 4 })
  })

  it("uses canonical JSON: key order does not matter", () => {
    const b = new RepeatBreaker()
    b.record("Task", { a: 1, b: { c: 2, d: 3 } }, "e", false)
    expect(b.record("Task", { b: { d: 3, c: 2 }, a: 1 }, "e", false).count).toBe(2)
  })

  it("keeps different inputs, tools and error classes apart", () => {
    const b = new RepeatBreaker()
    b.record("Task", { id: "9z" }, "e", false)
    expect(b.record("Task", { id: "8z" }, "e", false).count).toBe(1)
    expect(b.record("Read", { id: "9z" }, "e", false).count).toBe(1)
    expect(b.record("Task", { id: "9z" }, "other", false).count).toBe(1)
    expect(b.tripped()).toBeNull()
  })

  it("resets the counts of a tool on a success of that tool only", () => {
    const b = new RepeatBreaker()
    b.record("Task", { id: "9z" }, "e", false)
    b.record("Task", { id: "9z" }, "e", false)
    b.record("Read", { p: 1 }, "e", false)
    expect(b.record("Task", { id: "1a" }, "", true).count).toBe(0)
    expect(b.record("Task", { id: "9z" }, "e", false).count).toBe(1)
    expect(b.record("Read", { p: 1 }, "e", false).count).toBe(2)
  })

  it("reset() clears the counts and the trip", () => {
    const b = new RepeatBreaker()
    for (let i = 0; i < REPEAT_STOP_AT; i++) b.record("Task", {}, "e", false)
    expect(b.tripped()).not.toBeNull()
    b.reset()
    expect(b.tripped()).toBeNull()
    expect(b.record("Task", {}, "e", false).count).toBe(1)
  })
})

describe("RepeatBreaker: key and reset rules (review fix)", () => {
  it("keys on the full error body: bodies with one 256-char prefix count apart", () => {
    const b = new RepeatBreaker()
    const head = "x".repeat(256)
    b.record("Bash", { command: "bun test" }, `${head} fail A`, false)
    expect(b.record("Bash", { command: "bun test" }, `${head} fail B`, false).count).toBe(1)
    expect(b.record("Bash", { command: "bun test" }, `${head} fail A`, false).count).toBe(2)
  })

  it("does not trip on the same Bash failure with a successful serial Edit after each", () => {
    const b = new RepeatBreaker()
    const counts: number[] = []
    for (let i = 0; i < REPEAT_STOP_AT; i++) {
      counts.push(b.record("Bash", { command: "bun test" }, "1 fail", false, true).count)
      b.record("Edit", { file_path: "a.ts" }, "", true, true)
    }
    expect(counts).toEqual([1, 1, 1, 1])
    expect(b.tripped()).toBeNull()
  })

  it("a success of a concurrency-safe call of another tool keeps the counts", () => {
    const b = new RepeatBreaker()
    for (let i = 0; i < REPEAT_STOP_AT; i++) {
      b.record("Task", { action: "start", id: "9z" }, "no such id", false)
      b.record("Read", { file_path: "a.ts" }, "", true, false)
    }
    expect(b.tripped()).toEqual({ tool: "Task", count: REPEAT_STOP_AT })
  })

  it("trips the Astra loop: Task start with one bad id 4 times, no other success", () => {
    const b = new RepeatBreaker()
    for (let i = 0; i < REPEAT_STOP_AT; i++) {
      b.record("Task", { action: "start", id: "9z" }, "no such id", false, true)
    }
    expect(b.tripped()).toEqual({ tool: "Task", count: REPEAT_STOP_AT })
  })

  it("trips at the 8th failure of one key in a run, with a success after each", () => {
    const b = new RepeatBreaker()
    const hints: number[] = []
    for (let i = 1; i <= REPEAT_RUN_CAP; i++) {
      hints.push(b.record("Task", { action: "start", id: "9z" }, "no such id", false).count)
      expect(b.tripped() !== null).toBe(i >= REPEAT_RUN_CAP)
      b.record("Task", { action: "list" }, "", true)
    }
    // The success clears the in-a-row count: each failure counts 1 again.
    expect(hints).toEqual(Array(REPEAT_RUN_CAP).fill(1))
  })

  it("trips at the 8th failure in a run also with a serial success after each", () => {
    const b = new RepeatBreaker()
    for (let i = 1; i < REPEAT_RUN_CAP; i++) {
      b.record("Bash", { command: "bun test" }, "1 fail", false, true)
      b.record("Edit", { file_path: "a.ts" }, "", true, true)
    }
    expect(b.tripped()).toBeNull()
    b.record("Bash", { command: "bun test" }, "1 fail", false, true)
    expect(b.tripped()).toEqual({ tool: "Bash", count: REPEAT_RUN_CAP })
  })

  it("a success does not clear the trip of the run limit, reset() does", () => {
    for (const [tool, serial] of [
      ["Task", false],
      ["Task", true],
      ["Edit", true],
    ] as const) {
      const b = new RepeatBreaker()
      for (let i = 0; i < REPEAT_RUN_CAP; i++) {
        b.record("Task", { id: "9z" }, "e", false)
        b.record(tool, { id: "1a" }, "", true, serial)
      }
      expect(b.tripped()).toEqual({ tool: "Task", count: REPEAT_RUN_CAP })
      // The count of equal failures in a row starts again, as before.
      expect(b.record("Task", { id: "9z" }, "e", false).count).toBe(1)
      b.reset()
      expect(b.tripped()).toBeNull()
      b.record("Task", { id: "9z" }, "e", false)
      expect(b.tripped()).toBeNull()
    }
  })

  it("reset() clears the run counts too", () => {
    const b = new RepeatBreaker()
    for (let i = 1; i < REPEAT_RUN_CAP; i++) {
      b.record("Task", { id: "9z" }, "e", false)
      b.record("Task", { id: "1a" }, "", true)
    }
    b.reset()
    b.record("Task", { id: "9z" }, "e", false)
    expect(b.tripped()).toBeNull()
  })

  it("a serial success clears a trip of another tool", () => {
    const b = new RepeatBreaker()
    for (let i = 0; i < REPEAT_STOP_AT; i++) b.record("Task", { id: "9z" }, "e", false)
    expect(b.tripped()).not.toBeNull()
    b.record("Write", { file_path: "a.ts" }, "", true, true)
    expect(b.tripped()).toBeNull()
    expect(b.record("Task", { id: "9z" }, "e", false).count).toBe(1)
  })
})
