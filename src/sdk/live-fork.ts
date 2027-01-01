/**
 * The live fork of a core (memory summary spec 5.3.3 to 5.3.6): replay the
 * last live request (the snapshot of {@link LiveSnapshotHolder}) with one
 * instruction after it, through the same inner transport and credential.
 *
 * Rules:
 * - The frozen bytes are sent as they are. No rolling cache breakpoint runs
 *   again, and the tail gets no `cache_control` (spec 5.3.4 step 4).
 * - The send uses the transport UNDER the snapshot wrapper, so it commits no
 *   snapshot (step 7).
 * - Privacy (fork API contract 2): before the send, the fork emits
 *   `message.willSend` (`LifecyclePort.beforeSend`) with the full request,
 *   in the same snapshot shape as a live send. A halt or a throw gives
 *   `privacy-blocked`. A change to a byte of the frozen system or of the
 *   frozen messages gives `prefix-changed`. A tail change is sent. Nothing
 *   is sent for a refusal. With no `beforeSend`, the request goes as it is.
 * - It never writes the live history, emits no core event and runs no tool.
 *   A `tool_use` block ends the fork with kind `"tool-call"` (step 10).
 * - The kinds follow the fork API contract (notes/fork-api-contract.md 1).
 *   A timeout is kind `"error"` with reason `"timeout"`.
 *   A provider with `forkUnsupported` gives `unsupported` with nothing sent.
 * - A bad request (an empty instruction, an unknown tail) is `tail-invalid`.
 * - Near the context window, the fork lowers `maxTokens` for the tail.
 * - It runs in a fork frame (`llm/transport/fork-send.ts`): its own streak
 *   key, a `fork` tag in the request inspector, and usage in the aux bucket.
 * - One fork in flight per core. It never throws: each failure is a kind.
 *
 * @module sdk/live-fork
 */

import type {
  LlmForkApi,
  LlmForkErrorReason,
  LlmForkKind,
  LlmForkRequest,
  LlmForkResult,
  LlmForkTail,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

import { usageRecordToCanonical } from "../llm/codec/usage-record.ts"
import { clampMaxOutputTokens } from "../llm/context-budget.ts"
import type { ContentBlock, Message } from "../llm/messages.ts"
import {
  findModel,
  findModelForProvider,
  findProvider,
  type ModelEntry,
} from "../llm/model-registry.ts"
import { calculateUsageCost } from "../llm/pricing.ts"
import { estimateTokensForModel } from "../llm/token-estimate.ts"
import { is401 } from "../llm/transport/auth-refresh.ts"
import { transportSessionId } from "../llm/transport/canonical-send.ts"
import { runAsForkSend } from "../llm/transport/fork-send.ts"
import { SCHEMA_ENFORCEMENT_FAILED_TAG } from "../llm/transport/retry-policy.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"

import { isDenied, type LifecyclePort } from "./lifecycle.ts"
import {
  historyPrefixHash,
  type LivePrefixSnapshot,
  type LiveSnapshotHolder,
  snapshotHashAll,
  snapshotPartHash,
} from "./live-snapshot.ts"
import {
  CUT_STREAM_TEXT,
  isCutStream,
  isSchemaEnforcementFailed,
  partialTextOf,
} from "./schema-enforcement.ts"
import { requestView, snapshotToSystem, systemToSnapshot } from "./with-lifecycle-send.ts"

// AgentCore imports the snapshot parts from here, to keep its import list short.
export { LiveSnapshotHolder, liveSendChain } from "./live-snapshot.ts"

/** The fork port of one core. The plugin host exposes it as `ctx.host.llmFork`. */
export type LiveForkPort = LlmForkApi

/** Default hard timeout of one fork, in ms (spec 5.3.3). */
export const DEFAULT_FORK_TIMEOUT_MS = 120_000

/** Default prefix minimum when the model gives no min cache size (spec 5.3.3). */
export const DEFAULT_FORK_MIN_PREFIX_TOKENS = 1024

/** The frozen fields of a snapshot, parsed into new objects. */
type Frozen = Partial<SendOptions> & { messages: Message[] }

const errorText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200)

const clampTimeout = (ms: number | undefined): number =>
  typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_FORK_TIMEOUT_MS

