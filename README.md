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

## Upgrading from 0.2 / 0.3

- **A failed `listen()` is an `'error'` event, no longer a throw** (0.4, as net.Server). A bind that fails — an address
  the host does not have yet, a port in use — used to throw out of `listen()` when the server had no `'error'`
  listener, so a `try { server.listen(...) } catch { retry }` caught it. Now `listen()` returns, and the error comes on
  the next microtask: a server without an `'error'` listener ends the process, like a net.Server. Listen for `'error'`
  on every server, and retry from there.
- **SCTP_SENDER_DRY_EVENT is no longer always subscribed** (0.5): it comes as `'notification'` only while
  `senderDry()` waits. Every other notification is as before.
- **A socket reads from the start, as net.Socket does** (0.5): right after `'connect'`, and an accepted one at once, it
  reads into its buffer up to `highWaterMark` whether or not anyone listens for `'data'`. Before, one nobody read from
  never learnt that the peer ended or aborted the association, and kept the process alive.
- **A socket's events run in the async context it was made in** (0.5): its poll callback is made through Node
  (napi_make_callback), as Node makes its own I/O callbacks, so an AsyncLocalStorage store set around `connect()` is
  there in the client's `'connect'` and `'data'`, and one set around `listen()` in `'connection'` and in what an accepted
  socket emits. Before, they ran in none. On Node 26 the change is also what keeps two poll events from meeting with
  the first one's microtask still queued ("poller callback before microtask was run").
