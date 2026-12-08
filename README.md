# node-lksctp

## System requirements

This package runs on Linux only. `package.json` declares `"os": ["linux"]`, so npm refuses to install it on macOS and Windows, where the native binding would fail to build.

Supported CPU architectures are x64 and arm64. On any other architecture, address formatting throws `unsupported arch`.

CI and `docker/Dockerfile` run Node.js 24.

Put the package in `optionalDependencies`. npm then skips it on other platforms and the install still succeeds. Load it lazily behind a `process.platform === "linux"` check or a `try`/`catch`, and fall back to a userspace SCTP implementation:

```js
let sctp;
if (process.platform === "linux") {
  try {
    sctp = require("lksctp");
  } catch {
    // native binding unavailable, fall through
  }
}
sctp ??= require("some-userspace-sctp");
```

The binding links against libsctp from [LKSCTP](https://github.com/sctp/lksctp-tools), which Debian packages as `libsctp-dev`. CI builds against 1.0.19 (Ubuntu 24.04 on `ubuntu-latest`) and `docker/Dockerfile` against 1.0.21 (Debian trixie). Other versions will probably work too.

libsctp must define `HAVE_SCTP_SENDV`, which it does when `struct sctp_prinfo` is available at compile time. Some Debian releases ship `libsctp-dev` without this macro. In that case, build libsctp yourself:

```
FROM debian:bullseye

RUN apt-get update && apt-get install -y build-essential autoconf automake libtool git

WORKDIR /root

RUN git clone https://github.com/sctp/lksctp-tools.git
WORKDIR /root/lksctp-tools
RUN git checkout v1.0.19
RUN ./bootstrap
RUN ./configure
RUN make -j $(nproc)
RUN make install
```

## Upgrading

### Upgrading from 0.x.x

- **Sockets start reading on their own, like `net.Socket`.** A socket starts reading as soon as it is connected (an
  accepted socket, as soon as it is created), even if nothing listens for `'data'`, and buffers what arrives up to
  `highWaterMark`. In 0.x such a socket did not read at all: it never noticed that the peer had shut down or
  aborted the association, and it kept the process from exiting.
- **SCTP_SENDER_DRY_EVENT is subscribed only while `senderDry()` waits.** Code that expected it as a `'notification'`
  after every write should call `senderDry()` instead. Other notifications are unchanged.
- **Socket events run in the async context the socket was created in.** An AsyncLocalStorage store active around
  `connect()` is visible in that socket's `'connect'` and `'data'` handlers; a store active around `listen()` is visible
  in `'connection'` and in the events of the sockets the server accepts. In 0.x these handlers ran with no async
  context. This comes from calling into JavaScript through `napi_make_callback`, which also fixes the "poller callback
  before microtask was run" crash on Node 26.
- **Large messages are delivered whole instead of crashing the process.** A message larger than 128 KB, or one the
  kernel delivers in parts (partial delivery), used to end the process with "missing MSG_EOR". It is now reassembled and
  delivered as one message, up to `maxMessageSize` (16 MiB by default).
- **`status()` reports `SCTP_STATUS` as it is.** It read the kernel's answer as `struct sctp_info`, a different
  structure. The first fields lie in the same places in both, so `state`, `rwnd`, `unackdata`, `penddata`, the stream
  counts and `fragmentationPoint` were right and keep their names. The rest never held what their names said:
  `tag` and `incomingQueue` were the association id, and `outgoingQueue`, `overallError`, `maxBurst`, `maxSeg` and
  `peer` were bytes of the primary path's address. They are gone, and the primary path is now reported as `primary`
  (address, port, state, cwnd, srtt, rto, mtu). Where the information those names meant is:
  - the peer's receiver window (`peer.rwnd`): `rwnd` — `SCTP_STATUS` reports the peer's window, not this end's;
  - the maximum segment (`maxSeg`): `fragmentationPoint` is the size the kernel fragments at; the `SCTP_MAXSEG` socket
    option itself is not read by this module;
  - the burst limit (`maxBurst`): the `SCTP_MAX_BURST` socket option, not read by this module;
  - the verification tags, the queue lengths, the error count and the peer's capabilities (`tag`, `incomingQueue`,
    `outgoingQueue`, `overallError`, `peer`): only through `sock_diag`, e.g. `ss --sctp -i`, not through a socket
    option, and not by this module.
