/**
 * Delta-proxy error classification and auth-gate detection.
 *
 * Separates delta-proxy's own 401 proxy-key rejections (never refresh upstream
 * OAuth) from upstream 401 responses forwarded through the proxy, and maps
 * mid-stream SSE error frames onto core retry classes.
 *
 * @module llm/delta-proxy/errors
 */

import {
  classifyUpstreamError,
  ProviderError,
  tagUpstreamError,
  type UpstreamErrorClassification,
} from "../errors.ts"

import { DELTA_PROXY_RESPONSE_HEADER } from "./headers.ts"

const DEFAULT_PROVIDER_ID = "generic-endpoint"

/** Core tag of a stream that closed with no terminal event. */
export const TERMINAL_LESS_TAG = "stream_closed_without_terminal"

/**
 * Proxy-originated codes for a failed upstream stream: a timeout, a failed
 * send, or a reply over the size cap. Known transient faults: core retries
 * them without hitting the unknown-code cap.
 */
const PROXY_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "upstream_timeout",
  "upstream_error",
  "upstream_too_large",
])

/**
 * Provider words for a temporary overload, with the HTTP status that each one
 * stands for. A 200 stream has no such status, so the word gives the class.
 *
 * - OpenAI: https://developers.openai.com/api/docs/guides/error-codes
 * - Kimi (`engine_overloaded_error`, sent with a 429 for a server at its
 *   capacity): https://platform.kimi.ai/docs/guide/troubleshooting
 *
 * {@link prefixBlame} gives `none` for each word here. So do not add a word for
 * a general 500, for example `internal_server_error`: the prompt can cause it.
 */
const OVERLOAD_WORD_STATUS: ReadonlyMap<string, number> = new Map([
  ["server_is_overloaded", 503],
  ["service_unavailable_error", 503],
  ["engine_overloaded_error", 503],
  ["engine_overloaded", 503],
  ["slow_down", 429],
  ["too_many_requests", 429],
])

/**
 * The codes that an error can show when it is a string and not an object. Such
 * a string is a text of the provider, so only an exact match is safe. Each code
 * has a class in {@link providerFrameClass}.
 */
export const KNOWN_CODES: ReadonlySet<unknown> = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "too_many_requests",
  "slow_down",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "quota_exceeded",
  "server_error",
  "overloaded",
  "overloaded_error",
  "engine_overloaded",
  "engine_overloaded_error",
  "server_is_overloaded",
  "service_unavailable",
  "service_unavailable_error",
  "timeout",
  "api_error",
  "authentication_error",
  "invalid_api_key",
  "permission_error",
  "context_length_exceeded",
  "context_window_exceeded",
  "request_too_large",
  "invalid_request_error",
  "not_found_error",
])

/** Result of inspecting an HTTP response for a delta-proxy key rejection. */
export interface ProxyAuthCheckResult {
  /** True only when the 401 came from delta-proxy's own proxy-key gate. */
  readonly isProxyAuth: boolean
  /** Human-readable error message when `isProxyAuth` is true, else empty. */
  readonly message: string
}

/**
 * Permanent error raised when delta-proxy rejects `X-Delta-Proxy-Key`.
 *
 * Carries `skipAuthRefresh: true` so `withAuthRefresh` never attempts to
 * rotate or refresh the upstream provider's OAuth token.
 */
export class DeltaProxyAuthError extends ProviderError {
  /** Signals `withAuthRefresh` not to refresh upstream OAuth credentials. */
  readonly skipAuthRefresh = true
  /** Permanent failure: the user must fix `--proxy-speedup-key`. */
  override readonly errorClass = "permanent" as const

  /**
   * Construct a proxy-key authentication error.
   *
   * @param message - Detail from the proxy's 401 body.
   * @param providerId - Optional provider id for diagnostics.
   */
  constructor(message: string, providerId = "delta-proxy") {
    super(`Delta proxy auth failed (401): ${message}`, providerId, {
      status: 401,
      retryable: false,
      code: "delta_proxy.unauthorized",
      errorClass: "permanent",
      hint: "Check --proxy-speedup-key (X-Delta-Proxy-Key) for the delta proxy.",
    })
    this.name = "DeltaProxyAuthError"
  }
}