- **A message larger than a receive no longer throws** (0.5): one over 128 KB, or one the receive window cannot hold
  whole (partial delivery), used to end the process with "missing MSG_EOR"; it is now given whole, up to
  `maxMessageSize` (16 MiB unless set).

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
- timers [Object] optional, set on the listening socket and taken by every accepted association — RFC 9260 §16's protocol parameters, named and measured as the kernel's own defaults (the `net.sctp.*` sysctls): `rto_initial`, `rto_min`, `rto_max`, `hb_interval` (ms, at most 2147483647), `path_max_retrans`, `association_max_retrans`, `max_init_retransmits` (counts, at most 65535). Positive integers: 0 means "leave as it is" to the socket options they set (SCTP_RTOINFO, SCTP_ASSOCINFO, SCTP_PEER_ADDR_PARAMS, SCTP_INITMSG). `rto_max` also caps the INIT's backoff, up to the 65535 ms its 16-bit field holds. `hb_interval` turns heartbeats on
- rcvbuf [number] optional SO_RCVBUF in bytes, over `net.core.rmem_default` (capped at `net.core.rmem_max`)
- sndbuf [number] optional SO_SNDBUF in bytes, over `net.core.wmem_default` (capped at `net.core.wmem_max`). The kernel takes a message only whole into the send buffer: one larger than it is refused with `EMSGSIZE`
- maxMessageSize [number] optional, default 16 MiB: the most a message from the peer may hold once its parts are put together. Past it the association is aborted and `'error'` raised with `EMSGSIZE`, so a peer cannot make the socket hold one message without end
- reusePort [boolean] optional SO_REUSEPORT before the bind, as [Net]'s `listen()` option: a listening socket and a socket that dials, both with it, share one local address and port — so an association can be dialled from the port a server listens on, as X2 asks (TS 36.422 §7: the IANA port is the source port too). Two such ends dialling each other at once get one association, the kernel's of the crossing INITs (RFC 9260 §5.2.1); dialling a pair that has its association already is refused with `EADDRNOTAVAIL`
- typeOfService [number] optional TOS byte (DSCP in its upper six bits, 0–255) for every packet: set on the listening socket before `listen()`, so the INIT ACK and COOKIE ACK carry it, and on every accepted association before `'connection'` (Linux does not pass a listener's TOS on to it; one the kernel refuses it on is aborted, and the server emits `'drop'`)
- auth [Object] optional chunk authentication ([RFC 4895](https://datatracker.ietf.org/doc/html/rfc4895)) for every accepted association — see `connect()`. With `required`, an association whose peer does not authenticate is aborted before `'connection'` and the server emits `'drop'`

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
- reusePort [boolean] optional SO_REUSEPORT on the listening socket, as `createServer()`'s option of that name (either will do)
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
- reusePort [boolean] optional SO_REUSEPORT before the bind — `localPort` may then be one a server with `reusePort` listens on (see `createServer()`)
- localAddress [string] optional local IP address to bind to
- localAddresses [string[]] optional list of local addresses to bind to (not allowed together with localAddress)
- highWaterMark [number] (see Node's [Net])
- noDelay [boolean] optional flag to disable Nagle's algorithm
- MIS [number] maximum number of input streams
- OS [number] number of output streams
- sack [Object] optional, socket option SCTP_DELAYED_SACK as defined in [RFC](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.19)
  - delay [number] `sack_delay` of socket option
  - freq [number] `sack_freq` of socket option
- timers [Object] optional protocol parameters, as `createServer()`'s
- rcvbuf [number] optional SO_RCVBUF in bytes, as `createServer()`'s
- sndbuf [number] optional SO_SNDBUF in bytes, as `createServer()`'s
- maxMessageSize [number] optional, default 16 MiB, as `createServer()`'s
- typeOfService [number] optional TOS byte for every packet, set before the INIT, so the INIT and COOKIE ECHO carry it too
- auth [Object] optional chunk authentication ([RFC 4895](https://datatracker.ietf.org/doc/html/rfc4895)), switched on for this socket alone (SCTP_AUTH_SUPPORTED, Linux 5.1+), whatever `net.sctp.auth_enable` says; on older kernels that sysctl must be 1
  - chunks [number[]] chunk types the peer must send authenticated (SCTP_AUTH_CHUNK), default `[0]` (DATA). DTLS over SCTP ([RFC 6083](https://datatracker.ietf.org/doc/html/rfc6083) §4.5) takes DATA and FORWARD-TSN: `[0x00, 0xc0]`
  - hmacs [number[]] HMAC identifiers asked of the peer, in order of preference (SCTP_HMAC_IDENT): SHA-1 `1` must be among them, SHA-256 is `3`; default the kernel's
  - required [boolean] default `true`: a peer that does not take part in authentication is refused — the association is aborted and `'error'` is raised instead of `'connect'`

### `duplex`.write(data[, encoding][, callback])

See Node's [Stream].

- data [Buffer]
  - data.ppid [number] optional payload protocol identifier, an integer 0–4294967295 (default 0)
  - data.sid [number] optional stream ID, an integer 0–65535 (default 0), below the association's number of outbound streams (the kernel refuses another with `EINVAL`)

A `sid` or `ppid` that is not such an integer fails the write: its callback is given the error, and the socket is
destroyed with it, as a stream is on a failed write.

### `duplex`.setNoDelay([noDelay])

Like Node's [Net].

### `duplex`.setTypeOfService(tos) -> `duplex`

Like Node's [Net]: sets the TOS byte (IP_TOS) of every packet the association sends from now on; `tos` is an integer
0–255 with the DSCP in its upper six bits. Packets already sent, the handshake among them, keep what they had: to mark
those too, pass `typeOfService` to `connect()` or `createServer()`.

### `duplex`.getTimers() -> Object

The protocol parameters the kernel holds for the socket, under the names `timers` takes.

### `duplex`.getBufferSizes() -> { rcvbuf: number, sndbuf: number }

SO_RCVBUF / SO_SNDBUF as the kernel reports them — double what was asked (socket(7)).

### `duplex`.getTypeOfService() -> number

Like Node's [Net]: the socket's TOS byte as the kernel holds it. Its two low bits are ECN, which Linux SCTP sets to
ECT(0) itself and keeps when the TOS is set.

### `duplex`.setAuthKey(id, key) -> `duplex`

Sets the endpoint-pair shared key with Shared Key Identifier `id` (0–65535): adds it or replaces it (SCTP_AUTH_KEY,
[RFC 6458](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.20)). The kernel derives the association key from it
and both ends' RANDOM. It is used for sending once made active. Key 0, empty, is there from the start.

### `duplex`.setActiveAuthKey(id) -> `duplex`

Makes `id` the key this end signs with (SCTP_AUTH_ACTIVE_KEY).

### `duplex`.deleteAuthKey(id) -> `duplex`

Forgets a key (SCTP_AUTH_DELETE_KEY); the active one cannot be deleted (EINVAL).

The three throw on failure, and match `@onomondo/node-sctp`'s methods of the same names, so a DTLS over SCTP layer can
run on either. In DTLS over SCTP the key is the TLS exporter's output (RFC 6083 §4.8).

### Field `duplex`.authNegotiated [boolean]

Whether chunk authentication is in force on the association: both ends sent RANDOM, CHUNKS and HMAC-ALGO.

### `duplex`.getPeerAuthChunks() -> number[] | undefined

The chunk types the peer takes only authenticated (SCTP_PEER_AUTH_CHUNKS); `undefined` when it does not authenticate.

### `duplex`.senderDry() -> Promise

Resolves once everything written so far has gone to the kernel and been acknowledged by the peer — the
SCTP_SENDER_DRY_EVENT of [RFC 6458](https://datatracker.ietf.org/doc/html/rfc6458#section-6.1.9), which DTLS over SCTP
waits for before a ChangeCipherSpec (RFC 6083 §4.7). The event is subscribed only while someone waits: subscribing when
nothing is in flight brings it at once (RFC 6458 §6.1.9), and left on it would come after every SACK that empties the
queue. The event only wakes the check — one queued while the socket was not read can be read after more was written —
and what decides is what the socket still holds, SO_MEMINFO's WMEM_QUEUED. Like every notification the event is read
with the data: a socket reads by itself until its buffer holds highWaterMark, as net.Socket does, so only one the user
paused, or one whose buffer is full and nobody reads, learns it late. Rejects when the socket is destroyed.

### `duplex`.status()

Returns a status object based on [SCTP_STATUS](https://datatracker.ietf.org/doc/html/rfc6458#section-8.2.1).

### `duplex`.end([data[, encoding]][, callback])

Like Node's [Net]. Performs a normal SCTP shutdown.

### `duplex`.destroy([error])

Like Node's [Net]. If the stream has not been closed with `end()`, it aborts the association (ABORT via [SO_LINGER](https://datatracker.ietf.org/doc/html/rfc6458#section-8.1.4)).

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

Raised for an accepted association the server turned away before `'connection'`, aborting it: with `auth` required, a
peer that does not authenticate; with `typeOfService`, one the kernel refused it on. As net.Server's "drop".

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
