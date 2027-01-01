/**
 * The live prefix snapshot (memory summary spec 5.3): a frozen copy of the
 * last live request that the transport sent with success.
 *
 * {@link withLiveSnapshot} sits inside the lifecycle wrapper, so it sees the
 * final `SendOptions`, after `message.willSend`. It serializes the request
 * when the call starts, and commits it only when the inner call returns with
 * no throw, for a `"conversation"` request (or one with no `requestType`).
 * The holder keeps one snapshot per `AgentCore`. The core clears it on each
 * non-append change to history (spec 5.3.2 rule 7).
 *
 * The snapshot keeps JSON text, never an object reference. A later change to
 * the live history can not change it.
 *
 * @module sdk/live-snapshot
 */

import { createHash } from "node:crypto"

import type { Message } from "../llm/messages.ts"
import { estimateTokensForModel } from "../llm/token-estimate.ts"
import { transportSessionId } from "../llm/transport/canonical-send.ts"
import { selectedTransport } from "../llm/transport/select-transport.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import type { SidebandApi } from "../sideband/types.ts"

import type { LifecyclePort } from "./lifecycle.ts"
import { withSessionSideband, wrapTransportWithLifecycle } from "./with-lifecycle-send.ts"

/** The frozen copy of one live request (spec 5.3.2). */
export interface LivePrefixSnapshot {
  readonly v: 1
  /** The session id that the transport sent with (scope sid, else process sid). */
  readonly sid: string
  /** Epoch ms when the committed call started. */
  readonly capturedAt: number
  /** The count of commits of this holder, 1 for the first. */
  readonly round: number
  readonly model: string
  readonly providerId?: string
  readonly credentialName?: string
  /** JSON text of the frozen fields (spec 5.3.2 `FrozenSend`). Parsed at replay. */
  readonly json: string
  /** Number of messages in `json` (after `message.willSend`). */
  readonly messageCount: number
  /**
   * Length of the core history when the call started, before
   * `message.willSend`. The final reply, if any, is at this index in live
   * history. Without a history source: {@link messageCount}.
   */
  readonly liveMessageCount: number
  /**
   * Sha256 hex of the JSON of the first {@link liveMessageCount} messages of
   * the core history. A fork refuses when that prefix changed in place.
   * Absent without a history source.
   */
  readonly historyHash?: string
  /** Sha256 hex of the JSON of each part. An absent part hashes the empty string. */
  readonly hash: { system: string; tools: string; messages: string; all: string }
  /** Token estimate of `json` without the metadata of tool results, which no provider gets. */
  readonly approxTokens: number
  /** cacheRead + input + cacheWrite of the committed live call. Used by the probe. */
  readonly liveInputTokens?: number
}

/** The `SendOptions` fields kept in `json`. Every other field is dropped. */
const FROZEN_KEYS = [
  "system",
  "tools",
  "messages",
  "maxTokens",
  "stream",
  "requestType",
  "thinking",
  "outputConfig",
  "temperature",
  "speed",
  "serviceTier",
] as const satisfies readonly (keyof SendOptions)[]

/** Size guard (spec 5.3.2 rule 8): a larger `json` is not kept. */
export const LIVE_SNAPSHOT_MAX_CHARS = 8 * 1024 * 1024

/** A serialized request, taken when the call starts. */
interface Candidate {
  readonly epoch: number
  /** Start order. A later start wins over an earlier one. */
  readonly seq: number
  readonly capturedAt: number
  readonly opts: SendOptions
  readonly json: string
  readonly parts: Readonly<Partial<Record<(typeof FROZEN_KEYS)[number], string>>>
  readonly liveMessageCount: number
  readonly historyHash?: string
}

/**
 * The live objects of the committed send that `json` does not keep. A fork
 * sends with them. They are references, never serialized.
 */
