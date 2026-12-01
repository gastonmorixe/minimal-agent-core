/**
 * A fake background provider for tests (background promotion design 7.4).
 * It replaces the phase 1a `installCallAdopter` seam: a test attaches it to
 * a core through the internal background seam (`coreBackgroundOf`), the
 * same path as the host boot.
 *
 * The fake port mints job ids `j1`, `j2`, ..., answers with a fixed handle
 * text, and keeps each adopt request, so a test can wait for `pending` and
 * post the completion itself (or let {@link FakeBackground.autoPost} do it).
 *
 * @module test-utils/fake-background
 */

import type {
  AdoptRequest,
  BackgroundProvider,
  JobCompletion,
  JobEndStatus,
  JobResultSink,
  JobStatusView,
  ManifestBackgroundPolicy,
  PostAnswer,
  ToolResult,
} from "../../plugin-api/src/types/background.ts"
import { coreBackgroundOf, type ToolBackgroundSource } from "../background/core-background.ts"
import type { AgentCore } from "../sdk/agent-core.ts"

/** Options of {@link fakeBackground}. */
export interface FakeBackgroundOptions {
  /** The handle text. Default `<callId> moved to the background as <jobId>`. */
  readonly handleText?: (callId: string, jobId: string) => string
  /** Post each completion when `pending` settles. Default false. */
  readonly autoPost?: boolean
  /** The clock of the completions. Default `Date.now`. */
  readonly now?: () => number
  /**
   * Awaited inside `adopt`, after the post is wired and before the answer:
   * a test holds the adopter here (the settle race of design 13).
   */
  readonly adoptGate?: (req: AdoptRequest) => Promise<void>
}

/** A fake provider and what it saw. */
export interface FakeBackground {
  readonly provider: BackgroundProvider
  /** The adopt requests, in order. */
  readonly adopted: AdoptRequest[]
  /** The answers of the posts, in order. */
  readonly answers: PostAnswer[]
  /** The sink that the core gave (set by {@link attachFakeBackground}). */
  sink: JobResultSink | undefined
  /** Build the completion of adopt request `i` from its settled `pending`. */
  completion(i: number, status?: JobEndStatus): Promise<JobCompletion>
  /** Post the completion of adopt request `i`. */
  post(i: number, status?: JobEndStatus): Promise<PostAnswer>
}

/** Make a fake provider. See the module doc. */
export function fakeBackground(opts: FakeBackgroundOptions = {}): FakeBackground {
  const now = opts.now ?? Date.now
  const adopted: AdoptRequest[] = []
  const answers: PostAnswer[] = []
  const views = new Map<string, JobStatusView>()
  const fake: FakeBackground = {
    adopted,
    answers,
    sink: undefined,
    provider: {
      port: {
        async adopt(req) {
          adopted.push(req)
          const jobId = `j${adopted.length}`
          const i = adopted.length - 1
          views.set(jobId, {
            jobId,
            tool: req.tool,
            callId: req.callId,
            status: "running",
            startedAt: req.startedAt,
            summary: req.tool,
          })
          if (opts.autoPost) void fake.post(i).catch(() => {})
          else req.pending.catch(() => {})
          if (opts.adoptGate) await opts.adoptGate(req)
          const text =
            opts.handleText?.(req.callId, jobId) ??
            `${req.callId} moved to the background as ${jobId}`
          return {
            ok: true,
            jobId,
            logPath: `/tmp/${jobId}.log`,
            handle: { content: text, isError: false },
          }
        },
      },
      jobs: {
        start: async () => ({ jobId: "jx" }),
        status: async (id) => views.get(id),
        stop: async (id) => {
          const req = adopted[Number(id.slice(1)) - 1]
          req?.control.abort("stopped")
          return req !== undefined
        },
        list: async () => [...views.values()],
      },
    },
    async completion(i, status = "done") {
      const req = adopted[i]
      if (!req) throw new Error(`no adopt request ${i}`)
      let result: ToolResult
      try {
        result = await req.pending
      } catch (e) {
        result = { content: String(e), isError: true }
      }
      return {
        jobId: `j${i + 1}`,
        callId: req.callId,
        tool: req.tool,
        title: `${req.tool} ${req.callId}`,
        status,
        result,
        startedAt: req.startedAt,
        settledAt: Math.max(req.startedAt, now()),
      }
    },
    async post(i, status) {
      const c = await fake.completion(i, status)
      if (!fake.sink) throw new Error("fake background: no sink")
      const answer = fake.sink.post(c)
      answers.push(answer)
      return answer
    },
  }
  return fake
}

/**
 * Attach a fake provider to `core` through the real path. `promotable`
 * names the tools with a manifest policy (default: every tool).
 */
export function attachFakeBackground(
  core: AgentCore,
  fake: FakeBackground,
  promotable: (tool: string) => boolean = () => true,
  policy: ManifestBackgroundPolicy = { promotable: true },
): FakeBackground {
  const tools: ToolBackgroundSource = (tool) =>
    promotable(tool) ? { name: tool, aliases: [], policy } : undefined
  const background = coreBackgroundOf(core)
  fake.sink = background.prepare()
  background.attach({ provider: fake.provider, sessionId: "test-session", tools })
  return fake
}
