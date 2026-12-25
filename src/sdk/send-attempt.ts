/**
 * The transport seam, extracted from {@link AgentCore} so that file stays
 * under the 810-line gate: one send of the current history. Streams the
 * text and returns the response, or the thrown error as data so the loop can decide from its class.
 *
 * Pure over explicit deps: every `this.*` read becomes a struct field.
 * `sendAttempt` mutates nothing on the core except through `emit`.
 *
 * @module sdk/send-attempt
 */

import { withRollingCacheBreakpoint } from "../agent/cache.ts"
import type { AuthResult } from "../auth/auth.ts"
import type { PluginEventsPort } from "../bus/plugin-events-port.ts"
import type { StatusPort } from "../bus/status-port.ts"
import type { CacheTtl } from "../cache/cache-ttl.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import { isMediaRejection } from "../llm/media-reject.ts"
import type { Message } from "../llm/messages.ts"
import type { SystemBlock } from "../llm/transport/types.ts"
import {
  type SendOptions,
  type StreamBlockEdge,
  type StreamedResponse,
  type TransportFn,
} from "../llm/transport/types.ts"
import type { NetworkClient } from "../network/index.ts"

import type { MaybePromise } from "./agent-core-helpers.ts"
import { EMPTY_RESPONSE } from "./agent-core-helpers.ts"
import {
  advanceThinkingLadder,
  type CacheSendState,
  effectiveThinkingPolicy,
  isThinkingHistoryRejection,
  latchStripAfterProviderHeal,
  modelAllowsKeepThinking,
  noteCleanKeepResponse,
  resetLadderRetryBudget,
  rollingCacheOptions,
  type ThinkingLadderStep,
} from "./cache-send-policy.ts"
import type { AgentEvent } from "./events.ts"
import { outputConfigSpread as buildOutputConfig } from "./output-config.ts"
import type { RunOutputStrict } from "./run-output-strict.ts"
import {
  type RunTemperatureState,
  resolveMaxOutputTokens,
  runTemperatureOption,
} from "./run-temperature.ts"
import { schemaEnforcementError } from "./schema-enforcement.ts"
import { clearLadderAutoRetry, scheduleLadderAutoRetry } from "./thinking-retry.ts"

/** Per-turn request parts that every attempt of every round reuses. */
export interface RoundRequest {
  system?: SystemBlock[]
  tools?: Array<{ name: string; description?: string; input_schema: Record<string, unknown> }>
  sendOpts: Partial<SendOptions>
  onThinkingDelta?: (text: string) => MaybePromise<void>
  signal?: AbortSignal
  emitDeltas?: boolean
}

/** One attempt: the response, or the thrown error as data. */
export type AttemptSend =
  | { kind: "response"; response: StreamedResponse }
  | { kind: "error"; err: unknown; yielded: boolean }

/** Every `this.*` read `sendAttempt` makes, as explicit values. */
export interface SendAttemptDeps {
  runOutputSchema: object | undefined
  outputSchema: object | undefined
  strict: RunOutputStrict
  model: string
  providerId: string | undefined
  messages: Message[]
  diagnostics: Diagnostics
  credentialName: string | undefined
  networkClient: NetworkClient | undefined
  proxySpeedup?: SendOptions["proxySpeedup"]
  effort: string | undefined
  runTemp: RunTemperatureState
  speed: "normal" | "fast"
  serviceTier: string | undefined
  thinkingDisplay: "summarized" | "omitted" | undefined
  defaultStatusPort: StatusPort | undefined
  defaultPluginEvents: PluginEventsPort | undefined
  /**
   * Wraps the status port of the request, so the idle beat of the run reads
   * the phase (`sending`, then `receiving`) (OP-14). Absent: no wrap.
   */
  tapStatusPort?: (port: StatusPort | undefined) => StatusPort
  cacheTtl: CacheTtl
  /** Prompt-cache flags + F2b latch (`cache-send-policy.ts`). Absent: today's request. */
  cacheSend?: CacheSendState
  /** Called immediately after a fallback latch so the host persists before retry or abort. */
  onPolicyChange?: () => MaybePromise<void>
  /** True when the live target changed after this send step began. Absent: never. */
  targetChanged?: () => boolean
  /** Current epoch ms (the retry clock); defaults to `Date.now`. */
  now?: () => number
  /**
   * Strip every media block from the session history and return the number of
   * blocks replaced. Returns 0 when there is nothing to strip. Absent: no
   * media recovery.
   */
  stripMedia?: () => number
  /**
   * Keeps the images of the request inside the limits of the target
   * (`media/image-guard.ts`). `recover` gives the step that ran after an image
   * limit error, or 0. Absent: the history is sent as it is.
   */
  images?: {
    prepare(target: ImageGuardTarget, messages: Message[]): Promise<Message[]>
    recover(
      target: ImageGuardTarget,
      messages: Message[],
      err: unknown,
      done: number,
    ): Promise<number>
  }
  auth: AuthResult
  sendFn: TransportFn
  emit: (event: AgentEvent) => void
}

