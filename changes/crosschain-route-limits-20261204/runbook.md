# Route limits at 25 000 USDC per transfer: owner runbook

Change: `crosschain-route-limits-20261204`. Owner-executed: the agent that wrote this holds no key
and sent nothing. The same four operations were first run on forks of the three chains
(`fork-rehearsal.json`, 67 checks, none failed); the rehearsal picks its own ETA, every other byte
of the transactions below is the same.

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

| Chain | Route | Route id | ChainAgent (target) | Timelock |
|---|---|---|---|---|
| Base 8453 | Base -> Arbitrum | `0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Base 8453 | Base -> Ethereum | `0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Arbitrum 42161 | Arbitrum -> Base | `0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0` | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948` |
| Ethereum 1 | Ethereum -> Base | `0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab` | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc` |

Every operation is `configureRoute(routeId, true, 10, 25000000000, 25000000000, 289351)`: enabled
and the 10 bps fee cap stay as they are; per transfer 100 -> 25 000 USDC; bucket 200 -> 25 000 USDC;
refill 2 314 -> 289 351 units per second.

### The ETA is set when the owner starts

An operation id is `keccak(target, value, signature, data, ETA)`, and `queue` accepts an ETA only
if it is at least 24 hours ahead. Two plans with a fixed ETA lapsed unqueued on 2026-12-04 (queue
windows closed at 10:29:41 and 19:00:00 UTC with no operation on any chain; their ids exist nowhere
on-chain). The owner's shell now sets the ETA itself, in step 1:

| | Value |
|---|---|
| ETA: execute no earlier than | the top of the hour 25 to 26 hours after step 1 starts |
| Queue no later than | ETA - 24 h, which is 1 to 2 hours after step 1 starts |
| Execute no later than | ETA + 14 days (`GRACE_PERIOD`) |

Everything else in the four transactions is fixed above. A queue transaction that lands after its
deadline reverts `Timelock__InvalidTimestamp` and changes nothing: set the ETA again and resend that
line. The plan bundle of record under `deployments/plans/` is generated after the queue, from the
queued ETA (`CROSSCHAIN_PROFILE=stand npm run prepare:route-limits -- --eta <ETA>`).

## Live state on 2026-12-04 19:05 UTC (read-only)

- All four routes: enabled, on the manifest adapters and peer agents, 10 bps, 100 USDC / 200 USDC /
  2 314 per second.
- Timelock owner on all three chains: the governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`,
  no code on any chain (CFG-1 stays cleared), delay 86 400 s. No operation queued.
- ChainAgent implementations equal the manifests (runtime `0x74e4415a…dfea`).
- Vault: NAV 51 368 USDC (Tick 1123 of 18:18 UTC), 42 246 USDC cash in the vault. The allocator is
  stopped, so nothing starts a transfer.
- **Gas.** The owner holds 0.0093 ETH on Base (topped up at 11:23 UTC) and 0.000102 ETH on Arbitrum,
  enough for both steps. On **Ethereum it still holds 0.0000225 ETH**: the top-up went to Base only.
  Queue plus execute take about 126 000 gas there (measured on the fork): 0.00005 ETH at the 0.4 gwei
  of midday, 0.0005 ETH at the 3.7 to 4.1 gwei read at 19:10 UTC. A wallet also reserves the gas
  limit times its fee cap, about twice the base fee, for each transaction. Send 0.003 ETH on
  Ethereum mainnet (chain id 1) before queueing there: it covers both transactions up to a base fee
  of about 10 gwei.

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

Run in a shell with Foundry on `PATH`. Never put a raw private key on the command line. The blocks
hold no comments and split no variables, so they paste the same into bash and zsh.

```bash
SIGNER=(--ledger)
BASE_RPC=https://mainnet.base.org
ARB_RPC=https://arb1.arbitrum.io/rpc
ETH_RPC=https://ethereum-rpc.publicnode.com
SIG='configureRoute(bytes32,bool,uint16,uint128,uint128,uint128)'
limits() { cast abi-encode 'f(bytes32,bool,uint16,uint128,uint128,uint128)' "$1" true 10 25000000000 25000000000 289351; }
tl() { cast send "$2" "$1(address,uint256,string,bytes,uint256)" "$3" 0 "$SIG" "$(limits "$4")" "$ETA" --rpc-url "$5" "${SIGNER[@]}"; }
cast wallet address "${SIGNER[@]}"
```

`SIGNER=(--ledger)` signs with a Ledger; for a Foundry keystore write `SIGNER=(--account governance)`.
The last line must print `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`.

### 1. Queue (any time; the ETA is set here)

```bash
ETA=$(( ($(date +%s) / 3600 + 26) * 3600 ))
echo "ETA=$ETA"
tl queue 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866 $BASE_RPC
tl queue 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
tl queue 0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948 0x10DaB1A9BB794A53849D295fF08768345888Ddd9 0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0 $ARB_RPC
tl queue 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
```

The first line sets the ETA to the top of the hour 25 to 26 hours ahead and the second prints it:
keep the number, step 2 needs it. The four `tl queue` lines are Base (to Arbitrum, to Ethereum),
Arbitrum, Ethereum. Send them within the hour after the `ETA=` line. The Ethereum line needs the gas
top-up first; the other three do not wait for it. A line sent later (Ethereum after its top-up, for
example) takes a fresh `ETA=` line first and then matures later than the rest; it has its own ETA in
step 2. Do not resend a line that already went through: it would queue the same change a second
time.

Check (read-only): `CROSSCHAIN_PROFILE=stand npm run prepare:route-limits -- --eta $ETA` must show
`queued: true` for each operation (`--eta-mainnet <ETA>` for a chain queued with its own ETA). The
ETA is also the last field of each `Queued` event of the Timelock.

### 2. Execute (from the ETA), spokes first

In a new shell paste the first block again and set `ETA=<the number printed in step 1>` before
these lines.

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

- Before execution: `tl cancel <same arguments>`, with `ETA` set to the value the operation was
  queued with, removes a queued operation.
- After execution: the guardian or ADMIN stops a route at once with `ChainAgent.disableRoute(routeId)`.
  Lowering a limit again takes another Timelock operation (edit the registry, regenerate).

## Open points

- **Bucket size.** One 25 000 USDC transfer empties a route's bucket; the next full-size transfer on
  that route passes a day later, smaller ones as the bucket refills. If two full-size transfers a day
  per route are wanted, set `capacity` and the refill to 50 000 in the registry before queueing.
- **The allocator has its own cap.** `CROSSCHAIN_STAND_MAX_MOVE_USD=100` in `/etc/xc-allocator.env`
  limits every allocator move to 100 USD whatever the contracts allow. `xc-allocator` was stopped
  by hand on 2026-12-03 07:30 UTC (unit disabled) while its Base wallet was out of gas; the wallet
  received 0.005 ETH on 2026-12-04 11:23 UTC and the service is still stopped. Not changed here.
- **HUB-1 is not live.** The larger the amount in flight, the more an overdue transfer matters, and
  the fix that defers exits while one is overdue is in `main` but not deployed (REPORT.md §5.2).
  `maxInFlightRatio` is 60% of NAV on the stand.
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
