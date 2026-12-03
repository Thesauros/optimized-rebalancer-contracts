# Runbook: clear the governance key's EIP-7702 delegation (CFG-1)

Owner-executed. The agent that wrote this holds no keys and sent nothing. Every command below was
run on a Base fork against a test account carrying the same delegation designator
(evidence: `changes/governance-clear-7702-20261201/rehearsal-base-fork.json`).

Finding: [REPORT.md §5.5 CFG-1](../audit/2026-12-01-crosschain/REPORT.md), fix brief WP1.

## In short

- The governance EOA `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D` is delegated through EIP-7702 to
  MetaMask `EIP7702StatelessDeleGator` `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` on **Base** and
  **Arbitrum**. On **Ethereum** it has no code. Nothing to do there.
- One type-4 transaction per delegated chain, sent by the EOA to itself, with an authorization to
  `address(0)`, clears the code. Command: `cast send $GOV --auth 0x0000000000000000000000000000000000000000`.
- Nonce nuance: the sender's nonce is bumped before the authorization list is processed, so a
  self-sent authorization must carry `nonce + 1`. Foundry 1.10.1 `cast send --auth <address>` does this
  on its own (proven on the fork). A wrong nonce does **not** revert: the transaction succeeds and the
  delegation silently stays. Always run the check afterwards.
- After clearing: this key is never used in a browser wallet or dApp again and is never re-delegated.

## Live state on 2026-12-01 (before execution)

Read with `scripts/check-governance-code.ts` and `cast` (evidence: `changes/governance-clear-7702-20261201/live-state-before.json`).

| Chain | chainId | `cast code <EOA>` | Designator target | EOA nonce | Action |
|---|---|---|---|---|---|
| Base | 8453 | `0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b` | `0x63c0…e32b` | 4712 | **clear** |
| Arbitrum | 42161 | `0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b` | `0x63c0…e32b` | 671 | **clear** |
| Ethereum | 1 | `0x` | none | 66 | nothing to send |

