/* eslint-disable complexity */
/* eslint-disable max-statements */
/* eslint-disable no-use-before-define */

const native = require("./native.js");
const nodeStreamModule = require("node:stream");
const assert = require("node:assert");

const pollerFactory = require("./poller.js");
const constants = require("./constants.js");
const errors = require("./errors.js");
const microtaskSchedulerFactory = require("./microtask-scheduler.js");
const socketCommon = require("./socket-common.js");
const sockaddrTranscoder = require("./sockaddr.js");
const notifications = require("./notifications.js");

const errnoCodes = constants.errno;

const MAX_REASONABLE_PACKET_SIZE = 128 * 1024;

// The most a message from the peer may hold, as it is put together from its parts: 16 MiB, as a Diameter message
// (its length a 24-bit field). Without a bound, a peer that sent one message without end would take all memory.
const DEFAULT_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

const parseMessageFlags = ({ flags }) => {
  let remainingFlags = flags;

  const MSG_EOR_OR_ZERO = remainingFlags & constants.MSG_EOR;
  remainingFlags &= ~constants.MSG_EOR;

  const MSG_NOTIFICATION_OR_ZERO = remainingFlags & constants.MSG_NOTIFICATION;
  remainingFlags &= ~constants.MSG_NOTIFICATION;

  if (remainingFlags !== 0) {
    throw Error(`unknown flags: ${remainingFlags}`);
  }

  return {
    MSG_EOR: MSG_EOR_OR_ZERO !== 0,
    MSG_NOTIFICATION: MSG_NOTIFICATION_OR_ZERO !== 0
  };
};

const isIntegerFromZeroUpTo = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

// A message's stream (16 bits) and payload protocol identifier (32 bits), RFC 9260 §3.3.1; absent, 0.
const invalidSendInfo = ({ sid, ppid }) => {
  if (sid !== undefined && !isIntegerFromZeroUpTo(sid, 0xffff)) {
    return `sid must be an integer between 0 and 65535, not ${String(sid)}`;
  }
  if (ppid !== undefined && !isIntegerFromZeroUpTo(ppid, 0xffffffff)) {
    return `ppid must be an integer between 0 and 4294967295, not ${String(ppid)}`;
  }
  return undefined;
};

const warnWithStackTrace = ({ message }) => {
  console.warn(message);
  console.trace();
};

const assertNoReentrancy = (fn) => {
  let entered = false;

  return () => {
    if (entered) {
      throw Error("reentrant call detected");
    }

    entered = true;

    try {
      return fn();
    } finally {
      entered = false;
    }
  };
};

