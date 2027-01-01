/**
 * Resolve Write tool arguments, including Cursor-shaped aliases.
 *
 * Canonical names are `file_path` and `content`. Models trained on Cursor's
 * Write schema often send `contents` (plural) instead of `content`. Execute-time
 * schema is not checked, so a missing `content` used to reach
 * `Bun.write(path, undefined)` and throw
 * `Bun.write(pathOrFdOrBlob, blob) expects a Blob-y thing to write`.
 *
 * This module is the one seam for "which string did the model mean?". Empty
 * `content` is valid (write an empty file). Unlike Glob's pattern resolver,
 * blank strings do not fall through to the alias: the first present string
 * among the keys wins, empty included.
 *
 * @module tools/write-input
 */

import { EMPTY_SYNTHETIC_TEXT, type SyntheticTextResolver } from "../agent/synthetic-text.ts"

import { type AliasedString, jsonTypeName } from "./glob-input.ts"
import {
  writeArgNotStringText,
  writeErrorText,
  writeMissingContentText,
  writeMissingPathText,
} from "./tool-result-text.ts"

/** Canonical body field, then the Cursor alias. First present string wins. */
export const WRITE_CONTENT_KEYS = ["content", "contents"] as const

/** Canonical path field. Kept as a list so future aliases share one resolver. */
export const WRITE_PATH_KEYS = ["file_path"] as const

/**
 * Pick the first present string among `keys` on `input`, including empty.
 *
 * Null is treated as absent. A non-string at a listed key is `invalid`
 * immediately (canonical-first), not skipped. Empty string is `ok` so Write
 * can create empty files.
 *
 * @param input - Raw tool input object.
 * @param keys - Field names in precedence order (canonical first).
 * @returns Discriminated result: ok / missing / invalid.
 */
export function aliasedStringAllowEmpty(
  input: Record<string, unknown>,
  keys: readonly string[],
): AliasedString {
  for (const key of keys) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    if (value == null) continue
    if (typeof value !== "string") {
      return { status: "invalid", key, got: jsonTypeName(value) }
    }
    return { status: "ok", key, value }
  }
  return { status: "missing" }
}

/**
 * Resolve the file body from `content` or alias `contents`.
 *
 * @param input - Raw Write tool input.
 * @returns Aliased-string result for the content keys.
 */
export function writeContentFromInput(input: Record<string, unknown>): AliasedString {
  return aliasedStringAllowEmpty(input, WRITE_CONTENT_KEYS)
}

/**
 * Resolve the destination path from `file_path`.
 *
 * @param input - Raw Write tool input.
 * @returns Aliased-string result for the path keys.
 */
export function writePathFromInput(input: Record<string, unknown>): AliasedString {
  return aliasedStringAllowEmpty(input, WRITE_PATH_KEYS)
}

/**
 * Path + body ready for `Bun.write`, or a model-facing error.
 *
 * @param input - Raw Write tool input.
 * @param text - Synthetic text resolver for the `tool_text.Write.*` errors.
 * @returns Ok with `filePath`/`content`, or an error string from the resolver.
 */
export function resolveWriteExecArgs(
  input: Record<string, unknown>,
  text: SyntheticTextResolver = EMPTY_SYNTHETIC_TEXT,
): { ok: true; filePath: string; content: string } | { ok: false; error: string } {
  const pathArg = writePathFromInput(input)
  if (pathArg.status === "invalid") {
    const { key, got } = pathArg
    return { ok: false, error: writeArgNotStringText(text, key, got) }
  }
  if (pathArg.status === "missing") {
    return { ok: false, error: writeMissingPathText(text) }
  }

  const contentArg = writeContentFromInput(input)
  if (contentArg.status === "invalid") {
    const { key, got } = contentArg
    return { ok: false, error: writeArgNotStringText(text, key, got) }
  }
  if (contentArg.status === "missing") {
    return { ok: false, error: writeMissingContentText(text) }
  }
  // The write would change a lone surrogate to U+FFFD.
  if (!contentArg.value.isWellFormed()) {
    const detail =
      "content must be well-formed UTF-16. Correct the input before you send Write again."
    return { ok: false, error: writeErrorText(text, detail) }
  }

  return {
    ok: true,
    filePath: pathArg.value,
    content: contentArg.value,
  }
}
