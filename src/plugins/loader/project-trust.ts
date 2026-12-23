/**
 * Trust for project plugins (umbrella todo 001).
 *
 * A project plugin is code from the folder where the agent starts, so a
 * cloned repo can bring its own. It must not run before the user approves
 * it. A host computes its plugin roots, gives them to
 * {@link gateProjectPlugins}, and uses only the roots that come back. A
 * project root that is not approved is not in them, so no later step can
 * load it.
 *
 * The approval is in `<agent home>/project-plugins.json`, never in the
 * project. Its key is the real path of the root, and it holds a hash of all
 * files below the root. A changed file makes the approval invalid. All
 * doubts (an unreadable file, too many files, a bad state file) mean "not
 * approved".
 *
 * Limit: the hash does not cover a file outside the root that a plugin
 * imports, for example a package in the `node_modules` of the project. A
 * manifest path that leaves the root is refused.
 *
 * @module plugins/loader/project-trust
 */

import { createHash, type Hash, randomUUID } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve, sep } from "node:path"

import { embeddedPluginPackages } from "../source.ts"

import { discoverPackageDirs } from "./helpers.ts"
import type { PluginRoots } from "./roots.ts"

/**
 * The env value that trusts project plugins for one run. A real path (see
 * {@link projectTrustValue}) trusts that one root. `1` trusts each root, also
 * in a different project that a child process starts in.
 */
export const TRUST_PROJECT_PLUGINS_ENV = "MINIMAL_AGENT_TRUST_PROJECT_PLUGINS"

/** Above one of these limits a root cannot be approved. */
const MAX_FILES = 20_000
const MAX_BYTES = 256 * 1024 * 1024

/** Why a project root is not loaded. */
export type ProjectPluginsBlockReason = "new" | "changed" | "unreadable" | "outside"

/** A project root that holds plugins and is not approved. */
export interface BlockedProjectPlugins {
  /** The root as the host gave it. */
  readonly root: string
  /** Plugin ids from the manifests. Text from the project: sanitize it before display. */
  readonly ids: readonly string[]
  /** The ids in `ids` that replace a plugin of a user or embedded root. */
  readonly replaces: readonly string[]
  /**
   * The cause. `unreadable`, and `outside` (a manifest path leaves the root),
   * cannot be approved.
   */
  readonly reason: ProjectPluginsBlockReason
  /** The hash that an approval records. Absent when the root cannot be approved. */
  readonly hash?: string
}

/** Inputs for {@link gateProjectPlugins}. */
export interface ProjectTrustOptions {
  /** The agent home. With no home there is no approval. */
  readonly agentHome: string | undefined
  /** The value of {@link TRUST_PROJECT_PLUGINS_ENV} for this run. */
  readonly trust?: string | undefined
}

/** Result of {@link gateProjectPlugins}. */
export interface ProjectTrustResult {
  /** The roots that are safe to load. */
  readonly roots: PluginRoots
  /** Project roots that hold plugins and were removed from `roots`. */
  readonly blocked: readonly BlockedProjectPlugins[]
}

interface TrustFile {
  readonly version: 1
  readonly projects: Record<string, { readonly hash: string; readonly approvedAt: string }>
}

/** The {@link TRUST_PROJECT_PLUGINS_ENV} value that trusts only `root`. */
export function projectTrustValue(root: string): string {
  try {
    return realpathSync(root)
  } catch {
    return resolve(root)
  }
}

/** Path of the approval file below an agent home. */
export function projectTrustPath(agentHome: string): string {
  return join(agentHome, "project-plugins.json")
}

/** Read the approvals. A missing or bad file gives none. */
function readTrust(agentHome: string): TrustFile {
  const projects: TrustFile["projects"] = Object.create(null)
  try {
    const raw = JSON.parse(readFileSync(projectTrustPath(agentHome), "utf8")) as Partial<TrustFile>
    if (raw?.version === 1 && raw.projects && typeof raw.projects === "object") {
      for (const [root, entry] of Object.entries(raw.projects)) {
        if (typeof entry?.hash === "string") projects[root] = entry
      }
    }
  } catch {
    // No approval can be read, so there is none.
  }
  return { version: 1, projects }
}

/** Put one record in the hash. JSON keeps the fields of a record apart. */
function record(hash: Hash, ...fields: readonly (string | number)[]): void {
  hash.update(`${JSON.stringify(fields)}\n`)
}

/**
 * Hash the name and the content of each file below `root`. A symlink adds
 * its target text and the content behind it, so a change on the two sides
 * counts. Throws on an unreadable entry and above the limits.
 */
