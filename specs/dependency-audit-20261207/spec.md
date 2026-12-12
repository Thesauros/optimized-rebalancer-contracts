---
title: The dependency audit gates pass again
date: 2026-12-07
status: implementation
project: optimized-rebalancer-contracts
author: cto-agent
---

# Change: dependency-audit-20261207

`npm audit --audit-level=high` fails on `dev` for the root lockfile and for
the lockfile of `ops/`. The two CI jobs that run it, `Dependency audit (npm
audit)` and `contracts-and-ops`, failed on the last push to `dev`
(2026-12-05, `5e0d47b`) and fail on any pull request against it. Every test
step of those runs passes; the audit is the only failing command.

The cause is five advisories published on 2026-12-01 and 2026-12-04, after
both jobs last passed on `dev` (2026-11-26):

| Package | Locked | Advisory | Affected | Severity |
|---|---|---|---|---|
| `ws` 8 | 8.22.2 in the root tree, 8.22.1 in `ops/` | GHSA-37g9-w4hg-h9qr | `>=8.0.0 <8.23.0` | high |
| `ws` 7 | 7.5.11 | GHSA-37g9-w4hg-h9qr | `>=7.0.0 <7.5.14` | high |
| `minimatch` 11 | 11.0.5 | GHSA-cf2h-pxjq-68xw | `>=11.0.0 <=11.0.6` | high |
| `cross-spawn` 7 | 7.0.6 | GHSA-ghv9-86vm-4v8m | `>=7.0.0 <7.1.0` | critical |
| | | GHSA-m6qr-m48x-3xhh | `>=7.0.4 <7.1.0` | high |
| | | GHSA-w3gc-668g-rf8f | `>=7.0.0 <7.1.1` | high |

`ws` and `minimatch` are held at these versions by exact pins in `overrides`,
so `npm audit fix` cannot move them. `cross-spawn` has no pin: its lockfile
entry is older than the fix.

## Required behavior

1. Both gates exit 0 at their present level, `high`. No advisory is ignored
   and no gate is lowered.
2. Each package moves to a patched release of the line it is on: `ws` 7 stays
   7, `ws` 8 stays 8, `minimatch` stays 11, `cross-spawn` stays 7. This keeps
   the rule of `specs/solana-kamino-crosschain/ci-remediation.md`: parent API
   families stay separate, and `npm audit fix --force` is not used to move
   Hardhat or the deployment plugins.
3. The lockfiles change in the entries of these packages and nowhere else.

## Acceptance

- From a clean install of both lockfiles, `npm audit --audit-level=high`
  exits 0 in the root and in `ops/`.
- The CI jobs `contracts-and-ops` and `Dependency audit (npm audit)` pass as a
  whole, the tests of `ops/` and both audits included.
- `npm run compile:tron` still builds: two of the raised entries belong to
  tronbox's own tree.
- The published code of every raised version has been read against the
  version it replaces, and the lockfiles point at the tarballs that were read.

## Out of scope

- `main`. It fails the same two commands for the same advisories. Nothing of
  this change goes there.
- The advisories below the gate, in `bn.js`, `cookie`, `diff`, `elliptic`,
  `glob` and `uuid`. Their fixes move Hardhat, hardhat-deploy or tronbox to
  another release line, which `ci-remediation.md` already decided against.
- The TRON entry. None of its contracts, scripts or configuration changes.
