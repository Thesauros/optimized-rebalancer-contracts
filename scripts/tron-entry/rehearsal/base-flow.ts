/**
 * The Base side of a TRON entry stage, driven on a local fork. Run by
 * `rehearsal/run.sh`, which starts the fork and deploys the connector with
 * the real phase 2 script first.
 *
 * The connector under test is the one that script deployed, so it is the code
 * a stage would run. Everything around it is the fork's copy of the live
 * chain: the vault, USDC, deBridge's gate, its call proxy and DlnSource.
 *
 * What it walks through, each step checked against the chain:
 *
 *   deposit      refused below the minimum, over the cap and past its
 *                deadline; then queued in the vault, with nothing left in the
 *                connector
 *   stuck exit   the epoch is closed and never cleared, so the deposit is
 *                cancelled out of the vault and becomes a payout
 *   messages     accepted only through deBridge's call proxy, from the bound
 *                gateway, from TRON
 *   payout       sent as an order on the live DlnSource, cancelled from TRON
 *                and reopened with the order fee returned, then paid out on
 *                Base
 *
 * What it cannot walk through is clearing: on a fork nobody commits the
 * vault's ticks, so no deposit turns into shares here and no redemption is
 * funded. Those paths are covered by the unit suite, on the same vault code,
 * and by `test/forking/TronEntryBaseFork.t.sol`, on live deBridge.
 *
 * There is no TRON here either. A message from the gateway is delivered the
 * way deBridge delivers it, by calling the live call proxy as the gate, which
 * only a fork lets anyone do. This script therefore refuses any node that is
 * not a local anvil.
 */
import fs from 'fs';
import path from 'path';
import {
  AbiCoder,
  Contract,
  Interface,
  JsonRpcProvider,
  JsonRpcSigner,
  TransactionReceipt,
  TransactionResponse,
  Wallet,
  ZeroHash,
  hexlify,
  randomBytes,
  toQuantity,
} from 'ethers';
import { BASE, TRON, sameAddress, stageName } from '../../../utils/tron-entry-config';
import { REPO_ROOT, printable, readManifest } from '../record';

/** `ConnectorCodec.VERSION` and `ConnectorCodec.TYPE_PAYOUT_UPDATE`. */
export const CODEC_VERSION = 3;
export const TYPE_PAYOUT_UPDATE = 3;

/** deBridge message flags the peers send with: REVERT_IF_EXTERNAL_FAIL and PROXY_WITH_SENDER. */
const MESSAGE_FLAGS = (1 << 1) | (1 << 2);
/** A message carries its value as the source chain's native coin, which is a wrapped token on Base. */
const WETH = '0x4200000000000000000000000000000000000006';
const RESERVE = '0x000000000000000000000000000000000000dEaD';

const DEPOSIT_QUEUED = 1n;
const PAYOUT_READY = 3n;
const PAYOUT_BRIDGING = 4n;
const PAYOUT_PAID = 5n;
const REQUEST_REQUESTED = 1n;
const REQUEST_CANCELLED = 2n;
const GIVE_CREATED = 1n;
const GIVE_CLAIMED_CANCEL = 3n;