function modelEntryOf(snap: LivePrefixSnapshot): ModelEntry | undefined {
  try {
    return (
      (snap.providerId ? findModelForProvider(snap.model, snap.providerId) : undefined) ??
      findModel(snap.model)
    )
  } catch {
    return undefined
  }
}

/** The prefix minimum: the request value, else the model min cache size, else 1024. */
function minPrefixOf(req: LlmForkRequest, entry: ModelEntry | undefined): number {
  if (typeof req.minPrefixTokens === "number" && Number.isFinite(req.minPrefixTokens)) {
    return req.minPrefixTokens
  }
  const min = entry?.capabilities.caching?.minPrefixTokens
  return typeof min === "number" && min > 0 ? min : DEFAULT_FORK_MIN_PREFIX_TOKENS
}

/** Why the snapshot no longer matches the live history, or `undefined` when it does. */
function staleReason(holder: LiveSnapshotHolder, snap: LivePrefixSnapshot): string | undefined {
  if (snap.sid !== transportSessionId()) return "the session id changed"
  const history = holder.history?.()
  if (!history || snap.historyHash === undefined) return undefined
  if (history.length < snap.liveMessageCount) return "the live history is shorter"
  if (historyPrefixHash(history, snap.liveMessageCount) !== snap.historyHash) {
    return "the live history changed in place"
  }
  return undefined
}

const instructionMessage = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

/**
 * The messages of the fork: the frozen messages and the tail (spec 5.3.5).
 *
 * @returns The messages, or a reason for kind `"tail-invalid"`.
 */
function withTail(
  frozen: Message[],
  tail: LlmForkTail,
  instruction: string,
  reply: Message | undefined,
): Message[] | string {
  if (tail === "prefix") return [...frozen, instructionMessage(instruction)]
  if (tail === "merge") {
    const last = frozen.at(-1)
    if (last?.role !== "user" || typeof last.content === "string") {
      return "merge needs a last user message with content blocks"
    }
    const merged: Message = {
      ...last,
      content: [...last.content, { type: "text", text: instruction }],
    }
    return [...frozen.slice(0, -1), merged]
  }
  if (reply?.role !== "assistant") return "the final reply is not an assistant message"
  if (typeof reply.content !== "string" && reply.content.some((b) => b.type === "tool_use")) {
    return "the final reply holds a tool_use block"
  }
  // A copy: the fork never shares an object with the live history.
  return [...frozen, structuredClone(reply), instructionMessage(instruction)]
}

/** Drain a send into `out`. The text deltas are for a response with no text blocks, and for an error. */
async function drain(
  gen: AsyncGenerator<string, StreamedResponse, undefined>,
  out: { streamed: string },
): Promise<{ response: StreamedResponse; streamed: string }> {
  while (true) {
    const step = await gen.next()
    if (step.done) return { response: step.value, streamed: out.streamed }
    out.streamed += step.value
  }
}

/** The reason of a send error: `auth` for a 401 in any shape, else `transport`. */
const causeOf = (err: unknown): LlmForkErrorReason => (is401(err) ? "auth" : "transport")

const TAILS: ReadonlySet<unknown> = new Set<LlmForkTail>(["with-last-reply", "prefix", "merge"])

/** Why a request is not valid, or `undefined` when it is. Nothing is sent for a bad one. */
function requestProblem(req: unknown): string | undefined {
  if (req === null || typeof req !== "object") return "the request is not an object"
  const { instruction, tail } = req as { instruction?: unknown; tail?: unknown }
  if (typeof instruction !== "string" || instruction.length === 0) {
    return "the instruction is not a non-empty string"
  }
  if (tail !== undefined && !TAILS.has(tail)) return `unknown tail ${String(tail).slice(0, 40)}`
  return undefined
}

/** True when the provider of the snapshot says a parallel replay would collide. */
function forkUnsupported(snap: LivePrefixSnapshot): boolean {
  try {
    const id = snap.providerId ?? modelEntryOf(snap)?.providerId
    return id !== undefined && findProvider(id)?.forkUnsupported === true
  } catch {
    return false
  }
}

/**
 * The `maxTokens` of the fork. The frozen value was sized for the live input,
 * and the tail adds tokens. Near the context window, lower it by the tail
 * estimate (the snapshot estimator, else length / 4). `maxTokens` is not part
 * of the cached prefix, so no prefix byte changes. An unknown window keeps it.
 */
