import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import type {
  ManifestBackgroundPolicy,
  UserBackgroundConfig,
} from "../../plugin-api/src/types/background-policy.ts"
import { createDiagnosticBus, type LogEvent, Severity } from "../bus/diagnostic-bus.ts"
import {
  parseUserBackgroundConfig,
  REMOVED_USER_BACKGROUND_KEYS,
} from "../config/background-config.ts"
import { loadUserConfig } from "../config/config.ts"
import { createDiagnosticsHub } from "../diagnostics/hub.ts"
import { MAX_TOOL_OUTPUT_BYTES } from "../tools/truncation-parts.ts"

import * as limits from "./background-limits.ts"
import {
  AUTO_PROMOTE_MAX_MS,
  AUTO_PROMOTE_MIN_MS,
  COMPLETION_BYTES_PER_JOB_MAX,
  COMPLETION_BYTES_PER_MESSAGE_DEFAULT,
  COMPLETION_BYTES_PER_MESSAGE_MAX,
  COMPLETION_BYTES_PER_MESSAGE_MIN,
  COMPLETION_CONTEXT_SHARE_DEFAULT,
  COMPLETION_CONTEXT_SHARE_MAX,
  COMPLETION_CONTEXT_SHARE_MIN,
  FITTED_RESULT_FLOOR_BYTES,
} from "./background-limits.ts"
import { resolveBackgroundBudget, resolveBackgroundPolicy, userToolPolicyFor } from "./policy.ts"

const promotable: ManifestBackgroundPolicy = { promotable: true }

function user(raw: unknown): UserBackgroundConfig | undefined {
  return parseUserBackgroundConfig(raw, () => {})
}

describe("background limits: core constants (6.4)", () => {
  test("the values match the defaults table", () => {
    expect(AUTO_PROMOTE_MIN_MS).toBe(30_000)
    expect(AUTO_PROMOTE_MAX_MS).toBe(540_000)
    expect(COMPLETION_BYTES_PER_MESSAGE_DEFAULT).toBe(128_000)
    expect(COMPLETION_BYTES_PER_MESSAGE_MIN).toBe(64_000)
    expect(COMPLETION_BYTES_PER_MESSAGE_MAX).toBe(256_000)
    expect(FITTED_RESULT_FLOOR_BYTES).toBe(2_048)
    expect(COMPLETION_CONTEXT_SHARE_DEFAULT).toBe(0.25)
    expect(COMPLETION_CONTEXT_SHARE_MIN).toBe(0.05)
    expect(COMPLETION_CONTEXT_SHARE_MAX).toBe(0.5)
  })

  test("the per-job completion cap is the core tool-output clamp", () => {
    expect(COMPLETION_BYTES_PER_JOB_MAX).toBe(MAX_TOOL_OUTPUT_BYTES)
  })

  test("no count, lifetime, idle-run or pending-results cap exists", () => {
    const names = Object.keys(limits).join(" ")
    expect(names).not.toMatch(/JOBS|CONCURRENT|LIFETIME|IDLE|PENDING|RETAIN|TIMEOUT|RUNS/i)
  })
})

describe("resolveBackgroundPolicy: defaults", () => {
  test("no manifest policy gives the built-in default", () => {
    expect(resolveBackgroundPolicy("Write", undefined, undefined)).toEqual({
      promotable: false,
      autoPromoteAfterMs: null,
      allowModelRequest: false,
      manifest: undefined,
    })
  })

  test("a bare promotable policy has the timer off and no model request", () => {
    expect(resolveBackgroundPolicy("Grep", promotable, undefined)).toEqual({
      promotable: true,
      autoPromoteAfterMs: null,
      allowModelRequest: false,
      manifest: promotable,
    })
  })

  test("the manifest object goes through unchanged for the job service", () => {
    const manifest: ManifestBackgroundPolicy = { promotable: true, jobTimeoutMs: "infinite" }
    expect(resolveBackgroundPolicy("Bash", manifest, undefined).manifest).toBe(manifest)
  })
})