Designator target `0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B` on all three chains:
`eip712Domain()` name `EIP7702StatelessDeleGator`, version `1`; `delegationManager()` =
`0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3`; `entryPoint()` = `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
(ERC-4337 EntryPoint v0.7).

The EOA sends roughly 8 transactions per day on Base (nonce 4644 → 4712 over the last 7 days), so
something keeps signing with this key. See precondition 2.

## How it works

EIP-7702 processes each authorization `(chainId, address, nonce)` signed by the account before the
transaction runs. If the signature is valid, `chainId` is 0 or the current chain, and `nonce` equals the
account's nonce **at that moment**, the account code becomes `0xef0100 || address`, or empty when
`address` is zero, and the account nonce is incremented once more. An invalid authorization is
skipped without reverting the transaction.

When the EOA sends the transaction itself, its nonce is incremented for the transaction first. So the
authorization needs `tx nonce + 1`. Fork proof:

| Scenario | Auth nonce | Result |
|---|---|---|
| S1 `cast wallet sign-auth 0x0` (no flag), then self-send | = current | tx status 1, **designator stays** |
| S2 `cast send $GOV --auth 0x0…0` (runbook primary) | tx nonce + 1 (cast fills it) | code `0x`, nonce +2 |
| S3 `cast wallet sign-auth 0x0 --self-broadcast`, then `cast send --auth <signed>` | current + 1 | code `0x`, nonce +2 |
| S4 like S3, but another tx from the key lands in between | stale | tx status 1, **designator stays** |
| S5 S2 under anvil `--network base` (latest OP hardfork) | tx nonce + 1 | code `0x` |
| S6 `scripts/check-governance-code.ts` on the S5 account | — | `ok: true` |

`cast` signs the authorization for the RPC's chain id (8453 on Base), never the wildcard chain id 0.
Do not pass `--chain 0` or `--force` to `cast wallet sign-auth`: a chain-0 authorization is valid on
every chain.

## Preconditions

1. **Foundry 1.10.1** (`cast --version`). The `+1` nonce handling was verified only on this version.
   On any other version, re-run the rehearsal (below) first.
2. **Nothing else signs with this key during the step.** Stop every process that sends from the
   governance key (e.g. an ops service using it as `NAV_UPDATER_PRIVATE_KEY`, if that is the case)
   until the check passes. With the primary command a racing transaction makes ours fail with
   "nonce too low", which is safe: re-run. With the two-step alternative a racing transaction makes the
   authorization silently stale (S4).
3. **Gas:** a few cents of ETH on Base and Arbitrum (live balances 0.0127 ETH and 0.0020 ETH; fork gas
   used 36 800).
4. **Signer.** Pick one and keep it in `SIGNER`. Never put a raw private key on the command line.
   - Hardware wallet holding this key (preferred): `SIGNER="--ledger --mnemonic-derivation-path m/44'/60'/0'/0/0"`
     (adjust the path), or `SIGNER="--trezor ..."`.
   - Foundry encrypted keystore: `SIGNER="--account governance"`, created with
     `cast wallet import governance --interactive` on a trusted machine.
   - Hardware-wallet support for EIP-7702 authorizations was **not** tested by the agent (no device).
     Check it first with the harmless test below.

## Steps

Run in a shell with Foundry 1.10.1 on `PATH`. Use your own RPC or the public ones.

```bash
export GOV=0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D
export ZERO=0x0000000000000000000000000000000000000000
export SIGNER='--ledger'            # or: --account governance   (see precondition 4)
export BASE_RPC=https://mainnet.base.org
export ARB_RPC=https://arb1.arbitrum.io/rpc
```

### 1. Check the signer (sends nothing)

```bash
cast wallet address $SIGNER                      # must print 0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D
# Can this signer sign a 7702 authorization? Signs for local dev chain 31337, nonce 0: useless on any real chain.
cast wallet sign-auth $ZERO --chain 31337 --nonce 0 $SIGNER
```

If the address differs, stop. If `sign-auth` reports an unsupported operation, stop: see "If the
signer cannot sign authorizations".

### 2. Preflight per chain (read-only)

```bash
for RPC in $BASE_RPC $ARB_RPC; do
  echo "chainId $(cast chain-id --rpc-url $RPC)  code $(cast code $GOV --rpc-url $RPC)  nonce $(cast nonce $GOV --rpc-url $RPC)"
