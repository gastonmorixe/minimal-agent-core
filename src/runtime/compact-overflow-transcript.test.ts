/**
 * After a context overflow, the recovery compaction puts the stub checkpoint
 * in place of the older messages. These tests use a real session store and
 * prove where the older messages are then: all on disk, also after a resume,
 * and not in the model history. A session with no store has them only in the
 * bounded event log of the process.
 *
 * @module runtime/compact-overflow-transcript.test
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import type { Message } from "../llm/messages.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import type { SessionEntry } from "../session/event-log.ts"
import { loadSession } from "../session/session-restore.ts"
import { sessionFilePath } from "../session/session-store.ts"
import { COMPACT_TEST_TEXT } from "../test-utils/compact-test-text.ts"

import { createRuntime } from "./runtime.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const TURNS = 8

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The text of all messages, one string for each message. */
function texts(messages: readonly Message[]): string[] {
  return messages.map((m) => JSON.stringify(m.content))
}

/** Answers `answer-N`. A request with more than `fits` messages overflows. */
function transport(fits: number) {
  const seen: Message[][] = []
  let answers = 0
  const sendFn: TransportFn = async function* (opts) {
    seen.push(opts.messages.slice() as Message[])
    yield* []
    if (opts.messages.length > fits) {
      throw Object.assign(new Error("context_length_exceeded"), {
        errorClass: "recoverable",
        recovery: "compact",
        streamErrorType: "context_length_exceeded",
      })
    }
    const text = `answer-${answers++}`
    return { blocks: [{ type: "text", text }], text, stopReason: "end_turn" }
  }
  return { seen, sendFn }
}

async function drain(entries: AsyncIterable<SessionEntry>): Promise<void> {
  for await (const _ of entries) {
    // Only the end of the run matters here.
  }
}

/** Run {@link TURNS} turns that fit, then one that overflows one time. */
async function overflowSession(dir?: string) {
  const { seen, sendFn } = transport(2 * TURNS)
  const runtime = createRuntime()
  const session = runtime.openSession({
    auth: AUTH,
    model: "no-remote-compact",
    sendFn,
    syntheticTextResolver: COMPACT_TEST_TEXT,
    ...(dir ? { persist: { dir, cwd: dir } } : {}),
  })
  for (let i = 0; i <= TURNS; i++) await drain(session.run(`prompt-${i}`))
  return { runtime, session, seen }
}

describe("the older messages after an overflow stub", () => {
  it("persisted: all on disk, also after a resume; the model gets only the checkpoint and the tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-overflow-"))
    dirs.push(dir)
    const { runtime, session, seen } = await overflowSession(dir)
    // The overflow happened, and the turn went on with a short history.
    expect(seen.at(-2)?.length).toBe(2 * TURNS + 1)
    expect(seen.at(-1)?.length).toBeLessThan(10)
    const live = texts(session.agentCore().messages).join("\n")
    expect(live).not.toContain("prompt-0")
    runtime.close()

    const checkDisk = () => {
      const raw = readFileSync(sessionFilePath(session.id, dir), "utf-8")
      const shown = texts(loadSession(session.id, dir).displayMessages).join("\n")
      for (let i = 0; i <= TURNS; i++) {
        for (const text of [`prompt-${i}`, `answer-${i}`]) {
          expect(raw).toContain(text)
          expect(shown).toContain(text)
        }
      }
    }
    checkDisk()

    const next = transport(100)
    const again = createRuntime()
    const resumed = again.resumeSession(session.id, {
      auth: AUTH,
      sendFn: next.sendFn,
      syntheticTextResolver: COMPACT_TEST_TEXT,
      persist: { dir, cwd: dir },
    })
    await drain(resumed.run("after-resume"))
    again.close()
    const sent = texts(next.seen[0] ?? [])
    expect(sent[0]).toContain("compact.local_checkpoint")
    expect(sent.join("\n")).not.toContain("prompt-0")
    expect(sent.join("\n")).toContain(`prompt-${TURNS}`)
    expect(sent.join("\n")).toContain("after-resume")
    // The resume and its turn removed nothing from the disk.
    checkDisk()
  }, 60_000)

  it("memory only: the model history loses them, the event log of the process still has them", async () => {
    const { runtime, session } = await overflowSession()
    expect(texts(session.agentCore().messages).join("\n")).not.toContain("prompt-0")
    const log: SessionEntry[] = []
    session.subscribe((entry) => log.push(entry), { fromSeq: 0 })
    await Bun.sleep(50)
    expect(JSON.stringify(log)).toContain("prompt-0")
    runtime.close()
  }, 60_000)
})
