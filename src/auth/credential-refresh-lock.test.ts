/**
 * OAuth refresh and auth-store writes between processes (todo 018).
 *
 * The process tests use two REAL child processes, a local fake token server
 * and a temporary store. The server accepts each refresh token one time, as
 * a provider with refresh-token rotation does. No test reads a real
 * credential or sends a request to a real provider, and a child prints only
 * status words, never a token.
 *
 * @module auth/credential-refresh-lock.test
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { clearModelRegistry, clearProviderRegistry } from "../llm/model-registry.ts"
import {
  type AuthSecretBag,
  clearProviderPlugins,
  type OAuthLoginProvider,
} from "../llm/provider-plugin.ts"
import { registerTestProvider } from "../llm/test-fixtures.ts"

import { AuthStore, resetDefaultAuthStoreForTests } from "./auth-store.ts"
import { tryResolveProviderAuth } from "./auth-strategies.ts"
import { credentialRefreshLockPath, withCredentialRefreshLock } from "./credential-refresh-lock.ts"

const SERVICE = "lock-oauth-svc"
const PROVIDER = "lock-prov"
const CRED = "lock-oauth-1"
/** Larger than any real process id, so the owner is dead. */
const DEAD_PID = "2147483640"

const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE
let dir: string
let store: AuthStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-refresh-lock-"))
  process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
  resetDefaultAuthStoreForTests()
  store = new AuthStore({ path: join(dir, "auth.jsonc") })
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
})

afterEach(() => {
  resetDefaultAuthStoreForTests()
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
  else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
  rmSync(dir, { recursive: true, force: true })
})

function secretsOf(generation: number): AuthSecretBag {
  return { tokenType: "oauth", accessToken: `at-${generation}`, refreshToken: `rt-${generation}` }
}

function lockFiles(): string[] {
  return readdirSync(dir).filter((f) => f.includes(".lock"))
}

// ---------------------------------------------------------------------------
// Two processes
// ---------------------------------------------------------------------------

/** Accepts each refresh token one time. The reply is slow, so two calls overlap. */
function startTokenServer() {
  let generation = 1
  let refreshes = 0
  let rejected = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/use") {
        const ok = req.headers.get("authorization") === `Bearer at-${generation}`
        return new Response(null, { status: ok ? 200 : 401 })
      }
      refreshes++
      const accepted = (await req.text()) === `rt-${generation}`
      if (accepted) generation++
      else rejected++
      const next = generation
      await Bun.sleep(300)
      return accepted
        ? Response.json(secretsOf(next))
        : Response.json({ error: "invalid_grant" }, { status: 400 })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    counts: () => ({ refreshes, rejected }),
    stop: () => server.stop(true),
  }
}

