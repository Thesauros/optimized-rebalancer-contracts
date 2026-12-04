---
title: TRON entry stage design
date: 2026-12-04
status: implementation
project: optimized-rebalancer-contracts
author: cto-agent
---

# Design: tron-entry

Test results and on-chain reads are in `verification.md`. This file records
what was found in the branch, the decisions, and what was considered and
rejected.

## Why the branch was rebuilt

Each line was read from the committed code (`96ad7ab`) and from the source or
the state of the contract it talks to.

| Finding in the branch | What the other side actually does | Consequence |
|---|---|---|
| The connector called `vault.deposit` and `vault.redeem` on `IRebalancer`, and its deploy script targeted `0xCA60…79B8`, an older vault that `deployments/ADDRESSES.md` does not list | The cross-chain vault is `EpochVault`: `requestDeposit`, `requestRedeem`, `claim`, priced when an epoch clears. It has no synchronous pair | The connector could not be attached to the cross-chain vault at all |
| Payouts and refunds on TRON used `SafeERC20.safeTransfer` | TRON USDT returns `false` from a successful `transfer` | Every payout and every refund reverts |
| The DLN hook was `abi.encode(envelope)` | The DLN external call adapter reads the first byte as the envelope version and accepts only `1` | No hooked order could ever be filled |
| Hooks were trusted when `msg.sender` was deBridge's executor | Anyone can fill an order that was never created on the source chain, through that same executor, with any payload | A delivery of 1 wei could take a victim's request id and block the real deposit for good |
| The remote contract was the order authority and had no function that cancels; refunds were `onlyOwner` | Only the order authority can cancel an unfilled order | Money in an unfilled order stayed there, and getting it back depended on the owner |
| Neither contract accepted the native coin | A cancelled order refunds its fixed fee in the native coin by a plain transfer | The refund of a cancelled order reverts |
| The messenger stored the gate's call proxy as an immutable | deBridge can replace the call proxy | After a replacement every message would be rejected for ever |
| The deploy script defaulted to `TXLAQ63X…` as mainnet USDT | Mainnet USDT is `TR7NHqje…Lj6t` | A mainnet gateway would have been built on another token |
| `npm run deploy:base-tron-connector` ran `hardhat deploy --tags …` | hardhat-deploy loads every file under `deploy/`, and `deploy/crosschain/01` to `06` start their `main()` when loaded | The command would have started the cross-chain phases with the deployer key |
| The tests ran on an OpenZeppelin ERC20, a mock bridge and a mock messenger | | None of the above could show in a test |

The first finding alone meant a rewrite of the connector. The others meant
that the rest could not be kept either.

## Shape

Two contracts, bound to each other once.

- `TronGateway` on TRON, with `TronTUSDT`, the mirror token it deploys.
- `EvmTronConnector` on Base. It is an ordinary depositor and share holder in
  the vault. It has no role there, and the vault is not changed and does not
  know TRON exists.

Both inherit `DeBridgePeer` and compile the same `ConnectorCodec`, so the two
sides cannot disagree on an encoding. There are no separate bridge or messenger
adapters: they added contracts and trust edges and carried no decision of their
own.

The mirror is a claim on vault shares. Its value follows the share price. It is
not a stablecoin, and the token says so.

## Two transports, and what each proves

This is the decision everything else follows from.

A gate message is executed by deBridge's call proxy after the validators signed
it, and the proxy reports the chain and the address it was sent from. A DLN
fill proves nothing of the kind: whoever fills supplies the order data, and the
destination chain does not check that the order exists on the source chain.

So:

- The mirror is minted, and shares leave the backing, on messages only.
  `onlyPeerMessage` reads the call proxy from the gate on every call, and
  checks the proxy, the source chain and the sender.
- `onDeposit`, the hook of a deposit order, is open to anyone. It takes what
  the caller has approved, queues it in the vault for the receiver the caller
  named, under an id the connector assigns. A forged call can only give its own
  money to somebody. Restricting the hook to deBridge's executor would add
  nothing, because a forged order reaches it through that executor too.
