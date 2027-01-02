/**
 * Host adapter: bind plugin prompt fragments, save-echoes, and per-turn
 * attachment producers to the SDK {@link PromptContributor} port.
 *
 * Three distinct plugin/host contributions fold into the conversation. This
 * adapter expresses each through the matching {@link PromptContributor}
 * method so an {@link AgentCore} run assembles the context:
 *
 * 1. **`systemPromptBlocks()`** — the plugin prompt block from
 *    `loader.getPromptBlockAsync()`. The legacy loop passes this as
 *    `resolveSystemPromptForModel({ sessionContext })`; AgentCore joins every
 *    contributor's `systemPromptBlocks()` text with `\n` and threads it into
 *    the SAME resolver call under the same `sessionContext` key. So one text
 *    block carrying the whole plugin block reproduces the legacy system prompt.
 *
 * 2. **`turnAttachments()`** — each per-turn producer's `toAttachment()`
 *    (memory short-term snapshot, tasks list, sub-agents fleet digest, …), in
 *    registry order, null-on-empty entries dropped. Prepended to the first
 *    user turn.
 *
 * 3. **`saveEchoes()`** — `saveEcho.consumeAll()` (the `<ma::agent::memory-saved …>`
 *    blocks buffered since the last turn). Drained onto each user message.
 *
 * ### The async prompt-block seam
 *
 * `getPromptBlockAsync()` is async (it awaits plugin prompt fragments with
 * per-fragment timeouts) and memoized. But `PromptContributor.systemPromptBlocks()`
 * is SYNCHRONOUS — AgentCore reads it inline while building the request. The
 * resolution is: this adapter is constructed via the async {@link create}
 * factory, which awaits the block ONCE up front and caches the resolved text.
 * `systemPromptBlocks()` then returns it synchronously. This matches the legacy
 * loop, which also awaits `getPromptBlockAsync()` once per run before assembling
 * the system prompt. Volatile fragment content (date, terminal size) is captured
 * once at run start in both paths.
 *
 * @module adapters/prompt-contributor-adapter
 */

import type { ContentBlock } from "../llm/messages.ts"
import type { PluginLoader } from "../plugins/loader.ts"
import type { SystemPromptBaseHolder } from "../plugins/system-prompt-base.ts"
import type { PromptContributor } from "../sdk/ports.ts"

/** A per-turn attachment producer (null-on-empty). Matches the legacy shape. */
export interface TurnAttachmentProducer {
  toAttachment(): ContentBlock | null
  onDelivery?(block: ContentBlock, outcome: "answered" | "discarded"): void
}

/** The save-echo collector: drains buffered memory-saved blocks. */
export interface SaveEchoCollector {
  consumeAll(): ContentBlock[]
  /**
   * Tells the collector that the drained blocks are in the session log
   * (spec S2 4.4). A collector that keeps no durable cursor omits it.
   */
  commit?(): void
}

/** Fixed collaborators for the adapter. All optional; each is null-on-absent. */
export interface PromptContributorAdapterDeps {
  /** Loader whose `getPromptBlockAsync()` yields the plugin system-prompt text. */
  loader?: PluginLoader | null
  /** Save-echo collector drained onto each user message. */
  saveEcho?: SaveEchoCollector | null
  /** Per-turn attachment producers, prepended to the first user turn in order. */
  turnAttachments?: readonly TurnAttachmentProducer[]
  /** Getter of the base prompt holder of this host. Defaults to the loader's holder. */
  systemPromptBase?: () => SystemPromptBaseHolder | undefined
}

/**
 * A {@link PromptContributor} over a plugin loader's prompt block, a save-echo
 * collector, and per-turn attachment producers.
 *
 * Construct via {@link PromptContributorAdapter.create} so the async plugin
 * prompt block is resolved once up front and served synchronously thereafter.
 */
export class PromptContributorAdapter implements PromptContributor {
  private constructor(
    private readonly sessionContextBlock: string | null,
    private readonly afterInstructionsBlock: string | null,
    private readonly saveEcho: SaveEchoCollector | null,
    private readonly turnAttachmentProducers: readonly TurnAttachmentProducer[],
    private readonly systemBaseGetter: () => SystemPromptBaseHolder | undefined = () => undefined,
  ) {}

