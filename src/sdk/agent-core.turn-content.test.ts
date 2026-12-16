import { describe, expect, it } from "bun:test"

import type {
  TurnContentCtx,
  TurnContentProviderDecl,
} from "../../plugin-api/src/types/turn-content.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { ContentBlock, StreamedResponse } from "../client/types.ts"
import type { TransportFn } from "../llm/transport/types.ts"
import { NO_SIDEBAND } from "../sideband/api.ts"
import { buildTestCore } from "../test-utils/test-core.ts"

import { AgentCore } from "./agent-core.ts"
import type { PromptContributor, SessionPersistence } from "./ports.ts"

const auth: AuthResult = { type: "api-key", token: "test-token" }

function toolThenDone(): TransportFn {
  let round = 0
  return async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
    round++
    if (round === 1) {
      return {
        blocks: [{ type: "tool_use" as const, id: "t1", name: "nope", input: {} }],
        text: "",
        stopReason: "tool_use",
      } as StreamedResponse
    }
    return {
      blocks: [{ type: "text" as const, text: "done" }],
      text: "done",
      stopReason: "end_turn",
    } as StreamedResponse
  }
}

async function userMessages(
  providers?: TurnContentProviderDecl[],
  abortedFirst = false,
): Promise<unknown[]> {
  const agent = await buildTestCore({
    auth,
    sendFn: toolThenDone(),
    ...(providers ? { turnContentProviders: providers } : {}),
  })
  if (abortedFirst) agent.notePreviousTurnAborted()
  const gen = agent.run("go")
  while (!(await gen.next()).done) {}
  return agent.messages.filter((m) => m.role === "user").map((m) => m.content)
}

describe("AgentCore turn content providers", () => {
  it('builds the core content with no provider (the marker kind resolves to "")', async () => {
    const plain = (await userMessages()) as unknown[][]
    expect(plain[0]).toEqual([{ type: "text", text: "go" }])
    // 15b: a marker with no text adds no (empty) block.
    const aborted = (await userMessages(undefined, true)) as unknown[][]
    expect(aborted[0]).toEqual([{ type: "text", text: "go" }])
    expect(await userMessages([{ order: 0, provide: () => [] }])).toEqual(plain)
  })

  it("appends provider blocks after the core slots at both seams", async () => {
    const seen: TurnContentCtx[] = []
    const base = (await userMessages()) as { type: string; text?: string }[][]
    const msgs = (await userMessages([
      {
        order: 0,
        provide: (c) => {
          seen.push(c)
          return [{ type: "text", text: `P-${c.seam}` }]
        },
      },
    ])) as { type: string; text?: string }[][]
    expect(msgs[0]).toEqual([...base[0]!, { type: "text", text: "P-initial" }])
    expect(msgs[1]).toEqual([...base[1]!, { type: "text", text: "P-round" }])
    expect(seen[0]).toMatchObject({ seam: "initial", round: 0, previousTurn: null })
    expect(seen[1]).toMatchObject({ seam: "round", salvaged: false, resumingFromCheckpoint: false })
    expect(seen[1]!.round).toBeGreaterThan(0)
  })

  it("reports previousTurn aborted after notePreviousTurnAborted", async () => {
    const seen: TurnContentCtx[] = []
    await userMessages([{ order: 0, provide: (c) => (seen.push(c), []) }], true)
    expect(seen[0]!.previousTurn).toBe("aborted")
  })
})

// ---------------------------------------------------------------------------
// Spec S2 4.1 and 4.4: one `user` record per round, and the drain `commit`.
// ---------------------------------------------------------------------------

/** A step of the persist / commit order log. */
type Step = ["appendUser", ContentBlock[]] | ["commit", null]

function recordingPersistence(steps: Step[], throwOnUser = false): SessionPersistence {
  return {
    appendUser: (content: string | ContentBlock[]) => {
      steps.push(["appendUser", typeof content === "string" ? [] : content])
      if (throwOnUser) throw new Error("disk full")
      return "id"
    },
    appendAssistant: () => {},
    appendToolResult: () => {},
    appendNote: () => {},
    appendRewind: () => {},
  } as unknown as SessionPersistence
}

/** A contributor whose save echoes come from `pending`, and whose commit logs. */
function drainContributor(pending: ContentBlock[], steps: Step[]): PromptContributor {
  return {
    saveEchoes: () => pending.splice(0, pending.length),
    saveEchoesCommitted: () => {
      steps.push(["commit", null])
    },
  }
}

interface RunOpts {
  steps: Step[]
  pending: ContentBlock[]
  onTool?: (agent: AgentCore) => void
  throwOnUser?: boolean
  withPersistence?: boolean
  modeAt?: (call: number) => ContentBlock | null
  queued?: (round: number) => string | null
  commitThrows?: boolean
}

