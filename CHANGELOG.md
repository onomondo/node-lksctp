# Changelog

## [1.0.0](https://github.com/onomondo/node-lksctp/compare/v0.4.0...v1.0.0) (2026-12-16)


### ⚠ BREAKING CHANGES

* behaviour changes, see "Upgrading from 0.x.x" in the README.
    - sockets start reading on their own;
    - destroy() shuts the association down instead of aborting it; call
      resetAndDestroy() to abort;
    - after end(), 'close' comes when the shutdown is over;
    - status() drops the fields that were never in SCTP_STATUS;
    - invalid numeric options throw;
    - SCTP_SENDER_DRY_EVENT is subscribed only while senderDry() waits;
    - events run in the async context the socket was created in.

### Features

* socket options (TOS, timers, buffers, reusePort, chunk auth), Node 26 support, and fixes ([#44](https://github.com/onomondo/node-lksctp/issues/44)) ([496d0eb](https://github.com/onomondo/node-lksctp/commit/496d0eb11aad2f476ae500bc7add11df53387cba))

## [0.4.0](https://github.com/onomondo/node-lksctp/compare/v0.3.1...v0.4.0) (2026-09-24)


### Features

* Node's Net parity and linux gate ([#41](https://github.com/onomondo/node-lksctp/issues/41)) ([8b172db](https://github.com/onomondo/node-lksctp/commit/8b172dba0617f832217eeeda8f4cf78465442106))

## [0.3.1](https://github.com/onomondo/node-lksctp/compare/v0.3.0...v0.3.1) (2026-03-05)


### Bug Fixes

* Crash on accepted sockets when peer disconnects before address gathering ([#35](https://github.com/onomondo/node-lksctp/issues/35)) ([c3ae4a5](https://github.com/onomondo/node-lksctp/commit/c3ae4a5cc39699c78511f45f1e89cf514629f081))

## [0.3.0](https://github.com/onomondo/node-lksctp/compare/v0.2.1...v0.3.0) (2025-05-20)


### Features

* bump deps ([#28](https://github.com/onomondo/node-lksctp/issues/28)) ([aee8834](https://github.com/onomondo/node-lksctp/commit/aee8834b53a94af0569dd05ea6f110ab2d0e8ba1))

## [0.2.1](https://github.com/onomondo/node-lksctp/compare/v0.2.0...v0.2.1) (2024-11-20)


### Bug Fixes

* improve handling of ETIMEDOUT ([#24](https://github.com/onomondo/node-lksctp/issues/24)) ([56b6cf1](https://github.com/onomondo/node-lksctp/commit/56b6cf11d8cf537a735c914739b950b86352e4d5))

## [0.2.0](https://github.com/onomondo/node-lksctp/compare/v0.1.0...v0.2.0) (2024-10-07)


### Features

* human readable error message for EPROTONOSUPPORT ([#23](https://github.com/onomondo/node-lksctp/issues/23)) ([5fee827](https://github.com/onomondo/node-lksctp/commit/5fee8271b7b3eab89f1d1c1b2db744851ebe13ab))
* provide errno in errors ([#20](https://github.com/onomondo/node-lksctp/issues/20)) ([870f10a](https://github.com/onomondo/node-lksctp/commit/870f10ac53442428cf54176b138f1a9e374e1654))
* provide peer address info ([#19](https://github.com/onomondo/node-lksctp/issues/19)) ([9b6bc20](https://github.com/onomondo/node-lksctp/commit/9b6bc20af0696d2faf9b0821790406bb01d0272c))
* test errno codes ([#22](https://github.com/onomondo/node-lksctp/issues/22)) ([74c44af](https://github.com/onomondo/node-lksctp/commit/74c44afdf10df537df00370a5576ddb5aa1b5502))


### Bug Fixes

* address handling ([#9](https://github.com/onomondo/node-lksctp/issues/9)) ([4f5ddc6](https://github.com/onomondo/node-lksctp/commit/4f5ddc6c809af01bc505a0df656326c93a87e6c9))
* make error duplex close correctly ([#18](https://github.com/onomondo/node-lksctp/issues/18)) ([5103e60](https://github.com/onomondo/node-lksctp/commit/5103e605e83ddd121fe607f58be43713933af0d6))

## [0.1.0](https://github.com/onomondo/node-lksctp/compare/v0.0.1...v0.1.0) (2024-09-19)


### Features

* initial support for event interpretion ([#8](https://github.com/onomondo/node-lksctp/issues/8)) ([326ca8f](https://github.com/onomondo/node-lksctp/commit/326ca8f78abb88cfc34d4745a1454eac5b24f0ed))

## [0.0.1](https://github.com/onomondo/node-lksctp/compare/v0.0.1...v0.0.1) (2024-09-09)


### Miscellaneous Chores

* release 0.0.1 ([9e5eb04](https://github.com/onomondo/node-lksctp/commit/9e5eb04ab801350e8d6c88fc8994cd5f05df5a48))
* release 0.0.1 ([3f3c1f5](https://github.com/onomondo/node-lksctp/commit/3f3c1f55dbf9e94f2e75620f02e18aefa4f9ebb2))

## [0.0.1](https://github.com/onomondo/node-lksctp/compare/v0.0.1...v0.0.1) (2024-09-05)


### Miscellaneous Chores

* release 0.0.1 ([3f3c1f5](https://github.com/onomondo/node-lksctp/commit/3f3c1f55dbf9e94f2e75620f02e18aefa4f9ebb2))
