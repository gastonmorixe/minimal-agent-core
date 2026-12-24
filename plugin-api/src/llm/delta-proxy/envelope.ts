/**
 * Delta-proxy wire envelope, message fingerprinting, media extraction, and
 * per-session prefix state store.
 *
 * Mirrors `minimal-agent-delta-proxy/src/main.rs` canonicalization rules.
 *
 * @module llm/delta-proxy/envelope
 */

import { createHash } from "node:crypto"

import type { OpenAIChatRequestBody } from "../openai-chat.ts"

/** Maximum number of per-session states kept in memory (LRU eviction). */
export const MAX_DELTA_SESSIONS = 256

/** Backoff delay in ms before retrying an inline `409 turn_in_flight`. */
export const TURN_IN_FLIGHT_RETRY_MS = 150

const MAX_CHECKPOINTS_PER_SESSION = 32

/** Provider-neutral alias for a Chat Completions request body accepted by {@link buildDeltaEnvelope}. */
export type DeltaChatRequestBody = OpenAIChatRequestBody

/** One media entry of the delta envelope. */
export interface DeltaMedia {
  sha256: string
  media_type: string
  data_b64: string
}

/** The delta envelope body sent to `POST /v1/delta/chat/completions`. */
export interface DeltaEnvelope {
  canon: 1
  session_id: string
  turn_id: string
  prefix_hash: string
  prefix_len: number
  replace_from: null
  messages: unknown[]
  media: DeltaMedia[]
  model: string
  stream: true
  [key: string]: unknown
}

/** The `delta.done` frame the proxy appends after `data: [DONE]`. */
export interface DeltaDone {
  type: "delta.done"
  turn_id: string
  /** Empty when the proxy stored nothing. */
  prefix_hash: string
  /** 0 when the proxy stored nothing. */
  prefix_len: number
  usage?: unknown
  /** True: saved to disk. False: RAM only, a proxy restart loses it. Absent: an older proxy. */
  cache_durable?: boolean
}

/** One tool call, joined from the stream with the same rules as the proxy. */
export interface StreamedToolCall {
  /** `index` of the call in the stream. The proxy stores the call at this position. */
  index: number
  id: string
  name: string
  /** The raw JSON text. */
  arguments: string
}

/** Per-session client state: the server's committed prefix and uploaded media. */
export interface DeltaSessionState {
  /** Server `prefix_hash` from the last `delta.done`. */
  serverPrefixHash: string
  /** Server `prefix_len` from the last `delta.done`. */
  serverPrefixLen: number
  /** Fingerprints of client `reqMessages[0..L)` sent on the last committed turn. */
  sentFingerprints: string[]
  /** Streamed assistant text observed during the last turn, for mismatch detection. */
  expectedAssistantText?: string
  /** Streamed assistant tool calls observed during the last turn, for mismatch detection. */
  expectedToolCalls?: StreamedToolCall[]
  /** Media confirmed uploaded to this session: sha256 to the last uploaded media type. */
  sentMedia: Map<string, string>
  /** True while a turn is currently in flight for this session. */
  inFlight: boolean
  /** True after the reply finished (`finish_reason` or `[DONE]`) while `delta.done` pump still runs. */
  replyComplete?: boolean
  /** Resolves when the background `delta.done` pump finishes (commit, EOF, or grace expiry). */
  pendingCommit?: Promise<void>
  /** Target scope that produced the current prefix. A change forces a full resend. */
  scopeKey?: string
  /**
   * True after a stream error, an abort, a missing `delta.done`, or a reply that
   * the proxy did not store: force a full resend next turn.
   */
  dirty: boolean
  /** Committed turn boundaries (`prefix_len` to `serverPrefixHash`) for clean rewinds. */
  checkpoints: Map<number, string>
  /** `cache_durable` of the last `delta.done`. Undefined for an older proxy. */
  cacheDurable?: boolean
  /**
   * True after the full wait for `delta.done` passed with none. The next turns
   * wait only a short time, until a `delta.done` arrives again.
   */
  noDeltaDone?: boolean
}

/** Options for {@link buildDeltaEnvelope}. */
export interface BuildDeltaEnvelopeOptions {
  /** Force a full resend (`prefix_len = 0`) and upload all media. */
  forceFull?: boolean
  /** Force re-uploading all media in the outgoing tail even if present in `sentMedia`. */
  forceResendMedia?: boolean
}

