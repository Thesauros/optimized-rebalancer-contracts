# Executor role for the allocator on the Ethereum spoke: runbook

Change: `crosschain-allocator-executor-mainnet-20261207`.

**State on 2026-12-07 13:59 UTC: done.** Both transactions were sent and mined at 13:56 and
13:57 UTC (see "Execution on 2026-12-07"). The allocator holds `EXECUTOR_ROLE` on the ChainAgent
and the Strategy of all three chains. The two transactions of the owner's authorization are
sent; the tool has nothing left to send.

## In short

- Owner request of 2026-12-07: `EXECUTOR_ROLE` for the allocator account
  `0x9B77753b62d179e35C670E6179F577f4399D82FE` on the Ethereum mainnet ChainAgent and Strategy.
- `grantRole` is `onlyRole(ADMIN_ROLE)` (`contracts/access/AccessManager.sol`), and `ADMIN_ROLE` on
  both contracts is held by the governance account `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`.
  No Timelock is involved: two direct transactions, in force as soon as they are mined.
- The same account got the same role on Arbitrum on 2026-11-12 by two transactions of the
  governance account with this very calldata.
- The agent sends the two transactions under a one-off owner authorization (next section).

## Authorization

FIX-BRIEF 0.1 forbids an agent to sign or to read a key. On 2026-12-07 the owner wrote that what
is left is to give `EXECUTOR_ROLE` to the allocator on Ethereum mainnet, and named the account
and the two contracts. The agent asked who sends the two transactions and offered three ways: the
agent with `DEPLOYER_PRIVATE_KEY` as a one-off exception, the owner from a wallet, the owner from
a terminal. The owner chose "send them yourself". The option read: exactly two
`grantRole(EXECUTOR_ROLE, 0x9B77753b62d179e35C670E6179F577f4399D82FE)` transactions on Ethereum,
signed with `DEPLOYER_PRIVATE_KEY` on this server, after a run on a copy of the network and with
a read of the chain afterwards.

`scripts/grant-allocator-executor.ts` holds that decision as `AUTHORIZED` (signer, chain id, the
two targets, the role id, the account) and refuses every other transaction. The exception does
not cover `revokeRole`, another role, another account, another contract or another chain.

## Operations

Both transactions carry the same calldata, `grantRole(EXECUTOR_ROLE, allocator)`:

```
0x2f2ff15dd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e630000000000000000000000009b77753b62d179e35c670e6179f577f4399d82fe
```

| | Value |
|---|---|
| Chain | Ethereum mainnet, chain id 1 |
| Sender | the governance account `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D` |
| First target | ChainAgent `0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4` |
| Second target | Strategy `0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b` |
| Role | `EXECUTOR_ROLE` = keccak256("EXECUTOR_ROLE") = `0xd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e63` |
| Account | the allocator `0x9B77753b62d179e35C670E6179F577f4399D82FE` |

Both targets are the `ChainAgent` and `Strategy` of `deployments/mainnet/crosschain.json`.

What the role opens, read from the contracts:

- ChainAgent: `allocate`, `deallocate`, `deallocateShares`, `bridgeOut` and, on the hub only,
  `returnToVault`. The executor chooses amounts and a route id; the strategy, the routes, their
  peer agents and their limits are set by the Timelock. From the Ethereum spoke the one route
  leads to the Base hub and carries 100 000 USDC per transfer since 2026-12-06.
- Strategy (a `Rebalancer`): `rebalance` between the providers on its list, and
  `setEntryProvider`, which accepts only a provider on that list.

## Execution on 2026-12-07

| Target | Transaction | Block, time | Nonce | Gas used | Fee |
|---|---|---|---|---|---|
| ChainAgent | `0x9dbd39d83b0eae3bd178f8f472ed69bb52dea25cfabf129bac236303ffa1b1e0` | 26578779, 13:56:35 UTC | 90 | 54 214 | 0.0000146 ETH at a base fee of 0.22 gwei |
| Strategy | `0xe7a7882ac065c07ce4c5e4c994c08538638026d0510139cf8097c93ce326951b` | 26578782, 13:57:11 UTC | 91 | 54 302 | 0.0000145 ETH |

