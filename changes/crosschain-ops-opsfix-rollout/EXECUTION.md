# OPS-1 rollout: execution record (2026-12-01)

Executed on the server on the owner's instruction (stand profile).

| Time (UTC) | Step | Result |
|---|---|---|
| ~19:58 | ROLLOUT §7 steps 1-3: image id checked, running image recorded (`sha256:068a7eaf…`), index backed up to `/root/private-state/opsfix-rollout-20261201/transfer-index.pre-opsfix.json` | ok |
| ~19:58 | §7 step 4: OPS-1 preflight on a copy of the backup with the server's RPCs | `OPSFIX PREFLIGHT PASSED` (tick 1053 built, verifyTick(1052) reproduced) |
| ~19:59 | §7 step 5: service preflight with the new image | `PREFLIGHT PASSED (0 warning(s))` |
| 19:59:59 | §7 step 6: `operators` and `monitor` switched to `sha256:1bbeef12…` with `compose.opsfix.yml` | both on the new image |
| 20:00:19 | **`xc-watchdog.service` (cron `0 */2 * * *`) recreated `monitor` from `ops/docker-compose.yml` without the override, i.e. on the old pinned image** | silent rollback of `monitor` only; the old engine could not read the migrated index: three false `transfer.* undelivered` crits and `tick.verify` errors |
| 20:13 | The three pinned `image:` lines in the live `ops/docker-compose.yml` replaced with `sha256:1bbeef12…` (backup: `/root/private-state/opsfix-rollout-20261201/docker-compose.pre-opsfix.yml`); `monitor` recreated with the watchdog's own command | `operators` and `monitor` on the new image |
| 20:15:29 | First Tick by the new engine | Tick 1053 `Accepted` on Base; monitor: `tick.verify` ok (5 re-derived identically), `transfer.strayReceipts` ok, 0 in flight |

## Finding: the watchdog defeats an override-based rollout

`/usr/local/sbin/xc-autofix-watchdog` (source `ops/scripts/autofix-watchdog.py`, `fix()`) recreates
`operators`/`monitor` with `docker compose -f ops/docker-compose.yml … --force-recreate <target>`.
It never sees an override file, so any image switch must be made in `ops/docker-compose.yml` itself,
and any rollback must restore both the compose pin and the index backup (ROLLOUT §8). The
override-based path in ROLLOUT §7 is unsafe on this server while the watchdog is enabled.

## Rollback (updated)

1. `docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand stop operators monitor`
2. Restore the index backup (ROLLOUT §8 step 2).
3. `cp -p /root/private-state/opsfix-rollout-20261201/docker-compose.pre-opsfix.yml ops/docker-compose.yml`
4. `docker compose --env-file ops/.env.server -f ops/docker-compose.yml --profile stand up -d --no-build operators monitor`

## Remaining expected alerts

`governance.<chain>` crit (ChainAgent implementation differs from the manifest) until the C-01
Timelock batch executes (ETA 2026-12-02 21:04 UTC) and the manifests plus ops image are updated
(`changes/crosschain-c01-adapter-replacement/runbook.md`, "After execution").