/** Options for {@link commitDeltaTurn}. */
export interface CommitDeltaTurnOptions {
  /** Media uploaded on this turn, added to `sentMedia` on commit. */
  uploadedMedia?: ReadonlyMap<string, string>
  /** Prefix length sent on this turn (`0` clears stale checkpoints). */
  matchedPrefixLen?: number
  /** Streamed assistant text observed during the stream. */
  expectedAssistantText?: string
  /** Streamed assistant tool calls observed during the stream. */
  expectedToolCalls?: StreamedToolCall[]
}

const sessions = new Map<string, DeltaSessionState>()

/** Create an empty initial {@link DeltaSessionState}. */
export function createEmptyDeltaSessionState(): DeltaSessionState {
  return {
    serverPrefixHash: "",
    serverPrefixLen: 0,
    sentFingerprints: [],
    sentMedia: new Map<string, string>(),
    inFlight: false,
    replyComplete: false,
    dirty: false,
    checkpoints: new Map<number, string>(),
  }
}

/** Insert or refresh a session entry with LRU eviction capped at {@link MAX_DELTA_SESSIONS}. */
export function setDeltaSession(sessionId: string, state: DeltaSessionState): void {
  sessions.delete(sessionId)
  sessions.set(sessionId, state)
  if (sessions.size <= MAX_DELTA_SESSIONS) return
  for (const [key, entry] of sessions.entries()) {
    if (sessions.size <= MAX_DELTA_SESSIONS) break
    if (!entry.inFlight && key !== sessionId) {
      sessions.delete(key)
    }
  }
  while (sessions.size > MAX_DELTA_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined || oldest === sessionId) break
    sessions.delete(oldest)
  }
}

/** Wipe a session's committed prefix, checkpoints, and uploaded media in place. */
export function resetDeltaSession(state: DeltaSessionState): void {
  state.serverPrefixHash = ""
  state.serverPrefixLen = 0
  state.sentFingerprints = []
  state.expectedAssistantText = undefined
  state.expectedToolCalls = undefined
  state.sentMedia.clear()
  state.checkpoints.clear()
  state.dirty = true
}

/** Clear all client session state. For tests. */
export function clearDeltaSessions(): void {
  sessions.clear()
}

/** Get the client state of a session, if any. */
export function getDeltaSession(sessionId: string): DeltaSessionState | undefined {
  return sessions.get(sessionId)
}

/** Canonical JSON: sorted object keys, skipping `undefined`, no whitespace. Mirrors the proxy. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`
  }
  return JSON.stringify(v ?? null)
}

/** Return the lowercase sha256 hex digest of a UTF-8 string. */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex")
}

/** Return the lowercase sha256 hex digest of decoded base64 bytes. */
export function sha256Base64(b64: string): string {
  return createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex")
}

interface ParsedDataImage {
  mediaType: string
  dataB64: string
  sha256: string
}

/** Strip whitespace and pad to a multiple of 4, matching Rust `STANDARD.decode`. */
function normalizeBase64(raw: string): string {
  const clean = raw.replace(/\s+/g, "")
  const rem = clean.length % 4
  return rem === 0 ? clean : clean + "=".repeat(4 - rem)
}

function parseDataImageUrl(url: string | undefined): ParsedDataImage | undefined {
  if (!url?.startsWith("data:")) return undefined
  const comma = url.indexOf(";base64,")
  if (comma < 0) return undefined
  const mediaType = url.slice(5, comma)
  const dataB64 = normalizeBase64(url.slice(comma + 8))
  if (dataB64.length === 0) return undefined
  return { mediaType, dataB64, sha256: sha256Base64(dataB64) }
}

/**
 * Convert a message to hashable form by replacing base64 image payloads with
 * their sha256 and media type. Other fields stay intact.
 */
function hashableMessage(msg: unknown): unknown {
  const m = structuredClone(msg) as Record<string, unknown>
  const content = m.content
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = content[i] as { type?: string; image_url?: { url?: string } }
      if (part?.type !== "image_url") continue
      const parsed = parseDataImageUrl(part.image_url?.url)
      if (parsed) {
        const url = { media_type: parsed.mediaType, sha256: parsed.sha256 }
        content[i] = { ...part, image_url: { ...part.image_url, url } }
      }
    }
  }
  return m
}

/** Fingerprint of one client message, used to verify sent history locally. */
export function messageFingerprint(msg: unknown): string {
  return sha256Hex(canonicalJson(hashableMessage(msg)))
}