/**
 * Read the error code of a 409 or 422 response body. Falls back to
 * `http_<status>` when the body is not JSON or lacks an error code.
 */
export function conflictCode(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; type?: string } }
    return parsed?.error?.code ?? parsed?.error?.type ?? `http_${status}`
  } catch {
    return `http_${status}`
  }
}

/** True when `status` is a delta conflict status (`409` or `422`). */
export function isDeltaConflict(status: number): boolean {
  return status === 409 || status === 422
}

/**
 * Classify whether a non-2xx delta-proxy response is an inline-retryable
 * delta cache or media conflict.
 */
export function isRetryableDeltaConflict(
  status: number,
  body: string,
): {
  readonly retryable: boolean
  readonly code: string
} {
  const code = conflictCode(status, body)
  const retryable =
    (status === 409 &&
      (code === "session_unknown" || code === "prefix_mismatch" || code === "turn_in_flight")) ||
    (status === 422 && code === "media_missing")
  return { retryable, code }
}

/**
 * Detect whether a 401 response came from delta-proxy's own proxy-key gate
 * (`require_proxy_key`) rather than from the upstream provider.
 *
 * Upstream 401s carry `type: "upstream_error"`, a numeric `upstream_status`,
 * and the `x-delta-proxy: 1` response header. Proxy-key 401s omit those and
 * return `{ error: { code: "unauthorized", message } }`.
 */
