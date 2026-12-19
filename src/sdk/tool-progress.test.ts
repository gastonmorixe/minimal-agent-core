import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"

import { afterAll, beforeAll, expect, it } from "bun:test"

import { CORE_TOOLS, toolManifest, writePackage } from "../plugins/loader.fixtures.ts"
import { PluginLoader } from "../plugins/loader.ts"
import { createRuntime } from "../runtime/runtime.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import {
  type AgentEvent,
  type AgentEventType,
  ALL_EVENT_KINDS,
  LEGACY_EVENT_KINDS,
  STREAM_JSON_EVENT_KINDS,
} from "./events.ts"

let root: string
let loader: PluginLoader
let wave: {
  ready: PromiseWithResolvers<void>
  resume: PromiseWithResolvers<void>
  late: () => void
}

beforeAll(async () => {
  mkdirSync("tmp", { recursive: true })
  root = mkdtempSync(resolve("tmp/tool-progress-"))
  const manifest = toolManifest("progress", "Lookup", "./handler.ts")
  const trigger = manifest.headless.tools[0]!.trigger
  if (trigger.type === "tool") Object.assign(trigger.tool, { concurrencySafe: true })
  const dir = writePackage(root, manifest.id, manifest, {
    "handler.ts": `
      export const ready = Promise.withResolvers()
      export const resume = Promise.withResolvers()
      export let late
      export default async function handler(ctx) {
        const id = ctx.trigger.tool_use_id
        ctx.progress?.({ phase: "retrying", reason: "network", retry: 1, retryAt: 9000 })
        if (id === "a") await resume.promise
        if (id === "b") {
          ready.resolve()
          await resume.promise
        }
        ctx.progress?.({ phase: "running" })
        late = () => ctx.progress?.({ phase: "running" })
        return { kind: "tool_result", content: "result:" + id }
      }
    `,
  })
  loader = await PluginLoader.load({
    userDir: root,
    roots: { project: [] },
    coreToolNames: CORE_TOOLS,
  })
  expect(loader.hasTool("Lookup")).toBe(true)
  wave = await import(resolve(dir, "handler.ts"))
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

async function run(ids: string[], events: AgentEvent[], kinds?: readonly AgentEventType[]) {
  let first = true
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test" },
    loader,
    eventSink: { kinds, emit: (event) => events.push(event) },
    /** @yields The final reply after the tool round. */
    async *sendFn() {
      if (first) {
        first = false
        return {
          blocks: ids.map((id) => ({ type: "tool_use" as const, name: "Lookup", id, input: {} })),
          text: "",
          stopReason: "tool_use",
        }
      }
      yield "done"
      return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    },
  })
  for await (const _ of core.run("look up")) {
    // Drain the turn.
  }
  return JSON.stringify(core.history())
}

const retrying = { phase: "retrying", reason: "network", retry: 1, retryAt: 9000 } as const

it("routes live session progress outside the event log and replay", async () => {
  const runtime = createRuntime()
  let first = true
  const session = runtime.openSession({
    auth: { type: "api-key", token: "test" },
    model: "test-model",
    toolRegistry: { list: () => [{ name: "Lookup", description: "lookup", input_schema: {} }] },
    toolExecutor: {
      async execute(_tool, _signal, context) {
        context?.progress?.(retrying)
        context?.progress?.({ phase: "running" })
        return { content: "ok", isError: false }
      },
    },
    /** @yields The final reply. */
    async *sendFn() {
      if (first) {
        first = false
        return {
          blocks: [{ type: "tool_use", name: "Lookup", id: "solo", input: {} }],
          text: "",
          stopReason: "tool_use",
        }
      }
      yield "done"
      return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    },
  })
  try {
    const events: AgentEvent[] = []
    const off = session.subscribeToolProgress((event) => {
      events.push(event)
      off()
    })
    const entries = []
    for await (const entry of session.run("look up")) entries.push(entry)
    expect(events).toEqual([{ type: "tool_progress", callId: "solo", progress: retrying }])
    expect(JSON.stringify(entries)).not.toContain("tool_progress")
    const replay: unknown[] = []
    session.subscribe((entry) => replay.push(entry), { fromSeq: 1 })
    expect(JSON.stringify(replay)).toContain("tool_result")
    expect(JSON.stringify(replay)).not.toContain("tool_progress")
  } finally {
    runtime.close()
  }
})

it("delivers each concurrent call's progress while both plugin handlers are blocked", async () => {
  const events: AgentEvent[] = []
  const finished = run(["a", "b"], events, ALL_EVENT_KINDS)
  const progress = () => events.filter((e) => e.type === "tool_progress")
  try {
    await Promise.race([wave.ready.promise, finished])
    expect(progress()).toEqual([
      { type: "tool_progress", callId: "a", progress: retrying },
      { type: "tool_progress", callId: "b", progress: retrying },
    ])
    expect(events.some((e) => e.type === "tool_result")).toBe(false)
  } finally {
    wave.resume.resolve()
    await finished
  }
  wave.late()
  expect(progress().slice(2)).toEqual([
    { type: "tool_progress", callId: "a", progress: { phase: "running" } },
    { type: "tool_progress", callId: "b", progress: { phase: "running" } },
  ])
  expect(await finished).not.toContain("retryAt")
  expect(await finished).toContain("result:b")
})

it("only sends serial progress to a sink that requests it", async () => {
  const events: AgentEvent[] = []
  await run(["solo"], events, ["tool_progress"])
  expect(events).toEqual([
    { type: "tool_progress", callId: "solo", progress: retrying },
    { type: "tool_progress", callId: "solo", progress: { phase: "running" } },
  ])
  for (const kinds of [undefined, LEGACY_EVENT_KINDS, STREAM_JSON_EVENT_KINDS]) {
    const normal: AgentEvent[] = []
    await run(["solo"], normal, kinds)
    expect(normal.some((e) => e.type === "tool_result")).toBe(true)
    expect(normal.some((e) => e.type === "tool_progress")).toBe(false)
  }
})
