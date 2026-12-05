# Route limits at 25 000 USDC per transfer: runbook

Change: `crosschain-route-limits-20261204`.

**State on 2026-12-05 08:35 UTC.** Three of the four Timelock operations are queued with ETA
2026-12-06 09:30:00 UTC. The Ethereum one waits for gas on the governance account. Nothing is
executed yet: every live route still carries 100 USDC per transfer.

## In short

- Owner decision of 2026-12-04: one cross-chain transfer may carry **25 000 USDC**. The four live
  routes carried the limits of the 50-100 USD test stand: 100 USDC per transfer and a 200 USDC
  bucket refilled over a day, while the vault holds about 51 400 USDC.
- The bucket is set to the same 25 000 USDC, refilled over a day (289 351 units per second, about
  1 042 USDC per hour). The owner named the per-transfer value only; the bucket is the smallest one
  that lets a full-size transfer pass. See "Open points".
- Only `ChainAgent.configureRoute` through each chain's Timelock can change these values
  (`onlyTimelock`; a direct call by the owner reverts `Unauthorized`). No contract is upgraded.
- Four Timelock operations: two on Base, one on Arbitrum, one on Ethereum. Queue, wait 24 hours,
  execute, spokes first.
- The agent sends them under a one-off owner authorization (next section).

## Authorization

FIX-BRIEF 0.1 forbids an agent to sign or to read a key. Two plans handed to the owner for signing
lapsed unqueued on 2026-12-04 (queue windows closed at 10:29:41 and 19:00:00 UTC). Asked late on
2026-12-04 who sends the operations, the owner answered on 2026-12-05 (before 08:17 UTC): "send them
yourself". The option read: a one-off exception to the rule; exactly eight verified transactions,
four to queue and four to execute a day later, signed with `DEPLOYER_PRIVATE_KEY` from `.env` on
the ops server, after a check that it is the key of the governance account.

`scripts/execute-route-limits.ts` holds that decision as `AUTHORIZED` (signer, the three Timelocks,
the three agents, the four route ids, the limits) and refuses every other transaction. The
exception covers `queue` and `execute` of the four operations below. It does not cover `cancel`,
other limits, or any other change; those go back to the owner.

## Operations

Every operation is `configureRoute(routeId, true, 10, 25000000000, 25000000000, 289351)`: enabled
and the 10 bps fee cap stay as they are; per transfer 100 -> 25 000 USDC; bucket 200 -> 25 000 USDC;
refill 2 314 -> 289 351 units per second.

| Route | Operation id | Queue transaction (2026-12-05) | State |
|---|---|---|---|
| Arbitrum -> Base | `0xb62ad11a8eeeafc80c0982720b71ab0d2b859a369a6cd4dd6ced57d6195f3397` | `0x8c487046bc61181ecc7f00b53cf93f5913912dc43d7870ee8187f5f9cbb350eb`, Arbitrum block 530387249, 08:33:07 UTC | queued |
| Base -> Arbitrum | `0x203461ced7291b25a09586c37a62a7b31ded07b7b981bfa272796a2caf69f738` | `0x014bd73f8504d6c0596376fa1e49c783f4e93f035537b313d0a4701c15a94982`, Base block 66346159, 08:33:27 UTC | queued |
| Base -> Ethereum | `0x04ee0f91b6542f36aad8e057dd3f25c2e58e7c1a8337c67f88ad3ece46d00276` | `0x818602c7ec99f86575ac9bb29f2ebcf9c52e0997c88bbd8c8eb1527570696432`, Base block 66346201, 08:33:35 UTC | queued |
| Ethereum -> Base | set when it is queued | none | waits for gas |

| | Value |
|---|---|
| ETA of the three queued operations | 1796549400 = 2026-12-06 09:30:00 UTC |
| Execute them no later than | 2026-12-20 09:30:00 UTC (ETA + 14 days, `GRACE_PERIOD`) |
| ETA of the Ethereum operation | at least 24 hours after its own queue transaction |
| Plan bundle the queue transactions were sent from | `deployments/plans/crosschain-route-limits-2026-12-05T08-28-57-356Z` |
| Evidence | `queue-arbitrum-20261205.json`, `queue-base-20261205.json` in this directory |

