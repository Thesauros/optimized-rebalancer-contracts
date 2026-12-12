---
title: TRON entry stage verification
date: 2026-12-04
status: implementation
project: optimized-rebalancer-contracts
author: cto-agent
---

# Verification: tron-entry

The results below are from runs on this branch. `dev` was merged into it on
2026-12-05. The suites of the first table were run again on the merged tree
that day and the table shows those runs; "The merge of `dev`" says what else
was repeated. Everything else was run on 2026-12-04, on the tree before the
merge. None of the runs sent a transaction to a live network: every on-chain
interaction was a read, a simulation or a local fork.

## Automated suites

| Suite | Command | Result |
|---|---|---|
| forge, the CI selection | `forge test --no-match-path 'test/forking/*'` | 18 suites, 293 passed, 0 failed, 0 skipped |
| the same, built for `paris` | `FOUNDRY_EVM_VERSION=paris forge test --no-match-path 'test/forking/*'` | 18 suites, 293 passed, 0 failed |
| of which `test/connectors/*` | | 94: access and codec 29, deposit 36, redemption 26, invariants 3 |
| deploy configuration | `npm run test:deploy` | 115 passed, 0 failed; 69 of them in `TronEntryConfig.test.ts` |
| the ops service | `npm run typecheck && npm test` in `ops/`, after `hardhat compile` | 120 passed, 0 failed |
| types of the new TypeScript | `tsc --noEmit`, strict | clean. Not a CI step |
| TRON build | `npm run compile:tron` | solc 0.8.24, `istanbul`: compiled |
| Slither gate of CI | `slither contracts --compile-force-framework foundry --filter-paths '(^\|/)(node_modules\|lib)/' --fail-high` | exit 0, 225 results, no High left untriaged |

The ops row belongs here because one of its tests reads this change:
`ops/src/errors.json` is the list of custom errors of the compiled contracts,
and the test compares it with the artifacts.

The `paris` run matters because of what is shipped: the deploy script deploys
the Hardhat build, and Hardhat builds for `paris`. The runtime of
`EvmTronConnector` from forge under `paris` and from Hardhat is the same 23,255
bytes once the metadata tail is removed and the immutables are masked.

The connector suites run on the real `EpochVault`, `TickAccountant` and agents
of `test/tick/TickFixture.sol`, not on a mock vault. deBridge is mocked there
to the behavior read from its verified sources: the version byte of the hook
envelope, the executor's allowance, the gate and call proxy, the give-order
status, and a token whose `transfer` returns `false`.

### Invariants

| Invariant | Campaign | Result |
|---|---|---|
| `invariant_backed` | 256 runs, 128,000 calls | holds, 0 reverting calls |
| `invariant_ledgers` | 256 runs, 128,000 calls | holds, 0 reverting calls |
| `invariant_everyoneCanLeave` | 96 runs, 12,288 calls | holds, 0 reverting calls |

- **Backed:** the mirror supply does not exceed `allocatedShares`; the
  connector's vault shares cover `allocatedShares` plus `queuedRedeemShares`;
  its asset balance covers `pendingPayoutAssets`; its native balance covers
  `nativeOwedTotal`.
- **Ledgers:** each total equals the sum of the records it stands for;
  `allocatedShares` equals the mirror supply plus the shares of
  acknowledgements and redemptions in flight, exactly; the gateway holds no
  USDT and no native coin; an attacker that forges deposits and payout
  updates ends with no mirror tokens and is named by no payout.
- **Everyone can leave:** after any sequence, with messages delivered and the
  vault cleared, every holder redeems everything. Nothing is left: no mirror
  tokens, no backing, no queue, no asset in the connector, and every payout was
  paid on Base or delivered on TRON.

The handler has 28 actions on both sides of the bridge, among them forged
deposits and forged payout updates, cancels by the keeper and by the payee,
third-party claims on the vault, pauses of the connector and of the vault's
redemptions, yield, loss and a quarantined tick.

Six faults were planted in the connector one at a time: no controller check in
a payout update, no deadline check in a deposit cancel, reopening without proof
of the cancel, a stranger settling inside the keeper window, a redemption that
does not reduce `allocatedShares`, and a cancelled deposit left `Queued`. The
invariant suite failed on each. The connector was then restored and compared
with its copy.

## Fork suite, against deBridge and USDC as deployed

`forge test --match-path 'test/forking/TronEntryBaseFork.t.sol'`, Base pinned
at block 55,863,000.

