# Route limits at 100 000 USDC per transfer, the second step: runbook

Change: `crosschain-route-limits-100k-20261205`. It follows `crosschain-route-limits-20261204`
(the first step, 25 000 USDC), whose runbook is `changes/crosschain-route-limits-20261204/runbook.md`.

**State on 2026-12-06 09:45 UTC.** The four operations of this step are queued with ETA
2026-12-06 13:00:00 UTC; none is executed. Of the first step, the Arbitrum pair is executed
(09:37 and 09:38 UTC): Arbitrum -> Base and Base -> Arbitrum carry 25 000 USDC per transfer. Its
Ethereum pair is queued, and those two routes still carry 100 USDC per transfer.

## In short

- Owner decision of 2026-12-05: one cross-chain transfer may carry **100 000 USDC**. It came a few
  hours after the first step's operations were queued. A queued operation cannot be edited (its id
  covers its data), so this is a second step and takes its own 24 hours in each Timelock.
- Every operation: `configureRoute(routeId, true, 10, 100000000000, 100000000000, 1157407)`. Per
  transfer 100 000 USDC; bucket 100 000 USDC refilled over a day (1 157 407 units per second, about
  4 167 USDC per hour); enabled and the 10 bps fee cap stay as they are.
- The vault holds about 51 400 USDC. At that size the route limit no longer bounds a transfer; the
  hub's in-flight cap (`maxInFlightRatio`, 60% of NAV, about 30 800 USDC) does. The owner was told
  so before deciding.
- Order on 2026-12-06: on every route the first step executes first, then this one. The first
  step run after this one would lower the limit back to 25 000 USDC, and the sender refuses that
  order.
- The agent sends the eight transactions of this step under a new one-off owner authorization.

## Authorization

FIX-BRIEF 0.1 forbids an agent to sign or to read a key. The owner lifted it once for the first
step. For this step the owner was asked again, on 2026-12-05, in a dialog with two questions.

- What to do, given that queued operations cannot be changed. Chosen: "25 000, then 100 000": the
  first step runs as planned, and new operations are queued the same day for one transfer of up
  to 100 000 USDC and a 100 000 USDC daily bucket per route. The option said that with a vault of
  51 000 USDC such a limit in fact bounds nothing.
- Who sends the new transactions. Chosen: "send them yourself": one more one-off exception, eight
  new transactions (four to queue the same day, four to execute a day later) signed with
  `DEPLOYER_PRIVATE_KEY` on the ops server after a fork run. Cancelling operations and moving
  funds are not part of it.

`scripts/execute-route-limits.ts` on this branch holds that decision as `AUTHORIZED` and refuses
every other transaction, the first step's included. The first step's transactions are sent with
the same script as it stands on branch `ops/crosschain-route-limits-20261204`.

## Operations

| Route | Operation id | Queue transaction (2026-12-05) | State |
|---|---|---|---|
| Arbitrum -> Base | `0x3a7f6eeb36e84bc0a8e1f1c69b735bc5a4f93e9e1291d0d4ce5ce94a22f4a6a0` | `0x4e8e4ea9f08639efb3ac9c7d9449bcd40fd22651aa4d7b720cc478f5dd3ad71d`, Arbitrum block 530434963, 11:55:42 UTC | queued |
| Ethereum -> Base | `0x034deeea9ee125f3e298c9e8c12d4208f5e0826522e8c07b1770e441896256d9` | `0xeb896dca422c03244ad54e8b7f17e3b0cab5e97ed242d1eada97e3ee9e1819f4`, Ethereum block 26563813, 11:55:59 UTC | queued |
| Base -> Arbitrum | `0xee23d002e57d8cffbcb11a4904c8ebd0d7d92680a8cd40552d5f20f64d46e20e` | `0x8dc339a601767ff3086a43f6bf8e95b64123dccc258e6163511f391845555460`, Base block 66407063, 11:56:28 UTC | queued |
| Base -> Ethereum | `0x4c9fdce4e02f11842fd297c28ac3f42ae109e04d9960d5a3281b677988f7c07d` | `0x465254e7e8fd2809d2bbb1193bfc22cd087b3d7e7d95e257647fa479acbd72ff`, Base block 66407104, 11:56:36 UTC | queued |

| | Value |
|---|---|
| ETA of all four | 1796562000 = 2026-12-06 13:00:00 UTC |
| Execute them no later than | 2026-12-20 13:00:00 UTC (ETA + 14 days, `GRACE_PERIOD`) |
| Plan bundle | `deployments/plans/crosschain-route-limits-2026-12-05T11-46-07-460Z` |
| Evidence | `queue-20261205.json` in this directory |