/** Resolves the credential, prints READY, waits for stdin, then refreshes. */
function spawnRefresher(url: string, n: number) {
  const src = (p: string) => JSON.stringify(join(import.meta.dir, p))
  const script = join(dir, `refresher-${n}.ts`)
  writeFileSync(
    script,
    `import { registerTestProvider } from ${src("../llm/test-fixtures.ts")}
import { tryResolveProviderAuth } from ${src("./auth-strategies.ts")}
const unused = () => { throw new Error("not used") }
registerTestProvider({
  id: "${PROVIDER}", displayName: "Lock", shortCode: "lk", models: [{ id: "lock-model" }],
  oauthLogin: {
    serviceId: "${SERVICE}", displayName: "Lock OAuth", config: unused, buildCredential: unused,
    readAuth: (s) => ({ kind: "oauth", token: s.accessToken }),
    async refreshCredential(s) {
      const res = await fetch("${url}/token", { method: "POST", body: s.refreshToken })
      if (!res.ok) throw new Error("refresh failed (400): invalid_grant")
      return { credential: { serviceId: "${SERVICE}", displayName: "Lock OAuth", secrets: await res.json() }, result: {} }
    },
  },
})
const auth = tryResolveProviderAuth("${PROVIDER}", "", "${CRED}")
process.stdout.write("READY\\n")
for await (const _ of Bun.stdin.stream()) break
try {
  const { token } = await auth.refresh()
  const res = await fetch("${url}/use", { headers: { authorization: "Bearer " + token } })
  process.stdout.write(res.ok ? "USABLE\\n" : "STALE\\n")
} catch (err) {
  process.stdout.write(String(err).includes("invalid_grant") ? "LOGIN-NEEDED\\n" : "ERROR\\n")
}
process.exit(0)
`,
  )
  return Bun.spawn([process.execPath, script], {
    cwd: dir,
    env: { ...process.env, MINIMAL_AGENT_HOME: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
}

/** Start two refreshers, let them go at the same time, and give their last words. */
async function runTwoRefreshers(url: string): Promise<string[]> {
  const children = [spawnRefresher(url, 1), spawnRefresher(url, 2)]
  const outputs = children.map((c) => {
    const reader = c.stdout.getReader()
    const decoder = new TextDecoder()
    let text = ""
    return async (until: string | null) => {
      while (until === null || !text.includes(until)) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
      return text
    }
  })
  try {
    await Promise.all(outputs.map((read) => read("READY\n")))
    for (const c of children) {
      await c.stdin.write("go\n")
      await c.stdin.end()
    }
    const all = await Promise.all(outputs.map((read) => read(null)))
    return all.map((t) => t.replace("READY\n", "").trim())
  } finally {
    for (const c of children) c.kill()
  }
}

describe("OAuth refresh in two processes", () => {
  it("sends a single-use refresh token one time, and both processes continue", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const server = startTokenServer()
    try {
      expect(await runTwoRefreshers(server.url)).toEqual(["USABLE", "USABLE"])
      expect(server.counts()).toEqual({ refreshes: 1, rejected: 0 })
      expect(lockFiles()).toEqual([])
    } finally {
      await server.stop()
    }
  }, 20_000)

  it("continues in a limited time when a dead process left the locks", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    writeFileSync(credentialRefreshLockPath(store.path, SERVICE, CRED), DEAD_PID)
    writeFileSync(`${store.path}.lock`, DEAD_PID)
    const server = startTokenServer()
    const t = Date.now()
    try {
      expect(await runTwoRefreshers(server.url)).toEqual(["USABLE", "USABLE"])
      expect(server.counts()).toEqual({ refreshes: 1, rejected: 0 })
      expect(Date.now() - t).toBeLessThan(10_000)
      expect(lockFiles()).toEqual([])
    } finally {
      await server.stop()
    }
  }, 20_000)

  it("loses no write when two processes write different credentials", async () => {
    const writes = 150
    const script = join(dir, "writer.ts")
    writeFileSync(
      script,
      `import { AuthStore } from ${JSON.stringify(join(import.meta.dir, "auth-store.ts"))}
const store = new AuthStore({ path: ${JSON.stringify(store.path)} })
process.stdout.write("READY\\n")
for await (const _ of Bun.stdin.stream()) break
for (let i = 0; i < ${writes}; i++) store.set("${SERVICE}", process.argv[2] + "-" + (i % 5), { n: i })
process.exit(0)
`,
    )
    const children = ["a", "b"].map((name) =>
      Bun.spawn([process.execPath, script, name], {
        cwd: dir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      }),
    )
    try {
      await Promise.all(children.map((c) => c.stdout.getReader().read()))
      for (const c of children) {
        await c.stdin.write("go\n")
        await c.stdin.end()
      }
      expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0])
    } finally {
      for (const c of children) c.kill()
    }
    // The last value of each of the ten credentials is the last one written.
    const last = ["a", "b"].flatMap((name) =>
      [0, 1, 2, 3, 4].map((i) => store.getSecrets(SERVICE, `${name}-${i}`)?.n),
    )
    expect(last).toEqual([145, 146, 147, 148, 149, 145, 146, 147, 148, 149])
    expect(lockFiles()).toEqual([])
  }, 30_000)
})

// ---------------------------------------------------------------------------
// One process
// ---------------------------------------------------------------------------

