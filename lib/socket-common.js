const nodeNetModule = require("node:net");
const buffer = require("node:buffer");

const sockaddrTranscoder = require("./sockaddr.js");
const constants = require("./constants.js");
const errors = require("./errors.js");
const errnoCodes = constants.errno;

const MAXIMUM_PORT = 65535;

// undefined and null both mean "not given", as they do in net.
const readOptional = ({ value }) => {
  return value ?? undefined;
};

// isIP() says yes to an IPv6 address, but the socket is AF_INET and sockaddr
// formatting has no IPv6 branch, so such an address only fails deep inside
// bindx() or connectx() — after the fd already exists. Name it up front, where
// every other bad option is named.
const refuseIPv6 = ({ address }) => {
  if (nodeNetModule.isIPv6(address)) {
    throw Error(`IPv6 is not implemented yet, cannot bind ${address}`);
  }
};

const validateAddress = ({ address, message }) => {
  refuseIPv6({ address });

  if (!nodeNetModule.isIP(address)) {
    throw Error(message);
  }
};

const parseAddressList = ({ list, listName }) => {
  if (!Array.isArray(list)) {
    throw Error(`${listName} must be an array`);
  }

  if (list.length === 0) {
    throw Error(`${listName} must have at least one element`);
  }

  list.forEach((address) => {
    validateAddress({
      address,
      message: `${listName} must be an array of valid IP addresses`
    });
  });

  return list;
};

// host/localAddresses in listen(), host/remoteAddresses and
// localAddress/localAddresses in connect(): one address or a list of them,
// never both, every entry an IP address this binding can use. The option names
// differ, the rules do not. Returns undefined when neither is given — a caller
// that requires one says so itself.
const parseAddressPair = ({ single: singleOption, list: listOption, singleName, listName }) => {
  const single = readOptional({ value: singleOption });
  const list = readOptional({ value: listOption });

  if (single !== undefined && list !== undefined) {
    throw Error(`${singleName} and ${listName} are mutually exclusive`);
  }

  if (single !== undefined) {
    validateAddress({
      address: single,
      message: `${singleName} must be a valid IP address`
    });

    return [single];
  }

  if (list !== undefined) {
    return parseAddressList({ list, listName });
  }

  return undefined;
};

const portIsAbsent = ({ port }) => {
  return port === undefined || port === null;
};

// A port is a number or a non-blank numeric string in net, and >>> 0 also
// catches NaN, a negative port and a fractional one.
const portIsValid = ({ port }) => {
  const given = typeof port === "number" ||
    (typeof port === "string" && port.trim().length > 0);

  return given && Number(port) === (Number(port) >>> 0);
};

const badPortMessage = ({ name, required }) => {
  return required
    ? `${name} is required and must be a number`
    : `${name} must be a number`;
};

// net takes a port as a number or as a numeric string and refuses everything
// else, null included (validatePort in node's internal/validators). We follow
// it, and hand the transport a real number: isNaN() alone let `null` through as
// port 0 and let 99999 reach Buffer#writeUInt16BE, which reports a range error
// naming "value" and no option at all.
const parsePort = ({ port, name, required }) => {
  if (!required && portIsAbsent({ port })) {
    return undefined;
  }

  if (!portIsValid({ port })) {
    throw Error(badPortMessage({ name, required }));
  }

  const parsedPort = Number(port);

  if (parsedPort > MAXIMUM_PORT) {
    throw Error(`${name} must be between 0 and ${MAXIMUM_PORT}`);
  }

  return parsedPort;
};

const maybeApplySctpSackOptions = ({ native, sockfd, sack }) => {
  if (sack === undefined) {
    return { error: undefined };
  }

  const { errno: errnoSackInfo } = native.setsockopt_sack_info({
    fd: sockfd,
    sack_assoc_id: constants.SCTP_ALL_ASSOC,
    sack_delay: sack.delay || 0,
    sack_freq: sack.freq || 0,
  });

  if (errnoSackInfo !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({
        operation: "setsockopt()",
        errno: errnoSackInfo
      })
    };
  }

  return { error: undefined };
};

