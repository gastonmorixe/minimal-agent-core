/**
 * Core side of the tool-argument stream guard.
 *
 * The guard and the per-tool limits are public plugin contract
 * (`@minimal-agent/core/plugin-api/llm/tool-arg-guard`), so a provider
 * translator that buffers arguments can use the same rules and limits. This
 * module re-exports them for core code. There is one source of the limits.
 *
 * @module llm/codec/tool-arg-guard
 */

export {
  codePointLabel,
  createToolArgGuard,
  DEFAULT_TOOL_ARG_GUARD,
  type GuardTrip,
  MAX_TOOL_ARG_LOOP_CHARS,
  scanToolArgs,
  TOOL_ARGS_RUNAWAY_TAG,
  ToolArgGuard,
  type ToolArgGuardOptions,
  type ToolArgLimits,
  type ToolArgScanner,
  ToolArgsRunawayError,
  throwToolArgsRunaway,
  toolArgLimitsFor,
  toolArgsRunawayError,
} from "../../../plugin-api/src/llm/tool-arg-guard.ts"
