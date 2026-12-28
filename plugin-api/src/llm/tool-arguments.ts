/**
 * Read the raw argument text of one tool call.
 *
 * The input of a call must be a JSON object. A model can send text that is
 * not: a cut or broken JSON text, `null`, an array, a string or a number. That
 * call must not run with `{}` in place of the text that the model sent.
 *
 * @module llm/tool-arguments
 */

/**
 * What the arguments of a call were in place of a JSON object.
 * `conflicting values`: the deltas and the stop event gave different values, and
 * nobody knows which one is correct.
 */
export type ToolInputFault =
  | "invalid JSON"
  | "null"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "conflicting values"

/** The input of a call, or what its arguments were in place of a JSON object. */
export type ToolArguments =
  | { readonly input: Record<string, unknown>; readonly fault?: undefined }
  | { readonly fault: ToolInputFault; readonly input?: undefined }

/** Check a parsed value: only a plain JSON object is an input. */
export function checkToolInput(value: unknown): ToolArguments {
  if (value === null) return { fault: "null" }
  if (Array.isArray(value)) return { fault: "array" }
  switch (typeof value) {
    case "object":
      return { input: value as Record<string, unknown> }
    case "string":
    case "number":
    case "boolean":
      return { fault: typeof value as "string" | "number" | "boolean" }
    default:
      return { fault: "invalid JSON" }
  }
}

/** Parse the argument text of a call. Blank text is `{}`: a call with no arguments. */
export function readToolArguments(raw: string): ToolArguments {
  if (raw.trim() === "") return { input: {} }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { fault: "invalid JSON" }
  }
  return checkToolInput(value)
}

// The two functions below have no recursion. The arguments of a call can be
// deeper than the call stack: `JSON.parse` reads them, but `JSON.stringify` and
// `isDeepStrictEqual` throw a RangeError, after several seconds.

/** A value as JSON has it: no `undefined`, and no number that is not finite. */
function jsonScalar(value: unknown): unknown {
  return value === undefined || (typeof value === "number" && !Number.isFinite(value))
    ? null
    : value
}

/** The keys that `JSON.stringify` writes. */
function jsonKeys(value: object): string[] {
  return Object.keys(value).filter((key) => Reflect.get(value, key) !== undefined)
}

/**
 * True when two values are the same JSON value. The key order does not count,
 * `-0` is `0`, an `undefined` property is absent, and `undefined` in a list is
 * `null`.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  const pairs: Array<readonly [unknown, unknown]> = [[a, b]]
  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    const [x, y] = [jsonScalar(pair[0]), jsonScalar(pair[1])]
    if (x === y) continue
    if (typeof x !== "object" || typeof y !== "object" || !x || !y) return false
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false
      for (let i = 0; i < x.length; i++) pairs.push([x[i], y[i]])
      continue
    }
    const keys = jsonKeys(x)
    if (keys.length !== jsonKeys(y).length) return false
    for (const key of keys) {
      if (!Object.hasOwn(y, key)) return false
      pairs.push([Reflect.get(x, key), Reflect.get(y, key)])
    }
  }
  return true
}

/**
 * The text that `JSON.stringify` gives for a JSON value, in chunks.
 *
 * @yields The next part of the text.
 */
export function* jsonChunks(root: unknown): Generator<string> {
  const stack: Array<{ readonly text: string } | { readonly value: unknown }> = [{ value: root }]
  for (let item = stack.pop(); item; item = stack.pop()) {
    if ("text" in item) {
      yield item.text
      continue
    }
    const { value } = item
    if (typeof value !== "object" || value === null) {
      yield JSON.stringify(value) ?? "null"
      continue
    }
    const list = Array.isArray(value)
    const keys = list ? [...value.keys()] : jsonKeys(value)
    yield list ? "[" : "{"
    stack.push({ text: list ? "]" : "}" })
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i] as string | number
      const name = list ? "" : `${JSON.stringify(key)}:`
      stack.push({ value: Reflect.get(value, key) }, { text: `${i > 0 ? "," : ""}${name}` })
    }
  }
}
