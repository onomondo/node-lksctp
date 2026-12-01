const lksctp = require("../lib/index.js");
const socketpairFactory = require("./lib/socketpair.js");
const assert = require("node:assert");
const net = require("node:net");
const events = require("node:events");
const nodeFs = require("node:fs");

const assertIsValidPortNumber = (value) => {
  assert.strictEqual(typeof value, "number");
  assert(!Number.isNaN(value));
  assert(Number.isInteger(value));
  assert(value > 0 && value < 65536);
};

const assertIsIPAddress = (value) => {
  assert(net.isIP(value));
};

describe("api", () => {
  // eslint-disable-next-line max-statements
  describe("server", () => {
    it("should support createServer with no arguments", () => {
      const server = lksctp.createServer();
      server.close();
    });

    it("should support createServer with only a callback argument", () => {
      const server = lksctp.createServer(() => {

      });
      server.close();
    });

    it("should support createServer with only an options object", () => {
      const server = lksctp.createServer({});
      server.close();
    });

    it("should support createServer with an options object and a callback argument", () => {
      const server = lksctp.createServer({}, () => {

      });
      server.close();
    });

    it("should support listen with only an options object", () => {
      const server = lksctp.createServer();
      server.listen({
        port: 0
      });
      server.close();
    });

    it("should support listen with an options object and a callback argument", () => {
      const server = lksctp.createServer();
      server.listen({
        port: 0
      }, () => {

      });
      server.close();
    });

    it("should support listen with a positional port (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0);
      server.close();
    });

    it("should support listen with a positional port and host (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0, "127.0.0.1");
      server.close();
    });

    it("should support listen with a positional port and a callback argument (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0, () => {

      });
      server.close();
    });

    it("should emit 'listening' asynchronously so a listener attached after listen() still fires", async () => {
      const server = lksctp.createServer();
      try {
        server.listen(0);
        // once() attaches only after listen() has returned; a synchronous emit
        // would be missed. Parity with net.Server / node-sctp.
        await events.once(server, "listening");
      } finally {
        server.close();
      }
    });

    it("should support a positional port and backlog (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0, 128);
      server.close();
    });

    it("should support the full positional form: port, host, backlog and callback", () => {
      const server = lksctp.createServer();
      server.listen(0, "127.0.0.1", 128, () => {

      });
      server.close();
    });

    it("should throw when listen() is called with no arguments", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen();
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "at least one argument is required";
      });
    });

    it("should throw when an options object is passed with extra arguments", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: 0 }, {});
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "invalid number of arguments";
      });
    });

    it("should throw on a positional argument that is neither host nor backlog", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen(0, {});
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "invalid listen() argument";
      });
    });

    // A caller that forwards an optional host — `listen(port, opts.host)` with
    // nothing configured — hands over undefined, and net binds it as if the
    // argument were absent. node-diameter and node-stp are both written that
    // way, so these are the forms the ecosystem actually calls.
    it("should treat an undefined host as an absent one (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0, undefined);
      server.close();
    });

    it("should treat a null host as an absent one (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen(0, null);
      server.close();
    });

    it("should accept an undefined host followed by a callback", async () => {
      const server = lksctp.createServer();
      try {
        await new Promise((resolve, reject) => {
          server.listen(0, undefined, () => {
            resolve();
          });

          server.on("error", reject);
        });
      } finally {
        server.close();
      }
    });

    it("should accept undefined in every optional positional slot", () => {
      const server = lksctp.createServer();
      server.listen(0, undefined, undefined);
      server.close();
    });

    // The same holds after an options object: listen(options, opts.callback)
    // with no callback configured. It used to be refused as an extra argument
    // while listen(port, undefined) was accepted.
    it("should treat an undefined callback after the options object as an absent one", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0 }, undefined);
      server.close();
    });

    it("should treat a null callback after the options object as an absent one", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0 }, null);
      server.close();
    });

    it("should accept an undefined slot between the options object and a callback", async () => {
      const server = lksctp.createServer();
      try {
        await new Promise((resolve, reject) => {
          server.listen({ port: 0 }, undefined, () => {
            resolve();
          });

          server.on("error", reject);
        });
      } finally {
        server.close();
      }
    });

    it("should still refuse a null port rather than skip over it to the host", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen(null, "127.0.0.1");
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    it("should treat host: undefined in the options object as an absent host", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0, host: undefined });
      server.close();
    });

    it("should treat host: null in the options object as an absent host", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0, host: null });
      server.close();
    });

    it("should not read a null host as a conflict with localAddresses", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0, host: null, localAddresses: ["127.0.0.1"] });
      server.close();
    });

    // The rest of net's Server surface: a `listening` flag, an address() that
    // answers null rather than throwing, a close() that takes a callback and
    // emits 'close', a listen() callback that is a 'listening' listener like
    // net's — asynchronous, and never handed an error — and methods that answer
    // with the server so calls chain.
    it("should report listening around listen() and close()", () => {
      const server = lksctp.createServer();

      assert.strictEqual(server.listening, false);

      server.listen({ port: 0 });
      assert.strictEqual(server.listening, true);

      server.close();
      assert.strictEqual(server.listening, false);
    });

    it("should answer null from address() while not listening", () => {
      const server = lksctp.createServer();

      assert.strictEqual(server.address(), null);

      server.listen({ port: 0 });
      assert.notStrictEqual(server.address(), null);

      server.close();
      assert.strictEqual(server.address(), null);
    });

    it("should answer with the server from listen() and close()", () => {
      const server = lksctp.createServer();

      assert.strictEqual(server.listen({ port: 0 }), server);
      assert.strictEqual(server.close(), server);
    });

    // A net.Server is an EventEmitter, and callers treat it as one: events.once()
    // removes its listeners when 'error' wins, which a server exposing only
    // on() and once() answered with "emitter.removeListener is not a function".
    it("should be an EventEmitter, as net.Server is", () => {
      const server = lksctp.createServer();

      assert.ok(server instanceof events.EventEmitter);
    });

    it("should stop calling a listener removed with off()", () => {
      const server = lksctp.createServer();
      let calls = 0;
      const listener = () => {
        calls += 1;
      };

      server.on("connection", listener);
      server.emit("connection");
      server.off("connection", listener);
      server.emit("connection");

      assert.strictEqual(calls, 1);
      assert.strictEqual(server.listenerCount("connection"), 0);
    });

    it("should let events.once() reject on 'error' while it waits for 'listening'", async () => {
      const server = lksctp.createServer();
      const failure = Error("bind failed");

      const listening = events.once(server, "listening");
      server.emit("error", failure);

      await assert.rejects(listening, failure);
    });

    it("should emit 'close' and run the close() callback", async () => {
      const server = lksctp.createServer();
      server.listen({ port: 0 });

      const closeEvent = events.once(server, "close");

      const closeError = await new Promise((resolve) => {
        server.close(resolve);
      });

      await closeEvent;
      assert.strictEqual(closeError, undefined);
    });

    it("should hand the close() callback an error when nothing was listening", async () => {
      const server = lksctp.createServer();

      const closeError = await new Promise((resolve) => {
        server.close(resolve);
      });

      assert.strictEqual(closeError.message, "server is not running");
    });

    it("should not throw on a second close()", () => {
      const server = lksctp.createServer();
      server.listen({ port: 0 });
      server.close();
      server.close();
    });

    it("should run the listen() callback with no arguments", async () => {
      const server = lksctp.createServer();

      try {
        const args = await new Promise((resolve, reject) => {
          server.listen(0, (...callbackArgs) => {
            resolve(callbackArgs);
          });

          server.on("error", reject);
        });

        assert.deepStrictEqual(args, []);
      } finally {
        server.close();
      }
    });

    it("should not run the listen() callback when the bind fails", async () => {
      const requestedPort = 12345;

      const holder = lksctp.createServer();
      holder.listen({ port: requestedPort });

      const server = lksctp.createServer();
      let callbackRan = false;

      try {
        const error = await new Promise((resolve, reject) => {
          server.on("error", resolve);

          server.listen({ port: requestedPort }, () => {
            callbackRan = true;
            reject(Error("the listen() callback ran on a failed bind"));
          });
        });

        assert.strictEqual(error.code, "EADDRINUSE");
        assert.strictEqual(callbackRan, false);
        assert.strictEqual(server.listening, false);
      } finally {
        server.close();
        holder.close();
      }
    });

    // A failed bind is reported the way net reports it: on the next tick, so a
    // handler attached after listen() returns still gets it. Emitted inside
    // listen(), it reached only handlers attached before the call, and
    // `server.listen(port, host); await events.once(server, "listening")`
    // — node-mobile-machinery's shape — waited forever on a port in use.
    const withPortInUse = async (test) => {
      const holder = lksctp.createServer();
      holder.listen({ port: 0 });
      await events.once(holder, "listening");

      try {
        await test({ port: holder.address().port });
      } finally {
        holder.close();
      }
    };

    it("should let events.once() reject when the bind fails", async () => {
      await withPortInUse(async ({ port }) => {
        const server = lksctp.createServer();

        try {
          server.listen(port);

          await assert.rejects(events.once(server, "listening"), (error) => {
            return error.code === "EADDRINUSE";
          });
        } finally {
          server.close();
        }
      });
    });

    it("should hand a bind error to a handler attached after listen()", async () => {
      await withPortInUse(async ({ port }) => {
        const server = lksctp.createServer();

        try {
          server.listen({ port });

          const [error] = await events.once(server, "error");
          assert.strictEqual(error.code, "EADDRINUSE");
          assert.strictEqual(server.listening, false);
        } finally {
          server.close();
        }
      });
    });

    // The socket options survive as far as listen(), which reads them to build
    // the socket — an options argument that was dropped for a null shows up
    // there and nowhere earlier, so each of these has to bind to prove anything.
    it("should support createServer with undefined options and a connection listener", () => {
      const server = lksctp.createServer(undefined, () => {

      });
      server.listen(0);
      server.close();
    });

    it("should support createServer with null options and a connection listener", () => {
      const server = lksctp.createServer(null, () => {

      });
      server.listen(0);
      server.close();
    });

    it("should support createServer with undefined options alone", () => {
      const server = lksctp.createServer(undefined);
      server.listen(0);
      server.close();
    });

    // port follows net's validatePort: a number or a numeric string, integral,
    // 0..65535. isNaN() used to admit `null` as an ephemeral port and to pass
    // 99999 down to Buffer#writeUInt16BE, whose range error names no option.
    it("should accept a numeric string as the port (net.Server style)", () => {
      const server = lksctp.createServer();
      server.listen({ port: "0" });
      server.close();
    });

    it("should throw on a null port rather than bind an ephemeral one", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: null });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    it("should throw on a port above the maximum", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: 99999 });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port must be between 0 and 65535";
      });
    });

    it("should throw on a negative port", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: -1 });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    it("should throw on a fractional port", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: 1.5 });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    it("should throw on an empty string port", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: "" });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    // isIP() accepts IPv6, the AF_INET socket underneath does not: without a
    // check at option level the address failed inside sctp_bindx() instead, out
    // of a listen() that had already created the socket.
    it("should throw on an IPv6 host", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: 0, host: "::1" });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "IPv6 is not implemented yet, cannot bind ::1";
      });
    });

    it("should throw on an IPv6 address among localAddresses", () => {
      assert.throws(() => {
        const server = lksctp.createServer();
        try {
          server.listen({ port: 0, localAddresses: ["127.0.0.1", "::1"] });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "IPv6 is not implemented yet, cannot bind ::1";
      });
    });

    // A refused option must cost nothing: the socket is created inside listen(),
    // so a check that runs too late leaves an open fd behind with no way to
    // reach it. Synchronous throughout, so nothing else can open an fd in the
    // middle of the count.
    it("should not leak a file descriptor when listen() refuses an option", () => {
      const openFileDescriptorCount = () => {
        return nodeFs.readdirSync("/proc/self/fd").length;
      };

      const refusedOptions = [
        { port: null },
        { port: 99999 },
        { port: 0, host: "::1" },
        { port: 0, localAddresses: ["::1"] }
      ];

      const before = openFileDescriptorCount();

      refusedOptions.forEach((options) => {
        const server = lksctp.createServer();
        assert.throws(() => {
          server.listen(options);
        });
        server.close();
      });

      assert.strictEqual(openFileDescriptorCount(), before);
    });

    it("should throw when createServer is given options that are not an object", () => {
      assert.throws(() => {
        lksctp.createServer("127.0.0.1");
      }, (ex) => {
        return ex.message === "options must be an object";
      });
    });

    const withListeningServerInstance = async ({ socketOptions, listenOptions, test }) => {
      const server = lksctp.createServer(socketOptions);
      try {
        await new Promise((resolve, reject) => {
          server.listen({
            port: 0,
            ...listenOptions
          }, () => {
            resolve();
          });

          server.on("error", (error) => {
            reject(error);
          });
        });

        await test({ server });
      } finally {
        server.close();
      }
    };

    describe("address() method", () => {
      it("should return expected interface without error", async () => {
        await withListeningServerInstance({
          test: ({ server }) => {
            const address = server.address();

            assert.strictEqual(address.family, "IPv4");
            assertIsValidPortNumber(address.port);
            assertIsIPAddress(address.address);
          }
        });
      });

      it("should return correct address and port", async () => {
        const requestedAddress = "127.0.0.1";
        const requestedPort = 12345;

        await withListeningServerInstance({
          listenOptions: {
            host: requestedAddress,
            port: requestedPort
          },

          test: ({ server }) => {
            const address = server.address();

            assert.strictEqual(address.family, "IPv4");
            assert.strictEqual(address.port, requestedPort);
            assert.strictEqual(address.address, requestedAddress);
          }
        });
      });
    });

    describe("getLocalAddresses() method", () => {
      it("should return expected interface without error", async () => {
        await withListeningServerInstance({
          test: ({ server }) => {
            const addresses = server.getLocalAddresses();

            addresses.forEach((address) => {
              assert.strictEqual(address.family, "IPv4");
              assertIsValidPortNumber(address.port);
              assertIsIPAddress(address.address);
            });
          }
        });
      });

      it("should return correct address and port", async () => {
        const requestedAddress = "127.0.0.1";
        const requestedPort = 12345;

        await withListeningServerInstance({
          listenOptions: {
            host: requestedAddress,
            port: requestedPort
          },

          test: ({ server }) => {
            const addresses = server.getLocalAddresses();

            let requestedAddressFound = false;

            addresses.forEach((address) => {
              assert.strictEqual(address.family, "IPv4");
              assert.strictEqual(address.port, requestedPort);

              if (address.address === requestedAddress) {
                requestedAddressFound = true;
              }
            });

            assert(requestedAddressFound);
          }
        });
      });
    });

    it("should throw if localAddresses are empty", () => {
      assert.throws(() => {

        const server = lksctp.createServer();
        try {
          server.listen({
            port: 0,
            localAddresses: [],
          });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "localAddresses must have at least one element";
      });
    });

    it("should throw if localAddresses contains any non ip-address", () => {
      assert.throws(() => {

        const server = lksctp.createServer();
        try {
          server.listen({
            port: 0,
            localAddresses: ["127.0.0.1", "not-an-ip-address"],
          });
        } finally {
          server.close();
        }
      }, (ex) => {
        return ex.message === "localAddresses must be an array of valid IP addresses";
      });
    });
  });

  // eslint-disable-next-line max-statements
  describe("client", () => {
    it("should support remoteAddresses (single address)", async () => {
      const requestedServerAddress = "127.0.0.1";
      const requestedServerPort = 12345;

      await socketpairFactory.withSocketpair({
        options: {
          server: {
            listen: {
              host: requestedServerAddress,
              port: requestedServerPort
            }
          },
          client: {
            host: undefined,
            remoteAddresses: [requestedServerAddress],
          }
        },
        test: ({ client }) => {
          assert.strictEqual(client.remoteAddress, requestedServerAddress);
          assert.strictEqual(client.remotePort, requestedServerPort);
        }
      });
    });

    it("should support remoteAddresses (multiple addresses)", async () => {
      const requestedServerAddress = "127.0.0.1";
      const requestedServerPort = 12345;

      await socketpairFactory.withSocketpair({
        options: {
          server: {
            listen: {
              host: requestedServerAddress,
              port: requestedServerPort
            }
          },
          client: {
            host: undefined,
            remoteAddresses: [requestedServerAddress, "127.0.0.99"],
          }
        },
        test: ({ client }) => {
          assert.strictEqual(client.remoteAddress, requestedServerAddress);
          assert.strictEqual(client.remotePort, requestedServerPort);
        }
      });
    });

    it("should support localAddresses (single address)", async () => {
      const requestedServerAddress = "127.0.0.1";
      const requestedClientAddress = "127.0.0.1";
      const requestedServerPort = 12345;

      await socketpairFactory.withSocketpair({
        options: {
          server: {
            listen: {
              host: requestedServerAddress,
              port: requestedServerPort
            }
          },
          client: {
            localAddresses: [requestedClientAddress],
          }
        },
        test: ({ client }) => {
          assert.strictEqual(client.localAddress, requestedClientAddress);
        }
      });
    });

    it("should throw if both host and remoteAddresses are specified", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "127.0.0.1",
          remoteAddresses: ["127.0.0.1"],
          port: 12345
        });
      }, (ex) => {
        return ex.message === "host and remoteAddresses are mutually exclusive";
      });
    });

    it("should throw if remoteAddresses are empty", () => {
      assert.throws(() => {
        lksctp.connect({
          remoteAddresses: [],
          port: 12345
        });
      }, (ex) => {
        return ex.message === "remoteAddresses must have at least one element";
      });
    });

    it("should throw if remoteAddresses contains any non ip-address", () => {
      assert.throws(() => {
        lksctp.connect({
          remoteAddresses: ["127.0.0.1", "not-an-ip-address"],
          port: 12345
        });
      }, (ex) => {
        return ex.message === "remoteAddresses must be an array of valid IP addresses";
      });
    });

    it("should throw if localAddresses are empty", () => {
      assert.throws(() => {
        lksctp.connect({
          remoteAddresses: ["127.0.0.1"],
          port: 12345,
          localAddresses: [],
        });
      }, (ex) => {
        return ex.message === "localAddresses must have at least one element";
      });
    });

    it("should throw if localAddresses contains any non ip-address", () => {
      assert.throws(() => {
        lksctp.connect({
          remoteAddresses: ["127.0.0.1"],
          port: 12345,
          localAddresses: ["127.0.0.1", "not-an-ip-address"],
        });
      }, (ex) => {
        return ex.message === "localAddresses must be an array of valid IP addresses";
      });
    });

    // connect() went by its own rules until these: null was an address rather
    // than an absent option, `host` and `localAddress` were never checked at
    // all (they failed as "invalid address" from inside the transport), and the
    // port check was unreachable — a present but unusable port passed straight
    // through to sockaddr formatting.
    it("should treat a null host as an absent one", () => {
      assert.throws(() => {
        lksctp.connect({
          host: null,
          port: 12345
        });
      }, (ex) => {
        return ex.message === "host or remoteAddresses is required";
      });
    });

    it("should throw if host is not an ip-address", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "not-an-ip-address",
          port: 12345
        });
      }, (ex) => {
        return ex.message === "host must be a valid IP address";
      });
    });

    it("should throw on an IPv6 host", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "::1",
          port: 12345
        });
      }, (ex) => {
        return ex.message === "IPv6 is not implemented yet, cannot bind ::1";
      });
    });

    it("should throw on an IPv6 address among remoteAddresses", () => {
      assert.throws(() => {
        lksctp.connect({
          remoteAddresses: ["127.0.0.1", "::1"],
          port: 12345
        });
      }, (ex) => {
        return ex.message === "IPv6 is not implemented yet, cannot bind ::1";
      });
    });

    it("should throw if localAddress is not an ip-address", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "127.0.0.1",
          port: 12345,
          localAddress: "not-an-ip-address"
        });
      }, (ex) => {
        return ex.message === "localAddress must be a valid IP address";
      });
    });

    it("should throw if a missing port", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "127.0.0.1"
        });
      }, (ex) => {
        return ex.message === "port is required and must be a number";
      });
    });

    it("should throw on a port above the maximum", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "127.0.0.1",
          port: 99999
        });
      }, (ex) => {
        return ex.message === "port must be between 0 and 65535";
      });
    });

    it("should throw on a localPort that is not a number", () => {
      assert.throws(() => {
        lksctp.connect({
          host: "127.0.0.1",
          port: 12345,
          localPort: "not-a-port"
        });
      }, (ex) => {
        return ex.message === "localPort must be a number";
      });
    });

    it("should accept a numeric string as the port, as net does", async () => {
      const requestedServerPort = 12345;

      await socketpairFactory.withSocketpair({
        options: {
          server: {
            listen: {
              host: "127.0.0.1",
              port: requestedServerPort
            }
          },
          client: {
            port: `${requestedServerPort}`
          }
        },
        test: ({ client }) => {
          assert.strictEqual(client.remotePort, requestedServerPort);
        }
      });
    });

    it("should treat a null localPort as an absent one", async () => {
      await socketpairFactory.withSocketpair({
        options: {
          client: {
            localPort: null
          }
        },
        test: ({ client }) => {
          assertIsValidPortNumber(client.localPort);
        }
      });
    });
  });

  describe("socket-duplex", () => {
    describe("address() method", () => {
      it("should return expected interface without error", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            const serverAddress = server.address();
            const clientAddress = client.address();

            assert.strictEqual(serverAddress.family, "IPv4");
            assert.strictEqual(clientAddress.family, "IPv4");

            assertIsValidPortNumber(serverAddress.port);
            assertIsValidPortNumber(clientAddress.port);

            assertIsIPAddress(serverAddress.address);
            assertIsIPAddress(clientAddress.address);
          }
        });
      });

      it("should return correct address and port", async () => {
        const serverAddressToUse = "127.0.0.1";
        const clientAddressToUse = "127.0.0.1";
        const requestedServerPort = 12345;
        const requestedClientPort = 12346;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: serverAddressToUse,
                port: requestedServerPort
              }
            },
            client: {
              localAddress: clientAddressToUse,
              localPort: requestedClientPort
            }
          },

          test: ({ server, client }) => {
            const serverAddress = server.address();
            const clientAddress = client.address();

            assert.strictEqual(serverAddress.family, "IPv4");
            assert.strictEqual(clientAddress.family, "IPv4");

            assert.strictEqual(serverAddress.port, requestedServerPort);
            assert.strictEqual(clientAddress.port, requestedClientPort);

            assert.strictEqual(serverAddress.address, serverAddressToUse);
            assert.strictEqual(clientAddress.address, clientAddressToUse);
          }
        });
      });
    });

    describe("localAddresses property", () => {
      it("should return expected interface without error", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            const serverAddresses = server.localAddresses;
            const clientAddresses = client.localAddresses;

            serverAddresses.forEach((address) => {
              assertIsIPAddress(address);
            });

            clientAddresses.forEach((address) => {
              assertIsIPAddress(address);
            });
          }
        });
      });

      it("should return correct address and port", async () => {
        const serverAddressToUse = "127.0.0.1";
        const clientAddressToUse = "127.0.0.1";
        const requestedServerPort = 12345;
        const requestedClientPort = 12346;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: serverAddressToUse,
                port: requestedServerPort
              }
            },
            client: {
              localAddress: clientAddressToUse,
              localPort: requestedClientPort
            }
          },

          test: ({ server, client }) => {
            const serverAddresses = server.localAddresses;
            const clientAddresses = client.localAddresses;

            assert.strictEqual(serverAddresses.length, 1);

            const serverAddress = serverAddresses[0];
            assert.strictEqual(serverAddress, serverAddressToUse);

            assert.strictEqual(clientAddresses.length, 1);

            const clientAddress = clientAddresses[0];
            assert.strictEqual(clientAddress, clientAddressToUse);
          }
        });
      });
    });

    describe("localFamily property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(typeof server.localFamily, "string");
            assert.strictEqual(typeof client.localFamily, "string");
          }
        });
      });

      it("should match value of address().family", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.localFamily, server.address().family);
            assert.strictEqual(client.localFamily, client.address().family);
          }
        });
      });
    });

    describe("localAddress property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assertIsIPAddress(server.localAddress);
            assertIsIPAddress(client.localAddress);
          }
        });
      });

      it("should match value of address().address", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.localAddress, server.address().address);
            assert.strictEqual(client.localAddress, client.address().address);
          }
        });
      });
    });

    describe("localPort property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assertIsValidPortNumber(server.localPort);
            assertIsValidPortNumber(client.localPort);
          }
        });
      });

      it("should match value of address().port", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.localPort, server.address().port);
            assert.strictEqual(client.localPort, client.address().port);
          }
        });
      });
    });

    describe("remoteAddresses property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            const serverAddresses = server.remoteAddresses;
            const clientAddresses = client.remoteAddresses;

            serverAddresses.forEach((address) => {
              assertIsIPAddress(address);
            });

            clientAddresses.forEach((address) => {
              assertIsIPAddress(address);
            });
          }
        });
      });

      it("should be as expected", async () => {
        const requestedServerAddress = "127.0.0.1";
        const requestedServerPort = 12345;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: requestedServerAddress,
                port: requestedServerPort
              }
            }
          },
          test: ({ client }) => {
            const clientAddresses = client.remoteAddresses;
            assert.strictEqual(clientAddresses.length, 1);

            const clientAddress = clientAddresses[0];
            assert.strictEqual(clientAddress, requestedServerAddress);
          }
        });
      });
    });

    describe("remoteFamily property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(typeof server.remoteFamily, "string");
            assert.strictEqual(typeof client.remoteFamily, "string");
          }
        });
      });

      it("should be as expected", async () => {

        const requestedServerAddress = "127.0.0.1";
        const requestedServerPort = 12345;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: requestedServerAddress,
                port: requestedServerPort
              }
            }
          },
          test: ({ client }) => {
            assert.strictEqual(client.remoteFamily, "IPv4");
          }
        });
      });
    });

    describe("remoteAddress property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assertIsIPAddress(server.remoteAddress);
            assertIsIPAddress(client.remoteAddress);
          }
        });
      });

      it("should be as expected", async () => {
        const requestedServerAddress = "127.0.0.1";
        const requestedServerPort = 12345;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: requestedServerAddress,
                port: requestedServerPort
              }
            }
          },
          test: ({ client }) => {
            assert.strictEqual(client.remoteAddress, requestedServerAddress);
          }
        });
      });
    });

    describe("remotePort property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assertIsValidPortNumber(server.remotePort);
            assertIsValidPortNumber(client.remotePort);
          }
        });
      });

      it("should be as expected", async () => {
        const requestedServerAddress = "127.0.0.1";
        const requestedServerPort = 12345;

        await socketpairFactory.withSocketpair({
          options: {
            server: {
              listen: {
                host: requestedServerAddress,
                port: requestedServerPort
              }
            }
          },
          test: ({ client }) => {
            assert.strictEqual(client.remotePort, requestedServerPort);
          }
        });
      });
    });

    describe("connecting property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(typeof server.connecting, "boolean");
            assert.strictEqual(typeof client.connecting, "boolean");
          }
        });
      });

      it("should be false after connect", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.connecting, false);
            assert.strictEqual(client.connecting, false);
          }
        });
      });
    });

    describe("readyState property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(typeof server.readyState, "string");
            assert.strictEqual(typeof client.readyState, "string");
          }
        });
      });

      it("should be 'open' after connect", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.readyState, "open");
            assert.strictEqual(client.readyState, "open");
          }
        });
      });
    });

    describe("pending property", () => {
      it("should have the property", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(typeof server.pending, "boolean");
            assert.strictEqual(typeof client.pending, "boolean");
          }
        });
      });

      it("should be false after connect", async () => {
        await socketpairFactory.withSocketpair({
          test: ({ server, client }) => {
            assert.strictEqual(server.pending, false);
            assert.strictEqual(client.pending, false);
          }
        });
      });
    });
  });

  describe("a write with a sid or ppid that is not one", () => {
    for (const [field, value, message] of [
      ["sid", "1", /sid must be an integer between 0 and 65535, not 1/],
      ["sid", 70000, /sid must be an integer between 0 and 65535, not 70000/],
      ["ppid", -1, /ppid must be an integer between 0 and 4294967295, not -1/],
      ["ppid", 1.5, /ppid must be an integer between 0 and 4294967295, not 1.5/]
    ]) {
      it(`should fail the write with ${field} ${JSON.stringify(value)}, as an error of the socket`, async () => {
        await socketpairFactory.withSocketpair({
          test: async ({ server, client }) => {
            const data = Buffer.from("x");
            data[field] = value;
            const written = new Promise((resolve) => client.write(data, resolve));
            const errored = events.once(client, "error");
            assert.match(String(await written), message);
            const [error] = await errored;
            assert.match(error.message, message);
            server.destroy();
          }
        });
      });
    }
  });

  describe("a connect() that fails at once", () => {
    const openDescriptors = () => nodeFs.readdirSync("/proc/self/fd").length;

    const failure = (options) => new Promise((resolve) => {
      const socket = lksctp.connect(options);
      socket.once("connect", () => resolve(undefined));
      socket.once("error", resolve);
    });

    it("should close its socket when the bind fails", async () => {
      const before = openDescriptors();
      // TEST-NET-1 (RFC 5737): an address no host here has
      const error = await failure({ host: "127.0.0.1", port: 1, localAddress: "192.0.2.1" });
      assert.strictEqual(error?.code, "EADDRNOTAVAIL", String(error));
      assert.strictEqual(openDescriptors(), before);
    });

    it("should close its socket when the dial is refused at once", async () => {
      const before = openDescriptors();
      // a broadcast address: connectx() refuses it before anything is sent
      const error = await failure({ host: "255.255.255.255", port: 1 });
      assert.strictEqual(error?.code, "EINVAL", String(error));
      assert.strictEqual(openDescriptors(), before);
    });
  });

  describe("options checked before the socket is made", () => {
    // refused after the socket was made — by native.js's assertions, or by a check that came too late — an option left
    // the socket open; and one too large for its field was cut down to fit
    const openDescriptors = () => nodeFs.readdirSync("/proc/self/fd").length;

    const refusals = [
      [{ MIS: 70000 }, /MIS must be an integer between 0 and 65535/],
      [{ OS: "5" }, /OS must be an integer between 0 and 65535/],
      [{ sack: null }, /sack must be an object/],
      [{ sack: { delay: "200" } }, /sack.delay must be an integer/],
      [{ sack: { freq: -1 } }, /sack.freq must be an integer/],
      [{ noDelay: "yes" }, /noDelay must be a boolean/],
      [{ highWaterMark: -1 }, /highWaterMark must be a non-negative integer/]
    ];

    for (const [options, message] of refusals) {
      it(`should refuse ${JSON.stringify(options)} from connect() and leave no socket open`, () => {
        const before = openDescriptors();
        assert.throws(() => lksctp.connect({ host: "127.0.0.1", port: 1, ...options }), message);
        assert.strictEqual(openDescriptors(), before);
      });

      it(`should refuse ${JSON.stringify(options)} from listen() and leave no socket open`, () => {
        const server = lksctp.createServer(options);
        const before = openDescriptors();
        assert.throws(() => server.listen({ host: "127.0.0.1", port: 0 }), message);
        assert.strictEqual(openDescriptors(), before);
      });
    }
  });
});
