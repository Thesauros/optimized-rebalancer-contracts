# OPS-1 rollout: ship the fixed cross-chain NAV engine

Change: `crosschain-ops-opsfix-rollout` (WP2 of `audit/2026-12-01-crosschain/FIX-BRIEF.md`).
Prepared 2026-12-01 on the server host. Nothing was deployed. The running stack, its
compose file, env files and the `ops_ops-data` volume were not modified. The owner
performs the switch below.

## 1. Status

| Item | Result |
|---|---|
| `cd ops && npm test` (branch at `0e40b3f`) | 136 tests: 129 pass, 0 fail, 7 skipped (the 7 compiled-artifact checks skip because `artifacts/` is absent on this host) |
| Image built from a clean checkout | `thesauros/crosschain-ops:0e40b3f61b85160001823370eb03e0780f77b42b` |
| Image offline checks | config check PASS (with `RPC_MAINNET`, see §6 item 4), `ops/test/image-smoke.cjs` PASS, `tsc -p /app/ops/tsconfig.json` PASS |
| Read-only preflight on a copy of the production index | `OPSFIX PREFLIGHT PASSED` (§4) |
| Rollback rehearsal | the previous engine cannot read an index written by the new one (§5); the rollback below restores a backup |

## 2. Images

**New (to deploy)**

| Field | Value |
|---|---|
| Tag | `thesauros/crosschain-ops:0e40b3f61b85160001823370eb03e0780f77b42b` |
| Image ID (OCI index digest) | `sha256:1bbeef124aa130e30dcc25be4779aeb5fa9af8e1c1a76dddcea6920305967702` |
| linux/amd64 manifest | `sha256:744a86bd2cfa87968932040b50888cd0c1e725d8680f51c54a47fe84f7039000` |
| Config | `sha256:daff1338667cb927cc53dd05fa00220745c4402de274ab4f6927768de33cf393` |
| Base | `node:22-slim` resolved to `sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb` (the same base digest as the running image) |
| Size | 736 MB unpacked (`docker images`), 131.8 MB content |
| Runtime | Node 22.23.5, user `node` (uid 1000, the owner of the files in `ops_ops-data`) |
| Exists | only in the local Docker image store of this host (not pushed) |

Built exactly as `docs/crosschain-server.md` → "Upgrading" says, from a detached clean
worktree of `fix/crosschain-ops-opsfix-rollout` at `0e40b3f` (no local changes; the
two env files compose requires were created empty and are excluded by `.dockerignore`):

```bash
export CROSSCHAIN_OPS_IMAGE=thesauros/crosschain-ops:$(git rev-parse HEAD)
docker compose --env-file ops/.env.server -f ops/docker-compose.yml build --pull preflight
```

The temporary worktree was removed. The commits on this branch after `0e40b3f` touch
only `changes/`, which `.dockerignore` excludes, so the image content is the same for
the branch head.

**Running now (rollback target)**

| Field | Value |
|---|---|
| Image ID | `sha256:068a7eaff74f002ca3f7df8d27dba0a80abbf80ea6b94f05f7f3b2a4077e9fb2` |
| Tag | `thesauros/crosschain-ops:eth-83a847dd2c5a83-641addcf1fc4a3fb` |
| Built | 2026-11-29 18:18 UTC from `/root/private-state/eth-spoke-20261129/runtime-releases/83a847dd2c5a83-641addcf1fc4a3fb` |
| Source | all 41 files of `ops/src`, `deploy/`, `deployments/`, `ops/Dockerfile`, `ops/package-lock.json` in that release directory are byte-identical to commit `c998eb1` (the Ethereum activation). That source has none of the OPS-1 fix. |
| Containers | `ops-operators-1`, `ops-monitor-1` (compose project `ops`, profile `stand`, `OPS_LAYOUT=operators`, `CROSSCHAIN_NETWORKS=base,arbitrum,mainnet`) |
| Compose file | `/root/optimized-rebalancer-contracts/ops/docker-compose.yml`. That checkout is on `feat/crosschain-tick-epoch` @ `bdb0c7d` with local edits. The edits pin `preflight`, `operators` and `monitor` to `image: sha256:068a7eaf…`, so `CROSSCHAIN_OPS_IMAGE` has no effect there. |
| State | volume `ops_ops-data` → `/data`; `TRANSFER_INDEX_FILE=/data/transfer-index.json` |

