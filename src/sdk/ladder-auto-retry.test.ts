/**
 * Edge cases of the automatic ladder retry: abort, resume, clock jumps, and
 * the pause error. Tests the functions of `thinking-retry.ts` directly, with a
 * fake core, a fake clock and a persistence that records each saved policy.
 * The attempt-loop tests run a real `AgentCore` on the fake clock.
 *
 * @module sdk/ladder-auto-retry.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { AuthResult } from "../auth/auth.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import {
  type ClassifiedError,
  classifyError,
  type RetryClock,
} from "../llm/transport/retry-policy.ts"
import type { StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import {
  type CacheSendState,
  createCacheSendState,
  errorText,
  syncThinkingPolicy,
} from "./cache-send-policy.ts"
import type { AgentEvent } from "./events.ts"
import type { SessionPersistence, ThinkingPolicyState } from "./ports.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"
import {
  cancelLadderAutoRetry,
  LADDER_RETRY_LIMIT,
  type LadderWaitStatus,
  ladderPauseError,
  ladderRetryOrPause,
  ladderWaitMsOf,
  resetLadderRetryBudget,
  scheduleLadderAutoRetry,
} from "./thinking-retry.ts"

const BAD_SIGNATURE_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"},"request_id":"req_011CiKLXGRbNfEiyw82gfs8H"}'
const UNAUTHORIZED_401_BODY =
  '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'
const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const MODEL = "keep-msg"
const PROVIDER = "test-provider"
const START_MS = 1_000_000_000_000
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const EXHAUSTED_TEXT = "automatic retries are exhausted"
const RETRY_FIELDS = [
  "ladderRetryCount",
  "nextLadderRetryAt",
  "ladderRetryDelayMs",
  "ladderRetryLimitReached",
] as const

const diagnostics = createDiagnostics({ emit: () => {} })

function apiError(
  status: number,
  body: string,
): Error & { status: number; errorClass: "permanent"; retryable: boolean } {
  return Object.assign(new Error(`Provider API ${status}: ${body}`), {
    status,
    errorClass: "permanent" as const,
    retryable: false,
  })
}

function classified(status: number, body: string): ClassifiedError {
  const error = classifyError(apiError(status, body), START_MS)
  if (!error) throw new Error("the test error has no class")
  return error
}

const thinkingError = (): ClassifiedError => classified(400, BAD_SIGNATURE_400_BODY)
const unauthorizedError = (): ClassifiedError => classified(401, UNAUTHORIZED_401_BODY)
const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" })
const countOf = (text: string, part: string): number => text.split(part).length - 1

function keepAllEntry(id: string): ModelEntry {
  const base = defaultCapabilities()
  return {
    id,
    providerId: PROVIDER,
    surfaceId: "messages-shape",
    displayName: id,
    capabilities: {
      ...base,
      caching: { ...base.caching, explicit: true },
      priorThinking: "keep-all",
      thinkingHistoryKeep: true,
    },
    pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
  } as ModelEntry
}

/** A manual clock. `onSleep` replaces the default sleep, which moves the time. */
class FakeClock implements RetryClock {
  time = START_MS
  readonly sleeps: number[] = []
  onSleep: ((signal?: AbortSignal) => Promise<void>) | undefined

  now(): number {
    return this.time
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms)
    if (this.onSleep) return this.onSleep(signal)
    this.time += ms
  }
}

/** The part of the core that the retry step uses. `log` holds the call order. */
class FakeCore {
  readonly clock = new FakeClock()
  readonly saved: ThinkingPolicyState[] = []
  readonly statuses: LadderWaitStatus[] = []
  readonly log: string[] = []
  readonly sessionPersistence: SessionPersistence = {
    appendUser: () => "u",
    appendAssistant: () => {},
    appendToolResult: () => {},
    appendNote: () => {},
    appendRewind: () => {},
    appendThinkingPolicy: (policy) => {
      this.saved.push(policy)
      this.log.push("saved")
    },
  }

  constructor(readonly state: CacheSendState) {}

  getModel = (): string => MODEL
  getProviderId = (): string => PROVIDER
  save = (): void => syncThinkingPolicy(this.state, this)

  stopAborted = (): never => {
    this.log.push("stopAborted")
    throw abortError()
  }

  lastSaved(): ThinkingPolicyState {
    const last = this.saved.at(-1)
    if (!last) throw new Error("no policy was saved")
    return last
  }

