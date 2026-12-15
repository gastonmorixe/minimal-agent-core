/**
 * The one writer of control-action audit records (N2 / SPEC-FLEET-9 rule 4).
 *
 * Each control action gives two copies: a `control_action` session record
 * (through the {@link SessionPersistence} port) and one Notice line on the
 * diagnostics bus. The CLI attaches the ma.log sink (`GlobalLogSink`) at
 * Notice, so the line goes to `~/.minimal-agent/ma.log` with the session id.
 *
 * The entry holds only the sender, the action, a short target text, the
 * decision and a reason code. It never holds a token, a key, a mac or the
 * text of a control line. A write error never goes to the caller.
 *
 * @module sdk/control-audit
 */

import {
  type ControlActionEntry,
  type ControlRecordSender,
  type ControlSender,
  type ControlTargetFields,
  describeControlTarget,
} from "../../plugin-api/src/types/control-action.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"

import type { SessionPersistence } from "./ports.ts"

/** The diagnostics source of the ma.log line. */
export const CONTROL_AUDIT_SOURCE = "control.action"

export type {
  ControlActionEntry,
  ControlSender,
} from "../../plugin-api/src/types/control-action.ts"

/** The sender of a record: the given sender, else `unknown` (an old caller). */
export function recordSender(by: ControlSender | undefined): ControlRecordSender {
  return by ?? "unknown"
}

/** The one ma.log line of an entry. No secret: the entry holds none. */
export function controlAuditLine(entry: ControlActionEntry): string {
  const why = entry.reason !== undefined ? ` (${entry.reason})` : ""
  return `${entry.decision} ${entry.action} by ${entry.sender}: ${entry.target}${why}`
}

/**
 * Write one control-action record and its ma.log line. Best effort: a
 * persistence error goes to the diagnostics, never to the caller.
 *
 * @param entry - The action and its decision.
 * @param persistence - The session port, if the host gave one.
 * @param diagnostics - The diagnostics handle of the session.
 */
export function writeControlAction(
  entry: ControlActionEntry,
  persistence: Pick<SessionPersistence, "appendControlAction"> | undefined,
  diagnostics: Pick<Diagnostics, "notice" | "warn">,
): void {
  try {
    persistence?.appendControlAction?.(entry)
  } catch (err) {
    diagnostics.warn(
      "control.action-persist",
      `cannot write a control_action record: ${String(err)}`,
    )
  }
  diagnostics.notice(CONTROL_AUDIT_SOURCE, controlAuditLine(entry), {
    action: entry.action,
    sender: entry.sender,
    decision: entry.decision,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
  })
}

/** What {@link controlAuditorOf} reads on a core: its diagnostics, its persistence and its target. */
export interface ControlAuditSource {
  readonly diagnostics: Pick<Diagnostics, "notice" | "warn">
  readonly sessionPersistence: SessionPersistence | null
  getTarget(): ControlTargetFields
}

/** Make the {@link ControlAuditor} of one `AgentCore` (N2). It reads the core at each call. */
export function controlAuditorOf(core: ControlAuditSource): ControlAuditor {
  const read = (): ControlAuditTarget => ({
    diagnostics: core.diagnostics,
    persistence: core.sessionPersistence ?? undefined,
    currentTarget: () => core.getTarget(),
  })
  return {
    run: (by, change) => auditedTargetChange(by, read(), change),
    record: (entry) => {
      const audit = read()
      writeControlAction(entry, audit.persistence, audit.diagnostics)
    },
  }
}

/** The options that the target setters of `AgentCore` take for the audit (N2). */
export interface ControlByOpts {
  /** The transport sender: `user`, `web_token`, `acp_client`, `lead:<sid>`, ... */
  by?: ControlSender
}

/** The options of `AgentCore.switchTarget`: its `quiet` flag and the sender. */
export interface SwitchTargetOpts extends ControlByOpts {
  quiet?: boolean
}

/** One control action of `AgentCore`: a sender and the change it asked for. */
export interface ControlAuditor {
  /** Run one target change and write its record (see {@link auditedTargetChange}). */
  run<T>(by: ControlSender | undefined, change: () => T): T
  /** Write one record for a decision that a host made itself. */
  record(entry: ControlActionEntry): void
}

/**
 * Make the {@link ControlAuditor} of one core. `read` gives the live pieces
 * (the persistence may change after construction, so it is a function).
 */
/** The pieces of the session that a target change needs for its record. */
export interface ControlAuditTarget {
  /** The diagnostics handle of the session. */
  readonly diagnostics: Pick<Diagnostics, "notice" | "warn">
  /** The session port, if the host gave one. */
  readonly persistence: Pick<SessionPersistence, "appendControlAction"> | undefined
  /** The live target now. */
  currentTarget(): ControlTargetFields
}

/**
 * Run one target change and write its `control_action` record: accepted with
 * the live target after it, or refused (reason `invalid_target`) when it
 * throws. The throw goes on to the caller.
 *
 * @param by - The transport sender, if the host gave one.
 * @param audit - The session pieces for the record.
 * @param change - The change to run.
 * @returns What `change` returns.
 */
export function auditedTargetChange<T>(
  by: ControlSender | undefined,
  audit: ControlAuditTarget,
  change: () => T,
): T {
  const base = { action: "switch_target", sender: recordSender(by) } as const
  const write = (decision: "accepted" | "refused", reason?: string): void => {
    const target = describeControlTarget(audit.currentTarget())
    const entry: ControlActionEntry = { ...base, target, decision }
    writeControlAction(
      reason === undefined ? entry : { ...entry, reason },
      audit.persistence,
      audit.diagnostics,
    )
  }
  let result: T
  try {
    result = change()
  } catch (err) {
    write("refused", "invalid_target")
    throw err
  }
  write("accepted")
  return result
}
