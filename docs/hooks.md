# Hooks — lifecycle policy seams

Plugin hooks participate in the agent's lifecycle pipeline. Observation-only
events ride the EventBus (`broadcast-async`); veto/rewrite seams ride the
HookBus (`chain`, `broadcast-sync`, `stream`).

AgentCore never imports HookBus. It depends on [`LifecyclePort`](../src/sdk/lifecycle.ts)
(DIP). The host wires [`LifecyclePortAdapter`](../src/adapters/lifecycle-port-adapter.ts)
over `loader.hooks()`.

## Declaring a hook

Hooks exist only inside plugins. Core itself reads no user hook config. A plugin
can give users one with `ctx.hookEvents` (see below).
A plugin declares them in `manifest.json` under `headless.hooks[]`
(parsed by `parseHookSub` in `src/plugins/manifest.ts`):

```json
{
  "permissions": ["hooks:tool.willInvoke"],
  "headless": {
    "hooks": [{
      "id": "deny_dangerous_bash",
      "channel": "tool.willInvoke",
      "handler": { "type": "module", "path": "./handlers/deny.ts", "export": "default" },
      "priority": 10,
      "timeoutMs": 2000,
      "failClosed": false,
      "observeOnly": false
    }]
  }
}
```

The allowed keys are `id`, `channel`, `handler`, `priority`, `observeOnly`,
`timeoutMs`, `failClosed` and `host`. Any other key is a manifest error.

`host: true` gives the handler `ctx.host`: the same memoized capability host
that an event subscription with `host: true` gets. It has only the
capabilities of the manifest `capabilities` (default deny; for example
`ctx.host.sessionFiles` for `sessions:files`). Without `host: true` (the
default), `ctx.host` is not set. Do not use it on a high-frequency channel.

The loader (`src/plugins/loader/hook-subs.ts` and `resolveHookSub` in
`loader/event-subs.ts`) logs and drops a hook when:

- the channel is not in `channels.ts`.
- `permissions[]` does not grant the channel's permission.
- the handler is not `type: "module"`. **Subprocess hook handlers are not
  supported.** Subprocess handlers work only for `events[]`, which cannot
  veto or rewrite.
- the module cannot be found or imported, or has no default-export
  function.
- the manifest sets `requiresUnsafeHooks: true` and `UNSAFE_HOOKS=1` is not
  set. This skips every hook in the plugin. Its tools and events still
  load.

A handler is `(payload, ctx) => result | Promise<result>`. `ctx` is a
`HookHandlerContext` with `channel`, `packageDir`, `cwd`, `env`, `abort`,
`priority`, `emit(channel, payload)`, `log`, `agent`, and, when available,
`stderr` and `listCommands`.

## Exact event subscriptions for configuration hooks

In a module hook handler or slash command, `ctx.hookEvents` gives access to
public events on the asynchronous EventBus. It is absent without an agent
session. The same session gets the same port on each call, so a command can
replace subscriptions installed at startup.

```ts
const off = ctx.hookEvents?.on("build.done", async (payload) => {
  await recordBuild(payload)
})
// Before replacing the subscription:
off?.()
```

Names are exact. There are no patterns or wildcard subscriptions. Delivery
runs on a microtask in the emitting session. Unsubscribe or bus disposal
cancels queued calls, not a callback that has already started. Listeners
cannot block a producer or change a policy decision.

A subscription starts only when a handler calls `on()`. Core does not replay
events, so an event emitted earlier in startup is not delivered.

Core does not filter on `payload.sid`. That field can name a subject and not
the emitter: in `subagent.didReport` and `subagent.didExit` it is the id of
the worker, and the event arrives in the lead session. A hook script that needs
only its own session must compare `payload.sid` with the top-level `sid` of its
input.

### Public and private events

EventBus names are public by default. An event is private when its payload is
raw editor or keystroke state, command text, a full conversation or memory
body, or a value that JSON cannot hold. `isPrivate(name)` returns true and
`on` returns `undefined` for a private name, and for each core channel that is
not on the EventBus. The private names of core are in `PRIVATE_EVENTS`
([`src/plugins/hook-events.ts`](../src/plugins/hook-events.ts)):

