# Thesauros cross-chain security audit — 2026-12-01

Branch `fix/audit-core` (from `main` @ `ebe0cac`). Line numbers in findings refer to the audited
commit `ebe0cac` unless stated otherwise. Out of scope by instruction: the number of signers / the
threshold of the governance multisigs.

## Summary

- **1 Critical, live on mainnet.** `CctpV2Adapter.finalize` checks only burn-message body fields
  (`mintRecipient`, `messageSender`, `hookData`) and not the CCTP header (`sender`/`recipient`/
  `destinationCaller`). In CCTP V2 `MessageTransmitterV2.sendMessage` is permissionless and Circle
  attests every message. Anyone can "deliver" a fake `BridgeIn` with any `transferId` to a `ChainAgent`
  for 1 wei: (1) pre-claim the hub's next `transferId` and freeze the real transfer forever
  (`AlreadyReceived`), (2) stop the NAV service (phantom receipt → `consistentCut` throws → no Ticks
  are committed → after 2 h clearing, instant exits and hub sends stop), (3) distort NAV. Proven on
  Base+Arbitrum forks against the **actually deployed** contracts. Fixed in code (header binding +
  actual-mint check + emergency `disableAdapter`); **the live adapters must be replaced**, in the order
  given in C01-cctp-forged-burn.md §6.
- **5 High:** OPS-1 (the NAV engine treated any receipt with the same id as the delivery; fixed),
  SOL-1 and SOL-2 (Solana program; fixed), SOL-3 (one dead Kamino reserve freezes all Solana capital;
  open, blocks Solana activation), CFG-1 (see below; open).
- **Medium:** HUB-1 and CFG-6 fixed in code; OPS-2…OPS-5, SOL-4, SOL-5, CFG-2…CFG-5, CFG-7 open, with
  recommendations.
- **Deployment/governance (live state):** the governance key `0xafA9…8F9D` is an EOA with an EIP-7702
  delegation (MetaMask DeleGator) on Base and Arbitrum, and the same key owns every ProxyAdmin,
  Timelock, ProviderManager and role (CFG-1, High: clear the delegation now; the signer count is out
  of scope). The "governance is a Safe" checks in the rotation scripts accept such an EOA (CFG-5). The
  stand's epoch deposit cap was raised to 100,000 USDC through an opaque Timelock operation (CFG-7).
  The Base/Arbitrum ProviderManagers are the old build (CFG-3). The Arbitrum strategy runs the legacy
  implementation (CFG-4). Code upgrades bypass the Timelock (CFG-2).
- Solana is not activated yet: every SOL finding is pre-launch. Activate only after SOL-3/4/5.
- Every change is covered by tests: Foundry (unit/tick/audit + CCTP forks), ops `node --test`, the
  Rust host harness. Results and commands in §7.

## 1. Scope and method

| Area | Files |
|---|---|
| EVM transport | `contracts/crosschain/ChainAgent.sol`, `bridges/CctpV2Adapter.sol`, `bridges/CctpSolanaAdapter.sol`, `interfaces/IBridgeAdapter.sol` |
| Hub accounting | `contracts/tick/{TickAccountant,NavSnapshot,EpochVault,EpochVaultLogic,EpochVaultStorage}.sol` + interfaces |
| Strategy (as held by agents) | `contracts/Rebalancer.sol`, providers as wired into the cross-chain strategies |
| Solana | `solana/programs/chain-agent/src/{lib,kamino}.rs`, `ops/src/solana/*`, `ops/src/native.ts` |
| Off-chain | `ops/src/*` (NAV engine, relayer, keeper, exec, monitor, indexer, config/preflight), compose/Dockerfiles |
| Deployment / governance | `deploy/crosschain/*`, `deployments/*/crosschain.json`, Timelock/AccessManager, live on-chain state (read-only) |

Method: line-by-line manual review by the lead auditor of every in-scope contract and of the NAV
engine, plus four parallel deep-dives (Solana, hub accounting, ops, deployment/governance) whose
claims were re-verified before inclusion. Every finding rated Medium or above has an executable
proof. Tools: Foundry (unit, invariant, **mainnet forks of Base, Arbitrum, Ethereum**), Slither 0.11.6,
Semgrep (TS/Node/secrets/Docker rulesets), `cargo test`/`clippy` with a host harness that runs the
real Anchor entrypoint, `node --test` with fake JSON-RPC worlds, `cast` read-only calls against the
live deployment. Nothing was broadcast to any network.

## 2. Severity summary

