---
title: TRON entry stage for the cross-chain vault
date: 2026-12-04
status: implementation
project: optimized-rebalancer-contracts
author: cto-agent
---

# Change: tron-entry

Let a holder of USDT on TRON enter the cross-chain vault and leave it again
from TRON alone. TRON is an entry network only: nothing is invested there, and
the money works in the hub vault on Base and its spokes.

The branch `tron_connector` already carried an implementation. It could not
work against the live networks: it called a vault interface the cross-chain
vault does not have, its payouts reverted on TRON USDT as deployed, and deBridge
could not fill its deposit orders. `changes/tron-entry/design.md` lists each
finding with its evidence. This change replaces that implementation and adds
what a stage needs in order to be deployed and checked.

The entry is a separate stage. It is its own pair of contracts on a stand
vault, with its own tooling and its own record. It is not part of the
production deployment and this change sends nothing to any network.

## Required behavior

1. **Entry only.** No user money is invested, held or left on TRON. The TRON
   contract holds no USDT, no TRX and none of its own token.
2. **Deposit.** USDT given on TRON arrives as the vault asset in the
   `EpochVault` on Base and is queued there under the vault's own epoch rules.
   Once the deposit has cleared, its receiver holds on TRON a TRC20 token that
   mirrors the vault shares one to one.
3. **Redemption.** A holder burns the mirror on TRON. The shares behind it are
   redeemed through the vault's epoch and the proceeds are delivered as USDT to
   the TRON account the holder named, not below the minimum the holder named.
4. **Backing.** At every moment the connector holds at least as many vault
   shares as mirror tokens exist, and at least as much of the vault asset as it
   owes in payouts.
5. **Authentication.** The mirror is minted, and shares leave the backing, only
   on a deBridge gate message that the call proxy attributes to the paired
   contract on the paired chain. Nothing is trusted because tokens arrived or
   because a DLN order was filled.
6. **Exits.** From every state user money can be in, a call that anyone may
   make, or that the user makes from TRON, moves it on:
   - a deposit order nobody fills is cancelled after its deadline and refunded
     on TRON;
   - a deposit queued in an epoch that closed and was not cleared within
     `stuckDepositDelay` is withdrawn from the vault and owed to its receiver;
   - a redemption the vault refused when it arrived is queued again later;
   - a payout order nobody fills is cancelled and the payout is settled again;
   - a payout is taken in the vault asset on Base when nothing delivers to
     TRON.
7. **Bounded powers.** The owner of the connector can stop new deposits, set
   the deposit minimum and cap, and name the keeper. The owner of the gateway
   can name the keeper, set the redemption minimum up to a fixed bound and set
   the gas of the deposit hook within fixed bounds. Neither can mint, change
   the pairing, move user money or keep a holder from leaving. A keeper cannot
   settle a payout below the holder's minimum and cannot redirect it.
8. **Bounded exposure.** `depositCap` limits what the entry holds for TRON
   users. Deposits are closed until the limits are set.
9. **The tokens and deBridge as deployed.** The contracts work with TRON USDT,
   whose `transfer` returns `false` on success, and with the DLN and gate
   contracts deployed on Base and TRON.
10. **A stage of its own.** A stage has a name and one record. Its vault is
    named explicitly and has no default; a vault this repository records as the
    hub of a production deployment is refused. No script signs or sends a
    transaction unless that run is started with an explicit instruction to
    send.

## Scope of this change

- Contracts in `contracts/connectors/`: `TronGateway`, `TronTUSDT`,
  `EvmTronConnector`, `base/DeBridgePeer`, `libraries/ConnectorCodec`,
  `libraries/ExactTransfer`, and the deBridge and vault interfaces they use.
  The previous adapters and bridges are removed.
- Tests: `test/connectors/` (unit, fuzz and invariant suites on the real
  `EpochVault` stack), `test/forking/TronEntryBaseFork.t.sol` (deBridge and
  USDC as deployed, on a Base fork), `test/deploy/TronEntryConfig.test.ts`
  (deploy configuration and its checks).
- Deploy tooling: `scripts/tron-entry/` (four phases and a fork rehearsal),
  `utils/tron-entry-config.ts`, the `tron-entry:*` npm scripts and
  `.env.example`. The previous deploy scripts are removed.
- `test/tick/TickFixture.sol`: two virtual hooks, so that a fork test can stay
  at the block it forked and build the stack on a live token. Existing suites
  behave as before.
- `slither.db.json`: the triage entries of the removed code are replaced by
  those of the new code.
- `ops/src/errors.json`: regenerated. It lists the custom errors of the
  compiled contracts, and the ops tests compare it with the artifacts.
- `contracts/connectors/README.md`.

## Acceptance

- `forge test --no-match-path 'test/forking/*'` is green, and green again when
  compiled for EVM `paris`, the target the deploy scripts ship.
- `forge test --match-path 'test/forking/TronEntryBaseFork.t.sol'` is green on
  a Base fork: a deposit order filled through the live DlnDestination and its
  executor reaches the vault queue; a refused hook reverts the whole fill; an
  unfilled deposit order is cancelled through the live DlnDestination; a payout
  order is created on the live DlnSource, cancelled and reopened; messages are
  accepted only from the gateway through the live call proxy; the hook fits its
  gas allowance with live USDC.
- The invariant campaigns hold with no reverting handler call: backing, the
  ledgers, and every holder can leave.
- `npm run test:deploy` is green.
- The CI job `contracts-and-ops` passes as a whole on a clean checkout with the
  dependencies installed from the lockfile, the tests of `ops/` included.
- `npm run compile:tron` is green and the TRON bytecode contains no opcode
  newer than Istanbul.
- The Slither gate of CI exits 0, every High finding triaged in writing.
- `scripts/tron-entry/rehearsal/run.sh` passes on a fork of Base: phase 2
  deploys and configures the connector from nothing and changes nothing when
  run again, the vault of a recorded production hub is refused, and the deployed
  connector passes the deposit, exit and payout flows against the fork's copy
  of the stand vault and of deBridge.
- Phase 1 as a dry run on TRON mainnet: deBridge and USDT are as configured and
  the deployment of the gateway executes in the TVM.

## Out of scope

- Any live transaction. Deploying a stage, binding it and moving money through
  it are release steps the CTO approves and runs.
- The process that makes the calls the contracts wait for: claiming deBridge
  messages, `finalizeDeposits`, `claimPayout`, `settlePayout` with a current
  quote, and the cancels. The README lists them. The cross-chain service in
  `ops/` does not know the entry, and teaching it is a change of its own.
- The client that builds a deposit order and obtains its quote.
- A production deployment, and a production vault as the target.
- Anything on `main`. The change goes into `dev`. `main` has 27 commits the
  branch does not have, among them the audit fixes of the vault; the
  connector's suites were run against that code and the result is in
  `verification.md`.
- Anything invested on TRON, and entry networks other than TRON.
- A wrapper on TRON that takes USDT in one call. It can be added later at a
  higher energy cost per deposit.