const FIAT_TOKEN = new Interface([
  'function masterMinter() view returns (address)',
  'function configureMinter(address minter, uint256 allowance) returns (bool)',
  'function mint(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const GATE = new Interface(['function callProxy() view returns (address)']);
const CALL_PROXY = new Interface([
  'function callERC20(address token, address reserveAddress, address receiver, bytes data, uint256 flags, bytes nativeSender, uint256 chainIdFrom) returns (bool)',
  // What the proxy reverts with when the call it relays reverts and the message asked for that.
  'error ExternalCallFailed()',
]);
const DLN_SOURCE = new Interface([
  'function giveOrders(bytes32) view returns (uint8 status)',
  'function dlnDestinationAddresses(uint256) view returns (bytes)',
  'function claimCancel(bytes32 orderId, address beneficiary)',
]);

function artifactAbi(file: string): Interface {
  const full = path.join(REPO_ROOT, 'artifacts', 'contracts', file);
  if (!fs.existsSync(full)) throw new Error(`${full} is missing: compile with hardhat first`);
  return new Interface(JSON.parse(fs.readFileSync(full, 'utf8')).abi);
}

function check(label: string, actual: unknown, expected: unknown): void {
  const same =
    typeof actual === 'string' && typeof expected === 'string' && actual.startsWith('0x') && actual.length === 42
      ? sameAddress(actual, expected)
      : actual === expected;
  if (!same) throw new Error(`${label}: ${String(actual)}, expected ${String(expected)}`);
  console.log(`    ✓ ${label}`);
}

/** The name of the custom error a call was refused with, when one of `known` declares it. */
function refusal(error: any, known: Interface[]): string | undefined {
  if (error?.revert?.name) return error.revert.name;
  const data: unknown = error?.data ?? error?.info?.error?.data;
  if (typeof data !== 'string') return undefined;
  for (const abi of known) {
    const parsed = abi.parseError(data);
    if (parsed) return parsed.name;
  }
  return data.slice(0, 10);
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.LOCAL_BASE_RPC ?? '';
  const host = url ? new URL(url).hostname : '';
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('the rehearsal runs against a local fork only: LOCAL_BASE_RPC must be a node on this machine');
  }
  const provider = new JsonRpcProvider(url, BASE.chainId, { staticNetwork: true, cacheTimeout: -1 });
  provider.pollingInterval = 100;
  try {
    const node: string = await provider.send('web3_clientVersion', []);
    if (!/^anvil\//i.test(node)) throw new Error(`the node at LOCAL_BASE_RPC is "${node}", not an anvil fork`);
    await flows(env, provider);
  } finally {
    provider.destroy();
  }
}

async function flows(env: NodeJS.ProcessEnv, provider: JsonRpcProvider): Promise<void> {
  const stage = stageName(env);
  const manifest = readManifest(env, stage);
  if (!manifest.base) throw new Error(`stage "${stage}" has no connector recorded: phase 2 has to run on the fork first`);

  const connectorAbi = artifactAbi('connectors/EvmTronConnector.sol/EvmTronConnector.json');
  const vaultAbi = artifactAbi('tick/EpochVault.sol/EpochVault.json');
  const errors = [connectorAbi, vaultAbi, CALL_PROXY];

  const connector = new Contract(manifest.base.connector, connectorAbi, provider);
  const vault = new Contract(await connector.vault(), vaultAbi, provider);
  const usdc = new Contract(await connector.asset(), FIAT_TOKEN, provider);
  const gateAddress: string = await connector.gate();
  const proxy = new Contract(await new Contract(gateAddress, GATE, provider).callProxy(), CALL_PROXY, provider);
  const source = new Contract(await connector.dlnSource(), DLN_SOURCE, provider);
  const gateway: string = await connector.peer();
  const peerChain: bigint = await connector.peerChainId();
  const connectorAddress = await connector.getAddress();

  /** Any account of the fork, funded for gas. Only a fork signs for an address without its key. */
  const as = async (address: string): Promise<JsonRpcSigner> => {
    await provider.send('anvil_impersonateAccount', [address]);
    await provider.send('anvil_setBalance', [address, toQuantity(10n ** 18n)]);
    return new JsonRpcSigner(provider, address);
  };
  const by = (contract: Contract, signer: JsonRpcSigner) => contract.connect(signer) as Contract;
  /** Waits for a transaction and fails on a revert. An empty label is a preparation step, not printed. */
  const sent = async (label: string, tx: Promise<TransactionResponse>): Promise<TransactionReceipt> => {
    const receipt = await (await tx).wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label}: the transaction failed`);
    if (label) console.log(`  ${label}  (${receipt.gasUsed} gas)`);
    return receipt;
  };
  const refuses = async (label: string, call: Promise<unknown>, expected?: string): Promise<void> => {
    try {
      await call;
    } catch (error) {
      const name = refusal(error, errors);
      if (expected && name !== expected) throw new Error(`${label}: refused with ${name}, expected ${expected}`);
      console.log(`    ✓ refused: ${label}${name ? `  (${name})` : ''}`);
      return;
    }
    throw new Error(`${label}: was not refused`);
  };
  const advance = async (seconds: bigint): Promise<void> => {
    await provider.send('evm_increaseTime', [Number(seconds)]);
    await provider.send('evm_mine', []);
  };
  const now = async (): Promise<bigint> => BigInt((await provider.getBlock('latest'))!.timestamp);
  /** Delivers a call the way deBridge does: through the live call proxy, as the gate. */
  const gate = await as(gateAddress);
  const deliver = (target: string, data: string, nativeSender: string, chainId: bigint) =>
    by(proxy, gate).callERC20(WETH, RESERVE, target, data, MESSAGE_FLAGS, nativeSender, chainId);
  const payoutUpdate = (payoutId: bigint, sender: string, seq: number, toBase: boolean, receiver: string, min: bigint) =>
    connectorAbi.encodeFunctionData('receiveMessage', [
      AbiCoder.defaultAbiCoder().encode(
        ['uint8', 'uint8', 'tuple(uint256,address,uint64,bool,address,uint256)'],
        [CODEC_VERSION, TYPE_PAYOUT_UPDATE, [payoutId, sender, seq, toBase, receiver, min]],
      ),
    ]);

  const user = await as(Wallet.createRandom().address);
  const stranger = await as(Wallet.createRandom().address);
  // The depositor's address on TRON, in its 20-byte form. Nobody holds its key on Base.
  const receiver = Wallet.createRandom().address;
  const ref = hexlify(randomBytes(32));

  const minimum: bigint = await connector.minDepositAssets();
  const cap: bigint = await connector.depositCap();
  const amount = minimum * 2n;
  const keeperWindow: bigint = await connector.keeperWindow();
  const stuckDelay: bigint = await connector.stuckDepositDelay();
  const fee: bigint = await connector.orderFee();
  check('the connector is bound to a gateway', gateway !== '0x0000000000000000000000000000000000000000', true);
  check('its peer chain is TRON', peerChain, BigInt(TRON.deBridgeChainId));
  check('the cap leaves room for the rehearsal deposit', cap >= amount, true);
  check('the connector holds none of the asset', await usdc.balanceOf(connectorAddress), 0n);

  console.log('\n  -- deposit');
  const minterAdmin = await as(await usdc.masterMinter());
  await sent('the asset is minted to a depositor', by(usdc, minterAdmin).configureMinter(user.address, amount));
  await sent('', by(usdc, user).mint(user.address, amount));
  const deadline = (await now()) + 3600n;

  await sent('', by(usdc, user).approve(connectorAddress, minimum - 1n));
  await refuses('a deposit below the minimum', by(connector, user).onDeposit.staticCall(ref, receiver, deadline), 'AmountOutOfRange');
  await sent('', by(usdc, user).approve(connectorAddress, cap + 1n));
  await refuses('a deposit over the cap', by(connector, user).onDeposit.staticCall(ref, receiver, deadline), 'DepositCapExceeded');
  await sent('', by(usdc, user).approve(connectorAddress, amount));
  await refuses('a deposit past its deadline', by(connector, user).onDeposit.staticCall(ref, receiver, (await now()) - 1n), 'DeadlineExpired');

  const vaultBefore: bigint = await usdc.balanceOf(await vault.getAddress());
  await sent('onDeposit', by(connector, user).onDeposit(ref, receiver, deadline));
  const depositId: bigint = await connector.depositCount();
  const deposit = await connector.getDeposit(depositId);
  check('the deposit is queued', deposit.state, DEPOSIT_QUEUED);
  check('for the receiver', deposit.receiver, receiver);
  check('with its reference', deposit.ref, ref);
  check('in full', deposit.assets, amount);
  check('the vault holds it', (await usdc.balanceOf(await vault.getAddress())) - vaultBefore, amount);
  check('the connector holds none of it', await usdc.balanceOf(connectorAddress), 0n);
  check('it counts as pending', await connector.pendingDepositAssets(), amount);
  let request = await vault.getRequest(deposit.vaultRequestId);
  check('the vault request belongs to the connector', request.owner, connectorAddress);
  check('and is open', request.status, REQUEST_REQUESTED);
  check('for the same amount', request.amount, amount);

  console.log('\n  -- stuck exit');
  await refuses('cancelling while the epoch is open', by(connector, stranger).cancelStuckDeposit.staticCall(depositId), 'NotStuck');
  await advance((await vault.epochConfig()).maxDuration);
  await sent('the epoch is closed at its maximum length, by anyone', by(vault, stranger).closeEpoch());
  check('the deposit epoch is closed', (await vault.getEpoch(request.epoch)).closedAt !== 0n, true);
  await refuses('cancelling right after the close', by(connector, stranger).cancelStuckDeposit.staticCall(depositId), 'NotStuck');
  await advance(stuckDelay);
  await sent('cancelStuckDeposit, by anyone', by(connector, stranger).cancelStuckDeposit(depositId));
  const payoutId = (1n << 255n) | depositId;
  let payout = await connector.getPayout(payoutId);
  check('the payout is ready', payout.state, PAYOUT_READY);
  check('controlled by the receiver', payout.controller, receiver);
  check('for the whole deposit', payout.assets, amount);
  check('the vault request is cancelled', (await vault.getRequest(deposit.vaultRequestId)).status, REQUEST_CANCELLED);
  check('the connector holds exactly the payout', await usdc.balanceOf(connectorAddress), amount);
  check('nothing is pending as a deposit', await connector.pendingDepositAssets(), 0n);
  check('the payout counts as pending', await connector.pendingPayoutAssets(), amount);
  await refuses(
    'bridging a payout whose receiver chose no minimum',
    by(connector, stranger).settlePayout.staticCall(payoutId, amount, { value: fee }),
    'MinimumNotSet',
  );

  console.log('\n  -- messages');
  const minimumOut = amount - amount / 100n;
  const update = payoutUpdate(payoutId, receiver, 1, false, receiver, minimumOut);
  const fromGateway = gateway.toLowerCase();
  await refuses(
    'a message handed to the connector directly',
    stranger.call({ to: connectorAddress, data: update }),
    'NotCallProxy',
  );
  await refuses(
    'a message through the call proxy from another sender on TRON',
    by(proxy, gate).callERC20.staticCall(WETH, RESERVE, connectorAddress, update, MESSAGE_FLAGS, stranger.address, peerChain),
    'ExternalCallFailed',
  );
  await refuses(
    'a message through the call proxy from the gateway address on another chain',
    by(proxy, gate).callERC20.staticCall(WETH, RESERVE, connectorAddress, update, MESSAGE_FLAGS, fromGateway, 42161n),
    'ExternalCallFailed',
  );
  await sent('the receiver sets a minimum, through the live call proxy', deliver(connectorAddress, update, fromGateway, peerChain));
  payout = await connector.getPayout(payoutId);
  check('the minimum is recorded', payout.minAssetsOut, minimumOut);
  check('with its sequence number', payout.updateSeq, 1n);

  console.log('\n  -- payout');
  if (keeperWindow !== 0n) {
    await refuses(
      'a stranger bridging inside the keeper window',
      by(connector, stranger).settlePayout.staticCall(payoutId, minimumOut, { value: fee }),
      'KeeperWindowActive',
    );
    await advance(keeperWindow);
  }
  await refuses(
    'a stranger asking takers for more than the minimum',
    by(connector, stranger).settlePayout.staticCall(payoutId, minimumOut + 1n, { value: fee }),
    'TakeAmountNotMinimum',
  );
  await refuses(
    'bridging with another fee than the order fee',
    by(connector, stranger).settlePayout.staticCall(payoutId, minimumOut, { value: fee + 1n }),
    'WrongFee',
  );
  await sent('settlePayout, by a stranger at exactly the minimum', by(connector, stranger).settlePayout(payoutId, minimumOut, { value: fee }));
  payout = await connector.getPayout(payoutId);
  const orderId: string = payout.orderId;
  check('the payout is bridging', payout.state, PAYOUT_BRIDGING);
  check('the live DlnSource holds its order', orderId !== ZeroHash && (await source.giveOrders(orderId)) === GIVE_CREATED, true);
  check('the connector holds none of the asset', await usdc.balanceOf(connectorAddress), 0n);
  check('and none of the fee', await provider.getBalance(connectorAddress), 0n);

  await refuses('reopening while the order is open', by(connector, stranger).reopenPayout.staticCall(payoutId), 'OrderNotCancelled');
  await sent(
    'the order is cancelled from TRON, through the live call proxy',
    deliver(
      await source.getAddress(),
      DLN_SOURCE.encodeFunctionData('claimCancel', [orderId, connectorAddress]),
      await source.dlnDestinationAddresses(peerChain),
      peerChain,
    ),
  );
  check('the live DlnSource marks it cancelled', await source.giveOrders(orderId), GIVE_CLAIMED_CANCEL);
  check('the whole give amount came back', await usdc.balanceOf(connectorAddress), amount);
  check('and the whole order fee', await provider.getBalance(connectorAddress), fee);
  await sent('reopenPayout, by anyone', by(connector, user).reopenPayout(payoutId));
  check('the payout is ready again', (await connector.getPayout(payoutId)).state, PAYOUT_READY);
  check('the fee is owed to who paid it', await connector.nativeOwed(stranger.address), fee);
  const feeTaker = Wallet.createRandom().address;
  await sent('withdrawNative', by(connector, stranger).withdrawNative(feeTaker));
  check('the fee is returned', await provider.getBalance(feeTaker), fee);

  await sent(
    'the receiver redirects the payout to Base',
    deliver(connectorAddress, payoutUpdate(payoutId, receiver, 2, true, receiver, 0n), fromGateway, peerChain),
  );
  await sent('settlePayout on Base, by anyone', by(connector, user).settlePayout(payoutId, 0n));
  check('the receiver is paid in full', await usdc.balanceOf(receiver), amount);
  check('the payout is closed', (await connector.getPayout(payoutId)).state, PAYOUT_PAID);

  console.log('\n  -- at rest');
  check('the connector holds none of the asset', await usdc.balanceOf(connectorAddress), 0n);
  check('none of the native coin', await provider.getBalance(connectorAddress), 0n);
  check('no vault shares', await vault.balanceOf(connectorAddress), 0n);
  check('nothing pending as a deposit', await connector.pendingDepositAssets(), 0n);
  check('nothing pending as a payout', await connector.pendingPayoutAssets(), 0n);
  check('nothing owed in fees', await connector.nativeOwedTotal(), 0n);

  console.log(`\nThe Base flows of stage "${stage}" hold on the fork.`);
  console.log('Not walked here: clearing, which needs the vault ticks. Deposits turning into shares and');
  console.log('redemptions are covered by the unit suite and by test/forking/TronEntryBaseFork.t.sol.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
}
