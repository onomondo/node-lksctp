/* eslint-disable max-statements */

const assert = require("node:assert");
const socketpairFactory = require("./lib/socketpair.js");
const { doesErrorRelateToCode } = require("./lib/error-util.js");

// make sure unhandeled rejections are thrown
process.on("unhandledRejection", (reason) => {
  throw reason;
});

const generatePseudoRandomBuffer = ({ size }) => {
  const result = Buffer.alloc(size);
  for (let i = 0; i < 1000; i += 1) {
    result[i] = i % 256;
  }
  return result;
};

const transmitAndShutdown = async ({ sender, receiver, packetsToSend }) => {
  let packetsReceived = [];

  await new Promise((resolve, reject) => {
    sender.on("error", (err) => {
      reject(err);
    });

    receiver.on("error", (err) => {
      reject(err);
    });

    receiver.on("data", (packetReceived) => {
      packetsReceived = [
        ...packetsReceived,
        packetReceived
      ];
    });

    receiver.on("end", () => {
      resolve();
    });

    receiver.resume();
    sender.resume();

    packetsToSend.forEach((packetToSend) => {
      sender.write(packetToSend);
    });

    sender.end();
  });

  return { packetsReceived };
};

const buffersEqual = ({ buffer1, buffer2 }) => {
  return Buffer.compare(buffer1, buffer2) === 0;
};