async function runRound(opts: RunOpts): Promise<AgentCore> {
  let round = 0
  const sendFn: TransportFn = async function* (): AsyncGenerator<
    string,
    StreamedResponse,
    undefined
  > {
    round++
    if (round === 1) {
      return {
        blocks: [{ type: "tool_use" as const, id: "t1", name: "Bash", input: {} }],
        text: "",
        stopReason: "tool_use",
      } as StreamedResponse
    }
    return {
      blocks: [{ type: "text" as const, text: "done" }],
      text: "done",
      stopReason: "end_turn",
    } as StreamedResponse
  }
  let modeCalls = 0
  let agent: AgentCore
  agent = new AgentCore({
    auth,
    model: "test-model-1",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [{ name: "Bash", description: "b", input_schema: {} }] },
    toolExecutor: {
      execute: async () => {
        opts.onTool?.(agent)
        return { content: "ok", isError: false }
      },
    },
    sendFn,
    sideband: NO_SIDEBAND,
    promptContributors: [
      ...(opts.commitThrows
        ? [
            {
              saveEchoes: () => [],
              saveEchoesCommitted: () => {
                throw new Error("bad drain")
              },
            } satisfies PromptContributor,
          ]
        : []),
      drainContributor(opts.pending, opts.steps),
    ],
    ...(opts.withPersistence === false
      ? {}
      : { sessionPersistence: recordingPersistence(opts.steps, opts.throwOnUser ?? false) }),
    ...(opts.modeAt
      ? {
          modeProvider: {
            activeModeId: () => null,
            consumePendingAttachment: () => opts.modeAt?.(modeCalls++) ?? null,
          },
        }
      : {}),
    ...(opts.queued ? { ports: { inputQueue: { take: () => opts.queued?.(round) ?? null } } } : {}),
  })
  const gen = agent.run("go")
  for (;;) {
    if ((await gen.next()).done) break
  }
  return agent
}

const textOf = (blocks: readonly ContentBlock[]): string[] =>
  blocks.map((b) => (b.type === "text" ? b.text : b.type))

const userRecords = (steps: Step[]): ContentBlock[][] =>
  steps.filter((s) => s[0] === "appendUser").map((s) => s[1] as ContentBlock[])

describe("S2 4.1: one `user` record per round", () => {
  it("a round with a save echo writes one `user` record with the echo (T1, T2)", async () => {
    const steps: Step[] = []
    const pending: ContentBlock[] = []
    const agent = await runRound({
      steps,
      pending,
      onTool: () => pending.push({ type: "text", text: "ECHO" }),
    })
    const records = userRecords(steps)
    // The first user message, then ONE record for the round.
    expect(records).toHaveLength(2)
    expect(textOf(records[1] ?? [])).toEqual(["ECHO"])
    // T2: the record block is byte-equal to what the model got.
    const modelBlocks = (agent.messages.filter((m) => m.role === "user").at(-1)?.content ??
      []) as ContentBlock[]
    const seen = modelBlocks.filter((b) => b.type !== "tool_result")
    expect(JSON.stringify(seen)).toBe(JSON.stringify(records[1]))
  })

  it("session context, mode attachment, echo and queued text write ONE record in wire order (T3)", async () => {
    const steps: Step[] = []
    const pending: ContentBlock[] = []
    await runRound({
      steps,
      pending,
      onTool: (core) => {
        pending.push({ type: "text", text: "ECHO" })
        core.addSessionContext(["SESSION"])
      },
      // Call 0 is the initial seam, and the mode block goes one time only:
      // a stub that keeps giving a mode block loops the turn.
      modeAt: (n) => (n === 1 ? { type: "text", text: "MODE" } : null),
      queued: (r) => (r === 1 ? "QUEUED" : null),
    })
    const records = userRecords(steps)
    expect(records).toHaveLength(2)
    expect(textOf(records[1] ?? [])).toEqual(["SESSION", "MODE", "ECHO", "QUEUED"])
  })

  it("a round with only tool results writes no `user` record", async () => {
    const steps: Step[] = []
    await runRound({ steps, pending: [] })
    expect(userRecords(steps)).toHaveLength(1) // the first user message only
  })
})

describe("S2 4.4: the drain `commit` call", () => {
  it("is called one time per seam, after the persist step (initial + round)", async () => {
    const steps: Step[] = []
    const pending: ContentBlock[] = []
    await runRound({
      steps,
      pending,
      onTool: () => pending.push({ type: "text", text: "ECHO" }),
    })
    expect(steps.map((s) => s[0])).toEqual(["appendUser", "commit", "appendUser", "commit"])
  })

  it("is called on a round seam with no record to write, and writes no record then", async () => {
    const steps: Step[] = []
    await runRound({ steps, pending: [] })
    expect(steps.map((s) => s[0])).toEqual(["appendUser", "commit", "commit"])
  })

  it("is not called when there is no session persistence (E1)", async () => {
    const steps: Step[] = []
    await runRound({ steps, pending: [], withPersistence: false })
    expect(steps).toEqual([])
  })

  it("a throwing commit of one contributor does not stop the others or the turn (W6-3)", async () => {
    const steps: Step[] = []
    const agent = await runRound({ steps, pending: [], commitThrows: true })
    expect(steps.filter((s) => s[0] === "commit")).toHaveLength(2)
    expect(agent.messages.length).toBeGreaterThan(0)
  })

  it("is not called when appendUser throws", async () => {
    const steps: Step[] = []
    await expect(runRound({ steps, pending: [], throwOnUser: true })).rejects.toThrow("disk full")
    expect(steps.filter((s) => s[0] === "commit")).toEqual([])
  })
})
