---
title: Verification of the dependency audit fix
date: 2026-12-07
status: active
project: optimized-rebalancer-contracts
author: cto-agent
---

# Change: dependency-audit-20261207

Everything below was run on 2026-12-07 on `dev` at `5e0d47b` with the two
manifests and the two lockfiles of this change, from a checkout with no
installed modules and no `.env` file. Node 22.21.1, npm 10.9.4, macOS. Nothing
was deployed and nothing was sent to any network.

## What changed

| Package | From | To | Where | How |
|---|---|---|---|---|
| `ws` 8 | 8.22.2 | 8.23.1 | root, four entries | pin `ws@^8` |
| `ws` 8 | 8.22.1 | 8.23.1 | `ops/`, one entry | pin `ws` |
| `ws` 7 | 7.5.11 | 7.5.14 | root, one entry | pin `ws@^7` |
| `minimatch` 11 | 11.0.5 | 11.0.10 | root, two entries | pins `minimatch@^9` and `tronbox.mocha.minimatch` |
| `cross-spawn` 7 | 7.0.6 | 7.1.2 | root, one entry | `npm update cross-spawn`, no pin |

In the root lockfile eight entries of 747 differ, each in `version`,
`resolved` and `integrity` only. In the lockfile of `ops/` one entry of 262
differs. No entry was added or removed.

Each target is the newest release of its line. The first releases the
advisories no longer name are `ws` 7.5.14 and 8.23.0, `minimatch` 11.0.7 and
`cross-spawn` 7.1.1. `minimatch` 11.0.8 is also the first release that two
moderate advisories (GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75) no longer name.

## The audits

| Command | Before | After |
|---|---|---|
| root `npm audit --audit-level=high` | exit 1: 1 critical, 19 high, 11 moderate, 22 low | exit 0: 17 moderate, 27 low |
| `ops/` `npm audit --audit-level=high` | exit 1: 4 high | exit 0: no vulnerabilities |

npm counts a package once, at the highest severity that reaches it. Packages
that were high only through `ws` or `minimatch` now count at their own lower
level, so the total falls from 53 to 44 while the two lower columns grow.

Seven advisories in six packages remain in the root tree, all below the gate:
`bn.js` (moderate), `glob` (two, moderate), `uuid` (moderate), `cookie` (low),
`diff` (low), `elliptic` (low). npm offers to clear them by moving Hardhat,
hardhat-toolbox, hardhat-deploy or tronbox to another release.

## The published code was read

The tarball of each new version was compared, file by file, with the tarball
of the version it replaces.

- `ws` 8.22.1 to 8.23.1. The fix of the advisory: automatic pongs that are
  still pending are counted, and at 60 the connection is terminated
  (`maxPendingAutoPongs`). The other changes: a received mask and close
  reason no longer keep the socket's buffer alive; credentials in the URL are
  percent-decoded before they become the `Authorization` header; a URL object
  given by the caller is copied before its scheme is rewritten; the deflate
  window bits and the `Sec-WebSocket-Version` header are parsed strictly; an
  error from the request of a followed redirect is emitted, not thrown; a
  `SharedArrayBuffer` is accepted as data; the two-byte frame header is read
  without an allocation.
- `ws` 7.5.11 to 7.5.14. The same pong cap. The limit on message fragments is
  counted per fragment, and the defaults of `maxFragments` and
  `maxBufferedChunks` fall to 16,384 and 262,144.
- `minimatch` 11.0.5 to 11.0.10. The fix of the advisory: rows are merged
  through numeric keys, where the old code joined every row for every portion.
  The larger of the other changes: the pattern cache is bounded by weight;
  `escape()` escapes a leading `#` and `!`; a portion with more than 256
  extglobs is rejected; escaped backslashes survive brace expansion; a range
  inside a repeating or negating extglob is expanded.
- `cross-spawn` 7.0.6 to 7.1.2. Batch files get their own quoting, a command
  with a line break is rejected, `%` is neutralized, and `cmd.exe` is started
  with `/e:on /v:off`. Every changed function is reached only after the
  Windows check of `lib/parse.js`; on other platforms `parseNonShell` returns
  before it.

None of the new code opens a network connection, starts a process, or
evaluates text as code, beyond what the old versions already did. None of the
four packages has an install script, and CI and the ops image install with
`--ignore-scripts`. The sha512 of each tarball that was read equals the
`integrity` of the lockfile entries that name it, nine of nine.

