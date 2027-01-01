import { processDiagnostics } from "../../../diagnostics/hub.ts"
import type { Message } from "../../../llm/messages.ts"
import {
  beginHistoryEdit,
  commitHistoryEdit,
  prepareHistoryEdit,
} from "../../../session/session-history-edit.ts"
import {
  type PreparedRewind,
  type RewindDeps,
  type RewindDone,
  type RewindFailure,
  rewindSession,
} from "../../../session/session-rewind.ts"
import { listRemovedChats, restoreRemovedChat } from "../../../session/session-rewind-restore.ts"
import type { HistoryDidRewindPayload } from "../../hooks/channels.ts"
import type { RewindResult, SessionsWriteApi } from "../capabilities.ts"

export interface HistoryEditCommitNotice {
  targetUserId: string
  backupSid: string
  droppedRecordCount: number
}

export interface HistoryEditCommitInput {
  targetUserId: string
  backupSid: string
}

export interface PreparedHistoryEditCommit extends HistoryEditCommitInput {
  modelMessages: Message[]
}

/** The host side of a rewind and of an undo. Without it, each act is refused. */
export interface RewindHostHandler {
  /**
   * Called before the first write. Synchronous. It throws an Error with the
   * code `busy` or `compacting` to refuse the act.
   */
  beforeWrite(p: PreparedRewind): void
  /**
   * Called after the act is on the disk. An undo has the mode `stop`, because
   * no prompt follows it.
   *
   * @returns True when the host cut the live messages
   */
  afterWrite(done: RewindDone & { mode: "send" | "stop" }): Promise<boolean>
}

/** The session functions behind the capability. A test gives fakes. */
export interface RewindImpl {
  rewindSession: typeof rewindSession
  restoreRemovedChat: typeof restoreRemovedChat
  listRemovedChats: typeof listRemovedChats
}

export interface SessionsWriteDeps {
  dir?: string
  activeSessionId: string
  beforeCommit?: (input: PreparedHistoryEditCommit) => Promise<void>
  onCommitted?: (notice: HistoryEditCommitNotice) => Promise<void>
  canCommit?: () => boolean
  /** The rewind handler of the host, read at each call. */
  rewindHandler?: () => RewindHostHandler | undefined
  /** Emit `history.didRewind`. */
  emitDidRewind?: (p: HistoryDidRewindPayload) => void
  /** Default: the real functions. */
  impl?: RewindImpl
}

const REAL_IMPL: RewindImpl = { rewindSession, restoreRemovedChat, listRemovedChats }

/** Host adapter for the narrow, transaction-only sessions:write capability. */
export function createSessionsWriteApi(deps: SessionsWriteDeps): SessionsWriteApi {
  const impl = deps.impl ?? REAL_IMPL
  const sid = deps.activeSessionId
  const dirOpt = deps.dir === undefined ? {} : { dir: deps.dir }
  const removedChats = () => impl.listRemovedChats(sid, dirOpt)

  /** Run one act between the 2 host steps, then tell the plugins. */
  const act = async (
    mode: "send" | "stop",
    targetUserId: string | undefined,
    run: (rewindDeps: RewindDeps) => RewindDone | RewindFailure,
  ): Promise<RewindResult> => {
    // Refuse BEFORE the write: a cut file with a host that keeps the old live
    // messages gives a chat that differs from its file.
    const handler = deps.rewindHandler?.()
    if (!handler) {
      return {
        ok: false,
        code: "handler_unavailable",
        message: "this host cannot apply a rewind to the live conversation",
      }
    }
    // The return value goes through: core refuses a handler that gives a promise.
    const done = run({ ...dirOpt, beforeWrite: (p) => handler.beforeWrite(p) })
    if (!done.ok) return done
    let liveCut = false
    try {
      liveCut = await handler.afterWrite({ ...done, mode })
    } catch (err) {
      // The chat is cut on the disk, so the act is done.
      warn("the host did not apply the rewind", err)
    }
    try {
      deps.emitDidRewind?.({
        sid,
        kind: done.kind,
        ...(targetUserId === undefined ? {} : { targetUserId }),
        cutTs: done.cutTs,
        removedChatId: done.removedChatId,
        removedToolUseIds: done.removedToolUseIds,
        restoredToolUseIds: done.restoredToolUseIds,
      })
    } catch (err) {
      warn("history.didRewind was not sent", err)
    }
    const { removedChatId, removedRecords } = done
    return { ok: true, removedChatId, removedRecords, liveCut }
  }

  return {
    async rewind(input) {
      return act(input.mode, input.targetUserId, (d) => impl.rewindSession({ ...input, sid }, d))
    },
    async restoreRemovedChat(input) {
      return act("stop", undefined, (d) => impl.restoreRemovedChat({ ...input, sid }, d))
    },
    async removedChat() {
      return removedChats()[0] ?? null
    },
    async removedChats() {
      return removedChats()
    },
    async beginHistoryEdit(input) {
      return beginHistoryEdit({ ...input, sid: deps.activeSessionId }, deps)
    },
    async commitHistoryEdit(input) {
      // Refuse BEFORE the durable cut if no live-session reload coordinator is
      // registered. A disk-only success would leave stale AgentCore history.
      if (!deps.beforeCommit || !deps.onCommitted || !deps.canCommit?.()) {
        return {
          ok: false,
          code: "commit_handler_unavailable",
          message: "history edit cannot safely reload the active conversation",
        }
      }
      const prepared = prepareHistoryEdit({ ...input, sid: deps.activeSessionId }, deps)
      if (!prepared.ok) return prepared
      try {
        await deps.beforeCommit?.({ ...input, modelMessages: prepared.modelMessages })
      } catch (err) {
        return {
          ok: false,
          code: "commit_preflight_failed",
          message: err instanceof Error ? err.message : String(err),
        }
      }
      const committed = commitHistoryEdit({ ...input, sid: deps.activeSessionId }, deps)
      if (!committed.ok) return committed
      try {
        await deps.onCommitted({
          targetUserId: input.targetUserId,
          backupSid: input.backupSid,
          droppedRecordCount: committed.droppedRecordCount,
        })
      } catch (err) {
        return {
          ok: false,
          code: "commit_callback_failed",
          message: err instanceof Error ? err.message : String(err),
        }
      }
      return committed
    },
  }
}

function warn(text: string, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err)
  processDiagnostics().warn("plugin.host.sessions-write", `${text}: ${reason}`)
}
