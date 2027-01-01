import { randomUUID } from "node:crypto"

import { Severity } from "../bus/diagnostic-bus.ts"
import { loadUserConfig } from "../config/config.ts"
import { type Diagnostics, processDiagnostics } from "../diagnostics/hub.ts"
import { emitTyped } from "../diagnostics/typed.ts"
import { resolveNetDbgEnabled } from "../logging/net-dbg.ts"
import { resolveNetDbgRetention } from "../logging/net-dbg-retention.ts"

import { networkActivityObserver } from "./activity-observer.ts"
import { applyPreferredDnsResultOrder } from "./dns-order.ts"
import { FetchTransport } from "./fetch-transport.ts"
import { Http2FallbackCache } from "./http2-fallback-cache.ts"
import { Http2Transport } from "./http2-transport.ts"
import { Http3NegotiationCache } from "./http3-cache.ts"
import { Http3Transport } from "./http3-transport.ts"
import { createNetDebugObserver } from "./net-dbg-observer.ts"
import { http2FallbackPolicy } from "./policies/h2-fallback.ts"
import { http3OpportunisticPolicy } from "./policies/h3-opportunistic.ts"
import { TestTransport } from "./test-transport.ts"
import {
  type NetworkObserver,
  type NetworkPolicy,
  type NetworkProtocol,
  type NetworkRequest,
  NetworkResponse,
  type NetworkTransport,
  type WebSocketPool,
} from "./types.ts"
import { WebSocketTransport } from "./ws-transport.ts"

export interface NetworkClientOptions {
  primary: NetworkTransport
  fallback?: NetworkTransport
  observers?: NetworkObserver[]
  allowFetchFallback?: boolean
  /**
   * Additional transports keyed by `NetworkProtocol`. When a request
   * carries `protocol: "h3"` (typically pinned by
   * {@link http3OpportunisticPolicy}), the client routes to
   * `transports.get("h3")` instead of `primary`. Missing entries
   * fall through to `primary`.
   *
   * The protocol values match {@link NetworkProtocol}, NOT the
   * transport ids (`"http3"`, `"http2"`, ...) — same convention as
   * `req.protocol` on the wire.
   */
  transports?: Map<NetworkProtocol, NetworkTransport>
  /**
   * Transport for plaintext `http://` requests. The default HTTP/2 transport
   * connects with h2c prior-knowledge, which a plain HTTP/1.1 server (LM Studio,
   * vLLM, a local proxy) never answers, so the stream hangs. When this is set,
   * any `http://` (non-TLS) URL is routed here instead of `primary`. `https://`
   * traffic is unaffected. Set to a {@link FetchTransport} in the default client;
   * omit (or pin `MINIMAL_AGENT_TRANSPORT`) to disable the auto-route.
   */
  plaintextHttpTransport?: NetworkTransport
  /**
   * Middleware applied to each request in registration order.
   * `onRequest` runs outer→inner, `wrap` nests outer-around-inner,
   * `onResponse` runs inner→outer (LIFO so the outermost policy
   * sees the final substituted response). See {@link NetworkPolicy}.
   */
  policies?: NetworkPolicy[]
  /**
   * Runtime-level diagnostics handle, for requests that carry no
   * `diagnostics` of their own. Absent: such requests report nothing.
   */
  diagnostics?: Diagnostics
}

export type NetworkRequestInput = Omit<NetworkRequest, "id" | "transportHint"> & {
  id?: string
}

/** Transport-agnostic network client with observers and fallback control. */
export class NetworkClient {
  /**
   * The WebSocket pool, only when a {@link WebSocketTransport} is registered.
   * Absent means that a `protocol: "ws"` pin goes to the primary transport, so
   * a caller must look here first.
   */
  readonly webSockets?: WebSocketPool
  private readonly primary: NetworkTransport
  private readonly fallback?: NetworkTransport
  /**
   * Copy-on-write list in a holder. {@link withRequestDiagnostics} builds a
   * view with `Object.create(client)`, so a plain field assignment through
   * the view would not reach the client. The holder is shared by both.
   */
  private readonly observers: { current: readonly NetworkObserver[] }
  private readonly allowFetchFallback: boolean
  private readonly transports: Map<NetworkProtocol, NetworkTransport>
  private readonly plaintextHttpTransport?: NetworkTransport
  private readonly policies: NetworkPolicy[]
  private readonly diagnostics: Diagnostics | undefined

