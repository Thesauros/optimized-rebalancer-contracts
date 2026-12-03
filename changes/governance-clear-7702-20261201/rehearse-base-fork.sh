#!/usr/bin/env bash
# Fork rehearsal for docs/governance-clear-7702.md (CFG-1).
#
# Starts two local anvil forks of Base at the same block:
#   - port 8600: --hardfork prague (the brief's "Prague rules")
#   - port 8601: --network base with anvil's latest OP hardfork (closest to live Base)
# gives an anvil TEST account the live governance designator via anvil_setCode and the live
# governance nonce via anvil_setNonce, then runs the runbook's exact commands with
# SIGNER="--private-key <anvil test key>" in place of the owner's signer flag.
#
# Nothing here touches a real network except read-only calls (fork source, live code/nonce).
# The RPC URL is loaded from .env and never printed or written.
#
# Usage: bash changes/governance-clear-7702-20261201/rehearse-base-fork.sh
# Output: changes/governance-clear-7702-20261201/rehearsal-base-fork.json
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/changes/governance-clear-7702-20261201/rehearsal-base-fork.json"
export PATH="$HOME/.foundry/bin:$PATH"
cd "$ROOT"
set -a; . ./.env; set +a
: "${BASE_RPC_URL:?BASE_RPC_URL missing in .env}"

GOV=0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D
ZERO=0x0000000000000000000000000000000000000000
# anvil default account #1 (public test key, never used on a real network)
TEST=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
TEST_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
EMPTY_CODEHASH=0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470

LIVE_CODE=$(cast code "$GOV" --rpc-url "$BASE_RPC_URL")
LIVE_NONCE=$(cast nonce "$GOV" --rpc-url "$BASE_RPC_URL")
# a few blocks behind head: load-balanced RPCs may not have state for the newest block yet
BLOCK=$(( $(cast block-number --rpc-url "$BASE_RPC_URL") - 10 ))
case "$LIVE_CODE" in 0xef0100*) ;; *) echo "live Base code is not a 7702 designator: $LIVE_CODE" >&2; exit 1;; esac
DESIGNATOR_TARGET=0x${LIVE_CODE:8}

PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

start_anvil() { # port, extra args...
  local port=$1; shift
  anvil --port "$port" --fork-url "$BASE_RPC_URL" --fork-block-number "$BLOCK" --silent "$@" >/dev/null 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 60); do cast chain-id --rpc-url "http://127.0.0.1:$port" >/dev/null 2>&1 && return 0; sleep 1; done
  echo "anvil on $port did not start" >&2; exit 1
}

# Puts the test account into the live governance state: same designator, same nonce, some ETH.
arm() { # rpc
  cast rpc anvil_setCode "$TEST" "$LIVE_CODE" --rpc-url "$1" >/dev/null
  cast rpc anvil_setNonce "$TEST" "$(cast to-hex "$LIVE_NONCE")" --rpc-url "$1" >/dev/null
  cast rpc anvil_setBalance "$TEST" 0xDE0B6B3A7640000 --rpc-url "$1" >/dev/null
}

state() { # rpc -> json
  local code; code=$(cast code "$TEST" --rpc-url "$1")
  # keccak256 of the code (cast codehash needs eth_getProof, which an anvil fork cannot always serve)
  jq -nc --arg code "$code" \
         --arg codehash "$(cast keccak "$code")" \
         --argjson nonce "$(cast nonce "$TEST" --rpc-url "$1")" \
         '{code:$code, codehash:$codehash, nonce:$nonce}'
}

tx_json() { # rpc, hash -> json with the type-4 fields
  local tx rc
  tx=$(cast rpc eth_getTransactionByHash "$2" --rpc-url "$1")
  rc=$(cast rpc eth_getTransactionReceipt "$2" --rpc-url "$1")
  jq -nc --argjson tx "$tx" --argjson rc "$rc" \
    --argjson txNonce "$(cast to-dec "$(jq -r .nonce <<<"$tx")")" \
    --argjson authNonce "$(cast to-dec "$(jq -r '.authorizationList[0].nonce' <<<"$tx")")" \
    --argjson authChainId "$(cast to-dec "$(jq -r '.authorizationList[0].chainId' <<<"$tx")")" '{
    hash: $tx.hash, type: $tx.type, from: $tx.from, to: $tx.to, txNonce: $txNonce,
    authorizationList: [$tx.authorizationList[] | {chainId, address, nonce, yParity}],
    authNonce: $authNonce, authChainId: $authChainId,
    status: $rc.status, gasUsed: $rc.gasUsed}'
}