| ID | Title | Severity | Status |
|---|---|---|---|
| **C-01** | Forged CCTP "burn" accepted by `CctpV2Adapter` (header not bound) | **Critical** | **Fixed in code; live adapters must be replaced** |
| OPS-1 | NAV engine treats any `BridgeIn` with the same id as the delivery | High | Fixed |
| SOL-1 | Retiring a lower-index Kamino strategy strands every higher-index one | High | Fixed |
| SOL-2 | Permissionless `Observe` can mark a healthy reserve "unknown" and halt hub NAV | High | Fixed |
| SOL-3 | One unreadable Kamino reserve freezes all Solana capital; tolerance does not work on-chain | High | Fixed in code on `fix/solana-sol3-dead-reserve` (not deployed; `cargo build-sbf` in CI pending) |
| HUB-1 | Overdue (possibly lost) in-flight value is paid out in full to exiters | Medium | Fixed |
| OPS-2 | Persisted transfer index has no integrity; keyless services can write it | Medium | Open (narrowed by OPS-1) |
| OPS-3 | Single RPC per chain, no spoke freshness bound, verifier shares the RPC | Medium | Open |
| OPS-4 | No CCTP V2 re-attestation path for expired attestations | Medium | Open |
| OPS-5 | Key isolation is nominal: nav/keeper/relayer each hold all hot keys | Medium | Open |
| SOL-4 | Sequence griefing through permissionless `Observe`; journal wedges retries | Medium | Open |
| SOL-5 | Solana route immutable; a fee above its cap strands a transfer forever | Medium | Open |
| HUB-2 | ADMIN-speed `ratifyTick` ignores the offer side, depositors overpay | Low | Fixed |
| HUB-8 | Hub can bridge to a chain the accountant does not track | Low | Fixed |
| AGT-1 | `receiveBridge` has no instant containment lever | Low | Fixed (`disableAdapter`) |
| SOL-6 | Allocate cap checked against every strategy, not the target | Low | Fixed |
| OPS-7 | Monitor crashes while a Solana→Base transfer is in flight | Low | Fixed |
| HUB-3 | Forward pricing (Tick after cutoff) not enforced on-chain | Low | Open |
| HUB-4 | Epoch deposit capacity can be squatted for free (cancel after cutoff) | Low | Open |
| HUB-5 | Hub-chain snapshot entries not cross-checked against hub state | Low | Open |
| OPS-6 | RPC API keys leak into logs, `/status` and Telegram | Low | Open |
| OPS-8 | Monitor misses most governance/config change events | Low | Partially (stray receipts now critical) |
| OPS-9 | Index never prunes receipts orphaned by a reorg | Low | Open |
| OPS-10 | `tx.wait()` without timeout, no fee bumping, shared nonce resets | Low | Open |
| SOL-7 | Single-step governance handover, no events, on Solana | Low | Open |
| CFG-1 | Governance key is an EIP-7702 delegated MetaMask account holding every power instantly | High | Open — clear the delegation now (§5.5) |
| CFG-2 | Code upgrades bypass the Timelock (ProxyAdmin owner) | Medium | Open |
| CFG-3 | Base/Arbitrum ProviderManagers allow instant Compound market repointing | Medium | Open |
| CFG-4 | Arbitrum strategy still on the legacy implementation | Medium | Open |
| CFG-5 | Release "is a Safe" checks accept EIP-7702 EOAs | Medium | Open |
| CFG-6 | No fast inbound stop on deployed agents | Medium | Fixed in code (AGT-1), deploy pending |
| CFG-7 | Stand deposit cap raised 200× through an opaque raw-calldata Timelock op | Medium | Open |
| CFG-8 … CFG-13 | Untracked executors, spoke↔spoke peers, adapter-replacement tooling, monitor lookback, registry drift, treasuries | Low | Open |
| HUB-6, HUB-7, HUB-9, HUB-10, OPS-11, SOL-8, CFG-14, INF-1…INF-5 | Informational | Info | See §5.5, §5.6 |

Deployment / governance findings come from the read-only live-state review (§5.5).

## 3. System model in one paragraph

Users deposit and redeem on the Base hub `EpochVault` in epochs, priced forward from `TickAccountant`
Ticks. A NAV updater commits snapshots whose hub fields are bound on-chain (checkpoints +
`blockhash`) while remote position values and in-flight transfers are trusted within rate buckets.
Capital moves through `ChainAgent`s on every chain (hub, Arbitrum, Ethereum; Solana pending) along
Timelock-fixed routes over CCTP V2; a transfer is "in flight" from `BridgeOut` on the source until a
`BridgeIn` with the same `transferId` on the destination — **as seen by the off-chain NAV engine**.
That last sentence is the system's weakest joint: whatever can produce a `BridgeIn` for an arbitrary
id controls both the destination agent's dedupe set and the engine's view of what is in flight.
C-01 and OPS-1 are exactly that.

## 4. Critical

### C-01 — Forged CCTP "burn" accepted by `CctpV2Adapter`

Full write-up, live addresses, PoC table and the live-remediation order: **[C01-cctp-forged-burn.md](C01-cctp-forged-burn.md)**.

- Where: `contracts/crosschain/bridges/CctpV2Adapter.sol:184-205` (`finalize`).
- Root cause: only burn-BODY fields are checked; the CCTP HEADER (`sender`, `recipient`,
  `destinationCaller`) — the only proof the body was produced by `TokenMessengerV2` — is ignored.
  `MessageTransmitterV2.sendMessage` is permissionless and attested by Circle.
- Impact: permanent freeze of any predictable future transfer (`transferId` squatting); a single
  phantom receipt halts Tick production (via OPS-1) and with it clearing, instant exits and hub sends;
  NAV corruption. Unprivileged, ~$0.1 + 1 wei per id. Live on Base/Arbitrum/Ethereum agents.
- PoC: `test/audit/CctpForgedMessage.t.sol` — 3 exploit/control tests PASS against the live deployment
  on forks; `testFix_HeaderBoundAdapterRejectsForgery` PASS with the fixed adapter.
- Fix (done): header binding through Circle's own registries, mint ≥ `amount - maxFee` check,
  `ChainAgent.disableAdapter` emergency lever. Live adapters are immutable → redeploy + new routes.

## 5. Findings

### 5.1 High

#### OPS-1 — NAV engine treats any `BridgeIn` with the same id as the delivery (High; Critical with C-01) — **Fixed**

- Where: `ops/src/snapshot.ts:267` (receipts keyed by id, source fields dropped), `:363`
  (`consistentCut` throws on a receipt without a send), `:430` (`inFlightAt` drops a send on any
  receipt with its id); `relayer.ts:70`, `monitor.ts:178`, `exec.ts:183`.
- Root cause: the engine never checked that a receipt was booked on the transfer's destination chain,
  from its source agent, for at least `minReceive`; a later-scanned chain overwrote an earlier receipt.
