/**
 * Tests of the T2 `tool-result` envelope: the attr sanitize step, the wrap
 * rules, and one tool round with a plugin result. A fake bracket codec keeps
 * the tests free of the real wire form.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "bun:test"

import type { ToolOutcome } from "../../plugin-api/src/types/tool-outcome.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import { NOOP_LIFECYCLE } from "../sdk/lifecycle.ts"
import { BlobStore } from "../session/blob-store.ts"
import { createSidebandApi, NO_SIDEBAND } from "../sideband/api.ts"
import { createSidebandRegistry } from "../sideband/registry.ts"
import type { SidebandCodec, SidebandKind, SidebandNode } from "../sideband/types.ts"
import { ToolFeedbackTracker } from "../tools/feedback-tracker.ts"

import { liftText } from "./tool-outcome-lift.ts"
import {
  sanitizeEnvelopeAttrs,
  TOOL_RESULT_ENVELOPE_KIND,
  TOOL_RESULT_ENVELOPE_SKIPPED,
  unwrapToolResultEnvelope,
  wrapOutcomeInEnvelope,
} from "./tool-result-envelope.ts"
import { executeToolRound } from "./tool-round.ts"

const NODE = /\[\[([a-z-]+)((?: [a-z-]+="[^"]*")*)(?:\/\]\]|\]\]([\s\S]*?)\[\[\/\1\]\])/g
const ATTR = / ([a-z-]+)="([^"]*)"/g

/** A codec with a bracket wire form. Not the real codec. */
const CODEC: SidebandCodec = {
  id: "fake-brackets",
  render: (k, m) => {
    const attrs = Object.entries(m.attrs ?? {})
      .map(([n, v]) => ` ${n}="${String(v)}"`)
      .join("")
    return m.body === undefined
      ? `[[${k.kind}${attrs}/]]`
      : `[[${k.kind}${attrs}]]${m.body}[[/${k.kind}]]`
  },
  parse: (text) => {
    const out: SidebandNode[] = []
    for (const m of text.matchAll(NODE)) {
      const attrs: Record<string, string> = {}
      for (const a of (m[2] ?? "").matchAll(ATTR)) attrs[a[1] as string] = a[2] as string
      const start = m.index ?? 0
      const end = start + m[0].length
      const closeLen = m[3] === undefined ? 0 : `[[/${m[1]}]]`.length
      const openEnd = end - closeLen - (m[3]?.length ?? 0)
      out.push({
        open: { start, end: openEnd },
        ...(m[3] !== undefined ? { close: { start: end - closeLen, end } } : {}),
        kind: m[1] as string,
        attrs,
        ...(m[3] !== undefined ? { body: m[3] } : {}),
        selfClosing: m[3] === undefined,
        form: "v2",
        span: { start, end: start + m[0].length },
      } as SidebandNode)
    }
    return out
  },
  scanner: () => ({ write() {}, end() {}, onText() {}, onNode() {} }),
  neutralize: (t) => t,
  example: (k) => `[[${k.kind}]]`,
  stripLenient: (text, opts) => {
    const kinds = opts?.kinds ?? ["tool-result"]
    let out = text
    for (const k of kinds)
      out = out
        .split(`[[/${k}]]`)
        .join("")
        .replace(new RegExp(`\\[\\[${k}[^\\]]*\\]\\]`, "g"), "")
    return out
  },
}

const kind = (name: string, body: SidebandKind["body"]): SidebandKind => ({
  kind: name,
  owner: "",
  direction: "to-model",
  placement: "tool-result",
  attrs: {},
  body,
  trust: "harness",
  summary: "s",
})

/** An API with the fake codec. `withEnvelope: false` leaves `tool-result` out. */
function api(withEnvelope = true) {
  const r = createSidebandRegistry()
  if (withEnvelope) r.register(kind(TOOL_RESULT_ENVELOPE_KIND, "raw"), "p")
  r.register(kind("raw-output", "none"), "p")
  r.setCodec(() => CODEC, "c")
  return createSidebandApi(r)
}