decode_auth() { # signed RLP -> json
  local f; f=$(cast from-rlp "$1")
  jq -nc --argjson f "$f" --argjson c "$(cast to-dec "$(jq -r '.[0]' <<<"$f")")" --argjson n "$(cast to-dec "$(jq -r '.[2]' <<<"$f")")" \
    '{chainId: $c, address: $f[1], nonce: $n}'
}

# ---- the runbook commands, verbatim except SIGNER ----
SIGNER="--private-key $TEST_KEY"
GOV_UNDER_TEST=$TEST   # the runbook uses $GOV; on the fork the test account plays that role

runbook_primary() { # rpc  (docs/governance-clear-7702.md step 3, primary)
  local RPC=$1
  # shellcheck disable=SC2086
  echo y | cast send "$GOV_UNDER_TEST" --auth "$ZERO" --rpc-url "$RPC" $SIGNER --json | jq -r .transactionHash
}

runbook_two_step() { # rpc  (docs/governance-clear-7702.md step 3, alternative)
  local RPC=$1 AUTH
  # shellcheck disable=SC2086
  AUTH=$(cast wallet sign-auth "$ZERO" --self-broadcast --rpc-url "$RPC" $SIGNER)
  echo "$AUTH" > "$TMP_AUTH"
  # shellcheck disable=SC2086
  echo y | cast send "$GOV_UNDER_TEST" --auth "$AUTH" --rpc-url "$RPC" $SIGNER --json | jq -r .transactionHash
}

TMP_AUTH=$(mktemp)
trap 'cleanup; rm -f "$TMP_AUTH"' EXIT

start_anvil 8600 --hardfork prague
start_anvil 8601 --network base
R1=http://127.0.0.1:8600
R2=http://127.0.0.1:8601

scenarios='[]'
add() { scenarios=$(jq -c --argjson s "$1" '. + [$s]' <<<"$scenarios"); }

# S1 (negative): authorization signed with nonce == current nonce, sent by the same account.
arm "$R1"; before=$(state "$R1")
# shellcheck disable=SC2086
AUTH=$(cast wallet sign-auth "$ZERO" --rpc-url "$R1" $SIGNER)
H=$(echo y | cast send "$TEST" --auth "$AUTH" --rpc-url "$R1" $SIGNER --json | jq -r .transactionHash)
after=$(state "$R1")
add "$(jq -nc --arg n 'S1 negative: sign-auth WITHOUT --self-broadcast (auth nonce = current nonce), self-sent' \
  --argjson b "$before" --argjson a "$after" --argjson auth "$(decode_auth "$AUTH")" --argjson tx "$(tx_json "$R1" "$H")" \
  --arg expect 'tx succeeds but authorization is skipped, designator stays' \
  '{name:$n, node:"8600 prague", expect:$expect, before:$b, signedAuth:$auth, tx:$tx, after:$a,
    pass: ($tx.status=="0x1" and $auth.nonce==$b.nonce and $a.code==$b.code and $a.nonce==($b.nonce+1))}')"

# S2: runbook primary command on Prague rules.
arm "$R1"; before=$(state "$R1")
H=$(runbook_primary "$R1"); after=$(state "$R1")
add "$(jq -nc --arg n 'S2 runbook primary: cast send $GOV --auth 0x0 (cast signs the auth itself)' \
  --argjson b "$before" --argjson a "$after" --argjson tx "$(tx_json "$R1" "$H")" --arg eh "$EMPTY_CODEHASH" \
  --arg expect 'code == 0x, codehash == empty, auth nonce == tx nonce + 1, account nonce +2' \
  '{name:$n, node:"8600 prague", expect:$expect, before:$b, tx:$tx, after:$a,
    pass: ($tx.status=="0x1" and $tx.type=="0x4" and $a.code=="0x" and $a.codehash==$eh
           and $tx.authNonce==($tx.txNonce+1) and $tx.authChainId==8453
           and $a.nonce==($b.nonce+2))}')"

