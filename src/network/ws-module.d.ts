/**
 * Types for the part of the `ws` module that `ws-transport.ts` uses.
 *
 * Bun has this module built in, so core has no `ws` package and no
 * `@types/ws`. `ws-transport.ts` names this file with a `reference path`,
 * because hosts and plugins compile the core source with their own `include`.
 */
declare module "ws" {
  /** Response headers in the node form. */
  type IncomingHeaders = Record<string, string | string[] | undefined>

  /** The HTTP response of the handshake: the 101, or the refusal. */
  export interface HandshakeResponse {
    readonly statusCode?: number
    readonly headers: IncomingHeaders
    on(event: "data", listener: (chunk: Uint8Array) => void): this
    on(event: "end" | "close" | "error", listener: () => void): this
    destroy(): void
  }

  /** The WebSocket client. */
  export default class WebSocket {
    static readonly OPEN: 1
    constructor(url: string, options?: { headers?: Record<string, string> })
    readonly readyState: number
    /** The TCP or TLS socket. Not a public API of `ws`, so it is optional here. */
    readonly _socket?: { ref?(): void; unref?(): void }
    on(event: "open" | "pong", listener: () => void): this
    on(event: "upgrade", listener: (response: HandshakeResponse) => void): this
    on(
      event: "unexpected-response",
      listener: (request: unknown, response: HandshakeResponse) => void,
    ): this
    on(event: "message", listener: (data: { toString(): string }) => void): this
    on(event: "error", listener: (error: Error) => void): this
    on(event: "close", listener: (code: number, reason: { toString(): string }) => void): this
    send(data: string): void
    ping(): void
    close(code?: number, reason?: string): void
    terminate(): void
  }
}