  constructor(opts: NetworkClientOptions) {
    this.primary = opts.primary
    this.fallback = opts.fallback
    this.observers = { current: [...(opts.observers ?? [])] }
    this.allowFetchFallback = opts.allowFetchFallback ?? false
    this.transports = opts.transports ?? new Map()
    const ws = this.transports.get("ws")
    if (ws instanceof WebSocketTransport) this.webSockets = ws
    this.plaintextHttpTransport = opts.plaintextHttpTransport
    this.policies = opts.policies ?? []
    this.diagnostics = opts.diagnostics
  }

  async request(input: NetworkRequestInput): Promise<NetworkResponse> {
    let req: NetworkRequest = {
      ...input,
      id: input.id ?? randomUUID(),
      transportHint: this.primary.id,
    }

    // 1. Pre-flight: run `onRequest` policies in registration order.
    //    Each may rewrite `req`. We notify observers AFTER policies
    //    so the captured req matches what actually goes on the wire.
    for (const policy of this.policies) {
      if (!policy.onRequest) continue
      const out = await policy.onRequest(req)
      if (out) req = { ...out, id: req.id, transportHint: req.transportHint }
    }
    // Stamp the transport that is ABOUT TO serve this request before
    // observers see it. Without this, an explicit protocol pin still
    // reported the process-wide primary (e.g. fetch) in net-dbg.
    //
    // This is an attempt label, not a fact about the wire: the ALPN policy
    // can still downgrade h2→http/1.1 below, and the outer fallback branch
    // can still swap in `fallback`. net-dbg therefore records it as
    // `transportAttempted` and names the file `<label>-attempt-NNN`, while
    // the authoritative `transport.protocol` / `transport.fallbackUsed`
    // land on the res-meta after the response exists
    // (IMPROVEMENTS.md item 2).
    req = {
      ...req,
      transportHint: this.transportFor(req).id,
    }
    this.notifyRequest(req)

    // 2. Build the inner "do one round-trip" thunk. Knows about
    //    transport selection, fetch fallback, and observer fan-out;
    //    DOES NOT know about policy chains (so wrap()'s retry path
    //    can re-invoke this thunk without re-running policies).
    const fire = async (current: NetworkRequest): Promise<NetworkResponse> => {
      const transport = this.transportFor(current)
      const carried: NetworkRequest = {
        ...current,
        transportHint: transport.id,
      }
      try {
        const response = await transport.request(carried)
        return this.tapResponse(carried, response)
      } catch (err) {
        if (this.shouldFallback(carried, transport)) {
          const fb = await this.fallback!.request({
            ...carried,
            transportHint: this.fallback!.id,
          })
          // Tier 1 ("outer") fallback: a primary-transport ERROR swapped the
          // serving transport. Tier 2 (the ALPN policy downgrade) sets this
          // flag on the response it produced, inside `http2FallbackPolicy.wrap`
          // — its retry succeeds, so control never reaches this branch. Both
          // tiers mean the same thing to a reader: the first attempt was
          // discarded (see `NetworkTransportInfo.fallbackUsed`).
          fb.transport.fallbackUsed = true
          this.noteFallback(carried, transport, err)
          return this.tapResponse(carried, fb)
        }
        throw err
      }
    }

    // 3. Wrap the inner thunk in any `wrap()` policies (LIFO nesting:
    //    earlier policies become outer scopes). Each policy receives
    //    a `run(override?)` that re-fires the inner thunk with a
    //    (possibly modified) request — but does NOT re-run policies.
    const wrapped = this.policies.reduceRight<(req: NetworkRequest) => Promise<NetworkResponse>>(
      (inner, policy) => {
        if (!policy.wrap) return inner
        return (currentReq) => policy.wrap!(currentReq, (override) => inner(override ?? currentReq))
      },
      fire,
    )

    try {
      // 4. Run the wrapped chain. The outermost wrap (== first in
      //    registration order) sees `req`; each `wrap` decides whether
      //    to call the next layer with its own override.
      let response = await wrapped(req)

      // 5. Post-flight: `onResponse` policies run in LIFO order. Each
      //    may substitute the response (e.g. AuthRefreshPolicy swaps
      //    a 401 for a retried 200). The substitution becomes input
      //    to the next-outer policy.
      for (let i = this.policies.length - 1; i >= 0; i--) {
        const policy = this.policies[i]
        if (!policy?.onResponse) continue
        const out = await policy.onResponse(req, response, (next) => fire(next))
        if (out) response = out
      }

      this.notifyResponse(req, response)
      req.lifecycle?.onResponse?.(response)
      return response
    } catch (err) {
      this.notifyError(req, err)
      req.lifecycle?.onError?.(err)
      throw err
    }
  }

