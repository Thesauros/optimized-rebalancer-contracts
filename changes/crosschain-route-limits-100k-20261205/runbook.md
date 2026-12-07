# Route limits at 100 000 USDC per transfer, the second step: runbook

Change: `crosschain-route-limits-100k-20261205`. It follows `crosschain-route-limits-20261204`
(the first step, 25 000 USDC), whose runbook is `changes/crosschain-route-limits-20261204/runbook.md`.

**State on 2026-12-07 08:20 UTC: closed.** This change is executed, and the first step before
it. Since 2026-12-06 13:06:59 UTC every route of the stand carries **100 000 USDC** per transfer,
with a 100 000 USDC bucket refilled over a day. No Timelock holds an operation of either step.
The sixteen transactions of the owner's two authorizations are all sent, and neither sender has
anything left to send. Both branches are in `main` (pull requests 45 and 46). Since 2026-12-07
07:30 UTC the monitor runs the image built from this registry and reads no critical check
(see "Monitor switched on 2026-12-07"); `operators` stays on the previous image, by design. The
allocator's own cap is left as it is, on the owner's word.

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
| Arbitrum -> Base | `0x3a7f6eeb36e84bc0a8e1f1c69b735bc5a4f93e9e1291d0d4ce5ce94a22f4a6a0` | `0x4e8e4ea9f08639efb3ac9c7d9449bcd40fd22651aa4d7b720cc478f5dd3ad71d`, Arbitrum block 530434963, 11:55:42 UTC | executed 2026-12-06 13:05:16 UTC |
| Ethereum -> Base | `0x034deeea9ee125f3e298c9e8c12d4208f5e0826522e8c07b1770e441896256d9` | `0xeb896dca422c03244ad54e8b7f17e3b0cab5e97ed242d1eada97e3ee9e1819f4`, Ethereum block 26563813, 11:55:59 UTC | executed 2026-12-06 13:05:35 UTC |
| Base -> Arbitrum | `0xee23d002e57d8cffbcb11a4904c8ebd0d7d92680a8cd40552d5f20f64d46e20e` | `0x8dc339a601767ff3086a43f6bf8e95b64123dccc258e6163511f391845555460`, Base block 66407063, 11:56:28 UTC | executed 2026-12-06 13:06:51 UTC |
| Base -> Ethereum | `0x4c9fdce4e02f11842fd297c28ac3f42ae109e04d9960d5a3281b677988f7c07d` | `0x465254e7e8fd2809d2bbb1193bfc22cd087b3d7e7d95e257647fa479acbd72ff`, Base block 66407104, 11:56:36 UTC | executed 2026-12-06 13:06:59 UTC |

| | Value |
|---|---|
| ETA of all four | 1796562000 = 2026-12-06 13:00:00 UTC |
| Execute them no later than | 2026-12-20 13:00:00 UTC (ETA + 14 days, `GRACE_PERIOD`) |
| Plan bundle | `deployments/plans/crosschain-route-limits-2026-12-05T11-46-07-460Z` |
| Evidence, queue | `queue-20261205.json` in this directory |
| Evidence, execute | `execute-spokes-20261206.json`, `execute-hub-20261206.json` in this directory |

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

Done in that order on 2026-12-06: the first step's Ethereum pair at 13:03:11 and 13:04:21 UTC,
then this step's spokes at 13:05:16 and 13:05:35 and its hub pair at 13:06:51 and 13:06:59 (see
"Execution on 2026-12-06"). No ops build was shipped between the steps: an image built from
either registry reads the other step's limits as a critical difference.

## What was left, and how it ended

After the last execute nothing was left to send, and three things waited for the owner. The
owner answered all three on 2026-12-07.

1. **Merge into `main`: done by the owner.** Pull request 45 brought in the first step's branch
   and pull request 46 this one; `main` stood at `8f64593` on 2026-12-07 07:29 UTC. `main` now
   carries the registry the live routes have.
2. **Ops image: the monitor is switched.** The three `governance.<chain>` checks stayed critical
   from the first execute (2026-12-06 09:38 UTC) until the monitor ran an image built from this
   registry. That image was built and checked on 2026-12-06 without touching the running stack
   (see "Ops image built on 2026-12-06") and put in use for `monitor` on 2026-12-07 at 07:30 UTC
   (see "Monitor switched on 2026-12-07").
