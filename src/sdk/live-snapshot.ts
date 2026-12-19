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

import { estimateTokensForModel } from "../llm/token-estimate.ts"
import { selectedTransport } from "../llm/transport/select-transport.ts"
import type { SendOptions, StreamedResponse, TransportFn } from "../llm/transport/types.ts"
import type { SidebandApi } from "../sideband/types.ts"

import type { LifecyclePort } from "./lifecycle.ts"
import { withSessionSideband, wrapTransportWithLifecycle } from "./with-lifecycle-send.ts"

/** The frozen copy of one live request (spec 5.3.2). */
export interface LivePrefixSnapshot {
  readonly v: 1
  /** The session id of the send's diagnostics handle. Empty when it has none. */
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
  /** Number of messages in `json`. The final reply, if any, is at this index in live history. */
  readonly messageCount: number
  /** Sha256 hex of the JSON of each part. An absent part hashes the empty string. */
  readonly hash: { system: string; tools: string; messages: string; all: string }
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
  readonly capturedAt: number
  readonly opts: SendOptions
  readonly json: string
  readonly parts: Readonly<Partial<Record<(typeof FROZEN_KEYS)[number], string>>>
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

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
  private epoch = 0
  private commits = 0

  /** The committed snapshot, or `undefined` when there is none. */
  current(): LivePrefixSnapshot | undefined {
    return this.snapshot
  }

  /** Drop the snapshot and each candidate in flight (a non-append change to history). */
  clear(): void {
    this.snapshot = undefined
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
   * Serialize a request when its call starts.
   *
   * @param opts - The final send options.
   * @returns The candidate to give to {@link commit}.
   */
  start(opts: SendOptions): Candidate {
    return { epoch: this.epoch, capturedAt: Date.now(), opts, ...serialize(opts) }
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
    if (c.json.length > LIVE_SNAPSHOT_MAX_CHARS) {
      this.snapshot = undefined
      return
    }
    const model = c.opts.model ?? ""
    const providerId = c.opts.selectedProviderId
    const liveInputTokens = inputTokensOf(response)
    this.commits++
    this.snapshot = {
      v: 1,
      sid: c.opts.diagnostics?.sessionId ?? "",
      capturedAt: c.capturedAt,
      round: this.commits,
      model,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(c.opts.credentialName !== undefined ? { credentialName: c.opts.credentialName } : {}),
      json: c.json,
      messageCount: c.opts.messages.length,
      hash: {
        system: sha256(c.parts.system ?? ""),
        tools: sha256(c.parts.tools ?? ""),
        messages: sha256(c.parts.messages ?? ""),
        all: sha256(JSON.stringify([model, providerId ?? null, c.json])),
      },
      approxTokens:
        estimateTokensForModel(model, c.json, providerId) ?? Math.ceil(c.json.length / 4),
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
