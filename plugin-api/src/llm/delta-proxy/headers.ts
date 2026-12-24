/**
 * Delta-proxy wire constants, config types, header builders, URL redaction,
 * and endpoint normalization.
 *
 * Shared by core (`src/network/delta-proxy-transport.ts`), the CLI host, and
 * `ma-llm-generic-endpoint-plugin`.
 *
 * @module llm/delta-proxy/headers
 */

import { sha256Hex } from "./envelope.ts"

/** Surface id compatible with the native delta-proxy transport overlay. */
export const DELTA_COMPATIBLE_SURFACE_ID = "openai-chat-completions"

/** Surface id of the delta-proxy wire envelope. */
export const DELTA_SURFACE_ID = "openai-chat-delta"

/** Default HTTP path appended when endpoint has no explicit delta path. */
export const DELTA_DEFAULT_PATH = "/v1/delta/chat/completions"

/** Request header carrying the delta proxy key. */
export const DELTA_PROXY_KEY_HEADER = "X-Delta-Proxy-Key"

/** Request header carrying the upstream Chat Completions URL. */
export const DELTA_UPSTREAM_HEADER = "X-Delta-Upstream"

/** Response header stamped by delta-proxy on 200 and upstream error replies. */
export const DELTA_PROXY_RESPONSE_HEADER = "x-delta-proxy"

/**
 * Lowercase names of the request headers that select the tenant of the proxy,
 * with the upstream URL. Mirrors `Authorization` and `TENANT_EXTRA_HEADERS`
 * in `minimal-agent-delta-proxy/src/headers.rs`.
 */
const DELTA_TENANT_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "api-key",
  "cf-aig-authorization",
  "chatgpt-account-id",
  "helicone-auth",
  "ocp-apim-subscription-key",
  "openai-organization",
  "openai-project",
  "x-anthropic-organization-id",
  "x-api-key",
  "x-goog-api-key",
  "x-litellm-api-key",
  "x-org-id",
  "x-portkey-api-key",
  "x-xai-token-auth",
])

/** Delta proxy auth and upstream fields (used by generic-endpoint config). */
export interface DeltaProxyConfig {
  /** The proxy key. Never the provider credential. */
  readonly key?: string
  /** The upstream base URL or full URL that the proxy forwards to. */
  readonly upstream?: string
}

/** Full proxy-speedup configuration threaded from host CLI/SDK into core. */
export interface ProxySpeedupConfig {
  /** Delta proxy base URL or full `/v1/delta/chat/completions` endpoint. */
  readonly endpoint: string
  /** Optional proxy key sent as `X-Delta-Proxy-Key`. */
  readonly key?: string
  /** Optional upstream override sent as `X-Delta-Upstream`. */
  readonly upstream?: string
  /**
   * The provider that `upstream` is for. A request of a different provider
   * does not use `upstream`: its upstream is its own request URL, so its
   * credential never goes to the URL of this provider. `AgentCore` sets an
   * absent value to the provider that is active when it gets the config.
   */
  readonly upstreamProviderId?: string
  /** Optional surface override (only supported on `generic-endpoint`). */
  readonly surface?: string
}

/**
 * Return a shallow copy of `headers` with every `x-delta-*` header removed
 * (case-insensitively).
 *
 * Only the delta-proxy layer sets `X-Delta-*` headers, so user or provider
 * headers cannot spoof or duplicate them.
 */
export function stripDeltaHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!name.toLowerCase().startsWith("x-delta-")) {
      out[name] = value
    }
  }
  return out
}

/**
 * Return the delta proxy request headers for `proxy`. Absent fields produce no
 * header entry.
 */
export function deltaProxyHeaders(proxy: DeltaProxyConfig | undefined): Record<string, string> {
  return {
    ...(proxy?.key ? { [DELTA_PROXY_KEY_HEADER]: proxy.key } : {}),
    ...(proxy?.upstream ? { [DELTA_UPSTREAM_HEADER]: proxy.upstream } : {}),
  }
}

/**
 * Return a sha256 digest of the credential and account headers of a request,
 * with any header name case and order. The digest holds no header value.
 */
