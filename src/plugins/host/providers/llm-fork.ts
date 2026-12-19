/**
 * `ctx.host.llmFork` (capability `llm:fork`, memory summary spec 5.3.3).
 *
 * The host only adapts the fork port of the session. All snapshot and replay
 * logic lives in core (`sdk/live-fork.ts`). The port comes from:
 *
 * 1. the current session scope (`SessionScope.liveFork`), for a host that
 *    builds a session scope (`Session` with `pluginScope`);
 * 2. else the host option `liveFork` (`BuildHostOptions.liveFork`), for a
 *    host with one session for each process and no scope (the CLI);
 * 3. else none: kind `"unavailable"`.
 *
 * The host shutdown signal aborts a fork in flight, with the caller signal.
 * It never throws: a throw of the port is kind `"error"`.
 *
 * @module plugins/host/providers/llm-fork
 */

import type {
  LlmForkApi,
  LlmForkAvailability,
  LlmForkKind,
  LlmForkRequest,
  LlmForkResult,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

import { currentSessionScope } from "../../../infra/session-scope.ts"
import type { LiveForkPort } from "../../../sdk/live-fork.ts"

/** Injectable dependencies of {@link createLlmForkApi}. */
export interface LlmForkDeps {
  /** The fork port when no session scope gives one (the CLI). */
  liveFork?: () => LiveForkPort | undefined
  /** Host shutdown signal. When it aborts, the fork in flight aborts. */
  shutdownSignal?: AbortSignal
}

function refusal(kind: LlmForkKind, detail?: string): LlmForkResult {
  const error = kind === "error" ? { reason: "other" as const } : {}
  return {
    kind,
    ok: false,
    text: "",
    durationMs: 0,
    prefixHash: "",
    model: "",
    provider: "",
    ...error,
    ...(detail ? { detail } : {}),
  }
}

/** The error text, capped. An empty message falls back to the error name. */
const errorText = (err: unknown): string =>
  ((err instanceof Error ? err.message || err.name : String(err)) || "unknown error").slice(0, 200)

/** The port of the session: the scope first, then the host option. A throw gives none. */
function resolvePort(deps: LlmForkDeps): LiveForkPort | undefined {
  try {
    return currentSessionScope()?.liveFork ?? deps.liveFork?.()
  } catch {
    return undefined
  }
}

/**
 * Build the frozen `llm:fork` API of the plugin host.
 *
 * @param deps - The host fork port and shutdown signal.
 * @returns The API that a plugin gets as `ctx.host.llmFork`.
 */
export function createLlmForkApi(deps: LlmForkDeps): LlmForkApi {
  return Object.freeze({
    available: (): LlmForkAvailability => {
      try {
        return resolvePort(deps)?.available() ?? { ok: false }
      } catch {
        return { ok: false }
      }
    },
    forkLive: async (req: LlmForkRequest): Promise<LlmForkResult> => {
      const port = resolvePort(deps)
      if (!port) return refusal("unavailable")
      try {
        // Inside the try: a null `req` gives a result, not a TypeError.
        const signals = [req?.signal, deps.shutdownSignal].filter(
          (s): s is AbortSignal => s !== undefined,
        )
        const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined
        if (signal?.aborted) return refusal("aborted")
        return await port.forkLive({ ...req, ...(signal ? { signal } : {}) })
      } catch (err) {
        return refusal("error", errorText(err))
      }
    },
  })
}