const errorOf = ({ errno, operation }) => {
  if (errno === errnoCodes.NO_ERROR) {
    return undefined;
  }

  return errors.createErrorFromErrno({ operation, errno });
};

const anyDefined = (values) => values.some((value) => value !== undefined);

const isPositiveIntegerUpTo = (value, max) => Number.isInteger(value) && value > 0 && value <= max;

const orZero = (value) => value || 0;

// The RTO cap of the INIT is a 16-bit field of SCTP_INITMSG (sinit_max_init_timeo): an rto_max above it caps the
// INIT's backoff at the most the field holds.
const MAX_INIT_TIMEO = 0xffff;

// SCTP_INITMSG: the streams asked for (MIS/OS) and, from `timers`, Max.Init.Retransmits and the RTO cap of the INIT
// (the kernel keeps that cap apart from SCTP_RTOINFO's, so rto_max is given to both). 0 leaves a field as it is.
const maybeApplySctpInitOptions = ({ native, sockfd, maximumInputStreams, outputStreams, timers }) => {
  const maxAttempts = timers?.max_init_retransmits;
  const maxInitTimeo = timers?.rto_max === undefined ? undefined : Math.min(timers.rto_max, MAX_INIT_TIMEO);
  if (!anyDefined([maximumInputStreams, outputStreams, maxAttempts, maxInitTimeo])) {
    return { error: undefined };
  }

  const { errno } = native.setsockopt_sctp_initmsg({
    fd: sockfd,
    sinit_num_ostreams: orZero(outputStreams),
    sinit_max_instreams: orZero(maximumInputStreams),
    sinit_max_attempts: orZero(maxAttempts),
    sinit_max_init_timeo: orZero(maxInitTimeo)
  });

  // An initmsg the kernel refused used to be dropped here: the errno came back where an error was looked for.
  return { error: errorOf({ errno, operation: "setsockopt(SCTP_INITMSG)" }) };
};

// Not expected to fail; when it does, the error is returned as every other option's, so the socket is closed — thrown,
// it left the socket open.
const requestRcvinfoStruct = ({ native, sockfd }) => {
  const { errno } = native.setsockopt_sctp_recvrcvinfo({ fd: sockfd, value: 1 });
  return { error: errorOf({ errno, operation: "setsockopt(SCTP_RECVRCVINFO)" }) };
};

const maybeApplyNoDelay = ({ native, sockfd, noDelay }) => {
  if (noDelay === undefined) {
    return { error: undefined };
  }

  const { errno } = native.setsockopt_nodelay({ fd: sockfd, value: noDelay ? 1 : 0 });
  if (errno !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({ operation: "setsockopt_nodelay()", errno })
    };
  }

  return { error: undefined };
};

const isTypeOfService = (tos) => Number.isInteger(tos) && tos >= 0 && tos <= 255;

// Set before connect or listen, so the handshake is marked too: the INIT and COOKIE ECHO of a client, the INIT ACK and
// COOKIE ACK of a listener. An association the listener accepts does not take its IP_TOS: the server sets it on each.
const maybeApplyTypeOfService = ({ native, sockfd, typeOfService }) => {
  if (typeOfService === undefined) {
    return { error: undefined };
  }

  const { errno } = native.setsockopt_ip_tos({ fd: sockfd, value: typeOfService });
  if (errno !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({ operation: "setsockopt_ip_tos()", errno })
    };
  }

  return { error: undefined };
};

// `auth`: chunk authentication (RFC 4895) — { chunks, hmacs, required }, the shape @onomondo/node-sctp takes.
// - chunks: the chunk types the peer must send authenticated (SCTP_AUTH_CHUNK), default DATA. The kernel refuses the
//   ones RFC 4895 3.2 rules out (INIT, INIT ACK, SHUTDOWN COMPLETE, AUTH).
// - hmacs: the HMAC identifiers asked of the peer (SCTP_HMAC_IDENT), SHA-1 (1) among them; default the kernel's.
// - required (default true): an association whose peer does not take part in authentication is aborted before the
//   user has it — a client's 'connect' becomes 'error', a server drops it and emits 'drop'.
// It is switched on for this socket alone (SCTP_AUTH_SUPPORTED, Linux 5.1), whatever net.sctp.auth_enable says.
const validateAuthList = (list, name, min, max) => {
  if (list !== undefined && (!Array.isArray(list) || !list.every((x) => Number.isInteger(x) && x >= min && x <= max))) {
    throw Error(`auth.${name} must be an array of integers ${min}-${max}`);
  }
};