export function deltaCredentialDigest(
  headers: Readonly<Record<string, string>> | undefined,
): string {
  const pairs = Object.entries(headers ?? {})
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => DELTA_TENANT_HEADERS.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256Hex(JSON.stringify(pairs))
}

/**
 * Keep only the scheme, host, port, and path of a delta upstream URL.
 *
 * Strips userinfo, query string, and fragment because they can carry secrets.
 * A value that is not a valid URL becomes `[REDACTED]`.
 */
export function redactDeltaUpstreamUrl(value: string): string {
  if (!URL.canParse(value)) return "[REDACTED]"
  const url = new URL(value)
  return `${url.protocol}//${url.host}${url.pathname}`
}

/** The target of a request, for {@link deltaScopeKey}. */
export interface DeltaTarget {
  readonly providerId?: string
  /** The URL of the delta proxy endpoint. */
  readonly proxyUrl: string
  /** The upstream of the request. Undefined: the proxy uses its default. */
  readonly upstreamUrl?: string
  /** The model id on the wire. */
  readonly model: string
  /** The request headers with the credential of the provider. */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * The target that a stored prefix is valid for. The proxy keeps one history
 * for each upstream and credential, and the history holds the reasoning of the
 * model. The digest also covers the full URLs. No secret is in the key.
 */
export function deltaScopeKey(target: DeltaTarget): string {
  const { providerId = "", proxyUrl, upstreamUrl, model, headers } = target
  const digest = sha256Hex(JSON.stringify([proxyUrl, upstreamUrl, deltaCredentialDigest(headers)]))
  const upstream = upstreamUrl === undefined ? "" : redactDeltaUpstreamUrl(upstreamUrl)
  return [providerId, upstream, model, digest].join("\0")
}

/**
 * Return a copy of `headers` safe for debug sinks.
 *
 * Replaces `x-delta-proxy-key` (any case) with `[REDACTED]` and strips
 * userinfo, query, and fragment from `x-delta-upstream` (any case). Other
 * headers pass through unchanged.
 */
export function redactDeltaProxyHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (lower === "x-delta-proxy-key") {
      out[name] = "[REDACTED]"
    } else if (lower === "x-delta-upstream") {
      out[name] = redactDeltaUpstreamUrl(value)
    } else {
      out[name] = value
    }
  }
  return out
}

/**
 * True when a `URL.hostname` is this machine: `localhost`, `*.localhost`,
 * 127.0.0.0/8 or `[::1]`. The URL parser already gives the normal form of an
 * address such as `127.1`, and it refuses a name that ends in a number.
 */
function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  )
}

/**
 * Validate and normalize a delta-proxy endpoint URL to `defaultPath`.
 *
 * The request carries the provider credential, so the URL must be `https:`.
 * `http:` is permitted only for a loopback host.
 *
 * Trims whitespace, strips trailing slashes, and appends `defaultPath` unless the path already ends with it.
 * Non-default path prefixes and the query are preserved. The fragment is
 * dropped. An error never shows the value, because it can hold a secret.
 */
export function normalizeDeltaEndpoint(
  endpoint: string,
  defaultPath: string = DELTA_DEFAULT_PATH,
): string {
  const trimmed = endpoint.trim()
  if (!trimmed) {
    throw new Error("delta-proxy: endpoint URL is empty")
  }
  if (!URL.canParse(trimmed)) {
    throw new Error(
      "delta-proxy: invalid endpoint URL (expected http://<host> or https://<host>)",
    )
  }
  const parsed = new URL(trimmed)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("delta-proxy: endpoint URL must use http:// or https://")
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      "delta-proxy: endpoint URL must use https, because plain http sends the provider " +
        "credential in clear text. Use https, or a local tunnel to the proxy " +
        "(plain http is permitted only for localhost, 127.0.0.0/8 and [::1])",
    )
  }
  const path = defaultPath.startsWith("/") ? defaultPath : `/${defaultPath}`
  const base = parsed.pathname.replace(/\/+$/, "")
  parsed.pathname = base.endsWith(path) ? base : `${base}${path}`
  parsed.hash = ""
  return parsed.href
}