| Build | Result |
|---|---|
| forge default | 12 passed, 0 failed |
| `paris` | 12 passed, 0 failed |
| this branch's connector on the vault code of `main` (`ba66f9f`) | 12 passed, 0 failed |

What the tests establish, each against the live contract named:

- **DlnSource and DlnDestination** support the pair: TRON's engine is
  EVM-compatible for both, and Base names TRON's DlnSource and DlnDestination.
- **A deposit order filled through the live DlnDestination, adapter and
  executor** reaches `onDeposit` and the vault queue; the executor approves
  exactly what was delivered.
- **A refused hook** makes the live adapter revert the whole fill with
  `FailedExecuteExternalCall`, and the order can be filled later.
- **A fill that skips the hook** is refused by the live adapter with
  `DisabledDelayedExecution`.
- **An unfilled deposit order** is cancelled through the live DlnDestination by
  the connector as its authority, after the deadline only. An order that names
  no cancel beneficiary is refunded to its maker. A filled order cannot be
  cancelled.
- **A payout order** is created on the live DlnSource for the exact give
  amount and fee. Its cancel, delivered through the live call proxy as TRON's
  DlnDestination, returns the whole give amount and the whole fixed fee to the
  connector, and `reopenPayout` accepts the status it leaves.
- **Messages** through the live call proxy are accepted from the gateway on
  TRON only.
- **Hook gas with live USDC:** `onDeposit` from cold costs 467,876 gas (468,233
  under `paris`). A whole first fill with the hook costs 688,616 (690,976).
  The executor passes the hook exactly the gas the order names; the default is
  1,000,000. With 100,000 the fill fails as a whole.

The gateway in these tests is the same contract deployed in the fork's EVM.
What is live is deBridge on Base and USDC; nothing here executes on TRON.

## Fork rehearsal of the deploy tooling

`scripts/tron-entry/rehearsal/run.sh`, run on forks of Base at blocks
65,943,300 and 65,944,272, and once more after the merge of `dev` at block
66,343,865. All three passed. It runs the real phase 2 script and then drives
the connector that script deployed.

Phase 2:

- A dry run without any key and a dry run with a key write no record and send
  nothing: the deployer's nonce stays 0.
- The sending run deploys the connector, binds it and sets the limits, in three
  transactions, and writes the record. The deployment costs 5,197,402 gas.
- A second sending run sends nothing.
- The same vault recorded as a production hub is refused, with nothing written
  and nothing sent.

Separate runs of phase 2 on a fork also refused: another gateway than the
recorded one, a vault that is not an `EpochVault`, and a minimum below the
vault's own. A change of limits and an offer of ownership were applied by a
re-run, and the deployer stayed owner until acceptance.

The flow, 55 of the run's 65 checks, against the fork's copy of the stand vault
`0x33c4F5Efc49DCEa72bfA8Fe62e5Cb7B3226d7cB6` and of deBridge. The gas is that of
the run at block 65,944,272; the run after the merge gave the same figures:

| Step | Gas |
|---|---|
| `onDeposit` into the stand vault | 448,201 |
| the stand vault's `closeEpoch`, by anyone | 118,255 |
| `cancelStuckDeposit` | 310,993 |
| a payout update through the live call proxy | 117,130 |
| `settlePayout`, an order on the live DlnSource | 294,163 |
| the order's cancel through the live call proxy | 164,872 |
| `reopenPayout` | 135,289 |
| `settlePayout` on Base | 78,686 |

It also checks the refusals on the way: a deposit below the minimum, over the
cap and past its deadline; a cancel while the epoch is open and right after it
closed; bridging without a minimum; a message handed over directly, from
another sender and from another chain; a stranger inside the keeper window, a
stranger asking for more than the minimum, a wrong fee; reopening an order that
is still open. At the end the connector holds no asset, no native coin and no
shares, and owes nothing.

## On-chain reads used as evidence

Base, at the fork blocks above:

- The stand hub record `deployments/base/crosschain.json` has profile `stand`.
  The vault's `EpochVault` implementation `0x8E5D91AF547D78Bc9A1036b41e255d129013539d`
  is byte for byte this branch's Hardhat build, 16,880 bytes, and
  `EpochVaultLogic 0xC7927d00ae87C95eA6f4b4046B9019a7174a6c0e` is the same once
  the library's own address is filled into its call guard. The unit suites
  therefore run the connector against the vault code the stand runs.
