// Plugins and hosts compile this file with their own `include`, and an ambient
// module has no import form. So the reference is necessary.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./ws-module.d.ts" />
/**
 * WebSocket transport: one JSON message out, many JSON messages back.
 *
 * The transport knows no vendor format. The caller classifies each server
 * message (`WebSocketRequestOptions.classify`), and the transport gives each
 * message to the response body as one SSE frame (`data: <json>`). Thus an SSE
 * parser reads a WebSocket reply and an HTTP reply with the same code.
 *
 * The pool has one socket for each `connectionKey`, and one reply at a time on
 * a socket. The caller owns the change to HTTP: this transport never sends a
 * request two times.
 *
 * It uses the `ws` module of Bun, not the native `WebSocket`. Only `ws` gives
 * the status, the headers and the body of a refused handshake. Neither one
 * obeys `HTTPS_PROXY`. The h2 transport also connects directly.
 *
 * @module network/ws-transport
 */

import { randomUUID } from "node:crypto"

import WebSocket, { type HandshakeResponse } from "ws"

import { TRANSIENT_NETWORK_STREAM_ERROR_TYPE } from "./transient-error.ts"
import {
  type NetworkRequest,
  NetworkResponse,
  type NetworkTransport,
  type NetworkTransportInfo,
  type WebSocketErrorCode,
  type WebSocketPool,
  type WebSocketRequestOptions,
} from "./types.ts"

/** Options of {@link WebSocketTransport}. The defaults are for production. */
export interface WebSocketTransportOptions {
  /** Time limit of the handshake, with the body of a refusal. */
  connectTimeoutMs?: number
  /** Close a socket that is idle for this time. */
  idleCloseMs?: number
  /** Do not use a socket of this age again. The OpenAI limit is 60 minutes. */
  maxAgeMs?: number
  /** After this idle time, send a ping before the next request. */
  pingAfterIdleMs?: number
  /** Time limit of the pong. */
  pongTimeoutMs?: number
  /** Maximum number of sockets in the pool. */
  maxSockets?: number
  /** Clock in milliseconds, for the age and the idle time. */
  now?: () => number
}

/** Maximum size of the body that we keep from a refused handshake. */
const MAX_REFUSAL_BYTES = 64 * 1024

/** Time that the server has to answer a close frame. Then we cut the socket. */
const CLOSE_GRACE_MS = 2_000

/** Headers of the 101 that say nothing about the reply. */
const HANDSHAKE_ONLY_HEADERS = [
  "connection",
  "upgrade",
  "content-length",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
]

/** One request that uses a connection. The connection calls it on each event. */
interface Exchange {
  /** The socket is open, or the pong came. */
  ready(): void
  message(text: string): void
  /** The server refused the handshake. */
  refused(response: HandshakeResponse): void
  /** The socket is gone. */
  lost(detail: string, cause?: unknown): void
}

interface Connection {
  readonly id: string
  readonly key: string
  readonly socket: WebSocket
  readonly openedAt: number
  /** Set while a request uses the connection. */
  exchange?: Exchange
  /** Headers of the 101. */
  headers: Headers
  idleSince: number
  cancelIdleClose?: () => void
}

/** WebSocket transport with a pool of reusable sockets. */
export class WebSocketTransport implements NetworkTransport, WebSocketPool {
  readonly id = "ws"
  private readonly connections = new Map<string, Connection>()
  /** Sockets that are not in the pool and wait for the answer to a close frame. */
  private readonly closing = new Set<Connection>()
  private readonly options: Required<WebSocketTransportOptions>

  constructor(options: WebSocketTransportOptions = {}) {
    this.options = {
      connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
      idleCloseMs: options.idleCloseMs ?? 600_000,
      maxAgeMs: options.maxAgeMs ?? 3_300_000,
      pingAfterIdleMs: options.pingAfterIdleMs ?? 30_000,
      pongTimeoutMs: options.pongTimeoutMs ?? 2_000,
      maxSockets: options.maxSockets ?? 32,
      now: options.now ?? Date.now,
    }
  }

