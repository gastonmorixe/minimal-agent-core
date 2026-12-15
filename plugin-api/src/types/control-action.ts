/**
 * Control actions: who asked for a change of the session, and what the host
 * did with the request (N2 / SPEC-FLEET-9, rules 1 and 4).
 *
 * A control action changes how the session runs, not what the model says:
 * a switch of the credential, provider, model or effort today. Each accepted
 * and each refused request writes one `control_action` session record and
 * one ma.log line. The record never holds a token, a key, a mac or the text
 * of a control line.
 *
 * @module plugin-api/types/control-action
 */

/**
 * The transport sender of a control action. The host sets it from the
 * channel that the request came on. A sender never sets it for itself.
 *
 * - `user`: a person at the host (the TUI editor).
 * - `lead:<sid>`: a signed line from the lead on the control file of a worker.
 * - `supervisor`: the sub-agent supervisor of this process.
 * - `web_token`: a holder of the web server token.
 * - `acp_client`: the stdio ACP client (the local editor).
 * - `inject:<source>`: a `prompt.inject` emit. `source` is the free-form plugin source.
 * - `peer:<sid>`: an intercom peer.
 */
export type ControlSender =
  | "user"
  | `lead:${string}`
  | "supervisor"
  | "web_token"
  | "acp_client"
  | `inject:${string}`
  | `peer:${string}`

/** The sender of a record: `unknown` when the caller gave no sender (an old caller). */
export type ControlRecordSender = ControlSender | "unknown"

/** The kinds of control action. `slash_command` is a control slash command that did not run. */
export type ControlActionKind = "switch_target" | "slash_command"

/** What the host did with the request. */
export type ControlDecision = "accepted" | "refused"

/**
 * One control action, as the session record and the ma.log line hold it.
 * The record adds `kind: "control_action"` and `ts` (the time of the decision).
 */
export interface ControlActionEntry {
  readonly action: ControlActionKind
  readonly sender: ControlRecordSender
  /**
   * What the action was for: the new target (`<provider>[:<credential>] <model> effort=<level>`)
   * or the command name (`/provider`). Never the arguments of a line, a key or a token.
   */
  readonly target: string
  readonly decision: ControlDecision
  /** Why the host refused it (for example `inject_source`, `bad_mac`). Absent for an accepted action. */
  readonly reason?: string
}

/** The target fields that {@link describeControlTarget} reads. */
export interface ControlTargetFields {
  readonly providerId?: string | undefined
  readonly credentialName?: string | undefined
  readonly model: string
  readonly effort?: string | undefined
}

/**
 * The `target` text of a switch: `<provider>[:<credential>] <model> effort=<level|default>`.
 *
 * @param t - The target.
 * @returns One line with no secret.
 */
export function describeControlTarget(t: ControlTargetFields): string {
  const who = `${t.providerId ?? "(no provider)"}${t.credentialName ? `:${t.credentialName}` : ""}`
  return `${who} ${t.model} effort=${t.effort ?? "default"}`
}
