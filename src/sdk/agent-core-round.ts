/**
 * Round steps extracted from {@link AgentCore} so that file stays under the
 * 810-line gate: append the first user message of a turn, build the user
 * message after a tool round, record a model response, and list the tools
 * one turn advertises. Pure moves: the core passes its state in as deps.
 *
 * @module sdk/agent-core-round
 */

import { appendInitialTurnContent, appendRoundTurnContent } from "../agent/turn-content.ts"
import type { Diagnostics } from "../diagnostics/hub.ts"
import type { ContentBlock, Message, ToolResultBlock } from "../llm/messages.ts"
import type { StreamedResponse } from "../llm/transport/types.ts"
import { stripRepairKeywords } from "../tools/arg-repair.ts"

import {
  buildInitialUserContent,
  itemEvents,
  type NextRoundContentDeps,
  nextRoundContent,
} from "./agent-core-helpers.ts"
import { appendUserTurn } from "./conversation-history.ts"
import type { AgentEvent } from "./events.ts"
import type { HookContextEntry } from "./hook-context.ts"
import { type HostPorts, trackTakenOrigin, type UserRecordOrigin } from "./host-ports.ts"
import type {
  AgentCoreConfig,
  ModeProvider,
  PromptContributor,
  SessionPersistence,
  ToolAdvertisementFilter,
  ToolRegistry,
} from "./ports.ts"
import type { RoundRequest } from "./send-attempt.ts"
import {
  insertSessionTake,
  type SessionContextQueue,
  type SessionContextSideband,
} from "./session-context.ts"
import { harnessOrigin, type TurnInput } from "./turn-input.ts"

type TurnContentProviders = NonNullable<AgentCoreConfig["turnContentProviders"]>
type RoundTools = NonNullable<RoundRequest["tools"]>

/** What {@link recordModelResponse} needs from the core. */
export interface ResponseRecordDeps {
  readonly messages: Message[]
  readonly persistence: SessionPersistence | null
  readonly emit: (event: AgentEvent) => void
}

/** Build the response-record deps from the core's history and sink. */
export function responseRecordDeps(
  messages: Message[],
  persistence: SessionPersistence | null,
  emit: (event: AgentEvent) => void,
): ResponseRecordDeps {
  return { messages, persistence, emit }
}

/**
 * The response with no tool call when the output limit cut its batch
 * (`truncatedToolBatch`). Use it before the response goes into history and
 * before a dispatch: a cut call has arguments that the model did not finish.
 */
export function dropTruncatedCalls(response: StreamedResponse): StreamedResponse {
  if (!response.truncatedToolBatch) return response
  return { ...response, blocks: response.blocks.filter((b) => b.type !== "tool_use") }
}

/**
 * Record a model response: history, session log, and the item events.
 */
export function recordModelResponse(
  deps: ResponseRecordDeps,
  response: StreamedResponse,
  round: number,
): void {
  if (response.blocks.length > 0) {
    const id = response.providerMessageId
    deps.messages.push(
      id
        ? { role: "assistant", content: response.blocks, providerMessageId: id }
        : { role: "assistant", content: response.blocks },
    )
    deps.persistence?.appendAssistant(
      response.blocks,
      response.stopReason,
      response.usage,
      id ? { providerMessageId: id } : undefined,
    )
    for (const ev of itemEvents(response.blocks, round)) deps.emit(ev)
  }
}

/** What {@link appendInitialUserTurn} needs from the core. */
export type InitialUserTurnDeps = RoundUserContentDeps

/**
 * Build the first user message of a new turn, append it to history, persist
 * it, and emit `user_message`. Runtime markers follow orphan-repair results
 * because tool_result blocks must be immediately after their matching
 * tool_use.
 */
export async function appendInitialUserTurn(
  deps: InitialUserTurnDeps,
  opts: {
    userText: string
    orphanRepair: ToolResultBlock[]
    turnMarker: "aborted" | "resumed" | null
    turnContext: readonly HookContextEntry[] | undefined
    turnInput: TurnInput
    /** Who wrote `userText`, for the `user` record. */
    origin: UserRecordOrigin | undefined
  },
): Promise<void> {
  const { userText, orphanRepair, turnMarker } = opts
  const session = deps.sessionContext.take(deps.sideband, deps.messages)
  const initialUserContent = await buildInitialUserContent(deps, { ...opts, session })

  const tp = deps.turnContentProviders
  if (tp.length > 0) {
    await appendInitialTurnContent(initialUserContent, tp, turnMarker, deps.diagnostics)
  }
  // No content (empty user text, marker with no text): add no empty message.
  if (initialUserContent.length > 0) appendUserTurn(deps.messages, initialUserContent)

  const userRecordContent =
    orphanRepair.length > 0
      ? initialUserContent.filter((b) => b.type !== "tool_result")
      : initialUserContent
  const { sessionPersistence: store } = deps
  opts.turnInput.start(initialUserContent, userRecordContent, store, opts.origin)
  if (deps.sessionPersistence) commitContributors(deps.promptContributors)
  if (userText.length > 0) deps.emit({ type: "user_message", text: userText })
}

