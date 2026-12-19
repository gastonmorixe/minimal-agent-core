/**
 * The live prefix snapshot (spec 5.3, offline tests 1 and 2): the wrapper
 * keeps the exact request of the last good live call, as JSON text, and
 * commits it only after the inner call returns with no throw.
 *
 * @module sdk/live-snapshot.test
 */

import { describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import type { Message } from "../llm/messages.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { LiveSnapshotHolder, withLiveSnapshot } from "./live-snapshot.ts"

const AUTH: AuthResult = { type: "api-key", token: "secret-token" }

const DONE: StreamedResponse = {
  blocks: [{ type: "text", text: "ok" }],
  text: "ok",
  stopReason: "end_turn",
  usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 },
}

const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")

/** The JSON text of each request part, taken when the inner call starts. */
interface Wire {
  system: string
  tools: string
  messages: string
}

function recorder(wire: Wire[], response: StreamedResponse = DONE): TransportFn {
  return async function* (opts: SendOptions) {
    wire.push({
      system: JSON.stringify(opts.system),
      tools: JSON.stringify(opts.tools),
      messages: JSON.stringify(opts.messages),
    })
    yield "ok"
    return response
  }
}

async function drain(gen: AsyncGenerator<string, StreamedResponse, undefined>): Promise<void> {
  while (!(await gen.next()).done) {
    /* drain */
  }
}

function request(messages: Message[], extra: Partial<SendOptions> = {}): SendOptions {
  return {
    auth: AUTH,
    messages,
    model: "m-1",
    selectedProviderId: "p-1",
    credentialName: "Work",
    system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Read", description: "read", input_schema: { type: "object" } }],
    maxTokens: 1000,
    signal: new AbortController().signal,
    diagnostics: createDiagnostics({ emit: () => {} }, { sessionId: "sid-1" }),
    ...extra,
  }
}

describe("withLiveSnapshot: capture (test 1)", () => {
  it("keeps the exact bytes of the last of 3 rounds", async () => {
    const wire: Wire[] = []
    const holder = new LiveSnapshotHolder()
    const send = withLiveSnapshot(recorder(wire), holder)
    const history: Message[] = [{ role: "user", content: "hi" }]
    for (let i = 0; i < 3; i++) {
      await drain(send(request([...history])))
      history.push({ role: "assistant", content: `a${i}` }, { role: "user", content: `u${i}` })
    }

    const snap = holder.current()
    expect(snap).toBeDefined()
    if (!snap) return
    const last = wire[2]!
    const frozen = JSON.parse(snap.json) as Record<string, unknown>
    expect(JSON.stringify(frozen.system)).toBe(last.system)
    expect(JSON.stringify(frozen.tools)).toBe(last.tools)
    expect(JSON.stringify(frozen.messages)).toBe(last.messages)
    expect(snap).toMatchObject({
      v: 1,
      sid: "sid-1",
      round: 3,
      model: "m-1",
      providerId: "p-1",
      credentialName: "Work",
      messageCount: 5,
      liveInputTokens: 115,
    })
    expect(snap.hash.system).toBe(sha(last.system))
    expect(snap.hash.tools).toBe(sha(last.tools))
    expect(snap.hash.messages).toBe(sha(last.messages))
    expect(snap.approxTokens).toBeGreaterThan(0)
    expect(frozen.maxTokens).toBe(1000)
  })

  it("drops auth, the signal and every field outside FrozenSend", async () => {
    const holder = new LiveSnapshotHolder()
    const send = withLiveSnapshot(recorder([]), holder)
    await drain(send(request([{ role: "user", content: "hi" }], { contextManagement: null })))
    const json = holder.current()?.json ?? ""
    expect(json).not.toContain("secret-token")
    expect(Object.keys(JSON.parse(json)).sort()).toEqual([
      "maxTokens",
      "messages",
      "system",
      "tools",
    ])
  })

  it("commits nothing when the call throws, is a side request, or stops early", async () => {
    const holder = new LiveSnapshotHolder()
    const failing: TransportFn = async function* () {
      yield "partial"
      throw new Error("boom")
    }
    await expect(drain(withLiveSnapshot(failing, holder)(request([])))).rejects.toThrow("boom")
    const send = withLiveSnapshot(recorder([]), holder)
    await drain(send(request([], { requestType: "title" })))
    await drain(send(request([], { requestType: "quota" })))
    const early = send(request([]))
    await early.next()
    await early.return(DONE)
    expect(holder.current()).toBeUndefined()

    await drain(send(request([], { requestType: "conversation" })))
    expect(holder.current()?.round).toBe(1)
  })

  it("does not commit a call that started before a clear", async () => {
    const holder = new LiveSnapshotHolder()
    const send = withLiveSnapshot(recorder([]), holder)
    const gen = send(request([{ role: "user", content: "hi" }]))
    await gen.next()
    holder.clear()
    await drain(gen)
    expect(holder.current()).toBeUndefined()
  })

  it("keeps no snapshot above the size guard", async () => {
    const holder = new LiveSnapshotHolder()
    const send = withLiveSnapshot(recorder([]), holder)
    await drain(send(request([{ role: "user", content: "x".repeat(9 * 1024 * 1024) }])))
    expect(holder.current()).toBeUndefined()
  })
})

describe("withLiveSnapshot: immutability (test 2)", () => {
  it("a change to the live objects after the commit does not change the snapshot", async () => {
    const holder = new LiveSnapshotHolder()
    const send = withLiveSnapshot(recorder([]), holder)
    const block = { type: "text" as const, text: "original" }
    const messages: Message[] = [{ role: "user", content: [block] }]
    const opts = request(messages)
    await drain(send(opts))
    const before = holder.current()
    expect(before).toBeDefined()

    messages.push({ role: "assistant", content: "later" })
    block.text = "mutated"
    opts.system![0]!.text = "MUTATED"
    opts.tools![0]!.name = "Write"

    const after = holder.current()
    expect(after?.hash).toEqual(before!.hash)
    expect(after?.json).toBe(before!.json)
    expect(after?.json).toContain("original")
    expect(after?.json).not.toContain("mutated")
    expect(sha(after!.json)).toBe(sha(before!.json))
  })
})
