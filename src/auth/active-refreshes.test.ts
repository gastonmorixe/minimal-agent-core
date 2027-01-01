/**
 * The wait for active OAuth refreshes at the end of a process.
 *
 * All tokens are synthetic, the store is a temporary file, and no test uses
 * the network.
 *
 * @module auth/active-refreshes.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import { type AuthSecretBag, clearProviderPlugins } from "../llm/provider-plugin.ts"
import { registerTestProvider, type TestProviderHandle } from "../llm/test-fixtures.ts"
import { canonicalAttemptFn } from "../llm/transport/canonical-send.ts"

import {
  CREDENTIAL_REFRESH_END_WAIT_MS,
  CREDENTIAL_REFRESH_SLOW_MS,
  hasActiveCredentialRefresh,
  waitForCredentialRefreshes,
  withRefreshWait,
} from "./active-refreshes.ts"
import { AuthStore, resetDefaultAuthStoreForTests } from "./auth-store.ts"
import { tryResolveProviderAuth } from "./auth-strategies.ts"
import { credentialRefreshLockPath, REFRESH_LOCK_WAIT_MS } from "./credential-refresh-lock.ts"

const SERVICE = "active-oauth-svc"
const PROVIDER = "active-prov"
const CRED = "active-oauth-1"
const MODEL = "active-model"

const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE
let dir: string
let store: AuthStore

function clearRegistries(): void {
  resetDefaultAuthStoreForTests()
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-active-refresh-"))
  process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
  clearRegistries()
  store = new AuthStore({ path: join(dir, "auth.jsonc") })
  store.set(SERVICE, CRED, secretsOf(1))
})

afterEach(() => {
  clearRegistries()
  if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
  else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
  rmSync(dir, { recursive: true, force: true })
})

function secretsOf(generation: number): AuthSecretBag {
  return { tokenType: "oauth", accessToken: `at-${generation}`, refreshToken: `rt-${generation}` }
}

/** Register a provider whose token request is `request`. */
function registerProvider(request: () => Promise<AuthSecretBag>): TestProviderHandle {
  const unused = () => {
    throw new Error("not used")
  }
  return registerTestProvider({
    id: PROVIDER,
    displayName: "Active",
    shortCode: "ac",
    models: [{ id: MODEL }],
    oauthLogin: {
      serviceId: SERVICE,
      displayName: "Active OAuth",
      config: unused,
      buildCredential: unused,
      readAuth: (s) => ({ kind: "oauth", token: String(s.accessToken) }),
      refreshCredential: async () => ({
        credential: {
          serviceId: SERVICE,
          displayName: "Active OAuth",
          secrets: await request(),
        },
        result: { accessToken: "", refreshToken: "", expiresAt: 0, scopes: [] },
      }),
    },
  })
}

/** The stored refresh closure of a provider whose token request is `request`. */
function closureFor(request: () => Promise<AuthSecretBag>): () => Promise<{ token: string }> {
  registerProvider(request)
  const auth = tryResolveProviderAuth(PROVIDER, "", CRED)
  if (auth?.kind !== "oauth" || !auth.refresh) throw new Error("no refresh closure")
  return auth.refresh
}

/** Start a refresh that nobody waits for, and return when its request runs. */
async function startAbandoned(reply: Promise<AuthSecretBag>): Promise<void> {
  const sent = Promise.withResolvers<void>()
  const refresh = closureFor(() => {
    sent.resolve()
    return reply
  })
  void refresh().catch(() => {})
  await sent.promise
}

/**
 * Replace `AbortSignal.timeout`: a limit passes only when the test says so. A
 * wait that asks for no limit returned at once, on a slow machine too.
 */
function fakeLimits() {
  const limits: { ms: number; pass: () => void }[] = []
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const c = new AbortController()
    limits.push({ ms, pass: () => c.abort(new DOMException("time limit", "TimeoutError")) })
    return c.signal
  })
  return {
    asked: () => limits.map((l) => l.ms),
    pass: (ms: number) => limits.filter((l) => l.ms === ms).forEach((l) => l.pass()),
    [Symbol.dispose]: () => spy.mockRestore(),
  }
}

/** A notice that records its calls. */
function recorder() {
  const calls: string[] = []
  return {
    calls,
    onSlow: (limitMs: number) => void calls.push(`slow:${limitMs}`),
    onUnsaved: () => void calls.push("unsaved"),
  }
}

describe("hasActiveCredentialRefresh", () => {
  it("is true only while a refresh runs", async () => {
    expect(hasActiveCredentialRefresh()).toBe(false)
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    expect(hasActiveCredentialRefresh()).toBe(true)
    reply.resolve(secretsOf(2))
    await waitForCredentialRefreshes()
    expect(hasActiveCredentialRefresh()).toBe(false)
  })
})

