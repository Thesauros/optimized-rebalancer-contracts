# Route limits at 25 000 USDC per transfer: runbook

Change: `crosschain-route-limits-20261204`.

**State on 2026-12-06 13:10 UTC.** This change is executed: its four operations ran on 2026-12-06,
the Arbitrum pair at 09:37 to 09:38 UTC and the Ethereum pair at 13:03 to 13:04 UTC, and every
route carried 25 000 USDC per transfer. The second step then ran on every route, so since
13:06:59 UTC the routes carry **100 000 USDC**, not the values of this file. The eight
transactions of the owner's authorization for this step are all sent. Do not run this branch's
sender or queue its plan again: a new operation made from this registry would lower the limits
back to 25 000 USDC.

**A second step followed.** On 2026-12-05 the owner raised the target to 100 000 USDC per transfer.
A queued operation cannot be edited, so four more operations were queued the same day with ETA
2026-12-06 13:00 UTC: change `crosschain-route-limits-100k-20261205`, branch
`ops/crosschain-route-limits-100k-20261205`, worktree `/root/route-limits-100k-20261205`, runbook
`changes/crosschain-route-limits-100k-20261205/runbook.md` there. On every route this step
executed first: run last, it would have lowered the limit back to 25 000 USDC, and the second
step's sender refused to execute a route while this step's operation was queued. The second
step's operations were executed at 13:05 to 13:07 UTC on 2026-12-06; its runbook has them, and
how the two things left after both steps ended on 2026-12-07: the merge into `main` and the
monitor's switch to an ops image built from the new registry.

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
the ops server, after a check that it is the key of the governance account. On 2026-12-05, after
funding the account on Ethereum (11:11 UTC), the owner wrote "funded" and "carry it out".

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
| Arbitrum -> Base | `0xb62ad11a8eeeafc80c0982720b71ab0d2b859a369a6cd4dd6ced57d6195f3397` | `0x8c487046bc61181ecc7f00b53cf93f5913912dc43d7870ee8187f5f9cbb350eb`, Arbitrum block 530387249, 08:33:07 UTC | executed 2026-12-06 09:37:32 UTC |
| Base -> Arbitrum | `0x203461ced7291b25a09586c37a62a7b31ded07b7b981bfa272796a2caf69f738` | `0x014bd73f8504d6c0596376fa1e49c783f4e93f035537b313d0a4701c15a94982`, Base block 66346159, 08:33:27 UTC | executed 2026-12-06 09:38:19 UTC |
| Base -> Ethereum | `0x04ee0f91b6542f36aad8e057dd3f25c2e58e7c1a8337c67f88ad3ece46d00276` | `0x818602c7ec99f86575ac9bb29f2ebcf9c52e0997c88bbd8c8eb1527570696432`, Base block 66346201, 08:33:35 UTC | executed 2026-12-06 13:04:21 UTC |
| Ethereum -> Base | `0xb4e3338799d2d13b5815040f4ef2e882768b09a80bba271e90a6a1af984e1e58` | `0xacc82ca256af5fb098b537305872c8dcc8e783c5d123090c4ad1e3e1f28f443a`, Ethereum block 26563620, 11:17:23 UTC | executed 2026-12-06 13:03:11 UTC |

| | Value |
|---|---|
| ETA of the three operations on Base and Arbitrum | 1796549400 = 2026-12-06 09:30:00 UTC |
| Execute them no later than | 2026-12-20 09:30:00 UTC (ETA + 14 days, `GRACE_PERIOD`) |
| ETA of the Ethereum operation | 1796562000 = 2026-12-06 13:00:00 UTC |
| Execute it no later than | 2026-12-20 13:00:00 UTC |
| Plan bundle for every execute | `deployments/plans/crosschain-route-limits-2026-12-05T11-16-43-808Z` |
| Evidence, queue | `queue-arbitrum-20261205.json`, `queue-base-20261205.json`, `queue-mainnet-20261205.json` in this directory |
| Evidence, execute | `execute-arbitrum-20261206.json`, `execute-base-arbitrum-20261206.json`, `execute-mainnet-20261206.json`, `execute-base-mainnet-20261206.json` in this directory |