## 3. Brief claims checked

- **"`TransferIndex.load()` migrates the old index file format."** Confirmed against
  `ops/src/snapshot.ts` and the real production index (copy). The production file is in
  the old format: 3 sends and 3 receipts, receipts keyed by transferId with no
  `srcChainId`/`srcAgent`. `load()` re-keys every receipt to `<transferId>@<chain>`.
  What "migrates" means in practice:
  - Receipts older than the reload rewind (`INDEX_REWIND_BLOCKS`, 5000) keep no source
    fields. `receiptMatches` then checks only the destination chain and the amount. All 3
    production receipts are older than that and stay in this legacy form after the
    catch-up (`legacyReceipts=3` in §4). They match their sends, so this is not a
    problem here.
  - `load()` silently starts from an empty index when the fingerprint differs or the file
    does not parse. "No exception" therefore proves nothing. The preflight compares the
    loaded contents with the file instead. The fingerprint matches:
    `0x9f84893b…22c7`, which is Base, Arbitrum and Ethereum agents.
- **"Expected: 135/136."** This does not apply on this host. `artifacts/` is absent, so
  the stale-artifact test skips with the other 6 ABI checks: 129 pass, 7 skip, 0 fail.
  `ops/src/errors.json` was not touched.
- **Release procedure in `docs/crosschain-server.md`.** It does not match how the live
  stack is run (image pinned by ID in a locally edited compose file), and its rollback
  step misses the index format change (§5). The commands in §7 and §8 account for both.

## 4. Preflight evidence (read-only, live chains, copy of the production index)

- Copy: `/var/lib/docker/volumes/ops_ops-data/_data/transfer-index.json` copied at
  2026-12-01 16:34 UTC. Its sha256 was
  `6150787c43f7a5516ec37e98eb147f9fb57909e7c87a1f6ef1d6998402579403`, identical to the
  live file at that moment. The copy was mounted read-only. The index was opened with
  `readOnly=true`, and the copy's hash was unchanged after the run.
- Script: [`preflight-index-copy.ts`](preflight-index-copy.ts). It ran inside the new
  image with `CROSSCHAIN_NETWORKS=base,arbitrum,mainnet` (as in production). It read no
  keys and sent no transactions. Every URL in its output is redacted.
- RPCs: the read RPCs for Base and Arbitrum came from this worktree's `.env`. For
  Ethereum the run used the public `eth-mainnet.public.blastapi.io`, because the
  worktree's Ethereum RPC has no archive state (needed by `verifyTick`). Production RPC
  credentials were not used. Before switching, the owner re-runs the same script with the
  server's own `ops/.env.server` (§7 step 4).
- Full output: [`preflight-output.txt`](preflight-output.txt). Results:

```
PASS 1a fingerprint of the copy equals this release's deployment fingerprint (0x9f84893b…22c7)
PASS 1b load() kept every send {"loaded":3}
PASS 1c load() kept every receipt {"loaded":3}
PASS 1d every receipt re-keyed per (transferId, chain)
PASS 2a unmatchedReceipts(routes) empty right after load []
hub TickAccountant: lastTickId=1049 lastAcceptedTickId=1049
PASS 4 buildSnapshot completed {"seconds":367,"tickId":"1050","refs":{"base":64766778,"arbitrum":529208543,"mainnet":26536549},
       "positions":1,"inFlight":[],"totals":{"navBid":"1004827","navOffer":"1004827","inFlight":"0","overdueInFlight":"0",...},"unhealthy":[]}
PASS 2b unmatchedReceipts(routes) empty after catching up to the heads []
index after catch-up: sent=3 received=3 deliveries=3 legacyReceipts=3
PASS 3 findPhantomReceipts() empty []
PASS 5 verifyTick(1049) reproduced []
PASS copy unchanged by the run (read-only index)
OPSFIX PREFLIGHT PASSED
```

