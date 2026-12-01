# C-01 adapter replacement: owner runbook

Change: `crosschain-c01-adapter-replacement` (audit 2026-12-01, C-01 Critical; FIX-BRIEF §4 WP3).
Scope decided by the owner: D2 = yes (remove the spoke <-> spoke peers/remotes, CFG-9, in the same
Timelock batch), D3 = no (no TickAccountant/EpochVault upgrade), D4 = the owner deploys and signs.
The agent's tools hold no key and send nothing.

## What gets replaced

| Chain | ChainAgent proxy | Old adapter (vulnerable) | Old routes (v1) | New routes (v2) |
|---|---|---|---|---|
| Base 8453 (hub) | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x26f9955157CeE02A39B61739abe7A520aB9868ea` | 8453->42161 `0x3a21b0f9…20bc`, 8453->1 `0x7b80d03c…7da5` | 8453->42161 `0x143a52c9…`, 8453->1 `0xbbe60cde…` |
| Arbitrum 42161 | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x12a6126507012368c8a4523437f7c3422CBFea0f` | 42161->8453 `0x08999361…a4e3` | 42161->8453 `0x2dcc1dcc…` |
| Ethereum 1 | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x658E4caD1DF8B47676D423Ff0a5cBb4D25e6b8D4` | 1->8453 `0xd65c6b8f…15a7` | 1->8453 `0x9c181a98…` |

Full ids are in `live-draft-plan/<chain>.json` (`snapshot.routes`). v1 ids are unchanged by the new
tooling (`ops/test/registry.test.ts` pins the four live values).

## Live state verified on 2026-12-01 (read-only)

- Each proxy's EIP-1967 implementation equals the manifest's `ChainAgentImplementation`, runtime hash
  `0xe55493…7b50f` on all three chains, and is a build of `d705dd9` (solc 0.8.33, optimizer 200,
  Paris): byte-identical apart from the CBOR metadata tail. This branch only adds `disableAdapter`.
- `forge inspect ChainAgent storageLayout`: identical between `d705dd9` and this branch (ERC-7201
  namespaces included; 16 entries).
- ProxyAdmins (OZ 5.0.0) and Timelocks are owned by the governance EOA `0xafA9…8F9D`; Timelock delay
  86 400 s on all three; the EOA holds ADMIN, GUARDIAN and EXECUTOR on every agent.
- Nothing in flight: hub nonce 1, Arbitrum nonce 2, Ethereum nonce 0, every sent id received.
- Routes: exactly the four v1 routes above, all enabled, on the old adapters, stand limits
  (100 USDC per transfer, 200 USDC capacity, 2314 /s refill, 10 bps fee). No spoke <-> spoke route.
- CFG-9 confirmed: Arbitrum `isPeer(1, Ethereum agent)` = true and Ethereum `isPeer(42161, Arbitrum
  agent)` = true; the old spoke adapters carry remotes to each other. Arbitrum events since
  deployment show exactly one route, one adapter and two peers (Base, Ethereum); full event scans on
  Base and Ethereum were not possible with the configured RPCs (rate limit, no archive), so those were
  checked by point reads for every registry chain.
- EIP-7702: the EOA carries `0xef0100 63c0c19a282a1b52b07dd5a65b58948a07dae32b` on Base and Arbitrum;
  on Ethereum its code is empty.

Evidence: `live-draft-plan/` (snapshot per chain, generated from commit `0f1f142`).

## Fork rehearsal

`fork-rehearsal.json` (commit `70c61fb`, clean tree; forks of Base 64768549, Arbitrum 529209862,
Ethereum 26536590) and `rehearsal-final-plan/`. Re-run with
`CROSSCHAIN_PROFILE=stand npm run rehearse:c01-adapter-replacement` (anvil on ports 8610-8612).
The script models WP1 as done (EOA code cleared), executes the generator's own transactions as the
impersonated owners in the order below (deploying from the plan's creation code, warping each fork
past its Timelock ETA after checking that an early execute reverts) and then checks 71 conditions,
all green:

- every postcondition (implementation, adapters trusted/untrusted, new adapter governance and
  remotes, v1 routes disabled with endpoints unchanged, v2 routes enabled with registry limits,
  hub peers kept, spoke <-> spoke peers and remotes gone);
- every other agent field unchanged (nonce, sent transfers, roles, strategy, vault, Timelock,
  pauses, idle, strategy shares, v1 route buckets);
- storage layout identical; live implementation = `d705dd9` build;
- `test/forking/C01AdapterReplacementRehearsal.t.sol` on the upgraded forks, 6/6: honest Base ->
  Arbitrum -> Base and Base -> Ethereum -> Base transfers delivered over the v2 routes through real
  CCTP (real burn, real `receiveMessage` and mint; only the attester key is a test key); the C-01
  forgery aimed at each new adapter reverts `InvalidMessage`; the same forgery at each old adapter
  reverts `UnknownAdapter`; v1 routes revert `RouteDisabled`; spokes trust neither each other's
  agent nor adapter.

## Preconditions

1. **WP1 (CFG-1)**: clear the EIP-7702 delegation of the governance EOA. The generator refuses to emit
   any transaction for a chain on which the EOA still has code (Base and Arbitrum today).
2. **WP2 (OPS-1)**: the ops fix live, so a forged receipt cannot stop Ticks while the old adapters
   are still trusted.
3. Build the release artifacts (solc 0.8.33, optimizer 200, EVM Paris, like every live contract):
   `FOUNDRY_PROFILE=release forge build contracts/crosschain/ChainAgent.sol contracts/crosschain/bridges/CctpV2Adapter.sol`
4. Generate the plan (read-only; needs `BASE_RPC_URL`, `ARBITRUM_RPC_URL`, `ETHEREUM_RPC_URL`):
   `CROSSCHAIN_PROFILE=stand npm run prepare:c01-adapter-replacement -- [--implementation-<chain> 0x..] [--adapter-<chain> 0x..] [--eta <unix>]`
   with `<chain>` in `base`, `arbitrum`, `mainnet`. It writes `deployments/plans/crosschain-c01-adapter-replacement-<time>/`
   (`base.json`, `arbitrum.json`, `mainnet.json`, `manifest.json`). Regenerate after each stage; each
   transaction carries `done` from chain state, each Timelock call `queued`. Pass `--eta` from the
   plan you queued so later regenerations reproduce the same Timelock ids.

## Owner actions, in order

Every step is signed by the governance EOA, so per the brief every step waits for WP1. On Ethereum the
EOA has no delegation; see open question Q1.

| # | Chain(s) | Signer | Action (from `<chain>.json`) | Waits for |
|---|---|---|---|---|
| 1 | Base, Arbitrum, Ethereum | guardian (EOA) | `steps[0]`: `ChainAgent.disableRoute(v1 id)` for every live route (Base 2, Arbitrum 1, Ethereum 1) | WP1 |
| - | all | - | Confirm nothing is in flight (the plan's `snapshot.inFlight` is empty on all three) | step 1 |
| 2a | each | deployer (EOA) | Deploy `deployments.implementation.data` (no constructor args, same bytes on every chain); regenerate with `--implementation-<chain>` | WP1 |
| 2b | each | ProxyAdmin owner (EOA) | `steps[1]`: `ProxyAdmin.upgradeAndCall(agent, newImplementation, 0x)` | 2a |
| 3 | each | guardian (EOA) | `steps[2]`: `ChainAgent.disableAdapter(oldAdapter)` (instant; from here the old adapters book nothing) | 2b, nothing in flight |
| 4a | each | deployer (EOA) | Deploy `deployments.adapter.data` (constructor: USDC, agent, governance = EOA, TokenMessengerV2, MessageTransmitterV2, 2000); regenerate with all three `--adapter-<chain>` | WP1 |
| 4b | each | deployer (EOA) | `steps[3]`: `setRemote` hub <-> spoke only (Base: Arbitrum and Ethereum; each spoke: Base), then `transferGovernance(Timelock)` | 4a on all three chains |
| 5a | each | Timelock owner (EOA) | `steps[4][*].queue`: `setAdapter(old,false)`, `setAdapter(new,true)`, `addRoute(v2 …)` with registry limits, and on Arbitrum/Ethereum `setPeer(<other spoke>, agent, false)` | 3, 4b |
| 5b | each | Timelock owner (EOA) | after `timelock.eta` (24 h + 1 h margin): `steps[4][*].execute`, same order | 5a + delay |
| 6 | Base <-> each spoke | executor | One small real round trip per spoke over the v2 route (for example `npm run exec -- bridge base arbitrum 1` and back) after the registry update below | 5b |

Postconditions per chain are listed in `<chain>.json` `postconditions` and were all proven on forks.

## After execution: what changes in the repository

Not changed now (addresses do not exist yet). Once the owner has executed steps 1-5:

1. `deployments/<chain>/crosschain.json` for `base`, `arbitrum`, `mainnet`:
   - `contracts.CctpV2Adapter` = the new adapter; `codehashes.CctpV2Adapter` = its runtime hash
     (`deployments.adapter.expectedRuntimeHash` of the final plan);
   - `contracts.ChainAgentImplementation` = the new implementation; `codehashes.ChainAgentImplementation`
     = `deployments.implementation.expectedRuntimeHash`;
   - `txs.CctpV2Adapter`, `txs.ChainAgentImplementation` = the deployment transactions;
   - `deploymentHistory` entries for the adapter replacement and the implementation upgrade (previous
     address and runtime hash, upgrade tx, Timelock queue/execute txs, operation ids, ETA).
2. `deploy/crosschain/registry.ts`: `base.routeVersions = { '1': 2, '42161': 2 }`,
   `arbitrum.routeVersions = { '8453': 2 }`, `mainnet.routeVersions = { '8453': 2 }`. From then on
   phase 2/5, `ops/src/checks/deployment.ts`, the monitor and `exec` use the v2 ids. Ship that ops
   build to the server, or the monitor keeps reading the disabled v1 routes.
3. `npx hardhat run deploy/crosschain/04-verify.ts --network <base|arbitrum|mainnet>` (stand
   identities) must pass; it now also fails if a spoke trusts another spoke.

## Notes

- The old adapters keep their own `remotes` (including the spoke <-> spoke ones); `setRemote` cannot
  unset and they are untrusted by every agent after steps 3/5, so this has no effect.
- A message burned towards an old adapter is only deliverable by that adapter; this is why step 3
  waits until nothing is in flight. Step 1 stops new sends first.
- The plan contains no Timelock operation with an empty signature (CFG-7); every queue/execute/cancel
  is `Timelock.queue(target, 0, "<signature>", abi.encode(args), eta)`.
- `scripts/prepare-ethereum-connectivity.ts` is the executed Ethereum onboarding tool and still plans
  an Arbitrum -> Ethereum peer when run; it must not be re-run after this change.

## Open questions for the owner

- Q1: Step 1 (route disable) is containment with no code change. May it be signed before WP1 on all
  chains, and may the Ethereum steps go ahead before WP1 since the EOA has no delegation there? The
  brief says every WP3 step waits for WP1; the generator currently withholds steps only where a
  designator is present (Base, Arbitrum).