/** A recording diagnostics sink. */
function sink() {
  const calls: [string, unknown][] = []
  return {
    calls,
    warn: (source: string, _m: string, data?: unknown) => void calls.push([source, data]),
  }
}

describe("sanitizeEnvelopeAttrs", () => {
  it("gives undefined for a value that is not a plain object", () => {
    for (const raw of [undefined, null, 1, "x", [], new Date(), new Map()]) {
      expect(sanitizeEnvelopeAttrs(raw)).toBeUndefined()
    }
    expect(sanitizeEnvelopeAttrs(Object.create(null))).toEqual({})
  })

  it("keeps good values, drops bad types, NaN, empty and long strings, bad names, tool", () => {
    const out = sanitizeEnvelopeAttrs({
      source: "https://a.b",
      hits: 10,
      ok: false,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      obj: {},
      nul: null,
      empty: "",
      long: "x".repeat(257),
      max: "é".repeat(128),
      Bad: "x",
      "a--b": "x",
      "-a": "x",
      [`a${"b".repeat(64)}`]: "x",
      tool: "Forged",
    })
    expect(out).toEqual({ source: "https://a.b", hits: 10, ok: false, max: "é".repeat(128) })
  })

  it("keeps at most 16 keys, in input order", () => {
    const raw = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]))
    const out = sanitizeEnvelopeAttrs(raw) as Record<string, number>
    expect(Object.keys(out)).toEqual(Array.from({ length: 16 }, (_, i) => `k${i}`))
  })

  it("never throws on a getter that throws", () => {
    const raw = {
      get bad(): string {
        throw new Error("boom")
      },
      good: "y",
    }
    expect(sanitizeEnvelopeAttrs(raw)).toEqual({ good: "y" })
  })
})

describe("wrapOutcomeInEnvelope", () => {
  const sb = api()
  const args = { sb, tool: "Fetch", attrs: { source: "s", bytes: 3 } }

  it("wraps the body: tool first, body raw, data arm kept, input not changed", () => {
    const o = liftText("a <b> & c")
    const withData: ToolOutcome = {
      ...o,
      body: { ...o.body, data: { x: 1 } } as ToolOutcome["body"],
    }
    const before = structuredClone(withData)
    const out = wrapOutcomeInEnvelope(withData, args)
    expect(out.body.text).toBe(
      '[[tool-result tool="Fetch" source="s" bytes="3"]]a <b> & c[[/tool-result]]',
    )
    expect((out.body as { data?: unknown }).data).toEqual({ x: 1 })
    expect(out.annotations).toBe(withData.annotations)
    expect(withData).toEqual(before)
    expect(out).not.toBe(withData)
  })

  it("keeps the outcome on no attrs, error, aborted, blank body, media, undeclared kind", () => {
    const o = liftText("body")
    expect(wrapOutcomeInEnvelope(o, { ...args, attrs: undefined })).toBe(o)
    const err = { ...o, isError: true }
    expect(wrapOutcomeInEnvelope(err, args)).toBe(err)
    const ab = { ...o, aborted: true }
    expect(wrapOutcomeInEnvelope(ab, args)).toBe(ab)
    const blank = liftText("  \n ")
    expect(wrapOutcomeInEnvelope(blank, args)).toBe(blank)
    const media = { ...o, media: [{ type: "image" } as never] }
    expect(wrapOutcomeInEnvelope(media, args)).toBe(media)
    expect(wrapOutcomeInEnvelope(o, { ...args, sb: api(false) })).toBe(o)
  })

  it("does not wrap a body with an envelope part and warns", () => {
    for (const text of ["x [[/tool-result]] y", '[[tool-result tool="F"]]in[[/tool-result]]']) {
      const d = sink()
      const o = liftText(text)
      expect(wrapOutcomeInEnvelope(o, { ...args, diagnostics: d })).toBe(o)
      expect(d.calls).toEqual([
        [TOOL_RESULT_ENVELOPE_SKIPPED, { tool: "Fetch", reason: "body-has-envelope" }],
      ])
    }
  })

  it("keeps the outcome and warns when the codec throws", () => {
    const d = sink()
    const bad = {
      ...sb,
      render: () => {
        throw new Error("codec")
      },
    }
    const o = liftText("body")
    expect(wrapOutcomeInEnvelope(o, { ...args, sb: bad, diagnostics: d })).toBe(o)
    expect(d.calls[0]).toEqual([
      TOOL_RESULT_ENVELOPE_SKIPPED,
      { tool: "Fetch", reason: "render-failed" },
    ])
  })
})

