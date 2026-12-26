/**
 * Provider-declared auth strategy helpers.
 *
 * This module is the host-side facade over provider plugin auth hooks. It
 * keeps credential lookup policy generic while providers own their service
 * ids and store codecs.
 *
 * @module auth-strategies
 */

import { isDeepStrictEqual } from "node:util"

import { findModelByTags, listRegisteredModels } from "../llm/model-registry.ts"
import type { ProviderAuth } from "../llm/provider.ts"
import {
  type ApiKeyAuthProvider,
  type AuthCredentialInfo,
  type AuthSecretBag,
  findProviderPlugin,
  listProviderPlugins,
  type OAuthLoginProvider,
} from "../llm/provider-plugin.ts"
import { defaultNetworkClient } from "../network/index.ts"

import type { AuthStore } from "./auth-store.ts"
import { defaultAuthStore } from "./auth-store.ts"
import { mergeCredentialMetadata } from "./credential-metadata.ts"
import { withCredentialRefreshLock } from "./credential-refresh-lock.ts"
import type { StoredProviderFact } from "./errors.ts"

/** Summary of a provider the host can authenticate against. */
export interface CredentialedProvider {
  providerId: string
  displayName: string
  authKind: "oauth" | "api-key"
  /** Where the credential came from for this summary. */
  source: "store"
  /** Human label of the stored entry, when `source === "store"`. */
  credentialLabel?: string
  /** The stored credential name (disambiguates multiple entries per provider). */
  credentialName?: string
  /** Provider-supplied safe diagnostic metadata, when available. */
  credentialInfo?: AuthCredentialInfo
  /**
   * ISO-8601 time of the last store write for this entry (login or token
   * refresh). A long-idle slot is the one whose refresh token the server is
   * most likely to reject, so status UIs show it next to the expiry.
   */
  updatedAt?: string
}

/**
 * Result of {@link resolveCredentialRef}. Data only: the host writes the text.
 *
 * - `name`: the ref is a stored credential name.
 * - `id`: the ref matched one stable id (email, account id) of one credential.
 * - `ambiguous`: the ref matched ids of more than one credential.
 * - `none`: nothing matched.
 */
export type CredentialRefResolution =
  | { kind: "name"; name: string }
  | { kind: "id"; name: string }
  | { kind: "ambiguous"; names: readonly string[] }
  | { kind: "none" }

/** Shared identity rows that are unique per user. Excludes display names and org ids. */
const FALLBACK_ID_KEYS = new Set(["email", "username", "userId", "xUserId", "principalId"])

function fallbackCredentialIds(info: AuthCredentialInfo): string[] {
  const ids = (info.details ?? []).filter((d) => FALLBACK_ID_KEYS.has(d.key)).map((d) => d.value)
  if (info.accountId !== undefined) ids.push(info.accountId)
  return ids
}

/**
 * Resolve what a user typed as a credential name for one provider.
 *
 * A stored name always wins. Else the ref is matched, case-insensitively,
 * against the stable ids of each stored credential of the provider: the
 * provider's `credentialIds` hook, or the shared identity fields when the
 * provider has no hook. Ids are computed now and never stored.
 */
export function resolveCredentialRef(
  providerId: string,
  ref: string,
  store: AuthStore = defaultAuthStore(),
): CredentialRefResolution {
  const plugin = findProviderPlugin(providerId)
  const wanted = ref.trim().toLowerCase()
  const strategies = [plugin?.oauthLogin, plugin?.apiKeyAuth].filter(
    (s): s is OAuthLoginProvider | ApiKeyAuthProvider => s !== undefined,
  )
  const entries = strategies.flatMap((s) =>
    store.list(s.serviceId).map((entry) => ({ strategy: s, entry })),
  )
  const byName = entries.find(({ entry }) => entry.name.trim().toLowerCase() === wanted)
  if (byName) return { kind: "name", name: byName.entry.name }

  const names: string[] = []
  for (const { strategy, entry } of entries) {
    const secrets = store.getSecrets(strategy.serviceId, entry.name)
    if (!secrets) continue
    const ids =
      strategy.credentialIds?.(secrets) ??
      fallbackCredentialIds(
        mergeCredentialMetadata(secrets, strategy.inspectCredential?.(secrets) ?? { usable: true }),
      )
    if (ids.some((id) => id.trim().toLowerCase() === wanted) && !names.includes(entry.name)) {
      names.push(entry.name)
    }
  }
  if (names.length === 1) return { kind: "id", name: names[0]! }
  if (names.length > 1) return { kind: "ambiguous", names }
  return { kind: "none" }
}