/** Register a provider whose refresh is `refresh`, and give the stored closure. */
function closureFor(
  refresh: (secrets: AuthSecretBag) => Promise<AuthSecretBag>,
  opts: { resultServiceId?: string; readAuth?: OAuthLoginProvider["readAuth"] } = {},
) {
  const unused = () => {
    throw new Error("not used")
  }
  const oauthLogin: OAuthLoginProvider = {
    serviceId: SERVICE,
    displayName: "Lock OAuth",
    config: unused,
    buildCredential: unused,
    readAuth: opts.readAuth ?? ((s) => ({ kind: "oauth", token: String(s.accessToken) })),
    refreshCredential: async (s) => ({
      credential: {
        serviceId: opts.resultServiceId ?? SERVICE,
        displayName: "Lock OAuth",
        secrets: await refresh(s),
      },
      result: { accessToken: "", refreshToken: "", expiresAt: 0, scopes: [] },
    }),
  }
  registerTestProvider({
    id: PROVIDER,
    displayName: "Lock",
    shortCode: "lk",
    models: [{ id: "lock-model" }],
    oauthLogin,
  })
  const auth = tryResolveProviderAuth(PROVIDER, "", CRED)
  if (auth?.kind !== "oauth" || !auth.refresh) throw new Error("no refresh closure")
  return auth.refresh
}

describe("stored OAuth refresh", () => {
  it("shares one refresh between two calls in one process", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    let calls = 0
    const refresh = closureFor(async () => {
      calls++
      await Bun.sleep(50)
      return secretsOf(2)
    })
    expect(await Promise.all([refresh(), refresh()])).toEqual([
      { token: "at-2" },
      { token: "at-2" },
    ])
    expect(calls).toBe(1)
  })

  it("uses the stored token when invalid_grant came after a write of another process", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const refresh = closureFor(async () => {
      // An older build takes no lock, so it can still win the race.
      store.set(SERVICE, CRED, secretsOf(2))
      throw new Error("refresh failed (400): invalid_grant")
    })
    expect(await refresh()).toEqual({ token: "at-2" })
  })

  it("sends a request when the token that another process wrote before expired too", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const sent: unknown[] = []
    const refresh = closureFor(async (s) => {
      sent.push(s.refreshToken)
      return secretsOf(3)
    })
    // The transport adopted at-2 from the store, and now at-2 gets a 401.
    store.set(SERVICE, CRED, secretsOf(2))
    expect(await refresh()).toEqual({ token: "at-3" })
    expect(sent).toEqual(["rt-2"])
  })
})

describe("a login or a logout while the refresh request runs", () => {
  const accountB = { tokenType: "oauth", accessToken: "b-at", refreshToken: "b-rt" }

  it("keeps the login of a different account and uses its token", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const refresh = closureFor(async () => {
      store.set(SERVICE, CRED, accountB)
      return secretsOf(2)
    })
    expect(await refresh()).toEqual({ token: "b-at" })
    expect(store.getSecrets(SERVICE, CRED)).toEqual(accountB)
  })

  it("keeps a login that came during the wait for the lock, and sends no request", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    let calls = 0
    const refresh = closureFor(async () => {
      calls++
      return secretsOf(2)
    })
    const lock = credentialRefreshLockPath(store.path, SERVICE, CRED)
    writeFileSync(lock, String(process.pid))
    const done = refresh()
    await Bun.sleep(60)
    store.set(SERVICE, CRED, accountB)
    rmSync(lock)
    expect(await done).toEqual({ token: "b-at" })
    expect(calls).toBe(0)
    expect(store.getSecrets(SERVICE, CRED)).toEqual(accountB)
  })

  it("writes nothing after a logout, and the turn ends with the token in memory", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const sent: unknown[] = []
    const refresh = closureFor(async (s) => {
      sent.push(s.refreshToken)
      store.remove(SERVICE, CRED)
      return secretsOf(sent.length + 1)
    })
    expect(await refresh()).toEqual({ token: "at-2" })
    expect(store.list()).toEqual([])
    // A second refresh in the same turn sends the rotated token.
    expect(await refresh()).toEqual({ token: "at-3" })
    expect(sent).toEqual(["rt-1", "rt-2"])
    expect(store.list()).toEqual([])
  })

  it("keeps a new refresh token that has the same access token", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const sent: unknown[] = []
    const relogin = { ...secretsOf(1), refreshToken: "rt-relogin" }
    const refresh = closureFor(async (s) => {
      sent.push(s.refreshToken)
      if (sent.length === 1) store.set(SERVICE, CRED, relogin)
      return secretsOf(sent.length + 1)
    })
    expect(await refresh()).toEqual({ token: "at-2" })
    expect(store.getSecrets(SERVICE, CRED)).toEqual(relogin)
    // The next refresh sends the new refresh token and stores its result.
    expect(await refresh()).toEqual({ token: "at-3" })
    expect(sent).toEqual(["rt-1", "rt-relogin"])
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(3))
  })

  it("keeps a login when no access token can be read before or after it", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    let readable = true
    const refresh = closureFor(
      async () => {
        store.set(SERVICE, CRED, accountB)
        return secretsOf(2)
      },
      {
        readAuth: (s) => (readable ? { kind: "oauth", token: String(s.accessToken) } : null),
      },
    )
    readable = false
    await expect(refresh()).rejects.toThrow("not usable")
    expect(store.getSecrets(SERVICE, CRED)).toEqual(accountB)
  })

  it("stores a rotated token when no access token can be read and nothing changed", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    let readable = true
    const refresh = closureFor(async () => secretsOf(2), {
      readAuth: (s) => (readable ? { kind: "oauth", token: String(s.accessToken) } : null),
    })
    readable = false
    await expect(refresh()).rejects.toThrow("not usable")
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })

  it("stores the result when the provider changes the secrets object that it got", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const refresh = closureFor(async (s) => Object.assign(s, secretsOf(2)))
    expect(await refresh()).toEqual({ token: "at-2" })
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(2))
  })

  it("stores the result in the entry that was read when the provider returns another service id", async () => {
    store.set(SERVICE, CRED, secretsOf(1))
    const sent: unknown[] = []
    const refresh = closureFor(
      async (s) => {
        sent.push(s.refreshToken)
        return secretsOf(sent.length + 1)
      },
      { resultServiceId: "lock-other-svc" },
    )
    expect(await refresh()).toEqual({ token: "at-2" })
    expect(await refresh()).toEqual({ token: "at-3" })
    // The rotated refresh token is not lost.
    expect(sent).toEqual(["rt-1", "rt-2"])
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(3))
    expect(store.list("lock-other-svc")).toEqual([])
  })
})

