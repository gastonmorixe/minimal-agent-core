/**
 * Phase 5 (memory summary spec): `PromptSubmittedPayload.injectSource` holds
 * the raw `prompt.inject` source, and `source` stays a {@link PromptSource}.
 * A type contract: `bun run typecheck` fails when the field is absent.
 */

import { describe, expect, it } from "bun:test"

import type { PromptSource, PromptSubmittedPayload } from "./plugin.ts"

describe("PromptSubmittedPayload.injectSource", () => {
  it("carries the raw inject source next to source 'inject'", () => {
    const payload: PromptSubmittedPayload = {
      text: "t",
      cwd: "/w",
      sid: null,
      exit: "submitted",
      queuePos: 0,
      source: "inject",
      injectSource: "memory-summary",
    }
    const source: PromptSource | undefined = payload.source
    expect(source).toBe("inject")
    expect(payload.injectSource).toBe("memory-summary")
  })
})