| Reason | Names |
|--------|-------|
| Raw editor or keystroke state | `editor.key`, `editor.buffer.set`, `editor.buffer.changed`, `editor.submitted`, `history.edit.expanded`, `prompt.input.changed` |
| Command text (a request that the host runs) | `command.run`, `prompt.inject` |
| Full conversation or memory body | `message.didSend` (all messages and the system prompt), `memory.saved` |
| JSON cannot hold it | `quota.headersReceived` (a `Map`) |

Two events that carry text are public by decision:

- `prompt.submitted` carries the prompt text. A configuration hook on it can
  read each prompt that enters the queue.
- `notification.emit` can carry full message text, for example of a message
  that arrives through Intercom. It stays public because it is already a
  native hook channel of `ma-hooks-plugin`, so a private name here would hide
  nothing.

### `privateEvents` (manifest field)

A publisher can exclude its own exact names. For example, a plugin with
`"id": "build"` can set `"privateEvents": ["build.secret"]` in the
`headless` block of `manifest.json`, next to `events`. Start each name with
the plugin ID and a dot. Use nonempty dot-separated parts with ASCII letters,
digits, underscores or hyphens. The name of a core channel (`channels.ts`) is
refused, so a plugin with the ID `prompt` cannot hide `prompt.submitted`. An
invalid or refused entry is a manifest error, and the loader skips the plugin.

Know the limits of this field:

- It is a prefix check on the plugin ID, not a proof of ownership. Core does
  not check which plugin emits an event. An event that is not in
  `channels.ts` (for example `target.didSwitch`) has no protection from a
  plugin with that prefix as its ID.
- A plugin whose event names do not start with its ID cannot hide them this
  way. For example, `sub-agents` emits `subagent.*` and `ma-bg` emits
  `bgjob.*`.
- It is not a security boundary between plugins. Plugins already run code in
  the process.

Privacy here only limits configuration hooks. Ordinary plugin listeners still
receive these events. Never publish credentials on the bus.

## Shapes

| Shape | Bus | Blocking? | Can rewrite / veto? |
|-------|-----|-----------|---------------------|
| `chain` | HookBus | Yes (awaited) | Yes — `{payload}`, `{halt:true}` |
| `broadcast-sync` | HookBus | Yes (inline) | Via shared mutable holders (e.g. `editor.key`) |
| `broadcast-async` | EventBus | No | No |
| `stream` | HookBus | Producer-driven | N/A |

## Policy decision contract

Typed as `PolicyDecision<T>` in `src/sdk/lifecycle.ts`:

- **`allow`** — continue; `payload` may be rewritten (updated tool input, redacted messages)
- **`deny`** — stop; `reason` is model/user-facing
- **`ask`** — reserved. `isDenied()` treats it as deny until an ask-user host path exists. No listener return maps to it.

HookBus listener returns map to decisions:

| Listener return | Decision |
|-----------------|----------|
| `void` / `undefined` | allow (pass-through) |
| `{ payload }` | allow with rewrite |
| `{ halt: true, reason? }` | deny |
| `{ payload, halt: true }` | deny (payload kept for audit) |
| `{ additionalContext: HookContextEntry[] }` | allow, plus context entries (also valid next to `payload` / `halt`). An entry is a `string` or `{ text: string; position?: "before" \| "after" }` |

### Hook context (`additionalContext`)

A `chain` listener may return `additionalContext: HookContextEntry[]`, alone
or with `payload` / `halt`. An entry is a `string` or
`{ text: string; position?: "before" | "after" }`. A string, and an object
with no `position`, mean `"after"`. A plugin imports the type with
`import type { HookContextEntry } from "@minimal-agent/core/plugin-api/types/plugin"`.
It is defined in `plugin-api/src/types/hook-context.ts` (the one source of
truth), and core re-exports it from `@minimal-agent/core/sdk/lifecycle` for
hosts.
`emitChain` collects the entries as they are, in listener order, into
`ChainEmitResult.additionalContext`. That field is always an array, also on a
halt. `chainResultToDecision` copies it onto `PolicyDecision.additionalContext`
only when it is not empty (an empty array leaves the field unset).
Every site wraps the texts with `wrapHookContext`, and
`splitHookContext` splits entries into `{ before, after }`
([`src/sdk/hook-context.ts`](../src/sdk/hook-context.ts)). Blank entries are
dropped. For a `failClosed` listener, a malformed entry (no string `text`, or
a `position` that is not `"before"` or `"after"`) is a malformed result and
denies. For other listeners a malformed entry is skipped.