/** List registered provider OAuth login strategies. */
export function listOAuthLoginProviders(): OAuthLoginProvider[] {
  return listProviderPlugins()
    .map((p) => p.oauthLogin)
    .filter((p): p is OAuthLoginProvider => p !== undefined)
}

/** List registered provider OAuth login strategies with their owning provider ids. */
export function listOAuthLoginProviderEntries(): Array<{
  providerId: string
  auth: OAuthLoginProvider
}> {
  return listProviderPlugins().flatMap((p) =>
    p.oauthLogin ? [{ providerId: p.id, auth: p.oauthLogin }] : [],
  )
}

/** Find a provider OAuth login strategy, or the default one when no id is supplied. */
export function findOAuthLoginProvider(providerId?: string): OAuthLoginProvider | undefined {
  if (!providerId) return listOAuthLoginProviders()[0]
  return findProviderPlugin(providerId)?.oauthLogin
}

/** List registered provider API-key auth strategies with their owning provider ids. */
export function listApiKeyAuthProviders(): Array<{ providerId: string; auth: ApiKeyAuthProvider }> {
  return listProviderPlugins().flatMap((p) =>
    p.apiKeyAuth ? [{ providerId: p.id, auth: p.apiKeyAuth }] : [],
  )
}

/** Find the API-key auth strategy for a provider id. */
export function findApiKeyAuthProvider(providerId: string): ApiKeyAuthProvider | undefined {
  return findProviderPlugin(providerId)?.apiKeyAuth
}

function readOAuthFromStore(
  providerId: string,
  oauth: OAuthLoginProvider,
  store: AuthStore,
  credentialName?: string,
): { auth: ProviderAuth; secrets: AuthSecretBag } | null {
  if (!oauth.readAuth) return null
  const name = credentialName ?? store.defaultName(oauth.serviceId, oauth.displayName)
  const storedSecrets = store.getSecrets(oauth.serviceId, name)
  if (!storedSecrets) return null
  const auth = oauth.readAuth(storedSecrets)
  if (!auth) return null
  if (auth.kind === "oauth" && oauth.refreshCredential) {
    return {
      auth: {
        ...auth,
        refresh: buildStoredOAuthRefresh({
          providerId,
          provider: oauth,
          initialSecrets: storedSecrets,
          credentialName: name,
        }),
      },
      secrets: storedSecrets,
    }
  }
  return { auth, secrets: storedSecrets }
}

function readApiKeyFromStore(
  apiKey: ApiKeyAuthProvider,
  store: AuthStore,
  credentialName?: string,
): ProviderAuth | null {
  const name = credentialName ?? store.defaultName(apiKey.serviceId, apiKey.displayName)
  const storedSecrets = store.getSecrets(apiKey.serviceId, name)
  const stored = storedSecrets ? apiKey.readApiKey(storedSecrets) : null
  if (stored && stored.trim().length > 0) return { kind: "api-key", key: stored }
  return null
}

/**
 * Store-first peer-rotation read for the transport's 401 recovery: return
 * the provider's CURRENT stored OAuth access token (re-read from the store, so
 * a peer process's rotation is picked up) WITHOUT a network refresh, or
 * undefined when there is none.
 *
 * Provider-neutral: it asks the resolved provider's own OAuth strategy
 * (`serviceId` + `readAuth`) for the token, so core never reads any single
 * provider's credential shape. This is the host-side half of the multi-process
 * race fix the canonical transport's `withAuthRefresh` consumes via its
 * injected `peerToken` hook.
 */
export function providerPeerToken(
  providerId: string,
  store: AuthStore = defaultAuthStore(),
  credentialName?: string,
): string | undefined {
  const oauth = findProviderPlugin(providerId)?.oauthLogin
  if (!oauth?.readAuth) return undefined
  const name = credentialName ?? store.defaultName(oauth.serviceId, oauth.displayName)
  const secrets = store.getSecrets(oauth.serviceId, name)
  if (!secrets) return undefined
  const auth = oauth.readAuth(secrets)
  return auth?.kind === "oauth" ? auth.token : undefined
}

