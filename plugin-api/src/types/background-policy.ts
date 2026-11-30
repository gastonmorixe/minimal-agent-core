/**
 * Background policy contract of a tool (background promotion, phase 1b).
 *
 * A tool declares its defaults in the manifest (`trigger.tool.background`).
 * The user can change them in the config file (`background.tools.<T>`).
 * Core resolves the effective policy with the precedence
 * `clamp(user ?? manifest ?? builtinDefault, coreMin, coreMax)`.
 *
 * Core caps exist only for resource values (bytes into the context and the
 * auto-promote floor). No field limits a count of jobs, a job lifetime, a
 * count of idle runs or a count of pending results.
 *
 * @module types/background-policy
 */

/**
 * The job timeout of a promoted call: milliseconds counted from the promote,
 * or `"infinite"` for no timeout. The job service enforces it, not core.
 */
export type BackgroundJobTimeout = number | "infinite"

/**
 * The `background` object of a tool trigger in a plugin manifest, after the
 * loader parsed it. The manifest shorthand `background: true` gives
 * `{ promotable: true }`. `background: false` gives no policy object.
 *
 * The keys that the loader accepts are exactly the keys of this type. Any
 * other key is a load error.
 */
export interface ManifestBackgroundPolicy {
  /**
   * The tool author says that a running call of this tool is safe to
   * detach from the turn. Default `false`. A handler with
   * `interactive: true` cannot be promotable.
   */
  readonly promotable?: boolean
  /**
   * Promote a running call after this many milliseconds, counted from the
   * start of the run (queue and approval time do not count). `null` (the
   * default) turns the timer off. Core clamps the value to its floor and
   * ceiling. Needs `promotable: true`.
   */
  readonly autoPromoteAfterMs?: number | null
  /**
   * Let the model ask to start a call in the background. Default `false`.
   * Needs `promotable: true`.
   */
  readonly allowModelRequest?: boolean
  /**
   * The job timeout after a promote. A job service field: core checks only
   * its type and passes it on unchanged.
   */
  readonly jobTimeoutMs?: BackgroundJobTimeout
}

/**
 * The per-tool block of the user config (`background.tools.<T>`). The key
 * `<T>` is the canonical tool name or one of its aliases.
 */
export interface UserBackgroundToolPolicy {
  /**
   * Turn promotion off, or on. On has an effect only when the manifest of
   * the tool declares a policy object.
   */
  readonly promotable?: boolean
  /** Auto-promote delay in milliseconds, or `null` to turn the timer off. */
  readonly autoPromoteAfterMs?: number | null
  /**
   * Turn model requests off, or on. On has an effect only when the
   * manifest of the tool declares a policy object.
   */
  readonly allowModelRequest?: boolean
}

/** The `background` block of the user config, after the parse. */
export interface UserBackgroundConfig {
  /**
   * Global switch of the auto-promote timer. `false` turns the timer off for
   * every tool. `true` (the default) lets the per-tool values apply.
   */
  readonly autoPromote?: boolean
  /** Per-tool overrides, keyed by the canonical tool name or an alias. */
  readonly tools?: Readonly<Record<string, UserBackgroundToolPolicy>>
  /** The byte budget of the job results in one user message. */
  readonly maxCompletionBytesPerMessage?: number
  /** The largest share of the free context that job results can use. */
  readonly completionContextShare?: number
}

/** The effective background policy of one tool, after the resolution. */
export interface ResolvedBackgroundPolicy {
  /** A running call of the tool can be promoted. */
  readonly promotable: boolean
  /**
   * The auto-promote delay in milliseconds, clamped to the core floor and
   * ceiling, or `null` when the timer is off. Always `null` when the tool
   * is not promotable.
   */
  readonly autoPromoteAfterMs: number | null
  /**
   * The model can ask to start a call in the background. Always `false`
   * when the tool is not promotable.
   */
  readonly allowModelRequest: boolean
  /**
   * The manifest policy object, unchanged, for the job service (it resolves
   * the job fields, for example `jobTimeoutMs`). `undefined` when the
   * manifest declares no policy.
   */
  readonly manifest: ManifestBackgroundPolicy | undefined
}

/** The effective job-result delivery budget, after the resolution. */
export interface ResolvedBackgroundBudget {
  /** The byte budget of the job results in one user message. */
  readonly maxCompletionBytesPerMessage: number
  /** The largest share of the free context that job results can use. */
  readonly completionContextShare: number
}
