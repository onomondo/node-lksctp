const nodeEventsModule = require("node:events");

const sockaddrTranscoder = require("./sockaddr.js");
const socketDuplexFactory = require("./socket-duplex.js");
const pollerFactory = require("./poller.js");
const constants = require("./constants.js");
const errors = require("./errors.js");


const errnoCodes = constants.errno;

const {
  createSocketWithOptions,
  initiallyBindLocalAddresses,
  parseAddressPair,
  parsePort,
  getCurrentLocalPrimaryAddress: socketGetCurrentLocalPrimaryAddress,
  getLocalAddresses: socketGetLocalAddresses,
  authRequired,
  peerAuthenticates
} = require("./socket-common.js");

const DEFAULT_BACKLOG = 128;

const bindAndListen = ({ native, sockfd, localAddresses, port, backlog }) => {

  let localAddressesToBind = ["0.0.0.0"];

  if (localAddresses !== undefined) {
    localAddressesToBind = localAddresses;
  }

  const { error } = initiallyBindLocalAddresses({
    native,
    fd: sockfd,
    localAddresses: localAddressesToBind,
    localPort: port
  });

  if (error !== undefined) {
    return {
      error
    };
  }

  const { errno: listenErrno } = native.listen({
    fd: sockfd,
    backlog
  });

  if (listenErrno !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({
        operation: "listen()",
        errno: listenErrno
      })
    };
  }

  return { error: undefined };
};

const acceptSockaddrBuffer = Buffer.alloc(64);

const accept = ({ native, sockfd }) => {
  const { errno: acceptErrno, fd } = native.accept({
    fd: sockfd,
    sockaddr: acceptSockaddrBuffer
  });

  if (acceptErrno !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({
        operation: "accept()",
        errno: acceptErrno
      })
    };
  }

  // copy sockaddr buffer, as it will be overwritten
  // by future accept calls
  const sockaddr = Buffer.alloc(acceptSockaddrBuffer.length);
  sockaddr.set(acceptSockaddrBuffer);

  return {
    error: undefined,
    fd,
    sockaddr
  };
};

// eslint-disable-next-line complexity, max-statements
const listenArguments = ({ args }) => {
  // Accept both lksctp's native object form — listen(options[, callback]) — and
  // Node's net.Server#listen positional form — listen(port[, host][, backlog]
  // [, callback]) — so callers written against `net`/node-sctp work unchanged.
  let options = undefined;
  let callback = () => { };

  if (args.length === 0) {
    throw Error("at least one argument is required");
  }

  // After the first argument, an optional one may be passed as undefined or
  // null in either form: net's normalizeArgs ignores anything it has no use
  // for, and callers forward optional values that way — listen(port, opts.host)
  // with no host configured, listen(options, opts.callback) with no callback.
  // The first slot is not filtered: it is the port or the options, a null
  // there is refused rather than read as absence, and dropping it would move a
  // host into the port's place.
  const [first, ...optional] = args;
  const rest = [first, ...optional.filter((arg) => arg !== undefined && arg !== null)];
  // A trailing function is the listening callback in every listen() form.
  if (typeof rest[rest.length - 1] === "function") {
    callback = rest.pop();
  }

  if (rest.length === 0) {
    throw Error("options or port is required");
  }

  if (typeof rest[0] === "object" && rest[0] !== null) {
    // native object form: listen(options[, callback])
    if (rest.length > 1) {
      throw Error("invalid number of arguments");
    }
    options = rest[0];
  } else {
    // net positional form: listen(port[, host][, backlog][, callback]).
    // Only a value of the wrong kind is an error.
    options = { port: rest[0] };
    for (const arg of rest.slice(1)) {
      if (typeof arg === "string") {
        options.host = arg;
      } else if (typeof arg === "number") {
        options.backlog = arg;
      } else {
        throw Error("invalid listen() argument");
      }
    }
  }

  return {
    options,
    callback
  };
};