/**
 * Try to resolve runtime auth for a provider from minimal-agent's auth store only.
 * When `credentialName` is omitted, `AuthStore.defaultName` picks the entry:
 * a legacy display-name entry first, then the lowest numbered `{slug}-N`.
 * When `credentialName` is given, only that named credential is resolved.
 * Returns `null` when no matching credential exists.
 */
export function tryResolveProviderAuth(
  providerId: string,
  _modelId = "",
  credentialName?: string,
): ProviderAuth | null {
  const plugin = findProviderPlugin(providerId)
  if (!plugin) return null

  const store = defaultAuthStore()

  const oauth = plugin.oauthLogin
  if (oauth) {
    const fromStore = readOAuthFromStore(providerId, oauth, store, credentialName)
    if (fromStore) return fromStore.auth
  }

  const apiKey = plugin.apiKeyAuth
  if (apiKey) {
    const fromStore = readApiKeyFromStore(apiKey, store, credentialName)
    if (fromStore) return fromStore
  }

  return null
}

/**
 * The provider's anonymous auth (`ProviderPlugin.anonymousAuth`), used when no
 * credential is stored. Returns `null` when the provider has no anonymous
 * mode, or when the caller pinned an explicit `credentialName` (a missing
 * named credential is an error, never a silent anonymous run).
 */
export function resolveAnonymousProviderAuth(
  providerId: string,
  credentialName?: string,
): ProviderAuth | null {
  if (credentialName !== undefined) return null
  return findProviderPlugin(providerId)?.anonymousAuth?.() ?? null
}

/**
 * Resolve runtime auth for a provider or throw with a provider-specific hint.
 * Falls back to the provider's anonymous auth when no credential is stored
 * and no credential name was pinned.
 */
export function resolveStoredProviderAuth(
  providerId: string,
  modelId: string,
  credentialName?: string,
): ProviderAuth {
  const plugin = findProviderPlugin(providerId)
  if (!plugin) {
    throw new Error(
      `canonical transport: no credential strategy for provider "${providerId}" ` +
        `(model "${modelId}"). Provider plugin is not registered.`,
    )
  }

  const auth =
    tryResolveProviderAuth(providerId, modelId, credentialName) ??
    resolveAnonymousProviderAuth(providerId, credentialName)
  if (auth) return auth

  const others = [
    ...new Set(
      discoverCredentialedProviders()
        .filter((p) => p.providerId !== providerId)
        .map((p) => p.providerId),
    ),
  ]
  const extra = others.length > 0 ? ` Other logged-in providers: ${others.join(", ")}.` : ""

  throw new Error(
    `canonical transport: no credentials for provider "${providerId}" ` +
      `(model "${modelId}"). Run ` +
      `minimal-agent provider ${providerId} login.${extra}`,
  )
}

/**
 * Providers with credentials stored in minimal-agent's auth store.
 *
 * Lists ALL stored entries per provider, not just the default displayName.
 * Multiple entries for the same provider (disambiguated by credentialName)
 * each produce a separate CredentialedProvider entry.
 */
export function discoverCredentialedProviders(
  store: AuthStore = defaultAuthStore(),
): CredentialedProvider[] {
  const out: CredentialedProvider[] = []

  for (const plugin of listProviderPlugins()) {
    const oauth = plugin.oauthLogin
    if (oauth?.readAuth) {
      // List ALL store entries matching this provider's serviceId
      const allEntries = store.list(oauth.serviceId)
      for (const entry of allEntries) {
        const storedSecrets = store.getSecrets(oauth.serviceId, entry.name)
        if (!storedSecrets) continue
        const auth = oauth.readAuth(storedSecrets)
        const info = oauth.inspectCredential?.(storedSecrets)
        out.push({
          providerId: plugin.id,
          displayName: plugin.displayName,
          authKind: "oauth",
          source: "store",
          credentialLabel: entry.name,
          credentialName: entry.name,
          credentialInfo: mergeCredentialMetadata(storedSecrets, info ?? { usable: Boolean(auth) }),
          updatedAt: entry.updatedAt,
        })
      }
    }

    const apiKey = plugin.apiKeyAuth
    if (apiKey) {
      // List ALL store entries matching this provider's serviceId
      const allEntries = store.list(apiKey.serviceId)
      for (const entry of allEntries) {
        const storedSecrets = store.getSecrets(apiKey.serviceId, entry.name)
        if (!storedSecrets) continue
        const stored = apiKey.readApiKey(storedSecrets)
        const usable = Boolean(stored && stored.trim().length > 0)
        out.push({
          providerId: plugin.id,
          displayName: plugin.displayName,
          authKind: "api-key",
          source: "store",
          credentialLabel: entry.name,
          credentialName: entry.name,
          credentialInfo: mergeCredentialMetadata(
            storedSecrets,
            apiKey.inspectCredential?.(storedSecrets) ?? { usable },
          ),
        })
      }
    }
  }

  return out
}

