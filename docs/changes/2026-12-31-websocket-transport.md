# WebSocket transport behind `NetworkClient`

Date: 2026-12-31. Scope: core (`src/network/ws-transport.ts`,
`src/network/client.ts`, `src/llm/transport/canonical-send.ts`,
`plugin-api/src/net/types.ts`, `plugin-api/src/llm/provider-auth.ts`).

## The change

`NetworkClient` can send a request through a WebSocket. The request sets
`protocol: "ws"` and `webSocket`. The body is one text message. Each server
message comes back as one SSE frame (`data: <json>`), so an adapter reads the
reply with the parser that it uses for HTTP. The observers, net-dbg and the
stream watchdog get the frames with no more code.

Core knows no vendor format. The caller gives a `classify` function that says
for each message: `meta`, `event`, `last` or `reject`.

No request changes if it has no `protocol: "ws"` pin. A socket opens only for
such a request.

## Rules for a caller

1. Look at `networkClient.webSockets` first. It is absent with an older core,
   with `MINIMAL_AGENT_TRANSPORT=fetch`, and with the test transport. A `ws` pin
   then goes to the primary transport, so use HTTP.
2. `connectionKey` selects the socket. One socket has one open reply. A second
   request throws `ws_busy`.
3. `expectConnectionId` is for a message that needs the state of one socket. If
   that socket is gone, the request throws `ws_connection_gone` and sends
   nothing.
4. The transport never sends a request two times and has no fetch fallback. The
   caller owns the change to HTTP. Each error has a `code`
   (`WebSocketErrorCode`) and the retry tag `network_error`.
5. A refused handshake is a response, not an error. It has the real status,
   headers and body, and `transport.handshakeRefused` is true.
6. If the socket closes after the first event, the body ends with no error. The
   adapter then sees a reply with no terminal event.

## Life of a socket

| Limit | Value |
| --- | ---: |
| Handshake | 10 s |
| Idle time before a ping | 30 s |
| Wait for the pong | 2 s |
| Idle time before a close | 10 min |
| Maximum age for a new request | 55 min |
| Sockets in the pool | 32 |

An idle socket does not keep the process alive. `NetworkClient.close()` closes
all sockets.

The transport uses the `ws` module that Bun has built in, so `dependencies`
stays empty. The module does not obey `HTTPS_PROXY`. A user who needs a proxy
sets `MINIMAL_AGENT_TRANSPORT=fetch`.

## Two small changes in the canonical send

1. When the first stream request of an attempt throws, its reservation is free
   again. The next POST of the attempt (the HTTP fallback) gets the status row
   and the watchdog hooks.
2. `RunContext.fork` is true for a live fork. A fork has the session id of its
   parent, so it must not use a socket with the state of the parent.