/**
 * Append one user message that the harness wrote (a mode attachment, a stop
 * hook note, a continue nudge) to history, with the session context that
 * waits, and persist it. No blocks: no message. The origin names the harness
 * text, not the session context.
 */
export function appendHarnessTurn(
  deps: RoundUserContentDeps,
  turnInput: TurnInput,
  content: ContentBlock[],
): void {
  const origin = harnessOrigin(content)
  insertSessionTake(content, deps.sessionContext.take(deps.sideband, deps.messages))
  if (content.length === 0) return
  deps.messages.push({ role: "user", content })
  turnInput.add(content, deps.sessionPersistence?.appendUser(content, origin))
}

/** What {@link buildRoundUserContent} needs from the core. */
export interface RoundUserContentDeps extends NextRoundContentDeps {
  /** Where the one `user` record of the round is saved (S2 4.1). */
  readonly sessionPersistence?: Pick<SessionPersistence, "appendUser" | "appendUserRollback"> | null
  readonly sideband: NonNullable<NextRoundContentDeps["sideband"]> & SessionContextSideband
  readonly diagnostics: Diagnostics
  readonly sessionContext: SessionContextQueue
  readonly messages: Message[]
  readonly turnContentProviders: TurnContentProviders
  readonly emit: (event: AgentEvent) => void
}

/**
 * The user message after a tool round. Session context (for example after a
 * mid-turn compaction) goes after the tool results, then the stream-interrupted
 * note, the mode attachment, the turn attachment blocks and save echoes, and
 * the queued host text, in the order the model sees them. One `user` record
 * holds all of that non-tool-result content, in that order (spec S2 4.1):
 * two records for one round lose the first one on restore. `batchContext`
 * (the `tool.didBatch` listener context) goes last, after the turn content
 * providers. Like the provider blocks, it is not persisted on its own.
 *
 * The record has one origin, with `midTurn`: the origin of the queued text
 * (none when the host does not know it), else the harness.
 *
 * After the record write, `saveEchoesCommitted` tells each contributor that
 * the content of this seam is in the session log (spec S2 4.4).
 */
export async function buildRoundUserContent(
  deps: RoundUserContentDeps,
  opts: {
    toolResults: ToolResultBlock[]
    salvaged: boolean
    round: number
    ports: HostPorts
    batchContext: readonly ContentBlock[]
  },
): Promise<ContentBlock[]> {
  const sessionTake = deps.sessionContext.take(deps.sideband, deps.messages)
  const taken = trackTakenOrigin(opts.ports)
  const { content, queuedText } = await nextRoundContent(
    deps,
    opts.toolResults,
    opts.salvaged,
    taken.ports,
  )
  insertSessionTake(content, sessionTake)
  const record = content.filter((b) => b.type !== "tool_result")
  if (deps.sessionPersistence) {
    const origin = queuedText ? taken.origin() : harnessOrigin(record)
    if (record.length > 0) {
      deps.sessionPersistence.appendUser(record, origin && { ...origin, midTurn: true })
    }
    commitContributors(deps.promptContributors)
  }
  const tp = deps.turnContentProviders
  if (tp.length > 0) {
    await appendRoundTurnContent(content, tp, opts.round, opts.salvaged, deps.diagnostics)
  }
  content.push(...opts.batchContext)
  if (queuedText) deps.emit({ type: "user_message", text: queuedText, queued: true })
  return content
}

/**
 * Tell every contributor that the content of this user-message seam is in the
 * session log (spec S2 4.4). Each call is in its own `try`: one contributor
 * that throws does not stop the others. The call is one time per seam, also
 * when no drain gave a block: a drain that moves its cursor in a tool handler
 * (the report gate) has its batch in a `tool_result` record, written before
 * the seam.
 */
function commitContributors(contributors: readonly PromptContributor[]): void {
  for (const c of contributors) {
    try {
      c.saveEchoesCommitted?.()
    } catch {
      // A bad contributor must not stop the commit of the others.
    }
  }
}

/**
 * The tool schemas one turn advertises to the model. Advertisement-time
 * filter (CLI `--tools` / SDK allow-list). Mode gating is deliberately NOT
 * applied here — modes keep the tool schema byte-stable and refuse at
 * dispatch. Prefer `config.toolFilter`; the deprecated
 * ModeProvider.filterTools is a last-resort fallback only.
 */
export function advertisedToolSchemas(
  registry: ToolRegistry,
  filter: ToolAdvertisementFilter | null,
  modeProvider: ModeProvider | null,
): RoundTools {
  const allTools: ReturnType<ToolRegistry["list"]> = registry.list()
  const advertisedTools =
    filter?.filter(allTools) ?? modeProvider?.filterTools?.(allTools) ?? allTools
  // M8: a tool with no text has no `description` key. U2: the one place that
  // removes the harness `x-ma-` keywords before any provider sees a schema.
  return advertisedTools.map((t) => {
    const input_schema = stripRepairKeywords(t.input_schema)
    return t.description === undefined
      ? { name: t.name, input_schema }
      : { name: t.name, description: t.description, input_schema }
  })
}