`position` counts only on `turn.willStart` and `session.willStart`. On every
other channel the entry text lands where the table says and the position is
ignored. Where the context lands:

| Channel | Destination |
|---------|-------------|
| `tool.willInvoke` / `tool.didInvoke` | Appended to that call's tool result (a text block when the result is a block array). Position ignored |
| `turn.willStart` | The first user message of the turn (`AgentCore.run(text, { additionalContext })`): `"before"` entries before the prompt, the rest after it |
| `turn.willStop` | Part of the continuation note (only on a halt). Position ignored |
| `session.willStart` | `AgentCore.addSessionContext`: one time, in the next user message. In the first user message of a turn, `"before"` entries before the prompt, the rest after it |
| `tool.didBatch` | One text block at the end of the user message of the next request: after the tool results and after the turn-content provider blocks. The block has one `<ma::agent::policy>` line for each entry. Not written to the session log: the live history has it, but a resumed session (`--resume`, or a reload of the history from the log) does not. Thus the model of a resumed session does not see it, and the first request after the resume does not match the old cache prefix at that message. Position ignored |
| other chain channels (`subagent.willSpawn`, ...) | As before. Position ignored |

Order of the first user message of a turn:

1. leading `tool_result` blocks (orphan repair) and turn markers (abort or
   resume marker, mode change, turn attachments, save echoes), unchanged;
2. session `"before"` block, then `turn.willStart` `"before"` block;
3. the user text;
4. session `"after"` block, then `turn.willStart` `"after"` block.

**Behavior change:** a plain string `session.willStart` entry now lands
AFTER the user text, the same as on every other channel. Before hook context
positions, session context landed before the user text. Return
`{ text, position: "before" }` to keep the old placement.

Each group is one text block, wrapped by `wrapHookContext`. An empty group
adds no block. Session context that lands in a later user message (mid-turn,
or after a compaction inside a turn) goes before that message content,
after the leading `tool_result` blocks: the `"before"` block, then the
`"after"` block.

Session context is part of the message history, so it is persisted and stays
in later requests and on resume. The system prompt does not change, so the
prompt cache prefix stays the same: only the newest message changes.
Dedupe: when a user message in the current history already has a text
block with the same wrapped lines, no second block is added. Each group
(before, after) dedupes on its own against every text block of every user
message, before or after the user text. So a resume that sends the same
`session.willStart` context again adds nothing, also for a block that an
older version persisted before the text. New or changed lines add a new
block. A block does not record its position: a new `"before"` group whose
text equals an old `"after"` block is not added again, and that text stays
after. Within one take, an `"after"` entry with the same text as a
`"before"` entry is dropped, so the text lands one time, before.

**Silence never approves past a hard gate.** Mode/CLI permission deny runs
*before* `tool.willInvoke`. Hooks may further deny or rewrite; they cannot
allow a tool the mode already refused.

## Errors, timeouts, and approval gates (`failClosed`)

A `chain` listener that throws, rejects, or exceeds its `timeoutMs` is
logged and skipped. The chain goes on (fail open). With no other
listener, the result is allow. So a buggy unrelated hook cannot block
all progress.

A hook whose job is to approve or deny (an approval gate) sets
`failClosed: true` in its manifest entry (`hooks[].failClosed`, or the
`failClosed` listen option). For that listener only, a throw, a
rejection, or a timeout halts the chain (a deny, with the failure facts). On
`tool.willInvoke`, the model gets a tool error for that one call, and the
turn continues. `failClosed` cannot be combined with `observeOnly`.
`timeoutMs` has no default: omit it, and the bus waits for the listener.

## Pipeline order (tools + send)

```text
model tool_use
  → CLI --tools / mode permissions          (hard deny)
  → tool.permissionChecked                  (observe)
  → tool.willInvoke / LifecyclePort.beforeTool
  → execute (Write/Edit/Bash/plugin)
  → tool.didInvoke
  → tool_result to model
  → tool.didBatch                           (after the batch)
  → message.willSend / LifecyclePort.beforeSend
  → network
  → message.didSend
```

### Concurrent tool calls (waves)

When the concurrency cap is more than 1, the runs of concurrency-safe tool
calls in a batch can overlap (a wave). The hook order stays the same for
each call:

- `tool.willInvoke` runs one call at a time, in call order. The next call
  does not start its admission before the admission of the call before it
  ends.