/**
 * Extract data-URL images from a message slice, skipping media already sent
 * with the same media type.
 */
function collectMedia(
  messages: readonly unknown[],
  alreadySent?: ReadonlyMap<string, string>,
): DeltaMedia[] {
  const out: DeltaMedia[] = []
  const seen = new Set<string>()
  for (const msg of messages) {
    const content = (msg as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const p = part as { type?: string; image_url?: { url?: string } }
      if (p?.type !== "image_url") continue
      const parsed = parseDataImageUrl(p.image_url?.url)
      if (!parsed) continue
      if (seen.has(parsed.sha256)) continue
      if (alreadySent?.get(parsed.sha256) === parsed.mediaType) continue
      seen.add(parsed.sha256)
      out.push({
        sha256: parsed.sha256,
        media_type: parsed.mediaType,
        data_b64: parsed.dataB64,
      })
    }
  }
  return out
}

/** Replace data-URL image parts with `image_ref` parts keeping media type and `detail`. */
function toRefMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((msg) => {
    const m = structuredClone(msg) as Record<string, unknown>
    const content = m.content
    if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i++) {
        const part = content[i] as {
          type?: string
          image_url?: { url?: string; detail?: string }
        }
        if (part?.type !== "image_url") continue
        const parsed = parseDataImageUrl(part.image_url?.url)
        if (!parsed) continue
        const detail = part.image_url?.detail
        content[i] = {
          type: "image_ref",
          sha256: parsed.sha256,
          media_type: parsed.mediaType,
          ...(detail === undefined ? {} : { detail }),
        }
      }
    }
    return m
  })
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    let out = ""
    for (const part of content) {
      const p = part as { type?: string; text?: unknown }
      if (p?.type === "text" && typeof p.text === "string") out += p.text
    }
    return out
  }
  return ""
}

/**
 * Add one streamed tool call delta into `calls`. Uses the same rules as the
 * proxy: the last non-empty id wins, and name/argument chunks are concatenated.
 */
export function addToolCallDelta(
  calls: Map<number, StreamedToolCall>,
  delta: { index: number; id?: string; function?: { name?: string; arguments?: string } },
): void {
  let call = calls.get(delta.index)
  if (!call) {
    call = { index: delta.index, id: "", name: "", arguments: "" }
    calls.set(delta.index, call)
  }
  if (typeof delta.id === "string" && delta.id.length > 0) call.id = delta.id
  if (typeof delta.function?.name === "string") call.name += delta.function.name
  if (typeof delta.function?.arguments === "string") call.arguments += delta.function.arguments
}

function sameJson(a: string, b: string): boolean {
  try {
    return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b))
  } catch {
    return false
  }
}

function sameToolCalls(actual: unknown, expected: readonly StreamedToolCall[]): boolean {
  const calls = Array.isArray(actual) ? actual : []
  if (calls.length !== expected.length) return false
  return expected.every((want, i) => {
    const got = calls[i] as {
      id?: unknown
      function?: { name?: unknown; arguments?: unknown }
    } | null
    const args = got?.function?.arguments
    return (
      want.index === i &&
      got?.id === want.id &&
      got.function?.name === want.name &&
      typeof args === "string" &&
      sameJson(args, want.arguments)
    )
  })
}

function matchesAppendedAssistant(msg: unknown, state: DeltaSessionState): boolean {
  if (msg === null || typeof msg !== "object") return false
  const m = msg as Record<string, unknown>
  if (m.role !== "assistant") return false
  if (state.expectedAssistantText !== undefined) {
    const actualText = extractMessageText(m.content)
    if (actualText !== state.expectedAssistantText) return false
  }
  return (
    state.expectedToolCalls === undefined || sameToolCalls(m.tool_calls, state.expectedToolCalls)
  )
}

