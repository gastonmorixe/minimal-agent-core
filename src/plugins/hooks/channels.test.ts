import { describe, expect, test } from "bun:test"

import type {
  BackgroundDidChangePayload,
  WaitDidChangePayload,
  WaitKind,
  WorkDidChangePayload,
} from "@minimal-agent/core/plugin-api/types/plugin"

import {
  CHANNEL_BY_NAME,
  CHANNELS,
  type HistoryDidRewindPayload,
  hasPermission,
  permissionMatches,
} from "./channels.ts"

describe("channels registry", () => {
  test("no duplicate names", () => {
    const seen = new Set<string>()
    for (const c of CHANNELS) {
      expect(seen.has(c.name)).toBe(false)
      seen.add(c.name)
    }
  })

  test("every channel has a valid shape", () => {
    const valid = new Set(["broadcast-sync", "broadcast-async", "chain", "stream"])
    for (const c of CHANNELS) expect(valid.has(c.shape)).toBe(true)
  })

  test("every channel has a permission string of form hooks:NAME", () => {
    for (const c of CHANNELS) {
      expect(c.permission.startsWith("hooks:")).toBe(true)
    }
  })

  test("registers schedule delivery and cancellation as async broadcasts", () => {
    const inject: import("@minimal-agent/core/plugin-api/types/plugin").PromptInjectPayload = {
      text: "tick",
      sessionId: "session",
      schedule: { id: "a", instanceKey: "key", delivery: "latest", triggeredAt: 42 },
    }
    const cancel: import("@minimal-agent/core/plugin-api/types/plugin").ScheduleCancelPayload = {
      sessionId: "session",
      id: "a",
      instanceKey: "key",
    }
    expect({ ...inject.schedule, sessionId: inject.sessionId }).toMatchObject(cancel)
    for (const name of ["prompt.inject", "schedule.cancel"]) {
      expect(CHANNEL_BY_NAME.get(name)).toMatchObject({
        shape: "broadcast-async",
        permission: `hooks:${name}`,
      })
    }
  })

  test("CHANNEL_BY_NAME mirrors the array", () => {
    expect(CHANNEL_BY_NAME.size).toBe(CHANNELS.length)
    for (const c of CHANNELS) expect(CHANNEL_BY_NAME.get(c.name)).toBe(c)
  })

  test("sub-agent lifecycle channels are registered with the right shapes", () => {
    const willSpawn = CHANNEL_BY_NAME.get("subagent.willSpawn")
    expect(willSpawn?.shape).toBe("chain") // guardrail veto/rewrite seam
    expect(willSpawn?.permission).toBe("hooks:subagent.willSpawn")
    for (const name of ["subagent.didSpawn", "subagent.didReport", "subagent.didExit"]) {
      const c = CHANNEL_BY_NAME.get(name)
      expect(c?.shape).toBe("broadcast-async")
      expect(c?.permission).toBe(`hooks:${name}`)
    }
    // A `hooks:subagent.*` wildcard grant should cover every subagent channel.
    for (const c of CHANNELS) {
      if (c.name.startsWith("subagent.")) {
        expect(hasPermission(["hooks:subagent.*"], c.permission)).toBe(true)
      }
    }
  })

  test("editor.submitted (typed input) is separate from prompt.submitted (queue)", () => {
    for (const name of ["editor.submitted", "prompt.submitted"]) {
      const c = CHANNEL_BY_NAME.get(name)
      expect(c?.shape).toBe("broadcast-async")
      expect(c?.permission).toBe(`hooks:${name}`)
    }
    // A `prompt.*` grant must not give access to typed editor input.
    expect(hasPermission(["hooks:prompt.*"], "hooks:editor.submitted")).toBe(false)
  })

  test("turn.willStop and session.willStart are chain channels", () => {
    for (const name of ["turn.willStop", "session.willStart"]) {
      const c = CHANNEL_BY_NAME.get(name)
      expect(c?.shape).toBe("chain")
      expect(c?.permission).toBe(`hooks:${name}`)
    }
    expect(hasPermission(["hooks:turn.*"], "hooks:turn.willStop")).toBe(true)
    expect(hasPermission(["hooks:session.*"], "hooks:session.willStart")).toBe(true)
  })

  test("history.didRewind is an async broadcast with its own permission", () => {
    const payload: HistoryDidRewindPayload = {
      sid: "s1",
      kind: "undo",
      cutTs: "2027-01-01T00:00:00.000Z",
      removedChatId: "s1-backup-01",
      removedToolUseIds: [],
      restoredToolUseIds: ["t1"],
    }
    expect(payload.targetUserId).toBeUndefined()
    const c = CHANNEL_BY_NAME.get("history.didRewind")
    expect(c?.shape).toBe("broadcast-async")
    expect(c?.permission).toBe("hooks:history.didRewind")
    expect(hasPermission(["hooks:history.edit.expanded"], "hooks:history.didRewind")).toBe(false)
  })

  test.each(["work.didChange", "wait.didChange", "background.didChange"])(
    "%s is an observe-only channel with its own permission",
    (name) => {
      const c = CHANNEL_BY_NAME.get(name)
      expect(c?.shape).toBe("broadcast-async") // a listener cannot veto or rewrite
      expect(c?.permission).toBe(`hooks:${name}`)
    },
  )
})

// The typecheck is the real gate here: a changed field or type fails `tsc`.
describe("activity payload contract", () => {
  test("the three payloads have the documented fields", () => {
    const work: WorkDidChangePayload = { sid: null, state: "active", workId: 1 }
    const wait: WaitDidChangePayload = {
      sid: "s1",
      waitId: "w1",
      kind: "question",
      state: "open",
    }
    const background: BackgroundDidChangePayload = { sid: "s1", source: "sub-agents", waking: 2 }
    expect(Object.keys(work)).toEqual(["sid", "state", "workId"])
    expect(Object.keys(wait)).toEqual(["sid", "waitId", "kind", "state"])
    expect(Object.keys(background)).toEqual(["sid", "source", "waking"])
  })

  test("WaitKind accepts a kind that a consumer does not know", () => {
    const kinds: WaitKind[] = ["question", "permission", "auth", "some-later-kind"]
    expect(kinds).toHaveLength(4)
  })
})

describe("permissionMatches", () => {
  test("exact match", () => {
    expect(permissionMatches("hooks:turn.didEnd", "hooks:turn.didEnd")).toBe(true)
    expect(permissionMatches("hooks:turn.didEnd", "hooks:turn.willStart")).toBe(false)
  })

  test("wildcard suffix", () => {
    expect(permissionMatches("hooks:turn.*", "hooks:turn.didEnd")).toBe(true)
    expect(permissionMatches("hooks:turn.*", "hooks:tool.didEnd")).toBe(false)
    expect(permissionMatches("hooks:*", "hooks:anything.here")).toBe(true)
  })

  test("hasPermission scans grant list", () => {
    const grants = ["hooks:turn.*", "hooks:tool.didInvoke"]
    expect(hasPermission(grants, "hooks:turn.didEnd")).toBe(true)
    expect(hasPermission(grants, "hooks:tool.didInvoke")).toBe(true)
    expect(hasPermission(grants, "hooks:tool.willInvoke")).toBe(false)
  })
})