Each queue transaction: status 1, sender the governance account, one `Queued` event with the id,
target, signature, data and ETA of the plan; `queued(id)` reads true; the route settings did not
change. Read back with `cast` separately from the sender's own checks. The Base evidence records a
dirty tree because the Arbitrum evidence file, written a minute earlier, was not committed yet.

| Chain | Route | Route id | ChainAgent (target) | Timelock |
|---|---|---|---|---|
| Base 8453 | Base -> Arbitrum | `0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Base 8453 | Base -> Ethereum | `0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Arbitrum 42161 | Arbitrum -> Base | `0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0` | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948` |
| Ethereum 1 | Ethereum -> Base | `0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab` | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc` |

## What is left

1. **Gas on Ethereum (owner).** The governance account `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`
   holds 0.0000225 ETH on Ethereum. Queue plus execute take about 126 000 gas there: 0.00009 ETH at
   the 0.65 gwei base fee of 2026-12-05 08:30 UTC, and the base fee stood at 160 to 367 gwei for an
   hour late on 2026-12-04. Send 0.003 ETH on Ethereum mainnet (chain id 1): it covers both
   transactions up to a base fee of about 10 gwei. The sender refuses above 15 gwei unless
   `--max-base-fee-gwei` says otherwise.
2. **Queue Ethereum -> Base** once the gas is there. It gets its own ETA.
3. **Execute from 2026-12-06 09:30 UTC:** Arbitrum -> Base, then Base -> Arbitrum.
4. **Execute from the Ethereum operation's ETA:** Ethereum -> Base, then Base -> Ethereum. A hub
   route raised before its return route lets capital reach a spoke faster than it can come back, so
   Base -> Ethereum waits although its own ETA has passed. It stays executable until 2026-12-20.
5. **After the last execute:** merge this branch (`deploy/crosschain/registry.ts`, stand profile,
   already carries the new values), ship an ops build made from that registry, and record the
   transactions here.

## Sending with the authorized tool

`CROSSCHAIN_PROFILE=stand` in every command. Without `--broadcast` the tool signs nothing: it checks,
simulates and prices. Run that first each time.

```bash
P=deployments/plans/crosschain-route-limits-2026-12-05T08-28-57-356Z
D=changes/crosschain-route-limits-20261204
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base --broadcast --out $D/execute-arbitrum-20261206.json
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum --broadcast --out $D/execute-base-arbitrum-20261206.json
```

The Ethereum operation needs a bundle that carries its ETA. The other two chains keep theirs:

```bash
ETA_ETH=$(( ($(date +%s) / 3600 + 26) * 3600 ))
npm run prepare:route-limits -- --eta-base 1796549400 --eta-arbitrum 1796549400 --eta-mainnet $ETA_ETH
```

Then `--plan <the new bundle> --step queue --routes mainnet-base`, a day later
`--step execute --routes mainnet-base`, and last `--step execute --routes base-mainnet`.

Read-only state at any time: `npm run prepare:route-limits -- --eta 1796549400 --out <new dir>`
prints `queued`, `executable` and `done` for each operation (`--eta-mainnet <ETA>` once the Ethereum
operation has its own).

Before each transaction the tool compares the bundle's call byte for byte with a fresh plan for the
same ETA, checks it against `AUTHORIZED`, checks that the key is the Timelock owner's, simulates,
caps the base fee, checks the balance and waits out any pending transaction of the account. After
it: receipt, Timelock event, `queued(id)`, the route on chain. It stops at the first failure and
never resends. A hub route is refused until its return route reads the target limits.

## The owner sends instead

Any remaining step can be sent by the owner with Foundry. The blocks hold no comments and split no
variables, so they paste the same into bash and zsh. Never put a raw private key on the command line.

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

Execute the queued Arbitrum pair, from 2026-12-06 09:30 UTC:

```bash
ETA=1796549400
tl execute 0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948 0x10DaB1A9BB794A53849D295fF08768345888Ddd9 0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0 $ARB_RPC
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866 $BASE_RPC
```

Queue the Ethereum operation (keep the number the second line prints):

```bash
ETA=$(( ($(date +%s) / 3600 + 26) * 3600 ))
echo "ETA=$ETA"
tl queue 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
```

Execute the Ethereum pair, from that ETA. Set `ETA` to the number printed above for the first line,
then to the Base ETA for the second:

```bash
tl execute 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
ETA=1796549400
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
```

## What the monitor shows

- From the queue to the execute: `timelock.base` and `timelock.arbitrum` read `warn`, "queued
  governance tx: configureRoute... eta 2026-12-06T09:30". Expected.
- From the execute of a route until the new ops image runs: `governance.<chain>` reads `crit`.
  `ops/src/checks/deployment.ts` compares each route's `maxPerTransfer` and `capacity` with the
  registry inside the running image, built with 100 / 200. Ship the new build right after the last
  execute, and not before: an image with the new registry reports the same difference the other
  way round while the old limits are live.
- The ops keeper and nav services send four transactions an hour from the governance account on
  Base (`closeEpoch`, `clearRedeems`, `clearDeposits`, the Tick), within about 40 seconds. Send the
  Base transactions outside that minute; on 2026-12-05 it fell at 08:27 to 08:28 UTC.
- Those services count nonces locally (`NonceManager` in `ops/src/config.ts`) and re-read the chain
  only after a failed iteration. After any transaction sent from that account by someone else, the
  next keeper iteration therefore fails once with "nonce has already been used", resets, and the
  cycle completes about a minute later. Seen on 2026-12-04 12:07 to 12:09 UTC after the owner's
  manual transactions: one failed iteration, then Tick 1116 and the three keeper transactions.
  Expect the same once after the queue transactions on Base and once after the executes.

## Live state on 2026-12-05 08:35 UTC (read-only)

- All four routes: enabled, on the manifest adapters and peer agents, 10 bps, 100 USDC / 200 USDC /
  2 314 per second.
- Timelock owner on all three chains: the governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`,
  no code on any chain (CFG-1 stays cleared), delay 86 400 s. `DEPLOYER_PRIVATE_KEY` is its key.
- Vault: NAV 51 368 USDC (Tick 1137 of 08:28 UTC).
- Governance gas: 0.0087 ETH on Base, 0.000100 ETH on Arbitrum (one transaction there costs about
  0.0000013 ETH), 0.0000225 ETH on Ethereum.

## Fork rehearsal

`fork-rehearsal.json`: forks of Base 65912771, Arbitrum 530047581, Ethereum 26555595, commit `5d83364`,
clean tree, 67 checks, none failed. Re-run with
`CROSSCHAIN_PROFILE=stand npm run rehearse:route-limits -- --out <file>` (anvil on ports 8620-8622).
The script sends the plan's own transactions as the impersonated owner. The rehearsal picks its own
ETA; every other byte equals the transactions above.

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

The sender was tested the same way on 2026-12-05 (`--fork-test`: anvil forks, the owner
impersonated, no key): queue of all four, a second run skips what is queued, execute spokes then
hub, and the generator then reads `APPLIED_NOTHING_TO_DO`. It refused a bundle with a 50 000 USDC
bucket, the unfunded Ethereum wallet, an execute before the ETA and a hub route before its spoke.

## Undo

- Before execution: `Timelock.cancel` with the same arguments removes a queued operation. The
  agent's authorization does not cover it; the owner sends `tl cancel <same arguments>` with
  `ETA=1796549400` from the block above.
- After execution: the guardian or ADMIN stops a route at once with `ChainAgent.disableRoute(routeId)`.
  Lowering a limit again takes another Timelock operation (edit the registry, regenerate).

## Open points

- **Bucket size.** One 25 000 USDC transfer empties a route's bucket; the next full-size transfer on
  that route passes a day later, smaller ones as the bucket refills. Two full-size transfers a day
  per route take a 50 000 USDC bucket and another Timelock operation.
- **The allocator has its own cap.** The allocator runs on another server (owner, 2026-12-05). The
  `xc-allocator` unit on this server was stopped by hand on 2026-12-03 and stays stopped; do not
  start it here. Its config copy on this server (`/etc/xc-allocator.env`) caps every move at
  `CROSSCHAIN_STAND_MAX_MOVE_USD=100`. The value on the live server was not read. If it is 100
  there too, moves stay at 100 USD after the contracts allow 25 000.
- **HUB-1 is not live.** The larger the amount in flight, the more an overdue transfer matters, and
  the fix that defers exits while one is overdue is in `main` but not deployed (REPORT.md §5.2).
  `maxInFlightRatio` is 60% of NAV on the stand.
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
