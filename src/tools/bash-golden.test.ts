/**
 * Golden files of the core Bash tool (phase 2 of the background promotion
 * design, section 9.7 of the proposal).
 *
 * Each row runs one or more Bash calls through `executeTool("Bash", ...)` and
 * compares the result with `__golden__/bash/<row>.json`. The files are the
 * parity contract for `ma-shell-plugin` (ADR 0002): the plugin Bash must give
 * the same `content`, `isError`, outcome and truncation data for each row. A
 * golden file holds the steps of its row (command, timeout, abort), so a
 * plugin test can replay it without this file.
 *
 * What a step record holds:
 * - `content`, `isError` and `aborted` of the result.
 * - `outcome`: the `ToolOutcome` that core makes from the result (`liftBuiltIn`,
 *   the lift of the tool round).
 * - `truncInfo` and `truncParts`: the truncation data that the result carries.
 * - `raw`: the pre-clamp body that the blob store gets (set only when the clamp cut).
 * - `stream`: the text that `onStdout` and `onStderr` got, joined.
 *
 * Only what is not the same on each machine is normalized, by the rules of
 * `bash-golden-normalize.ts`.
 *
 * Set `UPDATE_BASH_GOLDENS=1` to rewrite the files. Do this only for an
 * intended change of Bash, with the reason in the commit. Then run
 * `bun run biome:fix`, so the files keep the repo format.
 *
 * @module tools/bash-golden.test
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type { SyntheticTextResolver } from "../agent/synthetic-text.ts"
import { liftBuiltIn } from "../loops/tool-outcome-lift.ts"
import {
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"

import {
  digestLongTexts,
  type Json,
  normalizeRecord,
  TMP_TOKEN,
  type VolatileTotals,
} from "./bash-golden-normalize.ts"
import { executeTool, MAX_BASH_OUTPUT_BYTES, type ToolExecResult } from "./tools.ts"

const GOLDEN_DIR = join(import.meta.dirname, "__golden__", "bash")

/**
 * The first key of each golden file. The files are copied into the plugin
 * repo in phase 3, and the README of this folder does not travel with them.
 */
const CONTRACT =
  "Parity contract for ma-shell-plugin (ADR 0002). Do not update without a reason in the commit."
const UPDATE = process.env.UPDATE_BASH_GOLDENS === "1"

if (UPDATE && process.env.CI) {
  throw new Error("UPDATE_BASH_GOLDENS is on while CI is set. Refusing to rewrite goldens.")
}

/** Env of the test process while the rows run. `undefined` removes the key. */
const PINNED_ENV: Readonly<Record<string, string | undefined>> = {
  LC_ALL: "C",
  BASH_ENV: undefined,
  ENV: undefined,
}

// Text from the real text plugins, not a core fallback.
const TEXT: SyntheticTextResolver | undefined = textFixturesPresent()
  ? fixtureSyntheticTextResolver()
  : undefined

/** How a step is aborted. A golden file holds it as data. */
type AbortSpec =
  | { kind: "before-start" }
  | { kind: "on-stdout"; includes: string }
  | { kind: "after-ms"; ms: number }

/** One Bash call. `<TMP>` in the command is the temp root of the run. */
interface Step {
  command: string
  timeout?: number
  abort?: AbortSpec
  /** Normalizer rule 3: the totals of this step are not stable. */
  volatile?: Omit<VolatileTotals, "values">
  /** Leave the streamed text out of the file (its size is not stable). */
  omitStream?: boolean
}

/** One golden file. */
interface Row {
  name: string
  about: string
  steps: Step[]
}

/** 100 KiB as 512 lines of 200 bytes (the byte clamp cuts it). */
const LINES_100KIB = "i=0; while [ $i -lt 512 ]; do printf '%0199d\\n' $i; i=$((i+1)); done"