3. **The allocator's own cap: not to be done.** The owner's answer on 2026-12-07. Nothing on the
   allocator's server was read or changed (see "Open points").

## Ops image built on 2026-12-06

"Running" in this section is the image both containers ran on 2026-12-06. Since 2026-12-07
07:30 UTC `ops-monitor-1` runs the new one, and `ops-operators-1` still the other.

| | Running | New |
|---|---|---|
| Tag | `thesauros/crosschain-ops:c278d98f1a05e30243c6ef21a6938626816f3631` | `thesauros/crosschain-ops:e0779c2eb28fdeba62320662256eca19c1bbb86c` |
| Image id | `sha256:ad99d574f4aacd4846f006e82ea6a3cc1ed380120334470d5e477ce42c07717b` | `sha256:dbd3712bc76e42f01b7595bcc6360cd36b341d1038e23f814f3ff03e372c4052` |
| Built | 2026-12-02 21:17 UTC | 2026-12-06 13:19 UTC, from a clean temporary checkout of `e0779c2`, removed afterwards |
| Where on 2026-12-06 | containers `ops-operators-1` and `ops-monitor-1`, created 2026-12-02 21:17:52 UTC | the local image store of this server only; no container used it |

Built as `docs/crosschain-server.md`, "Upgrading", says
(`export CROSSCHAIN_OPS_IMAGE=thesauros/crosschain-ops:$(git rev-parse HEAD)`, then
`docker compose --env-file ops/.env.server -f ops/docker-compose.yml build --pull preflight`,
with the two env files compose requires created empty). Commits after `e0779c2` that touch only
`changes/` leave the image content the same: `.dockerignore` admits `ops/`, the two registry
files and the `crosschain.json` manifests.

What differs from the running image, read from the two images themselves:

- `node:22-slim` resolved to `sha256:be979e55...debd6eb`, the digest recorded for the build of
  2026-12-01, and the six base layers are the same in both images; Node is 22.23.5 in both.
  `package.json`, `package-lock.json` and the installed lock file have the
  same hashes, and the 27 296 files under `node_modules` and `vendor` hash the same. The layer
  ids of the dependency layers differ all the same: the build cache supplied them from the
  build of 2026-12-01, the running image has those of 2026-11-29.