Two earlier attempts stopped before `verifyTick`. Both were RPC problems, not engine
results: the worktree's Ethereum endpoint refused archive reads (403), and a second public
endpoint rate-limited the log scan (429). Checks 1–2a had passed in both. `buildSnapshot`
had also passed in the first attempt. Nothing else was changed between attempts.

## 5. Rollback hazard (proven)

When the new engine saves the index, it writes receipts as `<transferId>@<chain>`. The
previous engine (`c998eb1`) loads such keys as-is. Its `consistentCut` then looks up
`sent.get("<id>@<chain>")` and throws. Every `buildSnapshot` and `verifyTick` would fail,
so Ticks would stop.

[`rollback-hazard-check.ts`](rollback-hazard-check.ts) was run offline inside the
**running** image `sha256:068a7eaf…`. Output is in
[`rollback-check-output.txt`](rollback-check-output.txt):

```
old image on the production copy (old format)      -> OLD ENGINE OK: consistentCut accepted this file
old image on the same state saved by the new engine -> OLD ENGINE FAILS: consistentCut threw:
  receipt 0x548f…38d3@arbitrum on arbitrum has no BridgeOut in the index
```

So the documented rollback ("set the previous image and `up -d`") is not enough after the
new engine has run. Rollback must also restore the index backup taken before the switch
(§8). With that backup, the old engine re-scans forward from the backup's scan marks,
rewound by 5000 blocks. That replay is idempotent. Deleting the file instead would force
a full cold re-scan, which the README warns can stop Ticks.

The previous monitor would also misread the new format: every send would look
undelivered. For that reason `operators` and `monitor` must always switch together, in
both directions.

## 6. Notes for the owner

1. `indexer` (`ops-indexer-1`) has been exited (143) for 2 months. The commands below
   name `operators monitor` explicitly, so `indexer` stays stopped. Whether to start it
   is a separate decision.
2. In the live compose file, `exec` and `indexer` still use
   `thesauros/crosschain-ops:local` (`c8106a450baf`, 4 weeks old), not the running
   image. Do not use `exec` from that file for post-switch checks. §7 uses
   `/health`, `/status` and `cast`.
3. Docker writes `.env.server` values verbatim. The file has no quoted values, so
   `docker run --env-file ops/.env.server` in step 4 passes the same values compose does.
4. Doc drift, not fixed here (out of WP2 scope):
   - The documented offline smoke check passes only `RPC_BASE` and `RPC_ARBITRUM`. It
     fails on this release with `no RPC for mainnet`, because the mainnet manifest ships
     in the image. Add `-e RPC_MAINNET=http://127.0.0.1:1`.
   - The rollback paragraph omits the index restore (§5).
   - The doc says the base image digest is pinned, but `ops/Dockerfile` uses the
     `node:22-slim` tag. It resolved to the same digest as the running image.

## 7. Deploy (owner)

Run on the server as root. This keeps the live checkout's working tree untouched: the
override and scripts are read from this branch through git, because that checkout shares
the same repository.