Evidence: `grant-mainnet-20261207.json` (mode broadcast, runner commit `9b2b0c5`, clean tree, the
same script hash as in the fork test). The dry run of 13:56:16 UTC passed every check; the run
with `--broadcast` started at 13:56:26 and ended at 13:57:40 UTC, each transaction with three
confirmations.

Each transaction was read back with `cast`, apart from the tool's own checks: status 1, sender
the governance account, recipient the target, input the calldata above; exactly one log, from
the target, `RoleGranted` with the role, the allocator and the governance account as sender.
Read at 13:58 UTC:

- the allocator holds `EXECUTOR_ROLE` on both contracts;
- the other roles are as before: `ADMIN_ROLE` with the governance account and with neither the
  allocator nor the Timelock; `EXECUTOR_ROLE` still with the governance account too;
  `GUARDIAN_ROLE` with the governance account on the agent and not with the allocator;
- the governance account's nonce on Ethereum is 92 and its balance fell by the two fees,
  29 100 264 527 260 wei, to 0.0055008 ETH; the allocator's nonce is still 0;
- `ChainAgent.deallocate(0)` and `Strategy.rebalance([], [], [])` simulated from the allocator
  revert `InvalidInput` and `InvalidCount`, where they reverted `Unauthorized` before.

The monitor's pass of 13:58:27 UTC, the first after both grants (it shows the account's new
balance), read 69 checks, none critical, the same four warnings as before; `governance.mainnet`
reads "49 deployment checks pass".

The ops relayer shares the governance account and counts nonces locally. If it sends on
Ethereum, its first iteration there may fail once with "nonce has already been used" and
complete on the next, as the keeper and nav do on Base after an outside transaction (the
route-limit runbooks list those occurrences). Nothing was in flight when the grants were sent.

## Read before sending (2026-12-07, 10:40 and 13:52 UTC)

- `EXECUTOR_ROLE()` reads the id above on the agent and the strategy of all three chains.
- Ethereum: on both contracts the governance account holds `ADMIN_ROLE` and `EXECUTOR_ROLE`; the
  Timelock holds no `ADMIN_ROLE`; the allocator holds neither role.
- Base (`0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83`, `0x4cBb4042F79e150F99D3Da4d666e10fdB0711F33`)
  and Arbitrum (`0x10DaB1A9BB794A53849D295fF08768345888Ddd9`,
  `0xD211BfFAB29e60c17a2B406B3FAf3d0E29282B71`): the allocator holds `EXECUTOR_ROLE` on the agent
  and on the strategy.
- The Arbitrum precedent: transactions
  `0xf976db75fee45ef22014cdccbe82fc5885b12970bf82c7fd6e192d92c47fba2e` (ChainAgent, block
  523563987, 2026-11-12 12:31:44 UTC) and
  `0xbcd062481a75004c68e3d1716cc650e55b5dc0ae5a2f0c021ff21266408535b8` (Strategy, block
  523563997), both from the governance account, input equal to the calldata above, one
  `RoleGranted` event each, about 55 000 gas. The Base grants were not looked up.
- The allocator on Ethereum is an account without code, nonce 0, with 0.0056 ETH for gas.
- Both transactions simulate from the governance account (gas estimates 55 012 and 55 100) and
  revert `Unauthorized` when simulated from the allocator itself.
- The governance account on Ethereum: nonce 90, 0.0055 ETH; base fee 0.21 gwei.

The monitor is not affected. `ops/src/checks/deployment.ts` checks that the designated
identities hold their roles and that the deployer holds none it should not; it does not list
other holders. Base and Arbitrum carry this second executor and their governance checks pass.

## Sending with the authorized tool

Both grants are done; this section is the record of what was run. Run again, the tool skips
both targets.

```bash
D=changes/crosschain-allocator-executor-mainnet-20261207
npm run grant:allocator-executor
npm run grant:allocator-executor -- --broadcast --out $D/grant-mainnet-20261207.json
```