- The vault: asset USDC, 6 decimals for the asset and the share, minimum
  deposit 1 USDC, epoch length between 3,600 and 7,200 seconds, deposit and
  redemption requests not paused.
- DLN: fixed fee 0.001 ETH and 4 basis points; a 10 USDC order gives 9,996,000
  after a fee of 4,000. Gate fee to TRON 0.001 ETH.
- DlnSource `0xeF4fB24aD0916217251F553c0596F8Edc630EB66`, DlnDestination
  `0xE7351Fd770A37282b91D153Ee690B63579D6dd7f`, gate
  `0xc1656B63D9EEBa6d114f6bE19565177893e5bCBF`, call proxy
  `0x8a0C79F5532f3b2a16AD1E4282A5DAF81928a824`, default executor
  `0xAE0361b1C3454b297129e01046057F1D294c7974`.

TRON mainnet, read-only constant calls:

- Gate `TTGA4XQ419jodtFSMFiwYqfgG2uSLRBsnn`, DlnSource
  `TX2Ut1reF59i2WPzsYVoMfA25EkUkavnd5`, DlnDestination
  `TXCbCdoHjg28g36X5jnWTP88mRzx54RqXp`, USDT
  `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` with 6 decimals. Their 20-byte forms are
  known answers in the deploy tests.
- Both DLN contracts report that gate and treat Base as EVM-compatible. TRON's
  DlnSource names Base's DlnDestination and TRON's DlnDestination names Base's
  DlnSource, the same addresses as above, so the pairing is mutual.
- DLN fixed fee 4 TRX and 4 basis points; gate fee 4 TRX; none of the three
  contracts paused.
- Phase 1 as a dry run, without a key: the environment is as configured, and
  the deployment of `TronGateway` executes in the TVM on mainnet state with
  2,998,530 energy and returns a runtime of 11,709 bytes, the size of the
  artifact. At 100 sun per energy the script asks for a fee limit of 359.8236
  TRX, which includes its 20 percent margin.
- The TRON bytecode: `TronGateway` 16,681 bytes of creation code and 11,709 of
  runtime, `TronTUSDT` 3,177 and 2,310. A walk over both finds none of PUSH0,
  MCOPY, TLOAD, TSTORE, BASEFEE, BLOBHASH and BLOBBASEFEE.

deBridge API, read-only, 2026-12-04: an order built with `dlnHook` has the
envelope the codec builds, with success required and delayed execution off, and
`srcAllowedCancelBeneficiary` sets the cancel beneficiary. The API simulates
the hook, so it builds such an order only for a connector that exists.

## The merge of `dev`

`dev` (`2c9615c`) was merged into the branch on 2026-12-05 (`4373de1`). `dev`
was 35 commits ahead of the branch point and changed nothing under
`contracts/`: fork tests of other parts of the system, deploy tests, `ops/`,
scripts and documents. The one file both sides changed was `package.json`,
where each had added npm scripts after the same line. Both groups are kept.

Repeated on the merged tree, from a clean checkout with the dependencies
installed from the lockfile and no `.env`, in the order of the CI job
`contracts-and-ops`:

| Step | Result |
|---|---|
| `npm ci --ignore-scripts` | installs: the lockfile matches the merged `package.json` |
| `hardhat compile` | 101 Solidity files, `paris` |
| `forge test --no-match-path 'test/forking/*'` | 18 suites, 293 passed |
| `npm run test:deploy` | 115 passed: the 92 of the branch and 23 of `dev` |
| `npm run typecheck && npm test` in `ops/` | 120 passed, once the error list was regenerated |
| `npm run compile:tron` | compiled |

The job's last command, `npm audit` in `ops/`, was not run. It reads the
advisory database of the day and nothing of this change.

Also repeated, in the working tree: the forge selection built for `paris`, the
Slither gate, the fork suite (12 passed) and the rehearsal, which passed on a
fork at block 66,343,865 with the gas figures of the earlier runs.

Not repeated: the planted faults, the run on the vault code of `main`, the
reads from TRON and the deBridge API probes. The merge changed no contract, no
test of the connector and no script of the stage.

## The vault code of `main`

This change goes into `dev`, and nothing of it touches `main`. `main`
(`ba66f9f`) has 27 commits that the merged branch does not have. They change
the vault in `EpochVaultLogic` and `TickAccountant` (audit items HUB-1, HUB-2
and HUB-8) and, outside the vault, `ChainAgent` and `CctpV2Adapter`. The vault
interfaces are unchanged. On 2026-12-04, with this branch's connector, tests
and fixture copied onto `main`:

- `forge test --no-match-path 'test/forking/*'`: 21 suites, 304 passed, 0
  failed, 1 skipped. The skipped test is `main`'s own fork test of a CCTP
  message and needs an RPC.
- The fork suite above: 12 passed.

The stand vault runs the contracts of this branch, which outside
`contracts/connectors/` are exactly those of `dev`, not those of `main`.

## Claims retracted during the work

- **Deposits through the gateway.** The first design took USDT into the
  gateway. It was replaced by direct orders once the energy cost of the extra
  transfer and record was put next to the cost of an order.
- **Hook gas of 733,994.** That number was the mock fill, whose adapter copies
  the envelope byte by byte. The hook itself costs 449,140 on the test asset
  and 467,876 on live USDC.
- **"The fork suite hangs on the RPC."** The node was healthy. The fixture
  rolled to block 1,000, and forge then walked the chain back one block per
  request. See `design.md`.
- **A bare `expectRevert` in the low-gas test.** It could pass for another
  reason. The live trace was read and the test now names the exact error.
- **"`hardhat deploy` prints nothing, so it loads nothing."** The process
  exits before the scripts get anywhere. A module-load hook showed that it
  does load the cross-chain phases.
- **Sending by default.** The first version of the phases sent whenever a key
  was configured. A test that expected "no key" reached for the network
  instead, because `dotenv` had loaded the developer's `.env`. The phases now
  need `TRON_ENTRY_BROADCAST=yes`, and the tests run each script in an empty
  folder with an empty environment file.
- **Two invariant failures taken for connector faults.** Both were the vault:
  it clears one closed epoch per call, and its circuit breaker quarantined a
  tick in a nearly empty vault. The handler now does what an operator does.
- **"92 of 92 deploy tests."** That was recorded before the last edits. On the
  final run two tests failed, both through their own fault: one looked for a
  line of the rehearsal script that an edit had changed, the other scanned for
  variable names with a pattern that missed a name chosen by a condition. Both
  were corrected and now check what their names say; the result in the table
  is the run after that.
- **The Slither triage of the branch.** All eleven entries pointed at functions
  that no longer exist, so the gate was passing on nothing.
- **"The CI steps pass on a clean checkout."** The first clean-checkout runs
  stopped before the last step of the CI job, the tests of `ops/`, on the
  ground that the change does not touch `ops/`. It does: `ops/src/errors.json`
  is generated from the compiled contracts and still listed the errors of the
  previous connector. Run in full, the step failed with 119 of 120. The list
  was regenerated with `ops/scripts/extract-errors.js` from a clean build:
  eight errors leave, thirty enter, none of `dev`'s is lost.

## Not verified, and why

- **The gateway's functions in the TVM.** Only its constructor was executed, by
  simulation. Its calls need a deployed gateway. No local TRON node was
  available, and this change sends nothing to mainnet. This is the first step
  of a stand run.
- **A real order on TRON's DlnSource**, its cancel and its refund on TRON, and
  whether live takers fill an order with a hook that was created on-chain
  without the deBridge API's metadata.
- **Clearing on the stand vault with the entry attached.** Nobody commits the
  vault's ticks on a fork of one chain. Deposits turning into shares,
  `finalizeDeposits`, redemptions and `claimPayout` are covered by the unit
  suites on the same vault code and by the fork suite on a fresh stack, not on
  the stand itself.
- **Phases 3 and 4 against a real pair, and the sending path of phase 1.** No
  gateway exists. Their decisions are covered by the configuration tests, 40
  fault cases for the verification alone, but the scripts have not run end to
  end.
- **An order built by the deBridge API for this connector.** The API needs the
  connector to exist.
- **The energy a user pays on TRON** for an order and for a redemption. Only
  the API's estimate of 275,000 for an order is known.
- **The process that makes the permissionless calls.** The cross-chain
  service in `ops/` does not know the entry. The README lists what has to be
  done; until a process does it, a stage is run by hand.
- **A merge with `main`.** It is not part of this change. A trial merge of the
  merged branch with `main` (`ba66f9f`) reports no conflict, and the suites
  were run on `main`'s vault code as described above, but not on a merged
  tree.
- **The image of the ops service.** The workflow `crosschain-ops.yml` builds
  it and runs the ops tests inside it. No Docker daemon was available here, so
  that build was left to CI. The change reaches the image only through
  `ops/src/errors.json`, which loads in ethers as 140 errors with 140 distinct
  selectors.
