/**
 * Shared delta-proxy wire protocol leaf exports.
 *
 * @module llm/delta-proxy/index
 */

export {
  addToolCallDelta,
  type BuildDeltaEnvelopeOptions,
  buildDeltaEnvelope,
  canonicalJson,
  clearDeltaSessions,
  type CommitDeltaTurnOptions,
  commitDeltaTurn,
  createEmptyDeltaSessionState,
  type DeltaChatRequestBody,
  type DeltaDone,
  type DeltaEnvelope,
  type DeltaMedia,
  type DeltaSessionState,
  getDeltaSession,
  MAX_DELTA_SESSIONS,
  markDeltaDirty,
  messageFingerprint,
  resetDeltaSession,
  setDeltaSession,
  sha256Base64,
  sha256Hex,
  type StreamedToolCall,
  TURN_IN_FLIGHT_RETRY_MS,
} from "./envelope.ts"
export {
  conflictCode,
  DeltaProxyAuthError,
  deltaFrameError,
  inspectProxyAuthError,
  isDeltaConflict,
  isMarkedUpstreamError,
  isRetryableDeltaConflict,
  type ProxyAuthCheckResult,
  TERMINAL_LESS_TAG,
} from "./errors.ts"
export {
  DELTA_COMPATIBLE_SURFACE_ID,
  DELTA_DEFAULT_PATH,
  DELTA_PROXY_KEY_HEADER,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_SURFACE_ID,
  DELTA_UPSTREAM_HEADER,
  type DeltaProxyConfig,
  deltaCredentialDigest,
  deltaProxyHeaders,
  normalizeDeltaEndpoint,
  type ProxySpeedupConfig,
  redactDeltaProxyHeaders,
  redactDeltaUpstreamUrl,
  stripDeltaHeaders,
} from "./headers.ts"
export {
  type SplitDeltaSseInput,
  type SplitDeltaSseOutput,
  type SplitDeltaSseResult,
  splitDeltaSseStream,
} from "./split-sse.ts"
export {
  DELTA_DONE_GRACE_MS,
  type DeltaSseOptions,
  isUserAbort,
  LateContent,
  type MessageDelta,
  one,
  openPlaintextDeltaReader,
  parseDeltaSse,
  REPLY_END,
  readDeltaSse,
  SHORT_GRACE,
  terminalLessError,
} from "./sse.ts"