  /**
   * Resolve which transport handles `req` based on its `protocol`
   * field. Falls back to `primary` when no transport is registered
   * for the requested protocol — keeps callers safe when a policy
   * pins h3 but the client owner didn't register an h3 transport.
   */
  private transportFor(req: NetworkRequest): NetworkTransport {
    if (req.protocol) {
      const t = this.transports.get(req.protocol)
      if (t) return t
    }
    // Plaintext http:// can't be served by the h2c-prior-knowledge primary
    // transport (it hangs waiting for an HTTP/2 preface a plain HTTP/1.1 server
    // never sends). Route it to the HTTP/1.1 transport when one is configured.
    // An explicit protocol pin above still wins. `https://` is untouched.
    if (this.plaintextHttpTransport && isPlaintextHttp(req.url)) {
      return this.plaintextHttpTransport
    }
    return this.primary
  }

  /**
   * Add an observer at run time. It runs after every observer already on the
   * client, so the net-dbg capture records a chunk before a later observer
   * sees it.
   *
   * The observer gets the live request and the same chunk bytes the consumer
   * reads, and an exception from it breaks the request. Use this for trusted
   * host code only. Wrap plugin code with `createWireObserver`
   * (`./wire-observer.ts`), which copies the data and contains exceptions.
   *
   * @returns A function that removes the observer. Calling it twice is safe.
   */
  addObserver(observer: NetworkObserver): () => void {
    this.observers.current = [...this.observers.current, observer]
    return () => {
      this.observers.current = this.observers.current.filter((o) => o !== observer)
    }
  }

  preconnect(origin: string): Promise<void> | void {
    return this.primary.preconnect?.(origin)
  }

  /**
   * Close every distinct configured transport.
   *
   * Why a Set: with always-registered h2 + optional h3/plaintext, the same
   * Http2Transport instance is often both `primary` and `transports.get("h2")`.
   * Closing twice is wasteful and can race session teardown.
   */
  async close(): Promise<void> {
    const transports = new Set<NetworkTransport>([
      this.primary,
      ...(this.fallback ? [this.fallback] : []),
      ...(this.plaintextHttpTransport ? [this.plaintextHttpTransport] : []),
      ...this.transports.values(),
    ])
    await Promise.all([...transports].map((transport) => transport.close?.()))
  }

  /**
   * Decide whether a failed primary attempt may retry on the fetch fallback.
   *
   * Cursor AgentService/Run pins `protocol: "h2"` and `allowFetchFallback: false`
   * because Bun fetch malformed that Connect stream. A global
   * MINIMAL_AGENT_ALLOW_FETCH_FALLBACK=1 must not defeat that pin.
   */
  private shouldFallback(req: NetworkRequest, transport: NetworkTransport): boolean {
    if (!this.fallback || transport !== this.primary) return false
    // An explicit protocol pin means "this request requires that transport".
    // Falling back to fetch would silently defeat Cursor Connect and similar
    // streams that only work on node:http2.
    if (req.protocol !== undefined) return false
    // Explicit request-level false wins over the client-wide default.
    if (req.allowFetchFallback === false) return false
    return this.allowFetchFallback || req.allowFetchFallback === true
  }