describe("resolveBackgroundPolicy: precedence user > manifest > default", () => {
  const manifest: ManifestBackgroundPolicy = {
    promotable: true,
    autoPromoteAfterMs: 120_000,
    allowModelRequest: true,
  }

  test("the manifest values apply when the user sets nothing", () => {
    const p = resolveBackgroundPolicy("Bash", manifest, user({}))
    expect(p.autoPromoteAfterMs).toBe(120_000)
    expect(p.allowModelRequest).toBe(true)
  })

  test("a user value wins over the manifest value", () => {
    const cfg = user({ tools: { Bash: { autoPromoteAfterMs: 60_000, allowModelRequest: false } } })
    const p = resolveBackgroundPolicy("Bash", manifest, cfg)
    expect(p.autoPromoteAfterMs).toBe(60_000)
    expect(p.allowModelRequest).toBe(false)
  })

  test("a user null turns the manifest timer off", () => {
    const cfg = user({ tools: { Bash: { autoPromoteAfterMs: null } } })
    expect(resolveBackgroundPolicy("Bash", manifest, cfg).autoPromoteAfterMs).toBeNull()
  })

  test("the user sets a timer that the manifest did not set", () => {
    const cfg = user({ tools: { Grep: { autoPromoteAfterMs: 45_000 } } })
    expect(resolveBackgroundPolicy("Grep", promotable, cfg).autoPromoteAfterMs).toBe(45_000)
  })

  test("the user turns promotable off, which also clears the timer and model request", () => {
    const cfg = user({ tools: { Bash: { promotable: false } } })
    expect(resolveBackgroundPolicy("Bash", manifest, cfg)).toEqual({
      promotable: false,
      autoPromoteAfterMs: null,
      allowModelRequest: false,
      manifest,
    })
  })

  test("global autoPromote false turns every timer off", () => {
    const cfg = user({ autoPromote: false, tools: { Bash: { autoPromoteAfterMs: 60_000 } } })
    const p = resolveBackgroundPolicy("Bash", manifest, cfg)
    expect(p.autoPromoteAfterMs).toBeNull()
    expect(p.promotable).toBe(true)
  })

  test("global autoPromote true sets no delay by itself", () => {
    expect(resolveBackgroundPolicy("Grep", promotable, user({ autoPromote: true }))).toMatchObject({
      autoPromoteAfterMs: null,
    })
  })

  test("a user entry of another tool has no effect", () => {
    const cfg = user({ tools: { Read: { autoPromoteAfterMs: 60_000 } } })
    expect(resolveBackgroundPolicy("Grep", promotable, cfg).autoPromoteAfterMs).toBeNull()
  })
})

describe("resolveBackgroundPolicy: the user turns flags on only with a manifest policy", () => {
  const cfg = user({ tools: { Grep: { promotable: true, allowModelRequest: true } } })

  test("no manifest policy: the user cannot turn promotable or model request on", () => {
    expect(resolveBackgroundPolicy("Grep", undefined, cfg)).toEqual({
      promotable: false,
      autoPromoteAfterMs: null,
      allowModelRequest: false,
      manifest: undefined,
    })
  })

  test("a manifest policy object with promotable false: the user can turn it on", () => {
    const p = resolveBackgroundPolicy("Grep", { promotable: false }, cfg)
    expect(p.promotable).toBe(true)
    expect(p.allowModelRequest).toBe(true)
  })
})

describe("resolveBackgroundPolicy: alias keys", () => {
  test("an alias key applies to the canonical tool", () => {
    const cfg = user({ tools: { BackgroundRun: { autoPromoteAfterMs: 90_000 } } })
    const p = resolveBackgroundPolicy("Bash", promotable, cfg, { aliases: ["BackgroundRun"] })
    expect(p.autoPromoteAfterMs).toBe(90_000)
  })

  test("the canonical key wins over an alias key, field by field", () => {
    const cfg = user({
      tools: {
        Bash: { autoPromoteAfterMs: 60_000 },
        BackgroundRun: { autoPromoteAfterMs: 90_000, allowModelRequest: false },
      },
    })
    const merged = userToolPolicyFor("Bash", ["BackgroundRun"], cfg?.tools)
    expect(merged).toEqual({ autoPromoteAfterMs: 60_000, allowModelRequest: false })
  })

  test("without the alias list an alias key has no effect", () => {
    const cfg = user({ tools: { BackgroundRun: { autoPromoteAfterMs: 90_000 } } })
    expect(resolveBackgroundPolicy("Bash", promotable, cfg).autoPromoteAfterMs).toBeNull()
  })
})

describe("resolveBackgroundPolicy: floors and caps", () => {
  test.each([
    [1, AUTO_PROMOTE_MIN_MS],
    [29_999, AUTO_PROMOTE_MIN_MS],
    [30_000, 30_000],
    [540_000, 540_000],
    [10_000_000, AUTO_PROMOTE_MAX_MS],
  ])("a manifest delay %p resolves to %p", (delay, expected) => {
    const p = resolveBackgroundPolicy("Grep", { promotable: true, autoPromoteAfterMs: delay }, {})
    expect(p.autoPromoteAfterMs).toBe(expected)
  })

  test("a user delay below the floor is clamped (core caps win over the user)", () => {
    const tools = { Grep: { autoPromoteAfterMs: 5 } }
    expect(resolveBackgroundPolicy("Grep", promotable, { tools }).autoPromoteAfterMs).toBe(
      AUTO_PROMOTE_MIN_MS,
    )
  })

  test("a not-promotable tool never arms the timer", () => {
    const p = resolveBackgroundPolicy("Grep", { promotable: false, autoPromoteAfterMs: 60_000 }, {})
    expect(p.autoPromoteAfterMs).toBeNull()
  })
})