const validateAuthRequired = (required) => {
  if (required !== undefined && typeof required !== "boolean") {
    throw Error("auth.required must be a boolean");
  }
};

const validateAuth = ({ auth }) => {
  if (auth === undefined) {
    return;
  }
  if (auth === null || typeof auth !== "object") {
    throw Error("auth must be an object: { chunks, hmacs, required }");
  }
  validateAuthList(auth.chunks, "chunks", 0, 255);
  validateAuthList(auth.hmacs, "hmacs", 1, 65535);
  validateAuthRequired(auth.required);
};

const authRequired = ({ auth }) => auth !== undefined && auth.required !== false;

// Older kernels have no per-socket switch: there net.sctp.auth_enable decides, and SCTP_AUTH_CHUNK says if it is off.
const enableAuth = ({ native, sockfd }) => {
  const { errno } = native.setsockopt_sctp_auth_supported({ fd: sockfd, value: 1 });
  const fine = errno === errnoCodes.NO_ERROR || errno === errnoCodes.ENOPROTOOPT;
  return { error: fine ? undefined : errorOf({ errno, operation: "setsockopt(SCTP_AUTH_SUPPORTED)" }) };
};

const applyHmacs = ({ native, sockfd, hmacs }) => {
  if (hmacs === undefined) {
    return { error: undefined };
  }
  const { errno } = native.setsockopt_sctp_hmac_ident({ fd: sockfd, idents: hmacs });
  return { error: errorOf({ errno, operation: "setsockopt(SCTP_HMAC_IDENT)" }) };
};

const applyAuthChunks = ({ native, sockfd, chunks }) => {
  for (const chunk of chunks ?? [constants.SCTP_CHUNK_DATA]) {
    const { errno } = native.setsockopt_sctp_auth_chunk({ fd: sockfd, chunk });
    if (errno === errnoCodes.EACCES) {
      return { error: Error("SCTP-AUTH is off: this kernel has no SCTP_AUTH_SUPPORTED (Linux < 5.1) and net.sctp.auth_enable is 0") };
    }
    const error = errorOf({ errno, operation: `setsockopt(SCTP_AUTH_CHUNK ${chunk})` });
    if (error !== undefined) {
      return { error };
    }
  }
  return { error: undefined };
};

const maybeApplyAuth = ({ native, sockfd, auth }) => {
  if (auth === undefined) {
    return { error: undefined };
  }
  const steps = [
    () => enableAuth({ native, sockfd }),
    () => applyHmacs({ native, sockfd, hmacs: auth.hmacs }),
    () => applyAuthChunks({ native, sockfd, chunks: auth.chunks })
  ];
  for (const step of steps) {
    const { error } = step();
    if (error !== undefined) {
      return { error };
    }
  }
  return { error: undefined };
};

// Whether the peer of an established association takes part in chunk authentication: the kernel answers its
// SCTP_PEER_AUTH_CHUNKS with EACCES when the peer sent no RANDOM, CHUNKS and HMAC-ALGO, or this end did not ask.
const peerAuthenticates = ({ native, fd }) => native.getsockopt_sctp_auth_chunks({ fd, peer: true }).errno === errnoCodes.NO_ERROR;

// `timers`: RFC 9260 §16's protocol parameters, named as the kernel's own defaults are — the net.sctp.* sysctls
// (Documentation/networking/ip-sysctl.rst) — in their units, ms and counts. Set on the socket they override those
// defaults for its associations; on a listening socket, for every association it accepts. Each with the most its field
// holds: the times are 32-bit (read back as signed), the counts 16-bit (RFC 6458 8.1.1, 8.1.2, 8.1.3, 8.1.12).
const TIMER_MAXIMA = Object.freeze({
  rto_initial: 0x7fffffff,
  rto_min: 0x7fffffff,
  rto_max: 0x7fffffff,
  hb_interval: 0x7fffffff,
  path_max_retrans: 0xffff,
  association_max_retrans: 0xffff,
  max_init_retransmits: 0xffff
});