Without `--broadcast` the tool signs nothing: it checks, simulates and prices, and its RPC
allowlist holds no send method. Run that first. With `--broadcast` it sends the ChainAgent
transaction, waits for three confirmations and checks the result, then does the same for the
Strategy. It stops at the first failure and never resends; a target on which the account already
holds the role is skipped, so a second run sends nothing. The header of the script lists every
check. It needs the read RPCs of the three chains (`BASE_RPC_URL`, `ARBITRUM_RPC_URL`,
`ETHEREUM_RPC_URL`): the Base and Arbitrum ones only to read that the account is the executor
there.

If a run prints only `could not coalesce error`, see the route-limit runbook
(`changes/crosschain-route-limits-100k-20261205/runbook.md`): while the `--out` file does not
exist nothing was signed, and the same command can be run again.

## The owner sends instead

Not needed any more: kept as the record of the alternative that was offered. Sent now, the two
lines would be mined and change nothing, since `grantRole` does nothing for a role already held.

```bash
SIGNER=(--ledger)
ETH_RPC=https://ethereum-rpc.publicnode.com
ROLE=0xd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e63
ALLOCATOR=0x9B77753b62d179e35C670E6179F577f4399D82FE
cast wallet address "${SIGNER[@]}"
cast send 0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4 'grantRole(bytes32,address)' $ROLE $ALLOCATOR --rpc-url $ETH_RPC "${SIGNER[@]}"
cast send 0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b 'grantRole(bytes32,address)' $ROLE $ALLOCATOR --rpc-url $ETH_RPC "${SIGNER[@]}"
```

`cast wallet address` must print `0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D`. Never put a raw
private key on the command line.

## Fork test (2026-12-07 13:53 UTC)

`fork-test-20261207.json` is the tool's evidence of its run on forks: anvil forks of Base
67306269, Arbitrum 531123582 and Ethereum 26578765, `--fork-test --broadcast`, the governance
account impersonated, no key read. The tree was not committed yet, so the file records a dirty
tree; the script's hash is in it.

- Before: on both Ethereum contracts the allocator holds no role; `grantRole` simulated from the
  allocator, from the Timelock and from a third address reverts `Unauthorized`.
- The dry run on the forks passes every check and sends nothing.
- The run with `--broadcast`: both grants mined (54 214 and 54 302 gas, nonces 90 and 91), one
  `RoleGranted` event each with the role, the account and the governance account as sender.
- After: the allocator holds `EXECUTOR_ROLE` on both; every other role read is as before
  (`ADMIN_ROLE` of the governance account, the allocator and the Timelock; `EXECUTOR_ROLE` and
  `GUARDIAN_ROLE` of the governance account; `GUARDIAN_ROLE` of the allocator).
- The executor-only calls simulated from the allocator, `ChainAgent.deallocate(0)` and
  `Strategy.rebalance([], [], [])`, revert `Unauthorized` before and `InvalidInput` and
  `InvalidCount` after: they get past the role check.
- A second run skips both targets and leaves the account's nonce where it was; a run that names
  an existing evidence file refuses to start.
- On the fork the allocator, impersonated, then called `allocate` for the 1 USDC the Ethereum
  agent holds idle, and it was mined. `deallocate` of 1 USDC reverted on the agent's zero share
  balance: the Ethereum agent holds no strategy shares today.

Unit tests: `test/deploy/allocator-executor.test.ts` (the authorization names the manifest
contracts and the role id; each request is the calldata of the Arbitrum precedent; every other
target, sender, value, function, role or account is refused; the command line).

## Undo

`revokeRole(EXECUTOR_ROLE, allocator)` on each contract, sent by an `ADMIN_ROLE` holder, takes
the role away at once. The agent's authorization does not cover it.

## Open points

- **A second hot key can move the spoke's capital.** The allocator is an account without code
  whose key lives on the allocator's server. With the role it can move the Ethereum spoke's
  capital between idle, the strategy's providers and the Base hub, as it already can on Base and
  Arbitrum. It cannot send to any other address, and the route limit no longer bounds it (see
  "The limit is above the vault" in the route-limit runbook).
- **CTO memory.** `.cto-skill/` is not present on this server, so `AGENTS.md`' start and end steps
  were not run for this change.