  async request(req: NetworkRequest): Promise<NetworkResponse> {
    const { webSocket, body } = req
    if (!webSocket) throw new Error("a ws request must have `webSocket` options")
    if (typeof body !== "string") throw new Error("a ws request must have a text body")
    let signal = req.signal
    if (req.timeoutMs) {
      const limit = AbortSignal.timeout(req.timeoutMs)
      signal = signal ? AbortSignal.any([signal, limit]) : limit
    }
    signal?.throwIfAborted()

    const { connectionKey, expectConnectionId } = webSocket
    const existing = this.usable(connectionKey)
    if (existing?.exchange) throw wsError("ws_busy", "the socket has an open request")
    if (expectConnectionId !== undefined && existing?.id !== expectConnectionId) {
      throw wsError("ws_connection_gone", "the expected socket is not open")
    }
    if (!existing) this.makeRoom()
    const connection = existing ?? this.connect(connectionKey, req)
    // No `await` before this line, so a second request always sees the exchange.
    return this.exchange(connection, existing !== undefined, { req, webSocket, body, signal })
  }

  status(connectionKey: string): { connectionId: string; busy: boolean } | undefined {
    const connection = this.usable(connectionKey)
    if (!connection) return undefined
    return { connectionId: connection.id, busy: connection.exchange !== undefined }
  }

  /**
   * Close the socket of `connectionKey`, or all sockets with no key. The body
   * of an open reply ends with no error, as when the server closes the socket.
   *
   * With no key, the host stops. Then we cut each socket, because a close frame
   * with no answer keeps the process alive, also after `unref`. A host must make
   * this call before it exits: `unref` uses a field of `ws` that is not public.
   */
  close(connectionKey?: string): void {
    const connection = connectionKey === undefined ? undefined : this.connections.get(connectionKey)
    const targets = connectionKey === undefined ? [...this.connections.values()] : [connection]
    for (const target of targets) {
      if (!target) continue
      const { exchange } = target
      if (exchange || connectionKey === undefined) this.cut(target)
      else this.retire(target)
      exchange?.lost("the host closed the socket")
    }
    if (connectionKey === undefined) for (const connection of this.closing) this.cut(connection)
  }

