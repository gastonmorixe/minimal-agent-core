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
import { type LogEvent, Severity } from "../bus/diagnostic-bus.ts"
import type { StatusFields, StatusPort } from "../bus/status-port.ts"
import { createDiagnostics } from "../diagnostics/hub.ts"
import { defaultCapabilities } from "../llm/capabilities.ts"
import type { ContentBlock } from "../llm/messages.ts"
import { clearModelRegistry, type ModelEntry, registerModel } from "../llm/model-registry.ts"
import {
  type ClassifiedError,
  classifyError,
  type RetryClock,
} from "../llm/transport/retry-policy.ts"
import { STATUS_HEARTBEAT_MS } from "../llm/transport/status-heartbeat.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"

import { AgentCore } from "./agent-core.ts"
import {
  type CacheSendState,
  createCacheSendState,
  errorText,
  resetLadderRetryBudget,
  syncThinkingPolicy,
} from "./cache-send-policy.ts"
import type { AgentEvent } from "./events.ts"
import type { SessionPersistence, ThinkingPolicyState } from "./ports.ts"
import { RunOutputStrict } from "./run-output-strict.ts"
import type { RetryStatus } from "./run-recovery.ts"
import { emptyRunTemperature } from "./run-temperature.ts"
import { type SendAttemptDeps, sendAttemptInto } from "./send-attempt.ts"
import { TargetChange } from "./target-change.ts"
import {
  cancelLadderAutoRetry,
  LADDER_RETRY_DELAYS_MS,
  LADDER_RETRY_LIMIT,
  ladderPauseError,
  ladderRetryOrPause,
  scheduleLadderAutoRetry,
} from "./thinking-retry.ts"

const BAD_SIGNATURE_400_BODY =
  '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"},"request_id":"req_011CiKLXGRbNfEiyw82gfs8H"}'
const UNAUTHORIZED_401_BODY =
  '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'
const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const MODEL = "keep-msg"
const OTHER_MODEL = "keep-msg-2"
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
  readonly statuses: RetryStatus[] = []
  readonly log: string[] = []
  readonly diagnostics = diagnostics
  private readonly target = new TargetChange({ persist: () => {}, listenerFailed: () => {} })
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
    const { state, target, clock } = this
    const emitStatus = (status: RetryStatus): void => void this.statuses.push(status)
    const recovery = { emitStatus, policy: { clock }, diagnostics }
    const host = { core: this, state, target, recovery, abort: this.stopAborted }
    return ladderRetryOrPause(host, error, 0, signal)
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

beforeEach(() => {
  registerModel(keepAllEntry(MODEL))
  registerModel(keepAllEntry(OTHER_MODEL))
})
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

      expect(await core.retryOrPause(thinkingError())).toBeUndefined()
      expect(core.clock.sleeps).toEqual([30_000])
    }
  })

  it("emits one retrying status that is not a heartbeat for each wait", async () => {
    const core = exhaustedCore()
    core.schedule()
    await core.retryOrPause(thinkingError())
    expect(core.statuses).toEqual([
      { phase: "retrying", attempt: 2, nextDelayMs: 30_000, cause: "thinking_ladder_retry" },
    ])

    core.schedule()
    await core.retryOrPause(thinkingError())
    const starts = core.statuses.filter((s) => !s.heartbeat)
    expect(starts.map((s) => s.nextDelayMs)).toEqual([30_000, 120_000])
    const beats = core.statuses.filter((s) => s.heartbeat)
    expect(beats.map((s) => s.nextDelayMs)).toEqual([90_000, 60_000, 30_000])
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
  })
})

/** Options of {@link agentCore}. */
interface AgentCoreSetup {
  initialThinkingPolicy?: ThinkingPolicyState
  thinkingHistory?: "keep" | "strip"
  statusPort?: StatusPort
  /** Replaces the policy save that records in `saved`. */
  savePolicy?: (policy: ThinkingPolicyState) => void
}

const thinkingBlock = (label: string): ContentBlock => ({
  type: "thinking",
  thinking: label,
  signature: `sig-${label}`,
})

