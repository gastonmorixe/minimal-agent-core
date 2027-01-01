/**
 * The file-lock SIGINT/SIGTERM listener and the plugin signal fan-out
 * protocol (`Symbol.for("minimal-agent.signal-fanout")`), in a REAL child
 * process with a real signal.
 *
 * - The lock listener is a tagged fan-out. With only fan-outs (the lock
 *   listener and a plugin fan-out), SIGTERM ends the process with 143 and
 *   the lock file is gone. Before this fix, each side counted the other as
 *   an owner and the process stayed alive.
 * - With an untagged owner (for example the headless wrap-up), nothing
 *   exits until the owner exits. Then the `exit` hook removes the lock.
 * - Both cleanups keep a lock file that a peer put in the place of ours.
 *
 * The plugin fan-outs are copies of the two plugin listeners (ma-hooks
 * `engine/runner.ts` `onCleanupSignal`, ma-background `lib/registry.ts`
 * `signalListener`): count the owners, and with no owner remove itself and
 * raise the signal again.
 *
 * The last group also needs child processes: a lock name that is a symlink is
 * never followed, so a link to a pipe cannot block the process.
 *
 * @module infra/file-lock-signal.test
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  acquireLock,
  buildHolder,
  inspectLockFile,
  listLocksUnder,
  lockPathFor,
  readLockFile,
  SIGNAL_FANOUT,
  serializeHolder,
  signalOwnerCount,
} from "./file-lock.ts"

const LOCK_MODULE = join(import.meta.dir, "file-lock.ts")

/** A plugin-style fan-out listener (the protocol of runner.ts / registry.ts). */
const PLUGIN_FANOUT = [
  `const FANOUT = Symbol.for("minimal-agent.signal-fanout")`,
  `const owners = (sig) => process.listeners(sig).filter((l) => l[FANOUT] !== true).length`,
  `const fanout = () => {`,
  `  if (owners("SIGTERM") > 0) return`,
  `  process.removeListener("SIGTERM", fanout)`,
  `  process.kill(process.pid, "SIGTERM")`,
  `}`,
  `fanout[FANOUT] = true`,
].join("\n")

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "file-lock-signal-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Spawn a host that takes a lock on `target`, then runs `setup`. */
function spawnHost(target: string, setup: string, fanoutFirst = false) {
  const source = [
    `import { acquireLock } from ${JSON.stringify(LOCK_MODULE)}`,
    PLUGIN_FANOUT,
    fanoutFirst ? `process.on("SIGTERM", fanout)` : "",
    `await acquireLock(${JSON.stringify(target)}, { sessionId: "s", tool: "Edit" })`,
    fanoutFirst ? "" : `process.on("SIGTERM", fanout)`,
    setup,
    `setInterval(() => {}, 1000)`,
    `process.stdout.write("READY\\n")`,
  ].join("\n")
  const script = join(dir, "host.ts")
  writeFileSync(script, source)
  return Bun.spawn([process.execPath, script], {
    cwd: dir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

/** Read stdout until `READY`. */
async function waitReady(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let acc = ""
  try {
    while (!acc.includes("READY")) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`host printed no READY line: ${JSON.stringify(acc)}`)
      acc += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

/** Resolve with the exit code, or `null` when the process is alive after `ms`. */
async function exitWithin(p: { exited: Promise<number> }, ms: number): Promise<number | null> {
  return await Promise.race([p.exited, Bun.sleep(ms).then(() => null)])
}

describe("file-lock signal listener (fan-out protocol)", () => {
  it("is tagged as a fan-out, so it is never an owner", () => {
    expect(SIGNAL_FANOUT as symbol).toBe(Symbol.for("minimal-agent.signal-fanout"))
    const tagged = Object.assign(() => {}, { [SIGNAL_FANOUT]: true })
    const before = signalOwnerCount("SIGUSR2")
    process.on("SIGUSR2", tagged)
    try {
      expect(signalOwnerCount("SIGUSR2")).toBe(before)
    } finally {
      process.removeListener("SIGUSR2", tagged)
    }
  })

  for (const fanoutFirst of [false, true]) {
    it(`lock listener + one plugin fan-out (fan-out ${fanoutFirst ? "first" : "last"}) + SIGTERM => exit 143, lock removed`, async () => {
      const target = join(dir, "f.txt")
      const host = spawnHost(target, "", fanoutFirst)
      await waitReady(host.stdout)
      expect(existsSync(`${target}.locked`)).toBe(true)
      host.kill("SIGTERM")
      expect(await exitWithin(host, 5000)).toBe(143)
      expect(existsSync(`${target}.locked`)).toBe(false)
    }, 15_000)
  }

  for (const how of ["exit", "SIGTERM"] as const) {
    it(`keeps a lock that a peer replaced (${how})`, async () => {
      const target = join(dir, "f.txt")
      const host = spawnHost(target, how === "exit" ? "setTimeout(() => process.exit(0), 300)" : "")
      await waitReady(host.stdout)
      const own = JSON.parse(readFileSync(`${target}.locked`, "utf-8"))
      const peer = JSON.stringify({ ...own, token: "peer" })
      writeFileSync(`${target}.locked`, peer)
      if (how === "SIGTERM") host.kill("SIGTERM")
      expect(await exitWithin(host, 5000)).toBe(how === "exit" ? 0 : 143)
      expect(readFileSync(`${target}.locked`, "utf-8")).toBe(peer)
    }, 15_000)
  }

  for (const how of ["exit", "SIGTERM"] as const) {
    it(`removes our lock in the old folder after a change of the parent link (${how})`, async () => {
      for (const name of ["a", "b"]) mkdirSync(join(dir, name))
      symlinkSync("a", join(dir, "link"))
      const target = join(dir, "link", "f.txt")
      const host = spawnHost(target, how === "exit" ? "setTimeout(() => process.exit(0), 300)" : "")
      await waitReady(host.stdout)
      expect(readdirSync(join(dir, "a"))).toEqual(["f.txt.locked"])
      unlinkSync(join(dir, "link"))
      symlinkSync("b", join(dir, "link"))
      writeFileSync(`${target}.locked`, "peer")
      if (how === "SIGTERM") host.kill("SIGTERM")
      expect(await exitWithin(host, 5000)).toBe(how === "exit" ? 0 : 143)
      expect(readdirSync(join(dir, "a"))).toEqual([])
      expect(readFileSync(join(dir, "b/f.txt.locked"), "utf-8")).toBe("peer")
    }, 15_000)
  }

  it("with an untagged owner: no exit until the owner exits", async () => {
    const target = join(dir, "f.txt")
    const owner = [
      `process.on("SIGTERM", () => {`,
      `  process.stdout.write("OWNER\\n")`,
      `  setTimeout(() => process.exit(143), 600)`,
      `})`,
    ].join("\n")
    const host = spawnHost(target, owner)
    await waitReady(host.stdout)
    host.kill("SIGTERM")
    // The fan-outs defer to the owner: the process stays alive and keeps the lock.
    expect(await exitWithin(host, 250)).toBeNull()
    expect(existsSync(`${target}.locked`)).toBe(true)
    // The owner exits. The `exit` hook removes the lock.
    expect(await exitWithin(host, 5000)).toBe(143)
    expect(existsSync(`${target}.locked`)).toBe(false)
  }, 15_000)
})

describe("a lock name that is a symlink", () => {
  const id = { sessionId: "s", tool: "Edit" }
  let file: string
  let lockPath: string
  let outside: string

  beforeEach(() => {
    mkdirSync(join(dir, "work"))
    file = join(dir, "work", "f.txt")
    lockPath = lockPathFor(file)
    outside = join(dir, "outside")
  })

  const acquireError = (): Promise<Error> =>
    acquireLock(file, id, { timeoutMs: 60, backoffMs: [10], staleAfterMs: 1 }).then(
      () => new Error("acquired"),
      (e) => e,
    )

  it("to an old record: is not read and not removed, and gives a clear error", async () => {
    const old = { ...buildHolder({ ...id, filePath: file, now: () => 0 }), host: "other" }
    writeFileSync(outside, serializeHolder(old))
    symlinkSync(outside, lockPath)
    const err = await acquireError()
    expect(err.message).toContain("cannot read the lock file")
    expect(err.message).toContain("symbolic link")
    expect(inspectLockFile(lockPath).kind).toBe("unreadable")
    expect(readLockFile(lockPath)).toBeNull()
    // The list skips a link.
    expect(listLocksUnder(dir)).toEqual([])
    expect(readlinkSync(lockPath)).toBe(outside)
    expect(readFileSync(outside, "utf-8")).toBe(serializeHolder(old))
  })

  it("to a missing file: gives a clear error, not a timeout", async () => {
    symlinkSync(outside, lockPath)
    expect((await acquireError()).message).toContain("symbolic link")
    expect(readlinkSync(lockPath)).toBe(outside)
    expect(existsSync(outside)).toBe(false)
  })

  for (const how of ["a link to a pipe", "a pipe"]) {
    it(`${how}: gives an error and does not block the process`, async () => {
      const pipe = how === "a pipe" ? lockPath : outside
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0)
      if (pipe !== lockPath) symlinkSync(pipe, lockPath)
      const script = join(dir, "acquire.ts")
      writeFileSync(
        script,
        `import { acquireLock, listLocksUnder } from ${JSON.stringify(LOCK_MODULE)}
        const opts = { timeoutMs: 200 }
        const e = await acquireLock(${JSON.stringify(file)}, ${JSON.stringify(id)}, opts).catch((e) => e)
        console.log(e.message, listLocksUnder(${JSON.stringify(dir)}).length)`,
      )
      const child = Bun.spawnSync([process.execPath, script], {
        timeout: 4_000,
        killSignal: "SIGKILL",
      })
      expect(child.stdout.toString()).toContain("cannot read the lock file")
      expect(child.stdout.toString()).toEndWith(" 0\n")
      expect(child.exitCode).toBe(0)
      expect(readdirSync(join(dir, "work"))).toEqual(["f.txt.locked"])
    }, 15_000)
  }

  it("to our own lock: is not held, and the release keeps the link", async () => {
    const handle = await acquireLock(file, id)
    renameSync(lockPath, outside)
    symlinkSync(outside, lockPath)
    expect(handle.stillHeld()).toBe(false)
    handle.release()
    expect(readlinkSync(lockPath)).toBe(outside)
    // Not recovered as a leaked lock while it is a link.
    expect((await acquireError()).message).toContain("symbolic link")
    expect(readlinkSync(lockPath)).toBe(outside)
  })

  it("to our own lock: the exit cleanup keeps the link", async () => {
    const host = spawnHost(file, "")
    await waitReady(host.stdout)
    renameSync(lockPath, outside)
    symlinkSync(outside, lockPath)
    host.kill("SIGTERM")
    expect(await exitWithin(host, 5000)).toBe(143)
    expect(readlinkSync(lockPath)).toBe(outside)
  }, 15_000)
})
