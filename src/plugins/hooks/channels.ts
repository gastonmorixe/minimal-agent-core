/**
 * Central channel registry.
 *
 * One source of truth for every named channel: shape, permission, doc.
 * The {@link Hooks} facade reads this to route emits/listens; the
 * loader reads it to gate plugin permissions.
 *
 * Adding a channel: append to {@link CHANNELS} below. Keep names
 * dot-separated and stable — once published, treat as a wire format.
 *
 * Payload typings live alongside as a {@link ChannelPayloads} map.
 *
 * @module plugins/hooks/channels
 */

import type { ChannelSpec } from "./types.ts"

/**
 * Catalog of every channel the agent core declares. Plugins may
 * register additional channels by calling `hooks.declare(...)` at
 * activation; those are not listed here.
 */
export const CHANNELS = [
  // -- Agent lifecycle --------------------------------------------------------
  /**
   * Emitted before plugins activate and the REPL boots.
   */
  {
    name: "agent.willStart",
    shape: "broadcast-async",
    permission: "hooks:agent.willStart",
  },
  /**
   * Emitted after plugins activated and bus is live.
   */
  {
    name: "agent.didStart",
    shape: "broadcast-async",
    permission: "hooks:agent.didStart",
  },
  /**
   * Emitted at the start of shutdown, before plugin teardown.
   */
  {
    name: "agent.willStop",
    shape: "broadcast-async",
    permission: "hooks:agent.willStop",
  },
  /**
   * Emitted after teardown completes; process is about to exit.
   */
  {
    name: "agent.didStop",
    shape: "broadcast-async",
    permission: "hooks:agent.didStop",
  },

  // -- Turn lifecycle ---------------------------------------------------------
  /**
   * Chain hook fired just before a queued user prompt is handed to the model.
   * Payload `{text: string}` is the raw buffer text (what the user typed).
   * Listeners may return `{payload: {text}}` to rewrite the model-facing
   * content (e.g. expand `@Michelle` into a peer XML tag) without changing
   * scrollback commit lines, or `{halt: true}` to veto the turn. The host
   * emits this from the REPL queue-drain path after shifting an item and
   * before `agent.run(text)`.
   */
  {
    name: "turn.willStart",
    shape: "chain",
    permission: "hooks:turn.willStart",
  },
  /**
   * Chain hook fired when the loop is about to end a turn with no pending
   * tool calls. Payload `TurnWillStopPayload`
   * `{lastAssistantText, stopHookActive, sid?, agentId?, leadSid?}`.
   * `{halt: true, reason}` asks the loop to continue with the reason as a
   * continuation note. Listeners may return `additionalContext`.
   */
  {
    name: "turn.willStop",
    shape: "chain",
    permission: "hooks:turn.willStop",
  },
  /**
   * Chain hook fired once per session start. Payload
   * `SessionWillStartPayload` `{source, sid, cwd, model}` where `source` is
   * `"startup" | "resume" | "clear" | "compact"`. It cannot block. Listeners
   * may return `additionalContext` for the first request.
   */
  {
    name: "session.willStart",
    shape: "chain",
    permission: "hooks:session.willStart",
  },
  /**
   * Chain hook emitted once by the host before the startup tree closes.
   * Payload `StartupRowsPayload` `{cwd, cols, rows}` (plugin-api
   * `types/startup-rows`). Each listener appends one row and returns
   * `{payload: {...payload, rows: [...payload.rows, row]}}`. The host
   * applies a short budget (about 250 ms) and prints nothing on timeout.
   * Listeners must not block or throw. Tones are semantic, never ANSI. It
   * cannot block startup: a `halt` only ends the chain early, and the host
   * ignores the halt flag and prints the rows collected so far.
   */
  {
    name: "startup.rows",
    shape: "chain",
    permission: "hooks:startup.rows",
  },
  /**
   * Emitted after the turn input is finalized, before the model call.
   */
  {
    name: "turn.didStart",
    shape: "broadcast-async",
    permission: "hooks:turn.didStart",
  },
  /**
   * Emitted one time at the end of a run that was not aborted and did not
   * throw: `turn.aborted` fires for those, with the same payload. A run can
   * also end after a tool batch, with no last answer of the model. The payload
   * is `TurnEndPayload` (sdk/lifecycle.ts). Its `ok` is true also for a
   * truncated run, so read `outcome` and `stopReason` (docs/hooks.md). Core
   * fills `usage`, `costUsd` and `durationMs` for the main turn only, and
   * `source` from the run option.
   */
  {
    name: "turn.didEnd",
    shape: "broadcast-async",
    permission: "hooks:turn.didEnd",
  },
  /**
   * Emitted when a turn is canceled (Ctrl+C, timeout, etc.).
   */
  {
    name: "turn.aborted",
    shape: "broadcast-async",
    permission: "hooks:turn.aborted",
  },

  // -- Message / wire ---------------------------------------------------------
  /**
   * Chain hook fired immediately BEFORE the transport send. Payload is
   * SendSnapshot `{messages, system, model, providerId?, request?, compact?}`.
   * `request` is a read-only view of tools, maxTokens, thinking, outputConfig,
   * temperature and requestType. `compact` is true on compaction sends.
   * Listeners may rewrite messages/system for redaction or `{halt:true}` to
   * block the network call. Wired via LifecyclePort.beforeSend in AgentCore.
   */
  {
    name: "message.willSend",
    shape: "chain",
    permission: "hooks:message.willSend",
  },
  /**
   * Emitted after the wire request is dispatched.
   */
  {
    name: "message.didSend",
    shape: "broadcast-async",
    permission: "hooks:message.didSend",
  },
  /**
   * Chain hook before context compaction (PreCompact analogue). `{halt:true}`
   * blocks the compact.
   */
  {
    name: "compact.willRun",
    shape: "chain",
    permission: "hooks:compact.willRun",
  },
  /**
   * Emitted after context compaction completes (PostCompact analogue).
   */
  {
    name: "compact.didRun",
    shape: "broadcast-async",
    permission: "hooks:compact.didRun",
  },
  /**
   * Emitted when the sticky Bash cwd changes (bare `cd` interception). Payload
   * `{from, to}`. CwdChanged analogue.
   */
  {
    name: "cwd.didChange",
    shape: "broadcast-async",
    permission: "hooks:cwd.didChange",
  },
  /**
   * Emitted when AGENTS.md / skill instructions are loaded into context.
   * Observation only (InstructionsLoaded analogue).
   */
  {
    name: "instructions.didLoad",
    shape: "broadcast-async",
    permission: "hooks:instructions.didLoad",
  },
  /**
   * Live multicast of model output tokens for the current turn.
   */
  {
    name: "message.tokens",
    shape: "stream",
    permission: "hooks:message.tokens",
  },

  // -- Tool lifecycle ---------------------------------------------------------
  /**
   * Chain hook fired AFTER mode/CLI permission gates and BEFORE tool IO.
   * Payload is ToolWillInvokePayload (`tool`, `toolUseId`, `input`, `cwd`, …).
   * Listeners may rewrite `input` (`{payload}`) or veto
   * (`{halt:true, reason}`). Silence allows the call; hooks cannot override a
   * prior mode deny. Wired via LifecyclePort.beforeTool / executeToolRound.
   */
  {
    name: "tool.willInvoke",
    shape: "chain",
    permission: "hooks:tool.willInvoke",
  },
  /**
   * Chain hook fired AFTER a tool returns (success or failure), BEFORE the
   * agent renders the result and pushes it to the model. Payload is a
   * ToolDidInvokePayload (see plugins/hooks/tool-lifecycle.ts) carrying the
   * tool name/input/cwd/ok/filePath plus two accumulators: `findings`
   * (structured results the AGENT renders into its own gutter/palette chrome)
   * and `notes` (model-facing one-liners the agent wraps in a
   * `<ma::agent::diagnostics>` annotation). Listeners push into the
   * accumulators and `return {payload}`; the agent reads the union back. The
   * diagnostics plugin (LSP/linter/formatter feedback) is the first consumer,
   * but the shape is tool-agnostic. Observation-only listeners just watch.
   */
  {
    name: "tool.didInvoke",
    shape: "chain",
    permission: "hooks:tool.didInvoke",
  },
  /**
   * Chain hook fired after a tool batch resolves and BEFORE the next
   * model call (PostToolBatch analogue). Payload
   * `{results:[{tool,toolUseId,ok}], round, endRun?}`. `{halt:true}` stops the
   * agentic loop as failed. `{payload:{...payload, endRun:true}}` ends the run
   * as completed, with no more model request.
   */
  {
    name: "tool.didBatch",
    shape: "chain",
    permission: "hooks:tool.didBatch",
  },
  /**
   * Observation-only: emitted after the mode/CLI permission gate evaluates a
   * tool_use (`{tool, allowed, reason?}`). For audit plugins; cannot veto.
   */
  {
    name: "tool.permissionChecked",
    shape: "broadcast-async",
    permission: "hooks:tool.permissionChecked",
  },

  // -- REPL lifecycle ---------------------------------------------------------
  /**
   * Emitted when the prompt becomes idle and ready for input.
   */
  {
    name: "repl.didEnterIdle",
    shape: "broadcast-sync",
    permission: "hooks:repl.didEnterIdle",
  },
  /**
   * Chain hook — listeners may veto a mode switch.
   */
  {
    name: "repl.modeWillChange",
    shape: "chain",
    permission: "hooks:repl.modeWillChange",
  },
  /**
   * Emitted after the active mode changes.
   */
  {
    name: "repl.modeDidChange",
    shape: "broadcast-async",
    permission: "hooks:repl.modeDidChange",
  },

  // -- Editor surface (history plugin, May 2026) -----------------------------
  /**
   * Sync broadcast fired BEFORE the editor applies a parsed key (arrow keys,
   * Ctrl+R, etc.). Payload carries `{key, buffer, cursor, result}` where
   * `result` is a mutable holder. Listeners may set `result.halt = true` to
   * consume the keystroke (suppress default handling) and optionally
   * `result.buffer`/`result.cursor` to replace editor state. Synchronous by
   * necessity — the editor's keystroke pump must not yield to async work
   * between bytes.
   */
  {
    name: "editor.key",
    shape: "broadcast-sync",
    permission: "hooks:editor.key",
  },
  /**
   * Plugin → host signal to replace the editor buffer. Payload
   * `{text, cursor?}`. The host listens on this channel and calls
   * EditorController.setBuffer(text) on the next repaint.
   */
  {
    name: "editor.buffer.set",
    shape: "broadcast-sync",
    permission: "hooks:editor.buffer.set",
  },
  /**
   * Fires after the editor buffer text changes. Payload
   * `{text, cursor: {row, col}}`. Dedup'd: only emits when the new text
   * differs from the last-emitted text. Use for overlays / autocomplete that
   * need to re-render their UI on each edit (slash-menu, `@`-mentions, file
   * picker, etc.). Async to avoid back-pressure on the keystroke pump.
   */
  {
    name: "editor.buffer.changed",
    shape: "broadcast-async",
    permission: "hooks:editor.buffer.changed",
  },
  /**
   * Plugin → host signal to paint a footer below the editor. Payload
   * `{lines: string[]}`. Empty array clears the footer. The host listens and
   * calls EditorController.setFooterLines() on the next repaint. Mirrors the
   * editor.buffer.set pattern. Used by overlays (slash-menu) that want to draw
   * without grabbing the EditorController directly.
   */
  {
    name: "editor.footer.set",
    shape: "broadcast-sync",
    permission: "hooks:editor.footer.set",
  },
  /**
   * Plugin → host signal to style ranges of the editor buffer (e.g.
   * at-mentions, slash tokens). Payload
   * `{spans: Array<{start:number, end:number, style: string}>, source?: string}`
   * where start/end are code-point offsets into the full buffer string (join
   * lines with `\n`), and `style` is an SGR open sequence (or a named token
   * later). `source` is a stable producer id (`'intercom'`, `'slash-menu'`);
   * each source owns a layer so concurrent plugins compose. Omitting source
   * writes the default layer. Empty spans clear that source only. The host
   * listens and calls EditorController.setBufferStyleLayer() (or
   * setBufferStyles for the default layer). Styles paint live input and are
   * also baked into submit commitLines so scrollback keeps the highlight.
   */
  {
    name: "editor.buffer.styles",
    shape: "broadcast-sync",
    permission: "hooks:editor.buffer.styles",
  },
  /**
   * Plugin → host temporarily override its own modal prompt. Payload
   * `{owner, prompt, continuationPrompt?}`. Only the active matching overlay
   * owner may set it; clear restores the current host mode prompt.
   */
  {
    name: "editor.prompt.set",
    shape: "broadcast-sync",
    permission: "hooks:editor.prompt.set",
  },
  /**
   * Plugin → host clear its temporary prompt by payload `{owner}`.
   */
  {
    name: "editor.prompt.clear",
    shape: "broadcast-sync",
    permission: "hooks:editor.prompt.clear",
  },
  /**
   * Plugin → host render a reusable picker overlay. Payload
   * `{owner, title?, rows: Array<{id, label, hint?, disabled?}>, selected, footer?}`.
   * The host owns display-width-safe rendering; the plugin owns selection
   * state and key handling through `editor.key`.
   */
  {
    name: "editor.picker.set",
    shape: "broadcast-sync",
    permission: "hooks:editor.picker.set",
  },
  /**
   * Plugin → host clear its picker overlay by payload `{owner}`.
   */
  {
    name: "editor.picker.clear",
    shape: "broadcast-sync",
    permission: "hooks:editor.picker.clear",
  },
  /**
   * Plugin → host signal to open a MODAL overlay that OWNS the input line.
   * Payload `{owner: string}` — a stable id for the opening overlay (its
   * plugin id). While owned, the host: (a) hides the prompt row + cursor so
   * the user can't type into a phantom buffer underneath the overlay, (b)
   * blocks `submit()` so the typed `/cmd` line can never leak to scrollback,
   * and (c) routes EVERY key — including printable characters and Backspace —
   * through the `editor.key` hook (printables arrive as single-char `key`
   * values, Backspace as `"Backspace"`) so the owner drives its own text input
   * via an internal draft instead of the shared prompt buffer. Used by
   * interactive command TUIs (/config, /usage). Distinct from
   * `editor.footer.set`, which only paints and leaves the prompt live
   * underneath. The owner MUST emit `editor.overlay.close` when it dismisses,
   * or pass an empty `{lines:[]}` footer is NOT enough.
   */
  {
    name: "editor.overlay.open",
    shape: "broadcast-sync",
    permission: "hooks:editor.overlay.open",
  },
  /**
   * Plugin → host signal to release a modal overlay opened with
   * `editor.overlay.open`. Payload `{owner: string}` (same id). The host
   * restores the prompt row + cursor and resumes normal key handling.
   * Idempotent + owner-checked: a close from a non-owner is ignored, so a
   * stale handler can't tear down a different overlay.
   */
  {
    name: "editor.overlay.close",
    shape: "broadcast-sync",
    permission: "hooks:editor.overlay.close",
  },
  /**
   * Host → plugin acknowledgment emitted immediately after a history-edit
   * command expansion has been enqueued. Payload `{prompt: string}`. The
   * history-edit plugin clears its temporary UI state only after this signal.
   */
  {
    name: "history.edit.expanded",
    shape: "broadcast-async",
    permission: "hooks:history.edit.expanded",
  },
  /**
   * Emitted by core one time after a rewind or an undo is on the disk and the
   * host applied it. Payload {@link HistoryDidRewindPayload}. A plugin with
   * background work uses the tool-use ids to mark work that a removed chat
   * started. A refused act emits nothing.
   */
  {
    name: "history.didRewind",
    shape: "broadcast-async",
    permission: "hooks:history.didRewind",
  },
  /**
   * One fresh queue batch between tool rounds, before media resolution.
   * Rewrite `{text}` for the model or halt just this injection. This is
   * not a new turn. It excludes tool results, attachments and history.
   */
  {
    name: "prompt.willInject",
    shape: "chain",
    permission: "hooks:prompt.willInject",
  },
  /**
   * Emitted after the user submits a non-empty prompt (queued for the agent).
   * Payload `{text, cwd, sid, exit, queuePos, source?}`.
   * `exit ∈ {submitted, canceled}`. `source` is a `PromptSource`
   * (`plugin-api/types/plugin`, typed payload `PromptSubmittedPayload`):
   * `user`, `command`, `expand`, `inject`, `recovery` or `continue`. It is
   * absent on older hosts; a consumer that needs typed text only must treat
   * absent as "not user". This is a QUEUE event (any origin): a plugin that
   * needs only typed input must use `editor.submitted`.
   */
  {
    name: "prompt.submitted",
    shape: "broadcast-async",
    permission: "hooks:prompt.submitted",
  },
  /**
   * Emitted once for each non-blank line that the user submits in the
   * interactive editor, BEFORE slash-command dispatch or expansion. Payload
   * `EditorSubmittedPayload` (`plugin-api/types/plugin`):
   * `{text, cwd, sid, submittedAt}`, where `text` is the raw line as typed
   * (a typed `/cmd args` line is sent as is). Only the editor path emits it:
   * `prompt.inject`, recovery, `/continue`, expansion and headless prompts
   * never do. Plugins that need user input (history) must use this channel.
   */
  {
    name: "editor.submitted",
    shape: "broadcast-async",
    permission: "hooks:editor.submitted",
  },
  /**
   * Plugin → host request to dispatch a registered slash command by line, e.g.
   * `{line: "/config"}`. The host runs it through the SAME registry path as a
   * typed `/cmd` submit (`dispatchCommand` → act on the CommandResult),
   * WITHOUT routing through the editor buffer / submit. This is what the
   * slash-menu uses when the user picks a command row: one Enter dispatches
   * the command (opening its TUI) instead of the fragile 'rewrite the buffer
   * then fake a submit' path, which raced the async editor.buffer.changed
   * re-open. Unknown / non-command lines are ignored. For skills
   * (model-routed) the menu still rewrites the buffer + submits; only
   * registered commands use this channel.
   */
  {
    name: "command.run",
    shape: "broadcast-async",
    permission: "hooks:command.run",
  },
  /**
   * Plugin → host request to enqueue a prompt as if the user had submitted it.
   * Payload `PromptInjectPayload`. Ordinary prompts can set `ownTurn` and
   * a `coalesceKey` scoped to a nonblank `source`. The host ignores blank
   * keys and keys longer than 128 UTF-16 units. Recurring prompts carry a top-level
   * `sessionId` and a nested `schedule`. Never infer ownership from `source`.
   * The REPL listens and routes the text through
   * the same queue/persist/wake/fan-out path as a real submit, so an injected
   * prompt fires BETWEEN turns (never mid-response) and survives crash/resume
   * like any queued submit. Blank text is ignored. Used by the `schedule`
   * plugin's heartbeat to run a scheduled prompt; reusable by any out-of-band
   * injector (CI push, channels, a watcher). `source` is a free-form origin
   * tag for diagnostics (e.g. `"cron:a1b2c3d4"`).
   */
  {
    name: "prompt.inject",
    shape: "broadcast-async",
    permission: "hooks:prompt.inject",
  },
  /**
   * Payload `ScheduleCancelPayload`: `{sessionId, id, instanceKey}`.
   * Remove only pending `latest` prompts for this session and instance.
   * Keep active work, manual prompts and every `all` occurrence.
   */
  {
    name: "schedule.cancel",
    shape: "broadcast-async",
    permission: "hooks:schedule.cancel",
  },
  /**
   * Plugin → host request to surface an async, between-turns notification to
   * the USER (a framed scrollback toast), NOT to the model. Rides the same
   * fire-and-forget EventBus as `prompt.inject`. Payload
   * `{source?, block?, text?}`: `block` is a CommandNoticeBlock
   * (icon/title/info/color/body[]/footer) the plugin styles and the HOST
   * frames with its own tool-transcript chrome (so plugins never hand-draw ╭│╰
   * borders or write to a process stream); `text` is the plain, ANSI-free line
   * the host persists to the session JSONL as a note record (audit/record,
   * survives resume, never folded into model context); `source` is a free-form
   * origin tag (e.g. `"intercom"`) for routing + future sinks. The intercom
   * arrival toast is the first consumer. Replaces the anti-pattern of a plugin
   * writing its own frame to ctx.stderr.
   */
  {
    name: "notification.emit",
    shape: "broadcast-async",
    permission: "hooks:notification.emit",
  },

  // -- Sub-agent lifecycle (delegation plugins) ------------------------------
  // Generic delegation signals. The agent core never emits or consumes these;
  // a delegation plugin (e.g. `sub-agents`) emits them around spawning a
  // background worker, and any plugin may listen. Report-back to the PARENT
  // rides the existing `prompt.inject` channel, not a new one.
  /**
   * Chain hook fired BEFORE a delegation plugin spawns a worker. Payload
   * carries the proposed spawn
   * `{task, agent?, model, isolation, depth, leadSid, ...}`. Listeners may
   * rewrite it (e.g. clamp model/effort) or `{halt:true, reason}` to veto —
   * the guardrail seam for depth/nesting caps, concurrency limits, budget, and
   * spawnable-type allowlists. Observation-only listeners just watch.
   */
  {
    name: "subagent.willSpawn",
    shape: "chain",
    permission: "hooks:subagent.willSpawn",
  },
  /**
   * Emitted after a worker process is launched. Payload
   * `{id, sid, label, type, model, pid, leadSid}`. For dashboards / presence /
   * task-linkage reactions.
   */
  {
    name: "subagent.didSpawn",
    shape: "broadcast-async",
    permission: "hooks:subagent.didSpawn",
  },
  /**
   * Emitted when a worker produces a result or progress checkpoint. Payload
   * `{id, sid, status, resultShort?, tokens?}`. The supervisor typically
   * follows this with a `prompt.inject` so the lead folds the result in
   * between turns.
   */
  {
    name: "subagent.didReport",
    shape: "broadcast-async",
    permission: "hooks:subagent.didReport",
  },
  /**
   * Emitted when a worker process terminates (clean, error, stopped, or timed
   * out). Payload `{id, sid, exit, status}`. Distinct from didReport: a worker
   * can report then exit, or exit without reporting (crash).
   */
  {
    name: "subagent.didExit",
    shape: "broadcast-async",
    permission: "hooks:subagent.didExit",
  },

  // -- Activity (host and delegation plugins) --------------------------------
  // Observation only. Core declares these channels and never emits them. The
  // typed payloads are in `plugin-api/types/plugin`, and the order rules are
  // in `docs/hooks.md`.
  /**
   * Emitted by the host when work starts and when it ends. Payload
   * `WorkDidChangePayload` `{sid, state, workId}`, where `state` is `"active"`
   * or `"idle"`, and `workId` is the same for one start and its end.
   */
  {
    name: "work.didChange",
    shape: "broadcast-async",
    permission: "hooks:work.didChange",
  },
  /**
   * Emitted by the host when a run starts or stops to wait for the user.
   * Payload `WaitDidChangePayload` `{sid, waitId, kind, state}`, where `state`
   * is `"open"` or `"closed"`. A consumer must accept a `kind` that it does
   * not know.
   */
  {
    name: "wait.didChange",
    shape: "broadcast-async",
    permission: "hooks:wait.didChange",
  },
  /**
   * Emitted by a plugin that owns background items. Payload
   * `BackgroundDidChangePayload` `{sid, source, waking}`: `waking` is the full
   * count of one `source`, not a difference.
   */
  {
    name: "background.didChange",
    shape: "broadcast-async",
    permission: "hooks:background.didChange",
  },
] as const satisfies readonly ChannelSpec[]