/** One AgentCore with a thinking history, a fake clock and a scripted transport. */
function agentCore(sendFn: TransportFn, setup: AgentCoreSetup = {}) {
  const clock = new FakeClock()
  const events: AgentEvent[] = []
  /** Clock time of each event, in the order of `events`. */
  const times: number[] = []
  const saved: ThinkingPolicyState[] = []
  const warnings: LogEvent[] = []
  const notices: LogEvent[] = []
  const sent: SendOptions[] = []
  /** Clock time of each request. */
  const sentAt: number[] = []
  const savePolicy = setup.savePolicy ?? ((policy) => void saved.push(policy))
  const core = new AgentCore({
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "", isError: false }) },
    thinkingHistory: setup.thinkingHistory ?? "keep",
    ...(setup.initialThinkingPolicy ? { initialThinkingPolicy: setup.initialThinkingPolicy } : {}),
    ...(setup.statusPort ? { statusPort: setup.statusPort } : {}),
    sessionPersistence: {
      appendUser: () => "u",
      appendAssistant: () => {},
      appendToolResult: () => {},
      appendNote: () => {},
      appendRewind: () => {},
      appendThinkingPolicy: savePolicy,
    },
    initialMessages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [thinkingBlock("old"), { type: "text", text: "r1" }] },
      { role: "user", content: "go on" },
      { role: "assistant", content: [thinkingBlock("new"), { type: "text", text: "r2" }] },
    ],
    retry: { clock },
    diagnostics: createDiagnostics({
      emit: (e) => {
        if (e.severity === Severity.Warning) warnings.push(e)
        if (e.severity === Severity.Notice) notices.push(e)
      },
    }),
    sendFn: (opts) => {
      sent.push(opts)
      sentAt.push(clock.time)
      return sendFn(opts)
    },
    eventSink: {
      emit: (event) => {
        events.push(event)
        times.push(clock.time)
      },
    },
  })
  const retrying = () => events.filter((e) => e.type === "status" && e.phase === "retrying")
  /** The delay of each wait: the `retrying` events that are not heartbeats. */
  const waits = () =>
    events.flatMap((e) =>
      e.type === "status" && e.phase === "retrying" && !e.heartbeat ? [e.nextDelayMs] : [],
    )
  return { core, clock, events, times, saved, warnings, notices, sent, sentAt, retrying, waits }
}

/** The labels of the thinking blocks in one request. */
function sentThinking(opts: SendOptions | undefined): string[] {
  return (opts?.messages ?? []).flatMap((m) =>
    typeof m.content === "string"
      ? []
      : m.content.flatMap((b) => (b.type === "thinking" ? [b.thinking] : [])),
  )
}

/** A transport that rejects the thinking of the first `failures` requests, then answers. */
function rejectTimes(failures: number): TransportFn {
  let sends = 0
  return async function* () {
    if (++sends <= failures) throw apiError(400, BAD_SIGNATURE_400_BODY)
    yield "done"
    return DONE
  }
}

/** A saved policy at the end of the ladder, with optional retry fields. */
const savedStripAll = (retry: Partial<ThinkingPolicyState> = {}): ThinkingPolicyState => ({
  mode: "strip",
  ladderStep: "strip_all",
  reason: "invalid thinking signature",
  reprobeAfterCompactions: 1,
  compactionsSinceLatch: 0,
  ...retry,
})

/** The policy that a process left when it ended in a ladder wait. */
const savedInWait = (count: number, delayMs: number): ThinkingPolicyState =>
  savedStripAll({
    ladderRetryCount: count,
    ladderRetryDelayMs: delayMs,
    nextLadderRetryAt: START_MS + delayMs,
  })

const DONE: StreamedResponse = {
  blocks: [{ type: "text", text: "done" }],
  text: "done",
  stopReason: "end_turn",
}