  /** Report that the fetch fallback served `req`, on the request's own handle. */
  private noteFallback(req: NetworkRequest, primary: NetworkTransport, err: unknown): void {
    const diagnostics = req.diagnostics ?? this.diagnostics
    const error = err instanceof Error ? err.message : String(err)
    diagnostics?.warn(
      "network.fetch-fallback",
      `${primary.id} failed, fetch served the request: ${error}`,
      {
        label: req.label,
        primary: primary.id,
        error,
      },
    )
  }

  private tapResponse(req: NetworkRequest, response: NetworkResponse): NetworkResponse {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let settled = false
    const settleEnd = () => {
      if (settled) return
      settled = true
      this.notifyEnd(req, response)
      req.lifecycle?.onEnd?.(response)
    }
    const settleError = (err: unknown) => {
      if (settled) return
      settled = true
      this.notifyError(req, err)
      req.lifecycle?.onError?.(err)
    }
    // highWaterMark: 0 keeps this tap fully consumer-driven. The default
    // highWaterMark of 1 would call pull() immediately after construction and
    // fire onChunk/lifecycle body hooks before the adapter started reading —
    // which made "lazy body" tests and pre-stream phase control race.
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          reader ??= response.body.getReader()
          try {
            const { done, value } = await reader.read()
            if (done) {
              settleEnd()
              controller.close()
              reader.releaseLock()
              reader = undefined
              return
            }
            if (value) {
              this.notifyChunk(req, value, response)
              if (value.byteLength > 0) req.lifecycle?.onBodyChunk?.(value, response)
              controller.enqueue(value)
            }
          } catch (err) {
            settleError(err)
            controller.error(err)
          }
        },
        cancel: async (reason) => {
          // Acquire the underlying reader even when the consumer never pulled,
          // so early returns / non-2xx cancel paths actually cancel the wire
          // stream and fire terminal observer hooks.
          try {
            reader ??= response.body.getReader()
            await reader.cancel(reason)
          } catch (err) {
            settleError(err)
          } finally {
            try {
              reader?.releaseLock()
            } catch {
              // already released
            }
            reader = undefined
            settleEnd()
          }
        },
      },
      { highWaterMark: 0 },
    )

    const tapped = new NetworkResponse({
      status: response.status,
      headers: response.headers,
      body,
      transport: response.transport,
    })
    if (response.writeRequestBody) {
      tapped.writeRequestBody = (chunk) => response.writeRequestBody!(chunk)
    }
    if (response.endRequestBody) {
      tapped.endRequestBody = () => response.endRequestBody!()
    }
    return tapped
  }

  private notifyRequest(req: NetworkRequest): void {
    for (const observer of this.observers.current) observer.onRequest?.(req)
  }

  private notifyResponse(req: NetworkRequest, res: NetworkResponse): void {
    for (const observer of this.observers.current) observer.onResponse?.(req, res)
  }

  private notifyChunk(req: NetworkRequest, chunk: Uint8Array, res: NetworkResponse): void {
    for (const observer of this.observers.current) observer.onChunk?.(req, chunk, res)
  }

  private notifyEnd(req: NetworkRequest, res: NetworkResponse): void {
    for (const observer of this.observers.current) observer.onEnd?.(req, res)
  }

  private notifyError(req: NetworkRequest, err: unknown): void {
    for (const observer of this.observers.current) observer.onError?.(req, err)
  }
}

/**
 * A view of `client` that stamps `diagnostics` on every request that carries
 * none (S20). Transports, connections, policies, and observers stay shared:
 * one pool serves many sessions, and each request still reports to its own.
 */
export function withRequestDiagnostics(
  client: NetworkClient,
  diagnostics: Diagnostics,
): NetworkClient {
  const view: NetworkClient = Object.create(client)
  view.request = (input) => client.request(input.diagnostics ? input : { ...input, diagnostics })
  return view
}

