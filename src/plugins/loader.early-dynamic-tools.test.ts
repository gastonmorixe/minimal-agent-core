/**
 * Early dynamic-tool registration tests for `PluginLoader`.
 *
 * Prompt fragments start before the loader object exists, and
 * `PluginLoader.load` then awaits the import of each host-mode module. A
 * fragment that calls `ctx.registerDynamicTools` in that gap must not lose
 * its tools.
 *
 * The order of the steps comes from promises, not from time. The import of
 * the host-mode module stays open until every fragment of the test settled.
 * If the load order changes, the import never ends and `bun test` stops the
 * test at its time limit.
 */

import { mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import { CORE_TOOLS, TOOL_HANDLER_BODY, toolManifest, writePackage } from "./loader.fixtures.ts"
import { PluginLoader, type PluginLoaderOptions } from "./loader.ts"
import type { PromptFragmentContext, ResolvedHandler } from "./types.ts"

const EARLY_ROOT = resolve(__dirname, "../../tmp/loader-early-dynamic-tools-tests")
const EARLY_HOME = join(EARLY_ROOT, "home")

/** The fixture modules read the harness of the current test from this `globalThis` key. */
const HARNESS_KEY = "__earlyDynamicTools"

/** The body of a prompt fragment. The test file holds it, the fixture module calls it. */
type FragmentBody = (ctx: PromptFragmentContext) => string | Promise<string>

/** A dynamic tool that answers `from <owner>`. */
function dynamicTool(name: string, owner: string): ResolvedHandler {
  return {
    definition: {
      id: name,
      interactive: false,
      trigger: {
        type: "tool",
        tool: {
          name,
          description: "Registered by a prompt fragment",
          input_schema: { type: "object", properties: {} },
          explicitName: true,
        },
      },
      handler: { type: "module", path: "./f.ts", export: "default" },
    },
    entryAbsolute: join(EARLY_HOME, "f.ts"),
    invoke: async () => ({ kind: "tool_result", content: `from ${owner}` }),
  }
}

/** A fragment body that registers `tools` for the plugin `id` and returns `<id> text`. */
function registers(id: string, ...tools: string[]): FragmentBody {
  return (ctx) => {
    ctx.registerDynamicTools?.(tools.map((name) => dynamicTool(name, id)))
    return `${id} text`
  }
}

/** Write one plugin with one prompt fragment for each entry of `fragments`. */
function writeFragments(fragments: Record<string, FragmentBody>): void {
  for (const id of Object.keys(fragments)) {
    writePackage(
      EARLY_HOME,
      id,
      {
        id,
        name: id,
        version: "0.1.0",
        description: "d",
        promptFragments: [
          {
            id: "tools",
            handler: { type: "module", path: "./f.ts", export: "default" },
            placement: "afterInstructions",
          },
        ],
      },
      { "f.ts": `export default (ctx) => globalThis.${HARNESS_KEY}.run("${id}", ctx)\n` },
    )
  }
}

/** Load the fixture user root and collect every loader log message. */
async function load(opts: PluginLoaderOptions = {}) {
  const logs: string[] = []
  const loader = await PluginLoader.load({
    userDir: EARLY_HOME,
    roots: { project: [join(EARLY_ROOT, "nope", ".agents", "plugins")] },
    coreToolNames: CORE_TOOLS,
    logger: (msg) => logs.push(msg),
    ...opts,
  })
  return { loader, logs }
}

/**
 * Load `fragments` while the host-mode import of the plugin `gap` stays open
 * until each fragment settled, and assert that order. Bun caches a module by
 * path, so each test needs its own `gap` id.
 */
async function loadInGap(
  gap: string,
  fragments: Record<string, FragmentBody>,
  opts?: PluginLoaderOptions,
) {
  const steps: string[] = []
  const allSettled = Promise.withResolvers<void>()
  const ids = Object.keys(fragments)
  Reflect.set(globalThis, HARNESS_KEY, {
    allSettled: allSettled.promise,
    run: async (id: string, ctx: PromptFragmentContext) => {
      try {
        return await fragments[id]?.(ctx)
      } finally {
        steps.push(id)
        if (steps.length === ids.length) allSettled.resolve()
      }
    },
  })
  writeFragments(fragments)
  writePackage(
    EARLY_HOME,
    gap,
    {
      id: gap,
      name: gap,
      version: "0.1.0",
      description: "d",
      permissions: ["hostMode:stdio"],
      hostModes: [
        { id: gap, description: "slow import", entry: { type: "module", path: "./entry.ts" } },
      ],
    },
    {
      "entry.ts": `await globalThis.${HARNESS_KEY}.allSettled\nexport default async () => 0\n`,
    },
  )

  const result = await load(opts)
  steps.push("load returned")
  // Every fragment settled in the gap: no test here can pass on the late path.
  expect(steps).toHaveLength(ids.length + 1)
  expect(steps.at(-1)).toBe("load returned")
  expect(result.loader.findHostMode(gap)).toBeDefined()
  return result
}

/** The names of the advertised tools, in order. */
function toolNames(loader: PluginLoader): string[] {
  return loader.getExtraTools().map((t) => t.name)
}

/** Dispatch a tool with an empty input. */
function dispatchTool(loader: PluginLoader, name: string) {
  return loader.dispatch(
    { type: "tool", name, input: {}, tool_use_id: "toolu_test" },
    process.cwd(),
  )
}

/** The `afterInstructions` text of all fragments. */
async function fragmentText(loader: PluginLoader): Promise<string | null> {
  return (await loader.getPromptBlocksAsync()).afterInstructions
}

describe("PluginLoader / early dynamic tools", () => {
  beforeAll(() => {
    rmSync(EARLY_ROOT, { recursive: true, force: true })
    mkdirSync(EARLY_HOME, { recursive: true })
  })
  afterEach(() => {
    Reflect.deleteProperty(globalThis, HARNESS_KEY)
    rmSync(join(EARLY_HOME, "plugins"), { recursive: true, force: true })
  })
  afterAll(() => rmSync(EARLY_ROOT, { recursive: true, force: true }))

  it("keeps a tool that a fragment registers while a host mode still imports", async () => {
    const { loader } = await loadInGap("gap_a", { a_early: registers("a_early", "early_tool") })

    expect(toolNames(loader)).toEqual(["early_tool"])
    expect(loader.hasTool("early_tool")).toBe(true)
    expect(await dispatchTool(loader, "early_tool")).toMatchObject({
      kind: "tool_result",
      content: "from a_early",
    })
  })

  it("keeps one tool and logs one line for each name collision", async () => {
    const owner = toolManifest("b_owner", "owned_tool", "./h.ts")
    for (const { trigger } of owner.headless.tools) {
      if (trigger.type === "tool") trigger.tool.aliases = ["owned_alias"]
    }
    writePackage(EARLY_HOME, "b_owner", owner, { "h.ts": TOOL_HANDLER_BODY })
    // `b_1` loads first but registers second: the arrival order decides.
    const winnerDone = Promise.withResolvers<void>()
    const { loader, logs } = await loadInGap("gap_b", {
      b_1: async (ctx) => {
        await winnerDone.promise
        return registers("b_1", "shared_tool")(ctx)
      },
      b_2: (ctx) => {
        const text = registers("b_2", "Read", "owned_tool", "owned_alias", "shared_tool")(ctx)
        winnerDone.resolve()
        return text
      },
    })

    expect(toolNames(loader).sort()).toEqual(["owned_tool", "shared_tool"])
    expect(await dispatchTool(loader, "shared_tool")).toMatchObject({ content: "from b_2" })
    expect(await dispatchTool(loader, "owned_tool")).toMatchObject({ content: "ok: {}" })
    expect(await dispatchTool(loader, "owned_alias")).toMatchObject({ content: "ok: {}" })
    expect(logs.filter((l) => l.startsWith("dynamic tool "))).toEqual([
      'dynamic tool "Read" from b_2 collides with a core tool; skipping',
      'dynamic tool "owned_tool" from b_2 collides with existing tool; skipping',
      'dynamic tool "owned_alias" from b_2 collides with existing tool; skipping',
      'dynamic tool "shared_tool" from b_1 collides with existing tool; skipping',
    ])
  })

  it("keeps the error of a malformed handler inside its own fragment", async () => {
    const { loader, logs } = await loadInGap("gap_c", {
      c_broken: (ctx) => {
        ctx.registerDynamicTools?.([{}] as unknown as ResolvedHandler[])
        return "c_broken text"
      },
      c_good: registers("c_good", "good_tool"),
    })

    expect(toolNames(loader)).toEqual(["good_tool"])
    expect(await dispatchTool(loader, "good_tool")).toMatchObject({ content: "from c_good" })
    expect(await fragmentText(loader)).toBe("c_good text")
    const failures = logs.filter((l) => l.includes('prompt fragment "tools" failed'))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain("c_broken")
  })

  it("keeps the arrival order of two registrations of one plugin", async () => {
    const { loader } = await loadInGap("gap_d", {
      d_twice: async (ctx) => {
        await registers("d_twice", "z_tool")(ctx)
        return registers("d_twice", "a_tool")(ctx)
      },
    })

    expect(toolNames(loader)).toEqual(["z_tool", "a_tool"])
  })

  it("keeps the tool and drops the text of a fragment that registers and rejects", async () => {
    const { loader, logs } = await loadInGap("gap_e", {
      e_rejects: async (ctx) => {
        await registers("e_rejects", "kept_tool")(ctx)
        throw new Error("boom")
      },
    })

    expect(toolNames(loader)).toEqual(["kept_tool"])
    expect(await dispatchTool(loader, "kept_tool")).toMatchObject({ content: "from e_rejects" })
    expect(await fragmentText(loader)).toBeNull()
    expect(logs.filter((l) => l.endsWith('prompt fragment "tools" failed: boom'))).toHaveLength(1)
  })

  it("still registers a tool from a fragment that finishes after load() returned", async () => {
    const loadReturned = Promise.withResolvers<void>()
    const late = registers("f_late", "late_tool")
    Reflect.set(globalThis, HARNESS_KEY, {
      run: async (_id: string, ctx: PromptFragmentContext) => {
        await loadReturned.promise
        return late(ctx)
      },
    })
    writeFragments({ f_late: late })

    const { loader } = await load()
    expect(loader.hasTool("late_tool")).toBe(false)
    loadReturned.resolve()

    expect(await fragmentText(loader)).toBe("f_late text")
    expect(toolNames(loader)).toEqual(["late_tool"])
    expect(await dispatchTool(loader, "late_tool")).toMatchObject({ content: "from f_late" })
  })

  it("registers the tools of a plugin with suppressed prompt text", async () => {
    const { loader } = await loadInGap(
      "gap_g",
      { g_quiet: registers("g_quiet", "quiet_tool") },
      { pluginPrompts: { all: false, suppress: new Set(["g_quiet"]), keep: new Set() } },
    )

    expect(toolNames(loader)).toEqual(["quiet_tool"])
    expect(await dispatchTool(loader, "quiet_tool")).toMatchObject({ content: "from g_quiet" })
    expect(await fragmentText(loader)).toBeNull()
  })
})