// Why an accepted association cannot be handed over as the server's options ask, or undefined when it can:
// - auth.required, and the peer does not take part in chunk authentication;
// - typeOfService, and the kernel refused it: an accepted socket has not always taken the listener's IP_TOS on Linux
//   SCTP (7.0 copies it), so it is set on each, before anyone has the socket.
const refusalOf = ({ native, socketOptions, connfd }) => {
  if (authRequired({ auth: socketOptions.auth }) && !peerAuthenticates({ native, fd: connfd })) {
    return "SCTP-AUTH required (RFC 4895): the peer does not authenticate";
  }

  if (socketOptions.typeOfService !== undefined) {
    const { errno } = native.setsockopt_ip_tos({ fd: connfd, value: socketOptions.typeOfService });
    if (errno !== errnoCodes.NO_ERROR) {
      const error = errors.createErrorFromErrno({ operation: "setsockopt_ip_tos()", errno });
      return `typeOfService could not be set on the association: ${error.message}`;
    }
  }

  return undefined;
};

// An association refused is aborted (SO_LINGER 0) before anyone has the socket; the server says so with 'drop', as
// net.Server does for a connection it turns away.
const turnAway = ({ native, emitter, connfd, initialRemoteAddress, reason }) => {
  native.setsockopt_linger({ fd: connfd, onoff: 1, linger: 0 });
  native.close_fd({ fd: connfd });
  emitter.emit("drop", {
    remoteAddress: initialRemoteAddress.address,
    remotePort: initialRemoteAddress.port,
    remoteFamily: initialRemoteAddress.family,
    reason
  });
};