  /**
   * Build the adapter, awaiting plugin prompt blocks once. Prefers
   * `loader.getPromptBlocksAsync()` (dual placement); falls back to
   * `getPromptBlockAsync()` for stubs that only implement the legacy API.
   */
  static async create(deps: PromptContributorAdapterDeps): Promise<PromptContributorAdapter> {
    const loader = deps.loader as
      | {
          getPromptBlocksAsync?: () => Promise<{
            afterInstructions: string | null
            sessionContext: string | null
          }>
          getPromptBlockAsync?: () => Promise<string | null>
          systemPromptBase?: () => SystemPromptBaseHolder | undefined
        }
      | null
      | undefined
    let sessionContext: string | null = null
    let afterInstructions: string | null = null
    if (loader && typeof loader.getPromptBlocksAsync === "function") {
      const blocks = await loader.getPromptBlocksAsync()
      sessionContext = blocks.sessionContext
      afterInstructions = blocks.afterInstructions
    } else if (loader && typeof loader.getPromptBlockAsync === "function") {
      sessionContext = (await loader.getPromptBlockAsync()) ?? null
    }
    const loaderBase =
      loader && typeof loader.systemPromptBase === "function"
        ? () => loader.systemPromptBase?.()
        : () => undefined
    return new PromptContributorAdapter(
      sessionContext,
      afterInstructions,
      deps.saveEcho ?? null,
      deps.turnAttachments ?? [],
      deps.systemPromptBase ?? loaderBase,
    )
  }

  /** The base prompt holder of this host, read now. Undefined when the host has none. */
  systemPromptBase(): SystemPromptBaseHolder | undefined {
    return this.systemBaseGetter()
  }

  /**
   * Plugin session-context text as a single block, or none when empty.
   *
   * AgentCore joins each contributor's text blocks with `\n` into the
   * `sessionContext` of `resolveSystemPromptForModel`. Empty/null → nothing.
   */
  systemPromptBlocks(): ContentBlock[] {
    if (this.sessionContextBlock === null || this.sessionContextBlock.length === 0) return []
    return [{ type: "text", text: this.sessionContextBlock }]
  }

  /**
   * Plain after-instructions text as a single block, or none when empty.
   * AgentCore joins these into `resolveSystemPromptForModel({ afterInstructions })`.
   */
  afterInstructionsBlocks(): ContentBlock[] {
    if (this.afterInstructionsBlock === null || this.afterInstructionsBlock.length === 0) {
      return []
    }
    return [{ type: "text", text: this.afterInstructionsBlock }]
  }

  /**
   * Per-turn attachment blocks, in producer order, null-on-empty dropped.
   * AgentCore prepends these to the FIRST user turn of the run (memory,
   * tasks, fleet digest, …), matching the legacy attachment order.
   */
  turnAttachments(
    track?: Parameters<NonNullable<PromptContributor["turnAttachments"]>>[0],
  ): ContentBlock[] {
    const out: ContentBlock[] = []
    for (const p of this.turnAttachmentProducers) {
      const block = p.toAttachment()
      if (!block) continue
      if (p.onDelivery) track?.(block, (outcome) => p.onDelivery?.(block, outcome))
      out.push(block)
    }
    return out
  }

  /**
   * Save-echo blocks buffered since the last turn (`<ma::agent::memory-saved …>`).
   * Drained onto each user message so the model learns the ids of memories it
   * just saved on its very next turn. Returns `[]` when no collector is wired.
   */
  saveEchoes(): ContentBlock[] {
    return this.saveEcho?.consumeAll() ?? []
  }

  /**
   * Tell the save-echo collector that the seam's content is persisted. Core
   * calls it after the record write, and not when the write throws (spec S2
   * 4.4). A collector with no `commit` (the memory plugin) is unchanged.
   */
  saveEchoesCommitted(): void {
    this.saveEcho?.commit?.()
  }
}