type ImageGuardTarget = Pick<SendAttemptDeps, "model" | "providerId">

/** Wrap `onThinkingDelta` for the realtime path (deltas + transport callback). */
export function wrapThinkingDelta(
  emit: (event: AgentEvent) => void,
  inner: ((text: string) => MaybePromise<void>) | undefined,
  emitDeltas: boolean | undefined,
  round: number,
): ((text: string) => MaybePromise<void>) | undefined {
  if (!emitDeltas) return inner
  const id = `${round}:thinking`
  return (text: string): MaybePromise<void> => {
    if (text.length > 0) emit({ type: "thinking_delta", id, text })
    return inner?.(text)
  }
}

/** The transport's block-edge hook for one round on the realtime path. */
export function blockEdgeEmitter(
  emit: (event: AgentEvent) => void,
  round: number,
): (edge: StreamBlockEdge) => void {
  return ({ block, edge }) => {
    const id = `${round}:${block}`
    emit({ type: edge === "start" ? "block_started" : "block_stopped", itemType: block, id })
  }
}

/** Maximum sends on one turn: initial attempt plus at most 2 ladder fallbacks (`keep`, `strip`, `strip_all`). */
const MAX_THINKING_LADDER_ATTEMPTS = 3

/**
 * One send of the current history. Streams the text and returns the
 * response, or the thrown error as data so the loop can decide from its
 * class.
 *
 * When `"keep"` mode is active on a cleared model, a pre-output thinking
 * rejection steps down the bounded ladder (`keep`, `strip`, `strip_all`) on
 * the same turn (at most 2 resends) without altering the request's `thinking`
 * config. In `"strip"` mode, the ladder never runs. An abort or a target
 * change ends the ladder: nothing more is sent to this target, and no retry is
 * scheduled. After a target change the caller sends to the new target.
 *
 * A `finally` saves the policy on every exit (response, error, throw or
 * abort); the send step is the only writer of `thinking_policy`.
 *
 * @yields Cleaned text deltas.
 */
export async function* sendAttemptInto(
  deps: SendAttemptDeps,
  req: RoundRequest,
  round: number,
): AsyncGenerator<string, AttemptSend, undefined> {
  try {
    return yield* sendAttemptLoop(deps, req, round)
  } finally {
    // Save on every exit (response, error, throw, abort): the host sync writes
    // nothing when nothing changed, and saves a ladder step a throw left.
    await deps.onPolicyChange?.()
  }
}