- Impact (with C-01): (i) a forged 1-wei receipt on another spoke removes a real 250k transfer from NAV;
  (ii) a receipt for a never-sent id throws in every `buildSnapshot`/`verifyTick` → Ticks stop forever;
  (iii) a forged receipt above another chain's ref overwrites the real one → the delivered amount is
  counted twice. The relayer and monitor were blinded the same way.
- Evidence: `ops/test/audit-ops.test.ts` O1/(i), (ii), (iii) reproduced each on `ebe0cac`; they are now
  regression tests (`… fixed`) that pass.
- Fix (done): receipts stored per `(transferId, chain)` with `srcChainId`/`srcAgent`;
  `receiptMatches()` (destination chain, source chain + agent, `minReceive ≤ amount ≤ sent`);
  `findPhantomReceipts()` proves on-chain (`getSent == 0`, foreign source) that a receipt moves none of
  our funds and excludes it, while a receipt whose source *did* send the id (an index gap) still fails
  closed (`O1/(ii) guard`). Relayer and monitor raise a critical alert on stray receipts and on a
  squatted destination; `exec transfers` lists strays. Persisted files are migrated on load.

#### SOL-1 — Retiring a lower-index strategy strands every higher-index strategy — **Fixed**

- Where: `solana/programs/chain-agent/src/lib.rs:244` vs `observation_plan` (`:466-470`).
- Root cause: Allocate/Deallocate read the refresh block at `13 + index*7`, but the observation tail
  only carries blocks for live strategies. After `retire_strategy(i)` the two layout rules are
  contradictory for every strategy above `i`.
- Impact: the documented remedy for a deprecated reserve locks all later strategies (no exit to idle,
  hence no bridge home) until a program upgrade.
- Evidence: `audit_s1_*` reproduced `Accounts (6003)` for both client and padded layouts; now
  `audit_s1_fixed_retiring_a_lower_index_strategy_keeps_higher_strategies_operable` passes.
- Fix (done): locate the block by live position from `observation_plan`; a retired index is refused.

#### SOL-2 — Permissionless `Observe` can stamp `observation_failed` on a healthy reserve — **Fixed**

- Where: `lib.rs:207` (`Observe` has no signer check), `:621` (`refresh_value` rejects a read-only
  reserve with `Err`), `:686-692` (`settle_observation` tolerates every error for Observe/Receive).
- Root cause: binding errors (read-only reserve, wrong market/oracle key) were returned from inside the
  tolerated path, so the "reject read-only reserve" hardening was a no-op for Observe/Receive.
- Impact: any account writes a checkpoint with `value = 0, observation_failed = true` for a reserve
  holding units; the NAV reader picks the newest checkpoint and fails closed → hub Ticks halt; repeated
  after each honest observation (~$0.3–0.5 each) → clearing, instant exits and hub sends freeze.
- Evidence: `audit_permissionless_observe_*` reproduced both variants; now
  `audit_sol2_fixed_misbound_observation_is_rejected_not_tolerated` passes (no checkpoint written).
- Fix (done): `check_observation_accounts` validates writability, owner and all six keys with a hard
  `?` before the tolerated path. Remaining: gate or rate-limit stranger `Observe` (see SOL-4), and in
  ops fall back to the last fully valued checkpoint when the newest one is a pure Observe.

#### SOL-3 — One unreadable Kamino reserve freezes all Solana capital (Open — blocker for activation)

- Where: `lib.rs:667-673` (`fatal_observation`), `:686-692`, `:242-264` (Deallocate pre-refresh),
  `:899-908` (`retire` requires zero collateral).
- Root cause: every action refreshes and values every live strategy; on-chain a failing CPI aborts the
  whole transaction (Agave `cpi_common`), so `settle_observation` never sees a refresh failure — the
  "exits/deliveries stay open" tolerance only exists in host tests. Strategy accounts/oracles are
  immutable and a non-empty strategy cannot be retired.
- Impact: Kamino migrating/closing a reserve or reconfiguring an oracle makes `Receive` (inbound USDC
  stays in CCTP; the agent PDA is the only allowed caller), `Observe`, `BridgeOut` and every
  `Deallocate` fail → all Solana capital, including idle, is stuck until a timelocked program upgrade,
  and overdue Base→Solana transfers raise `FLAG_OVERDUE_IN_FLIGHT` on the hub.
- Evidence: `audit_s2_dead_reserve_with_collateral_freezes_idle_and_its_own_exit` (passes, documents
  the open behaviour); the existing `a_dead_reserve_blocks_only_…` test encodes host-only semantics.
- Recommendation: a role-gated skip-mask so a known-broken reserve gets no CPI and is recorded as
  failed; `BridgeOut` and `Receive` independent of valuations; drop the Deallocate pre-refresh (klend
  redeem refreshes internally) and rely on measured deltas; a timelocked oracle-update and a
  "retire with write-off" path; NAV writes an unreadable position down (bid 0, last offer) like the
  EVM unhealthy-provider rule instead of halting every chain.
