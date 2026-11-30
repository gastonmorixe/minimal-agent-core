import { describe, expect, test } from "bun:test"

import type { ManifestBackgroundPolicy } from "../../plugin-api/src/types/background-policy.ts"
import type { ManifestTrigger } from "../../plugin-api/src/types/plugin.ts"
import { AUTO_PROMOTE_MAX_MS, AUTO_PROMOTE_MIN_MS } from "../background/background-limits.ts"
import { resolveBackgroundPolicy } from "../background/policy.ts"
import { parseUserBackgroundConfig } from "../config/background-config.ts"

import { parseManifest } from "./manifest.ts"
import { MANIFEST_BACKGROUND_KEYS, REMOVED_BACKGROUND_KEYS } from "./manifest-background.ts"
import { ManifestError } from "./manifest-helpers.ts"

const base = { id: "p1", name: "P", version: "1.0.0", description: "d" }

function toolEntry(background: unknown, extra: Record<string, unknown> = {}) {
  return {
    id: "grep",
    interactive: false,
    trigger: {
      type: "tool",
      tool: {
        name: "Grep",
        description: "d",
        input_schema: { type: "object" },
        aliases: ["Search"],
        ...(background === undefined ? {} : { background }),
      },
    },
    handler: { type: "module", path: "./h.ts" },
    ...extra,
  }
}

function parse(background: unknown, extra: Record<string, unknown> = {}, warns: string[] = []) {
  return parseManifest(
    { ...base, headless: { tools: [toolEntry(background, extra)] } },
    "/x/manifest.json",
    { warn: (m) => warns.push(m) },
  )
}

function policyOf(background: unknown, warns: string[] = []): ManifestBackgroundPolicy | undefined {
  const trigger = parse(background, {}, warns).tools?.[0]?.trigger as ManifestTrigger
  if (trigger.type !== "tool") throw new Error("not a tool trigger")
  return trigger.tool.background
}

describe("manifest background: shape", () => {
  test("absent and false give no policy object", () => {
    expect(policyOf(undefined)).toBeUndefined()
    expect(policyOf(false)).toBeUndefined()
  })

  test("true is the same as { promotable: true }", () => {
    expect(policyOf(true)).toEqual({ promotable: true })
  })

  test("a full object parses and keeps the job field unchanged", () => {
    const raw = {
      promotable: true,
      autoPromoteAfterMs: 60_000,
      allowModelRequest: true,
      jobTimeoutMs: 600_000,
    }
    expect(policyOf(raw)).toEqual(raw)
  })

  test("jobTimeoutMs accepts infinite, with no ceiling", () => {
    expect(policyOf({ promotable: true, jobTimeoutMs: "infinite" })?.jobTimeoutMs).toBe("infinite")
    const big = 365 * 24 * 3_600_000
    expect(policyOf({ promotable: true, jobTimeoutMs: big })?.jobTimeoutMs).toBe(big)
  })

  test("an object with promotable false is still a policy object", () => {
    expect(policyOf({ promotable: false, jobTimeoutMs: 1_000 })).toEqual({
      promotable: false,
      jobTimeoutMs: 1_000,
    })
  })

  test("autoPromoteAfterMs null is the timer off", () => {
    expect(policyOf({ promotable: true, autoPromoteAfterMs: null })).toEqual({
      promotable: true,
      autoPromoteAfterMs: null,
    })
  })
})