Two bundles are in the tree. The three queue transactions of 08:33 UTC were sent from
`...2026-12-05T08-28-57-356Z`. Its Ethereum operation (id `0xd34cfd3b...3192`, ETA 09:30 UTC) was
never queued: the account had no gas there until 11:11 UTC, and that id's queue window closed at
09:30 UTC. `...2026-12-05T11-16-43-808Z` keeps the ETA and the ids of the three and gives the
Ethereum operation its own ETA; the Ethereum queue transaction was sent from it.

Each queue transaction: status 1, sender the governance account, one `Queued` event with the id,
target, signature, data and ETA of the plan; `queued(id)` reads true; the route settings did not
change. Read back with `cast` separately from the sender's own checks. The Ethereum id was also
recomputed with `cast` from target, value, signature, data and ETA before sending. The Ethereum
transaction used 59 929 gas and cost 0.0000754 ETH. The Base evidence records a dirty tree because
the Arbitrum evidence file, written a minute earlier, was not committed yet.

| Chain | Route | Route id | ChainAgent (target) | Timelock |
|---|---|---|---|---|
| Base 8453 | Base -> Arbitrum | `0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Base 8453 | Base -> Ethereum | `0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51` | `0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83` | `0x540cAab5492014084502c1dB6F15644eedCa87ee` |
| Arbitrum 42161 | Arbitrum -> Base | `0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0` | `0x10DaB1A9BB794A53849D295fF08768345888Ddd9` | `0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948` |
| Ethereum 1 | Ethereum -> Base | `0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab` | `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` | `0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc` |

## What is left

1. Done on 2026-12-06 09:37 to 09:38 UTC: Arbitrum -> Base, then Base -> Arbitrum (see "Execution
   on 2026-12-06").
2. Done on 2026-12-06 13:03 to 13:04 UTC: Ethereum -> Base, then Base -> Ethereum. A hub route
   raised before its return route lets capital reach a spoke faster than it can come back, so
   Base -> Ethereum waited for the Ethereum operation although its own ETA had passed at 09:30.
3. Nothing of this step is left to send. What remained belonged to the second step and was the
   owner's to decide (its runbook, "What was left, and how it ended"): the merge, done on
   2026-12-07, and an ops build made from its registry, in use for the monitor since
   2026-12-07 07:30 UTC. No ops build was shipped between the steps.

## Sending with the authorized tool

All four executes are done; this section is the record of what was run, not something to run
again.

`CROSSCHAIN_PROFILE=stand` in every command. Without `--broadcast` the tool signs nothing: it checks,
simulates and prices. Run that first each time.

From 2026-12-06 09:30 UTC, the Arbitrum pair:

```bash
P=deployments/plans/crosschain-route-limits-2026-12-05T11-16-43-808Z
D=changes/crosschain-route-limits-20261204
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base --broadcast --out $D/execute-arbitrum-20261206.json
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum --broadcast --out $D/execute-base-arbitrum-20261206.json
```

From 2026-12-06 13:00 UTC, the Ethereum pair, with the same `P` and `D`:

```bash
npm run execute:route-limits -- --plan $P --step execute --routes mainnet-base
npm run execute:route-limits -- --plan $P --step execute --routes mainnet-base --broadcast --out $D/execute-mainnet-20261206.json
npm run execute:route-limits -- --plan $P --step execute --routes base-mainnet
npm run execute:route-limits -- --plan $P --step execute --routes base-mainnet --broadcast --out $D/execute-base-mainnet-20261206.json
```

A spoke and its hub route go in separate runs: the hub check reads the return route at the start
of a run.

The bundle was made with
`npm run prepare:route-limits -- --eta-base 1796549400 --eta-arbitrum 1796549400 --eta-mainnet 1796562000`.
The same command with `--out <new dir>` was the read-only state check while this step was open:
it prints `queued`, `executable` and `done` for each operation. Since the second step ran, the
routes read 100 000 USDC, which this branch's registry (25 000 USDC) reports as a difference to
correct; that output is no longer a state check, and nothing it proposes is to be queued.

Before each transaction the tool compares the bundle's call byte for byte with a fresh plan for the
same ETA, checks it against `AUTHORIZED`, checks that the key is the Timelock owner's, simulates,
caps the base fee, checks the balance and waits out any pending transaction of the account. After
it: receipt, Timelock event, `queued(id)`, the route on chain. It stops at the first failure and
never resends. A hub route is refused until its return route reads the target limits.

**When a run prints only `could not coalesce error`.** The tool's first read of the chains failed;
it had not started on an operation. A run that has started writes the `--out` file before it signs,
so while that file does not exist nothing was signed or sent, and the same command can be run
again a few seconds later. On 2026-12-06 the cause was read once (see "Execution on 2026-12-06"):
the Base endpoint answered `block not found` for the block the tool had just read as the head. If
the `--out` file exists, do not rerun: read the file and the chain first.

## The owner sends instead

No step remains to send; this section is kept as the record of the alternative that was offered.
Do not run its `execute` lines now: every operation is executed, and they would revert
`Timelock__NotQueued`.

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

Execute the Ethereum pair, from 2026-12-06 13:00 UTC. The Ethereum operation has its own ETA, the
Base one keeps the earlier ETA:

```bash
ETA=1796562000
tl execute 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
ETA=1796549400
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
```

## What the monitor shows

- From the queue to the execute: `timelock.base`, `timelock.arbitrum` and `timelock.mainnet` read
  `warn`, "queued governance tx: configureRoute... eta 2026-12-06T09:30" (13:00 on mainnet).
  Expected. On 2026-12-05 11:18 UTC the monitor read 69 checks, none critical, seven warnings: these
  three, the three stand-mode notes and `gas.deployer.arbitrum`. Since 11:56 UTC the same three
  checks also count the second step's operations: four on Base, two on Arbitrum, two on mainnet.
- From the execute of a route until the new ops image runs: `governance.<chain>` reads `crit`.
  `ops/src/checks/deployment.ts` compares each route's `maxPerTransfer` and `capacity` with the
  registry inside the running image, built with 100 / 200. Ship the new build right after the last
  execute, and not before: an image with the new registry reports the same difference the other
  way round while the old limits are live.
  Seen on 2026-12-06: `governance.arbitrum` turned `crit` in the monitor pass of 09:38:41 UTC
  ("route arbitrum->base"), `governance.base` in the pass of 09:41:26 ("route base->arbitrum");
  that pass read 60 ok, 7 warnings, 2 critical, with three operations queued on Base, one on
  Arbitrum and two on Ethereum. While a check is critical the monitor's `/health` answers 503,
  so Docker has marked `ops-monitor-1` unhealthy since 09:41; `ops-operators-1` stays healthy.
  The monitor repeats each critical alert in Telegram every 30 minutes (`MONITOR_REPEAT_MINUTES`).
  Only the monitor compares the live EVM routes with the registry: `ops/src/checks/deployment.ts`
  is the one place in `ops/src` that does, and only `monitor.ts` imports it. Preflight and the
  operators do not read these limits.
  After the sitting of 13:03 to 13:07 UTC: `governance.mainnet` is critical too ("route
  mainnet->base"; the pass of 13:06:54 UTC, the first one read after the Ethereum execute, showed
  it). The pass of 13:09:39 UTC read 69 checks: 62 ok, 4 warnings (the three stand-mode notes and
  `gas.deployer.arbitrum`, 0.0000963 ETH), 3 critical (`governance.base`, `governance.arbitrum`,
  `governance.mainnet`). The three `timelock.*` warnings are gone: nothing is queued. These three
  critical checks stay until an ops image built from the second step's registry runs. The monitor
  logged one failed Telegram send at 13:04:08 UTC (`fetch failed`), the only one in 24 hours. It
  marks an alert as sent whether or not the send worked (`ops/src/monitor.ts`, `lastAlert` is set
  after the call), so that one message is lost; which one is not logged, and a critical check
  repeats 30 minutes later.
- The watchdog (`xc-watchdog.service`, every two hours on the hour, script
  `/usr/local/sbin/xc-autofix-watchdog`) restarts nothing because of these checks. Read from the
  script on 2026-12-06: a critical monitor check other than `tick.age` carries no restart target,
  and an unhealthy monitor is left alone while its last pass is under ten minutes old and without
  an error. Each run still sends two Telegram messages: a failure was found and recovery started,
  then automatic recovery did not fix it, attempts 0. Expect them every two hours until the new
  ops image runs. The run of 2026-12-06 10:00 UTC did exactly that: issues `governance.base` and
  `governance.arbitrum` without a target, no action, phase `unresolved`, and exit status 1, which
  systemd logs as a failed start of the unit. The run of 12:00 UTC did the same with the same two
  checks, and the run of 14:00 UTC with `governance.mainnet` as the third. Both containers kept
  their creation time of 2026-12-02 21:17:52 UTC (read again at 14:00 UTC).
- The ops keeper and nav services send four transactions an hour from the governance account on
  Base (`closeEpoch`, `clearRedeems`, `clearDeposits`, the Tick), within about 40 seconds. Send the
  Base transactions outside that minute. The cycle comes about a minute later every hour, and a
  failed iteration (next point) delays it by one more: the Tick landed at 09:29:01, 10:29:55 and
  11:31:58 UTC on 2026-12-05, and at 08:52:36 and 09:54:41 UTC on 2026-12-06. The cycle before
  the 13:00 sitting was over in time: Tick 1165 was accepted at 12:57:26 UTC and the keeper's three
  followed at 12:58:00 to 12:58:10; the Base executes went out at 13:04 to 13:07, about 50 minutes
  before the next cycle. Read the operators' log before a Base transaction (`secondsSinceLast` in
  the nav lines; a Tick is due at 3 600) and let a cycle that is due finish first.
- Those services count nonces locally (`NonceManager` in `ops/src/config.ts`) and re-read the chain
  only after a failed iteration. After any transaction sent from that account by someone else, the
  first of them to send next therefore fails one iteration with "nonce has already been used",
  resets, and the cycle completes about a minute later. Seen four times in this change: on
  2026-12-04 12:07 to 12:09 UTC after the owner's manual transactions (one failed iteration, then
  Tick 1116 and the three keeper transactions); on 2026-12-05 09:28 to 09:29 UTC after the two
  queue transactions on Base (the keeper failed at 09:28:17, Tick 1138 at 09:29:01, the keeper's
  three at 09:29:23 to 09:29:29); on 2026-12-05 11:30 to 11:32 UTC after the owner's bridge
  deposit on Base (nav failed at 11:30:45, Tick 1140 at 11:31:58, the keeper's three at 11:32:08
  to 11:32:18); and on 2026-12-06 09:53 to 09:55 UTC after the Base -> Arbitrum execute (nav
  failed at 09:53:26, Tick 1162 was accepted at 09:54:41 with NAV 51 368.83 USDC, the keeper's
  three followed at 09:55:17 to 09:55:27). The second step's runbook has one more, of 12:32 UTC
  on 2026-12-05. The three Base executes of 13:04 to 13:07 UTC on 2026-12-06 (this step's
  Base -> Ethereum and the second step's hub pair, nonces 5216 to 5218) brought the same once
  more, at the cycle of 13:58 to 14:00 UTC (nav failed at 13:58:16, Tick 1166 was accepted at
  13:59:32); the second step's runbook has the details.

## Execution on 2026-12-06

| Route | Execute transaction | Block, time | Nonce | Gas used | Fee |
|---|---|---|---|---|---|
| Arbitrum -> Base | `0xc12dce4c6d618a631110609ab4ee67a70d4326e5c7921b17b1fd2a676148c6b4` | Arbitrum 530738494, 09:37:32 UTC | 693 | 65 801 | 0.00000144 ETH |
| Base -> Arbitrum | `0xfc1c1ca9e7b9ca9ef9087b63f0df6bf45f8aadc04563cb2ce095bdca21bf8196` | Base 66797620, 09:38:19 UTC | 5199 | 65 801 | 0.00000099 ETH, L1 data fee included |
| Ethereum -> Base | `0xdab57df0929f99f5fa281d91966fc1a4f2298452b04f931d5978cc999708f7b6` | Ethereum 26571329, 13:03:11 UTC | 88 | 65 801 | 0.000114 ETH at a base fee of 1.71 gwei |
| Base -> Ethereum | `0x75469ca1104173186e8d591a7bab4b41084be627a1b565eecb7efa6f0560eb0c` | Base 66859428, 13:04:21 UTC | 5216 | 65 789 | 0.00000109 ETH, L1 data fee included |

Each transaction was read back with `cast`, apart from the sender's own checks: status 1, sender the
governance account, recipient the Timelock; one `Executed` event with the id, target, value 0,
signature, data and ETA of the plan; one `RouteConfigured` event with enabled, 10 bps,
25 000 000 000, 25 000 000 000 and 289 351; `queued(id)` false; the route reads those values on its
unchanged adapter and peer agent. The operation ids were recomputed with `cast` from target, value,
signature, data and ETA. Each Base transaction went out after its return route read the target:
Base -> Arbitrum 15 minutes before the ops cycle due near 09:53 UTC, Base -> Ethereum six minutes
after the cycle of 12:57 to 12:58 UTC had finished.

`configureRoute` leaves the stored bucket level and its timestamp alone: 200 USDC on
Arbitrum -> Base and on Ethereum -> Base, 199 USDC on Base -> Arbitrum and on Base -> Ethereum,
all four stamped 2026-12-02. A transfer adds the refill for the time since that stamp and caps
the sum at the capacity, so the buckets count as full.

From 13:04:21 UTC all four routes carried 25 000 USDC per transfer; the second step's evidence
records that value as each route's state before its own execute. Those executes followed at
13:05:16 to 13:06:59 UTC and raised each route to 100 000 USDC. At 13:08 UTC all eight operation
ids of the two steps read `queued` false, and the account's nonces stood at 90 on Ethereum, 5219
on Base and 695 on Arbitrum: two, three and one above their values at 13:02 UTC, the six
executes of this sitting and nothing else.

Runs of the tool, all times UTC. Arbitrum -> Base: the dry run stopped at `could not coalesce error`
at 09:32:52, 09:34:21 and 09:36:16 and passed at 09:37:13; the run with `--broadcast` stopped at
the same line at 09:37:20 and 09:37:25, with no evidence file and nothing signed, and went through
at 09:37:30. Base -> Arbitrum: the dry run of 09:37:56 and the run with `--broadcast` of 09:38:15
passed at once. Ethereum -> Base: the dry run stopped at the same line at 13:02:48 and passed at
13:02:54; the run with `--broadcast` stopped at 13:03:02, with no evidence file and nothing
signed, and went through at 13:03:07. Base -> Ethereum: the dry run stopped at 13:04:00 and
passed at 13:04:06; the run with `--broadcast` stopped at 13:04:13, again with no evidence file,
and went through at 13:04:18.

The dry run of 09:36:16 ran with a request log (a preload that prints the JSON-RPC errors ethers
receives and changes nothing). The failing request was `eth_getStorageAt` of the hub
agent's implementation slot on Base at block `0x3fb3dd2`; the endpoint answered
`{"code":-32001,"message":"block not found: 0x3fb3dd2"}`. The generator reads the head block and
then the state at that block number. Base produces a block every 0.2 s, and the request that
follows can be answered before that block is known where it lands; that reading of the answer is
an inference, the answer itself is what was read. The generator's read alone passed in 0.8 s at
09:35:33. The failures of 2026-12-05 printed the same line, and what the endpoint answered then
was not read: the burst-limit explanation written down that day is not established.

The dry runs of the 13:00 sitting ran with the same request log, in both steps. All four that
stopped (13:02:48, 13:04:00, 13:04:55, 13:06:23) logged the same request and the same kind of
answer: `eth_getStorageAt` of the hub agent's implementation slot on Base, `block not found` for
blocks `0x3fc2fd6`, `0x3fc313e`, `0x3fc3252` and `0x3fc3409`. In that sitting the first try of
every run stopped, four dry runs and four runs with `--broadcast`, and the second try, five to
seven seconds later, passed every time. The runs with `--broadcast` have no request log, so for
their four stops only the printed line and the missing evidence file are known. Why the second
try passed each time was not established.

## Live state on 2026-12-05 11:20 UTC (read-only)

- All four routes: enabled, on the manifest adapters and peer agents, 10 bps, 100 USDC / 200 USDC /
  2 314 per second.
- Timelock owner on all three chains: the governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`,
  no code on any chain (CFG-1 stays cleared), delay 86 400 s. `DEPLOYER_PRIVATE_KEY` is its key.
