/**
 * The `tool-result` envelope of a plugin tool result (T2 design).
 *
 * A plugin tool can give `envelope` facts on its `tool_result`. The tool
 * round reads them with {@link sanitizeEnvelopeAttrs} at the lift, and wraps
 * the model text with {@link wrapOutcomeInEnvelope} after the post-blob
 * clamp, before the `output-preview` annotation and the `final` phase.
 *
 * Core holds no wire form here. The node text comes only from the session
 * sideband API (`render`), and the guard reads the body only with `find` and
 * `strip`. A host reads a stored result with {@link unwrapToolResultEnvelope}.
 * The codec escapes the attrs. The body is raw: the plugin that knows
 * the trust of its text neutralizes it.
 *
 * Pure module: no I/O, no state. A bad shape from a plugin never throws.
 *
 * @module loops/tool-result-envelope
 */

import {
  PLUGIN_ANNOTATION_CAPS,
  type ToolOutcome,
} from "../../plugin-api/src/types/tool-outcome.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import { renderCoreKind } from "../sideband/core-render.ts"
import type { SidebandApi } from "../sideband/types.ts"

/** The sideband kind of the envelope. A plugin declares it (`ma-core-tools-plugin`). */
export const TOOL_RESULT_ENVELOPE_KIND = "tool-result"

/** Diagnostic source when core does not wrap a result that has envelope facts. */
export const TOOL_RESULT_ENVELOPE_SKIPPED = "tool-result-envelope.skipped"

/** Envelope attrs after the sanitize step. */
export type EnvelopeAttrs = Record<string, string | number | boolean>

/** The sideband attr name rule: lower-case words joined by one `-`. */
const ATTR_NAME = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/

/** Longest attr name, in characters. */
const ATTR_NAME_MAX = 64

/** The attr that core sets. A plugin value for it is dropped. */
const TOOL_ATTR = "tool"

/**
 * True when `raw` is a plain object: not `null`, not an array, and its
 * prototype is `Object.prototype` or `null`.
 *
 * @param raw - Any value.
 * @returns True for a plain object.
 */
function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false
  const proto: unknown = Object.getPrototypeOf(raw)
  return proto === Object.prototype || proto === null
}

/**
 * The value when it is a valid attr value, else `undefined`. Valid: a
 * non-empty string of at most `PLUGIN_ANNOTATION_CAPS.attrValueBytes` UTF-8
 * bytes, a finite number, or a boolean.
 *
 * @param v - The plugin value.
 * @returns The value, or `undefined`.
 */
function validValue(v: unknown): string | number | boolean | undefined {
  if (typeof v === "boolean") return v
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v !== "string" || v === "") return undefined
  return Buffer.byteLength(v, "utf8") <= PLUGIN_ANNOTATION_CAPS.attrValueBytes ? v : undefined
}

/**
 * The envelope facts of a plugin result in a safe form, or `undefined`.
 *
 * `undefined` unless `raw` is a plain object. Keeps only keys that match the
 * sideband attr name rule (at most 64 characters) with a valid value (see
 * the plugin-api `envelope` field). Drops `tool`: core sets it. Keeps at
 * most `PLUGIN_ANNOTATION_CAPS.attrs` keys, in input order. A key whose
 * getter throws is dropped. Never throws.
 *
 * @param raw - `pluginResult.envelope`, any shape.
 * @returns The attrs (can be empty), or `undefined`.
 */
export function sanitizeEnvelopeAttrs(raw: unknown): EnvelopeAttrs | undefined {
  let keys: string[]
  try {
    if (!isPlainObject(raw)) return undefined
    keys = Object.keys(raw)
  } catch {
    return undefined
  }
  const out: EnvelopeAttrs = {}
  let kept = 0
  for (const key of keys) {
    if (kept >= PLUGIN_ANNOTATION_CAPS.attrs) break
    if (key === TOOL_ATTR || key.length > ATTR_NAME_MAX || !ATTR_NAME.test(key)) continue
    let value: string | number | boolean | undefined
    try {
      value = validValue((raw as Record<string, unknown>)[key])
    } catch {
      continue
    }
    if (value === undefined) continue
    out[key] = value
    kept++
  }
  return out
}

/** Arguments of {@link wrapOutcomeInEnvelope}. */
export interface WrapEnvelopeArgs {
  /** The session sideband API. */
  sb: Pick<SidebandApi, "render" | "find" | "strip" | "kindInfo">
  /** The tool name. Core sets it as the first attr. */
  tool: string
  /** The sanitized facts. `undefined`: the tool gave none, no wrap. */
  attrs: EnvelopeAttrs | undefined
  /** Target of the skip warnings. */
  diagnostics?: Pick<Diagnostics, "warn">
}