/** The attempt loop of {@link sendAttemptInto}, over the thinking ladder. */
async function* sendAttemptLoop(
  deps: SendAttemptDeps,
  req: RoundRequest,
  round: number,
): AsyncGenerator<string, AttemptSend, undefined> {
  const canLadder =
    deps.cacheSend?.thinkingHistory === "keep" &&
    modelAllowsKeepThinking(deps.model, deps.providerId)
  const signal = req.signal ?? req.sendOpts.signal
  if (deps.cacheSend !== undefined && !canLadder) {
    // Saved retry fields have no meaning without the ladder.
    resetLadderRetryBudget(deps.cacheSend)
  } else if (deps.cacheSend?.nextLadderRetryAt !== undefined) {
    // A new turn found a scheduled retry: this send is that retry, with no
    // wait. It starts from `strip`, and the used attempts still count.
    clearLadderAutoRetry(deps.cacheSend)
    await deps.onPolicyChange?.()
  }
  let policy = effectiveThinkingPolicy(deps.cacheSend, deps.model, deps.providerId)
  let last: AttemptSend | undefined
  // One media strip for each call: it adds one send to the bound, no more.
  let mediaStripped = false
  // The last image recovery step, and the number of sends that the steps added.
  let imageStep = 0
  let imageSends = 0
  for (
    let attempt = 0;
    attempt < MAX_THINKING_LADDER_ATTEMPTS + (mediaStripped ? 1 : 0) + imageSends;
    attempt++
  ) {
    const res = yield* sendOnce(deps, req, round, policy)
    last = res
    if (res.kind === "response") {
      // Provider-healed thinking strip: latch strip mode only when we sent in `"keep"`.
      if (
        policy === "keep" &&
        res.response.thinkingStripped === true &&
        latchStripAfterProviderHeal(deps.cacheSend, deps.diagnostics, deps.model)
      ) {
        await deps.onPolicyChange?.()
      } else if (policy === "keep" && noteCleanKeepResponse(deps.cacheSend)) {
        await deps.onPolicyChange?.()
      }
      if (deps.cacheSend?.ladderRetryCount !== undefined) {
        resetLadderRetryBudget(deps.cacheSend)
        await deps.onPolicyChange?.()
      }
      return res
    }
    // The user stopped the turn: no other send, no ladder step, no schedule.
    if (signal?.aborted) return res
    const state = deps.cacheSend
    // The error is for the old target: no other send to it, no ladder step, no
    // schedule. The new target does not start at the last step of the old one.
    if (deps.targetChanged?.()) {
      const spent = !res.yielded && canLadder && policy === "strip_all"
      if (state && spent && isThinkingHistoryRejection(res.err)) clearLadderAutoRetry(state)
      return res
    }
    if (!res.yielded && canLadder) {
      const next = advanceThinkingLadder(deps.cacheSend, res.err, deps.diagnostics, deps.model)
      if (next !== undefined) {
        await deps.onPolicyChange?.()
        if (signal?.aborted || deps.targetChanged?.()) return res
        policy = next
        continue
      }
    }
    // Media rejection: the provider refuses the media in the history. Strip
    // every media block once for this call, warn, and resend the same turn
    // once with the current ladder step. No await: the abort and target
    // checks above already passed, so the strip cannot race them.
    if (!mediaStripped && !res.yielded && deps.stripMedia && isMediaRejection(res.err)) {
      const count = deps.stripMedia()
      if (count > 0) {
        mediaStripped = true
        deps.emit({
          type: "notice",
          notice: { kind: "media_stripped", severity: "warn", model: deps.model, count },
        })
        continue
      }
    }
    // Image limit error: learn the limit and send again with smaller images,
    // then with none. Each step changes the request, so the steps are bounded.
    if (!res.yielded && deps.images) {
      const step = await deps.images.recover(deps, deps.messages, res.err, imageStep)
      if (signal?.aborted || deps.targetChanged?.()) return res
      if (step > 0) {
        imageStep = step
        imageSends++
        continue
      }
    }
    if (
      !res.yielded &&
      state !== undefined &&
      canLadder &&
      policy === "strip_all" &&
      isThinkingHistoryRejection(res.err) &&
      scheduleLadderAutoRetry(state, deps.model, deps.diagnostics, (deps.now ?? Date.now)())
    ) {
      await deps.onPolicyChange?.()
    }
    return res
  }
  return last as AttemptSend
}