describe("manifest background: loader rules", () => {
  test("an unknown key is a ManifestError", () => {
    expect(() => parse({ promotable: true, colour: "red" })).toThrow(ManifestError)
  })

  test.each([
    ["a string", "yes"],
    ["a number", 1],
    ["an array", []],
  ])("background as %s is a ManifestError", (_label, value) => {
    expect(() => parse(value)).toThrow(ManifestError)
  })

  test.each([
    { promotable: "yes" },
    { promotable: true, allowModelRequest: 1 },
    { promotable: true, autoPromoteAfterMs: "60s" },
    { promotable: true, autoPromoteAfterMs: Number.NaN },
    { promotable: true, jobTimeoutMs: 0 },
    { promotable: true, jobTimeoutMs: -5 },
    { promotable: true, jobTimeoutMs: "forever" },
  ])("a wrong type is a ManifestError: %p", (raw) => {
    expect(() => parse(raw)).toThrow(ManifestError)
  })

  test("interactive with promotable is a ManifestError", () => {
    expect(() => parse({ promotable: true }, { interactive: true })).toThrow(
      /cannot be true for an interactive tool/,
    )
    expect(() => parse(true, { interactive: true })).toThrow(ManifestError)
  })

  test("interactive with a not-promotable policy object loads", () => {
    expect(() => parse({ promotable: false }, { interactive: true })).not.toThrow()
  })

  test("autoPromoteAfterMs without promotable is a ManifestError", () => {
    expect(() => parse({ autoPromoteAfterMs: 60_000 })).toThrow(/needs tool.background.promotable/)
    expect(() => parse({ promotable: false, autoPromoteAfterMs: 60_000 })).toThrow(ManifestError)
  })

  test("allowModelRequest without promotable is a ManifestError", () => {
    expect(() => parse({ allowModelRequest: true })).toThrow(/needs tool.background.promotable/)
  })

  test("allowModelRequest false without promotable loads", () => {
    expect(policyOf({ allowModelRequest: false })).toEqual({ allowModelRequest: false })
  })
})

describe("manifest background: clamps", () => {
  test("a delay under the floor is clamped with one load warning", () => {
    const warns: string[] = []
    const p = policyOf({ promotable: true, autoPromoteAfterMs: 1_000 }, warns)
    expect(p?.autoPromoteAfterMs).toBe(AUTO_PROMOTE_MIN_MS)
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain("tool.background.autoPromoteAfterMs 1000")
    expect(warns[0]).toContain(`clamped to ${AUTO_PROMOTE_MIN_MS}`)
  })

  test("a delay over the ceiling is clamped with one load warning", () => {
    const warns: string[] = []
    const p = policyOf({ promotable: true, autoPromoteAfterMs: 3_600_000 }, warns)
    expect(p?.autoPromoteAfterMs).toBe(AUTO_PROMOTE_MAX_MS)
    expect(warns).toHaveLength(1)
  })

  test("a delay in range gives no warning", () => {
    const warns: string[] = []
    expect(policyOf({ promotable: true, autoPromoteAfterMs: 30_000 }, warns)).toEqual({
      promotable: true,
      autoPromoteAfterMs: 30_000,
    })
    expect(warns).toEqual([])
  })
})

describe("manifest background: removed count and time caps", () => {
  test("the accepted keys hold no count or time cap", () => {
    expect([...MANIFEST_BACKGROUND_KEYS]).toEqual([
      "promotable",
      "autoPromoteAfterMs",
      "allowModelRequest",
      "jobTimeoutMs",
    ])
  })

  test.each([...REMOVED_BACKGROUND_KEYS])("removed key %s is a ManifestError", (key) => {
    expect(() => parse({ promotable: true, [key]: 1 })).toThrow(/was removed/)
  })
})

describe("manifest background with the user config", () => {
  const userOn = parseUserBackgroundConfig({ tools: { Grep: { promotable: true } } }, () => {})

  test("the user turns promotable on only with a manifest policy object", () => {
    expect(resolveBackgroundPolicy("Grep", policyOf(undefined), userOn).promotable).toBe(false)
    expect(
      resolveBackgroundPolicy("Grep", policyOf({ promotable: false }), userOn).promotable,
    ).toBe(true)
  })

  test("an alias key resolves to the canonical name", () => {
    const user = parseUserBackgroundConfig(
      { tools: { Search: { autoPromoteAfterMs: 90_000 } } },
      () => {},
    )
    const policy = resolveBackgroundPolicy("Grep", policyOf(true), user, { aliases: ["Search"] })
    expect(policy.autoPromoteAfterMs).toBe(90_000)
  })
})