Route ids, agents and Timelocks are those of the first step's runbook. Each id and the queue and
execute calldata were recomputed with `cast` from target, value, signature, data and ETA before
sending. Each queue transaction was read back with `cast` separately from the sender's own checks:
status 1, sender the governance account, one `Queued` event with the plan's id, target, signature,
data and ETA; `queued(id)` reads true; the route settings did not change.

The operation each one supersedes (first step, 25 000 USDC):

| Route | First-step operation id | Its ETA |
|---|---|---|
| Arbitrum -> Base | `0xb62ad11a8eeeafc80c0982720b71ab0d2b859a369a6cd4dd6ced57d6195f3397` | 2026-12-06 09:30 UTC |
| Ethereum -> Base | `0xb4e3338799d2d13b5815040f4ef2e882768b09a80bba271e90a6a1af984e1e58` | 2026-12-06 13:00 UTC |
| Base -> Arbitrum | `0x203461ced7291b25a09586c37a62a7b31ded07b7b981bfa272796a2caf69f738` | 2026-12-06 09:30 UTC |
| Base -> Ethereum | `0x04ee0f91b6542f36aad8e057dd3f25c2e58e7c1a8337c67f88ad3ece46d00276` | 2026-12-06 09:30 UTC |

## Order on 2026-12-06

| When (UTC) | What | Where it is run |
|---|---|---|
| from 09:30 | first step: Arbitrum -> Base, then Base -> Arbitrum (25 000 USDC) | `/root/audit-core-20261201`, branch `ops/crosschain-route-limits-20261204` |
| from 13:00 | first step: Ethereum -> Base, then Base -> Ethereum (25 000 USDC) | the same |
| after that | this step: Arbitrum -> Base and Ethereum -> Base, then Base -> Arbitrum and Base -> Ethereum (100 000 USDC) | `/root/route-limits-100k-20261205`, branch `ops/crosschain-route-limits-100k-20261205` |

Two rules, both enforced by the sender of this branch:

- **A route's first-step operation runs before its second-step one.** `configureRoute` overwrites
  the limits, so the 25 000 USDC operation run last would leave 25 000 USDC. The execute step
  refuses a route while its Timelock still holds the first-step id above. If the first step cannot
  run, the owner cancels its operations (`Timelock.cancel`, see "Undo"); the agent's authorization
  does not cover that.
- **Spokes before the hub.** A hub route raised before its return route lets capital reach a spoke
  faster than it can come back. The execute step refuses a hub route until its return route reads
  100 000 USDC.

After the last execute: merge both branches (this one contains the first), ship an ops build made
from this registry, and record the transactions here. Not after the first step: an image built
from either registry reads the other step's limits as a critical difference.

## Sending with the authorized tool

`CROSSCHAIN_PROFILE=stand` in every command. Without `--broadcast` the tool signs nothing: it checks,
simulates and prices. Run that first each time. The first step's commands are in its own runbook
and run in its own worktree. This step, in `/root/route-limits-100k-20261205`:

```bash
P=deployments/plans/crosschain-route-limits-2026-12-05T11-46-07-460Z
D=changes/crosschain-route-limits-100k-20261205
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base,mainnet-base
npm run execute:route-limits -- --plan $P --step execute --routes arbitrum-base,mainnet-base --broadcast --out $D/execute-spokes-20261206.json
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum,base-mainnet
npm run execute:route-limits -- --plan $P --step execute --routes base-arbitrum,base-mainnet --broadcast --out $D/execute-hub-20261206.json
```

The spokes and the hub go in separate runs: the hub check reads the return routes at the start of
a run. Read-only state at any time: `npm run prepare:route-limits -- --eta 1796562000 --out <new dir>`
prints `queued`, `executable` and `done` for each operation of this step.

**When a run prints only `could not coalesce error`.** The tool's first read of the chains failed;
it had not started on an operation. A run that has started writes the `--out` file before it
signs, so while that file does not exist nothing was signed or sent, and the same command can be
run again a few seconds later. If the `--out` file exists, do not rerun: read the file and the
chain first.