  /** Schedule a retry and save it, as the send step does. */
  schedule(): boolean {
    const scheduled = scheduleLadderAutoRetry(this.state, MODEL, diagnostics, this.clock.now())
    this.save()
    return scheduled
  }

  retryOrPause(error: ClassifiedError, signal?: AbortSignal): Promise<ClassifiedError | undefined> {
    return ladderRetryOrPause(this.state, error, this.clock, signal, {
      save: this.save,
      emitStatus: (status) => this.statuses.push(status),
      abort: this.stopAborted,
    })
  }
}

/** A core whose ladder is at `strip_all`, with optional saved retry fields. */
function exhaustedCore(retry: Partial<ThinkingPolicyState> = {}): FakeCore {
  return new FakeCore(
    createCacheSendState({
      thinkingHistory: "keep",
      initialThinkingPolicy: {
        mode: "strip",
        ladderStep: "strip_all",
        reason: "invalid thinking signature",
        ...retry,
      },
    }),
  )
}

/** Make the sleep of `core` abort `ac` and reject, as a real clock does. */
function abortDuringSleep(core: FakeCore, ac: AbortController): void {
  core.clock.onSleep = async () => {
    ac.abort()
    throw abortError()
  }
}

async function drain<T>(gen: AsyncGenerator<string, T>): Promise<T> {
  while (true) {
    const r = await gen.next()
    if (r.done) return r.value
  }
}

beforeEach(() => registerModel(keepAllEntry(MODEL)))
afterEach(() => clearModelRegistry())

describe("abort during a ladder wait", () => {
  it("saves the cancelled schedule and the returned attempt before stopAborted", async () => {
    const core = exhaustedCore()
    core.schedule()
    expect(core.lastSaved()).toMatchObject({
      ladderRetryCount: 1,
      nextLadderRetryAt: START_MS + 30_000,
    })
    core.log.length = 0
    const ac = new AbortController()
    abortDuringSleep(core, ac)

    await expect(core.retryOrPause(thinkingError(), ac.signal)).rejects.toThrow("aborted")

    expect(core.log).toEqual(["saved", "stopAborted"])
    const last = core.lastSaved()
    expect(last.nextLadderRetryAt).toBeUndefined()
    expect(last.ladderRetryDelayMs).toBeUndefined()
    expect(last.ladderRetryCount).toBe(0)
  })

  it("gives back exactly one attempt after a resume with ladderRetryCount 3", async () => {
    const resumed = {
      ladderRetryCount: 3,
      ladderRetryDelayMs: 600_000,
      nextLadderRetryAt: START_MS + 600_000,
    }
    const core = exhaustedCore(resumed)
    const ac = new AbortController()
    abortDuringSleep(core, ac)

    await expect(core.retryOrPause(thinkingError(), ac.signal)).rejects.toThrow("aborted")

    expect(core.state.ladderRetryCount).toBe(2)
    expect(core.lastSaved().ladderRetryCount).toBe(2)

    const direct = exhaustedCore(resumed)
    cancelLadderAutoRetry(direct.state)
    expect(direct.state.ladderRetryCount).toBe(2)
  })
})

describe("pause error", () => {
  it("adds the exhausted note one time only to a thinking-ladder error", async () => {
    const core = exhaustedCore({ ladderRetryCount: LADDER_RETRY_LIMIT })
    expect(core.schedule()).toBe(false)
    expect(core.state.ladderRetryLimitReached).toBe(true)

    const first = await core.retryOrPause(thinkingError())
    if (!first) throw new Error("the turn must pause")
    expect(countOf(errorText(first.error), EXHAUSTED_TEXT)).toBe(1)
    expect(errorText(first.error)).toContain("Invalid `signature` in `thinking` block")

    const second = ladderPauseError(first, core.state)
    expect(countOf(errorText(second.error), EXHAUSTED_TEXT)).toBe(1)
    expect(core.clock.sleeps).toEqual([])
  })

  it("does not change the text of an unrelated error at the limit", async () => {
    const core = exhaustedCore({
      ladderRetryCount: LADDER_RETRY_LIMIT,
      ladderRetryLimitReached: true,
    })
    const error = unauthorizedError()
    const before = errorText(error.error)

    const paused = await core.retryOrPause(error)

    expect(errorText(paused?.error)).toBe(before)
    expect(before).not.toContain(EXHAUSTED_TEXT)
  })

  it("pauses at once on an unrelated error while a saved retry is scheduled", async () => {
    const core = exhaustedCore({
      ladderRetryCount: 1,
      ladderRetryDelayMs: 30_000,
      nextLadderRetryAt: START_MS + 30_000,
    })
    const error = unauthorizedError()

    // `undefined` means "resend". The error means "pause".
    expect(await core.retryOrPause(error)).toBe(error)

    expect(core.clock.sleeps).toEqual([])
    expect(core.statuses).toEqual([])
  })
})