# S3: runbook two-step alternative on Prague rules.
arm "$R1"; before=$(state "$R1")
H=$(runbook_two_step "$R1"); after=$(state "$R1")
add "$(jq -nc --arg n 'S3 runbook alternative: cast wallet sign-auth 0x0 --self-broadcast, then cast send --auth <signed>' \
  --argjson b "$before" --argjson a "$after" --argjson auth "$(decode_auth "$(cat "$TMP_AUTH")")" --argjson tx "$(tx_json "$R1" "$H")" --arg eh "$EMPTY_CODEHASH" \
  --arg expect 'code == 0x; signed auth nonce == nonce before + 1' \
  '{name:$n, node:"8600 prague", expect:$expect, before:$b, signedAuth:$auth, tx:$tx, after:$a,
    pass: ($tx.status=="0x1" and $auth.nonce==($b.nonce+1) and $auth.chainId==8453 and $a.code=="0x" and $a.codehash==$eh and $a.nonce==($b.nonce+2))}')"

# S4 (negative): two-step, but another tx from the same key lands between signing and sending
# (what the ops service would do if it keeps running).
arm "$R1"; before=$(state "$R1")
# shellcheck disable=SC2086
AUTH=$(cast wallet sign-auth "$ZERO" --self-broadcast --rpc-url "$R1" $SIGNER)
# shellcheck disable=SC2086
cast send "$ZERO" --value 0 --rpc-url "$R1" $SIGNER --json >/dev/null   # intervening tx
H=$(echo y | cast send "$TEST" --auth "$AUTH" --rpc-url "$R1" $SIGNER --json | jq -r .transactionHash)
after=$(state "$R1")
add "$(jq -nc --arg n 'S4 negative: two-step with an intervening tx from the same key' \
  --argjson b "$before" --argjson a "$after" --argjson auth "$(decode_auth "$AUTH")" --argjson tx "$(tx_json "$R1" "$H")" \
  --arg expect 'tx succeeds but authorization is stale and skipped, designator stays (silent failure)' \
  '{name:$n, node:"8600 prague", expect:$expect, before:$b, signedAuth:$auth, tx:$tx, after:$a,
    pass: ($tx.status=="0x1" and $auth.nonce==($b.nonce+1) and $tx.txNonce==($b.nonce+1) and $a.code==$b.code)}')"

# S5: runbook primary command under anvil's latest OP (Base) hardfork rules.
arm "$R2"; before=$(state "$R2")
H=$(runbook_primary "$R2"); after=$(state "$R2")
add "$(jq -nc --arg n 'S5 runbook primary on --network base (latest OP hardfork)' \
  --argjson b "$before" --argjson a "$after" --argjson tx "$(tx_json "$R2" "$H")" --arg eh "$EMPTY_CODEHASH" \
  --arg expect 'code == 0x' \
  '{name:$n, node:"8601 base", expect:$expect, before:$b, tx:$tx, after:$a,
    pass: ($tx.status=="0x1" and $a.code=="0x" and $a.codehash==$eh and $a.nonce==($b.nonce+2))}')"

# S6: the read-only check script against the account cleared in S5 (exits non-zero if not clear).
CHECK=$(BASE_RPC_URL=$R2 node --require ts-node/register/transpile-only scripts/check-governance-code.ts \
  --address "$TEST" --chains base --json || true)
add "$(jq -nc --argjson c "$CHECK" '{name:"S6 scripts/check-governance-code.ts on the account cleared in S5", node:"8601 base",
  result:$c, pass: ($c.ok==true)}')"

jq -n \
  --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg cast "$(cast --version | head -1)" \
  --arg anvil "$(anvil --version | head -1)" \
  --argjson block "$BLOCK" \
  --arg gov "$GOV" --arg liveCode "$LIVE_CODE" --arg target "$DESIGNATOR_TARGET" --argjson liveNonce "$LIVE_NONCE" \
  --arg test "$TEST" \
  --argjson n1 "$(cast rpc anvil_nodeInfo --rpc-url "$R1" | jq -c '{hardFork, network}')" \
  --argjson n2 "$(cast rpc anvil_nodeInfo --rpc-url "$R2" | jq -c '{hardFork, network}')" \
  --argjson s "$scenarios" \
  '{change:"governance-clear-7702-20261201", finding:"CFG-1", generatedAt:$date, tools:{cast:$cast, anvil:$anvil},
    fork:{chain:"base", chainId:8453, block:$block, nodes:{"8600":$n1, "8601":$n2}},
    live:{governance:$gov, code:$liveCode, designatorTarget:$target, nonce:$liveNonce},
    testAccount:{address:$test, note:"anvil default account #1; given the live designator and live nonce via anvil_setCode/anvil_setNonce"},
    scenarios:$s, allPass: ([$s[].pass]|all)}' > "$OUT"

jq -c '{allPass, scenarios: [.scenarios[] | {name, pass}]}' "$OUT"
jq -e '.allPass' "$OUT" >/dev/null
