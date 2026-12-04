# Route limits at 25 000 USDC per transfer: owner runbook

Change: `crosschain-route-limits-20261204`. Owner-executed: the agent that wrote this holds no key
and sent nothing. Every transaction below was first run on forks of the three chains
(`fork-rehearsal.json`, 67 checks, none failed).

## In short

- Owner decision of 2026-12-04: one cross-chain transfer may carry **25 000 USDC**. The four live
  routes still carried the limits of the 50-100 USD test stand: 100 USDC per transfer and a 200 USDC
  bucket refilled over a day, while the vault holds about 51 400 USDC.
- The bucket is set to the same 25 000 USDC, refilled over a day (289 351 units per second, about
  1 042 USDC per hour). The owner named the per-transfer value only; the bucket is the smallest one
  that lets a full-size transfer pass. See "Open points".
- Only `ChainAgent.configureRoute` through each chain's Timelock can change these values
  (`onlyTimelock`; a direct call by the owner reverts `Unauthorized`). No contract is upgraded.
- Four Timelock operations: two on Base, one on Arbitrum, one on Ethereum. Queue now, execute after
  the ETA, spokes first.

## Operations

Plan: `deployments/plans/crosschain-route-limits-2026-12-04T08-29-43-481Z/` (generated from commit
`a88e3fb`, clean tree; `<chain>.json` holds every transaction as `to` + `data`).

| Chain | Route | Route id | ChainAgent (target) | Timelock | Operation id |
|---|---|---|---|---|---|
| Base 8453 | Base -> Arbitrum | `0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` | `0xe91b0946aa19e75523f10e643d0958fa4d07b4f284b11bf144f7608480026730` |
| Base 8453 | Base -> Ethereum | `0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` | `0x1edb965f242010687c1ae459552f3f6b1963673449f319dd4d94da5fd3f20a09` |
| Arbitrum 42161 | Arbitrum -> Base | `0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0` | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948` | `0x9f9b664dbfcefc1344ce93297c1c8bcd0e7e3ffa4e98337183f3e5f98f0955dd` |
| Ethereum 1 | Ethereum -> Base | `0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab` | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc` | `0xc030560bc66b2bad79662dbb75068651494db0f8f230bcb75b5a14ec610abf4b` |

Every operation is `configureRoute(routeId, true, 10, 25000000000, 25000000000, 289351)`: enabled
and the 10 bps fee cap stay as they are; per transfer 100 -> 25 000 USDC; bucket 200 -> 25 000 USDC;
refill 2 314 -> 289 351 units per second.

| | Unix | UTC |
|---|---|---|
| Queue no later than | 1796380181 | 2026-12-04 10:29:41 |
| ETA: execute no earlier than | 1796466581 | 2026-12-05 10:29:41 |
| Execute no later than (14-day grace) | 1797676181 | 2026-12-19 10:29:41 |

The operation id contains the ETA. A queue transaction that lands after its deadline reverts
`Timelock__InvalidTimestamp` and changes nothing: regenerate the plan for that chain (below).

## Live state on 2026-12-04 (read-only)

- All four routes: enabled, on the manifest adapters and peer agents, 10 bps, 100 USDC / 200 USDC /
  2 314 per second. Buckets full.