describe("AgentCore attempt loop", () => {
  it("waits one time after an exhausted ladder, sends again, and completes the turn", async () => {
    let sends = 0
    const { core, clock, events, warnings, notices, retrying } = agentCore(async function* () {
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
        attempt: 2,
        nextDelayMs: 30_000,
        cause: "thinking_ladder_retry",
      },
    ])
    // The wait starts attempt 2, and the recovery notice names the ladder retry.
    const wait = warnings.find((w) => w.source === "api.retry")
    expect(wait?.structuredData).toMatchObject({ attempt: 2, "delay-ms": 30_000 })
    const recovered = notices.filter((n) => n.source === "api.retry-success")
    expect(recovered.map((n) => n.structuredData)).toMatchObject([
      { retries: 1, "last-error": "thinking_ladder_retry" },
    ])
    expect(result.outcome).toBe("completed")
    expect(result.text).toBe("done")
    expect(core.history().at(-1)).toMatchObject({ role: "assistant", content: DONE.blocks })
    // No failed attempt streamed text, so a UI has nothing to drop.
    expect(events.some((e) => e.type === "retry-boundary")).toBe(false)
  })

  it("emits a retry-boundary when the target changes in an attempt that had streamed text", async () => {
    let sends = 0
    const h = agentCore(async function* () {
      if (++sends === 1) {
        yield "partial"
        h.core.setModel(OTHER_MODEL)
        throw apiError(400, BAD_SIGNATURE_400_BODY)
      }
      yield "done"
      return DONE
    })

    const result = await drain(h.core.run("next", { emitDeltas: true }))

    expect(sends).toBe(2)
    expect(h.clock.sleeps).toEqual([])
    const text = h.events.filter((e) => e.type === "text_delta" || e.type === "retry-boundary")
    expect(text).toEqual([
      { type: "text_delta", id: "1:text", text: "partial" },
      { type: "retry-boundary", id: "1:text", attempt: 2 },
      { type: "text_delta", id: "1:text", text: "done" },
    ])
    expect(result.outcome).toBe("completed")
  })
})

describe("AgentCore ladder wait: liveness", () => {
  it("is never silent for longer than the heartbeat interval in a 30 min wait", async () => {
    const h = agentCore(rejectTimes(1), {
      initialThinkingPolicy: savedStripAll({ ladderRetryCount: 3 }),
    })

    const result = await drain(h.core.run("next"))

    expect(result.outcome).toBe("completed")
    expect(h.sentAt).toEqual([START_MS, START_MS + 1_800_000])
    const gaps = h.times.map((time, i) => time - (h.times[i - 1] ?? START_MS))
    expect(Math.max(...gaps)).toBe(STATUS_HEARTBEAT_MS)
    // One event starts the wait. Each other one is a heartbeat with the time left.
    expect(h.waits()).toEqual([1_800_000])
    const beats = h.retrying().slice(1)
    expect(beats).toHaveLength(1_800_000 / STATUS_HEARTBEAT_MS - 1)
    expect(beats[0]).toEqual({
      type: "status",
      phase: "retrying",
      attempt: 5,
      nextDelayMs: 1_770_000,
      cause: "thinking_ladder_retry",
      heartbeat: true,
    })
    expect(beats.at(-1)).toMatchObject({ nextDelayMs: 30_000, heartbeat: true })
  })

  it("opens one status-port row for the wait, updates it, and clears it", async () => {
    const rows: { opened: StatusFields; updates: StatusFields[]; cleared: number }[] = []
    const statusPort: StatusPort = {
      open: (opened) => {
        const row = { opened, updates: [] as StatusFields[], cleared: 0 }
        rows.push(row)
        return {
          update: (fields) => void row.updates.push(fields),
          updateActivity: () => {},
          clear: () => void row.cleared++,
        }
      },
    }
    const h = agentCore(rejectTimes(1), {
      initialThinkingPolicy: savedStripAll({ ladderRetryCount: 1 }),
      statusPort,
    })

    await drain(h.core.run("next"))

    expect(rows).toHaveLength(1)
    expect(rows[0]?.opened).toMatchObject({
      phase: "retrying",
      nextDelayMs: 120_000,
      cause: "thinking_ladder_retry",
    })
    expect(rows[0]?.updates.map((u) => u.nextDelayMs)).toEqual([90_000, 60_000, 30_000])
    expect(rows[0]?.cleared).toBe(1)
  })
})

