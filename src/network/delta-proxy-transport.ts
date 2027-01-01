/**
 * Core `NetworkClient` overlay that routes native Chat Completions streaming
 * requests through `minimal-agent-delta-proxy` without modifying any provider
 * plugin.
 *
 * Provider-neutral: uses only neutral constants and helpers from
 * `@minimal-agent/core/plugin-api/llm/delta-proxy`.
 *
 * @module network/delta-proxy-transport
 */

import { randomUUID } from "node:crypto"

import {
  type BuildDeltaEnvelopeOptions,
  buildDeltaEnvelope,
  commitDeltaTurn,
  DELTA_DEFAULT_PATH,
  DELTA_DONE_GRACE_MS,
  DELTA_PROXY_RESPONSE_HEADER,
  type DeltaChatRequestBody,
  DeltaProxyAuthError,
  type DeltaSessionState,
  deltaProxyHeaders,
  deltaScopeKey,
  getDeltaSession,
  inspectProxyAuthError,
  isMarkedUpstreamError,
  isRetryableDeltaConflict,
  isUserAbort,
  markDeltaDirty,
  normalizeDeltaEndpoint,
  openDeltaSession,
  type ProxySpeedupConfig,
  prefixBlame,
  resetDeltaSession,
  SHORT_GRACE,
  splitDeltaSseStream,
  stripDeltaHeaders,
  TURN_IN_FLIGHT_RETRY_MS,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"
import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"

import type { Diagnostics } from "../diagnostics/hub.ts"

import type { NetworkClient, NetworkRequestInput } from "./client.ts"
import { NetworkResponse } from "./types.ts"

const MAX_INLINE_RETRIES = 2

/** Options for {@link withDeltaProxyTransport}. */
export interface DeltaProxyTransportOptions {
  /** Delta proxy endpoint, optional key, and optional upstream override. */
  readonly proxy: ProxySpeedupConfig
  /** Canonical session id from `transportSessionId()`. */
  readonly sessionId: string
  /** Provider id of the current send (for tenant and scope isolation). */
  readonly providerId?: string
  /** True for live-fork sends (`currentForkSend() !== undefined`). */
  readonly isFork?: boolean
  /** Optional diagnostics handle for bypass and retry trace logs. */
  readonly diagnostics?: Diagnostics
  /** Injectable sleep for tests. Default: `abortableSleep` from plugin-api/utils/retry. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Injectable timeout signal factory for SSE grace tests. */
  readonly sseTimeout?: (ms: number) => AbortSignal
}

/**
 * Provider-neutral side-probe labels that must never own stream lifecycle or
 * pass through the delta-proxy overlay.
 */
export function isNonStreamSideProbeLabel(label: string): boolean {
  const lower = label.toLowerCase()
  return (
    lower.endsWith(".billing") ||
    lower.includes(".billing.") ||
    lower.endsWith(".quota.probe") ||
    lower.includes(".quota.probe.") ||
    lower.includes(".oauth.") ||
    lower.endsWith(".oauth") ||
    lower.endsWith(".compact") ||
    lower === "files.upload" ||
    lower.endsWith(".files.upload")
  )
}

/**
 * The URL of the proxy. A bad or refused endpoint is a permanent error, so the
 * agent loop does not retry it. Nothing is sent.
 */
function resolveEndpoint(opts: DeltaProxyTransportOptions): string {
  try {
    return normalizeDeltaEndpoint(opts.proxy.endpoint, DELTA_DEFAULT_PATH)
  } catch (err) {
    // The message of `normalizeDeltaEndpoint` does not show the value.
    const reason = err instanceof Error ? err.message : "delta-proxy: invalid endpoint URL"
    throw new ProviderError(`${reason}. Nothing was sent.`, opts.providerId ?? "delta-proxy", {
      retryable: false,
      errorClass: "permanent",
      code: "delta_proxy.bad_endpoint",
      hint: "Set proxySpeedup.endpoint (--proxy-speedup-endpoint) to an https URL, or to an http URL on localhost.",
    })
  }
}

/**
 * The upstream URL of one request: the override when it is for the provider of
 * this request, else the URL that the adapter sends to. A blank override is no
 * override.
 *
 * With no `X-Delta-Upstream` the proxy uses its default upstream, and the
 * credential would go there. So a value that is not an http(s) URL throws, and
 * nothing is sent.
 */
function resolveUpstream(opts: DeltaProxyTransportOptions, requestUrl: string): string {
  const { upstream, upstreamProviderId } = opts.proxy
  const applies = upstreamProviderId === undefined || upstreamProviderId === opts.providerId
  const override = applies ? upstream?.trim() : undefined
  const url = override || requestUrl.trim()
  if (URL.canParse(url) && /^https?:$/.test(new URL(url).protocol)) return url
  // The message does not show the value: a URL can hold a secret.
  throw new ProviderError(
    `delta-proxy: the ${override ? "upstream override" : "request URL"} is not an http(s) URL, so the request has no upstream. Nothing was sent.`,
    opts.providerId ?? "delta-proxy",
    {
      retryable: false,
      errorClass: "permanent",
      code: "delta_proxy.no_upstream",
      hint: "Set proxySpeedup.upstream (--proxy-speedup-upstream) to a full http(s) URL, or remove it.",
    },
  )
}

function utf8Stream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes)
      controller.close()
    },
  })
}

