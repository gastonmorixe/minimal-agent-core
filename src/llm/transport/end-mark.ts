/**
 * Finds the end of a reply in the bytes of its body: `data: [DONE]` (Chat
 * Completions), an event with the type `message_stop` (Anthropic), or a
 * complete JSON body in place of a stream.
 *
 * Then the server ended the reply, also when the connection is lost after it. A
 * parser stops at the mark and cancels the body, so the transport cannot see the
 * end. The translators do not report the mark: a Chat reply with a cut tool call
 * gives `message_stop` with and without it.
 *
 * @module llm/transport/end-mark
 */

/** The longest line that can be a mark. */
const MAX_LINE_LENGTH = 4096
/** The same limit as the SSE parser. A longer JSON body is not seen as complete. */
const MAX_JSON_LENGTH = 5 * 1024 * 1024

/** True when a complete line is an end mark. A server must not make this slow with a long line. */
function isEndMark(line: string): boolean {
  if (line.length > MAX_LINE_LENGTH || !line.startsWith("data:")) return false
  const data = line.slice(5).trim()
  if (data === "[DONE]") return true
  if (!data.includes("message_stop")) return false
  try {
    // Only the type of the event itself, not of an object in it.
    return (JSON.parse(data) as { type?: unknown } | null)?.type === "message_stop"
  } catch {
    return false
  }
}

/** Reads the decoded chunks of one body. */
export class EndMarkScanner {
  private readonly decoder = new TextDecoder()
  private line = ""
  private json = ""
  private found = false

  /** Read the next chunk. The text in a binary body (Connect) is not a line of the protocol. */
  push(chunk: Uint8Array, contentType = ""): void {
    if (this.found || contentType.includes("proto")) return
    const text = this.decoder.decode(chunk, { stream: true })
    if (contentType.includes("application/json") && this.json.length < MAX_JSON_LENGTH) {
      this.json += text
    }
    const lines = (this.line + text).split("\n")
    // One character over the limit: a line that was cut here stays too long.
    this.line = (lines.pop() ?? "").slice(0, MAX_LINE_LENGTH + 1)
    this.found = lines.some(isEndMark)
  }

  /** True when the reply has its end. The last line can have no line end. */
  seen(): boolean {
    if (this.found || isEndMark(this.line)) return true
    try {
      JSON.parse(this.json)
      return true
    } catch {
      return false
    }
  }
}
