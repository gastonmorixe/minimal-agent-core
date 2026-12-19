/**
 * The fork frame of a send (memory summary spec 5.3.6). A live fork
 * (`AgentCore.liveForkPort().forkLive`) runs its one send inside
 * {@link runAsForkSend}. The transport then reads {@link currentForkSend} to
 * keep the fork apart from the live session that runs at the same time:
 *
 * - its own pre-stream streak key, so a stalled fork does not grow the live
 *   retry budget, and a fork that answers does not clear the live streak;
 * - a `fork` tag on the `llm.requestWillSend` snapshot, so a debug dump can
 *   tell the fork from a live request of the same session.
 *
 * It uses `AsyncLocalStorage`, like the session scope: the frame follows the
 * awaits of the fork, and a live turn that runs at the same time sees none.
 *
 * @module llm/transport/fork-send
 */

import { AsyncLocalStorage } from "node:async_hooks"

/** The facts of one fork send. */
export interface ForkSendFrame {
  /** The usage purpose of the fork, for example `summary`. */
  readonly purpose: string
}

const store = new AsyncLocalStorage<ForkSendFrame>()

/**
 * Run `fn` as a fork send.
 *
 * @param frame - The fork facts.
 * @param fn - The send.
 * @returns The result of `fn`.
 */
export function runAsForkSend<T>(frame: ForkSendFrame, fn: () => T): T {
  return store.run({ purpose: frame.purpose }, fn)
}

/** The fork frame of the send in progress, or `undefined` for a live send. */
export function currentForkSend(): ForkSendFrame | undefined {
  return store.getStore()
}
