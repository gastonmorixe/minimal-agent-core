/**
 * Zero ratchets (spec S44). Every shrink-only baseline in core is empty, or
 * holds only a named exception with a reason. A new exception needs a lead
 * decision: add it here and in its own baseline, with the reason.
 *
 * Empty:
 * - core-to-host imports (`core-host-import-scan.ts`): no site.
 * - core-to-plugin imports (`core-plugin-import-scan.ts`): no site.
 * - direct writes (`direct-write-scan.ts`): no site.
 * - global `diag.*` call sites (`diag-call-sites.ts`): no entry.
 * - SDK port boundary violations (`sdk-port-boundaries-scan.ts`): none.
 * - public closure (`public-closure-scan.ts`): no host folder, and no stdio.
 * - provider tokens (`provider-baseline.ts`): no legacy file (decision 39
 *   moved the plan OAuth client into its provider plugin).
 *
 * Named exceptions:
 * - public closure: `plugin-api/src/utils/term-width.ts`, `ansi: 1`. The
 *   one ESC literal is the SGR reset that closes a style the input opened
 *   (decision 18 keeps term-width in core).
 *
 * Not baselines (they do not need to reach zero):
 * - the timer inventory (S43): S44 says it does not need to be empty.
 * - the SDK type-only import count (`sdk-port-boundaries.test.ts`): it
 *   counts legal type edges inside the SDK, not violations.
 * - `CLOSURE_FORBIDDEN_FOLDERS` (decision 25): a guard, not a baseline.
 *
 * @module architecture/zero-baselines.test
 */

import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import {
  DEFAULT_EXEMPT as CORE_HOST_EXEMPT,
  DEFAULT_HOST_ROOTS,
  scanCoreHostImports,
} from "./core-host-import-scan.ts"
import {
  DEFAULT_EXEMPT as CORE_PLUGIN_EXEMPT,
  DEFAULT_PLUGIN_ROOTS,
  scanCorePluginImports,
} from "./core-plugin-import-scan.ts"
import { DIAG_CALL_SITE_INVENTORY, scanDiagCallSites } from "./diag-call-sites.ts"
import { directWriteScope, scanDirectWrites } from "./direct-write-scan.ts"
import { LEGACY_PROVIDER_TOKEN_BASELINE } from "./provider-baseline.ts"
import {
  CLOSURE_FORBIDDEN_FOLDERS,
  PUBLIC_CLOSURE_BASELINE,
  walkPublicClosure,
} from "./public-closure-scan.ts"
import { formatSdkViolations, scanSdkPortBoundaries } from "./sdk-port-boundaries-scan.ts"

const REPO_ROOT = join(import.meta.dirname, "..", "..")
const SRC_ROOT = join(REPO_ROOT, "src")

/**
 * The limit for a test that scans all core source files. Each such test
 * starts one Node child process that reads every file with the TypeScript
 * AST API. Measured: 2.0 to 2.4 s on a quiet Raspberry Pi 5 (core 9b53a3c4),
 * and the time grows with the load. The limit is about 8 times that time.
 */
const WHOLE_CORE_SCAN_TIMEOUT_MS = 20_000

describe("zero baselines (S44)", () => {
  it("core imports no host folder", () => {
    expect(scanCoreHostImports(SRC_ROOT, DEFAULT_HOST_ROOTS, CORE_HOST_EXEMPT)).toEqual([])
  })

  it("core imports no plugin folder", () => {
    expect(scanCorePluginImports(SRC_ROOT, DEFAULT_PLUGIN_ROOTS, CORE_PLUGIN_EXEMPT)).toEqual([])
  })

  it(
    "no engine file writes directly",
    () => {
      expect(scanDirectWrites(REPO_ROOT, directWriteScope(REPO_ROOT))).toEqual([])
    },
    WHOLE_CORE_SCAN_TIMEOUT_MS,
  )

  it("the diag call-site inventory is empty and the scan agrees", () => {
    expect([...DIAG_CALL_SITE_INVENTORY]).toEqual([])
    expect([...scanDiagCallSites(REPO_ROOT)]).toEqual([])
  })

  it("the SDK has no port boundary violation", () => {
    expect(formatSdkViolations(scanSdkPortBoundaries("src/sdk"))).toEqual([])
  })

  it("the public closure baseline holds only the named exceptions", () => {
    expect([...PUBLIC_CLOSURE_BASELINE.keys()]).toEqual(["plugin-api/src/utils/term-width.ts"])
    const entry = PUBLIC_CLOSURE_BASELINE.get("plugin-api/src/utils/term-width.ts")
    expect(entry?.cliFile).toBe(false)
    expect(entry?.stdio).toBe(0)
    expect(entry?.ansi).toBe(1)
    expect(entry?.reason).toContain("S44 exception")
  })

  it(
    "the public closure reaches no stdio and no host folder",
    () => {
      const closure = walkPublicClosure(REPO_ROOT)
      const bad = [...closure.findings].filter(([, f]) => f.cliFile || f.stdio > 0)
      expect(bad).toEqual([])
      for (const file of closure.reached) {
        expect(CLOSURE_FORBIDDEN_FOLDERS.some((folder) => file.startsWith(folder))).toBe(false)
      }
    },
    WHOLE_CORE_SCAN_TIMEOUT_MS,
  )

  it("the provider token baseline is empty (decision 39)", () => {
    expect([...LEGACY_PROVIDER_TOKEN_BASELINE]).toEqual([])
  })

  it("CLOSURE_FORBIDDEN_FOLDERS stays as a guard (decision 25)", () => {
    expect(CLOSURE_FORBIDDEN_FOLDERS.length).toBeGreaterThan(0)
  })
})