- Timelock owner on all three chains: the governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`,
  no code on any chain (CFG-1 stays cleared), delay 86 400 s. No operation queued.
- ChainAgent implementations equal the manifests (runtime `0x74e4415a…dfea`).
- Vault: NAV 51 388 USDC (Tick 1111), 42 266 USDC cash in the vault, nothing in flight.
- **Gas.** The owner holds 0.000476 ETH on Base and 0.000102 ETH on Arbitrum, enough for both
  steps. On **Ethereum it holds 0.0000225 ETH**; queue plus execute take about 126 000 gas (measured
  on the fork), 0.000065 ETH at 0.5 gwei, and mainnet gas moves. Top it up with a margin before
  queueing there.

## Fork rehearsal

`fork-rehearsal.json`: forks of Base 65912771, Arbitrum 530047581, Ethereum 26555595, commit `5d83364`,
clean tree. Re-run with `CROSSCHAIN_PROFILE=stand npm run rehearse:route-limits -- --out <file>`
(anvil on ports 8620-8622). The script sends the plan's own transactions as the impersonated owner.

- Before: a 25 000 USDC `bridgeOut` reverts `LimitExceeded` on every route.
- `configureRoute` sent by the owner directly reverts `Unauthorized`; `queue` from another address
  reverts; `execute` reverts when not queued (`Timelock__NotQueued`) and before the ETA
  (`Timelock__StillLocked`). Queueing changes no agent state.
- After execution (spokes, then hub): each route carries the new limits with endpoints, fee cap and
  the enabled flag unchanged; every other agent field is unchanged (nonce, transfers, roles,
  strategy, vault, Timelock, implementation, pauses, balances, peers, adapter, v1 routes, bucket
  level).
- After: on the hub a 25 000 USDC send simulates in full on both routes, CCTP burn included (the
  agent was funded from the vault's free cash by `pushToAgent`, as the executor would); on the
  spokes the same send passes the limits and stops only at `InsufficientIdle`; 25 000.000001 USDC
  reverts `LimitExceeded` on all four.
- Hub probes run as `eth_call` with a block time just after the last accepted Tick. The warp past
  the ETA makes that Tick older than `maxTickAge`, and the hub then refuses every send.
- Gas used: queue 59 929, execute 65 801.

## Owner actions

Run in a shell with Foundry on `PATH`. Never put a raw private key on the command line.

```bash
export GOV=0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D
export SIGNER='--ledger'            # or: --account governance
export BASE_RPC=https://mainnet.base.org
export ARB_RPC=https://arb1.arbitrum.io/rpc
export ETH_RPC=https://ethereum-rpc.publicnode.com
export ETA=1796466581
export SIG='configureRoute(bytes32,bool,uint16,uint128,uint128,uint128)'
limits() { cast abi-encode 'f(bytes32,bool,uint16,uint128,uint128,uint128)' "$1" true 10 25000000000 25000000000 289351; }
tl() { cast send "$2" "$1(address,uint256,string,bytes,uint256)" "$3" 0 "$SIG" "$(limits "$4")" "$ETA" --rpc-url "$5" $SIGNER; }

cast wallet address $SIGNER         # must print 0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D
```

### 1. Queue (before 2026-12-04 10:29:41 UTC)

```bash
tl queue 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866 $BASE_RPC
tl queue 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
tl queue 0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948 0x10DaB1A9BB794A53849D295fF08768345888Ddd9 0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0 $ARB_RPC
tl queue 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
```

Lines 1-2 are Base (to Arbitrum, to Ethereum), line 3 Arbitrum, line 4 Ethereum. The Ethereum line
needs the gas top-up first. If it misses the deadline, queue the other three and regenerate
Ethereum on its own: `CROSSCHAIN_PROFILE=stand npm run prepare:route-limits -- --eta-base 1796466581
--eta-arbitrum 1796466581` gives Ethereum a fresh ETA and keeps the queued ids of the other two.

Check (read-only): `CROSSCHAIN_PROFILE=stand npm run prepare:route-limits -- --eta 1796466581` must
show `queued: true` for each operation.

### 2. Execute (from 2026-12-05 10:29:41 UTC), spokes first

```bash
tl execute 0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948 0x10DaB1A9BB794A53849D295fF08768345888Ddd9 0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0 $ARB_RPC
tl execute 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866 $BASE_RPC
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
```

Arbitrum and Ethereum first, then the two Base routes. A hub route raised before its return route
lets capital reach a spoke faster than it can come back: execute Base -> Ethereum only once
Ethereum -> Base is done, and the same for Arbitrum. The check command above then reports `done: true`
for all four and status `APPLIED_NOTHING_TO_DO`.

### 3. After execution

1. Merge this branch. `deploy/crosschain/registry.ts` (stand profile) already carries the new values.
2. Ship an ops build made from that registry. `ops/src/checks/deployment.ts` compares each route's
   `maxPerTransfer` and `capacity` with the registry, so the running image (built with 100 / 200)
   reports `governance.<chain>` as critical from the moment a route is executed until the new image
   runs. Before execution it is the other way round: do not ship the new image early.
3. Record the queue and execute transactions in this directory.

## Undo

- Before execution: `tl cancel <same arguments>` removes a queued operation.
- After execution: the guardian or ADMIN stops a route at once with `ChainAgent.disableRoute(routeId)`.
  Lowering a limit again takes another Timelock operation (edit the registry, regenerate).

## Open points

- **Bucket size.** One 25 000 USDC transfer empties a route's bucket; the next full-size transfer on
  that route passes a day later, smaller ones as the bucket refills. If two full-size transfers a day
  per route are wanted, set `capacity` and the refill to 50 000 in the registry before queueing.
- **The allocator has its own cap.** `CROSSCHAIN_STAND_MAX_MOVE_USD=100` in `/etc/xc-allocator.env`
  limits every allocator move to 100 USD whatever the contracts allow. `xc-allocator` has been
  stopped since 2026-12-03 07:30 UTC and its wallet on Base is out of gas. Not changed here.
- **HUB-1 is not live.** The larger the amount in flight, the more an overdue transfer matters, and
  the fix that defers exits while one is overdue is in `main` but not deployed (REPORT.md §5.2).
  `maxInFlightRatio` is 60% of NAV on the stand.
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