- `ref`, the depositor's reference, is echoed in events and identifies nothing.
- The connector cannot tell which chain a deposit was given on, and does not
  need to.

## Deposits are DLN orders the user creates

The user creates the order on TRON's DlnSource directly. The gateway only
builds it, in the view `depositOrder`. An earlier iteration of this work took
the USDT into the gateway and created the order from there; it was dropped.

- On TRON a USDT transfer costs about 65,000 energy to an existing holder and
  about 130,000 to a new one, and a storage slot costs 20,000 when first
  written. The deBridge API estimates 275,000 energy for creating an order.
  Passing the money through the gateway adds a transfer and a record to every
  deposit, which is 60 to 100 percent on top.
- A gateway that takes the money becomes the party that refunds it. With a
  direct order DLN refunds the account the order names, and the gateway holds
  nothing that could be lost or stuck.
- Orders built by the deBridge API with `dlnHook` have the same form, so a
  client can use either.

The cost is that a deposit is two calls from the user's wallet, an approval and
`createOrder`, and that the client has to build the order. A wrapper can be
added later without changing the connector.

The hook is `0x01` followed by the encoded envelope, with
`requireSuccessfulExecution` set and delayed execution off. A hook that reverts
therefore reverts the whole fill, and the money cannot be parked in deBridge's
adapter: an order is either delivered into the vault queue or stays open.

`cancelDepositOrder` reads the hook instead of rebuilding and comparing it, so
an order made by other tooling is recognised whatever it put in the fields that
do not matter.

## Deadlines

A DLN order has no deadline of its own. The deadline is an argument of the
hook, and the order id commits to the hook's hash, so the deadline is a
property of the order. `onDeposit` refuses a fill after it and
`cancelDepositOrder` refuses a cancel before it, which is why the two cannot
race.

The connector is the order authority of every deposit order, because DLN lets
nobody else cancel. Cancelling after the deadline is the only use it makes of
that authority, anyone may trigger it, and the refund goes to the beneficiary
the order names or, when it names none, to its maker.

`depositOrder` keeps a deadline between 10 minutes and 7 days ahead.

## The vault is asynchronous

Both directions are queues.

- `onDeposit` calls `requestDeposit`. Shares exist only after the epoch clears,
  so the mirror is minted later, by `finalizeDeposits`. One message carries up
  to 16 deposits, which keeps its delivery on TRON within a predictable energy
  budget and spreads one message fee over the batch.
- A redemption is burned on TRON first and counted on Base when its message
  arrives. If the vault refuses the request at that moment, for example while
  redemption requests are paused, the message is still consumed and the
  redemption stays recorded for `retryRedeem`. A message that reverted would
  have to be claimed again by somebody.
- `vault.claim` is permissionless and pays the recorded receiver, so a third
  party can claim for the connector, and then the amount is not returned to
  it. The connector computes it with the vault's own arithmetic, and
  `_requireSharesBacked` and `_requireAssetsBacked` compare the result with
  what it holds. A mismatch reverts with `Insolvent` rather than letting the
  mirror be minted on a number the balance does not support.
- A deposit whose epoch closed and was not cleared for `stuckDepositDelay` can
  be withdrawn by anyone through the vault's own `cancel`. A TRON depositor
  cannot call the vault, and this is the same exit every other depositor has.
  The delay is fixed at deployment, between 1 and 30 days.

## Payouts

A redemption carries the least its owner accepts, `minAssetsOut`.

- For `keeperWindow` after a payout is ready only the keeper settles it, at any
  amount not below the minimum. This lets it pass on a quote better than the
  minimum.
- After the window anyone settles it, at exactly the minimum. A stranger then
  cannot make the terms worse than the owner accepted, and cannot park the
  money in an order priced so high that no taker fills it.