/** True for a cleartext `http://` URL (not `https://`). Malformed → false. */
export function isPlaintextHttp(url: string): boolean {
  try {
    return new URL(url).protocol === "http:"
  } catch {
    return false
  }
}

/** Options for {@link createDefaultNetworkClient}. */
export interface DefaultNetworkClientOptions {
  /**
   * The runtime-level handle (S20). Setup diagnostics go there, and it
   * becomes the client's own handle for requests that carry none. Default:
   * the process bus, no session id.
   */
  readonly diagnostics?: Diagnostics
}

/**
 * Build the process default client from environment transport settings.
 *
 * **Transport selection** — `MINIMAL_AGENT_TRANSPORT`:
 *   - `"test"`  : in-memory fake (test env only)
 *   - `"fetch"` : Bun fetch (HTTP/1.1) as primary, no fallback
 *   - anything else (default) : node:http2 primary, fetch fallback
 *
 * **HTTP/3 opt-in** — `MINIMAL_AGENT_HTTP3`:
 *   - `"off"` (default) : h3 transport not registered
 *   - `"opt"`           : h3 transport registered + opportunistic policy
 *                         (h3 only when origin's Alt-Svc says so)
 *   - `"force"`         : h3 transport registered + force-h3 policy
 *                         (h3 by default until origin proves unsupported)
 *
 * The h3 path only fires when an opportunistic decision (or an
 * explicit `req.protocol: "h3"`) routes a request to it — the
 * primary transport for normal requests stays h2.
 *
 * **h2-unsupported auto-fallback** (SPEC-NET-001, always on while h2 is
 * primary): some origins (e.g. `opencode.ai`) never offer `h2` in ALPN and
 * `Http2Transport` fails connect with `h2 is not supported`. The
 * `http2FallbackPolicy` serves that FIRST failed request on fetch anyway
 * (not just a thrown error), then caches the origin as h1-only so every
 * later request skips h2 entirely. This is independent of
 * `MINIMAL_AGENT_ALLOW_FETCH_FALLBACK` below, and an explicit
 * `req.protocol: "h2"` pin (or `allowFetchFallback: false`) still never
 * falls back — see `policies/h2-fallback.ts`.
 *
 * @param options - Factory options. See {@link DefaultNetworkClientOptions}.
 * @returns Network client wired to the resolved transport stack.
 */