describe("waitForCredentialRefreshes", () => {
  it("returns after the abandoned refresh is saved", async () => {
    await startAbandoned(Bun.sleep(80).then(() => secretsOf(2)))
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(1))
    await waitForCredentialRefreshes()
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })

  it("returns, and does not throw, when the refresh fails", async () => {
    await startAbandoned(
      Bun.sleep(20).then(() => {
        throw new Error("token server error")
      }),
    )
    await waitForCredentialRefreshes()
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(1))
  })

  it("adds no wait and no timer with no active refresh", async () => {
    using clock = fakeLimits()
    await waitForCredentialRefreshes(undefined, recorder())
    expect(clock.asked()).toEqual([])
  })

  it("stops at the limit when the token server never answers", async () => {
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const wait = waitForCredentialRefreshes()
    expect(clock.asked()).toEqual([CREDENTIAL_REFRESH_END_WAIT_MS])
    clock.pass(CREDENTIAL_REFRESH_END_WAIT_MS)
    await wait
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(1))
    // End the refresh, so that it is not active in the next test.
    reply.resolve(secretsOf(2))
    await waitForCredentialRefreshes()
  })

  it("does not wait for a refresh that only waits for the lock of a peer", async () => {
    let calls = 0
    const refresh = closureFor(async () => {
      calls++
      return secretsOf(2)
    })
    const lock = credentialRefreshLockPath(store.path, SERVICE, CRED)
    writeFileSync(lock, String(process.pid))
    const done = refresh()
    {
      using clock = fakeLimits()
      await waitForCredentialRefreshes()
      expect(clock.asked()).toEqual([])
    }
    expect(calls).toBe(0)
    rmSync(lock)
    await done
  })

  it("ends before a peer stops its wait for the refresh lock", () => {
    expect(CREDENTIAL_REFRESH_END_WAIT_MS).toBeLessThan(REFRESH_LOCK_WAIT_MS)
  })
})

describe("the notice of a wait", () => {
  it("reports a slow wait one time, and nothing more when the login is saved", async () => {
    const notice = recorder()
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const wait = waitForCredentialRefreshes(undefined, notice)
    clock.pass(CREDENTIAL_REFRESH_SLOW_MS)
    reply.resolve(secretsOf(2))
    await wait
    expect(notice.calls).toEqual([`slow:${CREDENTIAL_REFRESH_END_WAIT_MS}`])
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })

  it("reports an unsaved login at the limit", async () => {
    const notice = recorder()
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const wait = waitForCredentialRefreshes(undefined, notice)
    clock.pass(CREDENTIAL_REFRESH_SLOW_MS)
    clock.pass(CREDENTIAL_REFRESH_END_WAIT_MS)
    await wait
    reply.resolve(secretsOf(2))
    await waitForCredentialRefreshes()
    expect(notice.calls).toEqual([`slow:${CREDENTIAL_REFRESH_END_WAIT_MS}`, "unsaved"])
  })

  it("reports an unsaved login one time when the refresh fails before the limit", async () => {
    const notice = recorder()
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const wait = waitForCredentialRefreshes(undefined, notice)
    clock.pass(CREDENTIAL_REFRESH_SLOW_MS)
    reply.reject(new DOMException("request limit", "TimeoutError"))
    await wait
    clock.pass(CREDENTIAL_REFRESH_END_WAIT_MS)
    expect(notice.calls).toEqual([`slow:${CREDENTIAL_REFRESH_END_WAIT_MS}`, "unsaved"])
  })

  it("reports nothing for a fast refresh, also when the slow limit passes later", async () => {
    const notice = recorder()
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const wait = waitForCredentialRefreshes(undefined, notice)
    reply.resolve(secretsOf(2))
    await wait
    clock.pass(CREDENTIAL_REFRESH_SLOW_MS)
    expect(notice.calls).toEqual([])
  })
})

describe("withRefreshWait", () => {
  it("disposes the owner first, then waits for the refresh", async () => {
    await startAbandoned(Bun.sleep(60).then(() => secretsOf(2)))
    const seen: unknown[] = []
    const owner = withRefreshWait({
      name: "owner",
      dispose: async () => void seen.push(store.getSecrets(SERVICE, CRED)),
    })
    expect(owner.name).toBe("owner")
    await owner.dispose()
    expect(seen).toEqual([secretsOf(1)])
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })

  it("waits and reports one time when dispose is called again", async () => {
    const notice = recorder()
    const reply = Promise.withResolvers<AuthSecretBag>()
    await startAbandoned(reply.promise)
    using clock = fakeLimits()
    const owner = withRefreshWait({ dispose: async () => {} }, notice)
    const ends = [owner.dispose(), owner.dispose()]
    await Bun.sleep(0)
    clock.pass(CREDENTIAL_REFRESH_SLOW_MS)
    clock.pass(CREDENTIAL_REFRESH_END_WAIT_MS)
    await Promise.all(ends)
    await owner.dispose()
    expect(clock.asked()).toEqual([CREDENTIAL_REFRESH_END_WAIT_MS, CREDENTIAL_REFRESH_SLOW_MS])
    expect(notice.calls).toEqual([`slow:${CREDENTIAL_REFRESH_END_WAIT_MS}`, "unsaved"])
    reply.resolve(secretsOf(2))
    await waitForCredentialRefreshes()
  })
})

describe("an abort during a refresh", () => {
  it("ends the send at once, and the refresh continues and is saved", async () => {
    const sent = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<AuthSecretBag>()
    const handle = registerProvider(() => {
      sent.resolve()
      return reply.promise
    })
    handle.adapter.run = async function* () {
      throw new Error("Provider API 401: token expired")
    }
    const user = new AbortController()
    const send = canonicalAttemptFn({
      auth: { type: "oauth", token: "at-1" },
      messages: [{ role: "user", content: "hi" }],
      model: MODEL,
      selectedProviderId: PROVIDER,
      credentialName: CRED,
      signal: user.signal,
    }).next()
    const ended = send.then(
      () => "answered",
      (err: Error) => err.name,
    )
    await sent.promise
    user.abort()
    // The reply is not there, so only the abort can end the send.
    expect(await Promise.race([ended, Bun.sleep(1_000).then(() => "still waits")])).toBe(
      "AbortError",
    )
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(1))
    reply.resolve(secretsOf(2))
    await waitForCredentialRefreshes()
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })
})