- A payout order names the gateway as its authority and the connector as its
  cancel beneficiary. The payee or the keeper cancels an unfilled order from
  TRON; the money can only come back to the connector. `reopenPayout` accepts
  DlnSource's own `ClaimedCancel` status as the proof, because the refund is a
  plain transfer with no callback.
- The order fee is paid by whoever settles and is credited back to that
  account if the order is cancelled.
- The controller of a payout can change its receiver and minimum, or redirect
  it to Base, from TRON. Messages are not ordered, so every update carries a
  sequence number, an older one is consumed without effect, and an update that
  overtook its redemption reverts so that it stays claimable.
- A refunded deposit becomes a payout without a minimum. It cannot be bridged
  until its receiver chooses one. Nobody else is in a position to choose a
  price for it.

The connector is not told that an order was filled on TRON. A payout that was
delivered stays `Bridging` in its records. Reporting should read the order's
status on DlnSource.

## Accounting

Four ledgers, each paired with a balance:

| Ledger | Meaning | Must be covered by |
|---|---|---|
| `pendingDepositAssets` | deposits queued in the vault | the vault's requests |
| `allocatedShares` | shares behind minted or acknowledged mirror tokens | the connector's share balance |
| `queuedRedeemShares` | shares of redemptions the vault has not accepted yet | the connector's share balance |
| `pendingPayoutAssets` | the vault asset owed in ready payouts | the connector's asset balance |

`nativeOwedTotal` does the same for order fees to be returned.

The order of the two sides keeps the mirror supply at or below
`allocatedShares`: an acknowledgement is counted on Base before it is minted on
TRON, and a redemption is burned on TRON before it is counted on Base.

Token movements are checked by balance, in `ExactTransfer`, not by return
value. The same code then works for TRON USDT, for tokens that return nothing
and for standard ones, and a fee-on-transfer token is refused.

## Powers

The owner of the connector pauses new deposits, sets the limits, names the
keeper, binds the gateway once and recovers tokens other than the vault asset
and the share. The pause covers `onDeposit` only. The native coin leaves the
connector only as a fee the caller brought with the call, or as the refund of
an order fee to the account that paid it.

The owner of the gateway binds the connector once, names the keeper, sets the
redemption minimum up to 10 shares and the hook gas between 300,000 and
5,000,000, and recovers tokens sent there by mistake. Nothing on the gateway
can be paused.

A keeper can delay and cannot take. On Base it can hold a payout for the length
of its window. On TRON it can cancel a payout order before a taker fills it.
Against both, the holder can redirect the payout to Base, where settling is a
plain transfer anyone may trigger.

Ownership is two-step on both sides.

## Trust and exposure

- **deBridge validators.** A forged message could mint the mirror without
  backing or release the backing. What the entry holds is exposed to them, and
  `depositCap` is the bound: the deposit queue plus `allocatedShares` may not
  exceed it. The cap counts a share as one unit of the asset. It limits size
  and is not a valuation.
- **deBridge governance** can cancel an unfilled order that names a cancel
  beneficiary. The refund still goes to that beneficiary.
- **Takers** are trusted for nothing. An order states the least it accepts.
- **The vault.** Its roles keep every power they have over any depositor. A
  frozen accountant or a backlog of epochs delays TRON users as it delays
  everybody.

Replay protection of messages is the gate's. Redemptions and payout updates
are also idempotent on the connector. Acknowledgements are not.

## Known limits

- Messages sent with exactly the fee carry no reward, and deBridge does not
  execute them by itself. Somebody has to claim them on the destination chain.
- Hand-built orders outside what `depositOrder` produces are not supported: an
  envelope that allows delayed execution or does not require success, an order
  given on a chain whose engine is not EVM-compatible, a `refundTo` that cannot
  receive TRX.
- `EvmTronConnector` is 23,308 bytes when built for `paris`, 1,268 below the
  contract size limit.
