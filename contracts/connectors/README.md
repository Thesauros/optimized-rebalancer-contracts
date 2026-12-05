# TRON entry

TRON is an entry network only. A user deposits USDT on TRON and holds a TRC20
mirror of vault shares; the money itself works in the cross-chain `EpochVault`
on Base and its spokes. Nothing is invested on TRON, and the gateway there
holds no money at all.

The entry is a stage of its own: two contracts deployed for one named stage, on
a stand vault, with their own deploy tooling and their own record. It shares no
contract with production and the tooling refuses the vault of a production hub.

Design and evidence: `specs/tron-entry/spec.md`, `changes/tron-entry/design.md`,
`changes/tron-entry/verification.md`.

## Contracts

| Contract | Chain | Role |
|---|---|---|
| `TronGateway` | TRON | Builds deposit orders, mints the mirror on the connector's word, burns it on redemption. Holds nothing. |
| `TronTUSDT` | TRON | The mirror: one token is one vault share. Only the gateway changes its supply. |
| `EvmTronConnector` | Base | An ordinary depositor in the vault. Holds the shares that back the mirror and the money of payouts on their way out. |
| `DeBridgePeer` | both | The pairing and the check that a message comes from the paired contract. |
| `ConnectorCodec` | both | Message formats and the deposit hook. Both sides compile the same file. |
| `ExactTransfer` | both | Token transfers verified by balance. TRON USDT returns `false` from a successful `transfer`. |

TRON addresses are used in their 20-byte form everywhere on Base, which is how
deBridge carries them.

## What each transport proves

The contracts talk through deBridge in two ways, and rely on the difference.

- **A gate message** is executed by deBridge's call proxy after the validators
  signed it, and the proxy reports the chain and the address it came from.
  `onlyPeerMessage` accepts a call only when both match the paired contract.
  This is the only authenticated channel. The mirror is minted, and shares
  leave the backing, on messages only.
- **A DLN order** moves value. Whoever fills it supplies the order data, and a
  fill does not prove the order exists on the source chain. What arrives with a
  fill is real money with unauthenticated instructions attached. `onDeposit`
  therefore treats every call as a new deposit of the money that actually
  arrived: a forged call can only give its own money to somebody.

## Deposit

1. On TRON the user reads `gateway.depositOrder(assets, minBaseAssets, deadline,
   receiver, refundTo, ref)`, approves DlnSource for `assets` USDT and calls
   `dlnSource.createOrder(order, "", referralCode, "")` with `orderFee()` TRX.
   The deposit does not pass through the gateway. `minBaseAssets` comes from a
   current quote; the order is not filled below it.
2. A taker fills the order on Base. deBridge's executor approves the connector
   for what was delivered and calls `onDeposit(ref, receiver, deadline)`, which
   queues the money in the vault. A fill that the connector refuses (below
   `minDepositAssets`, over `depositCap`, past the deadline, paused) reverts as
   a whole, so the order stays open.
3. The vault clears the epoch. This is the vault's own cycle, not the entry's.
4. Anyone calls `finalizeDeposits(depositIds)` with at least `messageFee()` ETH.
   The connector collects the shares and sends one acknowledgement for up to 16
   deposits. What is sent above the fee is the reward for claiming the message.
5. The message is claimed on TRON and the gateway mints the mirror to
   `receiver`.

If no taker fills the order by `deadline`, anyone calls
`cancelDepositOrder(order, executionFee)` on Base and DLN refunds the USDT and
the order fee on TRON to `refundTo`. A fill is refused after the deadline and a
cancel before it, so the two never race.

If the deposit's epoch closed and was not cleared for `stuckDepositDelay`,
anyone calls `cancelStuckDeposit(depositId)`. The deposit leaves the vault and
becomes a payout owed to `receiver`, who chooses its terms with
`gateway.updatePayout`.

## Redemption

1. On TRON the holder calls `gateway.requestRedeem(shares, minAssetsOut,
   receiver)` with at least `messageFee()` TRX. The mirror is burned in the same
   transaction. This is final: the vault prices a redemption when its epoch
   clears.
2. The message is claimed on Base and the connector queues the shares in the
   vault. If the vault refuses the request at that moment the redemption stays
   recorded, and anyone calls `retryRedeem(payoutId)` later.
3. Once the vault has cleared and funded the epoch, anyone calls
   `claimPayout(payoutId)`.
4. `settlePayout(payoutId, takeAmount)` with exactly `orderFee()` ETH creates
   the DLN order that pays USDT to `receiver` on TRON. For `keeperWindow` after
   the payout became ready only the keeper may call it, with any `takeAmount`
   not below the holder's minimum, so it can pass on a better quote. After the
   window anyone may, at exactly the minimum.
5. A taker fills the order on TRON.

If no taker fills the payout order, the account it pays or the keeper calls
`gateway.cancelPayoutOrder(order, executionFee)` on TRON. Once DLN has refunded
the connector, anyone calls `reopenPayout(payoutId)` and the payout can be
settled again; whoever paid the order fee takes it back with `withdrawNative`.
A cancel can only return the money to the connector.

`gateway.updatePayout(payoutId, toBase, receiver, minAssetsOut)` lets the
account that controls a payout change its receiver and minimum, or, with
`toBase`, take the vault asset on Base instead. That is the way out when no
taker will deliver to TRON at all.

## Who can do what

**Nobody** in the entry can mint the mirror except the gateway on the
connector's message, re-pair either contract, move the vault asset, the shares
or a payout, or stop a holder from leaving. Nothing on the gateway is pausable.
The vault's own roles keep the powers they have over every depositor: a frozen
accountant or a backlog of epochs delays TRON users as it delays everybody.