- Inside a wave, `tool.didInvoke` runs one call at a time, in END order:
  the first call to end its run goes first. Each payload is for one call,
  keyed by its `toolUseId`. The result chain, the blob write and the host
  `outcome` event of the call run in the same step. The save and the SDK
  events (`tool_output`, `tool_result`) stay in call order.
- Between these two hooks, the run of a call can overlap with the runs of
  other calls. Thus, a listener must key per-call state by `toolUseId`. Do
  not keep "the current call" in one variable, and do not expect the
  `tool.didInvoke` order to be the call order.
- `tool.didBatch` still runs one time after the batch, with the results in
  call order. A listener can end the run there, with no more model request:
  `{halt: true}` ends it as `failed`, and
  `{payload: {...payload, endRun: true}}` ends it as `completed`. A `halt` of
  a later listener wins over `endRun`. With `endRun`, the `additionalContext`
  of the listeners is dropped, and `turn.willStop` does not run. A listener
  with a lower priority sees `payload.endRun` and can do its end work there.
- In a wave, a call gets its run slot before `tool.willInvoke`. Thus
  `tool.willInvoke` runs for a call only when the call can start right
  after it, and a slow human approval holds one run slot. A call that
  waits for a slot when the user aborts gets the "tool aborted by user"
  result with no `tool.willInvoke` and no `tool.didInvoke`
  (`tool.permissionChecked`, an observe hook, fires before the slot wait).
- When the loop itself fails (for example, a save throws) while a later
  call is in `tool.willInvoke`, that call ends with no run.
- `tool.didInvoke` runs only for a call whose result is saved. When the
  loop fails (for example, a save throws), a later call that ended its run
  gets no `tool.didInvoke`. One exception: when the loop fails while a
  later call already runs its post-run steps (in the post-run section),
  the `tool.didInvoke` of that call can still run, but its result is not
  saved.

When the user aborts, a call that passed tool.willInvoke can end with the
aborted result, with no run or no tool.didInvoke. This happens in the
serial path too. In a wave, it can also happen to a call that the
per-input check made serial while it waits for earlier calls.

When the loop itself fails, a call can also end with no run or with no
saved result. This happens only when saving an earlier result fails. Then
a later call that is in tool.willInvoke ends with no run, and a later call
that already runs its post-run steps can run tool.didInvoke, but its result
is not saved.

## Channel catalog (policy-relevant)

| Channel | Shape | Known analogue | Wired? |
|---------|-------|-----------------|--------|
| `turn.willStart` | chain | UserPromptSubmit | Yes (REPL `repl-editor-hooks.ts`, headless, host mode) |
| `prompt.willInject` | chain | Mid-turn queue batch | Yes (AgentCore, `beforeQueuedPrompt`) |
| `turn.willStop` | chain | Stop | Yes (AgentCore, `TurnStopGate`) |
| `session.willStart` | chain | SessionStart | Yes (host: startup/resume. AgentCore: compact) |
| `tool.willInvoke` | chain | PreToolUse | Yes (`executeToolRound`) |
| `tool.didInvoke` | chain | PostToolUse | Yes. Rewrite only: `afterTool` keeps the payload and ignores `halt` |
| `repl.modeWillChange` | chain | — | Declared, but nothing emits it yet |
| `tool.didBatch` | chain | PostToolBatch | Yes (AgentCore) |
| `message.willSend` | chain | (wire redaction) | Yes (AgentCore) |
| `message.didSend` | broadcast-async | — | Yes |
| `compact.willRun` / `compact.didRun` | chain / async | Pre/PostCompact | Yes |
| `subagent.willSpawn` | chain | SubagentStart (blocking) | Yes (plugin) |
| `agent.*` / `turn.didEnd` / `turn.aborted` | broadcast-async | Session/Stop | Yes (host) |
| `cwd.didChange` | broadcast-async | CwdChanged | Yes |
| `instructions.didLoad` | broadcast-async | InstructionsLoaded | Yes |
| `history.didRewind` | broadcast-async | None | Yes, when the host sets a rewind handler (see below) |
| `editor.*` | sync/async | — | Yes (Tier 3) |
| `work.didChange` / `wait.didChange` / `background.didChange` | broadcast-async | None | Not by core. The host and plugins emit them (see below) |

`editor.submitted` is the typed editor line (for user-input consumers such as history); `prompt.submitted` is the queue event for any origin (see its `source`).

