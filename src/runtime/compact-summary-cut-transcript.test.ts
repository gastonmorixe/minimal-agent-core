/**
 * A summary that does not include the oldest messages, with a real session
 * store: the checkpoint tells the model the count and the path of the
 * transcript, the transcript has the messages, and both stay after a resume.
 *
 * @module runtime/compact-summary-cut-transcript.test
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { Message } from "../llm/messages.ts"
import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import type { SessionEntry } from "../session/event-log.ts"
import { sessionFilePath } from "../session/session-store.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { createRuntime } from "./runtime.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const MODEL = "transcript-model"
const PROVIDER = "transcript-prov"

let dir = ""
function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
beforeEach(() => {
  clearAll()
  dir = mkdtempSync(join(tmpdir(), "ma-summary-cut-"))
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* () {
    yield { type: "text_delta", index: 0, text: "SUMMARY" }
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_delta", stopReason: "end_turn", usage }
    yield { type: "message_stop" }
  }
})
afterEach(() => {
  clearAll()
  rmSync(dir, { recursive: true, force: true })
})

/** Runs the prompts. The last one has a queued compaction before its request. */
function options(seen: Message[][], queue: { on: boolean }) {
  const sendFn: TransportFn = async function* (opts) {
    seen.push(opts.messages.slice() as Message[])
    yield* []
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const take = () => {
    if (!queue.on) return null
    queue.on = false
    return { reason: "auto", mode: "local" }
  }
  return {
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    sendFn,
    syntheticTextResolver: COMPACT_TEST_TEXT,
    ports: { compactSource: { take } },
  }
}

async function run(entries: AsyncIterable<SessionEntry>): Promise<unknown[]> {
  const notices: unknown[] = []
  for await (const e of entries) {
    if (e.ch === "event" && e.data.type === "notice") notices.push(e.data.notice)
  }
  return notices
}

const prompt = (i: number) => `prompt-${i} `.padEnd(50_000, "x")

it("persisted: the count and the path are in the checkpoint, also after a resume", async () => {
  const [seen, queue] = [[] as Message[][], { on: false }]
  const runtime = createRuntime()
  const session = runtime.openSession({ ...options(seen, queue), persist: { dir, cwd: dir } })
  for (let i = 0; i < 6; i++) await run(session.run(prompt(i)))
  queue.on = true
  const notices = await run(session.run("last"))
  runtime.close()
  const path = sessionFilePath(session.id, dir)
  expect(notices).toMatchObject([
    { kind: "summary_input_cut", transcriptSaved: true, sessionId: session.id },
  ])
  const omitted = (notices[0] as { omittedMessages: number }).omittedMessages
  expect(omitted).toBeGreaterThan(0)
  const facts = [`"omittedMessages":${omitted}`, `"transcriptPath":${JSON.stringify(path)}`]
  const checkpoint = (m: Message | undefined) =>
    ((m?.content ?? []) as Array<{ text: string }>).map((b) => b.text).join("")
  for (const fact of facts) expect(checkpoint(seen.at(-1)?.[0])).toContain(fact)
  expect(readFileSync(path, "utf-8")).toContain("prompt-0 ")

  const next: Message[][] = []
  const again = createRuntime()
  const resumed = again.resumeSession(session.id, {
    ...options(next, { on: false }),
    persist: { dir, cwd: dir },
  })
  await run(resumed.run("after-resume"))
  for (const fact of facts) expect(checkpoint(next[0]?.[0])).toContain(fact)
  expect(JSON.stringify(next[0])).not.toContain("prompt-0 ")
  // A compaction of the resumed session names its file too.
  for (let i = 10; i < 16; i++) await run(resumed.run(prompt(i)))
  const stats = await resumed.agentCore().compact({ mode: "local" })
  again.close()
  expect(stats.summaryCut).toMatchObject({ transcriptSaved: true, sessionId: resumed.id })
  expect(stats.checkpointText).toContain(
    `"transcriptPath":${JSON.stringify(sessionFilePath(resumed.id, dir))}`,
  )
}, 60_000)

it("memory only: the count, and no path", async () => {
  const [seen, queue] = [[] as Message[][], { on: false }]
  const runtime = createRuntime()
  const session = runtime.openSession(options(seen, queue))
  for (let i = 0; i < 6; i++) await run(session.run(prompt(i)))
  queue.on = true
  const notices = await run(session.run("last"))
  runtime.close()
  expect(notices).toMatchObject([{ kind: "summary_input_cut", transcriptSaved: false }])
  expect(notices[0]).not.toHaveProperty("sessionId")
  expect(JSON.stringify(seen.at(-1)?.[0])).toContain("omittedMessages")
  expect(JSON.stringify(seen.at(-1)?.[0])).not.toContain("transcriptPath")
}, 60_000)
