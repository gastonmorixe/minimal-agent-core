import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "bun:test"

import { runInSessionScope, type SessionScope } from "../infra/session-scope.ts"

import { PRIVATE_EVENTS } from "./hook-events.ts"
import { writePackage } from "./loader.fixtures.ts"
import { PluginLoader } from "./loader.ts"
import { parseManifest } from "./manifest.ts"
import type { HookEvents } from "./types.ts"

// One folder for each process, and not under the shared ROOT of the loader
// fixtures: other test files delete that folder.
const root = join(import.meta.dir, "../../tmp", `hook-events-${process.pid}`)
const publisher = { id: "build", name: "build", version: "1.0.0", description: "Publisher" }
const probe = { id: "hooks", name: "hooks", version: "1.0.0", description: "Consumer" }
const handler = { type: "module", path: "./probe.ts", export: "default" }

async function load(sessionId?: string) {
  writePackage(root, publisher.id, { ...publisher, headless: { privateEvents: ["build.secret"] } })
  writePackage(
    root,
    probe.id,
    {
      ...probe,
      permissions: ["hooks:agent.didStart"],
      headless: {
        hooks: [{ id: "start", channel: "agent.didStart", handler }],
        commands: [{ name: "probe", summary: "Check context", handler }],
      },
    },
    {
      "probe.ts": `export default function handle(input, ctx = input) {
        ctx.emit("probe.context", { api: ctx.hookEvents, sid: ctx.agent?.sessionId })
        if (ctx.name) return { kind: "none" }
      }`,
    },
  )
  return PluginLoader.load({ userDir: root, roots: { project: [] }, sessionId })
}

/** The names in the private table of docs/hooks.md, without the notes in parentheses. */
function documentedPrivateEvents(): string[] {
  const doc = readFileSync(join(import.meta.dir, "../../docs/hooks.md"), "utf8")
  const section = doc.split("### Public and private events\n")[1]?.split(/^#+ /m)[0] ?? ""
  return section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .flatMap((row) => {
      const names = (row.split("|")[2] ?? "").replace(/\([^)]*\)/g, "")
      return [...names.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "")
    })
}

