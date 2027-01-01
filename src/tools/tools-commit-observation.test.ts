import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { lockPathFor } from "../infra/file-lock.ts"
import { defaultMediaLimits } from "../media/default-limits.ts"
import { FileTrackingStore } from "../session/file-tracking-store.ts"

import { executeTool } from "./tools.ts"

const original = "target\noriginal\n"
const peer = "target\nindependent change\n"
const replacement = "target\nagent\n"
const edit = { old_string: "target", new_string: "edited" }

function fixture(initial: string | Uint8Array = original) {
  const tmp = join(import.meta.dir, "../../tmp")
  mkdirSync(tmp, { recursive: true })
  const dir = mkdtempSync(join(tmp, "commit-observation-"))
  const file = join(dir, "document")
  writeFileSync(file, initial)
  const store = new FileTrackingStore({ dir, sid: crypto.randomUUID() })
  const opts = { fileTrackingStore: store }
  const disk = () => readFileSync(file, "utf8")
  const change = () => writeFileSync(file, peer)

  async function read() {
    const result = await executeTool("Read", { file_path: file }, opts)
    expect(result.is_error).toBeFalsy()
    expect(result.content).toContain("original")
    expect(store.status(file)).toBe("present")
  }

  async function expectNoAuthorization() {
    const retry = await executeTool("Edit", { file_path: file, ...edit }, opts)
    expect({ disk: disk(), error: retry.is_error }).toEqual({ disk: peer, error: true })
    expect(store.status(file)).not.toBe("present")
  }

  return {
    file,
    opts,
    disk,
    change,
    read,
    expectNoAuthorization,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function onRender(key: string, change: () => void): SyntheticTextResolver {
  return {
    resolve(kind) {
      if (kind === key) change()
      return kind
    },
  }
}

describe("executeTool file observations", () => {
  it("Edit refuses a change during success rendering even with a unique match", async () => {
    using f = fixture()
    await f.read()
    const text = onRender("tool_text.Edit.edited", f.change)
    const result = await executeTool("Edit", { file_path: f.file, ...edit }, { ...f.opts, text })
    expect({ disk: f.disk(), error: result.is_error }).toEqual({ disk: peer, error: true })
    expect(result.content).not.toBe("tool_text.Edit.edited")
    expect(result._displayPatch).toBeUndefined()
    await f.expectNoAuthorization()
  })

  for (const code of ["ENOENT", "EINVAL"]) {
    it(`tracked Edit reports no Edit reason when the success resolver throws ${code}`, async () => {
      using f = fixture()
      await f.read()
      const store = f.opts.fileTrackingStore
      const before = snapshot(f.file)
      const records = readFileSync(store.path)
      let rendered = false
      const text = onRender("tool_text.Edit.edited", () => {
        rendered = true
        throw Object.assign(new Error("Success resolver failed"), { code })
      })
      const result = await executeTool("Edit", { file_path: f.file, ...edit }, { ...f.opts, text })
      expect(rendered).toBe(true)
      expect(result.is_error).toBe(true)
      expect(result.reason).toBeUndefined()
      expect(result._displayPatch).toBeUndefined()
      expect(snapshot(f.file)).toEqual(before)
      expect(readFileSync(store.path)).toEqual(records)
      expect(store.status(f.file)).toBe("present")
    })
  }

  it("tracked Edit preserves read guidance when the postcommit error resolver throws", async () => {
    using f = fixture()
    await f.read()
    const commits: Buffer[] = []
    f.opts.fileTrackingStore.trackObserved = () => {
      commits.push(readFileSync(f.file))
      throw new Error("Tracking failed")
    }
    let errorRendered = false
    const text = onRender("tool_text.Edit.error", () => {
      errorRendered = true
      throw Object.assign(new Error("Error resolver failed"), { code: "ENOENT" })
    })
    // Keep the match so a retry would add a second prefix.
    const input = { file_path: f.file, old_string: "target", new_string: "edited target" }
    const result = await executeTool("Edit", input, { ...f.opts, text })
    const expected = Buffer.from("edited target\noriginal\n")
    expect(commits).toEqual([expected])
    expect(readFileSync(f.file)).toEqual(expected)
    expect(errorRendered).toBe(true)
    expect(result.is_error).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.content).toContain("File written but tracking failed")
    expect(result.content).toContain("Read the file before taking further action")
  })

  it("Write refuses a change during success rendering", async () => {
    using f = fixture()
    await f.read()
    const text = onRender("tool_text.Write.written", f.change)
    const input = { file_path: f.file, content: replacement }
    const result = await executeTool("Write", input, { ...f.opts, text })
    expect({ disk: f.disk(), error: result.is_error }).toEqual({ disk: peer, error: true })
    expect(result.content).not.toBe("tool_text.Write.written")
    expect(result._displayPatch).toBeUndefined()
    await f.expectNoAuthorization()
  })

  it("Read does not authorize bytes that replace the image during caption rendering", async () => {
    const image = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex")
    using f = fixture(image)
    const result = await executeTool(
      "Read",
      { file_path: f.file },
      {
        ...f.opts,
        media: {
          modalities: { image: true, audio: false, pdf: false, video: false },
          limits: defaultMediaLimits(),
        },
        text: onRender("tool_text.Read.image_summary", f.change),
      },
    )
    expect(f.disk()).toBe(peer)
    if (!result.is_error) {
      expect(result.blocks?.[0]).toMatchObject({ source: { data: image.toString("base64") } })
    }
    await f.expectNoAuthorization()
  })

  it("a successful Write does not authorize a later peer change", async () => {
    using f = fixture()
    await f.read()
    const result = await executeTool("Write", { file_path: f.file, content: replacement }, f.opts)
    expect(result.is_error).toBeFalsy()
    expect(f.disk()).toBe(replacement)
    f.change()
    await f.expectNoAuthorization()
  })
})

function snapshot(file: string) {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true })
  return { bytes: readFileSync(file), dev, ino, mode, size, mtimeNs, ctimeNs }
}

