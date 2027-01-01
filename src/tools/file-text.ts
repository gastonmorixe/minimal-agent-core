/**
 * Text rules of Read, Edit and Write: line numbers, BOM, UTF-8 and line breaks.
 *
 * @module tools/file-text
 */

import type { TruncateCtx } from "./truncation.ts"

const BOM = "\uFEFF"

/** The BOM (or "") and the text after it. Throws when the bytes are not valid UTF-8. */
export function decodeForEdit(bytes: Uint8Array, path: string): { bom: string; before: string } {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(
      `Edit cannot change this file, because it is not valid UTF-8. Nothing was changed. Ask the user before you change or replace it in a different way. File: ${path}`,
    )
  }
  const bom = text.startsWith(BOM) ? BOM : ""
  return { bom, before: text.slice(bom.length) }
}

/**
 * The BOM to keep and the text after it, for a full replacement of `old`. Read
 * hides the BOM from the model. A new file, or one with no BOM, stays exact.
 */
export function splitForWrite(
  old: Uint8Array | undefined,
  content: string,
): { bom: string; body: string } {
  const marked = old?.[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf
  return marked ? { bom: BOM, body: content.replace(/^\uFEFF+/, "") } : { bom: "", body: content }
}

/** True if `needle` does not have CRLF line breaks, and occurs in `text` when it has them. */
export function matchesWithCrlf(text: string, needle: string): boolean {
  const crlf = needle.replace(/\r?\n/g, "\r\n")
  return crlf !== needle && text.includes(crlf)
}

/**
 * Render the cat -n text body for a fully-read file. Extracted so the
 * media-aware and text-only branches of Read share one
 * implementation (and the offset/limit/_truncCtx contract stays in one place).
 */
export function renderTextRead(
  content: string,
  offset: number,
  limit: number | undefined,
  healedNote: string,
): { content: string; _truncCtx: TruncateCtx } {
  const allLines = content.split("\n")
  const start = offset
  const end = limit ? start + limit : allLines.length
  const slice = allLines.slice(start, end)

  // Return with line numbers (cat -n style)
  const numbered = slice.map((line, i) => `${start + i + 1}\t${line}`).join("\n")
  return {
    content: healedNote + numbered,
    _truncCtx: {
      totalBytes: Buffer.byteLength(content, "utf8"),
      totalLines: allLines.length,
      startLine: start,
    },
  }
}