const create = ({
  fd: providedFd,
  connected: initiallyConnected,
  initialRemoteAddress,
  maxPacketSize = MAX_REASONABLE_PACKET_SIZE,
  maxOperationsPerMacrotask = 500,
  addressGatherInterval = 5000,
  authRequired = false,
  maxMessageSize = DEFAULT_MAX_MESSAGE_SIZE,
  duplexOptions
}) => {

  // max packet size depends on PMTU
  const receiveBuffer = Buffer.alloc(maxPacketSize);
  let readRequested = false;
  let mayPushData = false;
  let remoteEnded = false;
  const fd = providedFd;

  let destroyed = false;
  let pollErrno = undefined;

  let socketMaybeHasMore = false;
  let socketMaybeTakesMore = false;

  let shutdownRequested = false;

  // Whether the close is to abort the association (SO_LINGER 0): resetAndDestroy(), and an error this module ends the
  // socket on while the association is up. destroy() alone closes as net.Socket's does.
  let abortOnClose = false;

  let scheduledNextMicrotask = undefined;
  let pollCallbacksSinceLastMicrotask = 0;
  const microtaskScheduler = microtaskSchedulerFactory.create({ maxMicrotasksPerMacrotask: maxOperationsPerMacrotask });

  let connected = initiallyConnected;

  let sendQueue = [];

  // the parts read so far of a message that came in more than one read, and their bytes
  let messageParts = [];
  let messagePartsLength = 0;

  // senderDry(): who waits, and whether SCTP_SENDER_DRY_EVENT is on for them.
  let dryWaiters = [];
  let dryArmed = false;

  // This module ends the socket on an error: a peer it refuses (SCTP-AUTH, maxMessageSize), a message it cannot send,
  // an association the kernel reports lost. One still up and not shutting down is aborted, so the peer learns at once;
  // one shutting down — by end(), or by the peer — is left to the kernel to finish, which still delivers what it holds
  // of this side's data (a write the peer's SHUTDOWN refused, RFC 9260 section 9.2, ends the stream this way).
  // `shuttingDown`: the kernel said so itself, before this socket read the peer's end.
  const raiseErrorAndClose = ({ error, shuttingDown = false }) => {
    if (!shutdownRequested && !remoteEnded && !shuttingDown) {
      abortOnClose = true;
    }
    duplex.destroy(error);
  };

  const receiveSockaddrBuffer = Buffer.alloc(64);

  const tryReceiveNext = () => {
    if (connected && !mayPushData && !shutdownRequested) {
      return { handeled: false };
    }

    if (remoteEnded) {
      return { handeled: false };
    }

    if (!socketMaybeHasMore) {
      return { handeled: false };
    }

    const buffer = receiveBuffer;

    const result = native.sctp_recvv({
      fd,
      messageBuffer: receiveBuffer,
      sockaddr: receiveSockaddrBuffer
    });

    if (result.errno !== errnoCodes.NO_ERROR) {
      if (result.errno === errnoCodes.EAGAIN) {
        socketMaybeHasMore = false;
        return { handeled: false };
      }

      if (result.errno === errnoCodes.ECONNRESET) {
        raiseErrorAndClose({
          error: errors.createErrorFromErrno({ errno: result.errno })
        });
        return { handeled: true };
      }

      raiseErrorAndClose({
        error: errors.createErrorFromErrno({
          operation: "sctp_recvmsg()",
          errno: result.errno
        })
      });
      return { handeled: true };
    }

    const {
      MSG_EOR,
      MSG_NOTIFICATION,
      ...unknownFlags
    } = parseMessageFlags({ flags: result.flags });

    if (MSG_NOTIFICATION) {
      const rawNotification = Buffer.from(Uint8Array.prototype.slice.call(buffer, 0, result.bytesReceived));
      const parsedNotification = native.parse_sctp_notification({ notification: rawNotification });
      const interpreted = notifications.interpret({ notification: parsedNotification });

      if (!connected) {
        if (parsedNotification.sn_type === constants.SCTP_ASSOC_CHANGE) {
          if (authRequired && parsedNotification.sn_assoc_change.sac_state === constants.SCTP_COMM_UP &&
            !socketCommon.peerAuthenticates({ native, fd })) {
            // aborted (SO_LINGER 0): the peer is refused
            raiseErrorAndClose({ error: Error("SCTP-AUTH required (RFC 4895): the peer does not authenticate") });
            return { handeled: true };
          }

          connected = true;

          updateDuplexProperties();
          updateAddressProperties();

          duplex.emit("connect");
          startReading();
        } else {
          raiseErrorAndClose({
            error: Error("first notification must be SCTP_ASSOC_CHANGE")
          });
          return { handeled: true };
        }
      }

      if (parsedNotification.sn_type === constants.SCTP_SENDER_DRY_EVENT) {
        senderIsDry();
      }

      // The kernel gave up on a message it was handing up in parts (RFC 6458 section 6.1.5,
      // SCTP_PARTIAL_DELIVERY_ABORTED, the one indication Linux has): the peer abandoned it, a FORWARD TSN of PR-SCTP
      // (RFC 3758) skipping past it. The parts read so far are no message, and the next part is another one's.
      if (parsedNotification.sn_type === constants.SCTP_PARTIAL_DELIVERY_EVENT) {
        messageParts = [];
        messagePartsLength = 0;
      }

      if (parsedNotification.sn_type === constants.SCTP_PEER_ADDR_CHANGE) {
        // if we receive a peer address change, we update the remote addresses immediately
        updateAddressProperties();
      }

      duplex.emit("notification", {
        raw: rawNotification,
        parsed: parsedNotification,
        interpreted
      });

      // The association's graceful end, when this side began it (end()): the kernel says it with this notification
      // and the socket reads nothing more — no read of 0 follows, as one does the peer's SHUTDOWN. It ends the
      // reading side, as the peer's end does, so 'close' comes when the association is over, not before.
      if (parsedNotification.sn_type === constants.SCTP_ASSOC_CHANGE &&
        parsedNotification.sn_assoc_change.sac_state === constants.SCTP_SHUTDOWN_COMP && !remoteEnded) {
        remoteEnded = true;
        pushAndResetReadRequested({ data: null });
      }

      // An association lost (SCTP_COMM_LOST, RFC 6458 section 6.1.1): the read after this one would say why — the
      // socket's error, ECONNRESET for an ABORT, ETIMEDOUT for a peer that stopped answering — and that error is taken
      // here, where it is known the association is gone. One aborted before the server accepted it has none to say:
      // its socket read this notification and then nothing at all, neither an error nor an end, and stayed open.
      if (!destroyed && parsedNotification.sn_type === constants.SCTP_ASSOC_CHANGE &&
        parsedNotification.sn_assoc_change.sac_state === constants.SCTP_COMM_LOST && !remoteEnded) {
        const { socketError } = native.get_socket_error({ fd });
        raiseErrorAndClose({
          error: errors.createErrorFromErrno({ errno: socketError || errnoCodes.ECONNRESET })
        });
      }

      return { handeled: true };
    }

    if (!connected) {
      raiseErrorAndClose({
        error: Error("first message must be a notification")
      });
      return { handeled: true };
    }

    if (result.bytesReceived === 0) {
      remoteEnded = true;
      pushAndResetReadRequested({ data: null });
      return { handeled: true };
    }

    if (Object.keys(unknownFlags).length > 0) {
      throw Error(`unknown flags: ${Object.keys(unknownFlags).join(", ")}`);
    }

    if (result.rcvinfo === undefined) {
      throw Error("missing rcvinfo, should not happen");
    }

    // make sure to copy bytes
    const part = Buffer.from(Uint8Array.prototype.slice.call(buffer, 0, result.bytesReceived));

    // Only the last part of a message carries MSG_EOR: one larger than the receive buffer comes in several reads, and
    // one the receive window cannot hold whole is handed up in parts (partial delivery). The parts of one message come
    // one after another (SCTP_FRAGMENT_INTERLEAVE is 0); the user is given it whole.
    if (messagePartsLength + part.length > maxMessageSize) {
      messageParts = [];
      messagePartsLength = 0;
      const error = errors.createErrorFromErrno({ operation: "sctp_recvmsg()", errno: errnoCodes.EMSGSIZE });
      error.message += ` — a message from the peer longer than maxMessageSize (${maxMessageSize} bytes)`;
      raiseErrorAndClose({ error });
      return { handeled: true };
    }

    if (!MSG_EOR) {
      messageParts.push(part);
      messagePartsLength += part.length;
      return { handeled: true };
    }

    const chunk = messageParts.length === 0 ? part : Buffer.concat([...messageParts, part], messagePartsLength + part.length);
    messageParts = [];
    messagePartsLength = 0;

    chunk.sid = Number(result.rcvinfo.sid);
    chunk.ppid = Number(result.rcvinfo.ppid);

    const takesMore = pushAndResetReadRequested({ data: chunk });

    mayPushData = takesMore;

    return { handeled: true };
  };

  const trySendNext = () => {
    if (sendQueue.length === 0) {
      return { handeled: false };
    }

    if (remoteEnded) {
      const next = sendQueue[0];
      const { callback } = next;
      sendQueue = sendQueue.slice(1);

      callback(Error("remote ended"));

      return { handeled: true };
    }

    if (!socketMaybeTakesMore) {
      return { handeled: false };
    }

    const next = sendQueue[0];

    const { messageToSend, callback } = next;

    const result = native.sctp_sendv({
      fd,
      ...messageToSend
    });

    if (result.errno !== errnoCodes.NO_ERROR) {
      if (result.errno === errnoCodes.EAGAIN) {
        socketMaybeTakesMore = false;
        return { handeled: false };
      }

      if (result.errno === errnoCodes.ECONNRESET) {
        raiseErrorAndClose({
          error: errors.createErrorFromErrno({ errno: result.errno })
        });

        return { handeled: true };
      }

      // The kernel refuses a write once the association is shutting down (RFC 9260 section 9.2): ESHUTDOWN after the
      // peer's SHUTDOWN, EPIPE after this side's or once it is over. The peer's may be in before this socket has read
      // the end that follows it — it does not read while the user does not take what it holds. The kernel is left to
      // finish the shutdown: aborted, the association lost what the kernel still held for the peer.
      if (result.errno === errnoCodes.EPIPE || result.errno === errnoCodes.ESHUTDOWN) {
        raiseErrorAndClose({
          error: errors.createErrorFromErrno({ errno: result.errno }),
          shuttingDown: true
        });

        return { handeled: true };
      }

      const error = errors.createErrorFromErrno({
        operation: "sctp_sendv()",
        errno: result.errno
      });

      // The kernel takes a message only whole into the socket's send buffer: one larger than SO_SNDBUF is refused,
      // however long it waits. Said with both sizes, where the bare errno told nobody what to change.
      if (result.errno === errnoCodes.EMSGSIZE) {
        const { sndbuf } = native.getsockopt_buffer_sizes({ fd });
        error.message += ` — a message of ${messageToSend.message.length} bytes, more than the socket's send buffer ` +
          `holds (SO_SNDBUF ${sndbuf} bytes); the sndbuf option raises it, up to net.core.wmem_max`;
      }

      raiseErrorAndClose({ error });
      return { handeled: true };
    }

    sendQueue = sendQueue.slice(1);
    callback();

    return { handeled: true };
  };

  const next = assertNoReentrancy(() => {
    if (destroyed) {
      return;
    }

    pollCallbacksSinceLastMicrotask = 0;
    scheduledNextMicrotask = undefined;

    if (pollErrno !== undefined) {
      // libuv gives an error on poll, strangely EBADF
      // we need to check for a socket error

      const result = native.get_socket_error({ fd });
      if (result.errno !== errnoCodes.NO_ERROR) {
        raiseErrorAndClose({
          error: errors.createErrorFromErrno({
            operation: "get_socket_error()",
            errno: result.errno
          })
        });
        return;
      }

      if (result.socketError !== errnoCodes.NO_ERROR) {

        const wellKnownErrors = [
          errnoCodes.ECONNREFUSED,
          errnoCodes.ECONNRESET,
          errnoCodes.ETIMEDOUT,
        ];

        if (wellKnownErrors.includes(result.socketError)) {
          // in case of well known errors, we don't show operation in error message
          raiseErrorAndClose({
            error: errors.createErrorFromErrno({ errno: result.socketError })
          });
          return;
        }

        raiseErrorAndClose({
          error: errors.createErrorFromErrno({
            operation: "poll()",
            errno: result.socketError
          })
        });
        return;
      }

      raiseErrorAndClose({
        error: errors.createErrorFromErrno({
          operation: "poll()",
          errno: pollErrno
        })
      });
      return;
    }

    const { handeled: receiveHandled } = tryReceiveNext();
    if (receiveHandled) {
      maybeScheduleNextMicrotask();
      return;
    }

    const { handeled: sendHandled } = trySendNext();
    if (sendHandled) {
      maybeScheduleNextMicrotask();
      return;
    }

    maybeArmSenderDry();

    updatePollEvents();
  });

  // RFC 6458 6.1.9: subscribing to SCTP_SENDER_DRY_EVENT when nothing is left to send or retransmit brings the event at
  // once; otherwise it comes when the last DATA is acknowledged. So: once everything written has gone to the kernel,
  // turn it on, wait for one, turn it off.
  const maybeArmSenderDry = () => {
    if (dryWaiters.length === 0 || dryArmed || !connected || sendQueue.length > 0 || duplex.writableLength > 0) {
      return;
    }

    const { errno } = native.setsockopt_sctp_event({ fd, se_type: constants.SCTP_SENDER_DRY_EVENT, se_on: 1 });
    if (errno !== errnoCodes.NO_ERROR) {
      const error = errors.createErrorFromErrno({ operation: "setsockopt(SCTP_EVENT SCTP_SENDER_DRY_EVENT)", errno });
      const waiters = dryWaiters;
      dryWaiters = [];
      waiters.forEach(({ reject }) => reject(error));
      return;
    }

    dryArmed = true;
  };

  // The event is a wake-up, not the answer: it waits in the receive queue with the data, so one the kernel queued while
  // the socket was not read may be read after more was written. What is queued now says whether the sender is dry.
  const senderIsDry = () => {
    if (!dryArmed) {
      return;
    }

    const { errno, value } = native.getsockopt_wmem_queued({ fd });
    if (errno === errnoCodes.NO_ERROR && value > 0) {
      // still subscribed: the kernel sends another when the last of it is acknowledged
      return;
    }

    dryArmed = false;
    native.setsockopt_sctp_event({ fd, se_type: constants.SCTP_SENDER_DRY_EVENT, se_on: 0 });

    const waiters = dryWaiters;
    dryWaiters = [];
    waiters.forEach(({ resolve }) => resolve());
  };

  const maybeScheduleNextMicrotask = () => {
    if (scheduledNextMicrotask === undefined || !scheduledNextMicrotask.pending()) {
      scheduledNextMicrotask = microtaskScheduler.scheduleMicrotask(next);
    }
  };

  const pollHandle = pollerFactory.create({
    fd,

    callback: ({ status, events }) => {

      pollCallbacksSinceLastMicrotask += 1;

      if (pollCallbacksSinceLastMicrotask > 1) {
        // something went wrong, we need to make sure we won't get stuck
        // in a poll loop

        pollHandle.update({
          events: {
            readable: false,
            writable: false
          }
        });
        return;
      }

      const errno = -status;

      if (errno !== errnoCodes.NO_ERROR) {
        pollErrno = errno;
      }

      if (events.readable) {
        socketMaybeHasMore = true;
      }

      if (events.writable) {
        socketMaybeTakesMore = true;
      }

      maybeScheduleNextMicrotask();
    }
  });

  const updatePollEvents = () => {
    if (destroyed) {
      warnWithStackTrace({ message: "updatePollEvents called after destroy" });
      return;
    }

    let readable = false;
    let writable = false;

    if (!connected || (readRequested || shutdownRequested) && !remoteEnded) {
      readable = true;
    }

    if (connected && sendQueue.length > 0) {
      writable = true;
    }

    pollHandle.update({
      events: {
        readable,
        writable
      }
    });
  };

  // As net.Socket after connect (afterConnect) and for an accepted handle: start the first read, which takes no bytes,
  // so the socket reads into its buffer up to highWaterMark whether or not anyone listens for 'data' — and so learns
  // what the peer does (data, an end, an abort) and what the kernel says (notifications) without being read. Not when
  // the user paused it.
  const startReading = () => {
    if (!duplex.destroyed && !duplex.isPaused()) {
      duplex.read(0);
    }
  };

  const pushAndResetReadRequested = ({ data }) => {
    readRequested = false;
    return duplex.push(data);
  };

  const duplex = new nodeStreamModule.Duplex({
    allowHalfOpen: false,
    ...duplexOptions,

    read: () => {

      if (remoteEnded) {
        throw Error("BUG: read() called after ended");
      }

      mayPushData = true;
      readRequested = true;

      maybeScheduleNextMicrotask();
    },

    write: (chunk, encoding, callback) => {
      // Checked here, where the error can go to the write's callback: thrown from the send loop, an assertion ended the
      // process; and a sid too large for its 16-bit field was cut down to fit.
      const invalid = invalidSendInfo({ sid: chunk.sid, ppid: chunk.ppid });
      if (invalid !== undefined) {
        callback(Error(invalid));
        return;
      }

      const messageToSend = {
        message: chunk,

        sndinfo: {
          sid: chunk.sid || 0,
          ppid: chunk.ppid || 0,
          flags: 0,
          context: 0,
        },

        flags: 0,
      };

      // push due to performance reasons
      // immutable would be nicer though
      sendQueue.push({
        messageToSend,
        callback
      });

      maybeScheduleNextMicrotask();
    },

    final: (callback) => {

      assert.equal(sendQueue.length, 0, "BUG: sendQueue not empty on final");

      // in case there is a race an we already received the shutdown from remote
      if (!remoteEnded) {
        // Initiate the graceful shutdown with the writing side only (RFC 6458 section 4.1.7), as net.Socket's end()
        // half-closes: the socket reads on, the data the peer still sends arrives, and the read that returns 0 when
        // the association is gone ends it. SHUT_RDWR, until 1.0, made the kernel throw that data away (it is
        // acknowledged all the same) and the socket say 'close' as its SHUTDOWN went out.
        const { errno } = native.shutdown({ fd, how: constants.SHUT_WR });
        if (errno !== errnoCodes.NO_ERROR) {
          const error = errors.createErrorFromErrno({
            operation: "shutdown()",
            errno
          });

          callback(error);
          return;
        }
      }

      shutdownRequested = true;

      maybeScheduleNextMicrotask();

      callback();
    },

    destroy: (err, callback) => {
      destroyed = true;

      const waiters = dryWaiters;
      dryWaiters = [];
      waiters.forEach(({ reject }) => reject(err || Error("socket destroyed")));

      // destroy() closes the socket as net.Socket's does, with a plain close(): the kernel shuts the association down
      // and still delivers what it holds of this side's data — or aborts it if data the peer sent is left unread, as
      // TCP resets (sctp_close). Until 1.0 every destroy() without end() set SO_LINGER 0 and aborted, throwing that
      // data away. The abort is resetAndDestroy()'s, and an error's this module ends the socket on.
      if (abortOnClose) {
        const { errno } = native.setsockopt_linger({ fd, onoff: 1, linger: 0 });
        if (errno !== errnoCodes.NO_ERROR) {
          throw errors.createErrorFromErrno({
            operation: "setsockopt_linger()",
            errno
          });
        }
      }

      clearInterval(updateAddressIntervalHandle);

      pollHandle.close();
      native.close_fd({ fd });

      callback(err);
    }
  });

  const updateDuplexProperties = () => {
    duplex.connecting = !connected;
    duplex.readyState = connected ? "open" : "opening";
    duplex.pending = !connected;
  };

  updateDuplexProperties();

  const gatherLocalAddresses = () => {
    const localPrimary = socketCommon.getCurrentLocalPrimaryAddress({ native, fd });
    const localSockaddrs = socketCommon.getLocalAddresses({ native, fd });

    const localAddresses = localSockaddrs.map((sockaddr) => {
      return sockaddr.address;
    });

    const localFamily = localPrimary.family;
    const localPort = localPrimary.port;
    const localAddress = localPrimary.address;

    return {
      localFamily,
      localPort,
      localAddress,
      localAddresses,
    };
  };

  const gatherRemoteAddresses = () => {
    // family and port will never change
    const remoteFamily = initialRemoteAddress.family;
    const remotePort = initialRemoteAddress.port;

    const remotePrimary = socketCommon.getCurrentRemotePrimaryAddress({ native, fd });
    const remoteSockaddrs = socketCommon.getRemoteAddresses({ native, fd });

    let remoteAddresses = undefined;
    if (remoteSockaddrs !== undefined) {
      remoteAddresses = remoteSockaddrs.map((sockaddr) => {
        return sockaddr.address;
      });
    }

    return {
      remoteFamily,
      remotePort,
      remoteAddress: remotePrimary === undefined ? undefined : remotePrimary.address,
      remoteAddresses
    };
  };

  const determineRemoteAddressesToUse = ({ gatheredRemoteAddress, gatheredRemoteAddresses }) => {
    if (!connected) {
      // if we are not connected yet, the socket will not give us the remote addresses
      // the most sensible thing is to keep the initial remote address
      return {
        remoteAddress: initialRemoteAddress.address,
        remoteAddresses: [
          initialRemoteAddress.address
        ]
      };
    }

    if (gatheredRemoteAddress !== undefined && gatheredRemoteAddresses !== undefined) {

      if (gatheredRemoteAddresses.includes(gatheredRemoteAddress)) {

        // normal case
        // remote addresses could be gathered and report senseful data

        return {
          remoteAddress: gatheredRemoteAddress,
          remoteAddresses: gatheredRemoteAddresses
        };
      }

      // primary address is not in list of addresses
      // this could happen in rare cases, as the addresses are not fetch atomically
      // if this happens, we just keep the last state
    } else {
      // remote addresses couldn't be fully gathered
      // this is the case, if the socket is already disconnected, but
      // we haven't received the notification yet
      // if this happens, we just keep the last state
    }

    // fallback case is to always keep the last state
    return {
      remoteAddress: duplex.remoteAddress,
      remoteAddresses: duplex.remoteAddresses
    };
  };

  const updateAddressProperties = () => {
    const {
      localFamily,
      localPort,
      localAddress,
      localAddresses,
    } = gatherLocalAddresses();

    const {
      remoteFamily,
      remotePort,
      remoteAddress: gatheredRemoteAddress,
      remoteAddresses: gatheredRemoteAddresses,
    } = gatherRemoteAddresses();

    const {
      remoteAddress,
      remoteAddresses,
    } = determineRemoteAddressesToUse({
      gatheredRemoteAddress,
      gatheredRemoteAddresses
    });

    const arrayChanged = ({ a, b }) => {
      if (a === undefined && b === undefined) {
        return false;
      }

      if (a === undefined || b === undefined) {
        return true;
      }

      if (a.length !== b.length) {
        return true;
      }

      return a.some((elem) => {
        return !b.includes(elem);
      });
    };

    const localChanged = localAddress !== duplex.localAddress || arrayChanged({ a: localAddresses, b: duplex.localAddresses });
    const remoteChanged = remoteAddress !== duplex.remoteAddress || arrayChanged({ a: remoteAddresses, b: duplex.remoteAddresses });

    duplex.localFamily = localFamily;
    duplex.localPort = localPort;
    duplex.localAddress = localAddress;
    duplex.localAddresses = localAddresses;

    duplex.remoteFamily = remoteFamily;
    duplex.remotePort = remotePort;
    duplex.remoteAddress = remoteAddress;
    duplex.remoteAddresses = remoteAddresses;

    duplex.peerInfoByAddress = {};
    remoteAddresses.forEach((peerAddress) => {
      const peerInfo = socketCommon.retrievePeerAddressInfo({
        native,
        fd,
        peerAddress,
        remotePort: initialRemoteAddress.port
      });
      duplex.peerInfoByAddress[peerAddress] = peerInfo;
    });

    if (localChanged || remoteChanged) {
      duplex.emit("address-change");
    }

    duplex.emit("peer-info-update");
  };

  // Seed with initial remote address so the "keep the last state" fallback
  // in determineRemoteAddressesToUse has valid state on the first call
  duplex.remoteAddress = initialRemoteAddress.address;
  duplex.remoteAddresses = [initialRemoteAddress.address];

  updateAddressProperties();

  const updateAddressIntervalHandle = setInterval(() => {
    updateAddressProperties();
  }, addressGatherInterval);

  duplex.address = () => {
    return {
      address: duplex.localAddress,
      family: duplex.localFamily,
      port: duplex.localPort
    };
  };

  duplex.status = () => {
    if (destroyed) {
      throw Error("status called after destroy");
    }

    const { errno, info } = native.getsockopt_sctp_status({ fd });

    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({
        operation: "getsockopt_sctp_status()",
        errno
      });
    }

    const primary = sockaddrTranscoder.parse({ sockaddr: Buffer.from(info.spinfo_address) });

    return {
      state: Number(info.sstat_state),
      rwnd: Number(info.sstat_rwnd),
      unackdata: Number(info.sstat_unackdata),
      penddata: Number(info.sstat_penddata),
      numberOfIncomingStreams: Number(info.sstat_instrms),
      numberOfOutgoingStreams: Number(info.sstat_outstrms),
      fragmentationPoint: Number(info.sstat_fragmentation_point),
      primary: {
        address: primary.address,
        port: primary.port,
        state: Number(info.spinfo_state),
        cwnd: Number(info.spinfo_cwnd),
        srtt: Number(info.spinfo_srtt),
        rto: Number(info.spinfo_rto),
        mtu: Number(info.spinfo_mtu)
      }
    };
  };

  duplex.setNoDelay = (noDelay = true) => {
    if (destroyed) {
      throw Error("setNoDelay called after destroy");
    }

    if (typeof noDelay !== "boolean") {
      throw Error("noDelay must be a boolean");
    }

    const { errno } = native.setsockopt_nodelay({ fd, value: noDelay ? 1 : 0 });
    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({
        operation: "setsockopt_nodelay()",
        errno
      });
    }
  };

  // net.Socket#setTypeOfService: the whole TOS byte (DSCP in its upper six bits), an integer 0-255, stamped by the
  // kernel on every packet of the association from now on.
  duplex.setTypeOfService = (tos) => {
    if (destroyed) {
      throw Error("setTypeOfService called after destroy");
    }

    if (!socketCommon.isTypeOfService(tos)) {
      throw Error("tos must be an integer between 0 and 255");
    }

    const { errno } = native.setsockopt_ip_tos({ fd, value: tos });
    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({
        operation: "setsockopt_ip_tos()",
        errno
      });
    }

    return duplex;
  };

  // The protocol parameters the kernel holds for this socket, under the net.sctp.* sysctl names `timers` takes.
  duplex.getTimers = () => {
    if (destroyed) {
      throw Error("getTimers called after destroy");
    }

    const read = (operation, result) => {
      if (result.errno !== errnoCodes.NO_ERROR) {
        throw errors.createErrorFromErrno({ operation, errno: result.errno });
      }
      return result;
    };
    const rto = read("getsockopt(SCTP_RTOINFO)", native.getsockopt_sctp_rtoinfo({ fd }));
    const assoc = read("getsockopt(SCTP_ASSOCINFO)", native.getsockopt_sctp_associnfo({ fd }));
    const paddr = read("getsockopt(SCTP_PEER_ADDR_PARAMS)", native.getsockopt_sctp_peer_addr_params({ fd }));
    const init = read("getsockopt(SCTP_INITMSG)", native.getsockopt_sctp_initmsg({ fd }));

    return {
      rto_initial: rto.srto_initial,
      rto_min: rto.srto_min,
      rto_max: rto.srto_max,
      hb_interval: paddr.spp_hbinterval,
      path_max_retrans: paddr.spp_pathmaxrxt,
      association_max_retrans: assoc.sasoc_asocmaxrxt,
      max_init_retransmits: init.sinit_max_attempts
    };
  };

  // SO_RCVBUF / SO_SNDBUF as the kernel reports them: double what was asked, the payload's and its overhead (socket(7)).
  duplex.getBufferSizes = () => {
    if (destroyed) {
      throw Error("getBufferSizes called after destroy");
    }

    const { errno, rcvbuf, sndbuf } = native.getsockopt_buffer_sizes({ fd });
    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({ operation: "getsockopt(SO_RCVBUF/SO_SNDBUF)", errno });
    }

    return { rcvbuf, sndbuf };
  };

  // Chunk authentication (RFC 4895), the operations of RFC 6458 8.1.20-8.1.22 — what DTLS over SCTP (RFC 6083 4.8)
  // does with the key it exports. They throw on failure.
  const authKeyOperation = (name, operation, call) => {
    if (destroyed) {
      throw Error(`${name} called after destroy`);
    }

    const { errno } = call();
    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({ operation, errno });
    }

    return duplex;
  };

  const isKeyNumber = (id) => Number.isInteger(id) && id >= 0 && id <= 0xffff;

  // Set the endpoint-pair shared key with Shared Key Identifier id (adds or replaces); used for sending once active.
  duplex.setAuthKey = (id, key) => {
    if (!isKeyNumber(id)) {
      throw Error("key id must be an integer 0-65535");
    }

    return authKeyOperation("setAuthKey", "setsockopt(SCTP_AUTH_KEY)", () =>
      native.setsockopt_sctp_auth_key({ fd, keynumber: id, key: Buffer.from(key) }));
  };

  // Make id the key this end signs with.
  duplex.setActiveAuthKey = (id) => {
    if (!isKeyNumber(id)) {
      throw Error("key id must be an integer 0-65535");
    }

    return authKeyOperation("setActiveAuthKey", "setsockopt(SCTP_AUTH_ACTIVE_KEY)", () =>
      native.setsockopt_sctp_auth_active_key({ fd, keynumber: id }));
  };

  // Forget a key that is not the active one.
  duplex.deleteAuthKey = (id) => {
    if (!isKeyNumber(id)) {
      throw Error("key id must be an integer 0-65535");
    }

    return authKeyOperation("deleteAuthKey", "setsockopt(SCTP_AUTH_DELETE_KEY)", () =>
      native.setsockopt_sctp_auth_delete_key({ fd, keynumber: id }));
  };

  // Whether chunk authentication is in force on the association: both ends sent RANDOM, CHUNKS and HMAC-ALGO.
  Object.defineProperty(duplex, "authNegotiated", {
    enumerable: true,
    get: () => !destroyed && connected && socketCommon.peerAuthenticates({ native, fd })
  });

  // The chunk types the peer takes only authenticated, as it said in its CHUNKS parameter; undefined when it does not
  // take part in authentication.
  duplex.getPeerAuthChunks = () => {
    if (destroyed) {
      throw Error("getPeerAuthChunks called after destroy");
    }

    const { errno, chunks } = native.getsockopt_sctp_auth_chunks({ fd, peer: true });
    return errno === errnoCodes.NO_ERROR ? chunks : undefined;
  };

  // net.Socket#resetAndDestroy: aborts the association (ABORT via SO_LINGER 0, RFC 6458 section 8.1.4) and destroys
  // the stream — the peer gets an ABORT where destroy() would shut down, and what either side still holds is dropped.
  // Also after end(). A socket already destroyed is left as it is.
  duplex.resetAndDestroy = () => {
    if (!duplex.destroyed) {
      abortOnClose = true;
      duplex.destroy();
    }
    return duplex;
  };

  // Resolves once everything written so far has been acknowledged by the peer (SCTP_SENDER_DRY_EVENT, RFC 6458 6.1.9) —
  // what DTLS over SCTP waits for before a ChangeCipherSpec (RFC 6083 4.7). The event is read with the data: a socket
  // nobody reads from does not learn it.
  duplex.senderDry = () => {
    if (destroyed) {
      return Promise.reject(Error("senderDry called after destroy"));
    }

    return new Promise((resolve, reject) => {
      dryWaiters.push({ resolve, reject });
      maybeScheduleNextMicrotask();
    });
  };

  duplex.getTypeOfService = () => {
    if (destroyed) {
      throw Error("getTypeOfService called after destroy");
    }

    const { errno, value } = native.getsockopt_ip_tos({ fd });
    if (errno !== errnoCodes.NO_ERROR) {
      throw errors.createErrorFromErrno({
        operation: "getsockopt_ip_tos()",
        errno
      });
    }

    return value;
  };

  // An accepted socket is associated already: it starts reading at once, as net.Socket does with a handle.
  if (initiallyConnected) {
    startReading();
  }

  maybeScheduleNextMicrotask();

  return duplex;
};

module.exports = {
  create
};
