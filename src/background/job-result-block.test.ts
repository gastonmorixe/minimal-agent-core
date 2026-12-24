import { describe, expect, test } from "bun:test"

import { NO_SIDEBAND } from "../sideband/api.ts"
import { createSidebandRegistry } from "../sideband/registry.ts"
import { fixtureSideband, sidebandFixturePresent } from "../test-utils/sideband-fixture.ts"

import {
  isJobResultBlock,
  JOB_RESULT_KIND,
  JOB_RESULT_SIDEBAND_KIND,
  jobResultBody,
  renderJobResultBlock,
} from "./job-result-block.ts"

const INPUT = {
  jobId: "j8",
  callId: "toolu_02",
  tool: "Bash",
  status: "failed" as const,
  durationMs: 93012,
  exitCode: 1,
  text: "2 suites failed",
  partial: true,
}

describe("job-result block", () => {
  test("body: exit code, text, pointer when partial", () => {
    expect(jobResultBody(INPUT)).toBe("Exit code: 1.\n2 suites failed\nFull output: JobOutput j8")
    expect(jobResultBody({ ...INPUT, exitCode: undefined, partial: false, text: "" })).toBe(
      "(no output)",
    )
    expect(jobResultBody({ ...INPUT, partial: false, note: "lost" })).toBe(
      "Exit code: 1.\n2 suites failed\nNote: lost",
    )
  })

  test("no codec: a plain header, the body, and the mark", () => {
    const b = renderJobResultBlock(NO_SIDEBAND, INPUT)
    expect(b.sideband).toEqual({ kind: JOB_RESULT_KIND })
    expect(b.text.startsWith("Background job j8 (Bash) for call toolu_02 ended: failed")).toBe(true)
    expect(b.text).toContain("Full output: JobOutput j8")
    expect(isJobResultBlock(b)).toBe(true)
    expect(isJobResultBlock({ type: "text" })).toBe(false)
  })

  test("no call id: no call attribute in the plain header", () => {
    const b = renderJobResultBlock(NO_SIDEBAND, { ...INPUT, callId: undefined })
    expect(b.text).not.toContain("toolu_02")
  })

  test("the kind declaration passes the registry rules and is not inline", () => {
    const r = createSidebandRegistry()
    r.register({ ...JOB_RESULT_SIDEBAND_KIND, owner: "" }, "ma-jobs")
    expect(r.kind(JOB_RESULT_KIND)?.placement).not.toBe("inline")
  })

  test.skipIf(!sidebandFixturePresent())("with the codec: the tagged block", () => {
    const sb = fixtureSideband({
      siblingKinds: false,
      extraKinds: [[{ ...JOB_RESULT_SIDEBAND_KIND, owner: "" }, "ma-jobs"]],
    })
    const b = renderJobResultBlock(sb, INPUT)
    expect(b.text).toStartWith(
      '<ma::agent::job-result job="j8" call="toolu_02" tool="Bash" status="failed" ms="93012">',
    )
    expect(b.text).toContain("Full output: JobOutput j8")
    expect(b.text.trimEnd()).toEndWith("</ma::agent::job-result>")
  })
})