const TIMER_KEYS = Object.freeze(Object.keys(TIMER_MAXIMA));

// 0 is "leave as it is" to every one of these socket options (RFC 6458 §8.1), so it is no value here.
const validateTimerEntry = ([key, value]) => {
  if (!TIMER_KEYS.includes(key)) {
    throw Error(`timers.${key} is not one of ${TIMER_KEYS.join(", ")}`);
  }

  if (!isPositiveIntegerUpTo(value, TIMER_MAXIMA[key])) {
    throw Error(`timers.${key} must be a positive integer, at most ${TIMER_MAXIMA[key]}`);
  }
};

const isOutside = ({ value, min, max }) => (min !== undefined && value < min) || (max !== undefined && value > max);

const exceeds = ({ min, max }) => min !== undefined && max !== undefined && min > max;

const validateRtoOrder = ({ rto_initial: initial, rto_min: min, rto_max: max }) => {
  if (exceeds({ min, max })) {
    throw Error("timers.rto_min must not exceed timers.rto_max");
  }

  if (initial !== undefined && isOutside({ value: initial, min, max })) {
    throw Error("timers.rto_initial must lie between timers.rto_min and timers.rto_max");
  }
};

const validateTimers = ({ timers }) => {
  if (timers === undefined) {
    return;
  }

  if (typeof timers !== "object" || timers === null) {
    throw Error("timers must be an object");
  }

  Object.entries(timers).forEach(validateTimerEntry);
  validateRtoOrder(timers);
};


const applyRtoInfo = ({ native, sockfd, timers }) => {
  if (!anyDefined([timers.rto_initial, timers.rto_min, timers.rto_max])) {
    return undefined;
  }

  const { errno } = native.setsockopt_sctp_rtoinfo({
    fd: sockfd,
    srto_initial: orZero(timers.rto_initial),
    srto_max: orZero(timers.rto_max),
    srto_min: orZero(timers.rto_min)
  });

  return errorOf({ errno, operation: "setsockopt(SCTP_RTOINFO)" });
};

const applyAssocInfo = ({ native, sockfd, timers }) => {
  if (timers.association_max_retrans === undefined) {
    return undefined;
  }

  const { errno } = native.setsockopt_sctp_associnfo({
    fd: sockfd,
    sasoc_asocmaxrxt: timers.association_max_retrans
  });

  return errorOf({ errno, operation: "setsockopt(SCTP_ASSOCINFO)" });
};

const applyPeerAddrParams = ({ native, sockfd, timers }) => {
  if (!anyDefined([timers.hb_interval, timers.path_max_retrans])) {
    return undefined;
  }

  const { errno } = native.setsockopt_sctp_peer_addr_params({
    fd: sockfd,
    spp_hbinterval: orZero(timers.hb_interval),
    spp_pathmaxrxt: orZero(timers.path_max_retrans)
  });

  return errorOf({ errno, operation: "setsockopt(SCTP_PEER_ADDR_PARAMS)" });
};

const maybeApplyTimers = ({ native, sockfd, timers }) => {
  if (timers === undefined) {
    return { error: undefined };
  }

  const error =
    applyRtoInfo({ native, sockfd, timers }) ??
    applyAssocInfo({ native, sockfd, timers }) ??
    applyPeerAddrParams({ native, sockfd, timers });

  return { error };
};

// `rcvbuf` / `sndbuf`: SO_RCVBUF / SO_SNDBUF, the socket's own buffers over net.core.rmem_default / wmem_default.
const validateBufferSizes = ({ options }) => {
  for (const key of ["rcvbuf", "sndbuf"]) {
    const value = options[key];
    if (value !== undefined && !isPositiveIntegerUpTo(value, 0x7fffffff)) {
      throw Error(`${key} must be a positive integer, at most 2147483647`);
    }
  }
};

// `maxMessageSize`: the most a message from the peer may hold once its parts are put together (default 16 MiB).
const validateMaxMessageSize = ({ options }) => {
  const value = options.maxMessageSize;
  if (value !== undefined && !isPositiveIntegerUpTo(value, buffer.constants.MAX_LENGTH)) {
    throw Error(`maxMessageSize must be a positive integer, at most ${buffer.constants.MAX_LENGTH}`);
  }
};