## CI commands on a clean install

The commands of the jobs `contracts-and-ops` and `Dependency audit (npm
audit)`, in their order, then Slither and the TRON build.

| Command | Result |
|---|---|
| root `npm ci --ignore-scripts` | exit 0, 737 packages |
| `FOUNDRY_AUTO_DETECT_REMAPPINGS=false npx hardhat compile` | 101 Solidity files, EVM target `paris` |
| `forge test --no-match-path 'test/forking/*'` | 18 suites, 293 passed, 0 failed |
| `npm run test:deploy` | 115 passed, 0 failed |
| `ops/` `npm ci --ignore-scripts` | exit 0, 260 packages |
| `ops/` `npm run typecheck` | exit 0 |
| `ops/` `npm test` | 120 passed, 0 failed |
| `ops/` `npm audit --audit-level=high` | exit 0 |
| root `npm audit --audit-level=high` | exit 0 |
| `slither contracts ... --fail-high`, Slither 0.11.6 | exit 0, 225 results, as before the change |
| `npm run compile:tron` | compiled, solc 0.8.24 |
| `npm ls ws minimatch cross-spawn`, and `npm ls ws` in `ops/` | exit 0, no invalid or missing entry |

## `ws` on a socket

No test of the repository opens a websocket, so `ws-smoke.js` in this folder
does, over loopback: a message round trip, five spaced pings, a burst of 2,000
pings in one write, and a JSON-RPC round trip through
`ethers.WebSocketProvider`.

| Copy of `ws` | Spaced pings | Burst of 2,000 pings | ethers |
|---|---|---|---|
| 8.23.1 in `ops/` | 5 of 5 answered | connection dropped after 60 pongs | 6.16.0, round trip passes |
| 8.23.1 under root `ethers` | 5 of 5 answered | connection dropped after 60 pongs | 6.17.0, round trip passes |
| 8.23.1 under `hardhat-deploy`, `viem`, `tronbox` | 5 of 5 answered | connection dropped after 60 pongs | not applicable |
| 7.5.14 in the root | 5 of 5 answered | connection dropped, no pong came back | not applicable |
| 8.22.1, 8.22.2, 7.5.11 from the old lockfiles | 5 of 5 answered | all 2,000 answered, connection kept | not run |

The script fails when the expectation is reversed, on a new and on an old
version, so the burst result is a property of the version under test.

## What the advisories could reach here

- `cross-spawn` and `minimatch` 11 are in the root tree only, and every root
  entry this change touches is a development dependency. The three
  `cross-spawn` advisories concern `cmd.exe`. CI and the ops image run Linux.
- `ws` is a production dependency of the ops service, through `ethers`,
  `jayson` and `rpc-websockets`. The advisory needs a peer that sends pings
  faster than the pongs can leave. `ops/src` holds no websocket URL, no
  websocket provider and no subscription call, so the service as written
  opens no websocket.

This describes the code as read. It is not a claim that the service was safe
on the old versions.

## Risk

| What can go wrong | Probability | Blast radius | Mitigation |
|---|---|---|---|
| The ops service behaves differently on `ws` 8.23.1: a peer with 60 pongs pending is disconnected, URL credentials are decoded, deflate parameters are parsed strictly | low: the service opens no websocket | one service, from the next image built on this tree; a connection, not funds | merging deploys nothing; CI builds the image and runs the ops tests inside it; an image rollout is its own operation |
| A new release of a raised package is broken or hostile | low | CI and developer machines for the root tree; the service for `ws` | the code was read, the lockfile fixes its hash, nothing runs on install |

## Not verified

- The ops image. No Docker daemon was available. The CI job `image` builds it
  and runs the ops tests on its Node and dependencies.
- The Solana jobs `native-build` and `native-e2e`. They run in CI;
  `native-e2e` installs the lockfile of `ops/`.
- A websocket connection to a real RPC provider. The socket check talks to a
  server of the same package over loopback.
- Windows. Nothing was run there, and the `cross-spawn` changes execute only
  there.

## `main`

`main` (`725e983`) fails the same two commands. On a scratch copy of its two
manifests and lockfiles the same four pin values and the `cross-spawn` update
make both audits exit 0, with six root entries and one `ops/` entry changed.
Its root lockfile has no tronbox, so it has to be regenerated there; this
commit does not apply to it as it is. Nothing was pushed to `main`.
