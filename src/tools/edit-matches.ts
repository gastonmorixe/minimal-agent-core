/** Count starts for a nonempty Edit pattern. Only replace_all consumes whole matches. */
export function countEditMatches(text: string, needle: string, replaceAll: boolean): number {
  const first = text.indexOf(needle)
  if (first === -1) return 0
  if (replaceAll) {
    let count = 1
    let offset = first
    while ((offset = text.indexOf(needle, offset + needle.length)) !== -1) count++
    return count
  }

  const second = text.indexOf(needle, first + 1)
  if (second === -1) return 1

  // Only ambiguous edits need the KMP table. Each entry gives the longest proper
  // prefix that is also a suffix of the pattern up to that position.
  const prefix = new Uint32Array(needle.length)
  let matched = 0
  for (let i = 1; i < needle.length; i++) {
    while (matched && needle[i] !== needle[matched]) matched = prefix[matched - 1] ?? 0
    if (needle[i] === needle[matched]) matched++
    prefix[i] = matched
  }

  let count = 2
  // matched already holds the suffix of the second match that can start the next one.
  for (let i = second + needle.length; i < text.length; i++) {
    while (matched && text[i] !== needle[matched]) matched = prefix[matched - 1] ?? 0
    if (text[i] === needle[matched]) matched++
    if (matched === needle.length) {
      count++
      matched = prefix[matched - 1] ?? 0
    }
  }
  return count
}

/** Most matches whose lines an Edit result keeps. Above it, a resumed view has no line numbers. */
export const EDIT_LINES_MAX_MATCHES = 100

/** The part of an Edit result that tells where the changes are. Numbers only, no file text. */
export interface EditLines {
  /**
   * Internal: the 1-based start line of each match in the old text. Absent
   * above {@link EDIT_LINES_MAX_MATCHES}. It does not reach the API.
   * @internal
   */
  _editLines?: number[]
}

/** Find the start lines of the `count` matches that an Edit replaces in `text`. */
export function editMatchLines(text: string, needle: string, count: number): EditLines {
  if (count > EDIT_LINES_MAX_MATCHES) return {}
  const lines: number[] = []
  let line = 1
  let seen = 0
  let from = 0
  while (lines.length < count) {
    const at = text.indexOf(needle, from)
    if (at === -1) return {}
    for (let i = text.indexOf("\n", seen); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) line++
    lines.push(line)
    seen = at
    from = at + needle.length
  }
  return { _editLines: lines }
}