  /** Send one message on `connection` and read the reply. */
  private exchange(
    connection: Connection,
    reused: boolean,
    input: {
      req: NetworkRequest
      webSocket: WebSocketRequestOptions
      body: string
      signal: AbortSignal | undefined
    },
  ): Promise<NetworkResponse> {
    const { req, webSocket, signal } = input
    const { socket } = connection
    const { promise, resolve, reject } = Promise.withResolvers<NetworkResponse>()
    const transport: NetworkTransportInfo = {
      id: this.id,
      protocol: "ws",
      origin: new URL(req.url).origin,
      reused,
      fallbackUsed: false,
    }
    const connected: NetworkTransportInfo = { ...transport, connectionId: connection.id }
    /** The code of an error, if the socket is lost in the present phase. */
    let lostCode: WebSocketErrorCode = reused ? "ws_connection_gone" : "ws_connect_failed"
    let sent = false
    /** The `meta` frames that came before the first event. */
    const kept: Uint8Array[] = []
    /** Set when the response started. */
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    let cancelDeadline = (): void => {}
    /** Set after a refusal: give the response with the body that came. */
    let finishRefusal: (() => void) | undefined

    /** End the exchange. Only the first call gives `true`. */
    const settle = (): boolean => {
      if (connection.exchange !== exchange) return false
      connection.exchange = undefined
      cancelDeadline()
      signal?.removeEventListener("abort", onAbort)
      return true
    }
    const fail = (error: unknown): void => {
      if (!settle()) return
      this.cut(connection)
      if (body) body.error(error)
      else reject(error)
    }
    const onAbort = (): void => fail(signal?.reason)

    /** Start the response at the first event. */
    const start = (): ReadableStreamDefaultController<Uint8Array> => {
      if (body) return body
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          body = controller
        },
        cancel: () => {
          if (settle()) this.cut(connection)
        },
      })
      // The headers of an old handshake have old quota data.
      const headers = reused ? new Headers() : new Headers(connection.headers)
      for (const name of HANDSHAKE_ONLY_HEADERS) headers.delete(name)
      headers.set("content-type", "text/event-stream")
      resolve(new NetworkResponse({ status: 200, headers, body: stream, transport: connected }))
      for (const frame of kept) body!.enqueue(frame)
      return body!
    }

    const exchange: Exchange = {
      ready: () => {
        if (sent) return
        sent = true
        cancelDeadline()
        lostCode = "ws_closed_before_event"
        try {
          socket.send(input.body)
        } catch (error) {
          fail(wsError(lostCode, "the message was not sent", error))
        }
      },

      message: (text) => {
        if (!sent) {
          // The message is from an old reply, and more can come after our send.
          fail(wsError(lostCode, "a message of an old reply came"))
          return
        }
        try {
          const verdict = webSocket.classify(text)
          if (verdict.kind === "meta" && !body) {
            kept.push(sseFrame(text))
            return
          }
          if (verdict.kind === "reject" && !body) {
            if (!settle()) return
            this.retire(connection)
            // The message is the complete answer.
            connected.endIsSure = true
            const headers = new Headers(verdict.headers)
            headers.set("content-type", "application/json")
            const { status } = verdict
            resolve(
              new NetworkResponse({ status, headers, body: bytes(text), transport: connected }),
            )
            return
          }
          const controller = start()
          // Only the terminal message is a sure end. A close is not, with any code. A
          // late `reject` is not: the caller also uses it for a frame of a different reply.
          if (verdict.kind === "last") connected.endIsSure = true
          controller.enqueue(sseFrame(text))
          if (verdict.kind !== "last" && verdict.kind !== "reject") return
          if (!settle()) return
          if (verdict.kind === "last" && verdict.keep) this.release(connection)
          else this.retire(connection)
          controller.close()
        } catch (error) {
          fail(error)
        }
      },

      refused: (response) => {
        const status = response.statusCode ?? 0
        if (status >= 200 && status < 300) {
          // A caller must not read this as a good reply.
          response.destroy()
          fail(wsError("ws_connect_failed", `the server answered ${status} and not 101`))
          return
        }
        const chunks: Uint8Array[] = []
        let size = 0
        const finish = (): void => {
          if (!settle()) return
          response.destroy()
          this.cut(connection)
          resolve(
            new NetworkResponse({
              status,
              headers: toHeaders(response.headers),
              body: bytes(Buffer.concat(chunks).subarray(0, MAX_REFUSAL_BYTES)),
              transport: { ...transport, handshakeRefused: true },
            }),
          )
        }
        finishRefusal = finish
        cancelDeadline()
        cancelDeadline = after(this.options.connectTimeoutMs, finish)
        response.on("data", (chunk) => {
          chunks.push(chunk)
          size += chunk.byteLength
          if (size >= MAX_REFUSAL_BYTES) finish()
        })
        response.on("end", finish)
        response.on("close", finish)
        response.on("error", finish)
      },

      lost: (detail, cause) => {
        // The status of a refusal is more important than the loss of its body.
        if (finishRefusal) return finishRefusal()
        if (!settle()) return
        // After the first event, end the body with no error. The stream parser
        // then sees a reply with no terminal event and keeps what is complete.
        // A body error makes core send again, and the text shows two times.
        if (body) body.close()
        else reject(wsError(lostCode, detail, cause))
      },
    }

    connection.exchange = exchange
    signal?.addEventListener("abort", onAbort, { once: true })
    if (!reused) {
      cancelDeadline = after(this.options.connectTimeoutMs, () =>
        fail(wsError("ws_connect_timeout", "the handshake did not end in the time limit")),
      )
      return promise
    }
    connection.cancelIdleClose?.()
    socket._socket?.ref?.()
    if (this.options.now() - connection.idleSince <= this.options.pingAfterIdleMs) {
      exchange.ready()
      return promise
    }
    // A socket can be dead after a laptop sleep, with no event. A ping finds it.
    cancelDeadline = after(this.options.pongTimeoutMs, () =>
      fail(wsError("ws_connection_gone", "the server did not answer a ping")),
    )
    socket.ping()
    return promise
  }

  /** Open a socket for `key` and put it in the pool. */
  private connect(key: string, req: NetworkRequest): Connection {
    let socket: WebSocket
    try {
      socket = new WebSocket(req.url.replace(/^http/i, "ws"), { headers: req.headers ?? {} })
    } catch (error) {
      throw wsError("ws_connect_failed", "the socket could not be made", error)
    }
    const now = this.options.now()
    const connection: Connection = {
      id: randomUUID(),
      key,
      socket,
      openedAt: now,
      idleSince: now,
      headers: new Headers(),
    }
    const lost = (detail: string, cause?: unknown): void => {
      this.cut(connection)
      connection.exchange?.lost(detail, cause)
    }
    socket.on("upgrade", (response) => {
      connection.headers = toHeaders(response.headers)
    })
    socket.on("open", () => connection.exchange?.ready())
    socket.on("pong", () => connection.exchange?.ready())
    socket.on("message", (data) => {
      // A message with no request is from an old reply. The next request must not
      // get more of them, so it needs a new socket.
      if (connection.exchange) connection.exchange.message(data.toString())
      else this.cut(connection)
    })
    socket.on("unexpected-response", (_request, response) => {
      if (connection.exchange) connection.exchange.refused(response)
      else response.destroy()
    })
    socket.on("error", (error) => lost(error.message, error))
    socket.on("close", (code, reason) => {
      // Bun gives no reason when the handshake fails.
      const text = String(reason ?? "")
      lost(`the socket closed with code ${code}${text ? ` (${text})` : ""}`)
    })
    this.connections.set(key, connection)
    return connection
  }

  /** The connection of `key`, if it is busy or if a new request can use it. */
  private usable(key: string): Connection | undefined {
    const connection = this.connections.get(key)
    if (!connection || connection.exchange) return connection
    if (connection.socket.readyState === WebSocket.OPEN && !this.isTooOld(connection)) {
      return connection
    }
    this.retire(connection)
    return undefined
  }

  private isTooOld(connection: Connection): boolean {
    return this.options.now() - connection.openedAt >= this.options.maxAgeMs
  }

  /** With a full pool, close the socket that is idle for the longest time. */
  private makeRoom(): void {
    if (this.connections.size < this.options.maxSockets) return
    let oldest: Connection | undefined
    for (const connection of this.connections.values()) {
      if (connection.exchange) continue
      if (!oldest || connection.idleSince < oldest.idleSince) oldest = connection
    }
    if (!oldest) throw wsError("ws_busy", "all sockets of the pool have an open request")
    this.retire(oldest)
  }

  /** The reply is complete: keep the socket for the next request. */
  private release(connection: Connection): void {
    if (this.isTooOld(connection)) {
      this.retire(connection)
      return
    }
    connection.idleSince = this.options.now()
    // An idle socket must not keep the process alive. `_socket` can be absent in
    // a later Bun, so a host must also call `close()` before it exits.
    connection.socket._socket?.unref?.()
    connection.cancelIdleClose = after(this.options.idleCloseMs, () => this.retire(connection))
  }

  private forget(connection: Connection): void {
    connection.cancelIdleClose?.()
    if (this.connections.get(connection.key) === connection) {
      this.connections.delete(connection.key)
    }
  }

  /** Remove the connection and close its socket with a close frame. */
  private retire(connection: Connection): void {
    this.forget(connection)
    connection.socket._socket?.unref?.()
    this.closing.add(connection)
    connection.socket.close(1000)
    after(CLOSE_GRACE_MS, () => this.cut(connection))
  }

  /** Remove the connection and cut its socket now. */
  private cut(connection: Connection): void {
    this.forget(connection)
    this.closing.delete(connection)
    connection.socket.terminate()
  }
}