/** Run the probe hook and return its port. Fails when the probe does not run. */
async function start(loader: PluginLoader) {
  let api: HookEvents | undefined
  let calls = 0
  const off = loader.bus().on<{ api?: HookEvents }>("probe.context", ({ payload }) => {
    calls++
    api = payload.api
  })
  loader.hooks().emitAsync("agent.didStart", {})
  await Promise.resolve()
  await Promise.resolve()
  off()
  expect(calls).toBe(1)
  return api
}

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("configuration event hooks", () => {
  it("subscribes by exact name and drops pending calls on unsubscribe or disposal", async () => {
    const loader = await load("main")
    const api = await start(loader)
    expect(api).toBeDefined()
    const bus = loader.bus()
    const seen: unknown[] = []
    const receive = async (value: unknown) => {
      seen.push(value)
    }
    const off = api?.on("build.done", receive)
    expect(bus.listenerCount("build.done")).toBe(1)
    bus.emit("build.done.more", 1)
    bus.emit("build.done", 2)
    expect(seen).toEqual([])
    await Promise.resolve()
    expect(seen).toEqual([2])
    bus.emit("build.done", 3)
    off?.()
    expect(bus.listenerCount("build.done")).toBe(0)
    api?.on("build.done", receive)
    bus.emit("build.done", 4)
    loader.hooks().dispose()
    await Promise.resolve()
    expect(seen).toEqual([2])
  })

  it("keeps private events out of config but not out of normal listeners", async () => {
    const loader = await load("main")
    const api = await start(loader)
    const bus = loader.bus()
    const seen: unknown[] = []
    for (const name of ["build.secret", "editor.key"]) {
      expect(api?.isPrivate(name)).toBe(true)
      expect(api?.on(name, async () => {})).toBeUndefined()
      expect(bus.listenerCount(name)).toBe(0)
      bus.on(name, ({ payload }) => {
        seen.push(payload)
      })
      bus.emit(name, name)
    }
    await Promise.resolve()
    expect(seen).toEqual(["build.secret", "editor.key"])
    expect(api?.isPrivate("build.secret.more")).toBe(false)
    loader.hooks().dispose()
  })

  it("shares the API with commands in the same session only", async () => {
    const loader = await load("main")
    const api = await start(loader)
    const main = { sid: "main", agent: () => ({ sessionId: "main" }) } as SessionScope
    expect(await runInSessionScope(main, () => start(loader))).toBe(api)
    const scope = { sid: "other", agent: () => ({ sessionId: "other" }) } as SessionScope
    const other = await runInSessionScope(scope, () => start(loader))
    expect(other).toBeDefined()
    expect(other).not.toBe(api)
    let command: unknown
    loader.bus().on("probe.context", ({ payload }) => {
      command = payload
    })
    await runInSessionScope(scope, () => loader.dispatchCommand("/probe"))
    expect(command).toEqual({ api: other, sid: "other" })
    const seen: unknown[] = []
    other?.on("build.done", async (payload) => {
      seen.push(payload)
    })
    loader.bus().emit("build.done", "main")
    runInSessionScope(scope, () => loader.bus().emit("build.done", "other"))
    await Promise.resolve()
    expect(seen).toEqual(["other"])
    loader.hooks().dispose()
  })

  it("keeps the exact core list private, and prompts and notifications public", async () => {
    const names = [
      "command.run",
      "editor.buffer.changed",
      "editor.buffer.set",
      "editor.key",
      "editor.submitted",
      "history.edit.expanded",
      "memory.saved",
      "message.didSend",
      "prompt.inject",
      "prompt.input.changed",
      "quota.headersReceived",
    ]
    expect([...PRIVATE_EVENTS].sort()).toEqual(names)
    const loader = await load("main")
    const api = await start(loader)
    for (const name of names) {
      expect(api?.isPrivate(name)).toBe(true)
      expect(api?.on(name, async () => {})).toBeUndefined()
    }
    for (const name of ["prompt.submitted", "notification.emit"]) {
      expect(api?.isPrivate(name)).toBe(false)
      expect(api?.on(name, async () => {})).toBeFunction()
    }
    loader.hooks().dispose()
  })

  it("documents the same private names in docs/hooks.md", () => {
    expect(documentedPrivateEvents().sort()).toEqual([...PRIVATE_EVENTS].sort())
  })

  it("delivers a payload whose sid names a worker to the lead session", async () => {
    const loader = await load("main")
    const api = await start(loader)
    const seen: unknown[] = []
    api?.on("subagent.didExit", async (value) => {
      seen.push(value)
    })
    const payload = { id: "A1", sid: "worker", status: "done" }
    loader.bus().emit("subagent.didExit", payload)
    await Promise.resolve()
    expect(seen).toEqual([payload])
    loader.hooks().dispose()
  })

  it("isolates two scoped sessions on one loader by emit scope", async () => {
    const loader = await load("main")
    const seen: string[] = []
    const scopes = ["a", "b"].map(
      (sid) => ({ sid, agent: () => ({ sessionId: sid }) }) as SessionScope,
    )
    for (const scope of scopes) {
      const api = await runInSessionScope(scope, () => start(loader))
      expect(api).toBeDefined()
      api?.on("build.done", async (value) => {
        seen.push(`${scope.sid} got ${value}`)
      })
    }
    for (const scope of scopes) {
      runInSessionScope(scope, () => loader.bus().emit("build.done", `from ${scope.sid}`))
    }
    await Promise.resolve()
    expect(seen).toEqual(["a got from a", "b got from b"])
    loader.hooks().dispose()
  })

  it("omits the port without a session", async () => {
    const loader = await load()
    expect(await start(loader)).toBeUndefined()
    loader.hooks().dispose()
  })

  it("rejects invalid or foreign names on the publisher manifest", () => {
    for (const privateEvents of ["build.done", [0], ["other.done"], ["build.*"], ["build."]]) {
      const raw = { ...publisher, headless: { privateEvents } }
      expect(() => parseManifest(raw, "manifest.json")).toThrow(/privateEvents/)
    }
  })

  it("refuses a core channel name, also when the plugin id is its prefix", () => {
    for (const name of ["prompt.submitted", "tool.permissionChecked", "subagent.didExit"]) {
      const id = name.split(".")[0]
      const parse = (privateEvents: string[]) =>
        parseManifest({ ...publisher, id, headless: { privateEvents } }, "manifest.json")
      expect(() => parse([`${id}.custom`, name])).toThrow(`core channel "${name}"`)
      expect(parse([`${id}.custom`]).privateEvents).toEqual([`${id}.custom`])
    }
  })
})