function buildWireHeaders(
  inputHeaders: Readonly<Record<string, string>> | undefined,
  proxy: { readonly key?: string; readonly upstream: string },
): Record<string, string> {
  const cleaned = stripDeltaHeaders(inputHeaders)
  let hasContentType = false
  for (const key of Object.keys(cleaned)) {
    const lower = key.toLowerCase()
    if (lower === "content-length" || lower === "content-encoding") {
      delete cleaned[key]
    } else if (lower === "content-type") {
      hasContentType = true
    }
  }
  if (!hasContentType) cleaned["content-type"] = "application/json"
  return {
    ...cleaned,
    ...deltaProxyHeaders(proxy),
  }
}

async function waitForPendingCommit(
  pending: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await pending
    return
  }
  if (signal.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError")
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    void pending.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
    )
  })
}

function parseChatPayload(
  body: string | Uint8Array | undefined,
): (DeltaChatRequestBody & { stream?: unknown }) | undefined {
  if (typeof body !== "string") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined
  }
  const obj = parsed as Record<string, unknown>
  if (!Array.isArray(obj.messages) || typeof obj.model !== "string") {
    return undefined
  }
  return obj as unknown as DeltaChatRequestBody & { stream?: unknown }
}

/**
 * Wrap a {@link NetworkClient} so primary streaming Chat Completions POST
 * requests are rewritten into delta-proxy envelopes and their SSE replies are
 * split cleanly for native adapters.
 *
 * Non-POST calls, side-probe labels, binary/non-JSON bodies, non-Chat JSON
 * bodies, and `stream !== true` requests pass straight through untouched.
 */