/**
 * True when `text` holds any part of a `tool-result` node: a full node, or a
 * lone start or end part (the lenient strip changes the text).
 *
 * @param sb - The sideband API.
 * @param text - The body text.
 * @returns True when the body already has envelope parts.
 */
function hasEnvelopePart(sb: WrapEnvelopeArgs["sb"], text: string): boolean {
  const kinds = [TOOL_RESULT_ENVELOPE_KIND]
  if (sb.find(text, { kinds, nested: true }).length > 0) return true
  return sb.strip(text, { kinds, lenient: true }) !== text
}

/**
 * The outcome with `body.text` wrapped in a `tool-result` node.
 *
 * Gives `o` unchanged when: `attrs` is `undefined`, the call is an error or
 * aborted, the body is blank, the outcome has media, the kind is not
 * declared, or the render gives `""` (no codec). When the body already holds
 * a part of a `tool-result` node, it gives `o` and warns
 * `tool-result-envelope.skipped` with `{ tool, reason: "body-has-envelope" }`.
 * When the codec throws, it gives `o` and warns with reason `render-failed`.
 *
 * Else a new outcome: `body.text` is the rendered node (attrs `tool` first,
 * then the facts, body raw). The other body fields (`data`, `schema`) and all
 * other outcome fields stay. The input is not changed.
 *
 * @param o - The outcome after the post-blob clamp.
 * @param args - The sideband API, the tool name, the facts, diagnostics.
 * @returns The wrapped outcome, or `o`.
 */
export function wrapOutcomeInEnvelope(o: ToolOutcome, args: WrapEnvelopeArgs): ToolOutcome {
  const { sb, tool, attrs, diagnostics } = args
  if (attrs === undefined || o.isError || o.aborted) return o
  const text = o.body.text
  if (text.trim() === "" || (o.media?.length ?? 0) > 0) return o
  if (sb.kindInfo(TOOL_RESULT_ENVELOPE_KIND) === undefined) return o
  let rendered: string
  try {
    if (hasEnvelopePart(sb, text)) {
      diagnostics?.warn(TOOL_RESULT_ENVELOPE_SKIPPED, "", { tool, reason: "body-has-envelope" })
      return o
    }
    rendered = renderCoreKind(
      sb,
      TOOL_RESULT_ENVELOPE_KIND,
      { attrs: { [TOOL_ATTR]: tool, ...attrs }, body: text },
      diagnostics,
    )
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    diagnostics?.warn(TOOL_RESULT_ENVELOPE_SKIPPED, message, { tool, reason: "render-failed" })
    return o
  }
  if (rendered === "") return o
  return { ...o, body: { ...o.body, text: rendered } }
}

/** First index of `text` that is not a space, tab, CR or LF (`text.length` when none). */
function firstContentIndex(text: string): number {
  let i = 0
  while (i < text.length && " \t\r\n".includes(text.charAt(i))) i++
  return i
}

/**
 * `text` with its leading `tool-result` node replaced by the node body.
 *
 * Reads tags only through the sideband API. When the first non-space content
 * of `text` is a `tool-result` node (`leadingKind`) and `find` gives a full
 * node at that place, with an open span and a close span, the node is
 * replaced by the body as written (between the two spans), minus one leading
 * LF and one trailing LF (the block framing). The text before and after the
 * node stays, for example a `raw-output` footer. Else it gives `text`
 * unchanged: no codec (`NO_SIDEBAND`), no envelope, an envelope that is not
 * at the start, a node with no close part, or a codec that throws.
 *
 * A host uses it to draw a stored tool result with no stored display.
 *
 * Pure. Never throws.
 *
 * @param text - The stored model text of a tool result.
 * @param sb - The sideband API (`leadingKind` and `find`).
 * @returns The text with the leading envelope unwrapped, or `text`.
 */
export function unwrapToolResultEnvelope(
  text: string,
  sb: Pick<SidebandApi, "leadingKind" | "find">,
): string {
  try {
    if (text === "" || sb.leadingKind(text) !== TOOL_RESULT_ENVELOPE_KIND) return text
    const start = firstContentIndex(text)
    const node = sb
      .find(text, { kinds: [TOOL_RESULT_ENVELOPE_KIND] })
      .find((n) => n.span.start === start)
    if (node?.open === undefined || node.close === undefined || node.selfClosing) return text
    let body = text.slice(node.open.end, node.close.start)
    if (body.startsWith("\n")) body = body.slice(1)
    if (body.endsWith("\n")) body = body.slice(0, -1)
    return text.slice(0, node.span.start) + body + text.slice(node.span.end)
  } catch {
    return text
  }
}
