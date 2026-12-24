/**
 * The fallback text of an error `tool_result` with no text.
 *
 * Anthropic answers 400 to an error result with empty content ("content cannot
 * be empty if `is_error` is true"). The saved record then blocks each later
 * turn and each resume. The text normally comes from a plugin. This is the
 * last guard, for a missing text, a failed text provider, or an old record.
 *
 * @module llm/error-result-text
 */

/** The text of an error result when nothing gave one. */
export const EMPTY_ERROR_RESULT_TEXT = "error"

/** `text`, or the fallback when `isError` is true and `text` is blank. */
export function errorResultText(text: string, isError: boolean | undefined): string {
  return isError === true && text.trim() === "" ? EMPTY_ERROR_RESULT_TEXT : text
}