function forkMaxTokens(
  frozen: Frozen,
  messages: Message[],
  snap: LivePrefixSnapshot,
  entry: ModelEntry | undefined,
  instruction: string,
): number | undefined {
  const max = frozen.maxTokens
  const contextWindow = entry?.capabilities.contextWindow
  if (typeof max !== "number" || !contextWindow || contextWindow <= 0) return max
  // A merge tail adds only the instruction. The other tails add whole messages.
  const tailText =
    messages.length > frozen.messages.length
      ? JSON.stringify(messages.slice(frozen.messages.length))
      : instruction
  const tailTokens =
    estimateTokensForModel(snap.model, tailText, snap.providerId) ?? Math.ceil(tailText.length / 4)
  const inputTokens = (snap.liveInputTokens ?? snap.approxTokens) + tailTokens
  return Math.min(max, clampMaxOutputTokens({ modelMax: max, contextWindow, inputTokens }))
}

/**
 * The hash of the frozen part of the fork messages, as the history hash of
 * the snapshot. For a merge tail, the last frozen message counts without its
 * last block (the instruction). Bad shapes hash too: they never match.
 */
function frozenPartHash(
  messages: readonly Message[],
  frozenCount: number,
  merged: boolean,
): string {
  if (!merged) return historyPrefixHash(messages, frozenCount)
  const last = messages[frozenCount - 1]
  const content = last && Array.isArray(last.content) ? last.content.slice(0, -1) : last?.content
  return historyPrefixHash(
    [...messages.slice(0, frozenCount - 1), { ...last, content }] as Message[],
    frozenCount,
  )
}

/** The outcome of the privacy pass: the messages to send, or a refusal. */
type PassOutcome =
  | { messages: Message[] }
  | { kind: "privacy-blocked" | "prefix-changed"; detail: string }

/**
 * The `message.willSend` pass of a fork (fork API contract 2). The listener
 * gets the snapshot shape of a live send. The prefix hashes are taken before
 * the call, so an in-place edit is also seen. Only `messages` and `system`
 * are rewritable, so the tools cannot change. A throw fails closed.
 *
 * @param beforeSend - The `message.willSend` emitter of the core.
 * @param opts - The fork request.
 * @param frozenCount - The count of frozen messages (spec 5.3.5).
 * @param merged - True for a merge tail: the last frozen message holds the instruction.
 * @returns The messages to send, or the kind of the refusal.
 */
async function privacyPass(
  beforeSend: NonNullable<LifecyclePort["beforeSend"]>,
  opts: SendOptions,
  frozenCount: number,
  merged: boolean,
  purpose: string,
): Promise<PassOutcome> {
  const prefixHash = frozenPartHash(opts.messages, frozenCount, merged)
  const system0 = systemToSnapshot(opts.system)
  // The baseline goes through the same mapping, so an empty system list compares equal.
  const systemHash = snapshotPartHash(snapshotToSystem(system0, opts.system))
  try {
    const decision = await beforeSend({
      messages: opts.messages,
      system: system0,
      model: opts.model ?? "",
      ...(opts.selectedProviderId ? { providerId: opts.selectedProviderId } : {}),
      request: requestView(opts),
      fork: { purpose },
    })
    if (isDenied(decision) || decision.action !== "allow") {
      const reason = "reason" in decision ? decision.reason : ""
      return { kind: "privacy-blocked", detail: `message.willSend halted: ${reason}`.trim() }
    }
    const next = decision.payload.messages
    const system = snapshotToSystem(decision.payload.system, opts.system)
    if (snapshotPartHash(system) !== systemHash) {
      return { kind: "prefix-changed", detail: "message.willSend changed the frozen system" }
    }
    if (frozenPartHash(next, frozenCount, merged) !== prefixHash) {
      return { kind: "prefix-changed", detail: "message.willSend changed a frozen message" }
    }
    // The prefix of `next` has the frozen bytes, so it is sent as it is.
    return { messages: next }
  } catch (err) {
    return { kind: "privacy-blocked", detail: `message.willSend failed: ${errorText(err)}` }
  }
}

