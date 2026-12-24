import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import { CORE_TOOLS, HOME, PROJECT, ROOT, toolManifest, writePackage } from "./loader.fixtures.ts"
import { PluginLoader } from "./loader.ts"
import { ManifestError, parseManifest } from "./manifest.ts"

const BASE_MANIFEST = {
  manifestVersion: 2,
  id: "timeout-check",
  name: "TimeoutCheck",
  version: "1.0.0",
  description: "Timeout check test plugin",
  headless: {
    tools: [
      {
        id: "t1",
        interactive: false,
        trigger: {
          type: "tool",
          tool: {
            name: "ping",
            description: "ping",
            input_schema: { type: "object", properties: {} },
          },
        },
        handler: { type: "module", path: "./h.ts" },
      },
    ],
  },
}

describe("PluginLoader Layer 3 lifecycle (timeoutMs, abort race, dispose, recover)", () => {
  beforeAll(() => {
    rmSync(ROOT, { recursive: true, force: true })
    mkdirSync(HOME, { recursive: true })
    mkdirSync(PROJECT, { recursive: true })
  })

  afterEach(() => {
    rmSync(join(HOME, "plugins"), { recursive: true, force: true })
  })

  afterAll(() => {
    rmSync(ROOT, { recursive: true, force: true })
  })

  it("validates ManifestHandler.timeoutMs as a positive integer", () => {
    const ok = parseManifest(
      {
        ...BASE_MANIFEST,
        headless: {
          tools: [{ ...BASE_MANIFEST.headless.tools[0], timeoutMs: 2500 }],
        },
      },
      "/m.json",
    )
    expect(ok.tools?.[0]?.timeoutMs).toBe(2500)

    for (const bad of [0, -10, 1.5, "100", Number.NaN]) {
      expect(() =>
        parseManifest(
          {
            ...BASE_MANIFEST,
            headless: {
              tools: [{ ...BASE_MANIFEST.headless.tools[0], timeoutMs: bad }],
            },
          },
          "/m.json",
        ),
      ).toThrow(ManifestError)
    }
  })

  it("interrupts an uncooperative module handler at handler.timeoutMs via Promise.race", async () => {
    const manifest = toolManifest("uncoop", "hang_ignore_abort", "./h.ts")
    const tool = manifest.headless.tools[0]
    if (tool) tool.timeoutMs = 60
    writePackage(HOME, "uncoop", manifest, {
      "h.ts": `
        export default async function handler() {
          await new Promise(() => {});
          return { kind: "tool_result", content: "never" };
        }
      `,
    })
    const loader = await PluginLoader.load({
      userDir: HOME,
      roots: { project: [join(ROOT, "nope-project")] },
      coreToolNames: CORE_TOOLS,
      timeoutMs: 30_000,
    })

    const t0 = Date.now()
    const res = await loader.dispatch(
      { type: "tool", name: "hang_ignore_abort", input: {}, tool_use_id: "t1" },
      process.cwd(),
    )
    const elapsed = Date.now() - t0

    expect(elapsed).toBeLessThan(1000)
    expect(res.kind).toBe("tool_result")
    if (res.kind === "tool_result") {
      expect(res.is_error).toBe(true)
      expect(res.infraError).toBe("timeout")
    }
    await loader.dispose()
  })

  it("PluginLoader.dispose() invokes module dispose + registered disposers idempotently and cleans hooks/bus", async () => {
    const marker = "__ma_dispose_test_calls__"
    ;(globalThis as Record<string, unknown>)[marker] = 0
    writePackage(HOME, "disp1", toolManifest("disp1", "disp_tool", "./h.ts"), {
      "h.ts": `
        export default async function () { return { kind: "tool_result", content: "ok" }; }
        export async function dispose() { globalThis.${marker} = (globalThis.${marker} || 0) + 1; }
      `,
    })
    const loader = await PluginLoader.load({
      userDir: HOME,
      roots: { project: [join(ROOT, "nope-project")] },
      coreToolNames: CORE_TOOLS,
    })

    let extraCalls = 0
    loader.registerDisposer(() => {
      extraCalls++
    })
    loader.registerDisposer(() => {
      throw new Error("boom")
    })

    let busEvents = 0
    loader.bus().on("test.ev", () => {
      busEvents++
    })

    await loader.dispose({ graceMs: 200 })
    await loader.dispose({ graceMs: 200 }) // idempotent

    expect((globalThis as Record<string, unknown>)[marker]).toBe(1)
    expect(extraCalls).toBe(1)
    loader.bus().emit("test.ev", {})
    expect(busEvents).toBe(0)
    delete (globalThis as Record<string, unknown>)[marker]
  })

  it("tool-layer recover() repairs once on infraError and never infinite-loops", async () => {
    writePackage(HOME, "rec1", toolManifest("rec1", "flaky_tool", "./h.ts"), {
      "h.ts": `
        let healthy = false;
        export default async function (ctx) {
          if (ctx.trigger.input.alwaysFail) {
            return { kind: "tool_result", content: "still down", is_error: true, infraError: "capture_timeout" };
          }
          if (!healthy) {
            return { kind: "tool_result", content: "wedged", is_error: true, infraError: "capture_timeout" };
          }
          return { kind: "tool_result", content: "recovered-ok" };
        }
        export async function recover(rctx) {
          globalThis.__ma_rec_calls__ = (globalThis.__ma_rec_calls__ || 0) + 1;
          healthy = true;
          return { recovered: true, detail: "restarted:" + rctx.infraError };
        }
      `,
    })
    ;(globalThis as Record<string, unknown>).__ma_rec_calls__ = 0
    const loader = await PluginLoader.load({
      userDir: HOME,
      roots: { project: [join(ROOT, "nope-project")] },
      coreToolNames: CORE_TOOLS,
    })

    const ok = await loader.dispatch(
      { type: "tool", name: "flaky_tool", input: {}, tool_use_id: "r1" },
      process.cwd(),
    )
    expect(ok.kind).toBe("tool_result")
    if (ok.kind === "tool_result") {
      expect(ok.is_error).toBeUndefined()
      expect(ok.content).toBe("recovered-ok")
    }
    expect((globalThis as Record<string, unknown>).__ma_rec_calls__).toBe(1)

    // Always failing: recover runs AT MOST ONCE per dispatch (anti-loop cap)
    const fail = await loader.dispatch(
      { type: "tool", name: "flaky_tool", input: { alwaysFail: true }, tool_use_id: "r2" },
      process.cwd(),
    )
    expect(fail.kind).toBe("tool_result")
    if (fail.kind === "tool_result") {
      expect(fail.is_error).toBe(true)
      expect(fail.infraError).toBe("capture_timeout")
    }
    expect((globalThis as Record<string, unknown>).__ma_rec_calls__).toBe(2)

    delete (globalThis as Record<string, unknown>).__ma_rec_calls__
    await loader.dispose()
  })

  it("gives text when the caller aborts a handler that does not settle", async () => {
    writePackage(HOME, "hangabort", toolManifest("hangabort", "hang_abort_tool", "./h.ts"), {
      "h.ts": "export default async function () { await new Promise(() => {}) }",
    })
    // No text provider here (bare core): the resolver gives "".
    const loader = await PluginLoader.load({
      userDir: HOME,
      roots: { project: [join(ROOT, "nope-project")] },
      coreToolNames: CORE_TOOLS,
    })
    const ctrl = new AbortController()
    ctrl.abort()
    const res = await loader.dispatch(
      { type: "tool", name: "hang_abort_tool", input: {}, tool_use_id: "ha1" },
      process.cwd(),
      ctrl.signal,
    )
    expect(res).toEqual({ kind: "tool_result", content: "canceled", is_error: true })
    await loader.dispose()
  })

  it("bounds an uncooperative recover() by timeoutMs and caller AbortSignal", async () => {
    const manifest = toolManifest("hangrec", "hang_recover_tool", "./h.ts")
    const tool = manifest.headless.tools[0]
    if (tool) tool.timeoutMs = 80
    writePackage(HOME, "hangrec", manifest, {
      "h.ts": `
        export default async function () {
          return { kind: "tool_result", content: "wedged", is_error: true, infraError: "capture_timeout" };
        }
        export async function recover() {
          // Ignores ctx.abort and never resolves.
          await new Promise(() => {});
          return { recovered: true };
        }
      `,
    })
    const loader = await PluginLoader.load({
      userDir: HOME,
      roots: { project: [join(ROOT, "nope-project")] },
      coreToolNames: CORE_TOOLS,
      timeoutMs: 30_000,
    })

    // Bounded by handler.timeoutMs
    const t0 = Date.now()
    const res1 = await loader.dispatch(
      { type: "tool", name: "hang_recover_tool", input: {}, tool_use_id: "hr1" },
      process.cwd(),
    )
    const elapsed1 = Date.now() - t0
    expect(elapsed1).toBeLessThan(1000)
    expect(res1.kind).toBe("tool_result")
    if (res1.kind === "tool_result") {
      expect(res1.is_error).toBe(true)
      expect(res1.infraError).toBe("capture_timeout")
    }

    // Bounded immediately by external AbortSignal while recover() is hanging
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(new Error("user cancel")), 15)
    const t1 = Date.now()
    const res2 = await loader.dispatch(
      { type: "tool", name: "hang_recover_tool", input: {}, tool_use_id: "hr2" },
      process.cwd(),
      ctrl.signal,
    )
    const elapsed2 = Date.now() - t1
    expect(elapsed2).toBeLessThan(1000)
    expect(res2.kind).toBe("tool_result")
    if (res2.kind === "tool_result") {
      expect(res2.is_error).toBe(true)
      expect(res2.infraError).toBe("capture_timeout")
    }

    await loader.dispose()
  })
})