`prompt.willInject` runs once for each nonblank batch that the input queue
supplies between tool rounds. It takes `{text}` and requires
`hooks:prompt.willInject`. Return `{payload: {text}}` to change the text
before media resolution and session storage. Queue events keep the raw input.
A halt drops only this batch, not tool results or attachments. It does not
start a turn. Items that wait for a new turn use `turn.willStart` instead.

Full static list: [`src/plugins/hooks/channels.ts`](../src/plugins/hooks/channels.ts).

### `target.didSwitch` (plugin event, not a hook channel)

`target.didSwitch` is an event on the plugin **event bus** (manifest
`events[]`, `"on": "target.didSwitch"`), not a HookBus channel. A plugin
cannot stop or change a switch with it.

- **Payload:** `{ from, to }`. Each one is a `TargetSnapshot`:
  `{ credentialName?, providerId?, model, effort? }`. No token and no secret.
- **When:** after each change of the live target of the session
  (`AgentCore.switchTarget`, `setModel`, `setEffort`, or an automatic model
  adoption). Not for a change to the same target.
- **Who sends it:** the CLI, not core (`minimal-agent-cli`
  `src/startup/live-target.ts`). The TUI and host mode (ACP) send it: they
  have one session for each process. The web host does **not** send it, and
  it does not set `ctx.queryTarget`: it has many sessions in one process.
- **Read the live target** at any time with `ctx.queryTarget?.()`.
- A host that is not the CLI gets the same change from
  `AgentCore.onTargetChange(listener)`.

After a switch the prompt cache starts again: the system prompt is built
again and the old thinking is discarded.

### `turn.willStop`

Permission `hooks:turn.willStop`. Payload `TurnWillStopPayload`:
`{ lastAssistantText, stopHookActive, sid?, agentId?, leadSid? }`. It fires
when a round ends with no tool calls. A halt continues the turn: the reason
(`DEFAULT_STOP_HOOK_REASON`, `"Turn stop blocked by turn.willStop hook."`,
when the listener gives a blank one) and the listener context become a
user-role continuation note, and another round runs.
`stopHookActive` is true on a round that a halt caused. The cap is
`AgentCoreConfig.maxStopHookHalts` (default 8) halts per turn. The count
starts at 0 for each turn. Tool rounds between two stops do not reset it,
so a hook cannot keep the turn open for ever. The next halt past the cap
emits a `stop_hook_capped` TurnNotice and the turn ends. Without a halt,
the listener context is ignored. A port throw ends the turn. A throw,
timeout, or malformed result of a `failClosed` listener also ends the turn
(no continuation). It is not a halt and does not count toward the cap: the
HookBus marks it `failed: true`, and the adapter maps it to allow. The loop
races the hook against the turn abort signal, so an abort ends the turn as
aborted at once, also when the hook never resolves. A turn that ends on a
refusal or a content filter skips the hook.

### `turn.didEnd` / `turn.aborted`

Permissions `hooks:turn.didEnd` and `hooks:turn.aborted`. One of them fires
one time at the end of each run. Payload `TurnEndPayload`:
`{ ok, aborted?, error?, outcome?, truncatedReason?, stopReason?, usage?, durationMs?, costUsd?, source? }`.

| End of the run | Channel | `ok` | `aborted` | `outcome` | `truncatedReason` | `stopReason` |
|----------------|---------|------|-----------|-----------|-------------------|--------------|
| Normal end, or a tool ended the run | `turn.didEnd` | true | absent | `completed` | absent | set |
| Refusal | `turn.didEnd` | true | absent | `completed` | absent | `refusal` or `content_filter` |
| Output limit | `turn.didEnd` | true | absent | `truncated` | `max_tokens` | absent |
| Cut model stream | `turn.didEnd` | true | absent | `truncated` | `interrupted_text` | absent |
| Incomplete reply | `turn.didEnd` | true | absent | `truncated` | `context_window_exceeded`, `pause_turn` or `response_incomplete` | set |
| Repeated tool error, or a `tool.didBatch` halt | `turn.didEnd` | false | absent | `failed` | absent | absent |
| Permanent error (the run waits for the host) | `turn.didEnd` | false | absent | `waiting` | absent | absent |
| User abort | `turn.aborted` | false | true | `aborted` | absent | absent |
| Thrown error | `turn.aborted` | false | absent | `failed` | absent | absent |
| SIGTERM wrap-up (`error: "wrap_up"`) | `turn.aborted` | false | true | `truncated` | absent | absent |