describe("wait time", () => {
  it("waits the full delay of an in-process schedule after a wall-clock jump", async () => {
    for (const jumpMs of [HOUR_MS, -3 * DAY_MS]) {
      const core = exhaustedCore()
      core.schedule()
      core.clock.time += jumpMs

      expect(ladderWaitMsOf(core.state, core.clock)).toBe(30_000)
      expect(await core.retryOrPause(thinkingError())).toBeUndefined()
      expect(core.clock.sleeps).toEqual([30_000])
    }
  })

  it("uses the time left after a resume, clamped to 0 and the delay", () => {
    const before = exhaustedCore({ ladderRetryCount: 1 })
    before.schedule()
    // The saved record has no in-process wait, so this is a real resume.
    const resumed = exhaustedCore(before.lastSaved())
    expect(resumed.state.ladderWaitMs).toBeUndefined()
    expect(resumed.state.ladderRetryDelayMs).toBe(120_000)

    const waitAt = (time: number): number => {
      resumed.clock.time = time
      return ladderWaitMsOf(resumed.state, resumed.clock)
    }
    expect(waitAt(START_MS + 50_000)).toBe(70_000)
    expect(waitAt(START_MS + HOUR_MS)).toBe(0)
    expect(waitAt(START_MS - 3 * DAY_MS)).toBe(120_000)
  })

  it("emits one retrying status for each wait, and none for a wait of 0", async () => {
    const core = exhaustedCore()
    core.schedule()
    await core.retryOrPause(thinkingError())
    expect(core.statuses).toEqual([
      { phase: "retrying", attempt: 1, nextDelayMs: 30_000, cause: "thinking_ladder_retry" },
    ])

    core.schedule()
    await core.retryOrPause(thinkingError())
    expect(core.statuses.map((s) => s.nextDelayMs)).toEqual([30_000, 120_000])

    const due = exhaustedCore({
      ladderRetryCount: 1,
      ladderRetryDelayMs: 30_000,
      nextLadderRetryAt: START_MS - 1,
    })
    expect(await due.retryOrPause(thinkingError())).toBeUndefined()
    expect(due.statuses).toEqual([])
    expect(due.clock.sleeps).toEqual([])
  })

  it("throws a sleep failure when the signal is not aborted", async () => {
    const core = exhaustedCore()
    core.schedule()
    const failure = new Error("timer failed")
    core.clock.onSleep = () => Promise.reject(failure)

    await expect(core.retryOrPause(thinkingError(), new AbortController().signal)).rejects.toBe(
      failure,
    )

    expect(core.log).not.toContain("stopAborted")
    expect(core.state.ladderRetryCount).toBe(1)
  })
})

describe("retry budget reset", () => {
  it("clears nextLadderRetryAt and all other retry fields, in memory and on disk", () => {
    const core = exhaustedCore()
    core.schedule()
    core.state.ladderRetryLimitReached = true

    resetLadderRetryBudget(core.state)
    core.save()

    for (const field of RETRY_FIELDS) {
      expect(core.state[field]).toBeUndefined()
      expect(core.lastSaved()[field]).toBeUndefined()
    }
    expect(core.state.ladderWaitMs).toBeUndefined()
  })
})

/** One AgentCore with a thinking history, a fake clock and a scripted transport. */
function agentCore(sendFn: TransportFn, initialThinkingPolicy?: ThinkingPolicyState) {
  const clock = new FakeClock()
  const events: AgentEvent[] = []
  const core = new AgentCore({
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    thinkingHistory: "keep",
    ...(initialThinkingPolicy ? { initialThinkingPolicy } : {}),
    initialMessages: [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reason", signature: "sig" },
          { type: "text", text: "r1" },
        ],
      },
    ],
    retry: { clock },
    diagnostics,
    sendFn,
    eventSink: { emit: (event) => void events.push(event) },
  })
  const retrying = () => events.filter((e) => e.type === "status" && e.phase === "retrying")
  return { core, clock, events, retrying }
}

const DONE: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