export function hashProjectPlugins(root: string): string {
  const hash = createHash("sha256")
  let files = 0
  let bytes = 0
  const walk = (dir: string, rel: string, parents: readonly string[]): void => {
    const real = realpathSync(dir)
    // A link to a parent folder adds nothing new.
    if (parents.includes(real)) return
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const relPath = `${rel}/${name}`
      files += 1
      if (files > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`)
      if (lstatSync(path).isSymbolicLink()) {
        record(hash, "link", relPath, readlinkSync(path))
        // A link with no target holds no code.
        if (!existsSync(path)) continue
      }
      const stat = statSync(path)
      if (stat.isDirectory()) {
        record(hash, "dir", relPath)
        walk(path, relPath, [...parents, real])
      } else if (stat.isFile()) {
        bytes += stat.size
        if (bytes > MAX_BYTES) throw new Error(`more than ${MAX_BYTES} bytes`)
        const content = readFileSync(path)
        record(hash, "file", relPath, content.length)
        hash.update(content)
      } else {
        // A FIFO, a socket or a device has no content that a hash can cover.
        throw new Error(`not a regular file: ${relPath}`)
      }
    }
  }
  walk(root, "", [])
  return hash.digest("hex")
}

/** The ids of the packages in one root. A bad manifest gives the folder name. */
function packageIds(root: string): string[] {
  return discoverPackageDirs(root, "").map((dir) => {
    try {
      const id = (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { id?: unknown })
        .id
      if (typeof id === "string" && id !== "") return id
    } catch {
      // The folder name is sufficient for a message.
    }
    return dir.slice(dirname(dir).length + 1)
  })
}

/** Manifest keys that hold the path of a file that the loader reads or runs. */
const PATH_KEYS = new Set(["path", "entry", "prompt"])

/**
 * All file paths in a manifest value. Of a `command`, only the executable.
 * The `input_schema` of a tool is data for the model: an example in it can
 * hold a `path` that the loader never opens.
 */
function manifestPaths(value: unknown, key = "", parent = ""): string[] {
  if (typeof value === "string") return PATH_KEYS.has(key) || parent === "scripts" ? [value] : []
  if (key === "command" && Array.isArray(value)) {
    return typeof value[0] === "string" ? [value[0]] : []
  }
  if (Array.isArray(value)) return value.flatMap((v) => manifestPaths(v))
  if (value === null || typeof value !== "object") return []
  const isTool = parent === "trigger" && key === "tool"
  return Object.entries(value).flatMap(([k, v]) =>
    isTool && k === "input_schema" ? [] : manifestPaths(v, k, key),
  )
}

/** True when a manifest path of a package leaves `root`, so no hash covers it. */
function leavesRoot(root: string): boolean {
  const base = resolve(root) + sep
  return discoverPackageDirs(root, "").some((dir) => {
    let manifest: unknown
    try {
      manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))
    } catch {
      // The loader also refuses a bad manifest.
      return false
    }
    return manifestPaths(manifest).some((path) => !resolve(dir, path).startsWith(base))
  })
}

/** The ids of all packages in the user, embedded and built-in tiers. */
function otherIds(roots: PluginRoots): Set<string> {
  const ids = new Set<string>()
  // A compiled host has its plugins in a table, not on disk.
  for (const pkg of embeddedPluginPackages()) {
    try {
      const { id } = JSON.parse(pkg.readText("manifest.json") ?? "{}") as { id?: unknown }
      if (typeof id === "string") ids.add(id)
    } catch {
      // Only the "replaces" text needs these ids.
    }
  }
  for (const root of [...(roots.user ?? []), ...(roots.embedded ?? [])]) {
    try {
      for (const id of packageIds(root)) ids.add(id)
    } catch {
      // Only the "replaces" text needs these ids.
    }
  }
  return ids
}

/**
 * Remove each project root that the user did not approve.
 *
 * A project root with no plugin package is also removed, but it is not in
 * `blocked`: there is nothing to approve.
 *
 * @param roots - The roots that the host computed.
 * @param opts - The agent home and the trust of this run.
 */
export function gateProjectPlugins(
  roots: PluginRoots,
  opts: ProjectTrustOptions,
): ProjectTrustResult {
  if (opts.trust === "1") return { roots, blocked: [] }
  const approved: string[] = []
  const blocked: BlockedProjectPlugins[] = []
  const trust = opts.agentHome ? readTrust(opts.agentHome) : undefined
  for (const root of roots.project ?? []) {
    let ids: string[] = []
    try {
      ids = packageIds(root)
      if (ids.length === 0) continue
      if (opts.trust && opts.trust === projectTrustValue(root)) {
        approved.push(root)
        continue
      }
      if (leavesRoot(root)) {
        blocked.push({ root, ids, replaces: [], reason: "outside" })
        continue
      }
      const hash = hashProjectPlugins(root)
      const entry = trust?.projects[realpathSync(root)]
      if (entry?.hash === hash) {
        approved.push(root)
        continue
      }
      const others = otherIds(roots)
      blocked.push({
        root,
        ids,
        replaces: ids.filter((id) => others.has(id)),
        reason: entry ? "changed" : "new",
        hash,
      })
    } catch {
      blocked.push({ root, ids, replaces: [], reason: "unreadable" })
    }
  }
  return { roots: { ...roots, project: approved }, blocked }
}

/**
 * Record the approval of the user for one blocked root. It records the hash
 * that the user saw, not a new one: a file that changed after the question
 * stays blocked. Returns false when the root cannot be approved.
 */
export function approveProjectPlugins(agentHome: string, blocked: BlockedProjectPlugins): boolean {
  if (blocked.hash === undefined) return false
  const path = projectTrustPath(agentHome)
  // Read again, so an approval from a different session is kept.
  const { projects } = readTrust(agentHome)
  projects[realpathSync(blocked.root)] = {
    hash: blocked.hash,
    approvedAt: new Date().toISOString(),
  }
  mkdirSync(agentHome, { recursive: true })
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
  return true
}