// Keep lock settings and the config cache local to this test process.
if (process.env.MA_COMMIT_LOCK_CASES === "1") {
  for (const name of ["Edit", "Write"] as const) {
    for (const tracked of [false, true]) {
      it(`${name} refuses a lost lock ${tracked ? "with" : "without"} tracking`, async () => {
        using f = fixture()
        if (tracked) await f.read()
        const store = f.opts.fileTrackingStore
        const before = snapshot(f.file)
        const records = readFileSync(store.path)
        const moved = `${f.file}.moved`
        const key = name === "Edit" ? "tool_text.Edit.edited" : "tool_text.Write.written"
        const text = onRender(key, () => renameSync(lockPathFor(f.file), moved))
        const input = name === "Edit" ? edit : { content: replacement }
        const result = await executeTool(
          name,
          { file_path: f.file, ...input },
          tracked ? { ...f.opts, text } : { text },
        )
        expect(existsSync(moved)).toBe(true)
        if (name === "Edit") expect(result.reason).toBe("lock_lost")
        expect({ disk: snapshot(f.file), error: result.is_error }).toEqual({
          disk: before,
          error: true,
        })
        expect(result.content).not.toBe(key)
        expect(result._displayPatch).toBeUndefined()
        expect(readFileSync(store.path)).toEqual(records)
        if (tracked) expect(store.status(f.file)).toBe("present")
      })
    }
  }
} else {
  it("Edit and Write refuse a lost lock during success rendering", () => {
    using f = fixture()
    const config = `${f.file}.jsonc`
    writeFileSync(config, JSON.stringify({ plugins: { "file-lock": { enabled: true } } }))
    const env = { ...process.env }
    delete env.MINIMAL_AGENT_FILE_LOCK_DISABLED
    const child = Bun.spawnSync(
      [process.execPath, "test", import.meta.path, "-t", "refuses a lost lock"],
      { env: { ...env, MINIMAL_AGENT_CONFIG: config, MA_COMMIT_LOCK_CASES: "1" } },
    )
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  })
}
