/**
 * The lines that a rewind and an undo keep in the active file, and the late
 * lines that they save. Both acts use this file (`session-rewind.ts`,
 * `session-rewind-restore.ts`).
 *
 * A rewind goes back in the chat. It does not change which process has the
 * session open, and it does not change the target (credential, provider,
 * model, effort). So these records stay, in the same atomic replace as the cut:
 *
 * 1. Each `attach` and `detach` record. Without them, the running session
 *    reads as not attached, and a second resume gives no warning.
 * 2. The current target, as a `target_switch` record. Without it, a resume
 *    takes an older target than the live process.
 *
 * No record here counts in `countTail`, so the counts of the caller stay good.
 *
 * @module session/session-rewind-lines
 */

import { closeSync, fstatSync, fsyncSync, openSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { processDiagnostics } from "../diagnostics/hub.ts"
import { currentDiagnosticsScope } from "../diagnostics/run-scope.ts"

import { lastTargetSwitch } from "./session-restore.ts"
import type { MetaRecord, SessionRecord, TargetSwitchRecord } from "./session-store.ts"

/** One line of a session file that is a record, with its exact text. */
export interface RecordLine {
  /** The text of the line, with no newline. */
  raw: string
  /** The record of the line. */
  record: SessionRecord
}

/**
 * Tell whether a record is about a process. It belongs to the session file,
 * not to a chat, and a saved copy has none.
 *
 * @param r - The record
 * @returns `true` for an `attach` or a `detach` record
 */
export function isProcessRecord(r: SessionRecord): boolean {
  return r.kind === "attach" || r.kind === "detach"
}

/**
 * The lines of the cut part that stay after a rewind: each process record,
 * then the last `target_switch` record. They go after the prefix and before
 * the audit record.
 *
 * When an earlier switch of the cut part discarded thinking and the last one
 * did not, the last one gets `discardedThinking: true`. The prefix is older
 * than both, and the live chat has no thinking of it any more.
 *
 * @param cut - The lines from the target prompt to the end
 * @returns The raw lines, in file order with the switch last
 */
export function linesThatStay(cut: readonly RecordLine[]): string[] {
  const stay = cut.filter((l) => isProcessRecord(l.record)).map((l) => l.raw)
  const switches = cut.filter((l) => l.record.kind === "target_switch")
  const last = switches.at(-1)
  if (!last) return stay
  const discarded = (l: RecordLine): boolean =>
    l.record.kind === "target_switch" && l.record.discardedThinking
  const isExact = discarded(last) || !switches.some(discarded)
  stay.push(isExact ? last.raw : JSON.stringify({ ...last.record, discardedThinking: true }))
  return stay
}

/**
 * The `target_switch` record that an undo must add, so that the file still
 * names the target from before the undo.
 *
 * Its `discardedThinking` is true when the restored chat ended on another
 * target: the target of now cannot use the thinking of that one. It is false
 * after a switch and a switch back in the try. The record is then still
 * necessary, because a resume takes no target from the meta record.
 *
 * @param active - The records of the active file before the undo
 * @param restored - The records of the chat that comes back
 * @param meta - The meta record of the active file: the target with no switch
 * @param ts - The timestamp of the act
 * @returns The record, or `null` when the restored chat names the same target,
 *   or when no chat has a switch
 */
export function targetAfterUndo(
  active: readonly SessionRecord[],
  restored: readonly SessionRecord[],
  meta: MetaRecord,
  ts: string,
): TargetSwitchRecord | null {
  const now = lastTargetSwitch([...active])
  const then = lastTargetSwitch([...restored])
  if (!now && !then) return null
  const from = now ?? targetOfMeta(meta)
  const to = then ?? targetOfMeta(meta)
  const isSame =
    from.providerId === to.providerId &&
    from.credentialName === to.credentialName &&
    from.model === to.model &&
    // A meta record does not have the effort, so it says nothing about it.
    (!now || !then || now.effort === then.effort)
  if (isSame && then) return null
  return { kind: "target_switch", ...from, ts, discardedThinking: !isSame }
}

type Target = Pick<TargetSwitchRecord, "providerId" | "credentialName" | "model" | "effort">

function targetOfMeta(meta: MetaRecord): Target {
  const target: Target = { model: meta.model }
  if (meta.provider !== undefined) target.providerId = meta.provider
  if (meta.credentialName !== undefined) target.credentialName = meta.credentialName
  return target
}

/**
 * Add the late lines of another process to the saved copy of an act. When the
 * copy cannot take them, they go to the side file `<removedChatId>.late.jsonl`,
 * and a warning names it. It never throws: the chat is cut already, so an
 * error here cannot refuse the act.
 *
 * @param dir - The sessions directory
 * @param removedChatId - The id of the new saved copy
 * @param lateLines - The raw lines
 * @param act - The act for the warning, for example `A rewind of session x`
 * @returns The new size of the copy in bytes, or `null` when it did not take them
 */
export function saveLateLines(
  dir: string,
  removedChatId: string,
  lateLines: readonly string[],
  act: string,
): number | null {
  const text = `${lateLines.join("\n")}\n`
  try {
    return appendSynced(join(dir, `${removedChatId}.jsonl`), text)
  } catch (err) {
    const what = `${act} could not add ${lateLines.length} late line(s) of another process to the saved copy ${removedChatId} (${messageOf(err)}).`
    const side = `${removedChatId}.late.jsonl`
    try {
      appendSynced(join(dir, side), text)
      warnLate(`${what} The lines are in the file ${side}.`)
    } catch (sideErr) {
      // The lines are in no file now. Tell it: this must never be silent.
      warnLate(`${what} The file ${side} failed too (${messageOf(sideErr)}), so they are lost.`)
    }
    return null
  }
}

/**
 * Warn about late lines. Never throws.
 *
 * @param message - The text of the warning
 */
export function warnLate(message: string): void {
  try {
    const diagnostics = currentDiagnosticsScope() ?? processDiagnostics()
    diagnostics.warn("session-rewind.late-lines-not-saved", message)
  } catch {
    // The chat is cut: no error after the rename can go to the caller.
  }
}

/** Append, then fsync. Returns the new size of the file. */
function appendSynced(path: string, text: string): number {
  const fd = openSync(path, "a")
  try {
    writeFileSync(fd, text)
    fsyncSync(fd)
    return fstatSync(fd).size
  } finally {
    closeSync(fd)
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