- Outside the dependencies both images hold 45 files, and eight differ:
  `deploy/crosschain/registry.ts` (the stand route limits) and the SOL-3 change that is already
  in `main`: `ops/src/native.ts` (an interface signature), one line of `ops/src/snapshot.ts`
  (the native spokes' `positionsAt` call) and five files under `ops/src/solana/`. The stand runs
  with `CROSSCHAIN_NETWORKS=base,arbitrum,mainnet` and no variable whose name starts with
  `SOLANA` or `NATIVE`. User, working directory, entrypoint and environment of the image are the
  same.
- The transfer index code is untouched. `changes/crosschain-ops-opsfix-rollout/ROLLOUT.md` says
  `operators` and `monitor` must always switch together; its reason was the index format, which
  changed between the two images of that rollout and does not change between these two.

Checks of the new image, none of which reads a key or touches the running stack:

- Offline (`--network none`), as the CI workflow `crosschain-ops.yml` runs them: the config check
  (`src/check-config.ts`: base hub, arbitrum and mainnet spokes, profile stand), the image smoke
  test (`IMAGE SMOKE PASSED`), `tsc -p /app/ops/tsconfig.json` (exit 0) and the ops regressions:
  144 tests, 136 pass, 0 fail, 8 skipped (seven need the compiled artifacts and one needs anvil;
  neither is in the image).
- One monitor pass beside the live monitor, 13:21:30 to 13:23:51 UTC, exit 0
  (`ops-image-proof-20261206.json` has every check of both): `src/monitor.ts --once` in a
  throwaway container outside the compose project, with the server's `ops/.env.server`, the two
  Telegram variables blanked so that nothing was sent, the live monitor's pacing,
  `MONITOR_VERIFY_PER_PASS=1`, a copy of the transfer index and of the monitor's event cache as
  `/data`, no `.env.keys`, no published port. Result: the same 69 check ids as the live monitor;
  65 ok and 4 warnings against the live 62 ok, 4 warnings and 3 critical. The severity differs
  for exactly three checks, `governance.base`, `governance.arbitrum` and `governance.mainnet`,
  which read ok ("78 / 41 / 49 deployment checks pass"). Of the other 66, 62 carry the same
  message word for word; the three `rpc.*` checks differ by a head block, and `tick.verify` says
  one Tick re-derived with 49 pending where the live monitor has all 50, because the pass was
  told to verify one. The four `route.*` checks read "route enabled, bucket 100%".

The service preflight (`--profile tools run --rm preflight`) was not run: it loads `.env.keys`.
It belongs to a switch of `operators`, not of `monitor`.

The switch, as it was written down on 2026-12-06 for the owner's go-ahead and as it was run on
2026-12-07. Only the monitor reads the route limits, and its environment
has no keys (`env_file: [.env.server]`), so switching `monitor` alone clears the three checks and
leaves the signing services as they are. From `/root/optimized-rebalancer-contracts`, whose
working tree is otherwise not to be touched:

```bash
OLD=sha256:ad99d574f4aacd4846f006e82ea6a3cc1ed380120334470d5e477ce42c07717b
NEW=sha256:dbd3712bc76e42f01b7595bcc6360cd36b341d1038e23f814f3ff03e372c4052
R=/root/private-state/route-limits-ops-image-20261206
install -d -m 700 $R
cp -p ops/docker-compose.yml $R/docker-compose.pre-route-limits.yml
docker image inspect thesauros/crosschain-ops:e0779c2eb28fdeba62320662256eca19c1bbb86c --format '{{.Id}}'
sed -i "/^  monitor:/,/^  indexer:/ s#image: $OLD#image: $NEW#" ops/docker-compose.yml
diff $R/docker-compose.pre-route-limits.yml ops/docker-compose.yml
docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand up -d --no-deps --no-build --pull never --force-recreate monitor
docker inspect ops-operators-1 ops-monitor-1 --format '{{.Name}} {{.Image}} {{.Created}}'
```

The `inspect` line must print the `NEW` id, and `diff` exactly one changed line, the `image:` of
the `monitor` service. The pin has to be in that file: the watchdog recreates containers from it
and sees no override (`EXECUTION.md` of the earlier rollout). Afterwards `ops-operators-1` must
show its old image and creation time, and `curl -s localhost:8084/status` no critical check
once the first pass is done; a new monitor re-derives its 50 Ticks five per pass, so
`tick.verify` reports pending Ticks for the first passes. Do it away from the watchdog's runs
on the even hours: until its first pass ends a new monitor answers `/health` with 503 and lists
no check, and the watchdog recreates a monitor in that state. A new monitor process starts with
no memory of earlier alerts, so Telegram gets its four warnings once and no "resolved" message
for the three governance checks. To go back,
copy `$R/docker-compose.pre-route-limits.yml` over the compose file and run the same `up` line.
For `operators` too, as on 2026-12-02: change the `preflight` and `operators` pins as well, run
the service preflight first, and recreate `operators` between two hourly cycles.

## Monitor switched on 2026-12-07

**The go-ahead.** The owner was told on 2026-12-06 that the switch waits for their word (10:02
UTC, after the last execute, and after the image was proven). On 2026-12-07 the agent listed the
three open items once more, and the owner answered them by number: not to do the third, the
second is merged, and under the first the Telegram alerts of that morning, pasted: the three
governance checks every 30 minutes and the watchdog's two messages every two hours. The agent
read that as the go-ahead for the first item and switched the monitor, and nothing else.

**Read just before, 07:29 to 07:30 UTC.** `main` (`8f64593`) contains `e0779c2`, the commit the
image was built from, and no path the image is built from differs between the two. The image id
read as recorded above. The live compose file was byte for byte the one read on 2026-12-06
(sha256 `0fbcb38d...2436`), its three pins on the old id. The monitor's pass of 07:27:56 read 62
ok, 4 warnings, 3 critical. The hourly cycle was over (Tick 1183 accepted at 07:14:57, the
keeper's three by 07:15:20), and the watchdog's next run was half an hour away.

| Time (UTC) | Step | Result |
|---|---|---|
| 07:30:06 | the compose file copied to `/root/private-state/route-limits-ops-image-20261206/docker-compose.pre-route-limits.yml`, the monitor's status saved beside it | copy has the sha256 above |
| 07:30:06 | the `sed` line of the block above | `diff`: one line, line 78, the `image:` of `monitor`; `docker compose ... config --quiet` exit 0 |
| 07:30:13 | the `up ... --force-recreate monitor` line | `ops-monitor-1` recreated at 07:30:14 on `sha256:dbd3712b...` |
| 07:34:39 | first pass of the new monitor | 69 checks: 65 ok, 4 warnings, none critical; `governance.base`, `governance.arbitrum` and `governance.mainnet` ok (78, 41 and 49 deployment checks pass); `tick.verify`: 5 Ticks re-derived identically, 45 pending; `/health` 200 |
| 07:35:16 | Docker's health probe | healthy; the probes of 07:32:16, 07:33:16 and 07:34:16 had failed while the first pass ran |
| 07:56:09 | a later pass | 65 ok, 4 warnings; 25 Ticks re-derived identically, 25 pending |
| 08:00:05 | the watchdog's run | `phase: healthy`, no issue, no action, exit 0: its first clean run since the executes |
| 08:12:17 | a later pass | 65 ok, 4 warnings; 40 Ticks re-derived identically, 10 pending |
| 08:15:48 | the operators' hourly cycle, the first after the switch | Tick 1184 accepted (NAV 51 369.40 USDC), the keeper's three at 08:16:04 to 08:16:14, no failed iteration |

**Not touched.** `ops-operators-1` keeps image `sha256:ad99d574...`, its creation time of
2026-12-02 21:17:52 UTC and its healthy state, and logged nothing but its routine lines after
the switch. The `preflight` and `operators` pins, the volume and the env files are as they were.
No key was read.

**The pins are mixed on purpose.** `monitor` runs the image of this registry, `preflight` and
`operators` the one of `c278d98`. Only the monitor compares route limits with the registry, and
the two images differ in nothing else that this stand runs (see the comparison above). The next
full ops rollout brings them together; until then this is not a fault to correct.

**Telegram.** A monitor process starts with no memory of earlier alerts. On its first pass it
sends each check that is not ok once: the four warnings (the three stand-mode notes and
`gas.deployer.arbitrum`). It sends no "resolved" for the three governance checks. The repeats
every 30 minutes stop because no check is critical, and the watchdog is silent when its run is
clean. The new monitor logged no failed send.

**To go back.** From `/root/optimized-rebalancer-contracts`; the three governance checks then
read critical again:

```bash
cp -p /root/private-state/route-limits-ops-image-20261206/docker-compose.pre-route-limits.yml ops/docker-compose.yml
docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand up -d --no-deps --no-build --pull never --force-recreate monitor
```

## Sending with the authorized tool

All four executes are done; this section is the record of what was run, not something to run
again.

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
prints `queued`, `executable` and `done` for each operation of this step. Run on 2026-12-06 at
13:14:46 UTC, after the last execute, it read `APPLIED_NOTHING_TO_DO`: no blockers, no warnings,
and each of the four operations `queued` false, `executable` false, `done` true.

**When a run prints only `could not coalesce error`.** The tool's first read of the chains failed;
it had not started on an operation. A run that has started writes the `--out` file before it
signs, so while that file does not exist nothing was signed or sent, and the same command can be
run again a few seconds later. If the `--out` file exists, do not rerun: read the file and the
chain first.

What is known about that error. On 2026-12-06 it was read first during the first step's dry run
of 09:36 UTC: `eth_getStorageAt` on Base at the block the tool had just read as the head answered
`{"code":-32001,"message":"block not found: 0x3fb3dd2"}`. In the sitting of 13:00 UTC the four
dry runs that stopped logged the same request and the same kind of answer, and the first try of
every run stopped while the second, five to seven seconds later, passed (the first step's
runbook has the times and the blocks; "Execution on 2026-12-06" below has this step's runs).
On 2026-12-05 the queue run of this step passed fifteen minutes
after the last fork run, and the seven attempts before it stopped at the same line and sent
nothing; what the endpoint answered that day was not read. This runbook then put those failures
down to a burst limit by IP on the public endpoints; that explanation is not established. The
ops services on this server send their Base transactions through the same public endpoint, so
fork rehearsals still stay away from their hourly cycle.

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

Since 2026-12-07 07:34 UTC, on the image built from this registry: 69 checks, none critical,
four warnings (the three stand-mode notes and `gas.deployer.arbitrum`). The points below are the
record of what it showed before that, from the queue transactions to the switch, on the image
with the old registry.

- From the queue to the execute: `timelock.base` reads `warn` with four queued operations,
  `timelock.arbitrum` and `timelock.mainnet` with two each. Expected.
- From the first execute until an ops image built from this registry runs: `governance.<chain>`
  reads `crit`. `ops/src/checks/deployment.ts` compares each route's `maxPerTransfer` and
  `capacity` with the registry inside the running image, built with 100 / 200. Between the two
  steps the routes read 25 000, after the second 100 000; the image knows neither.
- State after the last execute, pass of 13:09:39 UTC on 2026-12-06: 69 checks, 62 ok, 4 warnings
  (the three stand-mode notes and `gas.deployer.arbitrum`, 0.0000963 ETH), 3 critical:
  `governance.base` ("route base->arbitrum; route base->mainnet"), `governance.arbitrum` ("route
  arbitrum->base") and `governance.mainnet` ("route mainnet->base"). The three `timelock.*`
  warnings are gone: nothing is queued. While a check is critical the monitor's `/health` answers
  503 and Docker marks `ops-monitor-1` unhealthy; `ops-operators-1` stays healthy. Both containers
  kept their creation time of 2026-12-02 21:17:52 UTC.
- What reaches Telegram until the image is replaced: the monitor repeats each critical check
  every 30 minutes (`MONITOR_REPEAT_MINUTES`), and the watchdog (`xc-watchdog.service`, every two
  hours on the hour) sends two messages per run, "a failure was found, recovery started" and
  "automatic recovery did not fix it, attempts 0". The watchdog restarts nothing for these
  checks: its runs of 10:00 and 12:00 UTC listed `governance.base` and `governance.arbitrum`
  without a restart target, took no action and ended `unresolved` with exit status 1; the run of
  14:00 UTC did the same with all three. After it both containers still had their creation time
  of 2026-12-02 21:17:52 UTC. The first step's runbook has how that was read from the script.
- The monitor logged one failed Telegram send at 13:04:08 UTC (`fetch failed`), the only one in
  24 hours. It marks an alert as sent whether or not the send worked (`ops/src/monitor.ts` sets
  `lastAlert` after the call; `telegram()` in `ops/src/util.ts` logs the error and returns), so
  that one message is lost. Which one is not logged; a critical check repeats 30 minutes later.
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
- The cycle before the 13:00 sitting was over in time: Tick 1165 was accepted at 12:57:26 UTC
  (NAV 51 368.91 USDC) and the keeper's three followed at 12:58:00 to 12:58:10. The three Base
  executes of the sitting went out at 13:04:21, 13:06:51 and 13:06:59 UTC (nonces 5216 to 5218),
  about 50 minutes before the next cycle. That cycle ran as the earlier ones after an outside
  transaction: nav built the snapshot of Tick 1166 at 13:58:15 UTC and failed that iteration at
  13:58:16 with "nonce has already been used"; it built the snapshot again at 13:59:27, and
  Tick 1166 was accepted at 13:59:32 (NAV 51 368.94 USDC, four positions, nothing in flight); the
  keeper's three followed at 13:59:55 to 14:00:06. The account's nonce on Base then read 5223,
  the four transactions of the cycle above 5219. Apart from these lines the operators logged
  only their routine "no tick due" between 13:08 and 14:00 UTC.

## Execution on 2026-12-06

| Route | Execute transaction | Block, time | Nonce | Gas used | Fee |
|---|---|---|---|---|---|
| Arbitrum -> Base | `0xd910d9b50ad4f575c469ddabb1251e9349f08b1388bb5dcd5d5442a17aa2c43b` | Arbitrum 530788190, 13:05:16 UTC | 694 | 65 801 | 0.00000141 ETH |
| Ethereum -> Base | `0x3222702949a782bcfa40f7754fb4816437f87c388bc750bf584c4fd91c15c29c` | Ethereum 26571340, 13:05:35 UTC | 89 | 65 801 | 0.000101 ETH at a base fee of 1.42 gwei |
| Base -> Arbitrum | `0x7484c2259ecaefb6c727166f0013a98f5789092f9752713917cbf76c6ebcb731` | Base 66860180, 13:06:51 UTC | 5217 | 65 801 | 0.00000103 ETH, L1 data fee included |
| Base -> Ethereum | `0x41e7d60ef708fb7b18ed4e7d5edf97d4f565da1513b23e0942ff7162d8aed515` | Base 66860219, 13:06:59 UTC | 5218 | 65 789 | 0.00000102 ETH, L1 data fee included |

The first step's Ethereum pair ran just before, in its own worktree: Ethereum -> Base at 13:03:11
and Base -> Ethereum at 13:04:21 UTC (its runbook has the transactions). This step's evidence
records 25 000 USDC as each route's state before its own execute, so on every route the first
step had run first.

Each transaction was read back with `cast`, apart from the sender's own checks: status 1, sender the
governance account, recipient the Timelock; one `Executed` event with the id, target, value 0,
signature, data and ETA of the plan; one `RouteConfigured` event with enabled, 10 bps,
100 000 000 000, 100 000 000 000 and 1 157 407; `queued(id)` false; the route reads those values on
its unchanged adapter and peer agent. The operation ids were recomputed with `cast` from target,
value, signature, data and ETA. The hub pair went out in one run, after both return routes read
100 000 USDC.

`configureRoute` leaves the stored bucket level and its timestamp alone: 200 USDC on
Arbitrum -> Base and on Ethereum -> Base, 199 USDC on Base -> Arbitrum and on Base -> Ethereum,
all four stamped 2026-12-02. A transfer adds the refill for the time since that stamp and caps
the sum at the capacity, so the buckets count as full, 100 000 USDC.

Runs of the tool, all times UTC. Spokes: the dry run stopped at `could not coalesce error` at
13:04:55 and passed at 13:05:02; the run with `--broadcast` stopped at the same line at 13:05:09,
with no evidence file and nothing signed, and went through at 13:05:14. Hub: the dry run stopped
at 13:06:23 and passed at 13:06:29; the run with `--broadcast` stopped at 13:06:43, again with no
evidence file, and went through at 13:06:48. Both dry runs that stopped logged
`block not found` from Base for the block just read as the head (`0x3fc3252`, `0x3fc3409`).

## Live state on 2026-12-06 13:10 UTC (read-only)

- All four routes: enabled, on their adapters and peer agents, 10 bps, 100 000 USDC per transfer,
  a 100 000 USDC bucket, 1 157 407 units per second (read with `cast` at 13:08:36 UTC, and by the
  generator at 13:14:46 UTC as `APPLIED_NOTHING_TO_DO`).
- No Timelock holds an operation of either step: the eight ids read `queued` false at 13:08:10 UTC.
- Governance account: nonce 90 on Ethereum, 5219 on Base, 695 on Arbitrum; two, three and one
  above the values of 13:02 UTC, the six executes of the sitting and nothing else. Gas left:
  0.00553 ETH on Ethereum, 0.00258 ETH on Base, 0.0000963 ETH on Arbitrum.
- Vault: NAV 51 368.91 USDC (Tick 1165 of 12:57:26 UTC).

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

- Before execution (no longer applies, every operation is executed): `Timelock.cancel` with the
  same arguments removes a queued operation. The agent's authorization does not cover it; the
  owner sends `tl cancel <same arguments>` with the block above. To give up this step only,
  cancel its four operations and leave the first step's.
- After execution, which is the state now: the guardian or ADMIN stops a route at once with
  `ChainAgent.disableRoute(routeId)`. Lowering a limit again takes another Timelock operation
  (edit the registry, regenerate) and its own 24 hours.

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
  there too, moves stay at 100 USD whatever the contracts allow. Put to the owner as an open
  item on 2026-12-06 and 2026-12-07; the answer of 2026-12-07 was not to do it, so it is left as
  it is. On 2026-12-07 06:52 UTC the four routes still carried their bucket stamps of
  2026-12-02: no transfer had used them since the limits were raised.
- **HUB-1 is not live.** The larger the amount in flight, the more an overdue transfer matters, and
  the fix that defers exits while one is overdue is in `main` but not deployed (REPORT.md §5.2).
- **The generator reads at the head block.** `snapshotLimits` in `scripts/prepare-route-limits.ts`
  takes the latest block and at once reads the state at that block number; on Base that request
  can be answered `block not found`, and the tool stops with one opaque line. On 2026-12-06 that
  stopped 13 of the sender's 25 runs across the two steps and one of the two read-only runs after
  them; none had signed anything. Reading a few blocks behind the head, or repeating a read
  answered -32001, would remove the reruns. Not changed while the change was in flight, so that
  the tools stayed the ones that were rehearsed; worth a small follow-up change.
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