const create = ({ native, options: socketOptions }) => {

  const emitter = new nodeEventsModule.EventEmitter();

  let errored = false;
  let closed = false;
  let sockfd = undefined;
  let listenPollHandle = undefined;
  // listen() and close() answer with it, the way net's Server methods do
  let server = undefined;

  const raiseErrorAndClose = ({ error }) => {
    // The poller offers update() and close(), never a maybeStop(): this path
    // raised a TypeError over the missing method instead of the error it was
    // called with. Its native close() refuses a second call, so the handle is
    // dropped here rather than closed again by close().
    if (listenPollHandle !== undefined) {
      listenPollHandle.close();
      listenPollHandle = undefined;
    }

    if (sockfd !== undefined) {
      native.close_fd({ fd: sockfd });
      sockfd = undefined;
    }

    errored = true;
    // Deferred like 'listening', and like net's emitErrorNT: listen() calls
    // this synchronously on a failed bind, and a caller that attaches its
    // handler after listen() returns — `await events.once(server, "listening")`
    // — would otherwise miss the error and wait forever, while a caller with
    // no handler at all would see listen() throw it instead of the event.
    queueMicrotask(() => emitter.emit("error", error));
  };

  const listenOptions = ({ options }) => {
    if (typeof options !== "object") {
      throw Error("options must be an object");
    }

    const localAddresses = parseAddressPair({
      single: options.host,
      list: options.localAddresses,
      singleName: "host",
      listName: "localAddresses"
    });

    const port = parsePort({ port: options.port, name: "port", required: true });
    const backlog = options.backlog || DEFAULT_BACKLOG;

    if (isNaN(backlog)) {
      throw Error("backlog must be a number");
    }

    return {
      localAddresses,
      port,
      backlog
    };
  };

  // eslint-disable-next-line complexity,max-statements
  const listen = (...args) => {

    if (errored) {
      throw Error("socket already errored");
    }

    if (listenPollHandle !== undefined) {
      throw Error("already listening");
    }

    if (closed) {
      throw Error("socket already closed");
    }

    const { options, callback } = listenArguments({ args });
    const { localAddresses, port, backlog } = listenOptions({ options });

    // net registers the listen() callback as a one-shot 'listening' listener,
    // so it runs asynchronously and is never handed an error: a bind that fails
    // reaches the 'error' event, and the callback simply does not run.
    if (callback !== undefined) {
      emitter.once("listening", callback);
    }

    // `reusePort` is a listen() option in net, and a createServer() one here like every other socket option: either.
    const { error: socketError, fd: newSockfd } = createSocketWithOptions({
      native,
      options: options.reusePort === undefined ? socketOptions : { ...socketOptions, reusePort: options.reusePort }
    });

    if (socketError !== undefined) {
      raiseErrorAndClose({ error: socketError });
      return server;
    }

    sockfd = newSockfd;

    let bindAndListenResult = undefined;

    try {
      bindAndListenResult = bindAndListen({
        native,
        sockfd,
        localAddresses,
        port,
        backlog
      });
    } catch (ex) {
      // The bind path returns its errno failures, but it can still throw:
      // sockaddr formatting has no formatter for an arch outside x64/arm64, and
      // an option this validation does not know about yet would land here too.
      // The caller sees the exception, so nothing is emitted, but the socket has
      // to go — left open, the fd leaks and a second listen() overwrites sockfd
      // instead of refusing. The poll handle does not exist yet at this point.
      native.close_fd({ fd: sockfd });
      sockfd = undefined;
      errored = true;
      throw ex;
    }

    const { error: bindAndListenError } = bindAndListenResult;

    if (bindAndListenError !== undefined) {
      raiseErrorAndClose({ error: bindAndListenError });
      return server;
    }

    listenPollHandle = pollerFactory.create({
      fd: sockfd,

      callback: () => {

        const { error: acceptError, fd: connfd, sockaddr } = accept({
          native,
          sockfd
        });

        if (acceptError !== undefined) {
          raiseErrorAndClose({ error: acceptError });
          return;
        }

        const initialRemoteAddress = sockaddrTranscoder.parse({ sockaddr });

        const reason = refusalOf({ native, socketOptions, connfd });
        if (reason !== undefined) {
          turnAway({ native, emitter, connfd, initialRemoteAddress, reason });
          return;
        }

        const socket = socketDuplexFactory.create({
          fd: connfd,
          connected: true,
          initialRemoteAddress,
          maxMessageSize: socketOptions.maxMessageSize,
          duplexOptions: {
            readableHighWaterMark: socketOptions.highWaterMark,
            writableHighWaterMark: socketOptions.highWaterMark
          }
        });

        emitter.emit("connection", socket);
      }
    });

    listenPollHandle.update({
      events: {
        readable: true,
        writable: false
      }
    });

    // Defer the event (like net/node-sctp) so a caller attaching
    // once("listening") *after* a synchronous listen() still catches it. net's
    // emitListeningNT drops the event if the server was closed before the tick
    // came round, and so do we.
    queueMicrotask(() => {
      if (listenPollHandle === undefined) {
        return;
      }

      emitter.emit("listening");
    });

    return server;
  };

  const address = () => {
    // net answers null while the server is not listening.
    if (sockfd === undefined) {
      return null;
    }

    return socketGetCurrentLocalPrimaryAddress({ native, fd: sockfd });
  };

  const getLocalAddresses = () => {
    if (sockfd === undefined) {
      throw Error("socket not bound");
    }

    const result = socketGetLocalAddresses({ native, fd: sockfd });

    return result;
  };

  // net's close(callback): the callback is a one-shot 'close' listener, handed
  // an error when there was nothing to close, and a second close() reports that
  // rather than throwing.
  const close = (callback) => {
    const wasListening = listenPollHandle !== undefined;

    if (typeof callback === "function") {
      emitter.once("close", () => {
        callback(wasListening ? undefined : Error("server is not running"));
      });
    }

    if (listenPollHandle !== undefined) {
      listenPollHandle.close();
      listenPollHandle = undefined;
    }

    if (sockfd !== undefined) {
      native.close_fd({ fd: sockfd });
      sockfd = undefined;
    }

    closed = true;

    queueMicrotask(() => emitter.emit("close"));

    return server;
  };

  // The server is the emitter itself, as a net.Server is an EventEmitter: a
  // hand-picked on/once left out what callers use on one — events.once() calls
  // removeListener() when the event it waits for loses to 'error', and code
  // written against net calls off(), emit() and listenerCount() on its server.
  server = Object.assign(emitter, {
    address,

    getLocalAddresses,

    listen,

    close
  });

  // net's own read-only flag: true between a successful listen() and close().
  Object.defineProperty(server, "listening", {
    get: () => listenPollHandle !== undefined,
    enumerable: true
  });

  return server;
};

module.exports = {
  create
};