describe("AgentCore ladder wait: target change", () => {
  const switches: [string, (core: AgentCore) => void][] = [
    ["setModel", (core) => core.setModel(OTHER_MODEL)],
    ["switchTarget", (core) => void core.switchTarget({ model: OTHER_MODEL })],
  ]
  for (const [name, change] of switches) {
    it(`${name} ends the wait, gives the attempt back, and sends at once`, async () => {
      const h = agentCore(rejectTimes(3))
      h.clock.onSleep = async (signal) => {
        h.clock.time += 5_000
        change(h.core)
        // A real clock rejects when the signal of the wait aborts.
        if (signal?.aborted) throw abortError()
      }

      const result = await drain(h.core.run("next"))

      expect(result.outcome).toBe("completed")
      expect(h.clock.sleeps).toEqual([30_000])
      expect(h.sent.map((o) => o.model)).toEqual([MODEL, MODEL, MODEL, OTHER_MODEL])
      expect(h.sentAt[3]).toBe(START_MS + 5_000)
      const scheduled = h.saved.findIndex((p) => p.nextLadderRetryAt !== undefined)
      expect(h.saved[scheduled]?.ladderRetryCount).toBe(1)
      expect(h.saved[scheduled + 1]).toEqual({
        ...savedStripAll({ keepFromAssistantIndex: 1 }),
        ladderStep: "strip",
        ladderRetryCount: 0,
        ladderRetryLimitReached: false,
      })
    })
  }

  /** The delay of each schedule that was saved, in order. */
  const schedules = (saved: ThinkingPolicyState[]) =>
    saved.flatMap((p) => (p.nextLadderRetryAt === undefined ? [] : [p.ladderRetryDelayMs]))

  for (const changeAt of [1, 2, 3]) {
    it(`a change during rejected send ${changeAt} stops the ladder of the old target`, async () => {
      const h = agentCore(async function* () {
        if (h.sent.length === changeAt) h.core.setModel(OTHER_MODEL)
        throw apiError(400, BAD_SIGNATURE_400_BODY)
      })

      const result = await drain(h.core.run("next"))

      expect(result.outcome).toBe("waiting")
      const models = h.sent.map((o) => o.model)
      expect(models.filter((m) => m === MODEL)).toHaveLength(changeAt)
      expect(models.slice(changeAt).every((m) => m === OTHER_MODEL)).toBe(true)
      expect(h.sentAt[changeAt]).toBe(START_MS)
      // Only the new target schedules, and it has the full budget.
      expect(schedules(h.saved)).toEqual([...LADDER_RETRY_DELAYS_MS])
      expect(h.waits()).toEqual([...LADDER_RETRY_DELAYS_MS])
      // First descent of the new target: from the current step, at most from `strip`.
      const firstWait = h.sentAt.filter((at) => at === START_MS).length
      expect(firstWait - changeAt).toBe(changeAt === 1 ? 3 : 2)
    })
  }

  it("a change while a ladder step is saved stops the ladder of the old target", async () => {
    const h = agentCore(rejectTimes(1), { savePolicy: () => h.core.setModel(OTHER_MODEL) })
    await drain(h.core.run("next"))
    expect(h.sent.map((o) => o.model)).toEqual([MODEL, OTHER_MODEL])
  })

  it("gives the attempt back when the target changes while the schedule is saved", async () => {
    const saved: ThinkingPolicyState[] = []
    const h = agentCore(rejectTimes(99), {
      savePolicy: (policy) => {
        saved.push(policy)
        if (schedules(saved).length === 1 && h.core.getModel() === MODEL) {
          h.core.setModel(OTHER_MODEL)
        }
      },
    })

    const result = await drain(h.core.run("next"))

    expect(result.outcome).toBe("waiting")
    expect(h.sent.slice(0, 4).map((o) => o.model)).toEqual([MODEL, MODEL, MODEL, OTHER_MODEL])
    // The old target's schedule had no wait and does not count: all four waits are left.
    expect(schedules(saved)).toEqual([30_000, ...LADDER_RETRY_DELAYS_MS])
    expect(h.waits()).toEqual([30_000, 120_000, 600_000, 1_800_000])
  })
})