const ROWS: readonly Row[] = [
  { name: "echo-hi", about: "plain stdout", steps: [{ command: "echo hi" }] },
  { name: "stderr-only", about: "only stderr, exit 0", steps: [{ command: "echo oops >&2" }] },
  {
    name: "both-streams-order",
    about: "stdout first, then stderr, whatever the write order was",
    steps: [{ command: "echo out1; echo err1 >&2; echo out2" }],
  },
  { name: "exit-3-no-output", about: "exit code text", steps: [{ command: "exit 3" }] },
  {
    name: "exit-3-with-output",
    about: "output wins over the exit code text",
    steps: [{ command: "echo boom; echo err >&2; exit 3" }],
  },
  {
    name: "kill-9-null-exit",
    about: "the shell dies by a signal: the exit code is null",
    steps: [{ command: "kill -9 $$" }],
  },
  { name: "empty-output", about: "no output, exit 0", steps: [{ command: "true" }] },
  {
    name: "whitespace-only-output",
    about: "the joined output is trimmed, both ends",
    steps: [{ command: "printf '  \\n\\n'" }, { command: "printf '\\n\\n  padded  \\n\\n'" }],
  },
  {
    name: "utf8-split-across-chunks",
    about: "a 3-byte and a 4-byte character, each split over two or more chunks",
    steps: [
      {
        command:
          "printf '\\342\\202'; sleep 0.15; printf '\\254 \\360\\237'; sleep 0.15; printf '\\230\\200'",
      },
    ],
  },
  {
    name: "output-100kib-lines",
    about: "100 KiB in 512 lines: the byte clamp cuts it",
    steps: [{ command: LINES_100KIB }],
  },
  {
    name: "output-100kib-one-line",
    about: "100 KiB in one line: the per-line clamp cuts it",
    steps: [{ command: "head -c 102400 /dev/zero | tr '\\0' x" }],
  },
  {
    name: "printf-no-newline",
    about: "output with no trailing newline",
    steps: [{ command: "printf 'no newline'" }],
  },
  {
    name: "cd-existing",
    about: "bare cd moves the sticky cwd: no process, empty content",
    steps: [
      { command: "cd <TMP>/child" },
      { command: "pwd" },
      { command: "cd <TMP>   " },
      { command: "pwd" },
    ],
  },
  {
    name: "cd-missing",
    about: "bare cd to a missing directory: the synthetic error, the cwd stays",
    steps: [
      { command: "cd <TMP>" },
      { command: "cd <TMP>/definitely-not-here" },
      { command: "pwd" },
    ],
  },
  {
    name: "cd-quoted",
    about: "single and double quotes around a path with a space",
    steps: [
      { command: "cd <TMP>" },
      { command: "cd '<TMP>/with space'" },
      { command: "pwd" },
      { command: "cd <TMP>" },
      { command: 'cd "<TMP>/with space"' },
      { command: "pwd" },
    ],
  },
  {
    name: "cd-relative",
    about: "a relative path is resolved against the sticky cwd",
    steps: [
      { command: "cd <TMP>" },
      { command: "cd child" },
      { command: "pwd" },
      { command: "cd .." },
      { command: "pwd" },
    ],
  },
  {
    name: "cd-chained-not-intercepted",
    about: "cd with an operator runs in bash -c and does not move the sticky cwd",
    steps: [
      { command: "cd <TMP>" },
      { command: "cd <TMP>/child && cat marker.txt" },
      { command: "pwd" },
    ],
  },
  {
    name: "output-cap-512kib",
    about: "yes past the 512 KiB cap: the child is killed, the marker is at the front",
    steps: [
      {
        command: "yes",
        // Cap + the last chunk (a pipe chunk is far less than 4 MiB) + the marker.
        volatile: { minBytes: MAX_BASH_OUTPUT_BYTES + 1, maxBytes: 4 * 1024 * 1024 },
        omitStream: true,
      },
    ],
  },
  {
    name: "timeout-with-output",
    about: "the timer fires after some output",
    steps: [{ command: "echo start; sleep 30", timeout: 1000 }],
  },
  {
    name: "timeout-no-output",
    about: "the timer fires with no output",
    steps: [{ command: "sleep 30", timeout: 500 }],
  },
  {
    name: "abort-partial-output",
    about: "abort after the first line: the partial output and the marker, also on the stream",
    steps: [
      {
        command: "echo partial; sleep 30",
        abort: { kind: "on-stdout", includes: "partial" },
      },
    ],
  },
  {
    name: "abort-no-output",
    about: "abort with no output: the canned text",
    steps: [{ command: "sleep 30", abort: { kind: "after-ms", ms: 100 } }],
  },
  {
    name: "abort-before-start",
    about: "the signal is already aborted: nothing runs",
    steps: [{ command: "echo never", abort: { kind: "before-start" } }],
  },
]

function resolver(): SyntheticTextResolver {
  if (!TEXT) throw new Error("text fixtures are missing")
  return TEXT
}

/** Plain JSON of a value: no undefined keys, no class instances. */
function plain(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}

/** Run one step through the core Bash and return the raw record. */
async function runStep(step: Step, root: string): Promise<{ raw: Json; result: ToolExecResult }> {
  const command = step.command.split(TMP_TOKEN).join(root)
  const stdout: string[] = []
  const stderr: string[] = []
  const ac = new AbortController()
  const abort = step.abort
  if (abort?.kind === "before-start") ac.abort()
  const timer = abort?.kind === "after-ms" ? setTimeout(() => ac.abort(), abort.ms) : undefined
  let result: ToolExecResult
  try {
    result = await executeTool(
      "Bash",
      { command, ...(step.timeout === undefined ? {} : { timeout: step.timeout }) },
      {
        text: resolver(),
        ...(abort ? { signal: ac.signal } : {}),
        onStdout: (s) => {
          stdout.push(s)
          if (abort?.kind === "on-stdout" && stdout.join("").includes(abort.includes)) ac.abort()
        },
        onStderr: (s) => {
          stderr.push(s)
        },
      },
    )
  } finally {
    clearTimeout(timer)
  }
  const outcome = liftBuiltIn(result, {
    text: resolver(),
    onFallback: (reason) => {
      throw new Error(`the lift fell back (${reason}): the result has no usable clamp parts`)
    },
  })
  const raw = plain({
    input: {
      command: step.command,
      ...(step.timeout === undefined ? {} : { timeout: step.timeout }),
    },
    abort: step.abort ?? null,
    result: {
      content: result.content,
      isError: result.is_error === true,
      aborted: result._aborted === true,
      outcome,
      truncInfo: result._truncInfo ?? null,
      truncParts: result._truncParts
        ? { notice: result._truncParts.notice, facts: result._truncParts.facts }
        : null,
      raw: result._raw ?? null,
      stream: step.omitStream ? null : { stdout: stdout.join(""), stderr: stderr.join("") },
    },
  })
  return { raw, result }
}