describe("resolveBackgroundBudget", () => {
  test("no user value gives the core defaults", () => {
    expect(resolveBackgroundBudget(undefined)).toEqual({
      maxCompletionBytesPerMessage: 128_000,
      completionContextShare: 0.25,
    })
  })

  test("a user value in range wins", () => {
    expect(
      resolveBackgroundBudget({
        maxCompletionBytesPerMessage: 200_000,
        completionContextShare: 0.4,
      }),
    ).toEqual({ maxCompletionBytesPerMessage: 200_000, completionContextShare: 0.4 })
  })

  test("a user value out of range is clamped to the core caps", () => {
    expect(
      resolveBackgroundBudget({ maxCompletionBytesPerMessage: 1, completionContextShare: 0.9 }),
    ).toEqual({ maxCompletionBytesPerMessage: 64_000, completionContextShare: 0.5 })
    expect(
      resolveBackgroundBudget({
        maxCompletionBytesPerMessage: 10_000_000,
        completionContextShare: 0,
      }),
    ).toEqual({ maxCompletionBytesPerMessage: 256_000, completionContextShare: 0.05 })
  })
})

describe("parseUserBackgroundConfig", () => {
  function parse(raw: unknown) {
    const warns: string[] = []
    return { cfg: parseUserBackgroundConfig(raw, (m) => warns.push(m)), warns }
  }

  test("absent gives undefined with no warning", () => {
    expect(parse(undefined)).toEqual({ cfg: undefined, warns: [] })
  })

  test("a full block parses", () => {
    const raw = {
      autoPromote: true,
      tools: { Grep: { autoPromoteAfterMs: 60_000 }, Bash: { allowModelRequest: false } },
      maxCompletionBytesPerMessage: 128_000,
      completionContextShare: 0.25,
    }
    expect(parse(raw)).toEqual({ cfg: raw, warns: [] })
  })

  test("a value that is not an object is dropped with a warning", () => {
    const { cfg, warns } = parse("on")
    expect(cfg).toBeUndefined()
    expect(warns).toHaveLength(1)
  })

  test("bad types are dropped with a warning each, good values stay", () => {
    const { cfg, warns } = parse({
      autoPromote: "yes",
      tools: { Grep: { promotable: 1, autoPromoteAfterMs: "1m", allowModelRequest: true }, X: 3 },
    })
    expect(cfg).toEqual({ tools: { Grep: { allowModelRequest: true } } })
    expect(warns).toHaveLength(4)
  })

  test("out-of-range numbers are clamped with a warning", () => {
    const { cfg, warns } = parse({
      tools: { Grep: { autoPromoteAfterMs: 1_000 } },
      maxCompletionBytesPerMessage: 1_000_000,
      completionContextShare: 0.01,
    })
    expect(cfg).toEqual({
      tools: { Grep: { autoPromoteAfterMs: AUTO_PROMOTE_MIN_MS } },
      maxCompletionBytesPerMessage: COMPLETION_BYTES_PER_MESSAGE_MAX,
      completionContextShare: COMPLETION_CONTEXT_SHARE_MIN,
    })
    expect(warns).toHaveLength(3)
    expect(warns.every((w) => w.includes("clamped"))).toBe(true)
  })

  test.each([...REMOVED_USER_BACKGROUND_KEYS])(
    "removed cap %s is ignored with a warning, at the top and per tool",
    (key) => {
      const { cfg, warns } = parse({ [key]: 16, tools: { Bash: { [key]: 4 } } })
      expect(cfg).toBeUndefined()
      expect(warns).toEqual([
        `background.${key} was removed (background jobs have no count or time cap), ignored`,
        `background.tools.Bash.${key} was removed (background jobs have no count or time cap), ignored`,
      ])
    },
  )

  test("an unknown key is ignored with a warning", () => {
    const { cfg, warns } = parse({ autoPromote: false, colour: "red" })
    expect(cfg).toEqual({ autoPromote: false })
    expect(warns).toEqual(["background.colour is not a known key, ignored"])
  })
})

describe("loadUserConfig reads the background block", () => {
  test("the block parses, and a removed cap gives a config.background warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-cfg-"))
    const path = join(dir, "config.json")
    writeFileSync(
      path,
      JSON.stringify({
        background: { tools: { Grep: { autoPromoteAfterMs: 60_000 } }, maxConcurrentJobs: 16 },
      }),
    )
    const prev = process.env.MINIMAL_AGENT_CONFIG
    process.env.MINIMAL_AGENT_CONFIG = path
    try {
      const bus = createDiagnosticBus()
      const seen: LogEvent[] = []
      bus.on("*", (e) => seen.push(e))
      const cfg = loadUserConfig(createDiagnosticsHub({ bus }).diagnostics)
      expect(cfg.background).toEqual({ tools: { Grep: { autoPromoteAfterMs: 60_000 } } })
      const warns = seen.filter((e) => e.source === "config.background")
      expect(warns).toHaveLength(1)
      expect(warns[0]?.severity).toBe(Severity.Warning)
      expect(warns[0]?.message).toContain("background.maxConcurrentJobs was removed")
    } finally {
      if (prev === undefined) delete process.env.MINIMAL_AGENT_CONFIG
      else process.env.MINIMAL_AGENT_CONFIG = prev
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
