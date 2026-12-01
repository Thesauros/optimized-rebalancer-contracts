# Fix brief: remaining Critical/High work after the 2026-12-01 audit

For: the agent that closes the remaining Critical and High findings of
[REPORT.md](REPORT.md). Read REPORT.md §2, §4, §5.1, §5.5 and
[C01-cctp-forged-burn.md](C01-cctp-forged-burn.md) before starting.

## Summary

- The code fixes for C-01, OPS-1, SOL-1 and SOL-2 are done on `fix/audit-core` (commit `a57f46a`) and
  were re-verified on 2026-12-01: Foundry 210/210, CCTP forks 7/7, Rust 23/23. Do not redo them.
- Four packages remain: **WP1** CFG-1 (clear the governance key's EIP-7702 delegation), **WP2** ship
  the OPS-1 ops fix to the server, **WP3** replace the live `CctpV2Adapter`s (C-01 stays open on
  mainnet while the old adapters are live), **WP4** SOL-3 (one dead Kamino reserve freezes all
  Solana capital).
- The agent prepares unsigned plans, scripts and fork evidence. Only the owner signs and sends
  transactions. The agent holds no keys.
- Leave Medium/Low/Info alone. The only exceptions are named explicitly where a Critical/High item
  cannot be closed without them.

## 0. Ground rules (apply to every package)

1. **No broadcasting, no keys.** Never sign or send a transaction, never ask for or read a private
   key. Produce unsigned plans (calldata + human-readable JSON), the way
   `scripts/prepare-base-crosschain-upgrade.ts` does, and prove each plan on a fork. The owner signs.
2. **Read-only RPC.** `.env` holds `BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `ETHEREUM_RPC_URL` (forge loads it).
   Never print these values. They contain API keys (OPS-6).
3. **Scope.** Fix only what this brief names. Medium/Low/Info findings stay open unless a package
   names a specific part as a prerequisite (WP3 needs part of CFG-10). Do not refactor nearby code.
4. **Do not redo the closed fixes.** C-01 adapter code, `ChainAgent.disableAdapter`, OPS-1 receipt
   matching, SOL-1, SOL-2 are done and verified. Change them only if a test you write proves a defect.
5. **Facts over claims.** Verify every claim in this brief and in REPORT.md against code or chain state
   before acting on it. Where this brief says "verify", the claim is not yet proven.
6. **Storage.** `ChainAgent`, `TickAccountant` and `EpochVault` use ERC-7201 layouts. Do not add or
   reorder fields in inline structs (REPORT HUB-9). Compare `forge inspect <C> storageLayout` before
   and after every change to an upgradeable contract.
7. **Git.** Branch from `fix/audit-core`, one branch per package. Never push to `main`. Commit format
   (CTO skill): `[<change-name>] <imperative summary>` + blank line + `Change: <change-name>`.
   Suggested change names: `governance-clear-7702-20261201`, `crosschain-ops-opsfix-rollout`,
   `crosschain-c01-adapter-replacement`, `solana-sol3-dead-reserve`.
8. **CTO memory.** Per `AGENTS.md`: `cd .cto-skill && git pull --ff-only` at start; record durable
   outcomes in `.cto-skill/data/context/2026-12-01-crosschain-security-audit.md`; run
   `node .cto-skill/bin/cto-skill.mjs validate`; commit and push `.cto-skill` at the end.
9. **Stop and ask** on every item in §6. Do not choose for the owner.
10. **English only** in the repository: code, comments, docs, evidence files, commit messages.
    No Russian anywhere in the repo.

## 1. Order and dependencies

```
WP2 (ops rollout) ──┐
WP1 (CFG-1) ────────┼──> WP3 signing steps (ProxyAdmin upgrade, Timelock queue/execute)
                    │
WP4 (SOL-3) ── independent; blocks Solana activation together with SOL-4/5 (out of scope here)
```

- WP2 goes first. With the ops fix live, a forged receipt can no longer stop Ticks during the
  24 h Timelock window of WP3.
- Every WP3 step is signed by the governance EOA, so WP1 must be finished first (C01 §6 step 3).
- WP3 preparation (scripts, fork rehearsal) can run in parallel with WP1/WP2. Only signing waits.

## 2. WP1 — CFG-1: clear the governance key's EIP-7702 delegation (High)

**Facts (REPORT §5.5, live state on 2026-12-01):**
- Governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D` owns all 8 ProxyAdmins, 3 Timelocks,
  3 ProviderManagers and holds ADMIN/EXECUTOR/GUARDIAN/NAV_UPDATER everywhere.
- `cast code <EOA>` on Base and Arbitrum returns `0xef0100…`: a delegation designator to MetaMask
  `EIP7702StatelessDeleGator` 1.3.0 (DelegationManager + EntryPoint v0.7).
- Risk: any over-broad delegation or ERC-4337 operation this key signs in a wallet can call
  `ProxyAdmin.upgradeAndCall` on every cross-chain proxy. Loss is total and instant.

**Tasks:**
1. Read `cast code` for the EOA on every chain in `deployments/*/crosschain.json`, not only Base and
   Arbitrum. Record which chains carry a designator and its target.
2. Write a runbook `docs/governance-clear-7702.md` (owner-executed) for a type-4 (EIP-7702) transaction
   whose authorization delegates to `address(0)`. Under EIP-7702 this clears the account code.
   - Self-sponsored nuance: when the EOA sends the transaction itself, its nonce is incremented
     before the authorization list is processed. The authorization nonce must therefore be
     `current nonce + 1`. Check how the installed Foundry (`forge 1.10.1`) handles this
     (`cast send --help`, `cast wallet sign-auth --help`) and write the exact commands.
   - Any wallet UI that offers "switch back to a regular account" is acceptable only if its
     transaction is verified on a fork first. Prefer `cast` with a hardware signer.
3. Rehearse on an anvil fork of Base (Prague rules): use a test key, give its account the same
   designator with `anvil_setCode` (`0xef0100 || <live DeleGator address read in step 1>`), run the
   runbook's exact commands, and assert `cast code` returns `0x`. Save the evidence JSON under
   `changes/governance-clear-7702-20261201/`.
4. Add a read-only check script (`scripts/check-governance-code.ts` or a `cast` one-liner in the runbook)
   that prints `code == 0x` per chain for the EOA. The owner runs it after signing.
5. Operating rule for the runbook: this key is never used in a browser wallet or dApp again and is
   never re-delegated. Re-delegating to the same DeleGator would revive old signed delegations that
   were not disabled.

**Acceptance:** runbook + rehearsal evidence committed; after the owner executes, `cast code` = `0x`
on every chain; tx hashes recorded in the change folder.

**Out of scope:** signer count/threshold, Safe rotation (`06-rotate-governance.ts`), CFG-2/5/8/13.

## 3. WP2 — OPS-1: ship the fixed NAV engine (High, fixed in code, not deployed)

**Facts:** the fix lives in `ops/src/snapshot.ts` (`receiptMatches`, `findPhantomReceipts`,
per-`(transferId, chain)` receipts), `relayer.ts`, `monitor.ts`, `exec.ts`, `native.ts`,
`solana/spoke.ts`. `TransferIndex.load()` migrates the old index file format on start. The release
procedure is `docs/crosschain-server.md` → "Upgrading" (image via `CROSSCHAIN_OPS_IMAGE`, volumes kept,
rollback documented).

**Tasks:**
1. `cd ops && npm test`. Expected: 135/136. The one failure, `src/errors.json matches the compiled
   artifacts`, compares against the stale, untracked `artifacts/`. Do not edit `errors.json` to make it
   pass. `npx hardhat compile` currently fails (`hardhat-foundry` rejects the remapping
   `lib/morpho-blue/:forge-std/=…`), so artifacts cannot be refreshed. In CI the test skips when
   `artifacts/` is absent.
2. Build the image from a clean checkout of the branch exactly as `docs/crosschain-server.md` says.
3. Read-only preflight against live chains: open a copy of the production index file (never the live
   one) and check that migration loads it, `index.unmatchedReceipts(routes)` is empty, and
   `buildSnapshot` / `verifyTick` run to completion. Record the output.
4. Hand the owner a rollout note: image tag, preflight evidence, rollback command. Deployment to the
   server is the owner's action unless they explicitly delegate it.

**Acceptance:** image built from a clean checkout; preflight passes against live state; the note is
committed under `changes/crosschain-ops-opsfix-rollout/`.

**Out of scope:** OPS-2…OPS-11.

## 4. WP3 — C-01: replace the live `CctpV2Adapter`s (Critical, live on mainnet)

**Facts:**

| Chain | ChainAgent (proxy) | Live adapter (vulnerable, immutable) |
|---|---|---|
| Base 8453 (hub) | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x26f9955157CeE02A39B61739abe7A520aB9868ea` |
| Arbitrum 42161 | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x12a6126507012368c8a4523437f7c3422CBFea0f` |
| Ethereum 1 | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4` |

- Live routes: hub → {1, 42161}, {1, 42161} → 8453. `maxFeeBps` 10. On 2026-12-01 nothing was in flight
  (hub nonce 1, Arbitrum nonce 2, all received). Re-check before acting.
- `ChainAgent.addRoute` reverts when `_routes[routeId].adapter != 0`: a route id can never be reused.
  `routeId(src, dst)` (`deploy/crosschain/registry.ts:530`) is `keccak256("thesauros.route.v1:<src>-><dst>")`
  and has no version, so the current tooling cannot express a new route on the same chain pair.
  Consumers include `deploy/crosschain/02-configure.ts:67`, `05-governance-plan.ts:60`,
  `ops/src/checks/deployment.ts:140,237`, `ops/src/exec.ts`, `ops/src/monitor.ts`. Grep for every one.
- `setAdapter`, `setPeer`, `addRoute`, `configureRoute` are `onlyTimelock` (86 400 s delay).
  `disableRoute` and the new `disableAdapter` are instant for GUARDIAN/ADMIN.
- `disableAdapter` exists only in this branch. The live ChainAgents need a proxy upgrade first.
  ProxyAdmins are owned by the EOA (instant upgrade), hence WP1 first.
- `contracts/crosschain/ChainAgent.sol` is unchanged since `d705dd9` (2026-09-28) apart from
  `disableAdapter`. Verify that each live implementation matches a build of that source, using
  `codehashes` in `deployments/*/crosschain.json` and `cast storage <proxy> <EIP-1967 impl slot>`,
  before proposing an upgrade.
- The adapter constructor is unchanged: `(asset, agent, governance, tokenMessenger,
  messageTransmitter, minFinalityThreshold)`. `setRemote` is governance-only: the deployer during
  setup, then `transferGovernance(Timelock)`.

**Tasks:**
1. **Tooling (the part of CFG-10 that C-01 needs, nothing more):** a versioned route id. Example:
   `routeId(src, dst, version)` with v1 kept byte-identical for existing routes, plus the version per
   route in the registry. Update every consumer so that phase 2/5 plans, `checks/deployment.ts`, the
   monitor and `exec` use the registry's current id. Unit-test that v1 ids are unchanged.
2. **Unsigned plan generator** `scripts/prepare-c01-adapter-replacement.ts` that emits one JSON per
   chain, in this order:
   1. guardian `disableRoute` for every live EVM route (instant);
   2. ProxyAdmin `upgradeAndCall`/`upgrade` of the ChainAgent proxy to this branch's implementation
      (new implementation deployed by the owner, address filled in afterwards);
   3. guardian `disableAdapter(oldAdapter)`;
   4. new `CctpV2Adapter` deployment args; deployer-signed `setRemote` for every peer; then
      `transferGovernance(Timelock)`;
   5. Timelock queue → execute: `setAdapter(old, false)`, `setAdapter(new, true)`,
      `addRoute(newId, new, dstChainId, dstAgent, maxFeeBps, maxPerTransfer, capacity, refillPerSecond)`
      with limits from the registry. Use the Timelock's signature form, as `05-governance-plan.ts` does.
      Never raw calldata with an empty signature (the CFG-7 lesson).
   No signer object may exist in the script.
3. **Fork rehearsal** (Base + Arbitrum + Ethereum forks): impersonate the owners, run the whole plan
   (warp past the Timelock delay), then prove on the upgraded state:
   - an honest hub → spoke and spoke → hub transfer through real CCTP is delivered via the new route
     (pattern: `test/forking/CctpV2Adapter.t.sol`);
   - the forged message of `test/audit/CctpForgedMessage.t.sol` is rejected by the new adapter at its
     deployed address, and the old adapter can no longer book a receipt (`UnknownAdapter`);
   - `forge inspect ChainAgent storageLayout` is identical before and after.
   Save the evidence JSON in `changes/crosschain-c01-adapter-replacement/`.
4. **Registry and manifests:** after the owner executes, record the new adapter addresses and route
   ids in `deployments/*/crosschain.json`; `04-verify` and `checks/deployment.ts` must pass against
   live state.

**Acceptance:** plans + rehearsal evidence committed; after owner execution: `isAdapter(old) == false`
and `isAdapter(new) == true` on all three agents, new routes enabled with registry limits, old routes
disabled, deployment checks green, one real small round trip delivered.

**Out of scope:** hub `TickAccountant`/`EpochVault` upgrade (HUB-1/2/8), CFG-9 peers, the rest of
CFG-10 (§6 D2, D3).

## 5. WP4 — SOL-3: one unreadable Kamino reserve freezes all Solana capital (High, open)

**Facts** (`solana/programs/chain-agent/src/lib.rs`, current lines):
- Every `execute` action walks every live strategy and calls `refresh_value` (refresh CPI into klend)
  for each one (loop after `let plan = observation_plan(...)`, ~line 475).
- `settle_observation` (~736) tolerates a failed observation for Observe/Receive and for Deallocate of
  another index. On-chain this tolerance never fires: a failing CPI aborts the whole transaction, so
  `Err` never reaches it. It only exists in host tests. `security_tests.rs::a_dead_reserve_blocks_only_
  the_action_that_moves_value_through_it` encodes that host-only behavior.
- `fatal_observation` (~717): Allocate and BridgeOut are fatal for every strategy.
- Allocate/Deallocate also pre-refresh the target reserve (~lines 238–273).
- `Agent::retire` (~949) requires zero collateral. Strategy keys and oracles are immutable.
- Effect: Kamino migrating/closing a reserve or reconfiguring an oracle makes `Receive` (inbound USDC
  stays in CCTP), `Observe`, `BridgeOut` and every `Deallocate` fail. All Solana capital, idle
  included, is stuck until a program upgrade. Overdue Base → Solana transfers raise
  `FLAG_OVERDUE_IN_FLIGHT` on the hub.
- NAV side: `ops/src/solana/spoke.ts` (~416) throws on `observationFailed`, so every chain's NAV halts.
  The EVM rule for an unreadable strategy (`ops/src/snapshot.ts` `positionsAt`, ~507–535;
  `docs/nav-reproduction.md`) is bid = readable bound, offer = max(bid, previous accepted offer).
- Solana is not activated: `deployments/` has no Solana manifest. Verify that no Agent account exists
  on mainnet. If none does, account layout changes are free, but `ops/src/solana/codec.ts` and
  `prepare.ts` must change in lockstep. `Agent` is allocated with `space = 4096`; 8 strategies of
  about 330 bytes each fit with room to spare. Recompute if you add fields.

**Required behavior:**
1. A strategy marked unreadable gets **no CPI at all** in any action. Its checkpoint entry records
   `units` (read from the cToken account, no CPI) and `observation_failed = true`.
2. With one strategy marked unreadable, these still succeed: `Receive`, `Observe`, `BridgeOut` of idle
   USDC, `Allocate`/`Deallocate` of any *other* strategy.
3. A governance path exits a dead reserve for good. Options from the report: a timelocked oracle/key
   update for a migrated reserve, and "retire with write-off" for a non-empty strategy, recorded so NAV
   values it at 0 permanently.
4. NAV: replace the throw in `spoke.ts` with the EVM unhealthy rule for a position flagged unreadable
   (bid 0, offer = previous accepted offer), so one dead reserve does not halt every chain. Keep fail-closed
   for any other inconsistency.
5. Allocate pre-refresh stays. Drop the Deallocate pre-refresh only after proving from the **deployed**
   klend source that `redeem_reserve_collateral` refreshes or tolerates staleness internally. The
   report claims it does; that is not verified.

**Tests:**
- Turn `audit_tests.rs::audit_s2_dead_reserve_with_collateral_freezes_idle_and_its_own_exit` into a
  regression showing items 1–2 hold.
- Model on-chain semantics: a CPI into a dead reserve must abort the whole instruction in the harness,
  not return `Err`. Assert that a flagged strategy causes zero Kamino CPIs. Fix or replace
  `a_dead_reserve_blocks_only_…`, which encodes the host-only behavior.
- ops: a test where a flagged Solana position is valued bid 0 / last offer and the snapshot builds.
- `cd solana && cargo test -p thesauros-chain-agent`, `cargo clippy`. `cargo build-sbf` must pass in
  CI before activation (not available on the audit host).

**Out of scope:** SOL-4, SOL-5, SOL-7, SOL-8. They also block activation; say so in the hand-off.

## 6. Decisions for the owner (stop and ask)

| # | Question | Agent's recommendation to present |
|---|---|---|
| D1 | Who may mark a Solana strategy unreadable (WP4)? | Guardian instant, clearing only through governance, mirroring `disableRoute`/`disableAdapter`. Trade-off: a guardian can then force bid 0 on a healthy position. TickAccountant spread/quarantine bounds the damage, but exiters at that moment get the lower price. |
| D2 | Remove spoke↔spoke peers/remotes (CFG-9, Low) in the same Timelock batch as WP3? | Yes: C01 §6 step 1 recommends it, and it narrows the forged-origin set at no extra cost. Low severity, so only with consent. |
| D3 | Ship the hub upgrades for HUB-1/2/8 (Medium/Low, code already in this branch) together with the WP3 ChainAgent upgrade? | Separate decision. Not required to close C-01. |
| D4 | Who executes the signed steps and the ops rollout? | Owner, from the agent's unsigned plans. |

## 7. Verification commands (all must be green before hand-off)

| Suite | Command | Baseline on 36906f3 |
|---|---|---|
| Foundry non-fork | `forge test --match-path 'test/{tick,unit,audit}/*.t.sol' --no-match-path test/audit/CctpForgedMessage.t.sol` | 210 passed |
| CCTP forks | `forge test --match-path 'test/{audit/CctpForgedMessage,forking/CctpV2Adapter}.t.sol'` | 7 passed |
| ops | `cd ops && npm test` | 135/136 (stale-artifact check only) |
| Solana | `cd solana && cargo test -p thesauros-chain-agent` | 23 passed |

Hand-off report per package: what changed (file:line), evidence paths, test results with counts,
what the owner must sign and in what order, and anything left open.