export type ChannelName = (typeof CHANNELS)[number]["name"]

/** Payload of `history.didRewind`. */
export interface HistoryDidRewindPayload {
  /** The session that changed. */
  sid: string
  kind: "rewind" | "undo"
  /** The first removed prompt. Absent for an undo. */
  targetUserId?: string
  /**
   * The place of the cut in chat time, not the time of the act. For a rewind:
   * the timestamp of the first removed prompt. For an undo: the timestamp of
   * the first record after the last rewind or undo, or the time of the act
   * when there is none.
   */
  cutTs: string
  /** The id of the saved copy of the chat before the act. */
  removedChatId: string
  /** The tool calls that are no longer in the active chat. */
  removedToolUseIds: readonly string[]
  /** The tool calls that an undo put back. */
  restoredToolUseIds: readonly string[]
}

/** Quick-lookup map; built once at module load. */
export const CHANNEL_BY_NAME: ReadonlyMap<string, ChannelSpec> = new Map(
  CHANNELS.map((c) => [c.name, c]),
)

/** True if `permission` matches `required`, including `*` suffix wildcards. */
export function permissionMatches(granted: string, required: string): boolean {
  if (granted === required) return true
  if (granted.endsWith("*")) {
    const prefix = granted.slice(0, -1)
    return required.startsWith(prefix)
  }
  return false
}

/** True if any granted permission satisfies `required`. */
export function hasPermission(granted: readonly string[], required: string): boolean {
  for (const g of granted) if (permissionMatches(g, required)) return true
  return false
}