function matchPrefix(
  messages: readonly unknown[],
  state: DeltaSessionState | undefined,
): { prefixLen: number; prefixHash: string } {
  if (!state || state.dirty || state.serverPrefixLen <= 0) {
    return { prefixLen: 0, prefixHash: "" }
  }
  const sentLen = state.sentFingerprints.length
  if (messages.length >= state.serverPrefixLen && sentLen <= messages.length) {
    const sentMatch = messages
      .slice(0, sentLen)
      .every((m, i) => messageFingerprint(m) === state.sentFingerprints[i])
    if (sentMatch) {
      if (state.serverPrefixLen === sentLen) {
        return { prefixLen: state.serverPrefixLen, prefixHash: state.serverPrefixHash }
      }
      if (
        state.serverPrefixLen === sentLen + 1 &&
        matchesAppendedAssistant(messages[sentLen], state)
      ) {
        return { prefixLen: state.serverPrefixLen, prefixHash: state.serverPrefixHash }
      }
    }
  }
  if (state.checkpoints.size > 0) {
    const sorted = [...state.checkpoints.entries()].sort((a, b) => b[0] - a[0])
    for (const [cpLen, cpHash] of sorted) {
      if (cpLen <= 0 || cpLen > messages.length || cpLen > sentLen) continue
      const ok = messages
        .slice(0, cpLen)
        .every((m, i) => messageFingerprint(m) === state.sentFingerprints[i])
      if (ok) {
        return { prefixLen: cpLen, prefixHash: cpHash }
      }
    }
  }
  return { prefixLen: 0, prefixHash: "" }
}

/** Build the delta envelope for one turn, collecting media only from the outgoing tail. */
export function buildDeltaEnvelope(
  body: DeltaChatRequestBody,
  sessionId: string,
  turnId: string,
  state: DeltaSessionState | undefined,
  opts: BuildDeltaEnvelopeOptions = {},
): DeltaEnvelope {
  const messages = body.messages as unknown[]
  const matched = opts.forceFull ? { prefixLen: 0, prefixHash: "" } : matchPrefix(messages, state)
  const outgoingSlice = messages.slice(matched.prefixLen)
  const alreadySent = opts.forceFull || opts.forceResendMedia ? undefined : state?.sentMedia
  const media = collectMedia(outgoingSlice, alreadySent)
  const tail = toRefMessages(outgoingSlice)
  const { messages: _m, model, ...rest } = body
  return {
    canon: 1,
    session_id: sessionId,
    turn_id: turnId,
    prefix_hash: matched.prefixHash,
    prefix_len: matched.prefixLen,
    replace_from: null,
    messages: tail,
    media,
    ...rest,
    model,
    stream: true,
  }
}

/** Update the session state after a completed turn. */
export function commitDeltaTurn(
  sessionId: string,
  messages: readonly unknown[],
  done: DeltaDone | undefined,
  opts: CommitDeltaTurnOptions = {},
): void {
  const prev = sessions.get(sessionId)
  if (!done) {
    if (prev) {
      prev.dirty = true
      prev.inFlight = false
      prev.replyComplete = false
      prev.pendingCommit = undefined
    }
    return
  }
  if (done.prefix_len <= 0 || done.prefix_hash === "") {
    if (prev) {
      resetDeltaSession(prev)
      prev.inFlight = false
      prev.replyComplete = false
      prev.pendingCommit = undefined
      prev.cacheDurable = done.cache_durable
      prev.noDeltaDone = false
    }
    return
  }
  const sentFingerprints = messages.map(messageFingerprint)
  const sentMedia = new Map([...(prev?.sentMedia ?? []), ...(opts.uploadedMedia ?? [])])

  const checkpoints = prev ? new Map(prev.checkpoints) : new Map<number, string>()
  if (opts.matchedPrefixLen === 0) {
    checkpoints.clear()
  } else if (opts.matchedPrefixLen !== undefined) {
    for (const key of [...checkpoints.keys()]) {
      if (key > opts.matchedPrefixLen) checkpoints.delete(key)
    }
  }
  checkpoints.set(done.prefix_len, done.prefix_hash)
  while (checkpoints.size > MAX_CHECKPOINTS_PER_SESSION) {
    const oldest = checkpoints.keys().next().value
    if (oldest === undefined) break
    checkpoints.delete(oldest)
  }

  setDeltaSession(sessionId, {
    serverPrefixHash: done.prefix_hash,
    serverPrefixLen: done.prefix_len,
    sentFingerprints,
    expectedAssistantText: opts.expectedAssistantText,
    expectedToolCalls: opts.expectedToolCalls,
    sentMedia,
    inFlight: false,
    replyComplete: false,
    ...(prev?.scopeKey !== undefined ? { scopeKey: prev.scopeKey } : {}),
    dirty: false,
    checkpoints,
    cacheDurable: done.cache_durable,
    noDeltaDone: false,
  })
}

/** Mark a session dirty and clear its in-flight flags so the next turn resends full history. */
export function markDeltaDirty(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  s.dirty = true
  s.inFlight = false
  s.replyComplete = false
  s.pendingCommit = undefined
}