export function withDeltaProxyTransport(
  client: NetworkClient,
  opts: DeltaProxyTransportOptions,
): NetworkClient {
  const sleep = opts.sleep ?? abortableSleep
  const wrapper: NetworkClient = Object.create(client)
  // The generic codec keeps its state under the plain session id. The overlay
  // has its own key, so the two never share a prefix, a lock or a wait. The
  // `session_id` on the wire stays the plain id.
  const storeKey = `native\0${opts.sessionId}`

  wrapper.request = async (input: NetworkRequestInput): Promise<NetworkResponse> => {
    if (input.method !== "POST" || isNonStreamSideProbeLabel(input.label)) {
      return client.request(input)
    }
    const parsed = parseChatPayload(input.body)
    if (!parsed) {
      return client.request(input)
    }
    if (parsed.stream !== true) {
      opts.diagnostics?.debug(
        "delta-proxy.bypass-non-stream",
        `bypassing delta proxy for non-streaming request (${input.label})`,
      )
      return client.request(input)
    }

    const proxyUrl = resolveEndpoint(opts)
    const upstreamUrl = resolveUpstream(opts, input.url)
    const scopeKey = deltaScopeKey({
      providerId: opts.providerId,
      proxyUrl,
      upstreamUrl,
      model: parsed.model,
      headers: input.headers,
    })

    const prior = getDeltaSession(storeKey)
    if (!opts.isFork && prior?.inFlight && prior.replyComplete && prior.pendingCommit) {
      await waitForPendingCommit(prior.pendingCommit, input.signal)
    }

    const existing = getDeltaSession(storeKey)
    // A reply with no reader yet can be a live one, so it is never canceled here.
    // The new turn also cannot use the same wire session: the proxy lets it wait
    // for the open turn (up to 10 s), and then stores nothing for it.
    const forkedDueToInFlight = !opts.isFork && existing?.inFlight === true
    const isFork = opts.isFork === true || forkedDueToInFlight
    if (forkedDueToInFlight) {
      opts.diagnostics?.debug(
        "delta-proxy.fork-in-flight",
        `sending turn as fork with full history because another turn is in flight (${input.label})`,
      )
    }

    const forkTurnId = isFork ? randomUUID() : undefined
    const wireSessionId = isFork ? `${opts.sessionId}:fork:${forkTurnId}` : opts.sessionId
    const ownerId = isFork ? undefined : randomUUID()

    let state: DeltaSessionState | undefined
    let acquiredLock = false
    if (!isFork) {
      state = openDeltaSession(storeKey, scopeKey)
      state.inFlight = true
      state.inFlightOwner = ownerId
      state.replyComplete = false
      state.pendingCommit = undefined
      acquiredLock = true
    }

    const wireHeaders = buildWireHeaders(input.headers, {
      ...(opts.proxy.key ? { key: opts.proxy.key } : {}),
      upstream: upstreamUrl,
    })

    const fullMessages = parsed.messages as unknown[]
    let envelopeOpts: BuildDeltaEnvelopeOptions = isFork ? { forceFull: true } : {}
    let handedToStream = false
    let matchedPrefixLen = 0
    let uploadedMedia = new Map<string, string>()

    try {
      let rawRes: NetworkResponse | undefined

      for (let attempt = 0; attempt <= MAX_INLINE_RETRIES; attempt++) {
        const turnId = attempt === 0 && forkTurnId ? forkTurnId : randomUUID()
        const envelope = buildDeltaEnvelope(
          parsed,
          wireSessionId,
          turnId,
          isFork ? undefined : state,
          envelopeOpts,
        )
        matchedPrefixLen = envelope.prefix_len
        uploadedMedia = new Map(envelope.media.map((m) => [m.sha256, m.media_type]))

        rawRes = await client.request({
          ...input,
          url: proxyUrl,
          headers: wireHeaders,
          body: JSON.stringify(envelope),
        })

        if (rawRes.ok) break

        const bodyText = await rawRes.text()
        // Known limit: an older proxy does not mark a 401 of the provider. That
        // 401 stops here too, with no OAuth refresh, because it looks the same
        // as a 401 of the proxy or of a gateway.
        if (rawRes.status === 401 && !isMarkedUpstreamError(bodyText, rawRes.headers)) {
          const proxyAuth = inspectProxyAuthError(rawRes.status, bodyText, rawRes.headers)
          throw new DeltaProxyAuthError(
            proxyAuth.isProxyAuth
              ? proxyAuth.message
              : "the reply is not from the provider. A gateway in front of the proxy can send it",
            opts.providerId ?? "delta-proxy",
          )
        }

        const conflict = isRetryableDeltaConflict(rawRes.status, bodyText)
        if (attempt < MAX_INLINE_RETRIES && conflict.retryable) {
          if (rawRes.status === 409 && conflict.code === "turn_in_flight") {
            if (attempt === 0) {
              await sleep(TURN_IN_FLIGHT_RETRY_MS, input.signal)
              continue
            }
          } else if (rawRes.status === 422 && conflict.code === "media_missing" && attempt === 0) {
            if (state && state.inFlightOwner === ownerId) state.sentMedia.clear()
            envelopeOpts = { forceFull: false, forceResendMedia: true }
            continue
          } else {
            if (!isFork && state && state.inFlightOwner === ownerId) resetDeltaSession(state)
            envelopeOpts = { forceFull: true, forceResendMedia: true }
            continue
          }
        }

        if (rawRes.status === 409 && conflict.code === "turn_in_flight") {
          opts.diagnostics?.debug(
            "delta-proxy.turn-in-flight",
            `the proxy still has a turn in flight after ${attempt} retries (${input.label})`,
          )
        }
        if (acquiredLock) {
          const fromProvider = isMarkedUpstreamError(bodyText, rawRes.headers)
          const blame = prefixBlame(rawRes.status, [conflict.code], fromProvider)
          markDeltaDirty(storeKey, { matchedPrefixLen, uploadedMedia, blame, ownerId })
          acquiredLock = false
        }
        const errHeaders = new Headers(rawRes.headers)
        errHeaders.delete("content-encoding")
        errHeaders.delete("content-length")
        return new NetworkResponse({
          status: rawRes.status,
          headers: errHeaders,
          body: utf8Stream(bodyText),
          transport: rawRes.transport,
        })
      }

      if (!rawRes || !rawRes.ok) {
        throw new Error("delta-proxy: request ended without a response")
      }

      const isProxyResponse = rawRes.headers.get(DELTA_PROXY_RESPONSE_HEADER) !== null
      const useShortGrace = !isProxyResponse || state?.noDeltaDone === true
      const graceOpts = {
        ...(useShortGrace ? SHORT_GRACE : { graceMs: DELTA_DONE_GRACE_MS }),
        ...(opts.sseTimeout ? { timeout: opts.sseTimeout } : {}),
      }

      const split = splitDeltaSseStream({
        rawBody: rawRes.body,
        contentEncoding: rawRes.headers.get("content-encoding"),
        isProxyResponse,
        signal: input.signal,
        graceOpts,
        providerId: opts.providerId,
        onReplyComplete: () => {
          if (isFork) return
          const current = getDeltaSession(storeKey)
          if (current && current.inFlightOwner === ownerId) {
            current.replyComplete = true
          }
        },
        onComplete: (result) => {
          if (isFork) return
          const current = getDeltaSession(storeKey)
          if (!current || current.inFlightOwner !== ownerId) return
          if (result.deltaDone) {
            commitDeltaTurn(storeKey, fullMessages, result.deltaDone, {
              uploadedMedia,
              matchedPrefixLen,
              expectedAssistantText: result.streamedText,
              expectedToolCalls: result.streamedToolCalls,
              ownerId,
            })
          } else {
            markDeltaDirty(storeKey, {
              matchedPrefixLen,
              uploadedMedia,
              blame: result.blame,
              notProxy: !isProxyResponse,
              ownerId,
            })
            const after = getDeltaSession(storeKey)
            if (after && isProxyResponse && result.graceExpired) {
              after.noDeltaDone = true
            }
          }
        },
      })

      handedToStream = true
      const live = getDeltaSession(storeKey)
      if (!isFork && live && live.inFlight && live.inFlightOwner === ownerId) {
        live.pendingCommit = split.done
      }

      const outHeaders = new Headers(rawRes.headers)
      outHeaders.delete("content-encoding")
      outHeaders.delete("content-length")
      return new NetworkResponse({
        status: rawRes.status,
        headers: outHeaders,
        body: split.downstreamBody,
        transport: rawRes.transport,
      })
    } catch (err) {
      // No answer of the provider: a network error, a stop, or a refused proxy key.
      if (acquiredLock && !handedToStream) {
        const blame = isUserAbort(input.signal) ? undefined : "none"
        markDeltaDirty(storeKey, { matchedPrefixLen, uploadedMedia, blame, ownerId })
      }
      throw err
    }
  }

  return wrapper
}