/**
 * Discover providers that have stored credentials.
 *
 * @deprecated Use {@link discoverCredentialedProviders}.
 */
export function discoverStoredProviders(
  store: AuthStore = defaultAuthStore(),
): CredentialedProvider[] {
  return discoverCredentialedProviders(store)
}

/** Example model ids registered for `providerId` (up to `limit`). */
export function exampleModelsForProvider(providerId: string, limit = 2): string[] {
  const ids: string[] = []
  for (const entry of listRegisteredModels()) {
    if (entry.providerId !== providerId) continue
    ids.push(entry.id)
    if (ids.length >= limit) break
  }
  return ids
}

/** A representative default model id for `providerId`, when one exists in the registry. */
export function suggestModelForProvider(providerId: string): string | undefined {
  const cheap = findModelByTags(providerId, ["cheap"])
  if (cheap) return cheap.id
  const first = listRegisteredModels().find((m) => m.providerId === providerId)
  return first?.id
}

/**
 * Facts about the credentialed providers: one entry per provider id, with all
 * its credential labels and example model ids. A host renders the hint text.
 */
export function listStoredProviderFacts(): StoredProviderFact[] {
  const seen = new Map<string, string[]>()
  for (const p of discoverCredentialedProviders()) {
    const label = p.credentialLabel ?? p.displayName
    const labels = seen.get(p.providerId)
    if (labels) {
      if (!labels.includes(label)) labels.push(label)
    } else {
      seen.set(p.providerId, [label])
    }
  }
  return [...seen].map(([providerId, labels]) => ({
    providerId,
    labels,
    exampleModels: exampleModelsForProvider(providerId),
  }))
}

/**
 * Remove all credential store entries owned by a provider plugin.
 * When `credentialName` is given, only that specific entry is removed.
 * When omitted, ALL entries for the provider are removed.
 */
export function clearProviderCredentials(
  providerId: string,
  store: AuthStore = defaultAuthStore(),
  credentialName?: string,
): boolean {
  const plugin = findProviderPlugin(providerId)
  if (!plugin) return false
  let removed = false

  if (credentialName) {
    // Remove a specific named credential
    if (plugin.oauthLogin) {
      removed = store.remove(plugin.oauthLogin.serviceId, credentialName) || removed
    }
    if (plugin.apiKeyAuth) {
      removed = store.remove(plugin.apiKeyAuth.serviceId, credentialName) || removed
    }
  } else {
    // Remove ALL entries for this provider's service ids
    if (plugin.oauthLogin) {
      const entries = store.list(plugin.oauthLogin.serviceId)
      for (const entry of entries) {
        removed = store.remove(plugin.oauthLogin.serviceId, entry.name) || removed
      }
    }
    if (plugin.apiKeyAuth) {
      const entries = store.list(plugin.apiKeyAuth.serviceId)
      for (const entry of entries) {
        removed = store.remove(plugin.apiKeyAuth.serviceId, entry.name) || removed
      }
    }
  }

  return removed
}

/** Remove every credential in the auth store. */
export function clearAllCredentials(store: AuthStore = defaultAuthStore()): boolean {
  const had = store.list().length > 0
  store.clear()
  return had
}

type RefreshedCredential = Awaited<ReturnType<NonNullable<OAuthLoginProvider["refreshCredential"]>>>