describe("AgentCore resume with saved retry fields", () => {
  const limit = savedStripAll({
    reason: "invalid thinking signature; automatic retries exhausted",
    ladderRetryCount: LADDER_RETRY_LIMIT,
    ladderRetryLimitReached: true,
  })
  for (const initialThinkingPolicy of [savedInWait(4, 1_800_000), limit]) {
    it(`strip mode pauses after 1 send and clears the fields (limit: ${initialThinkingPolicy === limit})`, async () => {
      const h = agentCore(rejectTimes(9), { thinkingHistory: "strip", initialThinkingPolicy })

      const result = await drain(h.core.run("next"))

      expect(result.outcome).toBe("waiting")
      expect(errorText(result.error)).not.toContain(EXHAUSTED_TEXT)
      expect(h.sent).toHaveLength(1)
      expect(h.clock.sleeps).toEqual([])
      expect(h.retrying()).toEqual([])
      expect(h.saved).toEqual([savedStripAll()])
    })
  }

  it("keep mode on a model that does not allow keep acts as strip mode", async () => {
    const entry = keepAllEntry(OTHER_MODEL)
    registerModel({ ...entry, capabilities: { ...entry.capabilities, thinkingHistoryKeep: false } })
    const h = agentCore(rejectTimes(9), { initialThinkingPolicy: savedInWait(2, 120_000) })
    h.core.setModel(OTHER_MODEL)

    const result = await drain(h.core.run("next"))

    expect(result.outcome).toBe("waiting")
    expect(h.sent).toHaveLength(1)
    expect(h.clock.sleeps).toEqual([])
    for (const field of RETRY_FIELDS) expect(h.saved.at(-1)?.[field]).toBeUndefined()
  })

  it("keep mode does the scheduled retry now, from strip, and continues the budget", async () => {
    const h = agentCore(rejectTimes(99), { initialThinkingPolicy: savedInWait(2, 120_000) })

    const result = await drain(h.core.run("next"))

    // The scheduled retry has no wait. It sends `strip`, then `strip_all`.
    expect(h.sentAt.slice(0, 2)).toEqual([START_MS, START_MS])
    expect(sentThinking(h.sent[0])).toEqual(["new"])
    expect(sentThinking(h.sent[1])).toEqual([])
    expect(h.saved[0]).toMatchObject({ ladderStep: "strip", ladderRetryCount: 2 })
    expect(h.saved[0]?.nextLadderRetryAt).toBeUndefined()
    // Retries 3 and 4 are left. Then the turn pauses.
    expect(h.waits()).toEqual([600_000, 1_800_000])
    expect(h.sent).toHaveLength(6)
    expect(result.outcome).toBe("waiting")
    expect(errorText(result.error)).toContain(EXHAUSTED_TEXT)
    expect(h.saved.at(-1)).toMatchObject({
      ladderStep: "strip_all",
      ladderRetryCount: LADDER_RETRY_LIMIT,
      ladderRetryLimitReached: true,
    })
  })

  it("keep mode writes no record when a clean resume changes nothing", async () => {
    const records: ThinkingPolicyState[] = [
      { mode: "keep", ladderStep: "keep" },
      { mode: "keep", ladderStep: "keep", keepFromAssistantIndex: 1 },
      { mode: "keep", ladderStep: "keep", reprobeAfterCompactions: 2 },
    ]
    for (const initialThinkingPolicy of records) {
      const h = agentCore(rejectTimes(0), { initialThinkingPolicy })
      await drain(h.core.run("next"))
      expect(h.saved).toEqual([])
    }
  })

  it("keep mode saves a boundary that this resume computed", async () => {
    const h = agentCore(rejectTimes(0), { initialThinkingPolicy: savedStripAll() })
    await drain(h.core.run("next"))
    expect(h.saved).toEqual([savedStripAll({ keepFromAssistantIndex: 1 })])
  })

  it("removes the exhausted suffix from the saved reason after a success", async () => {
    const h = agentCore(rejectTimes(0), { initialThinkingPolicy: limit })
    await drain(h.core.run("next"))
    expect(h.saved.at(-1)).toEqual(savedStripAll({ keepFromAssistantIndex: 1 }))
  })
})