- Vault: NAV 51 368 USDC (Tick 1139 of 10:29 UTC).
- Governance gas: 0.0027 ETH on Base (one ops cycle of four transactions cost 0.0000063 ETH at
  10:29 UTC), 0.000100 ETH on Arbitrum (one transaction there costs about 0.0000013 ETH),
  0.0058 ETH on Ethereum.

## Gas funding on 2026-12-05 (read from the chain)

The agent sent none of these three transactions: its authorization does not cover moving funds.
The owner made them: the owner reported the funding, and confirmed the self-transfer when asked.

- Base block 66393622, 11:11:40 UTC: the governance account paid 0.006 ETH into the bridge deposit
  contract `0x4cD00E387622C35bDDB9b4c962C136462338BC31`, transaction
  `0xb1e54fdf0283a9d907e8cd6eb06e674cd2c986a9e4b429b494d404e12642ef23`, account nonce 5108. The call
  names the governance account and the id `0xd2d61b93...fd79`.
- Ethereum block 26563592, 11:11:47 UTC: `0xabb2aCD3BE814a80e502575d6c1Dc5F789e9cd10` paid
  0.005915488 ETH to the governance account with the same id as calldata, transaction
  `0x0e83cfb86122f24a03d719e00189d98bc15e923023ce2a505f0bdf6d76e7b58c`. Before it the account held
  0.0000225 ETH there.
- Ethereum block 26563596, 11:12:35 UTC: the governance account sent 0.004 ETH to itself,
  transaction `0x12ac9908acfe53518fdbbcc684e3633ab239469cb491ac7ce849e56b13e7a036`, account nonce 85,
  21 000 gas. It moved nothing and cost 0.0000332 ETH. Asked on 2026-12-05 whether it was theirs,
  the owner answered: "yes, that was me".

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
- **The generator reads at the head block.** `snapshotLimits` in `scripts/prepare-route-limits.ts`
  takes the latest block and at once reads the state at that block number. On Base that request
  can be answered `block not found` (see "Execution on 2026-12-06"), and the tool then stops with
  one opaque line. Reading a few blocks behind the head, or repeating a read answered -32001,
  would remove the reruns. Not changed while this change was in flight, so that the tools stayed
  the ones that were rehearsed. On 2026-12-06 it stopped 13 of the sender's 25 runs, dry and
  `--broadcast` together, across the two steps; none of those 13 had signed anything.
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