describe("AgentCore attempt loop", () => {
  it("waits one time after an exhausted ladder, sends again, and completes the turn", async () => {
    let sends = 0
    const { core, clock, events, retrying } = agentCore(async function* () {
      sends++
      if (sends <= 3) throw apiError(400, BAD_SIGNATURE_400_BODY)
      yield "done"
      return DONE
    })

    const result = await drain(core.run("next", { emitDeltas: true }))

    // `keep`, `strip` and `strip_all` fail. The retry after the wait is send 4.
    expect(sends).toBe(4)
    expect(clock.sleeps).toEqual([30_000])
    expect(retrying()).toEqual([
      {
        type: "status",
        phase: "retrying",
        attempt: 1,
        nextDelayMs: 30_000,
        cause: "thinking_ladder_retry",
      },
    ])
    expect(result.outcome).toBe("completed")
    expect(result.text).toBe("done")
    expect(core.history().at(-1)).toMatchObject({ role: "assistant", content: DONE.blocks })
    // No failed attempt streamed text, so a UI has nothing to drop.
    expect(events.some((e) => e.type === "retry-boundary")).toBe(false)
  })

  it("emits a retry-boundary when the rejected attempt had streamed text", async () => {
    let sends = 0
    // A send that streamed text never schedules a retry. A resume can hold one.
    const { core, clock, events, retrying } = agentCore(
      async function* () {
        sends++
        if (sends === 1) {
          yield "partial"
          throw apiError(400, BAD_SIGNATURE_400_BODY)
        }
        yield "done"
        return DONE
      },
      {
        mode: "strip",
        ladderStep: "strip_all",
        reason: "invalid thinking signature",
        ladderRetryCount: 1,
        ladderRetryDelayMs: 30_000,
        nextLadderRetryAt: START_MS + 30_000,
      },
    )

    const result = await drain(core.run("next", { emitDeltas: true }))

    expect(sends).toBe(2)
    expect(clock.sleeps).toEqual([30_000])
    expect(retrying()).toHaveLength(1)
    const text = events.filter((e) => e.type === "text_delta" || e.type === "retry-boundary")
    expect(text).toEqual([
      { type: "text_delta", id: "1:text", text: "partial" },
      { type: "retry-boundary", id: "1:text", attempt: 2 },
      { type: "text_delta", id: "1:text", text: "done" },
    ])
    expect(result.outcome).toBe("completed")
  })
})

describe("sendAttemptInto", () => {
  it("saves the new ladder step when the attempt throws after it", async () => {
    const core = new FakeCore(createCacheSendState({ thinkingHistory: "keep" }))
    const failure = new Error("request build failed")
    // `forRequest` runs outside the try block of the send, so its throw escapes.
    class ThrowOnResend extends RunOutputStrict {
      private requests = 0
      override forRequest(): true | undefined {
        if (++this.requests === 1) return undefined
        core.log.push("throw")
        throw failure
      }
    }
    const thinking: ContentBlock = { type: "thinking", thinking: "reason", signature: "sig" }
    const sendFn: TransportFn = async function* () {
      throw apiError(400, BAD_SIGNATURE_400_BODY)
    }
    const deps: SendAttemptDeps = {
      runOutputSchema: undefined,
      outputSchema: undefined,
      strict: new ThrowOnResend(false),
      model: MODEL,
      providerId: PROVIDER,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [thinking, { type: "text", text: "r1" }] },
        { role: "user", content: "go2" },
      ],
      diagnostics,
      credentialName: undefined,
      networkClient: undefined,
      effort: undefined,
      runTemp: emptyRunTemperature(),
      speed: "normal",
      serviceTier: undefined,
      thinkingDisplay: "summarized",
      defaultStatusPort: undefined,
      defaultPluginEvents: undefined,
      cacheTtl: "5m",
      cacheSend: core.state,
      onPolicyChange: () => {
        core.log.push("policyChange")
        core.save()
      },
      now: () => core.clock.now(),
      auth: AUTH,
      sendFn,
      emit: () => {},
    }

    await expect(drain(sendAttemptInto(deps, { sendOpts: {} }, 1))).rejects.toBe(failure)

    // The call after the throw is the save of the exit path.
    expect(core.log.lastIndexOf("policyChange")).toBeGreaterThan(core.log.indexOf("throw"))
    expect(core.lastSaved()).toMatchObject({ mode: "strip", ladderStep: "strip" })
  })
})