What is known about that error. On 2026-12-06 it was read once, during the first step's dry run:
`eth_getStorageAt` on Base at the block the tool had just read as the head answered
`{"code":-32001,"message":"block not found: 0x3fb3dd2"}`; the first step's runbook has the times.
Reruns seconds later passed. On 2026-12-05 the queue run of this step passed fifteen minutes
after the last fork run, and the seven attempts before it stopped at the same line and sent
nothing; what the endpoint answered that day was not read. This runbook then put those failures
down to a burst limit by IP on the public endpoints; that explanation is not established. The
ops services on this server send their Base transactions through the same public endpoint, so
fork rehearsals still stay away from their hourly cycle.

## The owner sends instead

Any remaining step can be sent by the owner with Foundry. The blocks hold no comments and split no
variables, so they paste the same into bash and zsh. Never put a raw private key on the command line.

```bash
SIGNER=(--ledger)
BASE_RPC=https://mainnet.base.org
ARB_RPC=https://arb1.arbitrum.io/rpc
ETH_RPC=https://ethereum-rpc.publicnode.com
SIG='configureRoute(bytes32,bool,uint16,uint128,uint128,uint128)'
ETA=1796562000
limits() { cast abi-encode 'f(bytes32,bool,uint16,uint128,uint128,uint128)' "$1" true 10 100000000000 100000000000 1157407; }
tl() { cast send "$2" "$1(address,uint256,string,bytes,uint256)" "$3" 0 "$SIG" "$(limits "$4")" "$ETA" --rpc-url "$5" "${SIGNER[@]}"; }
cast wallet address "${SIGNER[@]}"
```

`SIGNER=(--ledger)` signs with a Ledger; for a Foundry keystore write `SIGNER=(--account governance)`.
The last line must print `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`.

Execute this step, from 2026-12-06 13:00 UTC and only after the first step's four operations
(its runbook has their commands). Spokes, then the hub:

```bash
tl execute 0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948 0x10DaB1A9BB794A53849D295fF08768345888Ddd9 0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0 $ARB_RPC
tl execute 0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab $ETH_RPC
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866 $BASE_RPC
tl execute 0x540cAab5492014084502c1dB6F15644eedCa87ee 0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83 0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51 $BASE_RPC
```

`cast` does not check the order. Before each line make sure the route's first-step operation is
gone: `cast call <timelock> 'queued(bytes32)(bool)' <first-step id> --rpc-url <rpc>` must print
`false`.

## What the monitor shows

- From the queue to the execute: `timelock.base` reads `warn` with four queued operations,
  `timelock.arbitrum` and `timelock.mainnet` with two each. Expected.
- From the first execute until an ops image built from this registry runs: `governance.<chain>`
  reads `crit`. `ops/src/checks/deployment.ts` compares each route's `maxPerTransfer` and
  `capacity` with the registry inside the running image, built with 100 / 200. Between the two
  steps the routes read 25 000, after the second 100 000; the image knows neither.