export function createDefaultNetworkClient(
  options: DefaultNetworkClientOptions = {},
): NetworkClient {
  const diagnostics = options.diagnostics ?? processDiagnostics()
  applyPreferredDnsResultOrder()
  const requested = process.env.MINIMAL_AGENT_TRANSPORT?.trim().toLowerCase()
  if (requested === "test") {
    const testEnv = process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test"
    if (!testEnv) throw new Error("MINIMAL_AGENT_TRANSPORT=test is only allowed in test")
    return new NetworkClient({ primary: new TestTransport() })
  }
  const usingHttp2Primary = requested !== "fetch"
  // Always construct Http2Transport so explicit `protocol: "h2"` pins work
  // even when MINIMAL_AGENT_TRANSPORT=fetch makes fetch the default primary.
  // Cursor Connect needs this distinction; Bun fetch is not a substitute.
  const http2 = new Http2Transport()
  const primary = usingHttp2Primary ? http2 : new FetchTransport()
  const fallback = usingHttp2Primary ? new FetchTransport() : undefined
  // Auto-route plaintext http:// to HTTP/1.1: the h2c-prior-knowledge primary
  // hangs against a plain HTTP/1.1 server (local LLM runtimes like LM Studio /
  // vLLM / MLX, or a cleartext proxy). Only meaningful when the primary is
  // http2; when the user already pinned fetch, the primary IS http/1.1.
  // Opt out with MINIMAL_AGENT_NO_PLAINTEXT_HTTP1=1 (e.g. an h2c-capable local
  // server you want to reach over HTTP/2). See isPlaintextHttp + transportFor.
  const plaintextOptOut = process.env.MINIMAL_AGENT_NO_PLAINTEXT_HTTP1 === "1"
  const plaintextHttpTransport =
    usingHttp2Primary && !plaintextOptOut ? new FetchTransport() : undefined

  // HTTP/3 — opt-in via env. Off by default while Bun's h3 client is
  // experimental (Bun ≥ 1.3.14) and few origins serve h3 anyway
  // (notably api.anthropic.com refuses QUIC as of May 2026).
  const h3Mode = process.env.MINIMAL_AGENT_HTTP3?.trim().toLowerCase() ?? "off"
  // Explicit h2 pins must remain h2 even when the operator selects fetch as
  // the default primary. Cursor's Connect stream relies on this distinction:
  // Bun fetch malformed that stream, while Http2Transport is node:http2.
  const transports = new Map<NetworkProtocol, NetworkTransport>([["h2", http2]])
  const policies: NetworkPolicy[] = []
  // SPEC-NET-001: an origin that doesn't speak h2 at all (e.g. opencode.ai,
  // HTTP/1.1-only) must not surface the raw `h2 is not supported` connect
  // error on every request. Independent of MINIMAL_AGENT_ALLOW_FETCH_FALLBACK
  // — that flag is a broader, opt-in fallback; this targets the specific,
  // diagnosed negotiation-failure class and self-heals via a per-origin
  // cache (see http2-fallback-cache.ts). Needs a "http/1.1" transport entry
  // to route into — only meaningful while h2 is actually the primary.
  if (usingHttp2Primary && fallback) {
    transports.set("http/1.1", fallback)
    policies.push(http2FallbackPolicy({ cache: new Http2FallbackCache() }))
  }
  // With MINIMAL_AGENT_TRANSPORT=fetch there is no `ws` transport: `fetch` obeys
  // HTTPS_PROXY and `ws` does not. A socket opens only for a `protocol: "ws"` pin.
  if (usingHttp2Primary) transports.set("ws", new WebSocketTransport())
  if (h3Mode === "opt" || h3Mode === "force") {
    transports.set("h3", new Http3Transport())
    policies.push(
      http3OpportunisticPolicy({
        cache: new Http3NegotiationCache(),
        mode: h3Mode,
      }),
    )
  } else if (h3Mode !== "off" && h3Mode !== "") {
    // Unknown value → treat as "off" but tell the user.
    emitTyped(
      diagnostics,
      Severity.Warning,
      "network.http3-mode",
      `MINIMAL_AGENT_HTTP3="${h3Mode}" unrecognized (expected off/opt/force); h3 disabled.`,
      {
        mode: h3Mode,
      },
    )
  }

  // NET_DBG capture: env wins, else the config file. Read once here, so the
  // logger's level is stable for the process and logging never reads config.
  const userConfig =
    process.env.MINIMAL_AGENT_NET_DBG === "0" ? undefined : loadUserConfig(diagnostics)
  const netDbg = resolveNetDbgEnabled(
    process.env.MINIMAL_AGENT_NET_DBG,
    process.env.MINIMAL_AGENT_NET_DBG === undefined ? userConfig?.netDbg : undefined,
  )
  const netDbgRetention = resolveNetDbgRetention(userConfig?.netDbgRetention)

  return new NetworkClient({
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
    primary,
    fallback,
    allowFetchFallback: process.env.MINIMAL_AGENT_ALLOW_FETCH_FALLBACK === "1",
    transports,
    ...(plaintextHttpTransport ? { plaintextHttpTransport } : {}),
    policies,
    // Order matters slightly: net-dbg snapshots full traffic to disk for
    // post-hoc debugging; the activity observer only mutates an attached
    // StatusHandle (cheap, in-memory). Neither depends on the other.
    observers: [
      createNetDebugObserver({ enabled: netDbg, retention: netDbgRetention }),
      networkActivityObserver,
    ],
  })
}

export const defaultNetworkClient = createDefaultNetworkClient()