export interface LiveSendRefs {
  readonly auth: SendOptions["auth"]
  readonly networkClient?: SendOptions["networkClient"]
  /** With the upstream binding of the live send. It holds the proxy key, so it is not in `json`. */
  readonly proxySpeedup?: SendOptions["proxySpeedup"]
  readonly diagnostics?: SendOptions["diagnostics"]
  readonly sideband?: SendOptions["sideband"]
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

/**
 * The hash of one frozen part, the same as `hash.system` and `hash.tools`:
 * sha256 of its JSON, or of the empty string when the part is absent.
 *
 * @param value - The part value.
 * @returns Sha256 hex.
 */
export function snapshotPartHash(value: unknown): string {
  return sha256(value === undefined ? "" : JSON.stringify(value))
}

/**
 * The `hash.all` of a snapshot: the frozen JSON with the target.
 *
 * @param s - The snapshot fields that the hash covers.
 * @returns Sha256 hex.
 */
export function snapshotHashAll(
  s: Pick<LivePrefixSnapshot, "model" | "providerId" | "credentialName" | "json">,
): string {
  return sha256(JSON.stringify([s.model, s.providerId ?? null, s.credentialName ?? null, s.json]))
}

/**
 * The history hash of the first `count` messages.
 *
 * @param history - The core history.
 * @param count - The prefix length.
 * @returns Sha256 hex of the JSON of the prefix.
 */
export function historyPrefixHash(history: readonly Message[], count: number): string {
  return sha256(JSON.stringify(history.slice(0, count)))
}

/** Serialize the frozen fields one time. The parts make `json` and the hashes. */
function serialize(opts: SendOptions): Pick<Candidate, "json" | "parts"> {
  const parts: Partial<Record<(typeof FROZEN_KEYS)[number], string>> = {}
  const fields: string[] = []
  for (const key of FROZEN_KEYS) {
    const text = opts[key] === undefined ? undefined : JSON.stringify(opts[key])
    if (text === undefined) continue
    parts[key] = text
    fields.push(`${JSON.stringify(key)}:${text}`)
  }
  return { json: `{${fields.join(",")}}`, parts }
}

/**
 * The text that `approxTokens` counts: `json` with no `outcome` and no
 * `sideband` on the `tool_result` blocks of the messages. No encoder sends
 * these two keys (`wireBlock` in plugin-api `llm/canonical-messages.ts`).
 * A key with the same name in a tool input or in a text still counts.
 *
 * It parses the frozen messages, so the live objects do not change. On an
 * error it gives `json`: an estimate must never break a send.
 */
function estimateText({ json, parts }: Pick<Candidate, "json" | "parts">): string {
  const text = parts.messages
  if (text === undefined) return json
  try {
    const messages = JSON.parse(text) as Message[]
    let changed = false
    for (const { content } of messages) {
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type !== "tool_result" || !(block.outcome || block.sideband)) continue
        delete block.outcome
        delete block.sideband
        changed = true
      }
    }
    return changed ? json.replace(text, () => JSON.stringify(messages)) : json
  } catch {
    return json
  }
}

