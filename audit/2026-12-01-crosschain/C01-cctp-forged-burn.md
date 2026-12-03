# AUDIT-C01 — Forged CCTP "burn" accepted by `CctpV2Adapter` (Critical)

Status: **fixed in this branch** (`contracts/crosschain/bridges/CctpV2Adapter.sol`), **live contracts still
vulnerable** until the remediation in §6 is executed.

## 1. Where

- `contracts/crosschain/bridges/CctpV2Adapter.sol` `finalize()` (pre-fix lines 184-205).
- Consumed by `contracts/crosschain/ChainAgent.sol` `receiveBridge()` (lines 303-328) and by the NAV
  engine `ops/src/snapshot.ts` (`TransferIndex`, `consistentCut`, `inFlightAt`).
- Live instances (verified read-only with `cast` on 2026-12-01):

| Chain | ChainAgent | CctpV2Adapter | `isAdapter` | peer configured |
|---|---|---|---|---|
| Base (hub) | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x26f9955157CeE02A39B61739abe7A520aB9868ea` | true | Arbitrum, Ethereum |
| Arbitrum | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x12a6126507012368c8a4523437f7c3422CBFea0f` | true | Base hub |
| Ethereum | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4` | true | Base hub |

## 2. Root cause

`finalize` authenticates a CCTP V2 message **only through fields of the burn body**:
`mintRecipient == agent`, `messageSender == registered peer adapter`, and then trusts
`hookData = (transferId, srcAgent)`. Those body fields are authentic **only if the body was produced by
Circle's `TokenMessengerV2.depositForBurnWithHook`**. That is proven by the message **header**
(`sender == remote TokenMessenger`, `recipient == local TokenMessenger`), which the adapter never read.

CCTP V2 is a generic messaging protocol:

- `MessageTransmitterV2.sendMessage(destinationDomain, recipient, destinationCaller, minFinalityThreshold,
  messageBody)` is **permissionless**; `sender` becomes `msg.sender`, everything else is caller-chosen.
- Circle's attestation service attests **every** emitted message (optionally at fast finality).
- On the destination, `receiveMessage` checks attestation, domain, nonce, version and `destinationCaller`,
  then calls `recipient.handleReceive{Finalized,Unfinalized}Message(...)` — any contract that returns `true`.

So an unprivileged attacker emits a message whose `messageBody` is a byte-perfect copy of a burn body
(mintRecipient = victim agent, messageSender = peer adapter, hookData = any transferId + peer agent),
with `recipient` = their own handler contract and `destinationCaller` = the victim adapter. Their handler
transfers 1 wei of USDC to the victim agent during the callback, so `ChainAgent.receiveBridge` measures
`amount = 1 > 0` and books `_received[transferId]` and emits `BridgeIn`.

The sibling `CctpSolanaAdapter` does bind the header (`sender`, `recipient`, `destinationCaller`,
finality) — the EVM adapter was never brought to the same standard. The threat model's T26 states the
exact (incorrect) assumption: *"the source adapter is authenticated via the burn's `messageSender`"*.

## 3. Impact

1. **Permanent freeze of in-flight principal (transferId squatting).** `transferId =
   keccak256(abi.encode(block.chainid, agent, ++nonce))` is public and predictable. Pre-claiming the next
   id of the hub (or of any spoke → hub return) makes the real transfer undeliverable: `receiveBridge`
   reverts `AlreadyReceived` after the mint and rolls it back, and nobody else can call
   `receiveMessage` because `destinationCaller` is the adapter, whose `finalize` is `onlyAgent`. The burned
   USDC can only be recovered with an emergency `ChainAgent` upgrade. Squatting spoke → hub ids blocks the
   recalls that fund epoch redemptions.
2. **NAV service halt.** A `BridgeIn` for an id that no agent ever sent makes
   `ops/src/snapshot.ts::consistentCut` throw `receipt … has no BridgeOut in the index`; `buildSnapshot`
   and `verifyTick` fail on every run, Ticks stop, and after `maxTickAge` (2 h) every clearing, instant
   exit and hub send halts. The receipt is permanent, so this does not self-heal.
3. **NAV corruption.** A squatted id drops the real transfer out of `inFlightAt` (matched by id only):
   the principal disappears from NAV (quarantine, or a silent loss inside the down bucket), and an overdue
   stuck transfer sets `FLAG_OVERDUE_IN_FLIGHT` (`maxOverdueInFlight = 0`), blocking deposit clearing and
   hub sends until ADMIN writes the full amount down.

Cost to the attacker: gas on two L2s plus 1 wei of USDC per id. No privileges, no race needed.

## 4. Proof of concept

`test/audit/CctpForgedMessage.t.sol` (Base + Arbitrum mainnet forks; the attester set of the real
Arbitrum `MessageTransmitterV2` is replaced by a test key because Circle's signature cannot be produced
in a test; the forged message is emitted by the **real** Base `MessageTransmitterV2` from an
unprivileged EOA and delivered through the **live** deployed ChainAgent + adapter):

| Test | Result |
|---|---|
| `testControl_HonestTransferIsDelivered` — the harness delivers an honest 50 USDC hub → Arbitrum transfer | PASS |
| `testExploit_SquatNextTransferIdFreezesRealTransfer` — attacker books the hub's next id for 1 wei; the real 50 USDC transfer then reverts `AlreadyReceived`, direct `receiveMessage` reverts `Invalid caller for message`, the nonce stays unused | PASS (exploit works on live code) |
| `testExploit_ReceiptWithoutAnySend` — `BridgeIn` for an id the hub never sent, attributed to the hub agent | PASS (exploit works on live code) |
| `testFix_HeaderBoundAdapterRejectsForgery` — the fixed adapter, etched at the live adapter address, rejects the forgery and still delivers the honest transfer through real CCTP | PASS |

Run: `forge test --match-path test/audit/CctpForgedMessage.t.sol -vv` (needs `BASE_RPC_URL`,
`ARBITRUM_RPC_URL`; read-only forks, nothing is broadcast).

## 5. Fix (this branch)

`CctpV2Adapter.finalize` now:

- binds the header: version 1, `destinationDomain == localDomain`, `sender ==
  tokenMessenger.remoteTokenMessengers(sourceDomain)` (Circle's own registry, non-zero),
  `recipient == local TokenMessenger`, `destinationCaller == this adapter`, burn-body version 1, and
  `minter.getLocalToken(sourceDomain, burnToken) == asset`;
- requires the measured mint to the agent to be at least `amount - maxFee` from the (now authentic) body,
  so a receipt can never be booked for tokens that did not come from that burn.

No storage layout change. Tests: `test/forking/CctpV2Adapter.t.sol` extended with header-sender,
header-recipient, header-destinationCaller and short-mint rejections; all 199 non-fork tests pass.

`ChainAgent.disableAdapter(address)` (guardian/ADMIN, instant; re-enable only through the Timelock's
`setAdapter`) was added because `receiveBridge` had no emergency stop at all
(`test/audit/ChainAgentEmergency.t.sol`).

## 6. Remediation of the live deployment (order matters)

1. **Now, no code:** guardian `disableRoute` on every EVM route of every agent (instant). Confirm nothing
   is in flight (on 2026-12-01: hub nonce 1 and Arbitrum nonce 2, all received). Remove the unneeded
   spoke↔spoke peers (Arbitrum trusts Ethereum's agent and vice versa, CFG-9): they only widen the set
   of origins a forged message can claim.
2. **Now, ops:** ship the NAV-engine hardening (receipts matched on source chain + source agent +
   destination chain, unmatched receipts ignored and alerted instead of throwing) so a phantom receipt
   cannot halt Ticks. See the ops findings.
3. **Contain the old adapters:** either upgrade the ChainAgent proxies to this branch's implementation and
   call `disableAdapter(old)` instantly, or queue Timelock `setAdapter(old, false)` on all three agents
   (24 h window during which phantom receipts remain possible — step 2 is what keeps that window safe).
   The ProxyAdmins are owned by the governance EOA today (instant upgrade); that key is EIP-7702
   delegated (CFG-1) — clear the delegation before using it for anything else.
4. **Deploy the fixed adapter** on every chain, then through the Timelock: `setRemote` both ways,
   `setAdapter(new, true)`, `addRoute` with **new** route ids (endpoints are permanent), limits as before.
5. **Monitor:** alert on every `BridgeIn` without a matching `BridgeOut` (source chain, source agent,
   amount ≥ minReceive), and on `AdapterUpdated` / `RouteAdded`.