- Fix (branch `fix/solana-sol3-dead-reserve`): guardian-instant `set_unreadable` (governance-only
  clear, owner decision D1); a marked strategy gets no CPI and is checkpointed as `units`,
  `value = 0`, `observation_failed = true`; the host-only tolerance is removed and the harness now
  aborts the instruction on any failed CPI; governance `write_off_strategy` and
  `set_strategy_oracles` exits; Deallocate pre-refresh dropped after reading the deployed klend
  (`686913e`, release v1.28.0: `handler_redeem_reserve_collateral` calls `refresh_reserve(.., None, ..)`
  before `redeem_reserve_collateral`'s staleness check); ops NAV applies bid 0 / previous offer.
  Regression: `audit_sol3_fixed_*` (Rust), `SOL-3 fixed: …` (ops).

### 5.2 Medium

#### HUB-1 — Overdue (possibly lost) in-flight value is paid out in full to exiters — **Fixed**

- Where: `contracts/tick/EpochVaultLogic.sol:285` (`instantRedeem` ignores `tick.flags`), `:247`
  (`clearRedeems`), `NavSnapshot.sol:138-146` (overdue keeps `bid = minReceive`).
- Impact: whoever reads the public `FLAG_OVERDUE_IN_FLIGHT` exits (instantly, or queued — uncapped) at
  the pre-write-down price; the later write-down (quarantine → ratify) lands on those who stay. PoC on
  `ebe0cac`: of two equal 1M holders, one exits with 999,990 USDC and the other absorbs ~125k of the
  shared 250k loss. Combined with C-01, an attacker could create the stuck transfer *and* exit first.
- Fix (done): `EXIT_BLOCKING_FLAGS = FLAG_OVERDUE_IN_FLIGHT` defers instant exits and redemption
  clearing; claims of already-funded epochs are unaffected; exits resume as soon as the transfer is
  delivered (permissionless) or written down (ADMIN, instant). Regression:
  `testHUB1_Fixed_OverdueTransferDefersExitsSoTheLossIsShared` (both holders end at ~875k) and
  `testOverdueTransferHaltsEntriesAndDefersExitsUntilResolved` (replaces the test that pinned the old
  behaviour). This deliberately reverses threat-model T9 ("redemptions keep clearing at bid"): exit
  liveness during an unresolved overdue transfer is traded for not shifting a potential loss.
- Alternative if exit liveness must be kept: store an exit price that values overdue in-flight at 0
  (new appended `Tick` field) and price exits at `min(open, rateBid, rateBidExOverdue)`.

#### OPS-2 — Persisted transfer index has no integrity; keyless services can write it (Open)

- Where: `ops/src/snapshot.ts` `load()` (fingerprint is public data), `ops/docker-compose.yml:29`
  (shared read-write `ops-data:/data` for the internet-facing indexer and the monitor).
- Impact: a compromised indexer can plant receipts or advance `scanned` marks; NAV, relayer and
  verifier load it on restart. OPS-1 narrows this (a planted receipt must now match the send exactly),
  but a crafted matching receipt still drops a real transfer (`O8` documents both).
- Recommendation: per-service volumes, index mounted read-only or absent in indexer/monitor; on load,
  re-verify entries against `getSent`/`getReceived`, or HMAC the file with a key only signers hold.

#### OPS-3 — Single RPC per chain, no spoke freshness bound, verifier shares the RPC (Open)

- Where: `ops/src/snapshot.ts:499` (spoke ref selection), `config.ts` (`rpcUrl`), monitor `verifyTick`.
- Impact: a lagging/lying spoke RPC is committed as current (PoC `O3`: a 4.2 h-stale Arbitrum ref is
  accepted); the monitor re-derives the same lie as "reproduced". Spoke refs are `confirmations`-deep,
  not finalized as threat-model T12 requires.
- Recommendation: reject a snapshot when `T − spokeRefTime` exceeds a bound; two independent vendors
  per chain compared on block hashes, balances, strategy values and `getSent`/`getReceived`;
  `RPC_VERIFY_<NET>` for the verifier; finalized/safe heads for spokes.

#### OPS-4 — No CCTP V2 re-attestation path (Open)

- Where: `ops/src/relayer.ts`, `ops/src/cctp.ts`.
- Root cause: `TokenMessengerV2` rejects a burn whose `expirationBlock` passed ("Message expired and
  must be re-signed"); the relayer never calls Circle's re-attest API.
- Impact: any transfer undelivered past the expiry (relayer down, destination revert) is retried
  forever; it goes overdue, which (now, with HUB-1) also defers exits until resolved.
- Recommendation: on that revert call `POST /v2/reattest/{nonce}` (nonce = message bytes 12..44),
  re-fetch, alert if still undelivered after ~20 h.

#### OPS-5 — Key isolation is nominal (Open)

- Where: `ops/docker-compose.yml:47` (`x-signing` → `.env.server` + `.env.keys` for nav, keeper,
  relayer).
- Impact: compromising the relayer (which parses Iris responses) yields the NAV-updater and executor
  keys too; the threat model's "distinct keys" (T1/T5) gives no process-level isolation.
- Recommendation: per-service secret files or KMS-scoped signers (open item A4).

#### SOL-4 — Sequence griefing via permissionless `Observe`; journal wedges retries (Open)

- Where: `lib.rs:1019` (checkpoint PDA seeded by `agent.sequence`), `:207`;
  `ops/src/solana/transactions.ts:82,86-93`, `operations.ts:38-39`.
- Impact: any executor/relayer transaction can be invalidated (`ConstraintSeeds`) for ~0.002 SOL; a
  failed journaled `receive-<id>` blocks that delivery until a file is deleted by hand.
- Evidence: `audit_s3_permissionless_observe_invalidates_pending_executor_transactions` (passes).
- Recommendation: role-gate `Observe` (observer key) or derive checkpoint PDAs from an id the caller
  cannot advance; build from confirmed state and retry on seeds mismatch; treat a finalized error or a
  dropped transaction as a safe rebuild; one native writer across services.

#### SOL-5 — Solana route immutable; a fee above its cap strands a transfer forever (Open)

- Where: `lib.rs:110` (route set only in `initialize`), `:446`, `:743-762` (`receive_bound`).
- Impact: Circle raising `min_fee` above the Solana cap makes every `BridgeOut` revert; a Base→Solana
  transfer attested with a fee above the Solana `max_fee_bps` (the Base route's `maxFeeBps` is
  Timelock-mutable and may be higher) can never be received; limit increases after the stand are
  impossible on Solana.
- Evidence: `audit_receive_with_fee_above_solana_route_cap_is_permanently_undeliverable` (passes).
- Recommendation: timelocked `set_route_limits`; drop `receive_bound`'s floor or read the attested
  `max_fee`; preflight assertion `Base→Solana maxFeeBps ≤ Solana max_fee_bps`.

### 5.3 Low

| ID | Finding | Where | Status / recommendation |
|---|---|---|---|
| HUB-2 | `ratifyTick` lets ADMIN (no Timelock) ratify a Tick quarantined for a **spread** violation (flat bid, inflated offer); deposit clearing then mints at that offer (PoC on `ebe0cac`: a 100k deposit worth ~80k) | `TickAccountant.sol:494-509` | **Fixed**: an ADMIN-speed ratification of a Tick whose offer breaks `maxSpread` carries `FLAG_DOWN_BEYOND_DEPOSIT_LIMIT` (exits settle, deposits wait for an honest Tick); `testHUB2_Fixed_*` |
| HUB-8 | `chainSendAllowed(dst)` ignores whether the accountant tracks `dst`; a send to a dropped chain can never be represented (listing reverts `UnknownChain`, omitting books a false loss) | `TickAccountant.sol:691-694` | **Fixed**: requires `_isChain[dst]`; `testHUB8_Fixed_*`, `test_sendsToSolanaNeedTheAccountantToTrackIt` (Solana must be in `setChains` before its route carries funds) |
| AGT-1 | `receiveBridge` is permissionless and had no pause; a transport defect could only be contained after the 24 h Timelock | `ChainAgent.sol:303-328` | **Fixed**: `disableAdapter` (guardian/ADMIN instant, Timelock re-enable); `test/audit/ChainAgentEmergency.t.sol` |
| SOL-6 | Allocate refused while *any* strategy is above its own cap (e.g. after interest) | `lib.rs:491-493` | **Fixed**: cap binds the target strategy only; `audit_sol6_fixed_*` |
| OPS-7 | `monitor.ts:179` dereferences `chains.find(...)!` for a native (Solana) source → TypeError, whole pass fails, `/health` 503 | `ops/src/monitor.ts` | **Fixed** with the OPS-1 change (native source read through its spoke) |
| HUB-3 | `referenceTime` is updater-supplied and not tied to the verified `hubBlock`; a pre-cutoff hub state labelled later clears the epoch (PoC passes) | `EpochVaultLogic.sol:409`, `TickAccountant.sol:217-233` | Open: append `closedBlock` to `Epoch`, require `tick.hubBlock ≥ closedBlock` in `_usableTick` |
| HUB-4 | `maxEpochDeposits` consumed by requests, cancel free even after cutoff → a griefer fills the cap every epoch at gas cost only (stand cap 500 USDC) | `EpochVaultLogic.sol:54`, `:86-127` | Open: allow post-cutoff cancel only when clearing is impossible (frozen / no usable Tick for `maxClearingDelay`), optional `cancelFeeBps` |
| HUB-5 | Hub-chain in-flight entries are not cross-checked against `hubAgent.getSent/getReceived` (phantom hub in-flight within the bucket accepted, PoC 0.4% of NAV) | `TickAccountant.sol:235-305` | Open: in `_validateHubBinding` require matching `getSent` for hub-sourced entries and `receivedAt == 0 \|\| > referenceTime` for hub-destined ones; `IDLE ⇒ strategy == 0`; `src ≠ dst` |
| OPS-6 | ethers error messages embed the RPC URL (API key) and flow to logs, `/status`, Telegram | `relayer.ts:41`, `util.loop`, `monitor.ts:58` | Open: redact URLs in `log`/`telegram` (as `buffer-governance.ts` does) |
| OPS-8 | No monitoring of `AdapterUpdated`, `PeerUpdated`, `RouteAdded/Configured`, `RemoteSet`, `GovernanceTransferred`, `RoleGranted`, proxy `Upgraded`; governance checks skipped when `CROSSCHAIN_SAFE` unset; 500k-block Timelock lookback | `ops/src/monitor.ts` | Partially: stray receipts are now critical. Add the event scans with `EventCache` |
| OPS-9 | Index scans raw heads and never prunes a receipt orphaned by a reorg | `snapshot.ts:510` | Open: index to confirmed heads or reconcile against `getReceived` |
| OPS-10 | `tx.wait()` without timeout and without fee bumping can hang a loop; a failing loop resets every `NonceManager` in the operators layout | `relayer.ts:135`, `util.ts:352`, `config.ts:180` | Open: wait timeouts + replace-by-fee, per-service signer reset |
| SOL-7 | `set_roles` replaces governance in one step, no acceptance, no events | `lib.rs:160-177` | Open: pending + accept, emit events |

### 5.4 Contracts reviewed and found sound (selection)

- `ChainAgent`: routes are permanent and Timelock-only; executor chooses only route/amount/minReceive
  (floored by `maxFeeBps`); debit, deallocation and receipt are measured balance deltas under
  `nonReentrant`; `writeDown` is bounded by the sent amount; strategy swap only when empty.
- `CctpSolanaAdapter` binds the full header and every application field before the mint boundary;
  Solana `validate_message` binds the symmetric set (sender, recipient, caller, burn token, mint
  recipient, message sender, hook source, finality). The forged-generic-message attack does **not**
  apply to the Solana route.
- `TickAccountant`: hub fields (cash, pending, liabilities, supply) cannot be misreported — per-block
  checkpoints + `blockhash` binding; one commit per block; fee shares always visible to the next
  snapshot; spread checked before buckets are spent; upward corridor hard-capped.
- `EpochVault(Logic)`: `_freeCash`/`_availableCash` cannot underflow on any path; Σ per-claim floors ≤
  aggregate floor (dust release cannot underflow); deposit-share claims cannot exceed shares minted;
  FIFO funding bounded and resumable; instant exits cannot jump the queue; deposit cancel is
  NAV-neutral; fees never charged on pending deposits; HWM never lowered.
- `Rebalancer` (strategy): measured rebalance, wrapped provider views with stipend, entry provider
  cannot be delisted, pinned sources; donation to the strategy only raises the agent's own value.
- Kamino valuation offsets, discriminators and account orders match klend `master`; CCTP V2 Solana
  account layouts and `DepositForBurnWithHookParams` encoding match Circle's source.

### 5.5 Deployment and governance (live state, read-only)

Verified read-only on 2026-12-01 (`cast call/code/storage`, event history, `eth_call` simulation).
Addresses, routes, peers, caps and parameters match the registry; nothing is in flight. The risks are
in who holds power and in the tooling the release rotation depends on. The single-key / signer-count
aspect is out of scope by instruction and is not rated here; CFG-1 and CFG-5 are about properties of
the key and of the rotation checks that remain dangerous independently of the signer count.

EOA below = `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`; X1 = `0x8d850d6807B115AC47F43bd04214A60d83fa47eD`;
X2 = `0x9B77753b62d179e35C670E6179F577f4399D82FE`.

| ID | Finding | Evidence | Severity | Recommendation |
|---|---|---|---|---|
| CFG-1 | **The governance key is an EIP-7702 delegated MetaMask smart account** and holds every power instantly (owner of all 8 ProxyAdmins, 3 Timelocks, 3 ProviderManagers; ADMIN/EXECUTOR/GUARDIAN/NAV_UPDATER everywhere; fee treasury) | `cast code EOA` on Base and Arbitrum = `0xef0100 63c0c19a…e32b` (`EIP7702StatelessDeleGator` 1.3.0, DelegationManager + EntryPoint v0.7); three `RedeemedDelegation` events rooted at the EOA on Arbitrum used an *open* delegate (`ANY_DELEGATE`) — consumed one-shot DeFi actions, no live authority found | High | Any future over-broad delegation or ERC-4337 operation the key signs in a wallet can run `ProxyAdmin.upgradeAndCall` on every cross-chain proxy — total, instant loss, and the NAV corridor is void because the same key is updater and ADMIN. Clear the 7702 delegation now (type-4 authorization to `address(0)`) on Base and Arbitrum, never use the key in a wallet/dApp again, execute phase 6 and retire the key from ops roles too |
| CFG-2 | Code upgrades bypass the 24 h Timelock: every ProxyAdmin is owned by the EOA and phase 6 hands it to the Safe, never to the Timelock | `ProxyAdmin.owner()` on all proxies; `01-deploy.ts`, `06-rotate-governance.ts` | Medium | Make each chain's Timelock the ProxyAdmin owner (Safe owns the Timelock); keep emergencies on guardian pause/freeze/`disableAdapter`. Same rule for the Solana upgrade authority |
| CFG-3 | Base and Arbitrum `ProviderManager`s predate the 2026-10-27 fix: the owner can repoint Compound's market instantly | codehash `0x3a57…71`, no `InvalidSource`; `eth_call setYieldToken(...)` from the owner succeeds on Base/Arbitrum, reverts `SourceAlreadyConfigured` on Ethereum's PM | Medium | Arbitrum (unpinned legacy strategy): instant price manipulation of the agent's strategy shares, and the pending `initializeSecurityAccounting` would pin whatever is configured. Base (pinned): instant DoS of `totalAssets()`. Deploy the remediated PM + CompoundV3Provider through the Timelock; stopgap: transfer PM ownership to the Timelock now |
| CFG-4 | The Arbitrum strategy still runs the legacy implementation | impl codehash `0x7afb…c5d3`; `getHighWaterMark()` reverts | Medium | Unreadable providers count as 0 on exit (agent redeems at an understated price), rolling-baseline performance fee, unpinned sources. Run the prepared atomic `upgradeAndCall` + `initializeSecurityAccounting` after CFG-3; keep Arbitrum allocations at zero until then |
| CFG-5 | The release guards that require governance "to be a contract (Safe)" accept EIP-7702 EOAs | `01-deploy.ts` (production), `06-rotate-governance.ts` (`NEW_SAFE`), `ops/src/checks/deployment.ts` only test `getCode != 0x`; the current EOA passes | Medium | The planned release fix for the single key can be silently defeated. Reject code starting `0xef0100`; verify Safe singleton, `VERSION`, owners and threshold |
| CFG-6 | No fast stop for inbound deliveries on the deployed agents | `receiveBridge` permissionless; `setAdapter` Timelock-only | Medium | Same as AGT-1: `disableAdapter` is in this branch, not yet deployed — ship it with the adapter replacement |
| CFG-7 | The stand's deposit cap was raised 200× through an opaque raw-calldata Timelock operation not recorded in the repo | Base Timelock `Queued` @58327996, `Executed` @58761568, empty `signature`; decoded `setLimits`; live `limits().maxEpochDeposits` = 1e11 (100,000 USDC) vs registry/docs 500 | Medium | The cap that bounded stand exposure under single-key governance no longer does, while spoke recalls stay at 200 USDC/day/route. Restore the registry value (or rotate first), keep the registry the source of truth, forbid raw-calldata Timelock ops, decode `data` in the monitor |
| CFG-8 | Two EXECUTOR holders nobody tracks | `hasRole(EXECUTOR, X1/X2)` = true on Base Strategy, ChainAgent, EpochVault (and Arbitrum Strategy/ChainAgent); no revocations in the role history; phase 6 revokes only `old.executor`; checks only test the designated holder | Low | Revoke or document; phase 6 revokes every holder not in the registry; `checkDeployment` replays role events |
| CFG-9 | Spokes trust each other with no route between them | Arbitrum `isPeer(1, ethAgent)` and Ethereum `isPeer(42161, arbAgent)` = true; remotes set both ways | Low | Widens the accepted origins for the forged-message class (C-01). `setPeer(..., false)` and drop the spoke remotes |
| CFG-10 | The adapter replacement C-01 needs cannot be planned with the current tooling | Base/Arbitrum adapters are the pre-2026-11-11 build (4595 B, no domain-collision guard), Ethereum's 4991 B; `routeId(src,dst)` has no version, so phase 2 throws on an endpoint change, phase 5 ignores an adapter mismatch, the monitor checks the old id | Low | Versioned route ids and a runbook (old adapter disabled per C-01 §6; nothing is in flight today) |
| CFG-11 | Queued Timelock operations drop out of the monitor before they expire | `MONITOR_TIMELOCK_LOOKBACK_BLOCKS` 500k ≈ 35 h on Arbitrum vs 1 d delay + 14 d grace | Low | Time-based lookback ≥ delay + grace, or index from the manifest start block |
| CFG-12 | Registry drift: Monad (143) and a Base→Monad route are registered without a manifest | `05-governance-plan` throws in the `setChains` branch on Base; `04-verify` fails; a fresh hub deploy would put 143 into the chain set and stop Ticks | Low | Gate registry entries on an existing manifest |
| CFG-13 | Treasuries stay on the old key after rotation | strategy treasury = EOA on all chains; phase 6 does not change it; accountant treasury change only printed | Low | Rotate every treasury in phase 6 and assert it in phase 4 |
| CFG-14 | `Timelock.execute` drops the revert reason; ownership transfer has no delay; adapter remotes cannot be removed; one expired op still shows `queued`; route checks ignore `maxFeeBps`/refill | code / live state | Info | — |

Live role and ownership map:

| Chain | Contract | ProxyAdmin owner | ADMIN | EXECUTOR | GUARDIAN | NAV_UPDATER |
|---|---|---|---|---|---|---|
| Base | Strategy `0x4cBb…1F33` | EOA | EOA | EOA, X1, X2 | – | – |
| Base | ChainAgent `0x3BAf…6B83` | EOA | EOA | EOA, X1, X2 | EOA | – |
| Base | TickAccountant `0xB458…8b27` | EOA | EOA | – | EOA | EOA |
| Base | EpochVault `0x33c4…7cB6` | EOA | EOA | EOA, X1, X2 | EOA | – |
| Arbitrum | Strategy `0xD211…2B71` (legacy) | EOA | EOA | EOA, X1, X2 | – | – |
| Arbitrum | ChainAgent `0x10Da…Ddd9` | EOA | EOA | EOA, X1, X2 | EOA | – |
| Ethereum | Strategy `0x5Df3…732b` | EOA | EOA | EOA | – | – |
| Ethereum | ChainAgent `0x0f27…dFB4` | EOA | EOA | EOA | EOA | – |

Timelocks (Base `0x540c…87ee`, Arbitrum `0x5383…b948`, Ethereum `0x7a5A…60Bc`): owner EOA, no pending
owner, delay 86 400 s, nothing pending. CctpV2Adapter governance = each chain's Timelock.

Sound: all implementations have initializers disabled and every proxy was initialized in its creation
transaction; each agent trusts exactly its own adapter; routes hub → {1, 42161} and spokes → 8453 carry
the right adapter and destination agent with `maxFeeBps` 10; no Monad or Solana routes; no duplicate
CCTP domains; TickAccountant chain set `[1, 8453, 42161]`, config and buckets equal the stand registry
and every derived relation holds (`maxSnapshotAge` 480 < 512, `maxClearingDelay` 8580 ≥ 7680,
`instantFee` 0.25% ≥ 0.2%, `minTickInterval` 300 ≥ 20); strategy provider order, entry provider, caps
and (Base, Ethereum) pinned sources match the registry; unlimited allowances only to listed sources.

### 5.6 Informational

- **HUB-6** `minTicks` counts Tick ids (incl. quarantined), not accepted Ticks (`EpochVaultLogic.sol:190`).
- **HUB-7** Donation griefing (T22) quantified: ~0.51% of NAV donated to the hub strategy quarantines
  every later Tick until a Timelock ratification (24 h). Co-holding the strategy does not make it
  cheaper (agent's gain = attacker's net cost). Accepted by design; monitor large strategy donations.
- **HUB-9** Upgrade-layout hazard: `EpochConfig`, `Limits` (`EpochVaultStorage.sol:37,43`) and
  `Config`, `Bucket` (`TickAccountant.sol:67-69`) are stored inline in ERC-7201 layouts — appending a
  field to any of them shifts every later slot. Mapping-value structs (`Epoch`, `Tick`, `Request`) are
  safe to extend.
- **HUB-10** `ChainAgent.allocate` has no `minShares` floor; `ratifyTick` does not refresh
  `_overExposed`; fee shares minted on the current supply (negligible at a 5-min cadence).
- **OPS-11** With `KEEPER_CLAIM_FOR_USERS=true` the keeper pays to claim unlimited 1-wei redemption
  requests (no minimum redeem); `deallocate(fullValue)` can revert on rounding; indexer has no rate
  limit and shows forged receipts as delivered (now matched); `INDEX_REWIND_BLOCKS=''` → 0-block
  rewind; `exec instant` defaults `minAssets` to 0; `IRIS_API_URL` not validated; `node:22-slim` not
  digest-pinned; `committedSnapshot` fails for ticks committed through a contract (e.g. Safe).
- **SOL-8** Pause blocks `BridgeOut`, the only way home; governance can register any klend market
  (no allowlist); no on-chain receipt dedupe on Solana (CCTP nonce only); Kamino tested only against a
  CPI double — klend `master` adds deposit permissioning and a withdraw queue; re-verify against the
  deployed klend before activation. `cargo build-sbf` must run in CI (not available on the audit host;
  host build, tests and clippy pass).
- **INF-1** Threat-model inaccuracies: T26 claims the source adapter is authenticated "via the burn's
  `messageSender`" (false without header binding — C-01); T11 "none identified" for duplicates (the
  squatting variant of C-01 is a duplicate-id attack); T9 behaviour changed by HUB-1.
- **INF-2** `Timelock` inherits `Ownable2Step.renounceOwnership`; a renounce bricks every
  Timelock-governed setter. Override to revert.
- **INF-3** `CctpV2Adapter.transferGovernance` is single-step (only `code.length` check). Governance is
  the Timelock, so a mistake needs a Timelock tx, but a two-step accept is cheap.
- **INF-4** Slither 0.11.6: 0 High; Medium results are false positives or accepted patterns —
  `locked-ether` on both adapters (`send` rejects `msg.value != 0`), `reentrancy-no-eth` in
  `Rebalancer._withdraw` (measured delta under `nonReentrant`), `incorrect-equality`/
  `uninitialized-local`/`unused-return` noise; `divide-before-multiply` in
  `FluidProvider._supplyYield` only affects the displayed rate (`getDepositRate`).
- **INF-5** Semgrep (typescript, nodejs, secrets, docker) on `ops/src`, `deploy`, `scripts`, compose
  and Dockerfile: 0 results.

## 6. What changed in this branch

| File | Change | Finding |
|---|---|---|
| `contracts/crosschain/bridges/CctpV2Adapter.sol` | header binding via Circle registries; minimum-mint check; `_authenticate`/`_checkBurnHeader` | C-01 |
| `contracts/crosschain/ChainAgent.sol` | `disableAdapter` (guardian/ADMIN instant) | AGT-1 / C-01 containment |
| `contracts/tick/EpochVaultLogic.sol` | `EXIT_BLOCKING_FLAGS` in `instantRedeem` and `clearRedeems` | HUB-1 |
| `contracts/tick/TickAccountant.sol` | ADMIN-speed ratification of a spread-violating Tick blocks deposits; `chainSendAllowed` requires a tracked chain | HUB-2, HUB-8 |
| `ops/src/snapshot.ts`, `relayer.ts`, `monitor.ts`, `exec.ts`, `native.ts`, `solana/spoke.ts` | receipt matching, phantom exclusion, stray/squat alerts, native source in monitor, index migration | OPS-1, OPS-7 |
| `solana/programs/chain-agent/src/lib.rs` | live-position block lookup; hard observation binding; target-only cap | SOL-1, SOL-2, SOL-6 |
| Tests | `test/audit/*`, `ops/test/audit-ops.test.ts`, `solana/.../audit_tests.rs`; existing tests updated where behaviour intentionally changed (`AdversarialScenarios`, `CctpSolanaAdapter`, `forking/CctpV2Adapter`, `ops/test/snapshot`) | — |

No storage layout changed: `ChainAgent`, `TickAccountant`, `EpochVault` keep their ERC-7201 structs;
`EpochVaultLogic` is a linked library (redeploy + new `EpochVault` implementation linked to it);
`CctpV2Adapter` is immutable (redeploy).

### Rollout order for the live deployment

0. Governance key: clear its EIP-7702 delegation on Base and Arbitrum and stop using it in any wallet
   (CFG-1); revoke the untracked executors X1/X2 (CFG-8).
1. Guardian: `disableRoute` on every EVM route (instant). Nothing is in flight today (hub nonce 1,
   Arbitrum nonce 2, all received). Remove the spoke↔spoke peers/remotes (CFG-9).
2. Ship the ops update (OPS-1) — phantom receipts can no longer halt Ticks; strays alert.
3. Upgrade the three `ChainAgent` proxies (adds `disableAdapter`) and disable the old adapters, or
   queue `setAdapter(old, false)` through the Timelocks.
4. Deploy the fixed `CctpV2Adapter` per chain; Timelock: `setRemote` both ways, `setAdapter(new,true)`,
   `addRoute` with new ids, limits; re-enable.
5. Upgrade `TickAccountant` and `EpochVault` (+ new `EpochVaultLogic`) on the hub (HUB-1/2/8).
6. Solana: deploy the fixed program only after SOL-3/4/5 are addressed; add the Solana chain to
   `setChains` before its route carries funds (HUB-8).

## 7. Verification

| Suite | Command | Result |
|---|---|---|
| Foundry, non-fork (unit, tick, audit) | `forge test --match-path 'test/{tick,unit,audit}/*.t.sol' --no-match-path test/audit/CctpForgedMessage.t.sol` | 210 passed, 0 failed |
| Foundry, CCTP forks (live contracts) | `forge test --match-path 'test/{audit/CctpForgedMessage,forking/CctpV2Adapter}.t.sol'` | 7 passed (needs `BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `ETHEREUM_RPC_URL`) |
| ops | `cd ops && npm test` | 135 passed, 1 failed — `src/errors.json matches the compiled artifacts`, which compares against the local, stale, untracked `artifacts/` and fails identically on `ebe0cac` |
| Solana | `cd solana && cargo test -p thesauros-chain-agent` | 23 passed |
| Static | Slither 0.11.6, Semgrep | see INF-4, INF-5 |