/** Timeout signals that wait. The set keeps them from the garbage collector. */
const armed = new Set<AbortSignal>()

/**
 * Call `run` after `ms`. The wait does not keep the process alive.
 *
 * @returns A function that cancels the call. It is safe to call it again.
 */
function after(ms: number, run: () => void): () => void {
  const signal = AbortSignal.timeout(ms)
  const cancel = (): void => {
    armed.delete(signal)
    signal.removeEventListener("abort", onAbort)
  }
  const onAbort = (): void => {
    cancel()
    run()
  }
  armed.add(signal)
  signal.addEventListener("abort", onAbort)
  return cancel
}

function wsError(code: WebSocketErrorCode, detail: string, cause?: unknown): Error {
  const error = new Error(`WebSocket: ${detail}`, cause === undefined ? undefined : { cause })
  // With this tag, core retries an error that no caller handles.
  return Object.assign(error, { code, streamErrorType: TRANSIENT_NETWORK_STREAM_ERROR_TYPE })
}

/** One SSE frame. The parser reads lines, and JSON has no raw line break in a string. */
function sseFrame(text: string): Uint8Array {
  return new TextEncoder().encode(`data: ${text.replace(/[\r\n]/g, " ")}\n\n`)
}

function bytes(content: string | Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
  return new Blob([content]).stream()
}

function toHeaders(raw: HandshakeResponse["headers"]): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) headers.append(name, item)
    }
  }
  return headers
}
