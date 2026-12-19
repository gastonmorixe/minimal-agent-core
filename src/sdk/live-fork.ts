/**
 * The live fork of a core (memory summary spec 5.3.3 to 5.3.6): replay the
 * last live request (the snapshot of {@link LiveSnapshotHolder}) with one
 * instruction after it, through the same inner transport and credential.
 *
 * Rules:
 * - The frozen bytes are sent as they are. No rolling cache breakpoint runs
 *   again, and the tail gets no `cache_control` (spec 5.3.4 step 4).
 * - The send uses the transport UNDER the snapshot wrapper, so it commits no
 *   snapshot, and no `message.willSend` rewrites it (step 7).
 * - It never writes the live history, emits no core event and runs no tool.
 *   A `tool_use` block ends the fork with kind `"tool-call"` (step 10).
 * - The kinds follow the fork API contract (notes/fork-api-contract.md 1).
 *   A timeout is kind `"error"` with reason `"timeout"`.
 *   Phase 4 makes no `unsupported`, `privacy-blocked` or `prefix-changed`
 *   result: phase 5 adds the `message.willSend` pass.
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
import type { ContentBlock, Message } from "../llm/messages.ts"
import { findModel, findModelForProvider, type ModelEntry } from "../llm/model-registry.ts"
import { calculateUsageCost } from "../llm/pricing.ts"
import { transportSessionId } from "../llm/transport/canonical-send.ts"
import { runAsForkSend } from "../llm/transport/fork-send.ts"
import type { SendOptions, StreamedResponse } from "../llm/transport/types.ts"

import {
  historyPrefixHash,
  type LivePrefixSnapshot,
  type LiveSnapshotHolder,
  snapshotHashAll,
} from "./live-snapshot.ts"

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

/** Drain a send. Text deltas are kept for a response with no text blocks. */
async function drain(
  gen: AsyncGenerator<string, StreamedResponse, undefined>,
): Promise<{ response: StreamedResponse; streamed: string }> {
  let streamed = ""
  while (true) {
    const step = await gen.next()
    if (step.done) return { response: step.value, streamed }
    streamed += step.value
  }
}

/** The reason of a send error: `auth` or `transport`. */
function causeOf(err: unknown): LlmForkErrorReason {
  const e = err as { name?: unknown; status?: unknown } | undefined
  return e?.name === "AuthError" || e?.status === 401 ? "auth" : "transport"
}

/** One fork on a committed snapshot. Never throws. */
async function runFork(
  holder: LiveSnapshotHolder,
  snap: LivePrefixSnapshot,
  req: LlmForkRequest,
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
  const opts: SendOptions = {
    ...frozen,
    messages,
    auth: refs?.auth ?? { type: "api-key", token: "" },
    model: snap.model,
    ...(snap.providerId !== undefined ? { selectedProviderId: snap.providerId } : {}),
    ...(snap.credentialName !== undefined ? { credentialName: snap.credentialName } : {}),
    ...(refs?.networkClient ? { networkClient: refs.networkClient } : {}),
    ...(refs?.diagnostics ? { diagnostics: refs.diagnostics } : {}),
    // Codec parity only: no inline tag handler runs on the fork output.
    ...(refs?.sideband ? { sideband: refs.sideband } : {}),
    signal,
  }
  const send = holder.transport()
  const run = runAsForkSend({ purpose: req.purpose }, () => drain(send(opts)))
  try {
    const outcome = await Promise.race([run, aborted])
    if (outcome === "aborted") {
      run.catch(() => {})
      return abortEnd()
    }
    return resultOf(outcome, entry, end)
  } catch (err) {
    if (signal.aborted) return abortEnd()
    return end("error", { reason: causeOf(err), detail: errorText(err) })
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

/** Map a fork response to a result: text, usage, price, and the tool-call rule. */
function resultOf(
  { response, streamed }: { response: StreamedResponse; streamed: string },
  entry: ModelEntry | undefined,
  end: (kind: LlmForkKind, extra?: Partial<LlmForkResult>) => LlmForkResult,
): LlmForkResult {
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
 * @returns A getter of the one port of the core.
 */
export function liveForkPortOf(holder: LiveSnapshotHolder): () => LiveForkPort {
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
      try {
        return await runFork(holder, snap, req)
      } catch (err) {
        return refusal("error", snap, { reason: "other", detail: errorText(err) })
      } finally {
        busy = false
      }
    },
  })
  return () => port
}