/** cacheRead + input + cacheWrite of a response. Absent with no usage. */
function inputTokensOf(response: StreamedResponse | undefined): number | undefined {
  const u = response?.usage
  if (!u) return undefined
  return (
    (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  )
}

/**
 * The one snapshot of a core. {@link clear} also drops each candidate that
 * started before it, so a call that runs across a clear commits nothing.
 */
export class LiveSnapshotHolder {
  private snapshot: LivePrefixSnapshot | undefined
  private refs: LiveSendRefs | undefined
  private epoch = 0
  private commits = 0
  private starts = 0
  private lastCommittedSeq = 0
  /** The transport under the snapshot wrapper. A fork sends with it. */
  private rawTransport: TransportFn = selectedTransport

  /**
   * Make an empty holder.
   *
   * @param history - The core history (pre-hook). Absent: no stale guard.
   */
  constructor(readonly history?: () => readonly Message[]) {}

  /** The committed snapshot, or `undefined` when there is none. */
  current(): LivePrefixSnapshot | undefined {
    return this.snapshot
  }

  /** The live objects of the committed send, or `undefined` with no snapshot. */
  sendRefs(): LiveSendRefs | undefined {
    return this.snapshot ? this.refs : undefined
  }

  /** The transport under the snapshot wrapper: it commits nothing. */
  transport(): TransportFn {
    return this.rawTransport
  }

  /**
   * Set the transport under the snapshot wrapper ({@link withLiveSnapshot} calls it).
   *
   * @param raw - The inner transport.
   */
  bindTransport(raw: TransportFn): void {
    this.rawTransport = raw
  }

  /** Drop the snapshot and each candidate in flight (a non-append change to history). */
  clear(): void {
    this.snapshot = undefined
    this.refs = undefined
    this.epoch++
  }

  /**
   * Clear when a history repair changed history, then pass its result on.
   *
   * @param result - `true` or a non-empty list: history changed.
   * @returns `result`, unchanged.
   */
  clearIfChanged<T extends boolean | readonly unknown[]>(result: T): T {
    if (result === true || (Array.isArray(result) && result.length > 0)) this.clear()
    return result
  }

  /**
   * Serialize a request when its call starts. Snapshot code never breaks a
   * send: a serialize failure (a BigInt, a cycle) gives no candidate.
   *
   * @param opts - The final send options.
   * @returns The candidate to give to {@link commit}, or `undefined`.
   */
  start(opts: SendOptions): Candidate | undefined {
    try {
      const history = this.history?.()
      const liveMessageCount = history ? history.length : opts.messages.length
      return {
        epoch: this.epoch,
        seq: ++this.starts,
        capturedAt: Date.now(),
        opts,
        ...serialize(opts),
        liveMessageCount,
        ...(history ? { historyHash: historyPrefixHash(history, liveMessageCount) } : {}),
      }
    } catch {
      return undefined
    }
  }

  /**
   * Commit a candidate after its call returned with no throw. A candidate
   * from before a {@link clear} commits nothing. A candidate above the size
   * guard drops the old snapshot, because it is no longer the last request.
   *
   * @param c - The candidate from {@link start}.
   * @param response - The response of the call.
   */
  commit(c: Candidate, response: StreamedResponse | undefined): void {
    if (c.epoch !== this.epoch) return
    // Two sends in flight: the later START wins, also when it ends first.
    if (c.seq <= this.lastCommittedSeq) return
    this.lastCommittedSeq = c.seq
    if (c.json.length > LIVE_SNAPSHOT_MAX_CHARS) {
      this.snapshot = undefined
      this.refs = undefined
      return
    }
    const model = c.opts.model ?? ""
    const providerId = c.opts.selectedProviderId
    const liveInputTokens = inputTokensOf(response)
    const credentialName = c.opts.credentialName
    const counted = estimateText(c)
    this.commits++
    this.refs = {
      auth: c.opts.auth,
      ...(c.opts.networkClient ? { networkClient: c.opts.networkClient } : {}),
      ...(c.opts.proxySpeedup ? { proxySpeedup: c.opts.proxySpeedup } : {}),
      ...(c.opts.diagnostics ? { diagnostics: c.opts.diagnostics } : {}),
      ...(c.opts.sideband ? { sideband: c.opts.sideband } : {}),
    }
    this.snapshot = {
      v: 1,
      sid: transportSessionId(),
      capturedAt: c.capturedAt,
      round: this.commits,
      model,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(credentialName !== undefined ? { credentialName } : {}),
      json: c.json,
      messageCount: c.opts.messages.length,
      liveMessageCount: c.liveMessageCount,
      ...(c.historyHash !== undefined ? { historyHash: c.historyHash } : {}),
      hash: {
        system: sha256(c.parts.system ?? ""),
        tools: sha256(c.parts.tools ?? ""),
        messages: sha256(c.parts.messages ?? ""),
        all: snapshotHashAll({ model, providerId, credentialName, json: c.json }),
      },
      approxTokens:
        estimateTokensForModel(model, counted, providerId) ?? Math.ceil(counted.length / 4),
      ...(liveInputTokens !== undefined ? { liveInputTokens } : {}),
    }
  }
}

/** True for a live conversation request (spec 5.3.1 commit rule). */
const isLive = (opts: SendOptions): boolean =>
  opts.requestType === undefined || opts.requestType === "conversation"

/**
 * Wrap a transport so each live request that returns with no throw becomes
 * the snapshot of `holder`. The request and the stream do not change. A call
 * that throws, or that the consumer stops early, commits nothing.
 *
 * @param inner - The transport that sends the request.
 * @param holder - The snapshot holder of the core.
 * @returns The wrapped transport.
 */
export function withLiveSnapshot(inner: TransportFn, holder: LiveSnapshotHolder): TransportFn {
  holder.bindTransport(inner)
  return async function* liveSnapshotSend(opts: SendOptions) {
    const candidate = isLive(opts) ? holder.start(opts) : undefined
    const response = yield* inner(opts)
    if (candidate) holder.commit(candidate, response)
    return response
  }
}

/**
 * The live send chain of a core (spec 5.3.1):
 * `withSessionSideband(wrapTransportWithLifecycle(withLiveSnapshot(sendFn, holder), lifecycle), sideband)`.
 * The snapshot sees the request after `message.willSend`.
 *
 * @param sendFn - The core transport. Absent: the selected transport.
 * @param sideband - The session sideband API, if any.
 * @param lifecycle - The lifecycle port of the core.
 * @param holder - The snapshot holder of the core.
 * @returns The transport that the core sends with.
 */
export function liveSendChain(
  sendFn: TransportFn | undefined,
  sideband: SidebandApi | undefined,
  lifecycle: LifecyclePort,
  holder: LiveSnapshotHolder,
): TransportFn {
  const inner = withLiveSnapshot(sendFn ?? selectedTransport, holder)
  return withSessionSideband(wrapTransportWithLifecycle(inner, lifecycle), sideband)
}
