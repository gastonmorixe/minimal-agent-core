/** Configuration hook access to the asynchronous plugin bus. */
import { currentSessionScope } from "../infra/session-scope.ts"

import type { EventBus } from "./event-bus.ts"
import { CHANNEL_BY_NAME } from "./hooks/channels.ts"
import type { AgentContext, HookEvents, LoadedPlugin } from "./types.ts"

// Private: raw editor or keystroke state, command text, full conversation or
// memory bodies, or a payload that JSON cannot hold. A test compares this list
// with the table in docs/hooks.md. Exported for that test, not for plugins.
export const PRIVATE_EVENTS: readonly string[] = [
  "editor.key",
  "editor.buffer.set",
  "editor.buffer.changed",
  "editor.submitted",
  "history.edit.expanded",
  "prompt.input.changed",
  "prompt.inject",
  "command.run",
  "message.didSend",
  "memory.saved",
  "quota.headersReceived",
]

/** Get the same port for hook and command handlers in one loader session. */
export function createHookEvents(
  bus: EventBus,
  own: AgentContext | undefined,
  plugins: readonly LoadedPlugin[],
): () => HookEvents | undefined {
  const excluded = new Set(PRIVATE_EVENTS)
  for (const plugin of plugins) {
    for (const name of plugin.manifest.privateEvents ?? []) excluded.add(name)
  }
  const isPrivate = (name: string): boolean => {
    const shape = CHANNEL_BY_NAME.get(name)?.shape
    return excluded.has(name) || (shape !== undefined && shape !== "broadcast-async")
  }

  // A host can share one loader between sessions. The session scope is stable
  // even when scope.agent() creates a new value on every dispatch.
  const sessions = new WeakMap<object, HookEvents>()
  const current = () => {
    const scope = currentSessionScope()
    return scope && scope.sid !== own?.sessionId ? scope : own
  }
  return () => {
    const session = current()
    if (!session || !("sid" in session ? session.sid : session.sessionId)?.trim()) return undefined
    const existing = sessions.get(session)
    if (existing) return existing
    const api: HookEvents = {
      isPrivate,
      on(name, fn) {
        if (isPrivate(name)) return undefined
        // The emit scope isolates sessions. A payload `sid` can name a subject
        // (a worker), so it is not a filter.
        return bus.on(name, ({ payload }) => (current() === session ? fn(payload) : undefined))
      },
    }
    sessions.set(session, api)
    return Object.freeze(api)
  }
}