const maybeApplyBufferSizes = ({ native, sockfd, options }) => {
  if (!anyDefined([options.rcvbuf, options.sndbuf])) {
    return { error: undefined };
  }

  const { errno } = native.setsockopt_buffer_sizes({
    fd: sockfd,
    rcvbuf: orZero(options.rcvbuf),
    sndbuf: orZero(options.sndbuf)
  });

  return { error: errorOf({ errno, operation: "setsockopt(SO_RCVBUF/SO_SNDBUF)" }) };
};

// `reusePort`: SO_REUSEPORT, net's option of that name — before the bind, as the kernel wants it. A listening socket and
// a dialling one that both set it share one local address and port: an association can then be dialled from the port a
// server listens on, as a protocol that fixes its source port asks (TS 36.422 §7's X2), and two such ends dialling each
// other at once get one association, which the kernel makes of the crossing INITs (RFC 9260 §5.2.1).
const validateReusePort = ({ options }) => {
  if (options.reusePort !== undefined && typeof options.reusePort !== "boolean") {
    throw Error("reusePort must be a boolean");
  }
};

const maybeApplyReusePort = ({ native, sockfd, reusePort }) => {
  if (!reusePort) {
    return { error: undefined };
  }

  const { errno } = native.setsockopt_reuseport({ fd: sockfd, value: 1 });

  return { error: errorOf({ errno, operation: "setsockopt(SO_REUSEPORT)" }) };
};

// Each option the socket is made with, in the order the kernel needs them: the streams and the INIT's parameters
// before connect or listen, as everything else here.
const maybeApplySctpOptions = ({ native, sockfd, options }) => {
  const steps = [
    () => maybeApplySctpSackOptions({ native, sockfd, sack: options.sack }),
    () => requestRcvinfoStruct({ native, sockfd }),
    () => maybeApplyNoDelay({ native, sockfd, noDelay: options.noDelay }),
    () => maybeApplyTypeOfService({ native, sockfd, typeOfService: options.typeOfService }),
    () =>
      maybeApplySctpInitOptions({
        native,
        sockfd,
        maximumInputStreams: options.MIS,
        outputStreams: options.OS,
        timers: options.timers
      }),
    () => maybeApplyTimers({ native, sockfd, timers: options.timers }),
    () => maybeApplyBufferSizes({ native, sockfd, options }),
    () => maybeApplyReusePort({ native, sockfd, reusePort: options.reusePort }),
    () => maybeApplyAuth({ native, sockfd, auth: options.auth })
  ];

  for (const step of steps) {
    const { error } = step();
    if (error !== undefined) {
      return { error };
    }
  }

  return { error: undefined };
};

const subscribeSctpEvents = ({ native, sockfd, events }) => {
  for (const event of events) {
    const { errno: subscribeErrno } = native.setsockopt_sctp_event({ fd: sockfd, se_type: event, se_on: 1 });
    if (subscribeErrno !== errnoCodes.NO_ERROR) {
      return {
        error: errors.createErrorFromErrno({
          operation: "setsockopt()",
          errno: subscribeErrno
        })
      };
    }
  }

  return { errno: undefined };
};

const isIntegerFromZeroUpTo = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

// MIS and OS: SCTP_INITMSG's 16-bit stream counts (RFC 6458 8.1.3); 0 leaves one as it is.
const validateStreams = ({ options }) => {
  for (const key of ["MIS", "OS"]) {
    if (options[key] !== undefined && !isIntegerFromZeroUpTo(options[key], 0xffff)) {
      throw Error(`${key} must be an integer between 0 and 65535`);
    }
  }
};

// sack: SCTP_DELAYED_SACK's sack_delay (ms) and sack_freq (packets), 32-bit (RFC 6458 8.1.19); 0 leaves one as it is,
// and what the kernel does not take (a delay above 500 ms) it refuses with EINVAL.
const validateSackField = (sack, key) => {
  if (sack[key] !== undefined && !isIntegerFromZeroUpTo(sack[key], 0xffffffff)) {
    throw Error(`sack.${key} must be an integer between 0 and 4294967295`);
  }
};

