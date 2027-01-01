/**
 * `llm.request`: a reply with no stop reason is not reported as a good end.
 *
 * @module plugins/host/providers/llm-side.unknown-stop.test
 */

import { afterEach, beforeEach, expect, it } from "bun:test"

import { clearModelRegistry, clearProviderRegistry } from "../../../llm/model-registry.ts"
import { clearProviderPlugins } from "../../../llm/provider-plugin.ts"
import { registerTestProvider } from "../../../llm/test-fixtures.ts"
import { clearSessionTokens } from "../../../session/session-tokens.ts"

import { createLlmSideRequest } from "./llm-side.ts"

const PROV = "unknown-stop-prov"
const MODEL = "unknown-stop-model"

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  clearSessionTokens()
}

beforeEach(() => {
  clearAll()
  registerTestProvider({ id: PROV, models: [{ id: MODEL }] })
})
afterEach(clearAll)

async function stopOf(stopReason: string | null) {
  const request = createLlmSideRequest({
    resolveAuth: async () => ({ type: "api-key", token: "sk-test" }),
    sessionProviderId: () => PROV,
    attemptFn: async function* () {
      yield "answer"
      return { blocks: [], text: "answer", stopReason }
    },
  })
  return request({ purpose: "title", model: MODEL, system: "s", userText: "u" })
}

it("no stop reason gives `unknown`, with the text and no failure reason", async () => {
  const r = await stopOf(null)
  expect(r).toMatchObject({ text: "answer", stopReason: "unknown" })
  expect(r.reason).toBeUndefined()
})

it("control: each reason of the provider stays the same", async () => {
  for (const reason of ["end_turn", "max_tokens", "error", "brand_new_reason"]) {
    expect((await stopOf(reason)).stopReason).toBe(reason)
  }
})