describe("AuthStore.setIf", () => {
  it("gives the stored secrets to the check and writes only when it agrees", () => {
    const seen: unknown[] = []
    const accept = (answer: boolean) => (current: unknown) => {
      seen.push(current)
      return answer
    }
    expect(store.setIf(SERVICE, CRED, secretsOf(1), accept(false))).toBe(false)
    expect(store.list()).toEqual([])
    expect(store.setIf(SERVICE, CRED, secretsOf(1), accept(true))).toBe(true)
    expect(store.setIf(SERVICE, CRED, secretsOf(2), accept(false))).toBe(false)
    expect(seen).toEqual([null, null, secretsOf(1)])
    expect(store.getSecrets(SERVICE, CRED)).toEqual(secretsOf(1))
    expect(lockFiles()).toEqual([])
  })
})

describe("withCredentialRefreshLock", () => {
  it("continues without the lock when a live process keeps it", async () => {
    const path = credentialRefreshLockPath(store.path, SERVICE, CRED)
    writeFileSync(path, String(process.pid))
    const t = Date.now()
    const got = await withCredentialRefreshLock(store.path, SERVICE, CRED, async () => "ran", 100)
    expect(got).toBe("ran")
    expect(Date.now() - t).toBeLessThan(2_000)
    // It is not our lock, so it stays.
    expect(existsSync(path)).toBe(true)
  })

  it("does not wait for the lock of a different credential", async () => {
    const got = await withCredentialRefreshLock(store.path, SERVICE, CRED, () =>
      withCredentialRefreshLock(store.path, SERVICE, "lock-oauth-2", async () => "both", 50),
    )
    expect(got).toBe("both")
  })

  it("has one path for each credential, with no credential name in it", () => {
    const path = credentialRefreshLockPath(store.path, SERVICE, "Me@Example.com / Work")
    expect(path).toBe(credentialRefreshLockPath(store.path, SERVICE, " me@example.com / work "))
    expect(path).not.toBe(credentialRefreshLockPath(store.path, SERVICE, CRED))
    expect(path.toLowerCase()).not.toContain("example.com")
    expect(path.startsWith(`${store.path}.refresh-${SERVICE}-`)).toBe(true)
  })
})