- The ops keeper and nav services send four transactions an hour from the governance account on
  Base and count nonces locally. After any transaction sent from that account by someone else,
  the first of them to send next fails one iteration with "nonce has already been used" and the
  cycle completes about a minute later (the first step's runbook lists the earlier occurrences).
  Seen after this step's two queue transactions on Base: on 2026-12-05 nav failed its iteration at
  12:32:50 UTC, Tick 1141 was accepted at 12:34:06 and the keeper's three transactions followed at
  12:35:05 to 12:35:12; the monitor then read no critical check, `timelock.base` with four queued
  operations, `timelock.arbitrum` and `timelock.mainnet` with two each. Expect the same once after
  each run of executes on Base.
- With the Tick at 12:34:06 UTC and a cycle about 61 minutes long, the cycles of 2026-12-06 fall
  near 08:52 and 09:53 UTC and, after the delay the 09:30 executes add, near 12:57 UTC. Read the
  operators' log before a Base transaction and let a cycle that is due finish first.

## Live state on 2026-12-05 12:00 UTC (read-only)

- All four routes: enabled, 10 bps, 100 USDC / 200 USDC / 2 314 per second, last used on
  2026-12-02.
- The Base Timelock holds four queued operations, the Arbitrum and Ethereum Timelocks two each:
  one per route and step.
- Timelock owner on all three chains: the governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`,
  no code on any chain, delay 86 400 s.
- Vault: NAV 51 368 USDC (Tick 1140 of 11:31 UTC).
- Governance gas: 0.0027 ETH on Base, 0.000099 ETH on Arbitrum, 0.0057 ETH on Ethereum. Left to
  send: on Base four executes, on Arbitrum and Ethereum two each. An execute cost about
  0.0000013 ETH on Arbitrum and takes about 66 000 gas on Ethereum.

## Fork rehearsal

`fork-rehearsal.json`: forks of Base 66401882, Arbitrum 530431020 and Ethereum 26563729, commit
`c61bed8`, clean tree, impersonated owner, no key, 90 checks, none failed. Re-run with
`CROSSCHAIN_PROFILE=stand npm run rehearse:route-limits -- --after deployments/plans/crosschain-route-limits-2026-12-05T11-16-43-808Z --out <file>`
(anvil on ports 8620-8622). The rehearsal picks its own ETA; every other byte equals the
transactions above.

- The forked Timelocks hold the four first-step operations. Before anything runs, a 100 000 USDC
  `bridgeOut` reverts `LimitExceeded` on every route.
- This step's operations are queued; `execute` before the ETA reverts `Timelock__StillLocked`;
  queueing changes no agent state.
- Past every ETA the first step runs first, spokes then hub, and every route reads 25 000 USDC.
  This step's calls still read queued and executable. Then this step runs, spokes then hub, and
  the generator reads `APPLIED_NOTHING_TO_DO`.
- After: each route carries 100 000 USDC / 100 000 USDC / 1 157 407 with endpoints, fee cap and
  the enabled flag unchanged; every other agent field is unchanged (nonce, transfers, roles,
  strategy, vault, Timelock, implementation, pauses, balances, peers, adapter, v1 routes, bucket
  level); the buckets read full, the routes having last been used on 2026-12-02.
- The vault cannot fund a 100 000 USDC transfer: `pushToAgent` of the missing 97 902 USDC does not
  simulate. On the hub the send is therefore shown twice. With the balance the agent has, it stops
  at `InsufficientIdle`, which lies past both limit checks. With the balance written on the fork,
  it simulates in full on both routes, CCTP burn included. On the spokes the send stops at
  `InsufficientIdle`. One unit more, 100 000.000001 USDC, reverts `LimitExceeded` on all four.
- Gas used: queue 59 929, execute 65 801.
- The draft plan on the forks warns about the owner's gas on Arbitrum. That is the fork's gas
  price (anvil reports the base fee plus a flat 1 gwei). The live plan has no warning.

The two senders were tested together the same way on 2026-12-05 (`--fork-test`: anvil forks, the
owner impersonated, no key), in the order planned for 2026-12-06:

- each sender refuses the other step's bundle as not authorized;
- this step's four operations are queued; an execute before the ETA is refused;
- past every ETA this sender refuses each of the four routes while its first-step operation is
  still queued;
- the first step's sender executes its spokes and its hub, and the routes read 25 000 USDC;
- this sender refuses a hub route before its return route, executes the spokes, then the hub,
  and the routes read 100 000 USDC; a second run skips all four;
- the first step's sender then finds its operations no longer queued, so nothing can lower the
  limits again; the generator reads `APPLIED_NOTHING_TO_DO`.

## Undo

- Before execution: `Timelock.cancel` with the same arguments removes a queued operation. The
  agent's authorization does not cover it; the owner sends `tl cancel <same arguments>` with the
  block above. To give up this step only, cancel its four operations and leave the first step's.
- After execution: the guardian or ADMIN stops a route at once with `ChainAgent.disableRoute(routeId)`.
  Lowering a limit again takes another Timelock operation (edit the registry, regenerate).

## Open points

- **The limit is above the vault.** A route limit caps what one compromised executor key or one
  faulty bridge message can move. At 100 000 USDC per transfer and per day against a vault of
  51 400 USDC that cap is gone; what remains is the hub's in-flight cap of 60% of NAV. Worth
  revisiting when the stand profile is replaced by the production one.
- **Bucket size.** One 100 000 USDC transfer empties a route's bucket; the next full-size transfer
  on that route passes a day later, smaller ones as the bucket refills (about 4 167 USDC per hour).
- **The allocator has its own cap.** The allocator runs on another server (owner, 2026-12-05). Its
  config copy on this server (`/etc/xc-allocator.env`) caps every move at
  `CROSSCHAIN_STAND_MAX_MOVE_USD=100`; the value on the live server was not read. If it is 100
  there too, moves stay at 100 USD whatever the contracts allow.
- **HUB-1 is not live.** The larger the amount in flight, the more an overdue transfer matters, and
  the fix that defers exits while one is overdue is in `main` but not deployed (REPORT.md §5.2).
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