describe("socket", function () {
  this.timeout(20000);

  describe("pair", () => {
    it("should create a pair of connected sockets correctly", async () => {
      await socketpairFactory.withSocketpair({
        test: ({ server, client }) => {
          server;
          client;
        }
      });
    });
  });

  describe("status", () => {
    it("should allow to retrieve stcp status", async () => {
      await socketpairFactory.withSocketpair({
        test: ({ server, client }) => {
          // SCTP_STATUS (RFC 6458 section 8.2.1), on both ends of one association: each sees it established, and its
          // primary path is the other end's address and port. Until 1.0 the fields after fragmentationPoint were read
          // out of that address, which a check of "a number, not negative" did not notice.
          for (const [socket, peer] of [[server, client], [client, server]]) {
            const status = socket.status();

            // example (the server's end, Linux 7.0, loopback):
            //
            // status: {
            //   state: 4,
            //   rwnd: 106496,
            //   unackdata: 0,
            //   penddata: 0,
            //   numberOfIncomingStreams: 10,
            //   numberOfOutgoingStreams: 10,
            //   fragmentationPoint: 65484,
            //   primary: {
            //     address: "127.0.0.1",
            //     port: 33398,
            //     state: 2,
            //     cwnd: 131064,
            //     srtt: 0,
            //     rto: 3000,
            //     mtu: 65532
            //   }
            // }

            assert.strictEqual(status.state, 4); // SCTP_ESTABLISHED
            assert(status.rwnd > 0);
            assert.strictEqual(status.unackdata, 0);
            assert.strictEqual(status.penddata, 0);
            assert(status.numberOfIncomingStreams > 0);
            assert(status.numberOfOutgoingStreams > 0);
            assert(status.fragmentationPoint > 0);

            assert.strictEqual(status.primary.address, peer.localAddress);
            assert.strictEqual(status.primary.port, peer.localPort);
            assert.strictEqual(status.primary.state, 2); // SCTP_ACTIVE
            assert(status.primary.cwnd > 0);
            assert(status.primary.rto > 0);
            assert(status.primary.mtu > 0);
            assert.deepStrictEqual(Object.keys(status), [
              "state", "rwnd", "unackdata", "penddata",
              "numberOfIncomingStreams", "numberOfOutgoingStreams", "fragmentationPoint", "primary"
            ]);
          }
        }
      });
    });
  });

  describe("MIS / OS", () => {
    describe("client", () => {

      [
        { OS: 1 },
        { OS: 2 },
        { OS: 5 },
        { OS: 10 },
        { OS: 20 },
        { OS: 50 },
        { OS: 200 }
      ].forEach(({ OS }) => {
        it(`should set and negotiate number of outgoing streams to ${OS} correctly`, async () => {
          await socketpairFactory.withSocketpair({
            options: {
              client: {
                OS
              },

              server: {
                socket: {
                  // always accept more than OS
                  MIS: OS + 10
                }
              }
            },

            test: ({ server, client }) => {
              const serverStatus = server.status();
              assert.strictEqual(serverStatus.numberOfIncomingStreams, OS);

              const clientStatus = client.status();
              assert.strictEqual(clientStatus.numberOfOutgoingStreams, OS);
            }
          });
        });
      });

      [
        { MIS: 1 },
        { MIS: 2 },
        { MIS: 5 },
        { MIS: 10 },
        { MIS: 20 },
      ].forEach(({ MIS }) => {
        it(`should limit and negotiate number of incoming streams to ${MIS} correctly`, async () => {
          await socketpairFactory.withSocketpair({
            options: {
              client: {
                MIS
              },

              server: {
                socket: {
                  // always request more than MIS
                  OS: MIS + 10
                }
              }
            },

            test: ({ server, client }) => {
              const serverStatus = server.status();
              assert.strictEqual(serverStatus.numberOfOutgoingStreams, MIS);

              const clientStatus = client.status();
              assert.strictEqual(clientStatus.numberOfIncomingStreams, MIS);
            }
          });
        });
      });

    });

    describe("server", () => {
      [
        { OS: 1 },
        { OS: 2 },
        { OS: 5 },
        { OS: 10 },
        { OS: 20 },
        { OS: 50 },
        { OS: 200 }
      ].forEach(({ OS }) => {
        it(`should set and negotiate number of outgoing streams to ${OS} correctly`, async () => {
          await socketpairFactory.withSocketpair({
            options: {
              client: {
                // always accept more than OS
                MIS: OS + 10
              },

              server: {
                socket: {
                  OS
                }
              }
            },

            test: ({ server, client }) => {
              const serverStatus = server.status();
              assert.strictEqual(serverStatus.numberOfOutgoingStreams, OS);

              const clientStatus = client.status();
              assert.strictEqual(clientStatus.numberOfIncomingStreams, OS);
            }
          });
        });
      });

      [
        { MIS: 1 },
        { MIS: 2 },
        { MIS: 5 },
        { MIS: 10 },
        { MIS: 20 },
      ].forEach(({ MIS }) => {
        it(`should limit and negotiate number of incoming streams to ${MIS} correctly`, async () => {
          await socketpairFactory.withSocketpair({
            options: {
              client: {
                // always request more than MIS
                OS: MIS + 10
              },

              server: {
                socket: {
                  MIS
                }
              }
            },

            test: ({ server, client }) => {
              const serverStatus = server.status();
              assert.strictEqual(serverStatus.numberOfIncomingStreams, MIS);

              const clientStatus = client.status();
              assert.strictEqual(clientStatus.numberOfOutgoingStreams, MIS);
            }
          });
        });
      });
    });
  });

  describe("end()", () => {
    it("should keep reading until the peer has ended too: what the peer sent before our SHUTDOWN reached it arrives", async () => {
      // net.Socket's end() closes the writing side only, and the socket reads on until the peer's FIN. An SCTP socket
      // does the same with shutdown(SHUT_WR) (RFC 6458 section 4.1.7): the association goes into SHUTDOWN-PENDING and the
      // data the peer still sends is delivered. Until 1.0, end() called shutdown(SHUT_RDWR): the kernel acknowledged that
      // data and threw it away, and 'close' came as the SHUTDOWN went out.
      await socketpairFactory.withSocketpair({
        test: async ({ server, client }) => {
          let written = 0;
          let settled = 0;
          const allSettled = new Promise((resolve) => {
            for (let i = 0; i < 200; i += 1) {
              server.write(Buffer.alloc(1000, i), (err) => {
                if (!err) {
                  written += 1;
                }
                settled += 1;
                if (settled === 200) {
                  resolve();
                }
              });
            }
          });
          server.on("error", () => {});
          let received = 0;
          client.on("data", () => {
            received += 1;
          });
          const closed = new Promise((resolve) => client.once("close", resolve));
          // at the first message, with the rest on their way
          client.once("data", () => client.end());
          await Promise.all([closed, allSettled]);
          assert.ok(written > 0, "the server wrote nothing");
          assert.strictEqual(received, written, `${received} of the ${written} messages the server wrote arrived`);
        }
      });
    });
  });

  describe("destroy() and resetAndDestroy()", () => {
    it("should shut the association down on destroy(), as net.Socket closes: what the kernel took arrives, then 'end'", async () => {
      // net.Socket's destroy() is a plain close(): TCP sends what it holds and a FIN. An SCTP socket closed so shuts
      // the association down (RFC 9260 section 9.2). Until 1.0, destroy() without end() set SO_LINGER 0 and aborted:
      // the peer got ECONNRESET and lost what the kernel still held for it.
      await socketpairFactory.withSocketpair({
        test: async ({ server, client }) => {
          const count = 50;
          let received = 0;
          const ended = new Promise((resolve, reject) => {
            server.on("data", () => {
              received += 1;
            });
            server.on("error", reject);
            server.on("end", resolve);
          });
          await Promise.all(Array.from({ length: count }, (_, i) => new Promise((resolve, reject) => {
            client.write(Buffer.alloc(1000, i), (err) => (err ? reject(err) : resolve()));
          })));
          client.destroy();
          await ended;
          assert.strictEqual(received, count, `${received} of the ${count} messages arrived before the end`);
        }
      });
    });

    it("should abort the association on resetAndDestroy(), as net.Socket's resets", async () => {
      await socketpairFactory.withSocketpair({
        test: async ({ server, client }) => {
          const reset = new Promise((resolve, reject) => {
            server.on("error", (err) => {
              if (doesErrorRelateToCode({ error: err, code: "ECONNRESET" })) {
                resolve();
              } else {
                reject(err);
              }
            });
            server.on("end", () => reject(Error("unexpected graceful end")));
          });
          server.resume();
          assert.strictEqual(client.resetAndDestroy(), client);
          assert.strictEqual(client.destroyed, true);
          await reset;
          // a socket already destroyed is left as it is
          assert.strictEqual(client.resetAndDestroy(), client);
        }
      });
    });
  });

  describe("send / receive", () => {
    const sendAndReceiveTest = ({ sender, receiver, packetToSend }) => {
      return new Promise((resolve, reject) => {
        let writeCallbackCalled = false;
        let endCallbackCalled = false;
        let packetCorrectlyReceived = false;

        const maybeResolve = () => {
          if (!writeCallbackCalled) {
            return;
          }

          if (!endCallbackCalled) {
            return;
          }

          if (!packetCorrectlyReceived) {
            return;
          }

          resolve();
        };

        sender.write(packetToSend, (writeError) => {
          if (writeError) {
            reject(writeError);
          }

          writeCallbackCalled = true;
          maybeResolve();
        });

        sender.end(() => {
          endCallbackCalled = true;
          maybeResolve();
        });

        sender.on("error", (err) => {
          reject(err);
        });

        receiver.on("data", (packetReceived) => {
          if (!buffersEqual({ buffer1: packetReceived, buffer2: packetToSend })) {
            reject(Error("received packet does not match sent packet"));
            return;
          }

          packetCorrectlyReceived = true;
          maybeResolve();
        });

        receiver.on("error", (err) => {
          reject(err);
        });
      });
    };

    [
      { packetSize: 1 },
      { packetSize: 5 },
      { packetSize: 10 },
      { packetSize: 100 },
      { packetSize: 2000 },
      { packetSize: 30000 }
    ].forEach(({ packetSize }) => {
      it(`should send packets (${packetSize} bytes) from client to server correctly`, async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {

            const packetToSend = generatePseudoRandomBuffer({ size: packetSize });

            await sendAndReceiveTest({
              sender: client,
              receiver: server,
              packetToSend
            });
          }
        });
      });

      it(`should send packets (${packetSize} bytes) from server to client correctly`, async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {

            const packetToSend = generatePseudoRandomBuffer({ size: packetSize });

            await sendAndReceiveTest({
              sender: server,
              receiver: client,
              packetToSend
            });
          }
        });
      });
    });

    describe("shutdown", () => {

      const testGracefulShutdown = async ({ sender, receiver }) => {
        await new Promise((resolve, reject) => {
          sender.on("error", (err) => {
            reject(err);
          });

          receiver.on("error", (err) => {
            reject(err);
          });

          receiver.on("end", () => {
            resolve();
          });

          receiver.resume();
          sender.resume();

          sender.end();
        });
      };

      const testRemoteEndedErrorOnRemoteShutdown = async ({ sender, receiver }) => {
        await new Promise((resolve, reject) => {
          receiver.on("error", (err) => {
            reject(err);
          });

          sender.on("error", (err) => {
            if (err.message === "remote ended") {
              resolve();
            } else {
              reject(err);
            }
          });

          sender.on("end", () => {
            reject(Error("unexpected graceful end"));
          });

          receiver.end();

          const packetToSend = generatePseudoRandomBuffer({ size: 1000 });
          for (let i = 0; i < 10; i += 1) {
            sender.write(packetToSend);
          }

          sender.resume();
        });
      };

      it("should allow to shutdown the socket gracefully (client -> server)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testGracefulShutdown({
              sender: client,
              receiver: server
            });
          }
        });
      });

      it("should give EPIPE error when packets are queued on remote shutdown (client -> server)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testRemoteEndedErrorOnRemoteShutdown({
              sender: client,
              receiver: server
            });
          }
        });
      });

      it("should allow to shutdown the socket gracefully (server -> client)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testGracefulShutdown({
              sender: server,
              receiver: client
            });
          }
        });
      });

      it("should give EPIPE error when packets are queued on remote shutdown (server -> client)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testRemoteEndedErrorOnRemoteShutdown({
              sender: server,
              receiver: client
            });
          }
        });
      });

      it("should leave the shutdown to the kernel when a write is refused for it before the peer's end is read", async () => {
        // The peer ends while this side has data on its way to it and reads nothing (the user does not take what the
        // socket holds): the socket has not read the peer's end when the kernel refuses a write for the SHUTDOWN
        // (ESHUTDOWN, RFC 9260 section 9.2). Aborting then threw away what the kernel still held for the peer.
        await socketpairFactory.withSocketpair({
          options: {
            // the server stops reading at the client's first message
            server: { socket: { highWaterMark: 1024, sndbuf: 1 << 20 } },
            // the client holds little and reads nothing at first: the server's data waits in the server's kernel
            client: { highWaterMark: 1024, rcvbuf: 32768 }
          },
          test: async ({ server, client }) => {
            client.pause();
            let written = 0;
            for (let i = 0; i < 80; i += 1) {
              server.write(Buffer.alloc(1000, i), (err) => {
                if (!err) {
                  written += 1;
                }
              });
            }
            client.write(Buffer.alloc(2000, 1));
            client.end();
            await new Promise((resolve) => setTimeout(resolve, 300));

            const refused = new Promise((resolve) => server.once("error", resolve));
            server.write(Buffer.from("late"));
            const error = await refused;
            assert.ok(["ESHUTDOWN", "EPIPE"].includes(error.code), String(error));

            let received = 0;
            const outcome = new Promise((resolve) => {
              client.on("error", resolve);
              client.on("close", () => resolve(undefined));
            });
            client.on("data", () => {
              received += 1;
            });
            client.resume();
            assert.strictEqual(await outcome, undefined);
            assert.ok(written > 0, "the server wrote nothing");
            assert.strictEqual(received, written, `${received} of the ${written} messages the server wrote arrived`);
          }
        });
      });
    });

    describe("abort", () => {

      const testAbort = async ({ sender, receiver }) => {
        await new Promise((resolve, reject) => {
          sender.on("error", (err) => {
            reject(err);
          });

          receiver.on("error", (err) => {
            if (doesErrorRelateToCode({ error: err, code: "ECONNRESET" })) {
              resolve();
            } else {
              reject(err);
            }
          });

          receiver.on("end", () => {
            reject(Error("unexpected graceful end"));
          });

          receiver.resume();
          sender.resume();

          sender.resetAndDestroy();
        });
      };

      const testBrokenPipeErrorOnAbort = async ({ sender, receiver }) => {
        await new Promise((resolve, reject) => {
          receiver.on("error", (err) => {
            reject(err);
          });

          sender.on("error", (err) => {
            if (doesErrorRelateToCode({ error: err, code: "ECONNRESET" })) {
              resolve();
            } else {
              reject(err);
            }
          });

          sender.on("end", () => {
            reject(Error("unexpected graceful end"));
          });

          receiver.resetAndDestroy();

          const packetToSend = generatePseudoRandomBuffer({ size: 1000 });
          for (let i = 0; i < 10; i += 1) {
            sender.write(packetToSend);
          }

          sender.resume();
        });
      };

      it("should give ECONNRESET error when remote aborts (client -> server)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testAbort({
              sender: client,
              receiver: server
            });
          }
        });
      });

      it("should give ECONNRESET error when packets are queued on remote abort (client -> server)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testBrokenPipeErrorOnAbort({
              sender: client,
              receiver: server
            });
          }
        });
      });

      it("should give ECONNRESET error when remote aborts (server -> client)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testAbort({
              sender: server,
              receiver: client
            });
          }
        });
      });

      it("should give ECONNRESET error when packets are queued on remote abort (server -> client)", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            await testBrokenPipeErrorOnAbort({
              sender: server,
              receiver: client
            });
          }
        });
      });
    });

    describe("chunk attributes", () => {
      describe("ppid", () => {

        [
          { ppid: 0 },
          { ppid: 1 },
          { ppid: 2 },
        ].forEach(({ ppid }) => {
          it(`should transmit attribute ppid ${ppid} correctly`, async () => {
            await socketpairFactory.withSocketpair({
              test: async ({ server, client }) => {
                const packetToSend = generatePseudoRandomBuffer({ size: 1000 });
                packetToSend.ppid = ppid;

                const { packetsReceived } = await transmitAndShutdown({
                  sender: client,
                  receiver: server,
                  packetsToSend: [packetToSend]
                });

                assert.strictEqual(packetsReceived.length, 1);
                const packetReceived = packetsReceived[0];

                assert.strictEqual(packetReceived.ppid, ppid);
              }
            });
          });
        });
      });

      describe("sid", () => {
        [
          { sid: 0 },
          { sid: 1 },
          { sid: 2 },
        ].forEach(({ sid }) => {
          it(`should support sid ${sid} correctly`, async () => {
            await socketpairFactory.withSocketpair({
              test: async ({ server, client }) => {
                const packetToSend = generatePseudoRandomBuffer({ size: 1000 });
                packetToSend.sid = sid;

                const { packetsReceived } = await transmitAndShutdown({
                  sender: client,
                  receiver: server,
                  packetsToSend: [packetToSend]
                });

                assert.strictEqual(packetsReceived.length, 1);
                const packetReceived = packetsReceived[0];

                assert.strictEqual(packetReceived.sid, sid);
              }
            });
          });
        });
      });
    });

    describe("socket parameters", () => {
      it(`should support setNoDelay`, async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            server.setNoDelay(true);
            server.setNoDelay(false);

            client.setNoDelay(true);
            client.setNoDelay(false);

            server.destroy();
            client.destroy();
          }
        });
      });

      it(`should set the protocol parameters by their sysctl names, on both ends`, async () => {
        const timers = {
          rto_initial: 1000,
          rto_min: 500,
          rto_max: 4000,
          hb_interval: 3000,
          path_max_retrans: 2,
          association_max_retrans: 3,
          max_init_retransmits: 4
        };

        await socketpairFactory.withSocketpair({
          options: { server: { socket: { timers } }, client: { timers } },
          test: ({ server, client }) => {
            assert.deepStrictEqual(client.getTimers(), timers);
            // the accepted association starts from the listener's
            const accepted = server.getTimers();
            for (const key of ["rto_initial", "rto_min", "rto_max", "hb_interval", "path_max_retrans", "association_max_retrans"]) {
              assert.strictEqual(accepted[key], timers[key], key);
            }

            server.destroy();
            client.destroy();
          }
        });
      });

      it(`should cap the INIT's backoff at the most its 16-bit field holds when rto_max is above it`, () => {
        const native = require("../lib/native.js");
        const { createSocketWithOptions } = require("../lib/socket-common.js");
        const { error, fd } = createSocketWithOptions({ native, options: { timers: { rto_max: 120000 } } });
        assert.strictEqual(error, undefined);
        try {
          assert.strictEqual(native.getsockopt_sctp_rtoinfo({ fd }).srto_max, 120000);
          // 120000 cut to 16 bits would be 54464
          assert.strictEqual(native.getsockopt_sctp_initmsg({ fd }).sinit_max_init_timeo, 65535);
        } finally {
          native.close_fd({ fd });
        }
      });

      it(`should set the socket buffers`, async () => {
        await socketpairFactory.withSocketpair({
          options: { client: { rcvbuf: 65536, sndbuf: 65536 } },
          test: ({ server, client }) => {
            // the kernel reports double what it was asked (socket(7))
            assert.deepStrictEqual(client.getBufferSizes(), { rcvbuf: 131072, sndbuf: 131072 });

            server.destroy();
            client.destroy();
          }
        });
      });

      it(`should dial from the port it listens on with reusePort, and refuse a second association on that pair`, async () => {
        const lksctp = require("../lib/index.js");
        // the kernel picks the port for the first server; every socket after it takes that one
        let port = 0;
        const listening = (host, options) => new Promise((resolve, reject) => {
          const server = lksctp.createServer(options);
          server.once("error", reject);
          server.listen({ host, port, ...(options.listen || {}) }, () => resolve(server));
        });
        const dialled = (options) => new Promise((resolve) => {
          const socket = lksctp.connect({ port, ...options });
          socket.once("connect", () => resolve({ socket }));
          socket.once("error", (error) => resolve({ error }));
        });

        // Without it the port a server holds is the server's own.
        const alone = await listening("127.0.0.1", {});
        port = alone.address().port;
        const refused = await dialled({ host: "127.0.0.2", localAddress: "127.0.0.1", localPort: port });
        assert.ok(doesErrorRelateToCode({ error: refused.error, code: "EADDRINUSE" }), String(refused.error));
        alone.close();

        // With it on both, an end dials from its listening port, and the far server sees that port.
        const a = await listening("127.0.0.1", { reusePort: true });
        const b = await listening("127.0.0.2", { listen: { reusePort: true } });
        const accepted = new Promise((resolve) => b.once("connection", resolve));
        const out = await dialled({ host: "127.0.0.2", localAddress: "127.0.0.1", localPort: port, reusePort: true });
        assert.strictEqual(out.error, undefined, String(out.error));
        const there = await accepted;
        assert.strictEqual(there.remotePort, port);

        // The pair has its association: dialling it back is refused, and the one there carries on.
        const back = await dialled({ host: "127.0.0.1", localAddress: "127.0.0.2", localPort: port, reusePort: true });
        assert.strictEqual(back.error?.code, "EADDRNOTAVAIL", String(back.error));
        const received = new Promise((resolve) => there.once("data", resolve));
        out.socket.write(Buffer.from("ping"));
        assert.strictEqual(Buffer.from(await received).toString(), "ping");

        out.socket.destroy();
        there.destroy();
        a.close();
        b.close();
      });

      it(`should refuse a reusePort that is not a boolean`, () => {
        const lksctp = require("../lib/index.js");
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, reusePort: 1 }), /boolean/);
      });

      it(`should refuse timers it cannot set`, () => {
        const lksctp = require("../lib/index.js");
        const dial = (timers) => () => lksctp.connect({ host: "127.0.0.1", port: 1, timers });
        assert.throws(dial({ rtoInitial: 1000 }), /not one of/);
        assert.throws(dial({ hb_interval: 0 }), /positive integer/);
        assert.throws(dial({ rto_min: 5000, rto_max: 4000 }), /must not exceed/);
        assert.throws(dial({ rto_initial: 100, rto_min: 500 }), /must lie between/);
        // the counts are 16-bit fields, the times and buffer sizes 32-bit: nothing is cut down to fit
        assert.throws(dial({ association_max_retrans: 65536 }), /at most 65535/);
        assert.throws(dial({ path_max_retrans: 70000 }), /at most 65535/);
        assert.throws(dial({ max_init_retransmits: 65536 }), /at most 65535/);
        assert.throws(dial({ rto_max: 2 ** 31 }), /at most 2147483647/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, rcvbuf: -1 }), /positive integer/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, sndbuf: 2 ** 32 }), /at most 2147483647/);
      });

      it(`should mark both ends from the handshake on with the typeOfService option`, async () => {
        const dscpOf = (tos) => tos >> 2;

        await socketpairFactory.withSocketpair({
          options: {
            server: { socket: { typeOfService: 0x68 } },
            client: { typeOfService: 0xb8 }
          },
          test: ({ server, client }) => {
            // the accepted association is given the listener's TOS
            assert.strictEqual(dscpOf(server.getTypeOfService()), 26);
            assert.strictEqual(dscpOf(client.getTypeOfService()), 46);

            server.destroy();
            client.destroy();
          }
        });
      });

      it(`should set the typeOfService on each accepted association, and drop one the kernel refuses it on`, async () => {
        // A kernel may not copy IP_TOS from the listening socket to an accepted one (Linux 7.0 does, so the test above
        // cannot tell): the server sets it on each before 'connection'. The kernel's refusal is played.
        const lksctp = require("../lib/index.js");
        const native = require("../lib/native.js");
        const constants = require("../lib/constants.js");
        const setsockoptIpTos = native.setsockopt_ip_tos;
        const fds = [];
        native.setsockopt_ip_tos = (args) => {
          fds.push(args.fd);
          // the first is the listening socket's
          return fds.length === 1 ? setsockoptIpTos(args) : { errno: constants.errno.EINVAL };
        };

        const server = lksctp.createServer({ typeOfService: 0x68 });
        let client = undefined;
        try {
          const outcome = await new Promise((resolve) => {
            server.on("connection", () => resolve("connection"));
            server.on("drop", resolve);
            server.listen({ host: "127.0.0.1", port: 0 }, () => {
              client = lksctp.connect({ host: "127.0.0.1", port: server.address().port });
              client.on("error", () => {});
            });
          });
          assert.strictEqual(fds.length, 2);
          assert.notStrictEqual(fds[1], fds[0]);
          assert.match(outcome.reason, /typeOfService could not be set on the association: .*EINVAL/);
          assert.strictEqual(outcome.remoteAddress, "127.0.0.1");
        } finally {
          native.setsockopt_ip_tos = setsockoptIpTos;
          client?.destroy();
          server.close();
        }
      });

      it(`should refuse a typeOfService that is not a TOS byte`, () => {
        const lksctp = require("../lib/index.js");
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, typeOfService: 300 }), /between 0 and 255/);
      });

      it(`should support setTypeOfService and getTypeOfService`, async () => {
        // The low two bits are ECN, which the kernel keeps as it has them (ECT(0) on an SCTP socket): compare the DSCP.
        const dscpOf = (tos) => tos >> 2;

        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(dscpOf(client.getTypeOfService()), 0);

            // AF31, the DSCP GSMA IR.34 gives signalling: 26 << 2
            assert.strictEqual(client.setTypeOfService(0x68), client);
            assert.strictEqual(dscpOf(client.getTypeOfService()), 26);

            // EF
            server.setTypeOfService(0xb8);
            assert.strictEqual(dscpOf(server.getTypeOfService()), 46);

            assert.throws(() => client.setTypeOfService(256), /between 0 and 255/);
            assert.throws(() => client.setTypeOfService(-1), /between 0 and 255/);
            assert.throws(() => client.setTypeOfService(1.5), /between 0 and 255/);
            assert.throws(() => client.setTypeOfService("104"), /between 0 and 255/);

            server.destroy();
            client.destroy();
          }
        });
      });
    });

    describe("a socket nobody reads from", () => {
      // As net.Socket: it reads into its buffer from the start, up to highWaterMark, so it learns what the peer did —
      // data, an end, an abort — without a 'data' listener.
      const lksctp = require("../lib/index.js");

      const unreadPair = () => new Promise((resolve, reject) => {
        const server = lksctp.createServer();
        let client = undefined;
        server.on("connection", (conn) => resolve({ server, conn, client }));
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
          client = lksctp.connect({ host: "127.0.0.1", port: server.address().port });
          client.on("error", () => {});
        });
        setTimeout(() => reject(Error("no connection")), 3000).unref();
      });

      const learns = (socket, ms = 2000) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        socket.on("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });

      it("should learn that the peer aborted — client", async () => {
        const { server, conn, client } = await unreadPair();
        const closed = learns(client);
        conn.resetAndDestroy();
        assert.strictEqual(await closed, true, "the client did not learn the abort");
        server.close();
      });

      it("should learn that the peer aborted — accepted socket", async () => {
        const { server, conn, client } = await unreadPair();
        conn.on("error", () => {});
        const closed = learns(conn);
        client.resetAndDestroy();
        assert.strictEqual(await closed, true, "the accepted socket did not learn the abort");
        server.close();
      });

      it("should learn that the peer aborted before the server accepted the association", async () => {
        // A client that aborts at once (its ABORT in before the server's accept()): the accepted socket gets the
        // association already lost, with no error of its own to read.
        const server = lksctp.createServer();
        const outcome = new Promise((resolve) => {
          server.on("connection", (conn) => {
            let error = undefined;
            conn.on("error", (err) => {
              error = err;
            });
            conn.on("close", () => resolve(error));
          });
        });
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
          const client = lksctp.connect({ host: "127.0.0.1", port: server.address().port });
          client.on("error", () => {});
          client.resetAndDestroy();
        });
        let timer = undefined;
        const late = new Promise((resolve) => {
          timer = setTimeout(() => resolve("still open"), 3000);
        });
        const result = await Promise.race([outcome, late]);
        clearTimeout(timer);
        server.close();
        assert.notStrictEqual(result, "still open", "the accepted socket did not learn the abort");
        assert.ok(doesErrorRelateToCode({ error: result, code: "ECONNRESET" }), String(result));
      });

      it("should hold what the peer sent in its buffer", async () => {
        const { server, conn, client } = await unreadPair();
        conn.write(Buffer.from("unread"));
        const until = Date.now() + 2000;
        while (client.readableLength === 0 && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.strictEqual(client.readableLength, 6);
        assert.strictEqual(String(client.read()), "unread");
        conn.destroy();
        client.destroy();
        server.close();
      });
    });

    it("should run a socket's events in the async context it was made in", async () => {
      // The poller's callback is made through Node (napi_make_callback), as Node makes its own I/O callbacks: an
      // AsyncLocalStorage store around connect() is the client's, one around listen() the server's and its sockets'.
      const { AsyncLocalStorage } = require("node:async_hooks");
      const lksctp = require("../lib/index.js");
      const storage = new AsyncLocalStorage();
      const seen = {};

      const server = lksctp.createServer();
      const done = new Promise((resolve, reject) => {
        storage.run("listen()", () => {
          server.on("connection", (connection) => {
            seen.connection = storage.getStore();
            connection.on("data", () => {
              seen.acceptedData = storage.getStore();
              connection.write(Buffer.from("pong"));
            });
            connection.on("error", reject);
          });
          server.listen({ host: "127.0.0.1", port: 0 }, () => {
            storage.run("connect()", () => {
              const client = lksctp.connect({ host: "127.0.0.1", port: server.address().port });
              client.on("connect", () => {
                seen.connect = storage.getStore();
                client.write(Buffer.from("ping"));
              });
              client.on("data", () => {
                seen.clientData = storage.getStore();
                client.end();
              });
              client.on("close", () => {
                seen.close = storage.getStore();
                resolve();
              });
              client.on("error", reject);
            });
          });
        });
      });

      await done;
      server.close();
      assert.deepStrictEqual(seen, {
        connection: "listen()",
        acceptedData: "listen()",
        connect: "connect()",
        clientData: "connect()",
        close: "connect()"
      });
    });

    describe("messages larger than a receive", () => {
      // A message the receive window cannot hold whole is handed up in parts (partial delivery, RFC 6458 8.1.21), and
      // one larger than the buffer a receive reads into comes in several reads: either way only the last part carries
      // MSG_EOR, and the message is to be given to the user whole.
      for (const { size, rcvbuf } of [
        { size: 64 * 1024, rcvbuf: 32768 },
        { size: 300 * 1024, rcvbuf: 32768 },
        { size: 200 * 1024, rcvbuf: undefined }
      ]) {
        it(`should give a ${size >> 10} KB message whole${rcvbuf ? ` to a ${rcvbuf >> 10} KB receive buffer` : ""}`, async function () {
          this.timeout(15000);
          // The kernel takes a message only whole into the sender's buffer (larger than SO_SNDBUF is EMSGSIZE), so the
          // sender asks for one that holds it; it gets double what it asks, capped at net.core.wmem_max (socket(7)).
          await socketpairFactory.withSocketpair({
            options: { server: { socket: rcvbuf ? { rcvbuf } : {} }, client: { sndbuf: size } },
            test: async ({ server, client }) => {
              if (client.getBufferSizes().sndbuf < size) {
                this.skip(); // net.core.wmem_max is too small here for a buffer that holds the message
              }
              const message = Buffer.alloc(size);
              for (let i = 0; i < size; i += 1) {
                message[i] = (i * 7) & 0xff;
              }
              message.sid = 1;
              message.ppid = 46;
              const received = [];
              server.on("data", (data) => received.push(data));
              client.write(message);
              client.write(Buffer.from("after"));
              const until = Date.now() + 10000;
              while (received.length < 2 && Date.now() < until) {
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              assert.strictEqual(received.length, 2);
              assert.ok(received[0].equals(message), "the message arrived altered");
              assert.strictEqual(received[0].sid, 1);
              assert.strictEqual(received[0].ppid, 46);
              assert.strictEqual(String(received[1]), "after");

              server.destroy();
              client.destroy();
            }
          });
        });
      }

      it("should drop the parts of a message whose partial delivery the kernel aborted", async () => {
        // A peer that abandons a message the kernel is handing up in parts — PR-SCTP's FORWARD TSN (RFC 3758) — makes
        // the kernel say SCTP_PARTIAL_DELIVERY_ABORTED (RFC 6458 section 6.1.5) after the parts it gave. This module
        // sends with no PR-SCTP policy, so the receive is played: a part without MSG_EOR, the notification, and then
        // what the peer really sends.
        const os = require("node:os");
        const native = require("../lib/native.js");
        const constants = require("../lib/constants.js");

        // struct sctp_pdapi_event: type, flags, length, indication (0, SCTP_PARTIAL_DELIVERY_ABORTED), stream, seq, id
        const pdapiAborted = Buffer.alloc(24);
        const littleEndian = os.endianness() === "LE";
        const view = new DataView(pdapiAborted.buffer, pdapiAborted.byteOffset, pdapiAborted.length);
        view.setUint16(0, constants.SCTP_PARTIAL_DELIVERY_EVENT, littleEndian);
        view.setUint32(4, pdapiAborted.length, littleEndian);

        const played = [
          { bytes: Buffer.alloc(1000, 0xaa), flags: 0, rcvinfo: { sid: 0, ssn: 0, flags: 0, ppid: 0, context: 0 } },
          { bytes: pdapiAborted, flags: constants.MSG_NOTIFICATION | constants.MSG_EOR }
        ];

        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            const received = [];
            server.on("data", (data) => received.push(data));

            const sctpRecvv = native.sctp_recvv;
            let playedOn = undefined;
            native.sctp_recvv = (args) => {
              playedOn = playedOn ?? args.fd;
              if (args.fd !== playedOn || played.length === 0) {
                return sctpRecvv(args);
              }
              const { bytes, flags, rcvinfo } = played.shift();
              bytes.copy(args.messageBuffer);
              return { errno: 0, bytesReceived: bytes.length, flags, rcvinfo };
            };

            try {
              client.write(Buffer.from("after"));
              const until = Date.now() + 2000;
              while (received.length === 0 && Date.now() < until) {
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            } finally {
              native.sctp_recvv = sctpRecvv;
            }

            assert.strictEqual(played.length, 0, "the receive was not played");
            assert.deepStrictEqual(received.map(String), ["after"]);

            server.destroy();
            client.destroy();
          }
        });
      });
    });

    describe("maxMessageSize", () => {
      // A peer that sends one message without end would otherwise take all memory: past maxMessageSize the association
      // is aborted with EMSGSIZE, whether the message came in one read or in parts.
      for (const { size, maxMessageSize } of [
        { size: 2000, maxMessageSize: 1000 },
        { size: 200 * 1024, maxMessageSize: 100 * 1024 }
      ]) {
        it(`should refuse a ${size}-byte message over a maxMessageSize of ${maxMessageSize}`, async function () {
          this.timeout(10000);
          await socketpairFactory.withSocketpair({
            options: { server: { socket: { maxMessageSize } }, client: { sndbuf: size } },
            test: async ({ server, client }) => {
              if (client.getBufferSizes().sndbuf < size) {
                this.skip(); // net.core.wmem_max is too small here for a buffer that holds the message
              }
              // the peer learns it at once: the association is aborted, not shut down
              const reset = new Promise((resolve) => client.once("error", resolve));
              const received = [];
              server.on("data", (data) => received.push(data));
              const failed = new Promise((resolve) => server.once("error", resolve));
              client.write(Buffer.alloc(size));
              const error = await failed;
              assert.strictEqual(error.code, "EMSGSIZE");
              assert.match(error.message, new RegExp(`longer than maxMessageSize \\(${maxMessageSize} bytes\\)`));
              assert.strictEqual(received.length, 0);
              assert.strictEqual((await reset).code, "ECONNRESET");
              client.destroy();
            }
          });
        });
      }

      it("should refuse a maxMessageSize that is not a positive integer", () => {
        const lksctp = require("../lib/index.js");
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, maxMessageSize: 0 }), /maxMessageSize must be/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, maxMessageSize: "1" }), /maxMessageSize must be/);
      });
    });

    it("should say why a message larger than the send buffer is refused", async () => {
      await socketpairFactory.withSocketpair({
        options: { client: { sndbuf: 32768 } },
        test: async ({ client }) => {
          const { sndbuf } = client.getBufferSizes();
          const failed = new Promise((resolve) => client.once("error", resolve));
          client.write(Buffer.alloc(sndbuf + 1));
          const error = await failed;
          assert.strictEqual(error.code, "EMSGSIZE");
          assert.match(error.message, new RegExp(`Message too long — a message of ${sndbuf + 1} bytes, .*SO_SNDBUF ${sndbuf} bytes`));
        }
      });
    });

    describe("chunk authentication (RFC 4895)", () => {
      const fs = require("node:fs");
      const lksctp = require("../lib/index.js");

      // the host's default for sockets that do not ask: AUTH on for every SCTP socket when 1
      const hostAuthEnabled = () => {
        try {
          return fs.readFileSync("/proc/sys/net/sctp/auth_enable", "utf8").trim() === "1";
        } catch {
          return false;
        }
      };

      const nextMessage = (socket, ms) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), ms);
        socket.once("data", (data) => {
          clearTimeout(timer);
          resolve(data);
        });
      });

      // a listener and one client with the options given; resolves { server, client, connection } or the error/drop
      const pair = ({ serverOptions, clientOptions }) => new Promise((resolve) => {
        const server = lksctp.createServer(serverOptions);
        const outcome = { server };
        const done = (key, value) => {
          if (outcome.done) {
            return;
          }
          outcome.done = true;
          outcome[key] = value;
          resolve(outcome);
        };
        server.on("connection", (connection) => {
          outcome.connection = connection;
          if (outcome.client) {
            done("ok", true);
          }
        });
        server.on("drop", (info) => done("drop", info));
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
          const client = lksctp.connect({ host: "127.0.0.1", port: server.address().port, ...clientOptions });
          outcome.socket = client;
          client.on("connect", () => {
            outcome.client = client;
            if (outcome.connection) {
              done("ok", true);
            }
          });
          client.on("error", (error) => done("clientError", error));
        });
        setTimeout(() => done("timeout", true), 3000).unref();
      });

      const close = ({ server, socket, connection }) => {
        connection?.destroy();
        socket?.destroy();
        server.close();
      };

      it("should negotiate authentication when both ends ask for it", async () => {
        await socketpairFactory.withSocketpair({
          options: {
            server: { socket: { auth: { chunks: [0x00, 0xc0] } } },
            client: { auth: { chunks: [0x00] } }
          },
          test: ({ server, client }) => {
            assert.strictEqual(client.authNegotiated, true);
            assert.strictEqual(server.authNegotiated, true);
            // what each end asked the other to authenticate
            assert.deepStrictEqual(client.getPeerAuthChunks(), [0x00, 0xc0]);
            assert.deepStrictEqual(server.getPeerAuthChunks(), [0x00]);

            server.destroy();
            client.destroy();
          }
        });
      });

      it("should not authenticate when neither end asks", async function () {
        if (hostAuthEnabled()) {
          this.skip();
        }
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(client.authNegotiated, false);
            assert.strictEqual(client.getPeerAuthChunks(), undefined);
            server.destroy();
            client.destroy();
          }
        });
      });

      it("should carry DATA under a shared key and discard it under a different one", async () => {
        await socketpairFactory.withSocketpair({
          options: { server: { socket: { auth: {} } }, client: { auth: {} } },
          test: async ({ server, client }) => {
            const key = Buffer.alloc(64, 0x5a);
            client.setAuthKey(1, key).setActiveAuthKey(1);
            server.setAuthKey(1, key).setActiveAuthKey(1);
            client.deleteAuthKey(0);
            server.deleteAuthKey(0);
            assert.throws(() => client.deleteAuthKey(1), /EINVAL/); // the active key
            assert.throws(() => client.setAuthKey(70000, key), /0-65535/);

            const arrived = nextMessage(server, 1000);
            client.write(Buffer.from("under key 1"));
            assert.strictEqual(String(await arrived), "under key 1");

            // RFC 4895 6.3: a receiver that does not hold the key the sender signs with discards the DATA silently
            client.setAuthKey(2, Buffer.alloc(64, 0xa5)).setActiveAuthKey(2);
            const lost = nextMessage(server, 700);
            client.write(Buffer.from("under key 2"));
            assert.strictEqual(await lost, undefined);

            server.destroy();
            client.destroy();
          }
        });
      });

      it("should refuse a peer that does not authenticate when auth is required — client side", async function () {
        if (hostAuthEnabled()) {
          this.skip();
        }
        const outcome = await pair({ serverOptions: {}, clientOptions: { auth: {} } });
        assert.ok(outcome.clientError, `expected an error, got ${Object.keys(outcome)}`);
        assert.match(outcome.clientError.message, /SCTP-AUTH required/);
        close(outcome);
      });

      it("should refuse a peer that does not authenticate when auth is required — server side", async function () {
        if (hostAuthEnabled()) {
          this.skip();
        }
        const outcome = await pair({ serverOptions: { auth: {} }, clientOptions: {} });
        assert.ok(outcome.drop, `expected 'drop', got ${Object.keys(outcome)}`);
        assert.match(outcome.drop.reason, /SCTP-AUTH required/);
        assert.strictEqual(outcome.drop.remoteAddress, "127.0.0.1");
        assert.strictEqual(outcome.connection, undefined);
        close(outcome);
      });

      it("should take a peer that does not authenticate when auth is not required", async function () {
        if (hostAuthEnabled()) {
          this.skip();
        }
        const outcome = await pair({ serverOptions: {}, clientOptions: { auth: { required: false } } });
        assert.ok(outcome.ok, `expected a connection, got ${Object.keys(outcome)}`);
        assert.strictEqual(outcome.client.authNegotiated, false);
        close(outcome);
      });

      it("should refuse auth options it cannot set", () => {
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, auth: 1 }), /auth must be an object/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, auth: { chunks: [256] } }), /0-255/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, auth: { required: "yes" } }), /boolean/);
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, auth: { hmacs: [0] } }), /1-65535/);
      });

      it("should hand the kernel the HMAC identifiers given, which refuses a list without SHA-1", async () => {
        // RFC 4895 section 6.1: HMAC-SHA-1 is mandatory to support, and the kernel takes no list without it (EINVAL)
        const dial = (hmacs) => new Promise((resolve) => {
          const socket = lksctp.connect({ host: "127.0.0.1", port: 1, auth: { hmacs } });
          socket.once("error", resolve);
        });
        const refused = await dial([3]);
        assert.strictEqual(refused.code, "EINVAL");
        assert.match(refused.message, /SCTP_HMAC_IDENT/);
        // taken, the list gets as far as the dial: nobody listens there
        assert.strictEqual((await dial([3, 1])).code, "ECONNREFUSED");
      });
    });

    describe("senderDry (SCTP_SENDER_DRY_EVENT)", () => {
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const settled = (promise) => {
        const state = { done: false };
        const done = () => {
          state.done = true;
        };
        promise.then(done, done);
        return state;
      };

      // The event comes in the receive queue with the data. A socket whose buffer is full stops reading, and an event
      // the kernel queued behind what it holds waits there; read after more was written, it must not resolve a later
      // senderDry().
      it("should not be resolved by an event queued before what it waits for was written", async function () {
        // the kernel opens a 32 KB receive window slowly: some 2 s for the 256 KB below
        this.timeout(15000);
        await socketpairFactory.withSocketpair({
          options: {
            // the server takes little: what the client sends next stays unacknowledged until the server is read
            server: { socket: { rcvbuf: 32768 } },
            // the client holds little: past 1 KB in its buffer it stops reading
            client: { sndbuf: 4 << 20, highWaterMark: 1024 }
          },
          test: async ({ server, client }) => {
            // fill the client's buffer, so the rest waits in its kernel's receive queue, unread
            for (let i = 0; i < 8; i += 1) {
              server.write(Buffer.alloc(8192, i));
            }
            await delay(200);

            // nothing in flight: the kernel queues the event at once, behind the data the client does not read
            const first = settled(client.senderDry());
            await delay(100);
            assert.strictEqual(first.done, false, "the event was read past a full buffer");

            // messages smaller than the server's receive buffer, so each arrives whole
            for (let i = 0; i < 16; i += 1) {
              client.write(Buffer.alloc(16384, i));
            }
            await delay(200);
            const second = client.senderDry();
            const secondState = settled(second);

            // the client reads now, and the event from before the 256 KB with it
            client.on("data", () => {});
            await delay(500);
            assert.strictEqual(secondState.done, false, "senderDry resolved with 256 KB unacknowledged");

            server.on("data", () => {});
            let timer = undefined;
            const late = new Promise((resolve, reject) => {
              timer = setTimeout(() => reject(Error("senderDry did not resolve after the peer read")), 10000);
            });
            await Promise.race([second, late]);
            clearTimeout(timer);
            assert.strictEqual(first.done, true);

            server.destroy();
            client.destroy();
          }
        });
      });

      it("should resolve at once when nothing is in flight, and after what was written is acknowledged", async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            const received = [];
            server.on("data", (data) => received.push(data));
            client.on("data", () => {});

            const idle = Date.now();
            await client.senderDry();
            assert.ok(Date.now() - idle < 500, "idle senderDry took too long");

            const written = [];
            for (let i = 0; i < 200; i += 1) {
              client.write(Buffer.alloc(1000, i), () => written.push(i));
            }
            await client.senderDry();
            // everything written went out and was acknowledged: every write callback ran, the peer's kernel has it all
            assert.strictEqual(written.length, 200);
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.strictEqual(received.length, 200);

            // again, and two at once
            client.write(Buffer.from("once more"));
            await Promise.all([client.senderDry(), client.senderDry()]);

            server.destroy();
            client.destroy();
            await assert.rejects(client.senderDry(), /after destroy/);
          }
        });
      });
    });
  });
});