- At small sizes the fixed costs dominate. deBridge quoted, on 2026-12-03, for
  plain orders: 100 USDT on TRON for 98.06 USDC on Base, and 100 USDC on Base
  for 92.04 USDT on TRON; 1,000 for 996.17 and 1,000 for 990.99. That is about
  1.7 in and about 7.6 to 7.8 out as a fixed part, plus 21 and 14 basis
  points. On top come 4 TRX for each order or message from TRON, 0.001 ETH for
  each from Base, and energy.

## Considered and rejected

- **A nonce on every acknowledgement.** It repeats the gate's replay protection
  and costs a storage write on TRON for each message.
- **Packing the connector's records.** Storage on Base is cheap and the fields
  are read by people.
- **Owner recovery of surplus vault asset.** The surplus cannot be told apart
  from money that is owed without trusting the same ledgers the recovery would
  bypass.
- **Orders with delayed execution.** They let money rest in deBridge's adapter,
  outside every exit described above.
- **Restricting `onDeposit` to deBridge's executor.** See the transports.

## The stage

"Separate stage" is implemented as isolation that the tooling enforces, not as
a convention.

- **Fresh contracts, named stage.** `TRON_ENTRY_STAGE` is required, and a stage
  has one record, `deployments/tron-entry/<stage>.json`.
- **The vault is a decision.** `TRON_ENTRY_VAULT` has no default. Phase 2 reads
  the vault and deBridge from the chain and stops if they are not what the
  configuration expects, and refuses a vault this repository records as the hub
  of a deployment whose profile is not `stand`.
- **Sending is a decision of the run.** Every phase reads, simulates and
  stops. It signs only when started with `TRON_ENTRY_BROADCAST=yes`. The reason
  is specific: `dotenv` falls back to `./.env` when the file it was pointed at
  does not exist, so a script with a default of sending found the developer's
  deployer key during a test. A key lying in `.env` is not an instruction. A
  dry run needs no key; it estimates as a named address.
- **Outside `deploy/`.** The scripts are in `scripts/tron-entry/` and each runs
  only as the entry module, for the reason in the table above.
- **Closed until configured.** A connector accepts no deposit before its limits
  are set, and the gateway builds no order and mints nothing before it is
  bound.
- **Bindings are permanent, so their order is fixed.** Phase 2 binds the
  connector to the gateway. Phase 3 binds the gateway only after reading from
  Base that the recorded connector has code and is bound to this gateway.
- **Idempotent phases.** Each looks at the chain and sends what is missing.
  Phase 1 writes the pending deployment before waiting for it, so an
  interrupted run is picked up instead of deployed twice.
- **Phase 4 is read-only** and takes no key. It checks both sides against the
  record and against each other and fails on any difference.

Defaults: keeper window 1 hour, stuck deposit delay 7 days, hook gas 1,000,000,
redemption minimum 1 share. The deposit minimum and cap have no default.

## Compile targets

TRON runs the gateway built by solc 0.8.24 for `istanbul`; the shared files are
`pragma ^0.8.20` for that reason. Base runs the connector built by solc 0.8.33
for `paris`, through Hardhat, as every live cross-chain contract is. Forge's
default profile builds for a newer EVM, so the suites are also run with
`FOUNDRY_EVM_VERSION=paris`, and the two `paris` builds were compared byte for
byte.

## Shared test fixture

`test/tick/TickFixture.sol` gained two virtual hooks, `_startClock` and
`_newAsset`, with their previous bodies as defaults. The fork test overrides
them to stay at the forked block and to build the stack on live USDC. The
first is not cosmetic: forge 1.10.1 resolves the hash of a block below the
fork pin by walking back from the pin, one request per block. After the
fixture's `vm.roll(1_000)` on a Base fork the next roll would need some 55
million requests, and the suite does not finish.

## Static analysis

The branch triaged eleven High findings in functions that no longer exist. The
new code has three, all in `EvmTronConnector`, and `slither.db.json` now holds
those with their reasons: two balance reads that are the ends of an exact-delta
measurement inside `nonReentrant` functions, and one write after `createOrder`
of a value only `createOrder` returns.