export function inspectProxyAuthError(
  status: number,
  body: string,
  headers?: Headers,
): ProxyAuthCheckResult {
  if (status !== 401) return { isProxyAuth: false, message: "" }
  if (headers?.get(DELTA_PROXY_RESPONSE_HEADER) != null) {
    return { isProxyAuth: false, message: "" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { isProxyAuth: false, message: "" }
  }
  if (parsed === null || typeof parsed !== "object") {
    return { isProxyAuth: false, message: "" }
  }
  const err = (parsed as { error?: unknown }).error
  if (err === null || typeof err !== "object") {
    return { isProxyAuth: false, message: "" }
  }
  const fields = err as {
    code?: unknown
    type?: unknown
    message?: unknown
    upstream_status?: unknown
  }
  if (fields.type === "upstream_error" || typeof fields.upstream_status === "number") {
    return { isProxyAuth: false, message: "" }
  }
  if (fields.code === "unauthorized") {
    const message =
      typeof fields.message === "string" && fields.message.length > 0
        ? fields.message
        : "missing or invalid X-Delta-Proxy-Key"
    return { isProxyAuth: true, message }
  }
  return { isProxyAuth: false, message: "" }
}

/**
 * True when delta-proxy marked an error response as the reply of the upstream
 * provider: the `x-delta-proxy` header, `type: "upstream_error"`, or a
 * numeric `upstream_status`. The proxy sets all three.
 *
 * Only a marked 401 says that the provider credential is bad. A 401 with no
 * mark is from the proxy, or from a gateway in front of it.
 */
export function isMarkedUpstreamError(body: string, headers?: Headers): boolean {
  if (headers?.get(DELTA_PROXY_RESPONSE_HEADER) != null) return true
  try {
    const { error } = JSON.parse(body) as {
      error?: { type?: unknown; upstream_status?: unknown }
    }
    return error?.type === "upstream_error" || typeof error?.upstream_status === "number"
  } catch {
    return false
  }
}

/**
 * The class of the first field that core's upstream error classifier knows.
 * An overload word counts only when it knows none of the fields, so a billing
 * class next to that word wins.
 */
function knownUpstreamClass(fields: readonly unknown[]): UpstreamErrorClassification | undefined {
  for (const field of fields) {
    const c = classifyUpstreamError(
      typeof field === "number" ? { httpStatus: field } : { upstreamCode: field },
    )
    if (c.category !== "unknown") return c
  }
  for (const field of fields) {
    const httpStatus = OVERLOAD_WORD_STATUS.get(String(field).toLowerCase())
    if (httpStatus !== undefined) return classifyUpstreamError({ httpStatus })
  }
  return undefined
}

/** The provider fields that delta-proxy adds to its SSE `error` frame. */
interface ProviderFrameFields {
  /** One word for the class: the provider code, or the word for its HTTP status. */
  type?: unknown
  provider_code?: unknown
  provider_type?: unknown
}

/** The HTTP error status that a provider sent as its code (a number or digits), if any. */
function httpErrorStatus(code: unknown): number | undefined {
  const status = typeof code === "string" && /^\d{3}$/.test(code) ? Number(code) : code
  return typeof status === "number" && status >= 400 && status <= 599 ? status : undefined
}

/**
 * The class of the provider fields of a frame. A billing class in any field
 * wins, because a provider can send an exhausted quota with the code 429, and
 * a retry never clears it. A number that is not an HTTP error status is a
 * vendor code, and it has no class.
 */
export function providerFrameClass(
  frame: ProviderFrameFields,
): UpstreamErrorClassification | undefined {
  const classes = [frame.provider_code, frame.provider_type, frame.type]
    .map((field) => knownUpstreamClass([httpErrorStatus(field) ?? String(field)]))
    .filter((c) => c !== undefined)
  return classes.find((c) => c.category === "billing") ?? classes[0]
}

/**
 * The code that names a provider error: the first field that is not an HTTP
 * status. A `401` in the message of a stream error would look like a 401
 * reply, and the auth refresh would then send a request again after output.
 */
function providerFrameCode(frame: ProviderFrameFields): unknown {
  const fields = [frame.provider_code, frame.type, frame.provider_type]
  return fields.find((f) => f != null && httpErrorStatus(f) === undefined) ?? "http_error"
}

/**
 * Can the stored prefix of the proxy be the cause of a failed turn?
 * - `likely`: the provider rejected the request.
 * - `maybe`: a fault with no clear cause.
 * - `memory`: the engine has no memory for the prompt.
 * - `none`: a limit, a busy session, a timeout, an unreachable provider, the
 *   account, or a request that the proxy itself refused.
 */
export type PrefixBlame = "none" | "memory" | "maybe" | "likely"

const REJECTED: ReadonlySet<number> = new Set([400, 413, 422])
/**
 * 521, 523, 525 and 530 are from Cloudflare: it got no answer from the provider.
 *
 * 502 and 520 are not here on purpose. A gateway can send them after a bad
 * answer or a crash of the provider, and the prompt can cause that. So they are
 * `maybe`. A 502 of the proxy that did not reach the provider has the code
 * `upstream_unreachable`: `none`.
 * https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-520/
 */
const NOT_THE_PREFIX: ReadonlySet<number> = new Set([
  401, 402, 404, 408, 409, 429, 503, 504, 521, 522, 523, 524, 525, 529, 530,
])
/** Codes for a rejected request, besides `invalid_request*` and a context overflow. */
const REJECTED_CODES: ReadonlySet<string> = new Set(["invalid_prompt", "bad_request"])
const NOT_THE_PREFIX_CODES: ReadonlySet<string> = new Set([
  // The proxy sent nothing to the provider, or got no answer in time.
  "bad_upstream",
  "upstream_unreachable",
  "upstream_timeout",
  "timeout",
  "overloaded",
  "overloaded_error",
  "service_unavailable",
])
/** The codes of a 400 or 422 that the proxy itself sends. The provider got nothing. */
const PROXY_REFUSED_CODES: ReadonlySet<string> = new Set([
  "bad_envelope",
  "bad_headers",
  "bad_upstream",
  "media_missing",
])

/**
 * Read the cause of a failed turn from the HTTP status, or from the codes of an
 * SSE `error` frame.
 *
 * Proxies up to 0.2.3 send only `upstream_error` for a provider error event, a
 * reset and a cut reply. They look the same here, so they are `maybe`: a bad
 * prefix must reach the full resend after a small number of turns.
 *
 * @param status - The HTTP status. Undefined for an SSE `error` frame: then the
 *   first code that is an HTTP error status counts.
 * @param codes - The error code of the body, or the code fields of the frame.
 * @param fromProvider - False when the reply is not from the provider (see
 *   {@link isMarkedUpstreamError}). A 413 (`max_body_mb`) and the refusal codes
 *   of the proxy say nothing about the prefix. Any other 400 or 422 with no
 *   mark is from an unknown sender, so it is `maybe`.
 */
export function prefixBlame(
  status: number | undefined,
  codes: readonly unknown[],
  fromProvider = true,
): PrefixBlame {
  const words = codes.filter((code) => code != null).map((code) => String(code).toLowerCase())
  if (words.some((w) => NOT_THE_PREFIX_CODES.has(w) || OVERLOAD_WORD_STATUS.has(w))) return "none"
  // Before the status: some providers send a quota or a rate limit as a 400.
  const classes = words.map((word) => classifyUpstreamError({ upstreamCode: word }))
  if (classes.some(({ category: c }) => c === "rate_limit" || c === "billing" || c === "auth")) {
    return "none"
  }
  const n = status ?? words.map(httpErrorStatus).find((s) => s !== undefined) ?? 0
  if (REJECTED.has(n)) {
    if (fromProvider) return "likely"
    return n === 413 || words.some((w) => PROXY_REFUSED_CODES.has(w)) ? "none" : "maybe"
  }
  if (n === 507) return "memory"
  if (NOT_THE_PREFIX.has(n)) return "none"
  // Core gives `compact` for a context overflow.
  const rejected =
    classes.some((c) => c.recovery === "compact") ||
    words.some((w) => w.startsWith("invalid_request") || REJECTED_CODES.has(w))
  return rejected ? "likely" : "maybe"
}

/** The error of an SSE `error` frame. Only this error has the field `prefixBlame`. */
export type DeltaFrameError = ProviderError & {
  /** Can the stored prefix be the cause? Read from all code fields of the frame. */
  readonly prefixBlame: PrefixBlame
}

/**
 * Build a classified {@link ProviderError} for a mid-stream SSE `error` frame.
 *
 * Known rate-limit or non-transient upstream codes keep their core class.
 * Other codes get the terminal-less tag with `attemptProgress` so core retries
 * on the mid-stream curve, and unknown codes carry `unknownProviderCode` to
 * bound retries. A newer proxy keeps `code: "upstream_error"` and adds
 * `provider_code` and `provider_type`. These fields then decide.
 */
export function deltaFrameError(
  error: unknown,
  providerId: string = DEFAULT_PROVIDER_ID,
): DeltaFrameError {
  const fields = (typeof error === "object" && error !== null ? error : { message: error }) as {
    code?: unknown
    type?: unknown
    message?: unknown
  } & ProviderFrameFields
  const relayed = fields.provider_code != null || fields.provider_type != null
  const code = String(
    (relayed ? providerFrameCode(fields) : (fields.code ?? fields.type)) ?? "unknown_error",
  )
  const detail = typeof fields.message === "string" ? fields.message : JSON.stringify(error)

  const codes = [fields.provider_code, fields.provider_type, fields.type, fields.code]
  const err = Object.assign(
    new ProviderError(`Delta proxy stream error ${code}: ${detail}`, providerId, { code }),
    { prefixBlame: prefixBlame(undefined, codes) },
  )
  const known = relayed
    ? providerFrameClass(fields)
    : knownUpstreamClass([fields.code, fields.type])
  if (known && (known.errorClass !== "transient" || known.category === "rate_limit")) {
    return tagUpstreamError(err, known)
  }
  const marked = Object.assign(
    tagUpstreamError(err, { errorClass: "transient", streamErrorType: TERMINAL_LESS_TAG }),
    { attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 } },
  )
  const knownTransient = known?.errorClass === "transient" || PROXY_TRANSIENT_CODES.has(code)
  return knownTransient ? marked : Object.assign(marked, { unknownProviderCode: code })
}