- `ok: true` does not say that the answer is complete. Read `outcome`.
- `outcome` is the outcome that the run returns, or that `run_finished`
  reports. For the wrap-up that is `truncated`: the run got one last short
  turn. `aborted: true` still says that the host stopped it. An abort that
  comes when the run is already at its end can also give `aborted: true` with
  another outcome. So read `aborted` too.
- `stopReason` is the value of the `turn_completed` event of the reply that
  ended the run. The `result` line of the CLI has the same value. It is absent
  when that reply has no such event.
- `completed` is a clean end with the `stopReason` `end_turn` or
  `stop_sequence`, and with `tool_use` when a tool ended the run. It is not a
  clean end with `refusal` or `content_filter` (the model or the provider
  refused), `error` (also a reason that core does not know) or `null` (the
  server gave no reason).
- `tool_use` also comes when the server reports a tool call and sends none.
  The payload does not show the difference. Core then sends the notice
  `stop_reason_unknown`.
- A reader must accept an absent `outcome` (an older core, or a host that
  emits the channel itself) and a value that it does not know. It must not
  show either one as a success. The same is true for `truncatedReason` and
  `stopReason`.

### `session.willStart`

Permission `hooks:session.willStart`. Payload `SessionWillStartPayload`:
`{ source: "startup" | "resume" | "clear" | "compact", sid, cwd, model }`.
It cannot block: a halt is ignored, and only the listener context is kept.
The CLI host emits `startup` / `resume` before the first turn. AgentCore
emits `compact` after a compaction commits. Its `cwd` comes from the host
`AgentCoreConfig.sessionFacts` (the CLI gives `process.cwd()`). It is `""`
when the host sets no `sessionFacts` or the function gives no `cwd`.
`clear` is reserved: nothing emits it yet.

### `history.didRewind`

Permission `hooks:history.didRewind`. Payload `HistoryDidRewindPayload`:
`{ sid, kind, targetUserId?, cutTs, removedChatId, removedToolUseIds, restoredToolUseIds }`.
It fires one time after a rewind or an undo, when the new session file is on
the disk and the host step has run. It is `broadcast-async`, so a listener
only observes: it cannot stop or change the act. A refused act emits nothing.

- `sid` is the session that changed.
- `kind` is `rewind` or `undo`. A rewind removes a prompt and all after it. An
  undo makes a removed chat active again.
- `targetUserId` is the id of the first removed prompt. It is absent for an
  undo.
- `cutTs` is the place of the cut in chat time, not the time of the act. For a
  rewind, it is the timestamp of the first removed prompt. For an undo, it is
  the timestamp of the first record after the last rewind or undo, or the time
  of the act when there is none.
- `removedChatId` is the id of the saved copy of the chat before the act.
- `removedToolUseIds` are the tool calls that are no longer in the active chat.
- `restoredToolUseIds` are the tool calls that an undo put back.

A plugin with background work can use the tool call ids to mark work that a
removed chat started. The act does not stop that work, and it does not change
files on the disk.

**Who causes it:** `rewind` and `restoreRemovedChat` of the `sessions:write`
capability. Core emits the event, but only in a host that called
`PluginLoader.setRewindHandler`. With no handler, both methods give the code
`handler_unavailable` and change nothing. The CLI sets the handler in the
interactive REPL, and only with `MINIMAL_AGENT_REWIND_UX=1`. The default is
off. The old `commitHistoryEdit` does not emit this event.

The type is in [`src/plugins/hooks/channels.ts`](../src/plugins/hooks/channels.ts).
`plugin-api` does not export it, so a plugin declares the fields that it reads.

### `work.didChange`, `wait.didChange`, `background.didChange`

These three channels tell a plugin if the agent works, if it waits for the
user, and if background items still run. They are `broadcast-async`, so a
listener only observes: it cannot stop, change or delay the work. The
permission is `hooks:<name>`, for example `hooks:work.didChange`.

**Core only declares these channels. It never emits them.** An older host, or
a host with no such emitter, sends no event. A consumer must operate without
them.