/** One send with a fixed thinking-history policy. */
async function* sendOnce(
  deps: SendAttemptDeps,
  req: RoundRequest,
  round: number,
  thinkingPolicy: ThinkingLadderStep,
): AsyncGenerator<string, AttemptSend, undefined> {
  const schema = deps.runOutputSchema ?? deps.outputSchema
  const messages = deps.images ? await deps.images.prepare(deps, deps.messages) : deps.messages
  // R2/R4. The session bridges the once-per-run strict warn into a `ch: "diag"` entry.
  const strict = deps.strict.forRequest(schema, deps.model, deps.providerId, deps.diagnostics)
  const maxOutputTokens = resolveMaxOutputTokens(deps.model, deps.providerId, messages, {
    budget: {
      state: deps.runTemp,
      onReduced: (modelMax, maxTokens) =>
        deps.emit({
          type: "notice",
          notice: { kind: "output_budget_reduced", severity: "warn", modelMax, maxTokens },
        }),
    },
    ...(req.system ? { system: req.system } : {}),
    ...(req.tools ? { tools: req.tools } : {}),
  })
  // On the realtime path, forward the transport's thinking chunks as
  // `thinking_delta` events too (keyed to this turn). When emitDeltas is
  // off this is exactly the original callback, so transport behavior and
  // the frozen golden are unchanged.
  const onThinkingDelta = wrapThinkingDelta(deps.emit, req.onThinkingDelta, req.emitDeltas, round)
  let yielded = false
  const out = (text: string): string => {
    yielded = true
    if (req.emitDeltas) deps.emit({ type: "text_delta", id: `${round}:text`, text })
    return text
  }
  // A per-call port in req.sendOpts wins over the construction-time default.
  const port = req.sendOpts.statusPort ?? deps.defaultStatusPort
  const statusPort = deps.tapStatusPort ? deps.tapStatusPort(port) : port
  try {
    const gen = deps.sendFn({
      auth: deps.auth,
      messages: withRollingCacheBreakpoint(
        messages,
        deps.cacheTtl,
        rollingCacheOptions(deps.cacheSend, thinkingPolicy, req.system),
      ),
      model: deps.model,
      selectedProviderId: deps.providerId,
      ...(deps.credentialName ? { credentialName: deps.credentialName } : {}),
      ...(deps.networkClient ? { networkClient: deps.networkClient } : {}),
      ...(deps.proxySpeedup ? { proxySpeedup: deps.proxySpeedup } : {}),
      diagnostics: deps.diagnostics,
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.system ? { system: req.system } : {}),
      ...(maxOutputTokens !== undefined ? { maxTokens: maxOutputTokens } : {}),
      ...buildOutputConfig({ effort: deps.effort, outputSchema: schema, strict }),
      // D4. The session bridges the once-per-run warn into a `ch: "diag"` entry.
      ...runTemperatureOption(deps.runTemp, deps.model, deps.providerId, deps.diagnostics),
      ...(deps.speed === "fast" ? { speed: "fast" as const } : {}),
      ...(deps.serviceTier ? { serviceTier: deps.serviceTier } : {}),
      ...(deps.thinkingDisplay
        ? { thinking: { type: "adaptive" as const, display: deps.thinkingDisplay } }
        : {}),
      // Construction-time defaults (S23, S28); a per-call value in
      // req.sendOpts below wins. The status port is set after it.
      ...(deps.defaultPluginEvents ? { pluginEvents: deps.defaultPluginEvents } : {}),
      ...req.sendOpts,
      ...(statusPort ? { statusPort } : {}),
      ...(onThinkingDelta ? { onThinkingDelta } : {}),
      ...(req.emitDeltas ? { onBlockEdge: blockEdgeEmitter(deps.emit, round) } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    })
    while (true) {
      const { done, value } = await gen.next()
      if (done) {
        const response: StreamedResponse = (value as StreamedResponse | undefined) ?? EMPTY_RESPONSE
        // A `schema_enforcement_failed` response is discarded here. It becomes
        // a transient error, so it never reaches history or tool dispatch.
        const schemaError = schemaEnforcementError(response)
        if (schemaError) {
          deps.diagnostics.warn(
            "agent.schema-enforcement-discard",
            "schema_enforcement_failed: the response was discarded and its tool calls did not run",
            { discardedToolCalls: schemaError.discardedToolCalls, round, model: deps.model },
          )
          return { kind: "error", err: schemaError, yielded }
        }
        if (response.truncatedToolBatch) {
          deps.emit({
            type: "notice",
            notice: {
              kind: "max_tokens_tool_rejected",
              severity: "warn",
              ...(maxOutputTokens !== undefined ? { maxTokens: maxOutputTokens } : {}),
            },
          })
        }
        return { kind: "response", response }
      }
      if (value.length > 0) yield out(value)
    }
  } catch (err) {
    return { kind: "error", err, yielded }
  }
}
