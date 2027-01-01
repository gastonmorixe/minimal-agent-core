/**
 * The rewind note to the model through `addSessionContext` (rewind spec 5.5,
 * U-CORE-05): one marked block after the typed text, one time, saved in the
 * record of the prompt. Two notes with different times are both added.
 *
 * @module sdk/session-context.rewind-note.test
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { isRuntimeAttachmentBlock } from "../agent/runtime-attachments.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { SessionStorePersistence } from "../runtime/session-persistence-store.ts"
import { loadSession } from "../session/session-restore.ts"
import { parseLines, SessionStore, type UserRecord } from "../session/session-store.ts"
import { fixtureSidebandOrNone } from "../test-utils/sideband-fixture.ts"

import { AgentCore } from "./agent-core.ts"

const SID = "note-session"
const note = (time: string): string =>
  `The user went back to prompt 6. Prompts 6 to 9 and their replies are removed. (rewind at ${time})`

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ma-rewind-note-"))
  dirs.push(dir)
  const store = SessionStore.open({
    sid: SID,
    model: "test",
    cwd: "/project",
    systemHash: "system",
    toolsHash: "tools",
    agentVersion: "0",
    dir,
  })
  const sent: Message[][] = []
  const sendFn: TransportFn = async function* (opts) {
    sent.push(JSON.parse(JSON.stringify(opts.messages)) as Message[])
    yield ""
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const agent = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    sessionPersistence: new SessionStorePersistence(store),
    sideband: fixtureSidebandOrNone(),
    sendFn,
  })
  const prompt = async (text: string): Promise<void> => {
    const gen = agent.run(text, { origin: { source: "user" } })
    while (!(await gen.next()).done) {
      // drain
    }
  }
  const records = (): UserRecord[] =>
    parseLines(readFileSync(store.path, "utf8")).records.filter(
      (r): r is UserRecord => r.kind === "user",
    )
  return { dir, agent, sent, prompt, records }
}

const blocks = (content: string | ContentBlock[] | undefined): ContentBlock[] =>
  Array.isArray(content) ? content : []

const notesIn = (value: unknown): number => JSON.stringify(value).split("(rewind at ").length - 1

describe("the rewind note through addSessionContext", () => {
  it("is one marked block after the typed text, saved in a typed record", async () => {
    const { dir, agent, sent, prompt, records } = setup()
    agent.addSessionContext([{ text: note("10:42:07"), position: "after" }])
    await prompt("try again")
    const [record] = records()
    const saved = blocks(record?.content)
    expect(saved).toHaveLength(2)
    expect(saved[0]).toMatchObject({ type: "text", text: "try again" })
    expect(saved[1]).toMatchObject({ type: "text", sideband: { kind: "policy" } })
    expect(notesIn(saved[1])).toBe(1)
    // The note is not typed text. The prompt is.
    expect(saved.map((b) => isRuntimeAttachmentBlock(b))).toEqual([false, true])
    expect(record?.origin).toEqual({ source: "user" })
    // The model gets it, and a resume gives the same message.
    expect(notesIn(sent[0]?.at(-1))).toBe(1)
    expect(loadSession(SID, dir).messages[0]?.content).toEqual(saved)
  })

  it("goes in one time: the next prompt has no note", async () => {
    const { agent, prompt, records } = setup()
    agent.addSessionContext([{ text: note("10:42:07"), position: "after" }])
    await prompt("one")
    await prompt("two")
    expect(records().map((r) => notesIn(r.content))).toEqual([1, 0])
  })

  it("adds 2 notes with different times", async () => {
    const { agent, prompt, records } = setup()
    agent.addSessionContext([{ text: note("10:42:07"), position: "after" }])
    await prompt("one")
    agent.addSessionContext([{ text: note("10:45:30"), position: "after" }])
    await prompt("two")
    expect(records().map((r) => notesIn(r.content))).toEqual([1, 1])
    expect(JSON.stringify(records()[1]?.content)).toContain("10:45:30")
  })
})