```bash
cd /root/optimized-rebalancer-contracts
BR=fix/crosschain-ops-opsfix-rollout        # or the commit hash of this note
NEW=thesauros/crosschain-ops:0e40b3f61b85160001823370eb03e0780f77b42b
OLD=sha256:068a7eaff74f002ca3f7df8d27dba0a80abbf80ea6b94f05f7f3b2a4077e9fb2   # = thesauros/crosschain-ops:eth-83a847dd2c5a83-641addcf1fc4a3fb
R=/root/private-state/opsfix-rollout-20261201
install -d -m 700 $R
git show $BR:changes/crosschain-ops-opsfix-rollout/compose.opsfix.yml      > $R/compose.opsfix.yml
git show $BR:changes/crosschain-ops-opsfix-rollout/preflight-index-copy.ts > $R/preflight-index-copy.ts

# 1. the image is the one recorded here
docker image inspect $NEW --format '{{.Id}}'
#    expect sha256:1bbeef124aa130e30dcc25be4779aeb5fa9af8e1c1a76dddcea6920305967702

# 2. record what runs now (both must print the OLD id)
docker inspect ops-operators-1 ops-monitor-1 --format '{{.Name}} {{.Image}}'

# 3. back up the transfer index (old format; required for rollback, §5)
cp -p /var/lib/docker/volumes/ops_ops-data/_data/transfer-index.json $R/transfer-index.pre-opsfix.json
sha256sum $R/transfer-index.pre-opsfix.json

# 4. OPS-1 preflight on the backup with the server's own RPCs (read-only; must end OPSFIX PREFLIGHT PASSED)
cp -p $R/transfer-index.pre-opsfix.json $R/transfer-index.preflight-copy.json
docker run --rm --env-file ops/.env.server \
  -v $R/transfer-index.preflight-copy.json:/preflight/transfer-index.json:ro \
  -v $R/preflight-index-copy.ts:/app/ops/opsfix-preflight.ts:ro \
  $NEW opsfix-preflight.ts /preflight/transfer-index.json

# 5. the standard service preflight with the new image (must end PREFLIGHT PASSED)
docker compose --env-file ops/.env.server -f ops/docker-compose.yml -f $R/compose.opsfix.yml \
  --profile tools run --rm preflight

# 6. switch operators and monitor together (volume and env files unchanged)
docker compose --env-file ops/.env.server -f ops/docker-compose.yml -f $R/compose.opsfix.yml \
  --profile stand up -d --no-build operators monitor
docker inspect ops-operators-1 ops-monitor-1 --format '{{.Name}} {{.Image}}'   # both: the NEW id
docker compose -f ops/docker-compose.yml ps                                    # healthy within ~10 min

# 7. after the switch
for p in 8081 8082 8083 8084; do curl -s localhost:$p/health; echo; done
curl -s localhost:8084/status | jq '.. | objects | select(.id? == "transfer.strayReceipts")'   # severity "ok"
docker compose -f ops/docker-compose.yml logs --since 30m operators | grep -iE 'error|stray|phantom|ignoring'
# a new Tick must be accepted within NAV_INTERVAL_SECONDS (3600 s); last accepted at prep time: 1049
cast call 0xB45819B6844708915c5d7936A847186A6a078b27 'lastAcceptedTickId()(uint64)' --rpc-url <base read RPC>
```

Keep `$R/compose.opsfix.yml` in place. Any later `up` on this stack must keep passing it
with `-f`. Otherwise compose recreates the containers on the old pinned image, which is a
silent rollback without the index restore (§5). An alternative is to replace the three
`sha256:068a7eaf…` lines in the live compose file with `$NEW`. That edits a file another
workflow owns, so the choice is the owner's.

## 8. Rollback (owner)

```bash
cd /root/optimized-rebalancer-contracts
R=/root/private-state/opsfix-rollout-20261201
OLD=sha256:068a7eaff74f002ca3f7df8d27dba0a80abbf80ea6b94f05f7f3b2a4077e9fb2

# 1. stop the new engine (both services: they read the same index)
docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand stop operators monitor

# 2. restore the old-format index taken in deploy step 3 (the old engine cannot read the new format)
cp -p /var/lib/docker/volumes/ops_ops-data/_data/transfer-index.json $R/transfer-index.post-opsfix.json
install -o 1000 -g 1000 -m 644 $R/transfer-index.pre-opsfix.json /var/lib/docker/volumes/ops_ops-data/_data/transfer-index.json

# 3. start the previous image: the live compose file without the override pins $OLD
docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand up -d --no-build operators monitor
docker inspect ops-operators-1 ops-monitor-1 --format '{{.Name}} {{.Image}}'   # both: the OLD id
docker compose -f ops/docker-compose.yml ps
```

The previous image stays on the host: it is tagged
`thesauros/crosschain-ops:eth-83a847dd2c5a83-641addcf1fc4a3fb`, so it is not dangling.
Do not prune it until the new engine has run cleanly. After a rollback the OPS-1 exposure
returns: one forged `BridgeIn` (C-01) can again stop Ticks.