/**
 * Build the refresh closure of one stored credential.
 *
 * Each call holds the lock of that credential around read, request and write
 * (todo 018). When the stored token changed during the wait for the lock, a
 * different session did the refresh: use its token and send no request.
 *
 * The login command does not take that lock, so a login or a logout can come
 * while the request runs. It wins: the result is stored only when the entry
 * still has the exact secrets that were sent. The full secrets are compared,
 * not only the access token, because core does not know which field holds the
 * refresh token. After a logout, the turn that runs can use the new token,
 * but nothing is written.
 *
 * The first read must stay before the first `await`. The 401 recovery compares
 * the stored token with the rejected one and calls this closure in one step,
 * so `before` is the rejected token. One exception: a peer token that was
 * adopted and then rejected too. If the store changed again since then, the
 * refresh is not necessary, but it is safe.
 */
function buildStoredOAuthRefresh(opts: {
  providerId: string
  provider: OAuthLoginProvider
  initialSecrets: AuthSecretBag
  credentialName?: string
}): () => Promise<{ token: string }> {
  const { provider } = opts
  const credentialName =
    opts.credentialName ?? defaultAuthStore().defaultName(provider.serviceId, provider.displayName)
  let lastSecrets = opts.initialSecrets
  return async () => {
    const store = defaultAuthStore()
    const read = (): AuthSecretBag =>
      store.getSecrets(provider.serviceId, credentialName) ?? lastSecrets
    const tokenOf = (secrets: AuthSecretBag): string | undefined => {
      const auth = provider.readAuth?.(secrets)
      return auth?.kind === "oauth" && auth.token ? auth.token : undefined
    }
    /** The stored token, when it is not `old`. */
    const changedToken = (old: string | undefined): { token: string } | undefined => {
      const secrets = read()
      const token = tokenOf(secrets)
      if (token === undefined || token === old) return undefined
      lastSecrets = secrets
      return { token }
    }

    const before = tokenOf(read())
    return withCredentialRefreshLock(store.path, provider.serviceId, credentialName, async () => {
      const peer = changedToken(before)
      if (peer) return peer
      // The provider gets a copy, so a change to it cannot break the check below.
      const sent = read()
      let refreshed: RefreshedCredential | undefined
      try {
        refreshed = await provider.refreshCredential?.(structuredClone(sent), {
          networkClient: defaultNetworkClient,
        })
      } catch (err) {
        // A session with no lock (an older build, or a wait that was too long)
        // can use the refresh token first. Then the store has a good token.
        const late = isInvalidGrant(err) ? changedToken(before) : undefined
        if (late) return late
        throw withReloginHint(err, opts.providerId, credentialName)
      }
      if (!refreshed) throw new Error(`provider "${provider.serviceId}" does not support refresh`)
      // Write to the entry that was read, also when the provider returns a
      // different service id: the next refresh reads this entry, and an old
      // refresh token there can be of no use.
      const { secrets } = refreshed.credential
      const stored = store.setIf(provider.serviceId, credentialName, secrets, (current) =>
        isDeepStrictEqual(current, sent),
      )
      const newer = stored ? undefined : changedToken(tokenOf(sent))
      if (newer) return newer
      lastSecrets = secrets
      const token = tokenOf(lastSecrets)
      if (token === undefined) {
        throw new Error(`provider "${provider.serviceId}" refreshed credential is not usable`)
      }
      return { token }
    })
  }
}

function isInvalidGrant(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)).includes("invalid_grant")
}

/**
 * The server rejected the stored refresh token (`invalid_grant`: expired,
 * revoked, or already rotated away). No retry can recover it. Wrap the
 * provider error with the exact command that re-logs THIS credential slot,
 * so a multi-credential user does not overwrite the wrong one. Other errors
 * pass through unchanged.
 */
function withReloginHint(err: unknown, providerId: string, credentialName: string): unknown {
  if (!isInvalidGrant(err)) return err
  const msg = err instanceof Error ? err.message : String(err)
  return new Error(
    `${msg}\nThe stored refresh token for "${credentialName}" was rejected. ` +
      `Run \`minimal-agent provider ${providerId} login --name ${credentialName}\` to sign in again.`,
    { cause: err },
  )
}