describe("AgentCore policy save that throws", () => {
  const enospc = (): Error =>
    Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })
  const saveWarnings = (warnings: LogEvent[]): LogEvent[] =>
    warnings.filter((w) => w.source === "cache.thinking-policy-save")

  it("keeps the good response, warns one time, and saves at the next exit", async () => {
    let full = true
    const written: ThinkingPolicyState[] = []
    const h = agentCore(rejectTimes(1), {
      savePolicy: (policy) => {
        if (full) throw enospc()
        written.push(policy)
      },
    })

    const result = await drain(h.core.run("next"))

    expect(result.outcome).toBe("completed")
    expect(result.text).toBe("done")
    expect(saveWarnings(h.warnings)).toHaveLength(1)
    expect(saveWarnings(h.warnings)[0]?.message).toContain("ENOSPC")

    full = false
    await drain(h.core.run("again"))
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ mode: "strip", ladderStep: "strip" })
    expect(saveWarnings(h.warnings)).toHaveLength(1)
  })

  it("does not hide the provider error", async () => {
    const h = agentCore(rejectTimes(99), {
      savePolicy: () => {
        throw enospc()
      },
    })
    const result = await drain(h.core.run("next"))
    expect(result.outcome).toBe("waiting")
    expect(errorText(result.error)).toContain("Invalid `signature` in `thinking` block")
    expect(saveWarnings(h.warnings)).toHaveLength(1)
  })

  it("does not hide an abort in the wait", async () => {
    const ac = new AbortController()
    const h = agentCore(rejectTimes(99), {
      savePolicy: () => {
        throw enospc()
      },
    })
    h.clock.onSleep = async () => {
      ac.abort()
      throw abortError()
    }
    const run = drain(h.core.run("next", { signal: ac.signal }))
    await expect(run).rejects.toMatchObject({ name: "AbortError" })
    expect(h.sent).toHaveLength(3)
  })
})

describe("AgentCore abort during a rejected send", () => {
  for (const initialThinkingPolicy of [undefined, savedStripAll()]) {
    const step = initialThinkingPolicy?.ladderStep ?? "keep"
    it(`sends nothing more and saves no retry (step ${step})`, async () => {
      const ac = new AbortController()
      const h = agentCore(
        async function* () {
          ac.abort()
          throw apiError(400, BAD_SIGNATURE_400_BODY)
        },
        initialThinkingPolicy ? { initialThinkingPolicy } : {},
      )

      const run = drain(h.core.run("next", { signal: ac.signal }))

      await expect(run).rejects.toMatchObject({ name: "AbortError" })
      expect(h.sent).toHaveLength(1)
      expect(h.clock.sleeps).toEqual([])
      expect(h.saved.some((p) => p.ladderRetryCount !== undefined)).toBe(false)
    })
  }
})

describe("AgentCore abort during the policy save", () => {
  it("sends nothing more and schedules no retry", async () => {
    const ac = new AbortController()
    const saved: ThinkingPolicyState[] = []
    const h = agentCore(rejectTimes(99), {
      savePolicy: (policy) => {
        saved.push(policy)
        ac.abort()
      },
    })

    const run = drain(h.core.run("next", { signal: ac.signal }))

    await expect(run).rejects.toMatchObject({ name: "AbortError" })
    expect(h.sent).toHaveLength(1)
    expect(saved.map((p) => p.ladderStep)).toEqual(["strip"])
    expect(saved[0]?.nextLadderRetryAt).toBeUndefined()
    expect(h.clock.sleeps).toEqual([])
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