done
```

Expected: chain ids 8453 and 42161, code `0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b` on both.
If a chain already shows `0x`, skip it.

### 3. Clear the delegation on Base, verify, then Arbitrum

```bash
cast send $GOV --auth $ZERO --rpc-url $BASE_RPC $SIGNER
cast code $GOV --rpc-url $BASE_RPC               # must print 0x
```

`cast` asks "This command will send a signed EIP-7702 authorization ... Continue anyway? [y/N]": answer
`y`. The authorization it signs delegates to `address(0)`; anyone who broadcasts it can only clear the code
(and bump the nonce).
A hardware wallet should ask for two signatures (not observed by the agent): the authorization
(address zero, chain 8453, nonce = current + 1) and the transaction (type 4, to = the EOA itself,
value 0). Confirm only these. Note the transaction hash.

If `cast code` still shows `0xef0100…`, the authorization was skipped (wrong nonce, see S1/S4): run the
preflight and the same `cast send` again. A second clear is harmless.

Then the same for Arbitrum:

```bash
cast send $GOV --auth $ZERO --gas-limit 300000 --rpc-url $ARB_RPC $SIGNER
cast code $GOV --rpc-url $ARB_RPC                # must print 0x
```

On Arbitrum `cast send` without `--gas-limit` fails with `intrinsic gas too low`: the node's estimate
omits the authorization cost. The executed clear used 37 186 gas (`0x9142`) with a 300 000 limit.

Do not send anything on Ethereum: the code is already empty.

**Alternative (two steps, only with every other sender stopped):**

```bash
AUTH=$(cast wallet sign-auth $ZERO --self-broadcast --rpc-url $BASE_RPC $SIGNER)   # nonce = current + 1
cast send $GOV --auth $AUTH --rpc-url $BASE_RPC $SIGNER
```

### 4. Final check (read-only) and record

```bash
node --require ts-node/register/transpile-only scripts/check-governance-code.ts
```

Expected: `OK` for arbitrum, base and mainnet and `all chains: code == 0x` (exit code 0). The script reads
`deployments/*/crosschain.json` for the chain list and `BASE_RPC_URL`, `ARBITRUM_RPC_URL`,
`ETHEREUM_RPC_URL` from `.env`, with public fallbacks. `--json` prints machine-readable output.

Without Node, the same check with `cast`:

```bash
for RPC in https://mainnet.base.org https://arb1.arbitrum.io/rpc https://ethereum-rpc.publicnode.com; do
  echo "chainId $(cast chain-id --rpc-url $RPC) code $(cast code 0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D --rpc-url $RPC)"
done
```

Record the result in `changes/governance-clear-7702-20261201/execution.json`:

```json
{
  "base":     { "txHash": "0x…", "block": 0, "codeAfter": "0x" },
  "arbitrum": { "txHash": "0x…", "block": 0, "codeAfter": "0x" },
  "mainnet":  { "txHash": null, "codeAfter": "0x", "note": "no code on 2026-12-01, nothing sent" },
  "check": "<output of check-governance-code.ts --json>"
}
```

## If the signer cannot sign authorizations

Stop and decide. The options, none tested by the agent:

- Import the key into a Foundry keystore on a trusted offline-capable machine and use `--account`.
  This exposes the key material to that machine.
- A wallet UI that offers "switch back to a regular account" (MetaMask smart account settings).
  Acceptable only after its transaction is reproduced on a fork first: same chain, same nonce,
  the authorization must target `address(0)`, and `cast code` on the fork must return `0x`. This is the
  last time the key may be opened in a browser wallet.

## Operating rule after clearing

- This key is **never** used in a browser wallet, a dApp, or any "smart account" / "upgrade account"
  flow again. It signs only through `cast` (or the governance scripts) for the governance steps until
  it is retired (phase 6, out of scope here).
- It is **never re-delegated**, not to the same DeleGator, not to anything else. Delegations signed off-chain
  for the DeleGator (DelegationManager `0xdb9B…7dB3`) remain valid signatures unless disabled; they can only
  be redeemed while the EOA has DeleGator code. Re-delegating to the same DeleGator would revive every
  such delegation that was not disabled.
- Never sign an EIP-7702 authorization with chain id 0 with this key.
- After each signing session, re-run `scripts/check-governance-code.ts`. Any `0xef0100…` is an incident.

## Rehearsal

```bash
bash changes/governance-clear-7702-20261201/rehearse-base-fork.sh
```

Starts two anvil forks of Base on ports 8600 (`--hardfork prague`) and 8601 (`--network base`), gives
anvil test account #1 the live designator and the live nonce via `anvil_setCode` / `anvil_setNonce`,
runs the commands of step 3 with `SIGNER="--private-key <anvil test key>"`, asserts `code == 0x`, and
writes `changes/governance-clear-7702-20261201/rehearsal-base-fork.json`. Reads `BASE_RPC_URL` from
`.env` and never prints it.

Base runs OP Stack hardforks; anvil 1.10.1 refuses `--network base --hardfork prague`, so the Prague
node runs Base state under Ethereum Prague rules and the second node runs anvil's latest OP hardfork.
EIP-7702 behaves the same on both.

## Not covered

- Whether the owner's hardware wallet and Foundry 1.10.1 can sign an authorization together (step 1 checks it).
- Signer count, Safe rotation, CFG-2/5/8/13 (out of scope of WP1).
- The DeleGator runtime code hash differs per chain (`live-state-before.json`); the EIP-712 domain,
  DelegationManager and EntryPoint match. Not investigated further; irrelevant to clearing.
