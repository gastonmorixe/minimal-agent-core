/**
 * The shared rules for the turn after a failed turn: which cause blames the
 * stored prefix (`prefixBlame`), which watchdog abort is a failed turn, and what
 * `markDeltaDirty` keeps.
 *
 * The generic codec and the native overlay have their own tests of the turns.
 *
 * @module llm/delta-proxy.resume.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  buildDeltaEnvelope,
  clearDeltaSessions,
  commitDeltaTurn,
  type DeltaChatRequestBody,
  type DeltaDone,
  deltaFrameError,
  deltaScopeKey,
  type FailedDeltaTurn,
  getDeltaSession,
  markDeltaDirty,
  openDeltaSession,
  type PrefixBlame,
  prefixBlame,
  splitDeltaSseStream,
} from "./delta-proxy.ts"

afterEach(() => {
  clearDeltaSessions()
})

describe("prefixBlame: HTTP errors", () => {
  const PROVIDER: Array<[number, string, PrefixBlame]> = [
    [400, "invalid_request_error", "likely"],
    [400, "upstream_error", "likely"],
    [413, "upstream_error", "likely"],
    [422, "upstream_error", "likely"],
    // Some providers send a quota or a rate limit as a 400.
    [400, "insufficient_quota", "none"],
    [400, "rate_limit_exceeded", "none"],
    [401, "invalid_token", "none"],
    [402, "upstream_error", "none"],
    [404, "upstream_error", "none"],
    [408, "upstream_error", "none"],
    [409, "session_busy", "none"],
    [429, "upstream_error", "none"],
    [503, "upstream_error", "none"],
    [504, "upstream_error", "none"],
    // Cloudflare: the origin is down, not reachable, or has a bad TLS setup.
    [521, "upstream_error", "none"],
    [522, "upstream_error", "none"],
    [523, "upstream_error", "none"],
    [524, "upstream_error", "none"],
    [525, "upstream_error", "none"],
    [529, "upstream_error", "none"],
    [530, "upstream_error", "none"],
    [403, "upstream_error", "maybe"],
    [500, "upstream_error", "maybe"],
    [502, "upstream_error", "maybe"],
    [520, "upstream_error", "maybe"],
    [507, "upstream_error", "memory"],
  ]
  for (const [status, code, blame] of PROVIDER) {
    it(`an upstream ${status} ${code} is ${blame}`, () => {
      expect(prefixBlame(status, [code], true)).toBe(blame)
    })
  }

  // Each error that `src/main.rs` of the proxy makes itself, with no upstream mark.
  const PROXY: Array<[number, string, PrefixBlame]> = [
    [400, "bad_headers", "none"],
    [400, "bad_upstream", "none"],
    [400, "bad_envelope", "none"],
    [401, "unauthorized", "none"],
    [409, "session_unknown", "none"],
    [409, "prefix_mismatch", "none"],
    [409, "turn_in_flight", "none"],
    // `max_body_mb`: the body is text, so the code is the status.
    [413, "http_413", "none"],
    [422, "media_missing", "none"],
    [502, "upstream_unreachable", "none"],
    [504, "upstream_timeout", "none"],
    // A reset before the headers, and a panic: the cause is not known.
    [502, "upstream_error", "maybe"],
    [500, "internal_error", "maybe"],
  ]
  for (const [status, code, blame] of PROXY) {
    it(`a proxy ${status} ${code} is ${blame}`, () => {
      expect(prefixBlame(status, [code], false)).toBe(blame)
    })
  }

  it("a 400 or 422 from an unknown sender is maybe, so it cannot repeat with no limit", () => {
    expect(prefixBlame(400, ["http_400"], false)).toBe("maybe")
    expect(prefixBlame(422, ["http_422"], false)).toBe("maybe")
  })
})

describe("prefixBlame: SSE error frames", () => {
  const blameOf = (error: unknown) => deltaFrameError(error).prefixBlame

  it("a proxy up to 0.2.3 sends only a code", () => {
    for (const [code, blame] of [
      ["upstream_error", "maybe"],
      ["upstream_too_large", "maybe"],
      ["upstream_timeout", "none"],
      ["unknown_error", "maybe"],
      ["400", "likely"],
      [400, "likely"],
      ["429", "none"],
      ["insufficient_quota", "none"],
      ["overloaded_error", "none"],
      ["engine_overloaded", "none"],
      ["too_many_requests", "none"],
      // As a 500: the prompt can cause it, so a bad prefix must reach the full resend.
      ["internal_server_error", "maybe"],
      ["context_length_exceeded", "likely"],
      ["invalid_prompt", "likely"],
      ["bad_request", "likely"],
      [undefined, "maybe"],
    ] as const) {
      expect([code, blameOf({ code, message: "x" })]).toEqual([code, blame])
    }
    expect(blameOf("text")).toBe("maybe")
  })

  it("a newer proxy keeps upstream_error and adds the provider fields", () => {
    for (const [fields, blame] of [
      [{ type: "invalid_request_error", provider_code: 400 }, "likely"],
      [{ type: "request_too_large", provider_code: 413 }, "likely"],
      [
        {
          type: "context_length_exceeded",
          provider_code: "context_length_exceeded",
          provider_type: "invalid_request_error",
        },
        "likely",
      ],
      [{ type: "weird", provider_code: "weird", provider_type: "invalid_request_error" }, "likely"],
      [{ type: "rate_limit_error", provider_code: "429", provider_type: "requests" }, "none"],
      [{ type: "billing_error", provider_code: 402 }, "none"],
      [{ type: "authentication_error", provider_code: 401 }, "none"],
      [{ type: "overloaded_error", provider_type: "overloaded_error" }, "none"],
      // The overload words that `deltaFrameError` knows, also next to a general type.
      [
        { type: "slow_down", provider_code: "slow_down", provider_type: "invalid_request_error" },
        "none",
      ],
      [{ type: "api_error", provider_code: 503 }, "none"],
      [{ type: "api_error", provider_code: 507 }, "memory"],
      [{ type: "api_error", provider_code: 500 }, "maybe"],
      // A vendor number is not an HTTP status.
      [{ type: "x", provider_code: 1113, provider_type: "x" }, "maybe"],
    ] as const) {
      const error = { code: "upstream_error", message: "upstream stream failed", ...fields }
      expect([fields, blameOf(error)]).toEqual([fields, blame])
    }
  })
})

describe("splitDeltaSseStream: aborts of the watchdog", () => {
  const encoder = new TextEncoder()

  /** A reply that is not complete, then an abort of the watchdog with this kind. */
  function openReply(kind: string) {
    type Push = (value: unknown) => void
    const upstream: { cancelled: boolean; send: Push; fail: Push } = {
      cancelled: false,
      send: () => {},
      fail: () => {},
    }
    const rawBody = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream.send = (v) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(v)}\n\n`))
        upstream.fail = (err) => controller.error(err)
      },
      cancel() {
        upstream.cancelled = true
      },
    })
    const ac = new AbortController()
    const results: Array<Parameters<Parameters<typeof splitDeltaSseStream>[0]["onComplete"]>[0]> = []
    const split = splitDeltaSseStream({
      rawBody,
      contentEncoding: null,
      isProxyResponse: true,
      signal: ac.signal,
      onComplete: (r) => results.push(r),
    })
    upstream.send({ choices: [{ delta: { content: "x" }, finish_reason: null }] })
    const reading = new Response(split.downstreamBody).text()
    const reason = Object.assign(new Error(kind), { name: "AbortError", kind })
    ac.abort(reason)
    return { upstream, reading, reason, results, done: split.done }
  }

  it("ignores the post-stop close of the watchdog", async () => {
    const { upstream, reading, results, done } = openReply("post_stop_close")
    upstream.send({ choices: [{ delta: { content: "late" }, finish_reason: "stop" }] })
    upstream.send({ type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 })
    expect(await reading).toContain("late")
    await done
    expect(results).toMatchObject([{ deltaDone: { prefix_hash: "h" }, abortedByUser: false }])
  })

  it("a wire that the post-stop close ends is not a failed request", async () => {
    const { upstream, reading, reason, results, done } = openReply("post_stop_close")
    upstream.fail(reason)
    await expect(reading).rejects.toThrow("post_stop_close")
    await done
    expect(results.map((r) => r.blame)).toEqual([undefined])
  })

  it("a time limit of the watchdog closes the upstream and is a failed request", async () => {
    const { upstream, reading, results, done } = openReply("time_limit")
    await expect(reading).rejects.toThrow("time_limit")
    await done
    expect(upstream.cancelled).toBe(true)
    expect(results.map((r) => r.blame)).toEqual(["none"])
  })
})

describe("markDeltaDirty", () => {
  const SID = "s"
  const first = [{ role: "user", content: "a" }]
  const next = [...first, { role: "assistant", content: "r1" }, { role: "user", content: "b" }]
  const body = { model: "m", stream: true, messages: next } as unknown as DeltaChatRequestBody
  const done = (hash: string, len: number): DeltaDone => ({
    type: "delta.done",
    turn_id: "t",
    prefix_hash: hash,
    prefix_len: len,
  })
  const commit = () =>
    commitDeltaTurn(SID, first, done("h", 2), {
      matchedPrefixLen: 0,
      expectedAssistantText: "r1",
      uploadedMedia: new Map([["img", "image/png"]]),
    })
  const nextPrefix = () => buildDeltaEnvelope(body, SID, "t2", getDeltaSession(SID)).prefix_len
  /** Fail turns with a prefix. Gives the prefix of the turn after each one. */
  const fail = (...turns: FailedDeltaTurn[]) =>
    turns.map((turn) => {
      markDeltaDirty(SID, { matchedPrefixLen: 2, ...turn })
      return nextPrefix()
    })

  it("keeps the prefix and clears each lock field", () => {
    commit()
    const state = getDeltaSession(SID)
    if (!state) throw new Error("no state")
    Object.assign(state, { inFlight: true, replyComplete: true, pendingCommit: Promise.resolve() })
    markDeltaDirty(SID)
    expect(state).toMatchObject({ dirty: true, inFlight: false, replyComplete: false })
    expect(state.pendingCommit).toBeUndefined()
    expect(nextPrefix()).toBe(2)
  })

  it("a commit with no delta.done is a failed turn", () => {
    commit()
    commitDeltaTurn(SID, next, undefined)
    expect(getDeltaSession(SID)?.dirty).toBe(true)
    expect(nextPrefix()).toBe(2)
  })

  it("drops the prefix at once, after 2, or after 3 failures", () => {
    commit()
    expect(fail({ blame: "likely" })).toEqual([0])
    commit()
    expect(fail({ blame: "maybe" }, { blame: "none" }, { blame: "maybe" })).toEqual([2, 2, 0])
    commit()
    const memory: FailedDeltaTurn = { blame: "memory" }
    expect(fail(memory, { blame: "maybe" }, memory, memory)).toEqual([2, 2, 2, 0])
  })

  it("a commit starts the counts again", () => {
    commit()
    expect(fail({ blame: "maybe" }, { blame: "memory" }, { blame: "memory" })).toEqual([2, 2, 2])
    commit()
    expect(fail({ blame: "maybe" }, { blame: "memory" }, { blame: "memory" })).toEqual([2, 2, 2])
  })

  it("a failure of a request with no prefix is not counted", () => {
    commit()
    for (let i = 0; i < 3; i++) {
      expect(fail({ blame: "likely", matchedPrefixLen: 0 })).toEqual([2])
    }
  })

  /** Fail turns as they really go out. Gives the prefix of each request, then of the next one. */
  const run = (...blames: Array<PrefixBlame | undefined>) => {
    const sent = blames.map((blame) => {
      const matchedPrefixLen = nextPrefix()
      markDeltaDirty(SID, { matchedPrefixLen, blame })
      return matchedPrefixLen
    })
    return [...sent, nextPrefix()]
  }

  it("goes back to the stored prefix when the full send fails too", () => {
    commit()
    expect(run("likely", "likely")).toEqual([2, 0, 2])
    commit()
    expect(run("maybe", "maybe", "likely")).toEqual([2, 2, 0, 2])
    // An old proxy hides the cause in a stream, also for the full send.
    commit()
    expect(run("maybe", "maybe", "maybe", "maybe")).toEqual([2, 2, 0, 0, 2])
  })

  it("a change of the mode starts the counts again", () => {
    commit()
    expect(run("maybe", "likely", "maybe", "likely", "maybe", "maybe")).toEqual([2, 2, 0, 0, 2, 2, 0])
  })

  it("three 507 for the full send bring the prefix back", () => {
    const memory = ["memory", "memory", "memory"] as const
    commit()
    expect(run(...memory, ...memory)).toEqual([2, 2, 2, 0, 0, 0, 2])
    commit()
    expect(run("likely", ...memory)).toEqual([2, 0, 0, 0, 2])
    // The two counts are separate, also for a full send.
    commit()
    expect(run("likely", "memory", "none", "memory", "none")).toEqual([2, 0, 0, 0, 0, 2])
  })

  it("a reset starts the counts again", () => {
    commit()
    run("maybe", "memory", "memory")
    expect(openDeltaSession(SID, "other")).toMatchObject({ suspectFailures: 0, memoryFailures: 0 })
  })

  it("none counts for a full send only, and a turn with no blame never counts", () => {
    commit()
    // The full send can be too large or too slow.
    expect(run("likely", "none", "none")).toEqual([2, 0, 0, 2])
    commit()
    expect(run("likely", "none", "maybe")).toEqual([2, 0, 0, 2])
    commit()
    expect(run("none", "none", "none", "none")).toEqual([2, 2, 2, 2, 2])
    commit()
    const stop = undefined
    expect(run("likely", stop, stop, stop, "none", stop)).toEqual([2, 0, 0, 0, 0, 0, 0])
  })

  it("the full send has all media, and a commit ends it", () => {
    commit()
    expect(run("likely")).toEqual([2, 0])
    expect(getDeltaSession(SID)?.sentMedia.size).toBe(0)
    commitDeltaTurn(SID, next, done("h2", 4), { matchedPrefixLen: 0, expectedAssistantText: "r2" })
    expect([...(getDeltaSession(SID)?.checkpoints.keys() ?? [])]).toEqual([4])
    const more = [...next, { role: "assistant", content: "r2" }, { role: "user", content: "c" }]
    const env = buildDeltaEnvelope({ ...body, messages: more } as never, SID, "t", getDeltaSession(SID))
    expect(env.prefix_len).toBe(4)
  })

  it("a reset during the full send forgets the prefix for good", () => {
    commit()
    run("likely")
    openDeltaSession(SID, "other")
    expect(run("likely", "likely", "maybe", "maybe")).toEqual([0, 0, 0, 0, 0])
  })

  it("drops the prefix for a server that is not a delta proxy", () => {
    commit()
    expect(fail({ notProxy: true })).toEqual([0])
  })

  it("forgets only the media of the failed request", () => {
    commit()
    fail({ uploadedMedia: new Map([["other", "image/png"]]) })
    expect([...(getDeltaSession(SID)?.sentMedia.keys() ?? [])]).toEqual(["img"])
    fail({ uploadedMedia: new Map([["img", "image/jpeg"]]) })
    expect(getDeltaSession(SID)?.sentMedia.size).toBe(0)
  })
})

describe("deltaScopeKey", () => {
  const base = {
    providerId: "p",
    proxyUrl: "https://proxy.example.com/v1/delta/chat/completions",
    upstreamUrl: "https://up.example.com/v1",
    model: "m",
    headers: { Authorization: "Bearer top-secret" },
  }

  it("changes with each part of the target", () => {
    const keys = [
      base,
      { ...base, providerId: "p2" },
      { ...base, proxyUrl: "https://proxy2.example.com/v1/delta/chat/completions" },
      { ...base, upstreamUrl: "https://up2.example.com/v1" },
      // The proxy uses its default upstream.
      { ...base, upstreamUrl: undefined },
      { ...base, model: "m2" },
      { ...base, headers: { Authorization: "Bearer other" } },
    ].map(deltaScopeKey)
    expect(new Set(keys).size).toBe(keys.length)
    expect(deltaScopeKey({ ...base, headers: { authorization: "Bearer top-secret" } })).toBe(
      deltaScopeKey(base),
    )
  })

  it("holds no credential and no secret of a URL", () => {
    const key = deltaScopeKey({
      ...base,
      proxyUrl: "https://user:pw-secret@proxy.example.com/v1",
      upstreamUrl: "https://user:pw-secret@up.example.com/v1?key=url-secret",
    })
    expect(key).not.toContain("secret")
  })
})