/** Run a row and give its normalized record. */
async function runRow(row: Row, root: string): Promise<Json> {
  const steps: Json[] = []
  for (const step of row.steps) {
    const { raw, result } = await runStep(step, root)
    const info = result._truncInfo
    const volatile: VolatileTotals | undefined =
      step.volatile && info
        ? {
            ...step.volatile,
            values: [info.totalBytes, info.totalLines].filter((n): n is number => n !== undefined),
          }
        : undefined
    const normalized = normalizeRecord(raw, {
      roots: [root],
      rawContent: result.content,
      truncated: info?.truncated === true,
      ...(volatile ? { volatile } : {}),
    })
    steps.push(digestLongTexts(normalized))
  }
  return { contract: CONTRACT, row: row.name, about: row.about, steps }
}

describe.skipIf(!textFixturesPresent())("Bash golden files (parity contract)", () => {
  let root: string
  let originalCwd: string
  /** The env values that this test pins, to put them back after the rows. */
  const savedEnv = new Map<string, string | undefined>()

  beforeAll(async () => {
    // Pin what can change the bytes of a bash run on another machine.
    // LC_ALL=C: a missing locale makes bash print a setlocale warning on
    // stderr. BASH_ENV: a non-interactive bash sources it. Both would end
    // up in `content`.
    for (const [key, value] of Object.entries(PINNED_ENV)) {
      savedEnv.set(key, process.env[key])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    // realpathSync dodges the macOS /var -> /private/var symlink: `pwd` in the
    // child shows the real path.
    root = realpathSync(mkdtempSync(join(tmpdir(), "bash-golden-")))
    mkdirSync(join(root, "child"))
    writeFileSync(join(root, "child", "marker.txt"), "hello\n")
    mkdirSync(join(root, "with space"))
    // The sticky cwd is module state: keep it, to restore it after the rows.
    const cwd = await executeTool("Bash", { command: "pwd -P" }, { text: resolver() })
    originalCwd = cwd.content.trim()
    await executeTool("Bash", { command: `cd ${root}` }, { text: resolver() })
  })

  afterAll(async () => {
    // Leave the sticky cwd as it was, BEFORE the temp dir goes. A later test of
    // the same `bun test` process would fail to spawn bash in a deleted cwd.
    if (originalCwd) {
      await executeTool("Bash", { command: `cd ${originalCwd}` }, { text: resolver() })
    }
    rmSync(root, { recursive: true, force: true })
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it("golden files equal the row names", () => {
    const files = existsSync(GOLDEN_DIR)
      ? readdirSync(GOLDEN_DIR)
          .filter((f) => f.endsWith(".json"))
          .map((f) => f.slice(0, -".json".length))
          .sort()
      : []
    const names = ROWS.map((r) => r.name).sort()
    if (UPDATE) {
      // Remove the file of a deleted row.
      for (const f of files) if (!names.includes(f)) unlinkSync(join(GOLDEN_DIR, `${f}.json`))
      return
    }
    expect(files).toEqual(names)
  })

  it("row names are unique", () => {
    expect(new Set(ROWS.map((r) => r.name)).size).toBe(ROWS.length)
  })

  for (const row of ROWS) {
    it(row.name, async () => {
      const actual = await runRow(row, root)
      const path = join(GOLDEN_DIR, `${row.name}.json`)
      if (UPDATE) {
        mkdirSync(GOLDEN_DIR, { recursive: true })
        writeFileSync(path, `${JSON.stringify(actual, null, 2)}\n`)
        return
      }
      if (!existsSync(path)) {
        throw new Error(`missing golden ${path}. Run with UPDATE_BASH_GOLDENS=1.`)
      }
      // Compare the parsed values: a string is equal byte for byte, and the
      // layout of the file (the repo formatter owns it) does not matter.
      const expected = JSON.parse(readFileSync(path, "utf8")) as Json
      try {
        expect(actual).toEqual(expected)
      } catch (e) {
        throw new Error(
          `Bash golden "${row.name}" differs. If the change is intended, run: ` +
            `UPDATE_BASH_GOLDENS=1 bun test src/tools/bash-golden.test.ts\n${String(e)}`,
          { cause: e },
        )
      }
    }, 20_000)
  }
})
