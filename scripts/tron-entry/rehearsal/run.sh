#!/usr/bin/env bash
# Fork rehearsal of the Base side of a TRON entry stage.
#
#   BASE_RPC_URL=<a Base node> scripts/tron-entry/rehearsal/run.sh
#
# Starts an anvil fork of Base and runs the real phase 2 script against it:
# dry runs without and with a key, which must send nothing; a sending run; and
# a second sending run, which must find nothing left to send. It then checks that the same vault is
# refused when it is recorded as a production hub, and hands the connector the
# script deployed to base-flow.ts, which drives it against the fork's copy of
# the live vault and of deBridge.
#
# The vault is the hub vault recorded in deployments/base/crosschain.json,
# unless TRON_ENTRY_VAULT names another. There is no TRON in a rehearsal: the
# gateway is a made-up address, and what it would send is delivered by acting
# as deBridge's gate, which only a fork allows.
#
# Nothing here touches a live network. Every transaction goes to the local
# fork, signed by a key made for this run or sent from an impersonated account,
# and the stage record goes to a temporary folder. The deployer keys of .env
# are shadowed with empty values and BASE_RPC_URL is pointed at the fork before
# Hardhat is started, so no script below can reach the node it was forked from.
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$PATH:$HOME/.foundry/bin"
# hardhat-foundry rejects the context remappings newer forge prints (same as `npm run test:deploy`)
export FOUNDRY_AUTO_DETECT_REMAPPINGS=false

FORK_URL="${BASE_RPC_URL:?set BASE_RPC_URL to the Base node to fork}"
PORT="${REHEARSAL_PORT:-8555}"
LOCAL="http://127.0.0.1:$PORT"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tron-entry-rehearsal.XXXXXX")"
HUB_RECORD=deployments/base/crosschain.json

fail() { echo "REHEARSAL FAILED: $*" >&2; exit 1; }
new_key() { cast wallet new --json | node -e 'process.stdin.on("data",d=>console.log(((j=>j.data??j)(JSON.parse(d)))[0].private_key))'; }
nonce() { cast nonce --rpc-url "$LOCAL" "$1"; }

# a node already listening here would be driven instead of the fork started below
if cast block-number --rpc-url "$LOCAL" >/dev/null 2>&1; then
  fail "something already answers on $LOCAL; stop it or set REHEARSAL_PORT"
fi
anvil --fork-url "$FORK_URL" --chain-id 8453 --port "$PORT" --retries 20 --fork-retry-backoff 1000 --silent >"$WORK/anvil.log" 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do cast block-number --rpc-url "$LOCAL" >/dev/null 2>&1 && break; sleep 1; done
echo "Base forked at block $(cast block-number --rpc-url "$LOCAL") on $LOCAL"

# from here on nothing can reach the forked node or a real key
export BASE_RPC_URL="$LOCAL" LOCAL_BASE_RPC="$LOCAL"
export DEPLOYER_PRIVATE_KEY= TRON_DEPLOYER_PRIVATE_KEY=
unset TRON_ENTRY_BROADCAST TRON_ENTRY_BASE_OWNER

# fresh keys per run: well-known anvil keys have history (and nonces) on the forked chain
export REHEARSAL_DEPLOYER_KEY="$(new_key)"
DEPLOYER="$(cast wallet address --private-key "$REHEARSAL_DEPLOYER_KEY")"
cast rpc --rpc-url "$LOCAL" anvil_setBalance "$DEPLOYER" 0xDE0B6B3A7640000 >/dev/null

export CROSSCHAIN_MANIFEST_DIR="$WORK/deployments"
mkdir -p "$CROSSCHAIN_MANIFEST_DIR/base"
if [ -f "$HUB_RECORD" ]; then cp "$HUB_RECORD" "$CROSSCHAIN_MANIFEST_DIR/base/crosschain.json"; fi
if [ -z "${TRON_ENTRY_VAULT:-}" ]; then
  [ -f "$HUB_RECORD" ] || fail "no hub deployment is recorded: name the vault with TRON_ENTRY_VAULT"
  TRON_ENTRY_VAULT="$(node -e 'console.log(require("./'"$HUB_RECORD"'").contracts.EpochVault)')"
fi
export TRON_ENTRY_VAULT
export TRON_ENTRY_STAGE=rehearsal
export TRON_ENTRY_BASE_KEEPER="$(cast wallet address --private-key "$(new_key)")"
export TRON_ENTRY_GATEWAY="$(cast wallet address --private-key "$(new_key)")"
export TRON_ENTRY_MIN_DEPOSIT="${TRON_ENTRY_MIN_DEPOSIT:-5000000}"
export TRON_ENTRY_DEPOSIT_CAP="${TRON_ENTRY_DEPOSIT_CAP:-1000000000}"
RECORD="$CROSSCHAIN_MANIFEST_DIR/tron-entry/$TRON_ENTRY_STAGE.json"

phase2() { npx hardhat run "$@" scripts/tron-entry/02-deploy-base.ts --network baseLocal; }

echo; echo "== phase 2, dry run without any key"
REHEARSAL_DEPLOYER_KEY= TRON_ENTRY_BASE_DEPLOYER="$DEPLOYER" phase2
echo; echo "== phase 2, dry run with the key"
phase2 --no-compile
[ ! -e "$RECORD" ] || fail "a dry run wrote a stage record"
[ "$(nonce "$DEPLOYER")" = 0 ] || fail "a dry run sent a transaction"

echo; echo "== phase 2, sending to the fork"
TRON_ENTRY_BROADCAST=yes phase2 --no-compile
[ -f "$RECORD" ] || fail "the sending run wrote no stage record"
SENT="$(nonce "$DEPLOYER")"
[ "$SENT" = 3 ] || fail "expected a deployment and two calls, the deployer sent $SENT transactions"

echo; echo "== phase 2 again: nothing may be left to send"
TRON_ENTRY_BROADCAST=yes phase2 --no-compile
[ "$(nonce "$DEPLOYER")" = "$SENT" ] || fail "the second run sent transactions"

echo; echo "== the same vault, recorded as a production hub, must be refused"
mkdir -p "$WORK/production/base"
node -e '
  const fs = require("fs");
  const hub = fs.existsSync(process.argv[1]) ? JSON.parse(fs.readFileSync(process.argv[1], "utf8")) : { contracts: {} };
  hub.profile = "production";
  hub.contracts.EpochVault = process.argv[3];
  fs.writeFileSync(process.argv[2], JSON.stringify(hub, null, 2));
' "$HUB_RECORD" "$WORK/production/base/crosschain.json" "$TRON_ENTRY_VAULT"
if CROSSCHAIN_MANIFEST_DIR="$WORK/production" TRON_ENTRY_STAGE=refused TRON_ENTRY_BROADCAST=yes phase2 --no-compile >"$WORK/production.log" 2>&1; then
  fail "phase 2 accepted the vault of a production hub"
fi
grep -q "separate stage" "$WORK/production.log" || { cat "$WORK/production.log" >&2; fail "phase 2 failed on a production hub for another reason"; }
[ ! -e "$WORK/production/tron-entry" ] || fail "the refused run wrote a stage record"
[ "$(nonce "$DEPLOYER")" = "$SENT" ] || fail "the refused run sent transactions"
echo "  refused, nothing sent"

echo; echo "== the flows of the deployed connector, on the fork"
node --require ts-node/register/transpile-only scripts/tron-entry/rehearsal/base-flow.ts

echo; echo "REHEARSAL PASSED. Stage record and logs: $WORK"