const validateSack = ({ sack }) => {
  if (sack === undefined) {
    return;
  }
  if (sack === null || typeof sack !== "object") {
    throw Error("sack must be an object: { delay, freq }");
  }
  validateSackField(sack, "delay");
  validateSackField(sack, "freq");
};

// highWaterMark goes to the stream of every socket; refused there, it threw out of connect() with the association on
// its way, and out of the server's accept for every association.
const isAbsent = (value) => value === undefined || value === null;

const validateDuplexOptions = ({ options }) => {
  if (options.noDelay !== undefined && typeof options.noDelay !== "boolean") {
    throw Error("noDelay must be a boolean");
  }
  if (!isAbsent(options.highWaterMark) && !isIntegerFromZeroUpTo(options.highWaterMark, Number.MAX_SAFE_INTEGER)) {
    throw Error("highWaterMark must be a non-negative integer");
  }
};

// Checked before there is a socket to leak, as net checks its options before it makes one. A value that was not a
// number reached native.js's assertions with the socket made, and left it open; one too large for its field was cut
// down to fit without a word. So every number given is checked here, against its field.
const validateSocketOptions = ({ options }) => {
  validateStreams({ options });
  validateSack({ sack: options.sack });
  validateDuplexOptions({ options });

  if (options.typeOfService !== undefined && !isTypeOfService(options.typeOfService)) {
    throw Error("typeOfService must be an integer between 0 and 255");
  }

  validateTimers({ timers: options.timers });
  validateBufferSizes({ options });
  validateMaxMessageSize({ options });
  validateReusePort({ options });
  validateAuth({ auth: options.auth });
};

const createSocketWithOptions = ({ native, options }) => {
  validateSocketOptions({ options });

  const { errno: errnoSocket, fd } = native.create_socket();
  if (errnoSocket === errnoCodes.EPROTONOSUPPORT) {
    return {
      error: Error(`kernel does not support SCTP sockets`)
    };
  } else if (errnoSocket !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({
        operation: "socket()",
        errno: errnoSocket
      })
    };
  }

  const events = [
    constants.SCTP_ASSOC_CHANGE,
    constants.SCTP_PEER_ADDR_CHANGE,
    constants.SCTP_REMOTE_ERROR,
    constants.SCTP_SHUTDOWN_EVENT,
    constants.SCTP_PARTIAL_DELIVERY_EVENT,
    constants.SCTP_ADAPTATION_INDICATION,
    constants.SCTP_AUTHENTICATION_EVENT,
    // SCTP_SENDER_DRY_EVENT is left off: senderDry() turns it on while someone waits — on, it would come after
    // every SACK that empties the send queue.
    constants.SCTP_STREAM_RESET_EVENT,
    constants.SCTP_ASSOC_RESET_EVENT,
    constants.SCTP_STREAM_CHANGE_EVENT,
    constants.SCTP_SEND_FAILED_EVENT
  ];

  const { error: errorSubscribe } = subscribeSctpEvents({ native, sockfd: fd, events });
  if (errorSubscribe) {
    native.close_fd({ fd });
    return { error: errorSubscribe };
  }

  const { error: errorOptions } = maybeApplySctpOptions({ native, sockfd: fd, options });
  if (errorOptions) {
    native.close_fd({ fd });
    return { error: errorOptions };
  }

  return {
    error: undefined,
    fd
  };
};

const determineAddressFamily = ({ address }) => {
  if (nodeNetModule.isIPv4(address)) {
    return "IPv4";
  }

  if (nodeNetModule.isIPv6(address)) {
    return "IPv6";
  }

  throw Error("invalid address");
};

const getCurrentLocalPrimaryAddress = ({ native, fd }) => {
  const sockaddrBuffer = Buffer.alloc(64);
  const { errno } = native.getsockname({ fd, sockaddr: sockaddrBuffer });
  if (errno !== errnoCodes.NO_ERROR) {
    throw errors.createErrorFromErrno({ operation: "getsockname()", errno });
  }

  return sockaddrTranscoder.parse({ sockaddr: sockaddrBuffer });
};