/** One fork on a committed snapshot. Never throws. */
async function runFork(
  holder: LiveSnapshotHolder,
  snap: LivePrefixSnapshot,
  req: LlmForkRequest,
  abandon: (inner: Promise<unknown>) => void,
  lifecycle?: LifecyclePort,
): Promise<LlmForkResult> {
  const started = performance.now()
  const entry = modelEntryOf(snap)
  const base = {
    text: "",
    prefixHash: snap.hash.all,
    model: snap.model,
    provider: snap.providerId ?? entry?.providerId ?? "",
    ...(snap.liveInputTokens !== undefined ? { liveInputTokens: snap.liveInputTokens } : {}),
  }
  const end = (kind: LlmForkKind, extra: Partial<LlmForkResult> = {}): LlmForkResult => ({
    ...base,
    kind,
    ok: kind === "ok",
    durationMs: Math.max(0, performance.now() - started),
    ...extra,
  })

  const problem = requestProblem(req)
  if (problem) return end("tail-invalid", { detail: problem })
  if (forkUnsupported(snap)) {
    return end("unsupported", { detail: "the provider transport does not allow a parallel replay" })
  }
  const stale = staleReason(holder, snap)
  if (stale) return end("stale-snapshot", { detail: stale })
  const prefixTokens = snap.liveInputTokens ?? snap.approxTokens
  const min = minPrefixOf(req, entry)
  if (prefixTokens < min) return end("prefix-too-small", { detail: `${prefixTokens} < ${min}` })

  let frozen: Frozen
  try {
    if (snapshotHashAll(snap) !== snap.hash.all) throw new Error("snapshot hash mismatch")
    frozen = JSON.parse(snap.json) as Frozen
  } catch (err) {
    return end("error", { reason: "transport", detail: `snapshot: ${errorText(err)}` })
  }
  const reply = holder.history?.()[snap.liveMessageCount]
  const messages = withTail(frozen.messages, req.tail ?? "with-last-reply", req.instruction, reply)
  if (typeof messages === "string") return end("tail-invalid", { detail: messages })

  const timeout = AbortSignal.timeout(clampTimeout(req.timeoutMs))
  const signal = AbortSignal.any(req.signal ? [timeout, req.signal] : [timeout])
  const abortEnd = (): LlmForkResult =>
    timeout.aborted && !req.signal?.aborted
      ? end("error", { reason: "timeout", detail: "timeout" })
      : end("aborted")
  if (signal.aborted) return abortEnd()
  let onAbort: (() => void) | undefined
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted")
    signal.addEventListener("abort", onAbort, { once: true })
  })

  const refs = holder.sendRefs()
  const maxTokens = forkMaxTokens(frozen, messages, snap, entry, req.instruction)
  const opts: SendOptions = {
    ...frozen,
    messages,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    auth: refs?.auth ?? { type: "api-key", token: "" },
    model: snap.model,
    ...(snap.providerId !== undefined ? { selectedProviderId: snap.providerId } : {}),
    ...(snap.credentialName !== undefined ? { credentialName: snap.credentialName } : {}),
    ...(refs?.networkClient ? { networkClient: refs.networkClient } : {}),
    // The same route as the live send. The overlay gives a fork its own wire
    // session id and the full history, and keeps no state for it.
    ...(refs?.proxySpeedup ? { proxySpeedup: refs.proxySpeedup } : {}),
    ...(refs?.diagnostics ? { diagnostics: refs.diagnostics } : {}),
    // Codec parity only: no inline tag handler runs on the fork output.
    ...(refs?.sideband ? { sideband: refs.sideband } : {}),
    signal,
  }
  let sendOpts = opts
  if (lifecycle?.beforeSend) {
    const merged = (req.tail ?? "with-last-reply") === "merge"
    // Bind: the real adapter's `beforeSend` reads `this` (`this.emitChain`).
    const beforeSend = lifecycle.beforeSend.bind(lifecycle)
    const pass = privacyPass(beforeSend, opts, frozen.messages.length, merged, req.purpose)
    const passed = await Promise.race([pass, aborted])
    if (passed === "aborted") return abortEnd()
    if ("kind" in passed) return end(passed.kind, { detail: passed.detail })
    const max = forkMaxTokens(frozen, passed.messages, snap, entry, req.instruction)
    sendOpts = {
      ...opts,
      messages: passed.messages,
      ...(max !== undefined ? { maxTokens: max } : {}),
    }
  }
  const send = holder.transport()
  const out = { streamed: "" }
  const run = runAsForkSend({ purpose: req.purpose }, () => drain(send(sendOpts), out))
  try {
    const outcome = await Promise.race([run, aborted])
    if (outcome === "aborted") {
      // The kind returns now. The port stays busy until the inner send settles.
      abandon(run)
      return abortEnd()
    }
    return resultOf(outcome, entry, end)
  } catch (err) {
    if (signal.aborted) return abortEnd()
    const part = partialTextOf(err, out.streamed, "fork")
    return end("error", { reason: causeOf(err), detail: errorText(err), ...part })
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Map a fork response to a result: text, usage, price, and the tool-call rule.
 * A `schema_enforcement_failed` response is an error. Its text and its tool
 * calls are not used, because the model output did not agree with its schema.
 * A response of a cut stream is an error too, also with a complete tool call.
 */
function resultOf(
  { response, streamed }: { response: StreamedResponse; streamed: string },
  entry: ModelEntry | undefined,
  end: (kind: LlmForkKind, extra?: Partial<LlmForkResult>) => LlmForkResult,
): LlmForkResult {
  if (isSchemaEnforcementFailed(response.stopReason, response.stopDetails?.type)) {
    return end("error", {
      reason: "other",
      detail: SCHEMA_ENFORCEMENT_FAILED_TAG,
      ...(response.stopReason ? { stopReason: response.stopReason } : {}),
    })
  }
  if (isCutStream(response)) {
    const part = partialTextOf(response, streamed, "fork")
    return end("error", { reason: "transport", detail: CUT_STREAM_TEXT, ...part })
  }
  const blocks: ContentBlock[] = response.blocks ?? []
  const textBlocks = blocks.filter((b) => b.type === "text")
  const text = textBlocks.length > 0 ? textBlocks.map((b) => b.text).join("") : streamed
  const usage = response.usage ? usageRecordToCanonical(response.usage) : undefined
  let costUsd: number | undefined
  try {
    const usd = entry && usage ? calculateUsageCost(usage, entry.pricing).totalUSD : undefined
    costUsd = usd !== undefined && Number.isFinite(usd) ? usd : undefined
  } catch {
    costUsd = undefined
  }
  const kind: LlmForkKind = blocks.some((b) => b.type === "tool_use") ? "tool-call" : "ok"
  return end(kind, {
    text,
    ...(usage ? { usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(response.stopReason ? { stopReason: response.stopReason } : {}),
  })
}

/** A result with nothing sent. */
function refusal(
  kind: LlmForkKind,
  snap?: LivePrefixSnapshot,
  error?: { reason: LlmForkErrorReason; detail: string },
): LlmForkResult {
  return {
    kind,
    ok: false,
    text: "",
    durationMs: 0,
    prefixHash: snap?.hash.all ?? "",
    model: snap?.model ?? "",
    provider: snap?.providerId ?? "",
    ...error,
  }
}

/**
 * The fork port getter of one core. The port holds the in-flight flag, so a
 * core has one fork at a time.
 *
 * @param holder - The snapshot holder of the core.
 * @param lifecycle - The lifecycle port of the core, read at each fork. Absent: no privacy pass.
 * @returns A getter of the one port of the core.
 */
export function liveForkPortOf(
  holder: LiveSnapshotHolder,
  lifecycle?: () => LifecyclePort | undefined,
): () => LiveForkPort {
  let busy = false
  const port: LiveForkPort = Object.freeze({
    available: () => {
      const snap = holder.current()
      if (!snap || staleReason(holder, snap)) return { ok: false }
      return {
        ok: true,
        prefixHash: snap.hash.all,
        approxTokens: snap.approxTokens,
        ageMs: Math.max(0, Date.now() - snap.capturedAt),
      }
    },
    forkLive: async (req: LlmForkRequest): Promise<LlmForkResult> => {
      const snap = holder.current()
      if (!snap) return refusal("no-snapshot")
      if (busy) return refusal("busy", snap)
      busy = true
      let inner: Promise<unknown> | undefined
      try {
        const abandon = (p: Promise<unknown>) => {
          inner = p
        }
        return await runFork(holder, snap, req, abandon, lifecycle?.())
      } catch (err) {
        return refusal("error", snap, { reason: "other", detail: errorText(err) })
      } finally {
        // An abandoned send (abort or timeout) keeps the port busy until it
        // settles, so a provider that ignores the signal never streams two forks.
        if (inner) {
          inner.then(
            () => (busy = false),
            () => (busy = false),
          )
        } else {
          busy = false
        }
      }
    },
  })
  return () => port
}