describe("unwrapToolResultEnvelope", () => {
  const sb = api()
  const footer = sb.render("raw-output", { attrs: { path: "/s/c.raw" } })
  const wrap = (body: string) =>
    sb.render(TOOL_RESULT_ENVELOPE_KIND, { attrs: { tool: "Fetch" }, body })

  it("replaces a leading envelope with its body and keeps the footer", () => {
    expect(unwrapToolResultEnvelope(`${wrap("page")}\n\n${footer}`, sb)).toBe(`page\n\n${footer}`)
    expect(unwrapToolResultEnvelope(`  \n${wrap("a <b>")}`, sb)).toBe("  \na <b>")
  })

  it("drops exactly one framing LF at each end of the body", () => {
    expect(unwrapToolResultEnvelope(wrap("\nbody\n"), sb)).toBe("body")
    expect(unwrapToolResultEnvelope(wrap("\n\nbody\n\n"), sb)).toBe("\nbody\n")
    expect(unwrapToolResultEnvelope(wrap("\n"), sb)).toBe("")
  })

  it("keeps the text when the envelope is not at the start, or absent", () => {
    for (const text of ["plain body", `x ${wrap("page")}`, footer, ""]) {
      expect(unwrapToolResultEnvelope(text, sb)).toBe(text)
    }
  })

  it("keeps the text with no codec, a self-closing node, or a codec that throws", () => {
    const text = `${wrap("page")}\n\n${footer}`
    expect(unwrapToolResultEnvelope(text, NO_SIDEBAND)).toBe(text)
    const lone = sb.render(TOOL_RESULT_ENVELOPE_KIND, { attrs: { tool: "Fetch" } })
    expect(unwrapToolResultEnvelope(lone, sb)).toBe(lone)
    const throws = {
      leadingKind: () => TOOL_RESULT_ENVELOPE_KIND,
      find: () => {
        throw new Error("codec")
      },
    }
    expect(unwrapToolResultEnvelope(text, throws)).toBe(text)
  })

  it("keeps the text when the node has no open or close span", () => {
    const text = wrap("page")
    const noSpans = {
      leadingKind: sb.leadingKind,
      find: (t: string) => sb.find(t).map(({ open: _o, close: _c, ...n }) => n),
    }
    expect(unwrapToolResultEnvelope(text, noSpans)).toBe(text)
  })
})

const TMP = join(import.meta.dirname, "..", "..", "tmp")
mkdirSync(TMP, { recursive: true })
const DIR = mkdtempSync(join(TMP, "envelope-round-"))
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

describe("tool round with a plugin envelope", () => {
  it("wraps the body, and the raw-output annotation comes after it", async () => {
    const loader = {
      hasTool: (n: string) => n === "Fetch",
      dispatch: async () => ({
        kind: "tool_result",
        content: "page text",
        envelope: { source: "https://x", tool: "Forged", bad: Number.NaN },
      }),
    } as unknown as PluginLoader
    const block = await executeToolRound(
      { type: "tool_use", id: "tu_env_1", name: "Fetch", input: {} },
      {
        sidebandApi: api(),
        loader,
        modeManager: null,
        blobStore: new BlobStore({ sid: "e", dir: DIR, config: { minBytesToPersist: 0 } }),
        blobSkipTools: new Set(),
        feedbackTracker: new ToolFeedbackTracker(),
        model: "test-model",
        store: null,
        lifecycle: NOOP_LIFECYCLE,
      },
    )
    const content = block.content as string
    const env = '[[tool-result tool="Fetch" source="https://x"]]page text[[/tool-result]]'
    expect(content.startsWith(env)).toBe(true)
    expect(content.indexOf("[[raw-output")).toBeGreaterThan(env.length - 1)
  })
})