const getLocalAddresses = ({ native, fd }) => {
  const { errno, sockaddrs } = native.sctp_getladdrs({ fd });
  if (errno !== errnoCodes.NO_ERROR) {
    throw errors.createErrorFromErrno({ operation: "sctp_getladdrs()", errno });
  }

  const addresses = sockaddrs.map((sockaddr) => {
    return sockaddrTranscoder.parse({ sockaddr });
  });

  return addresses;
};

const getCurrentRemotePrimaryAddress = ({ native, fd }) => {
  const sockaddrBuffer = Buffer.alloc(64);
  const { errno } = native.getpeername({ fd, sockaddr: sockaddrBuffer });
  if (errno === errnoCodes.ENOTCONN) {
    return undefined;
  } else if (errno !== errnoCodes.NO_ERROR) {
    throw errors.createErrorFromErrno({ operation: "getpeername()", errno });
  }

  return sockaddrTranscoder.parse({ sockaddr: sockaddrBuffer });
};

const getRemoteAddresses = ({ native, fd }) => {
  const { errno, sockaddrs } = native.sctp_getpaddrs({ fd });
  if (errno === errnoCodes.ENOTCONN || errno === errnoCodes.EINVAL) {
    return undefined;
  } else if (errno !== errnoCodes.NO_ERROR) {
    throw errors.createErrorFromErrno({ operation: "sctp_getpaddrs()", errno });
  }

  const addresses = sockaddrs.map((sockaddr) => {
    return sockaddrTranscoder.parse({ sockaddr });
  });

  return addresses;
};

const bindx = ({ native, fd, localAddresses, localPort, flags }) => {
  if (localAddresses.length === 0) {
    throw Error("localAddresses must have at least one element");
  }

  let sockaddrs = [];

  localAddresses.forEach((localAddress, idx) => {
    const sockaddr = sockaddrTranscoder.format({
      family: determineAddressFamily({ address: localAddress }),
      address: localAddress,
      port: idx === 0 ? localPort : 0
    });

    sockaddrs = [
      ...sockaddrs,
      sockaddr
    ];
  });

  const { errno: bindErrno } = native.sctp_bindx({
    fd,
    sockaddrs,
    flags
  });

  const wellKnownErrnos = [
    errnoCodes.EADDRINUSE,
  ];

  if (wellKnownErrnos.includes(bindErrno)) {
    // do not include operation for well-known errors
    return {
      error: errors.createErrorFromErrno({
        errno: bindErrno
      })
    };
  } else if (bindErrno !== errnoCodes.NO_ERROR) {
    return {
      error: errors.createErrorFromErrno({
        operation: "sctp_bindx()",
        errno: bindErrno
      })
    };
  }

  return { error: undefined };
};

const initiallyBindLocalAddresses = ({ native, fd, localAddresses, localPort }) => {
  return bindx({ native, fd, localAddresses, localPort, flags: constants.SCTP_BINDX_ADD_ADDR });
};

const retrievePeerAddressInfo = ({ native, fd, peerAddress, remotePort }) => {
  const sockaddr = sockaddrTranscoder.format({
    family: determineAddressFamily({ address: peerAddress }),
    address: peerAddress,
    port: remotePort
  });

  const { errno, info } = native.getsockopt_peer_addr_info({ fd, sockaddr });
  if (errno !== errnoCodes.NO_ERROR) {
    // in order to avoid glitches, we don't throw an error here
    return undefined;
  }

  return {
    state: Number(info.spinfo_state),
    cwnd: Number(info.spinfo_cwnd),
    srtt: Number(info.spinfo_srtt),
    rto: Number(info.spinfo_rto),
    mtu: Number(info.spinfo_mtu)
  };
};

module.exports = {
  isTypeOfService,
  authRequired,
  peerAuthenticates,
  createSocketWithOptions,
  determineAddressFamily,
  parseAddressPair,
  parsePort,
  getCurrentLocalPrimaryAddress,
  getLocalAddresses,
  getCurrentRemotePrimaryAddress,
  getRemoteAddresses,
  initiallyBindLocalAddresses,
  retrievePeerAddressInfo
};