**The owner of the connector** pauses new deposits, sets the deposit minimum
and cap, names the keeper, binds the gateway once, and recovers tokens other
than the vault asset and the vault share.

**The owner of the gateway** binds the connector once, names the keeper, sets
the redemption minimum (at most 10 shares), sets the gas of the deposit hook
(300,000 to 5,000,000), and recovers tokens sent there by mistake.

**The keeper** on Base may settle a ready payout during its window at any
amount not below the holder's minimum. The keeper on TRON may cancel an
unfilled payout order. Neither can take money or worsen a holder's terms. A
keeper can delay: by not settling until its window has passed, or by
cancelling an order before a taker fills it. Against both, the holder can
redirect the payout to Base, where settling is a plain transfer anyone may
trigger.

**deBridge's validators** are trusted for messages. A forged message could mint
unbacked mirror tokens or redeem the backing, so what the entry holds for TRON
users is exposed to them. `depositCap` bounds it: assets in the deposit queue
plus shares backing the mirror.

**Takers** are trusted for nothing. An order states the least it accepts.

## What has to be run

The contracts wait for calls that somebody has to make. All of them are
permissionless unless marked. The cross-chain service in `ops/` does not make
them yet, so until it does a stage is run by hand.

- Claim deBridge messages on their destination chain: acknowledgements and
  cancels of deposit orders on TRON; redemptions, payout updates and cancels of
  payout orders on Base. A message sent with exactly the fee carries no reward
  and deBridge does not execute it by itself.
- `finalizeDeposits` for deposits whose epoch has cleared.
- `claimPayout`, then `settlePayout` with a current quote (keeper, during the
  window).
- `cancelDepositOrder` for deposit orders past their deadline.
- `cancelPayoutOrder` (keeper or payee) and `reopenPayout` for payout orders
  nobody fills, then settle again.
- `retryRedeem` after a `RedeemQueueFailed` event.
- Watch for `Insolvent`: it means the vault's arithmetic and the connector's no
  longer agree, and nothing more may be minted.

## Deploying a stage

Every phase reads and simulates first and stops there. It signs and sends only
when that run is started with `TRON_ENTRY_BROADCAST=yes`. Variables are
described in `.env.example`.

```bash
npm run tron-entry:deploy-tron   # 1. TronGateway and its mirror token, on TRON
npm run tron-entry:deploy-base   # 2. EvmTronConnector on Base, bound to the gateway, limits set
npm run tron-entry:pair-tron     # 3. the gateway bound to the connector: the stage is live
npm run tron-entry:verify        # 4. read-only check of both sides, no key
```

- A stage has a name, `TRON_ENTRY_STAGE`, and one record,
  `deployments/tron-entry/<stage>.json`. Phases are idempotent: each looks at
  the chain and sends only what is missing.
- The vault is named with `TRON_ENTRY_VAULT` and has no default. Phase 2 refuses
  a vault recorded as the hub of a production deployment.
- Deposits stay closed until phase 2 sets the limits, and the gateway builds no
  order and mints nothing until phase 3 binds it. Both bindings are permanent,
  so phase 3 binds the gateway only after reading from Base that the connector
  is bound to it.
- The deployer owns each contract while it is configured. With
  `TRON_ENTRY_BASE_OWNER` and `TRON_ENTRY_TRON_OWNER` set, ownership is offered
  to those accounts, and each has to call `acceptOwnership()`.
- The scripts live in `scripts/tron-entry/`, not in `deploy/`: `hardhat deploy`
  loads every file under `deploy/`, and the cross-chain phase scripts there
  start when loaded.

TRON contracts are compiled with solc 0.8.24 for `istanbul` by
`npm run compile:tron`, which phase 1 runs first.

### Rehearsal

```bash
BASE_RPC_URL=<a Base node> scripts/tron-entry/rehearsal/run.sh
```

Starts a local fork of Base, runs phase 2 against it (dry, sending, and again),
and drives the connector it deployed against the fork's copy of the live vault
and of deBridge: a deposit, the exit from an uncleared epoch, message
authentication, a payout order, its cancellation, and a payout on Base. It
sends nothing to a live network and uses no key from `.env`.

## Tests

```bash
forge test --match-path 'test/connectors/*'                     # unit, fuzz, invariants
forge test --match-path 'test/forking/TronEntryBaseFork.t.sol'  # live deBridge and USDC on a Base fork
npm run test:deploy                                             # deploy configuration and its checks
```

The deploy scripts ship the Hardhat build, which targets EVM `paris`, as every
live cross-chain contract does. `FOUNDRY_EVM_VERSION=paris forge test` runs the
suites on that same code.

A change to a custom error of these contracts changes `ops/src/errors.json`,
the list the ops service names reverts with. Regenerate it with
`npx hardhat compile && node ops/scripts/extract-errors.js`; the ops tests fail
on drift.

## Measured on 2026-12-04

| What | Value |
|---|---|
| DLN order fee | 0.001 ETH on Base, 4 TRX on TRON, plus 4 bps of the amount given |
| Gate message fee | 0.001 ETH from Base, 4 TRX from TRON |
| `onDeposit`, first deposit, live USDC | about 468,000 gas; the hook is given 1,000,000 by default |
| Gateway deployment, simulated on TRON mainnet | 2,998,530 energy, about 300 TRX at 100 sun |

## Not verified yet

- The gateway's functions in the TVM. Its deployment was simulated on TRON
  mainnet; its calls can only be exercised on a deployed gateway, which is the
  first step of a stand run.
- A real order created on TRON's DlnSource, and how live takers treat an order
  with a hook that was created on-chain rather than through the deBridge API.
- Clearing against the stand vault with the entry attached. On a fork nobody
  commits the vault's ticks; the paths are covered by the unit suite on the
  same vault code.