- **Numeric options are checked.** `MIS`, `OS`, `sack`, `highWaterMark` and the `sid`/`ppid` of a written message must
  be integers that fit their fields. A value that used to be truncated without a word (`MIS: 70000` became 4464) or to
  fail later (`OS: "5"`) now throws from `connect()` / `listen()`, or fails the write.
- **`end()` closes the writing side only, and `'close'` comes when the association is over.** In 0.x `end()` shut
  both sides: the kernel acknowledged the data the peer still sent and dropped it, and `'close'` came as soon as the
  SHUTDOWN went out. Now the socket reads on, as a `net.Socket` does after `end()`, and `'end'` and `'close'` follow
  the end of the shutdown; with a peer that no longer answers, that is when the kernel gives up on it (the
  association's retransmission limit, see `timers`). Code that waited for `'close'` after `end()` waits that long;
  `destroy()` still ends a socket at once.
- **`destroy()` shuts the association down, as `net.Socket`'s closes; `resetAndDestroy()` aborts it.** In 0.x
  `destroy()` sent an ABORT whenever `end()` had not been called: the peer got `ECONNRESET`, also when it had begun
  the shutdown itself, and the data the kernel still held for it was lost. Now it is a plain `close()`, and the kernel
  aborts only if data the peer sent is left unread, as TCP resets. Code that relied on `destroy()` to abort calls
  `resetAndDestroy()`, as with `net.Socket`.

### Upgrading from 0.3 and earlier

- **A failed `listen()` emits `'error'` instead of throwing, like `net.Server`.** When the bind fails (the address is
  not on the host yet, the port is in use), `listen()` used to throw if the server had no `'error'` listener, so
  `try { server.listen(...) } catch { retry }` worked. Now `listen()` returns normally and the error is emitted on the
  next microtask; a server with no `'error'` listener crashes the process, as a `net.Server` does. Add an `'error'`
  listener to every server and retry from there.

## Documentation

The API follows the Node.js [Net] API. The differences are listed below.

### ~~new lksctp.Socket()~~

The Socket constructor is not available. Use `lksctp.createServer()` or `lksctp.connect()`.

### lksctp.createServer([options][, connectionListener]) -> `server`

- options [Object] optional; omitted, `undefined` and `null` all give the defaults
- connectionListener [Function] optional, registered as a listener for the "connection" event

`server` is an [EventEmitter](https://nodejs.org/api/events.html), like a [Net] server, so `off()`, `emit()`, `listenerCount()` and `events.once(server, "listening")` all work on it.

options:

- ~~allowHalfOpen~~
- highWaterMark [number] (see Node's [Net])
- ~~keepAlive~~
- ~~keepAliveInitialDelay~~
- noDelay [boolean] optional flag to disable Nagle's algorithm
- ~~pauseOnConnect~~
- MIS [number] maximum number of input streams
- OS [number] number of output streams
- sack [Object] optional, socket option SCTP_DELAYED_SACK as defined in [RFC](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.19), set on the listening socket and inherited by every accepted association
  - delay [number] `sack_delay` of socket option
  - freq [number] `sack_freq` of socket option
- timers [Object] optional SCTP protocol parameters ([RFC 9260 §16](https://datatracker.ietf.org/doc/html/rfc9260#section-16)), named after the host's `net.sctp.*` sysctls they override. Set on the listening socket, they apply to every association it accepts. Each value is a positive integer; leave a key out to keep the kernel's value. Times are in ms, up to 2147483647; counts are up to 65535.
  - rto_initial, rto_min, rto_max [number] the retransmission timeout: its initial value and its bounds. `rto_max` also limits the backoff between INIT retransmissions, up to 65535 ms
  - hb_interval [number] the heartbeat interval; heartbeats are turned on
  - path_max_retrans [number] retransmissions before a path of the peer is considered unreachable
  - association_max_retrans [number] retransmissions before the association is aborted
  - max_init_retransmits [number] INIT retransmissions before connecting fails
- rcvbuf [number] optional receive buffer size in bytes (SO_RCVBUF), instead of `net.core.rmem_default`. The kernel caps it at `net.core.rmem_max`
- sndbuf [number] optional send buffer size in bytes (SO_SNDBUF), instead of `net.core.wmem_default`. The kernel caps it at `net.core.wmem_max`. A message must fit in the send buffer whole: writing a larger one fails with `EMSGSIZE`
- maxMessageSize [number] optional, default 16 MiB: the largest message accepted from the peer. A larger one aborts the association, and the socket emits `'error'` with `EMSGSIZE`. This keeps a peer from making the socket buffer a message without end
- reusePort [boolean] optional, sets SO_REUSEPORT before the bind, like [Net]'s `listen()` option. When a server and a client both set it, the client can use the server's port as its own local port. X2 needs this ([TS 36.422](https://www.3gpp.org/DynaReport/36422.htm) §7): an eNB dials its neighbour from the port it listens on. If two such ends dial each other at the same time, the kernel makes one association of the two attempts ([RFC 9260 §5.2.1](https://datatracker.ietf.org/doc/html/rfc9260#section-5.2.1)). Dialling a peer that already has an association with this address and port fails with `EADDRNOTAVAIL`
- typeOfService [number] optional IP TOS byte (0–255, the DSCP in its upper six bits) for every packet the server's associations send, the handshake included. Linux has not always copied it from the listening socket to the accepted ones (7.0 does), so the server sets it on each before `'connection'`; if that fails, the association is aborted and the server emits `'drop'`
- auth [Object] optional chunk authentication ([RFC 4895](https://datatracker.ietf.org/doc/html/rfc4895)) for every accepted association, with the fields `connect()` takes. With `required` (the default), an association whose peer does not authenticate is aborted before `'connection'`, and the server emits `'drop'`

### `server`.listen(options[, callback]) -> `server`

### `server`.listen(port[, host][, backlog][, callback]) -> `server`

- options [Object]
- callback [Function] optional, registered as a one-shot "listening" listener

Both the options form and the positional form of [Net] work. The positional arguments are shorthand for the matching options below.

As in [Net], `callback` is a one-shot listener for the "listening" event. It runs asynchronously, after `listen()` returns, and never receives an error. If the bind fails, the server emits "error" and the callback does not run.

An optional argument that is absent, `undefined` or `null` means the same thing in all three cases. `listen(port, undefined)` and `listen(port, null)` bind exactly like `listen(port)`, `listen(options, undefined)` behaves like `listen(options)`, and `{ host: null }` binds every local address. [Net] treats missing arguments the same way, and callers that forward an optional value, such as `listen(port, opts.host)` or `listen(options, opts.callback)`, depend on it. An argument that is neither a host string nor a backlog number is still an error, and so is anything other than a callback after the options object.

With no `host` and no `localAddresses`, the socket binds `0.0.0.0` (every local IPv4 address), as [Net] does with no host. There is no dual-stack default because there is no IPv6 support: the socket is `AF_INET`, and an IPv6 `host` or `localAddresses` entry is refused.

`host` must be an IP address, since there is no DNS resolution. `port` is required and follows [Net]'s rule: a number or a numeric string, an integer between 0 and 65535. `0` asks the kernel for an ephemeral port. A missing port (`listen()`), a `null` port and an out-of-range port are all refused. Unlike `host`, a `null` port does not count as absent.

options:

- backlog [number] number of connections the kernel will accept for us
- ~~exclusive~~
- host [string] optional local IP address to bind to
- localAddresses [string[]] optional list of local addresses to bind to (not allowed together with host)
- ~~ipv6Only~~
- ~~path~~
- port [number] local port to bind to, required (`0` for an ephemeral one)
- reusePort [boolean] optional SO_REUSEPORT, the same as `createServer()`'s option of that name (use either)
- ~~readableAll~~
- ~~signal~~
- ~~writableAll~~

### `server`.address() -> { family: "IPv4", address: string, port: number } | null

Locally bound primary address, or `null` while the server is not listening, as in [Net].

### `server`.getLocalAddresses() -> { family: "IPv4", address: string, port: number } []

Returns the locally bound addresses. Unlike `address()`, it throws while the server is not bound. It is not a [Net] method, so there is no `null` convention to follow.

### `server`.close([callback]) -> `server`

- callback [Function] optional, registered as a one-shot "close" listener

As in [Net], it does not throw when the server was not listening. A `callback` passed to such a call receives `Error("server is not running")`. "close" is emitted in both cases.

### Field `server`.listening [boolean]

True between a successful `listen()` and `close()`, as in [Net].

### lksctp.connect(options[, connectListener]) -> `duplex`

### lksctp.createConnection(options[, connectListener]) -> `duplex`

- options [Object]
- connectListener [Function] optional, registered as a listener for the "connect" event of `duplex`

`createConnection()` is an alias of `connect()`. Only the options form of [Net] is supported.

`host` and `localAddress` must be IPv4 addresses, since there is no DNS resolution and no IPv6 support. An IPv6 address is refused. `port` follows the same rule as in `listen()`: a number or a numeric string, an integer between 0 and 65535. As in `listen()`, an option that is absent, `undefined` or `null` counts as not given. `localPort` and `localAddress` are optional. `port` and one of `host` or `remoteAddresses` are required.

options:

- host [string] remote IP address to connect to
- remoteAddresses [string[]] remote IP addresses to connect to (not allowed together with host)
- port [number] remote port to connect to
- localPort [number] optional local port to bind to
- reusePort [boolean] optional SO_REUSEPORT. With it, `localPort` can be the port of a server that also sets `reusePort` (see `createServer()`)
- localAddress [string] optional local IP address to bind to
- localAddresses [string[]] optional list of local addresses to bind to (not allowed together with localAddress)
- highWaterMark [number] (see Node's [Net])
- noDelay [boolean] optional flag to disable Nagle's algorithm
- MIS [number] maximum number of input streams
- OS [number] number of output streams
- sack [Object] optional, socket option SCTP_DELAYED_SACK as defined in [RFC](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.19)
  - delay [number] `sack_delay` of socket option
  - freq [number] `sack_freq` of socket option
- timers [Object] optional SCTP protocol parameters, the same as for `createServer()`
- rcvbuf [number] optional receive buffer size, the same as for `createServer()`
- sndbuf [number] optional send buffer size, the same as for `createServer()`
- maxMessageSize [number] optional, default 16 MiB, the same as for `createServer()`
- typeOfService [number] optional IP TOS byte (0–255) for every packet, the handshake included
- auth [Object] optional chunk authentication ([RFC 4895](https://datatracker.ietf.org/doc/html/rfc4895)). It is turned on for this socket only (SCTP_AUTH_SUPPORTED, Linux 5.1 and later), whatever `net.sctp.auth_enable` says; on older kernels that sysctl must be 1
  - chunks [number[]] chunk types the peer must authenticate, default `[0]` (DATA). DTLS over SCTP ([RFC 6083](https://datatracker.ietf.org/doc/html/rfc6083) §4.5) needs DATA and FORWARD-TSN: `[0x00, 0xc0]`
  - hmacs [number[]] HMAC algorithms offered to the peer, in order of preference. SHA-1 (`1`) must be included; SHA-256 is `3`. Default: the kernel's list
  - required [boolean] default `true`: if the peer does not support authentication, the association is aborted and the socket emits `'error'` instead of `'connect'`

### `duplex`.write(data[, encoding][, callback])

See Node's [Stream].

- data [Buffer]
  - data.ppid [number] optional payload protocol identifier, an integer 0–4294967295 (default 0)
  - data.sid [number] optional stream number, an integer 0–65535 (default 0). It must be less than the association's number of outbound streams: the kernel rejects a higher one with `EINVAL`

If `sid` or `ppid` is not such an integer, the write fails: its callback receives the error, and the socket is
destroyed, as any stream is after a failed write.

### `duplex`.setNoDelay([noDelay])

Like Node's [Net].

### `duplex`.setTypeOfService(tos) -> `duplex`

Like Node's [Net]: sets the IP TOS byte of every packet the association sends from now on. `tos` is an integer 0–255,
the DSCP in its upper six bits. Packets already sent, including the handshake, are not affected; to mark those too,
pass `typeOfService` to `connect()` or `createServer()`.

### `duplex`.getTypeOfService() -> number

Like Node's [Net]: the socket's TOS byte. Its two lowest bits are ECN, which Linux SCTP sets itself (ECT(0)), so
compare only the upper six bits, the DSCP, with what was set.

### `duplex`.getTimers() -> Object

The SCTP protocol parameters in effect on the socket, with the same names as the `timers` option.

### `duplex`.getBufferSizes() -> { rcvbuf: number, sndbuf: number }

The receive and send buffer sizes as the kernel reports them: double the requested value (see socket(7)).

### `duplex`.setAuthKey(id, key) -> `duplex`

Adds or replaces the shared key with identifier `id` (0–65535) for chunk authentication (SCTP_AUTH_KEY,
[RFC 6458](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.20)). The key is used for sending only once it is
made active with `setActiveAuthKey()`. Key 0, empty, exists from the start.

### `duplex`.setActiveAuthKey(id) -> `duplex`

Makes key `id` the one this end signs with (SCTP_AUTH_ACTIVE_KEY).

### `duplex`.deleteAuthKey(id) -> `duplex`

Removes key `id` (SCTP_AUTH_DELETE_KEY). The active key cannot be removed (`EINVAL`).

These three methods throw on failure. In DTLS over SCTP the key comes from the TLS exporter (RFC 6083 §4.8).

### Field `duplex`.authNegotiated [boolean]

Whether chunk authentication is in use on the association, that is, both ends support it.

### `duplex`.getPeerAuthChunks() -> number[] | undefined

The chunk types the peer requires to be authenticated (SCTP_PEER_AUTH_CHUNKS), or `undefined` if the peer does not
support authentication.

### `duplex`.senderDry() -> Promise

Resolves once everything written so far has been sent and acknowledged by the peer
([RFC 6458 §6.1.9](https://datatracker.ietf.org/doc/html/rfc6458#section-6.1.9), SCTP_SENDER_DRY_EVENT). DTLS over SCTP
waits for this before a ChangeCipherSpec (RFC 6083 §4.7). Rejects if the socket is destroyed first.

The kernel signals it with a notification that arrives together with the received data, so a socket that is not
reading learns it late: one the user paused, or one whose buffer is full (`highWaterMark`) and is not being read.

### `duplex`.status()

Returns the association's status from the `SCTP_STATUS` socket option ([RFC 6458 §8.2.1](https://datatracker.ietf.org/doc/html/rfc6458#section-8.2.1)), with the values the kernel puts in `struct sctp_status`. Throws after `destroy()`.

- state [number] the association's state (`sstat_state`), as the kernel's `enum sctp_sstat_state` numbers it: `1` CLOSED, `2` COOKIE_WAIT, `3` COOKIE_ECHOED, `4` ESTABLISHED, `5` SHUTDOWN_PENDING, `6` SHUTDOWN_SENT, `7` SHUTDOWN_RECEIVED, `8` SHUTDOWN_ACK_SENT
- rwnd [number] the **peer's** current receiver window, in bytes (`sstat_rwnd`) — how much more the peer will take
- unackdata [number] DATA chunks sent and not yet acknowledged by the peer (`sstat_unackdata`)
- penddata [number] DATA chunks received and not yet passed to the application, waiting for a gap below them to be filled (`sstat_penddata`)
- numberOfIncomingStreams [number], numberOfOutgoingStreams [number] the streams negotiated in each direction (`sstat_instrms`, `sstat_outstrms`)
- fragmentationPoint [number] the largest piece a message is cut into before it is sent, in bytes (`sstat_fragmentation_point`)
- primary [Object] the primary path (`sstat_primary`):
  - address [string], port [number] the peer's address on this path, and its port
  - state [number] the path's state (`spinfo_state`): `0` INACTIVE, `1` PF (potentially failed), `2` ACTIVE, `3` UNCONFIRMED
  - cwnd [number] the congestion window on this path, in bytes
  - srtt [number] the smoothed round-trip time, **in the kernel's jiffies**: the kernel copies it without converting, so it is milliseconds only on a kernel built with `CONFIG_HZ=1000` (Ubuntu's generic kernel is); with `CONFIG_HZ=250` it is a quarter of the time in ms
  - rto [number] the retransmission timeout, in ms
  - mtu [number] the path MTU, in bytes

The fields `status()` had before 1.0 beyond these (`tag`, `incomingQueue`, `outgoingQueue`, `overallError`, `maxBurst`, `maxSeg`, `peer`) were never in `SCTP_STATUS`; see "Upgrading from 0.x.x" for where that information is.

### `duplex`.end([data[, encoding]][, callback])

Like Node's [Net]. Performs a normal SCTP shutdown, closing the writing side only ([shutdown with SHUT_WR](https://datatracker.ietf.org/doc/html/rfc6458#section-4.1.7)), as `net.Socket`'s `end()` half-closes: the socket reads on, and the data the peer still sends arrives. `'end'` and then `'close'` follow when the association is over (the kernel's SCTP_SHUTDOWN_COMP), or `'error'` and `'close'` if it is lost on the way.

### `duplex`.destroy([error])

Like Node's [Net]. Closes the socket with a plain `close()`: the kernel shuts the association down and still delivers what it holds of this side's data, as TCP sends what it holds and a FIN. If data the peer sent is left unread in the kernel, the kernel aborts the association instead, as TCP resets. When this module ends a socket on an error (a peer refused, a message it cannot send), an association still up and not shutting down is aborted.

### `duplex`.resetAndDestroy() -> `duplex`

Like Node's [Net]. Aborts the association (ABORT via [SO_LINGER](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.4) 0) and destroys the socket, also after `end()`: the peer gets `ECONNRESET`, and what either side still holds is dropped. A socket already destroyed is left as it is.

### `duplex`.address() -> { address: string, family: "IPv4", port: number }

Locally bound primary address, as in [Net]. The values match `localAddress`, `localFamily` and `localPort`.

### Field `duplex`.connecting [boolean]

True until the association is established, as in [Net].

### Field `duplex`.pending [boolean]

Same value as `connecting`.

### Field `duplex`.readyState [string]

`"opening"` until the association is established, then `"open"`.

### Field `duplex`.localFamily [string]

Local family, "IPv4"

### Field `duplex`.localPort [number]

Locally bound port

### Field `duplex`.localAddress [string]

Current local primary address (may change at runtime)

### Field `duplex`.localAddresses [string[]]

Currently bound local addresses (may change at runtime, including the primary address in `localAddress`)

### Field `duplex`.remoteFamily [string]

Remote family, "IPv4"

### Field `duplex`.remotePort [number]

Remote port

### Field `duplex`.remoteAddress [string]

Current remote primary address (may change at runtime)

### Field `duplex`.remoteAddresses [string[]]

Current remote addresses (may change at runtime, including the primary address in `remoteAddress`)

### Field `duplex`.peerInfoByAddress [{ [address]: info }]

- info: peer address information based on [RFC](https://datatracker.ietf.org/doc/html/rfc6458#section-8.2.2), or undefined if unavailable

### Event `server` - "connection"

- socket [`duplex`] the accepted association

Raised for every accepted association.

### Event `server` - "listening"

Raised once the socket is bound. As in [Net], it is emitted asynchronously (on the next microtask), so a listener attached after the synchronous `listen()` call still receives it. If the server is closed before that microtask runs, the event is dropped, also as in [Net].

### Event `server` - "error"

Raised when the socket cannot be created or bound, or when `accept()` fails. The socket is closed first. As in [Net], the event is emitted asynchronously (on the next microtask), so a failed bind does not throw out of `listen()`, and a handler attached after the call still receives it. That includes `events.once(server, "listening")`, which rejects. Arguments that are invalid on their own, such as a bad port or an IPv6 host, still throw from `listen()`, as in [Net].

### Event `server` - "drop"

- info [Object] `{ remoteAddress, remotePort, remoteFamily, reason }`

Emitted when the server aborts an accepted association instead of emitting `'connection'`, like net.Server's "drop":
when `auth` is required and the peer does not authenticate, or when the kernel refuses `typeOfService` on it. `reason`
says which.

### Event `server` - "close"

Raised after `close()` has released the socket.

### Event `duplex` - "connect"

Raised on a duplex from `connect()` once the association is established. Duplexes from the server's "connection" event are already connected and never raise it.

### Event `duplex` - "data"

- data [Buffer]
  - data.ppid [number] received payload protocol identifier
  - data.sid [number] received stream ID

### Event `duplex` - "address-change"

Raised when a local or remote address changes. Read the new values from the `duplex`.local\* and `duplex`.remote\* fields.

### Event `duplex` - "notification"

Raised when a [Notification](https://datatracker.ietf.org/doc/html/rfc6458#section-6) arrives. The event argument contains the raw, parsed and interpreted notification data.

### Event `duplex` - "peer-info-update"

Raised after `duplex`.peerInfoByAddress is refreshed. The contents have not necessarily changed.

[Net]: https://nodejs.org/api/net.html
[Stream]: https://nodejs.org/api/stream.html
