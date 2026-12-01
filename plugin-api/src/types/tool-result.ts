/**
 * The public result of a tool call at the plugin boundary (background
 * promotion design 7.4). A background job service gets it as the raw final
 * result of a promoted call, and posts it back in a job completion.
 *
 * It has one error field, `isError`. Phase 2 adds the public outcome.
 *
 * @module types/tool-result
 */

/** The final result of a tool call: the text and the error flag. */
export interface ToolResult {
  /** The model-facing text of the result. */
  readonly content: string
  /** True when the tool reported an error. */
  readonly isError: boolean
}