| Channel | Payload | Emitter |
|---------|---------|---------|
| `work.didChange` | `WorkDidChangePayload` `{ sid, state: "active" \| "idle", workId }` | The CLI host |
| `wait.didChange` | `WaitDidChangePayload` `{ sid, waitId, kind, state: "open" \| "closed" }` | The CLI host, when it asks the user a question (kind `question`) |
| `background.didChange` | `BackgroundDidChangePayload` `{ sid, source, waking }` | The plugins that own background items: `ma-sub-agents-plugin` and `ma-background-plugin` |

A plugin or a host imports the types from
`@minimal-agent/core/plugin-api/types/plugin`. In all three, `sid` is the
session id, or `null` when there is no session yet.

- `workId` is a number. It is the same for one start and its end.
- `waitId` is the same for the `open` and the `closed` event of one wait.
- `kind` is a `WaitKind`: `question`, `permission`, `auth`, or any other
  string. **A consumer must accept a `kind` that it does not know**, and treat
  it as a wait for the user with no more detail.
- `source` names the owner of the items, for example `sub-agents`.
- `waking` is the number of running items that will start a new turn when they
  end. It is the full count of that one `source`, not a difference. Each event
  replaces the last count of the same `source`. For a total, add the last
  count of each `source`. A `source` with no event has the count 0.

Order:

1. `work.didChange` with `active` is emitted before the `turn.willStart` chain
   starts. An async hook on that chain cannot delay it. A hook that blocks the
   thread can.
2. `turn.didEnd` or `turn.aborted` comes before `work.didChange` with `idle`.
   They use the same bus, which is first in, first out. A turn that a
   `turn.willStart` hook halts has no turn end event, but its work still ends
   with `idle`.
3. `wait.didChange` is `open`, then `closed`. When the run ends with an open
   wait, no `closed` comes. So a consumer drops all its waits at `idle`.

The bus starts the listeners in this order, but it does not wait for an async
listener to end. A listener that must keep the order changes its state before
its first `await`. Do not set `coalesce` or `throttleMs` on these channels: the
bus can then drop an event.

### Payload fields

`tool.didInvoke` carries `isError: boolean`. `turn.willStart`,
`tool.willInvoke`, `tool.didInvoke` and `compact.willRun` carry optional
`sid?: string` and `agentMode?: string` (the active agent mode id, not the
compact engine mode). The `sid` is the id of the session that runs the
loop (`AgentCoreConfig.sessionFacts`). A runtime `Session` gives its own
`Session.id`, so two sessions in one process have different `sid` values.

## Tier boundaries

| Tier | Owns |
|------|------|
| 1 AgentCore | `prompt.willInject`, `message.willSend`, tool will/did/batch, compact, `turn.willStop`, `session.willStart` (source `compact`) (via LifecyclePort) |
| 2 InteractiveSession / host | `turn.willStart`, `session.willStart` (source `startup` / `resume`), session start/stop, queue, abort |
| 3 Frontend | `editor.*`, keyboard, ANSI, compositor |

Port methods for the new seams: `LifecyclePort.beforeTurnStop`
(`turn.willStop`), `LifecyclePort.sessionWillStart` (`session.willStart`),
and `AgentCore.addSessionContext` (the host queues the `session.willStart`
context there).

## Permissions

Manifests declare `permissions: ["hooks:tool.willInvoke", …]` (wildcards like
`hooks:tool.*` allowed). The loader drops subscriptions without a matching grant.

## File-lock vs `tool.willInvoke` (evaluation)

Cooperative file locking today is hardwired in `tools.ts` (acquire before
Write/Edit, release after). Now that `tool.willInvoke` / `tool.didInvoke` are
trustworthy emit sites, a follow-on could re-home acquire/release into a
first-party listener — **but only if** cooperative semantics stay identical
(same lock file paths, same refusal chrome, no race with mode deny). Keep the
hardwired path until an integration test proves parity; do not regress.

Reference fixture: `ma-policy-ref-plugin` (disabled by default) denies
dangerous Bash and redacts `sk-` tokens on `message.willSend`.

## Out of scope (v1)

Subprocess handlers in manifest `headless.hooks[]` (`resolveHookSub` skips
them). Core does not run shell, HTTP or prompt hooks. Shell user hooks
(`settings.json`-style) belong in a plugin (`ma-hooks-plugin`) that listens
on the HookBus like any other plugin. PermissionRequest auto-ask UI,
MessageDisplay stream redaction, FileChanged watchers, enterprise managed
hook policy. A `session.willStart` emitter for source `clear`.
