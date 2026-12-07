/**
 * Allocator executor role on the Ethereum spoke: sends `grantRole(EXECUTOR_ROLE, allocator)` to the
 * ChainAgent and to the Strategy of Ethereum mainnet as their ADMIN_ROLE holder, each behind the
 * checks below. The only script of this change that signs.
 *
 * Authorization. FIX-BRIEF 0.1 keeps agents away from keys. On 2026-12-07 the owner asked for
 * EXECUTOR_ROLE for the allocator account on the Ethereum ChainAgent and Strategy, the role that
 * account already holds on Base and Arbitrum, and, asked who sends, chose a one-off exception for
 * exactly these two transactions, signed with DEPLOYER_PRIVATE_KEY. AUTHORIZED is that decision.
 * The tool refuses every other target, function, role, account or value; sending anything else
 * takes a new owner decision and an edit here.
 *
 *   npm run grant:allocator-executor -- [--broadcast --out <evidence.json>] [--max-base-fee-gwei <n>]
 *
 * Without --broadcast nothing is signed: the run checks, simulates and prices each transaction, and
 * its RPC allowlist holds no send method. With --broadcast it sends one transaction at a time, the
 * ChainAgent first, and stops at the first that fails or does not confirm. It never resends. A
 * target on which the account already holds the role is skipped, so a second run sends nothing.
 *
 * Before each transaction: the target is the manifest's contract and carries code; its
 * EXECUTOR_ROLE() is the authorized role id; the key is the governance account's, that account
 * holds ADMIN_ROLE on the target and carries no code; the allocator holds the role on the Base and
 * Arbitrum ChainAgent and Strategy (the address is the one the other chains know) and does not
 * hold it here; an executor-only call simulated from the allocator reverts `Unauthorized`; the
 * transaction simulates; the base fee is under the cap; the balance covers gas limit x fee cap; no
 * other transaction of the account is pending. After it: the receipt, exactly one `RoleGranted`
 * event with the role, the account and the sender, the roles as the chain now has them (only the
 * allocator's executor role may have changed), and the same executor-only call no longer reverts
 * `Unauthorized`.
 *
 * --fork-test swaps the key for anvil's impersonation of the governance account (with --broadcast:
 * on the forks). It runs only against three 127.0.0.1 anvil forks and reads no key.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  Contract, Interface, JsonRpcProvider, JsonRpcSigner, Wallet, ZeroAddress, ZeroHash, formatUnits, id, keccak256, parseUnits,
  type JsonRpcPayload, type Signer,
} from 'ethers';
import { CHAINS, RPC_ENV, type ChainKey } from './prepare-c01-adapter-replacement';
import { cleanError } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
export const CHANGE = 'crosschain-allocator-executor-mainnet';

/** The owner's decision as data. See the header. */
export const AUTHORIZED = {
  decision: 'Owner, 2026-12-07: EXECUTOR_ROLE for the allocator 0x9B77753b62d179e35C670E6179F577f4399D82FE on the Ethereum mainnet ChainAgent and ' +
    'Strategy, and the agent sends the two grantRole transactions with DEPLOYER_PRIVATE_KEY, a one-off exception to FIX-BRIEF 0.1',
  signer: '0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D',
  keyEnv: 'DEPLOYER_PRIVATE_KEY',
  network: 'mainnet' as ChainKey,
  chainId: 1n,
  /** keccak256("EXECUTOR_ROLE"), contracts/access/AccessManager.sol */
  role: '0xd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e63',
  account: '0x9B77753b62d179e35C670E6179F577f4399D82FE',
  /** Manifest name -> proxy on Ethereum mainnet, in sending order. */
  targets: { ChainAgent: '0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4', Strategy: '0x5Df36C0094B5b55dc01D34ee73C9EA26E923732b' } as Record<string, string>,
};
export type TargetName = 'ChainAgent' | 'Strategy';
export const TARGETS = Object.keys(AUTHORIZED.targets) as TargetName[];

/** Sending policy on Ethereum mainnet, fees in gwei: the one of scripts/execute-route-limits.ts. */
const POLICY = { maxBaseFeeGwei: '15', tipMinGwei: '0.05', tipMaxGwei: '3', feeCapPct: 150n, gasBufferPct: 130n, confirmations: 3, waitMs: 900_000 };

const ACCESS = new Interface([
  'function grantRole(bytes32 role,address account)',
  'function hasRole(bytes32 role,address account) view returns(bool)',
  'function EXECUTOR_ROLE() view returns(bytes32)',
  'event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)',
  'error Unauthorized()',
]);
const GUARDIAN_ROLE = id('GUARDIAN_ROLE');
const UNAUTHORIZED = ACCESS.getError('Unauthorized')!.selector;
/**
 * An executor-only call per target, simulated from the allocator and never sent. With the role
 * missing it reverts `Unauthorized`; with the role it gets past that check and ends some other way.
 */
const PROBE: Record<TargetName, { label: string; data: string }> = {
  ChainAgent: { label: 'ChainAgent.deallocate(0)', data: new Interface(['function deallocate(uint256 assets)']).encodeFunctionData('deallocate', [0n]) },
  Strategy: { label: 'Strategy.rebalance([], [], [])',
    data: new Interface(['function rebalance(uint256[] amounts,address[] sources,address[] destinations)']).encodeFunctionData('rebalance', [[], [], []]) },
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const iso = (t: number) => new Date(t * 1000).toISOString();
const gwei = (v: bigint) => formatUnits(v, 'gwei');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type GrantRequest = { from: string; to: string; data: string; value: bigint };

/** The transaction the owner authorized for `name`. Pure. */
export function grantRequest(name: TargetName): GrantRequest {
  return { from: AUTHORIZED.signer, to: AUTHORIZED.targets[name], data: ACCESS.encodeFunctionData('grantRole', [AUTHORIZED.role, AUTHORIZED.account]), value: 0n };
}

/** Throws unless `tx` is the authorized transaction for the target `name`. Pure. */
export function assertAuthorized(name: string, tx: GrantRequest): void {
  const fail = (what: string): never => { throw new Error(`${name}: ${what}; the owner's authorization does not cover this transaction`); };
  const target = Object.prototype.hasOwnProperty.call(AUTHORIZED.targets, name) ? AUTHORIZED.targets[name] : undefined;
  if (!target) return fail('not one of the authorized targets');
  if (AUTHORIZED.role !== id('EXECUTOR_ROLE')) fail('the authorized role id is not keccak256("EXECUTOR_ROLE")');
  if (same(AUTHORIZED.account, ZeroAddress) || same(AUTHORIZED.account, AUTHORIZED.signer)) fail('the authorized account is the zero address or the signer');
  if (!same(tx.from, AUTHORIZED.signer)) fail(`sender ${tx.from} is not the governance account`);
  if (!same(tx.to, target)) fail(`recipient ${tx.to} is not the ${name} of Ethereum mainnet`);
  if (tx.value !== 0n) fail('the transaction carries value');
  let parsed: ReturnType<Interface['parseTransaction']> = null;
  try { parsed = ACCESS.parseTransaction({ data: tx.data }); } catch { /* not a call of this interface */ }
  if (!parsed || parsed.name !== 'grantRole') return fail('the calldata is not grantRole');
  const [role, account] = parsed.args as unknown as [string, string];
  if (role !== AUTHORIZED.role) fail(`role ${role} is not EXECUTOR_ROLE`);
  if (!same(account, AUTHORIZED.account)) fail(`account ${account} is not the allocator`);
  if (!same(tx.data, ACCESS.encodeFunctionData('grantRole', [AUTHORIZED.role, AUTHORIZED.account]))) fail('the calldata is not the canonical encoding of this call');
}

export function parseArgs(argv: string[]) {
  const flags = ['--broadcast', '--fork-test'];
  const values = ['--out', '--max-base-fee-gwei'];
  const got: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (Object.prototype.hasOwnProperty.call(got, a)) throw new Error(`${a} given twice`);
    if (flags.includes(a)) got[a] = 'true';
    else if (values.includes(a) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) got[a] = argv[++i];
    else throw new Error(`unsupported argument ${a}`);
  }
  const broadcast = got['--broadcast'] === 'true';
  if (broadcast && !got['--out']) throw new Error('--broadcast needs --out <evidence.json>');
  if (got['--max-base-fee-gwei'] !== undefined && !/^\d+(\.\d+)?$/.test(got['--max-base-fee-gwei'])) throw new Error('--max-base-fee-gwei must be a number of gwei');
  return { broadcast, forkTest: got['--fork-test'] === 'true', out: got['--out'] ? path.resolve(got['--out']) : undefined, maxBaseFeeGwei: got['--max-base-fee-gwei'] };
}

const READ_METHODS = ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getBalance', 'eth_getTransactionCount', 'eth_call',
  'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_getTransactionReceipt', 'eth_getTransactionByHash'];
/** All RPC traffic of a run passes this allowlist. A dry run gets no send method at all. */
class GuardedRpc extends JsonRpcProvider {
  private readonly extra: string[];
  constructor(url: string, chainId: number, extra: string[]) {
    super(url, chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
    this.extra = extra;
  }
  private guard(method: string) {
    if (!READ_METHODS.includes(method) && !(this.extra ?? []).includes(method)) throw new Error(`this run forbids RPC method ${method}`);
  }
  override async send(method: string, params: Array<any> | Record<string, any>): Promise<any> {
    this.guard(method);
    return super.send(method, params);
  }
  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]) {
    for (const request of Array.isArray(payload) ? payload : [payload]) this.guard(request.method);
    return super._send(payload);
  }
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The revert data of an `eth_call`, or undefined when the call returns. */
async function simulate(rpc: JsonRpcProvider, request: { from: string; to: string; data: string }): Promise<{ returned?: string; revert?: string }> {
  try {
    return { returned: await rpc.call(request) };
  } catch (error) {
    const e = error as { code?: string; data?: string | null };
    if (e.code !== 'CALL_EXCEPTION') throw error;
    return { revert: typeof e.data === 'string' ? e.data : '0x' };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const urls = {} as Record<ChainKey, string>;
  for (const k of CHAINS) {
    const url = process.env[RPC_ENV[k]];
    if (!url) throw new Error(`${RPC_ENV[k]} is required`);
    if (args.forkTest && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error(`--fork-test runs only against local anvil forks; ${RPC_ENV[k]} is not http://127.0.0.1:<port>`);
    urls[k] = url;
  }
  const mode = !args.broadcast ? 'dry-run' : args.forkTest ? 'fork-test' : 'broadcast';
  if (args.out && fs.existsSync(args.out)) throw new Error(`${path.relative(ROOT, args.out)} exists; evidence files are never overwritten`);

  // ---- the repository's own record of the targets ------------------------------------------------
  const manifests = Object.fromEntries(CHAINS.map((k) => [k, readJson(path.join(ROOT, 'deployments', k, 'crosschain.json'))])) as Record<ChainKey, any>;
  const home = manifests[AUTHORIZED.network];
  if (BigInt(home.chainId) !== AUTHORIZED.chainId) throw new Error('the mainnet manifest carries another chain id');
  for (const name of TARGETS) {
    if (!same(home.contracts[name] ?? '', AUTHORIZED.targets[name])) throw new Error(`the mainnet manifest's ${name} is ${home.contracts[name]}, not the authorized ${AUTHORIZED.targets[name]}`);
    assertAuthorized(name, grantRequest(name));
  }

  // ---- providers and the signer ----------------------------------------------------------------
  const sendMethods = mode === 'broadcast' ? ['eth_sendRawTransaction'] : mode === 'fork-test' ? ['anvil_nodeInfo', 'anvil_impersonateAccount', 'eth_sendTransaction']
    : args.forkTest ? ['anvil_nodeInfo'] : [];
  const rpcs = {} as Record<ChainKey, GuardedRpc>;
  for (const k of CHAINS) rpcs[k] = new GuardedRpc(urls[k], Number(manifests[k].chainId), k === AUTHORIZED.network ? sendMethods : args.forkTest ? ['anvil_nodeInfo'] : []);
  const rpc = rpcs[AUTHORIZED.network];
  let wallet: Wallet | undefined;
  if (!args.forkTest) {
    const raw = process.env[AUTHORIZED.keyEnv];
    if (!raw) throw new Error(`${AUTHORIZED.keyEnv} is required`);
    wallet = new Wallet(raw.startsWith('0x') ? raw : `0x${raw}`);
    if (!same(wallet.address, AUTHORIZED.signer)) throw new Error(`${AUTHORIZED.keyEnv} is the key of ${wallet.address}, not of the governance account ${AUTHORIZED.signer}`);
  }
  const signerOf = async (): Promise<Signer> => {
    if (wallet) return wallet.connect(rpc);
    await rpc.send('anvil_impersonateAccount', [AUTHORIZED.signer]);
    return new JsonRpcSigner(rpc, AUTHORIZED.signer);
  };

  const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  const evidence = {
    change: CHANGE, kind: 'grantRole(EXECUTOR_ROLE, allocator) on the Ethereum mainnet ChainAgent and Strategy', mode, authorization: AUTHORIZED.decision,
    signer: AUTHORIZED.signer, account: AUTHORIZED.account, role: AUTHORIZED.role, startedAt: new Date().toISOString(), finishedAt: '',
    runner: { sourceCommit: git('rev-parse', 'HEAD'), workingTreeDirty: Boolean(git('status', '--porcelain')), scriptHash: keccak256(fs.readFileSync(__filename)) },
    peers: [] as Record<string, unknown>[],
    operations: [] as Record<string, unknown>[],
  };
  const save = () => {
    if (!args.out) return;
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(`${args.out}.tmp`, JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    fs.renameSync(`${args.out}.tmp`, args.out);
  };
  const rolesOf = async (c: Contract) => {
    const has = (role: string, who: string): Promise<boolean> => c.hasRole(role, who);
    return {
      adminSigner: await has(ZeroHash, AUTHORIZED.signer), adminAccount: await has(ZeroHash, AUTHORIZED.account), adminTimelock: await has(ZeroHash, home.contracts.Timelock),
      executorSigner: await has(AUTHORIZED.role, AUTHORIZED.signer), executorAccount: await has(AUTHORIZED.role, AUTHORIZED.account),
      guardianSigner: await has(GUARDIAN_ROLE, AUTHORIZED.signer), guardianAccount: await has(GUARDIAN_ROLE, AUTHORIZED.account),
    };
  };

  try {
    // ---- the account is the executor the other chains know ---------------------------------------
    for (const k of CHAINS) {
      if (BigInt(await rpcs[k].send('eth_chainId', [])) !== BigInt(manifests[k].chainId)) throw new Error(`the ${k} RPC serves another chain`);
      if (args.forkTest) await rpcs[k].send('anvil_nodeInfo', []);
      if (k === AUTHORIZED.network) continue;
      for (const name of TARGETS) {
        const address: string = manifests[k].contracts[name];
        const holds: boolean = await new Contract(address, ACCESS, rpcs[k]).hasRole(AUTHORIZED.role, AUTHORIZED.account);
        evidence.peers.push({ network: k, contract: name, address, accountHoldsRole: holds });
        if (!holds) throw new Error(`the account does not hold EXECUTOR_ROLE on the ${k} ${name}: it is not the allocator the other chains know`);
      }
    }
    if ((await rpc.getCode(AUTHORIZED.signer)) !== '0x') throw new Error('the governance account carries code (CFG-1)');
    const accountCode = await rpc.getCode(AUTHORIZED.account);

    for (const name of TARGETS) {
      const tx = grantRequest(name);
      const op: Record<string, unknown> = { target: name, network: AUTHORIZED.network, chainId: Number(AUTHORIZED.chainId), to: tx.to, data: tx.data,
        accountIsContract: accountCode !== '0x', result: '' };
      evidence.operations.push(op);
      const stop = (why: string): never => { op.result = `REFUSED: ${why}`; throw new Error(`${name}: ${why}`); };

      const target = new Contract(tx.to, ACCESS, rpc);
      if ((await rpc.getCode(tx.to)) === '0x') stop('the target carries no code');
      if ((await target.EXECUTOR_ROLE()) !== AUTHORIZED.role) stop('EXECUTOR_ROLE() on the target is not the authorized role id');
      const head = await rpc.getBlock('latest');
      if (!head || head.baseFeePerGas == null) return stop('the latest block has no base fee');
      const before = await rolesOf(target);
      op.rolesBefore = before;
      if (!before.adminSigner) stop('the governance account does not hold ADMIN_ROLE on the target');
      if (before.adminAccount) stop('the account holds ADMIN_ROLE on the target');
      const probe = { from: AUTHORIZED.account, to: tx.to, data: PROBE[name].data };
      const probeBefore = await simulate(rpc, probe);
      op.probe = PROBE[name].label;
      op.probeBefore = probeBefore;
      if (before.executorAccount) {
        if (probeBefore.revert?.startsWith(UNAUTHORIZED)) stop('the account holds the role, yet an executor-only call from it reverts Unauthorized');
        op.result = 'SKIPPED: the account already holds the role';
        save();
        continue;
      }
      if (!probeBefore.revert?.startsWith(UNAUTHORIZED)) stop('an executor-only call from the account does not revert Unauthorized before the grant');

      // ---- simulation, gas, fee, balance, nonce ------------------------------------------------
      assertAuthorized(name, tx);
      const request = { from: tx.from, to: tx.to, data: tx.data };
      const simulated = await simulate(rpc, request);
      if (simulated.revert !== undefined) stop(`grantRole does not simulate: revert data ${simulated.revert}`);
      const gasLimit = (BigInt(await rpc.estimateGas(request)) * POLICY.gasBufferPct) / 100n;
      const cap = parseUnits(args.maxBaseFeeGwei ?? POLICY.maxBaseFeeGwei, 'gwei');
      if (head.baseFeePerGas > cap) stop(`the base fee is ${gwei(head.baseFeePerGas)} gwei, above the cap of ${gwei(cap)} gwei; wait, or pass --max-base-fee-gwei`);
      let tip = BigInt(await rpc.send('eth_maxPriorityFeePerGas', []));
      const [tipMin, tipMax] = [parseUnits(POLICY.tipMinGwei, 'gwei'), parseUnits(POLICY.tipMaxGwei, 'gwei')];
      // anvil suggests a flat 1 gwei on every fork; on a live chain a suggestion above the ceiling is a reason to stop
      if (tip > tipMax && !args.forkTest) stop(`the node suggests a priority fee of ${gwei(tip)} gwei, above the ${POLICY.tipMaxGwei} gwei this tool pays`);
      tip = tip > tipMax ? tipMax : tip < tipMin ? tipMin : tip;
      const maxFeePerGas = (head.baseFeePerGas * POLICY.feeCapPct) / 100n + tip;
      const balance = await rpc.getBalance(AUTHORIZED.signer);
      const reserve = gasLimit * maxFeePerGas;
      Object.assign(op, { gasLimit, baseFeeGwei: gwei(head.baseFeePerGas), maxFeePerGasGwei: gwei(maxFeePerGas), maxPriorityFeePerGasGwei: gwei(tip),
        balanceWei: balance, reserveWei: reserve, expectedFeeWei: (gasLimit * 100n / POLICY.gasBufferPct) * (head.baseFeePerGas + tip) });
      if (balance < reserve) stop(`the balance of ${formatUnits(balance, 18)} ETH is under the ${formatUnits(reserve, 18)} ETH this transaction can reserve`);
      let nonce = await rpc.getTransactionCount(AUTHORIZED.signer, 'pending');
      for (let i = 0; nonce !== (await rpc.getTransactionCount(AUTHORIZED.signer, 'latest')); i++) {
        if (i >= 30) stop('another transaction of the governance account stays pending');
        await sleep(2000);
        nonce = await rpc.getTransactionCount(AUTHORIZED.signer, 'pending');
      }
      op.nonce = nonce;

      if (mode === 'dry-run') { op.result = 'DRY RUN: every check passed; nothing signed'; continue; }

      // ---- send --------------------------------------------------------------------------------
      const signer = await signerOf();
      if (!same(await signer.getAddress(), AUTHORIZED.signer)) stop('the signer is not the governance account');
      const sent = await signer.sendTransaction({ to: tx.to, data: tx.data, value: 0n, chainId: AUTHORIZED.chainId, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas: tip, type: 2 });
      Object.assign(op, { txHash: sent.hash, sentAt: new Date().toISOString(), result: 'SENT, not confirmed yet' });
      save();
      // an anvil fork mines only when a transaction arrives, so a fork test cannot wait for more blocks
      const receipt = await rpc.waitForTransaction(sent.hash, args.forkTest ? 1 : POLICY.confirmations, POLICY.waitMs);
      if (!receipt) return stop(`${sent.hash} has no receipt`);
      const block = await rpc.getBlock(receipt.blockNumber);
      Object.assign(op, { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, blockTime: block ? iso(block.timestamp) : '', status: receipt.status,
        gasUsed: receipt.gasUsed, effectiveGasPriceGwei: gwei(receipt.gasPrice), feeWei: receipt.fee });
      save();
      if (receipt.status !== 1) stop(`${sent.hash} reverted`);

      // ---- what the chain has now --------------------------------------------------------------
      const granted = receipt.logs.filter((l) => same(l.address, tx.to)).map((l) => ACCESS.parseLog({ topics: [...l.topics], data: l.data })).filter((l) => l?.name === 'RoleGranted');
      const e = granted.length === 1 ? granted[0]!.args : undefined;
      if (receipt.logs.length !== 1 || !e || e.role !== AUTHORIZED.role || !same(e.account, AUTHORIZED.account) || !same(e.sender, AUTHORIZED.signer)) {
        stop(`${sent.hash} does not carry exactly one event, RoleGranted of this role, account and sender`);
      }
      const after = await rolesOf(target);
      op.rolesAfter = after;
      if (JSON.stringify(after) !== JSON.stringify({ ...before, executorAccount: true })) stop('the roles on the target are not the earlier ones plus the account as executor');
      const probeAfter = await simulate(rpc, probe);
      op.probeAfter = probeAfter;
      if (probeAfter.revert?.startsWith(UNAUTHORIZED)) stop('an executor-only call from the account still reverts Unauthorized');
      op.result = 'GRANTED';
      save();
    }
  } finally {
    evidence.finishedAt = new Date().toISOString();
    save();
    for (const r of Object.values(rpcs)) r.destroy();
    console.log(JSON.stringify({ mode, out: args.out ? path.relative(ROOT, args.out) : undefined, peers: evidence.peers.map((p) => `${p.network} ${p.contract}: ${p.accountHoldsRole}`),
      operations: evidence.operations.map((o) => ({ target: o.target, result: o.result, to: o.to, txHash: o.txHash, block: o.blockNumber, nonce: o.nonce, gasLimit: o.gasLimit,
        gasUsed: o.gasUsed, baseFeeGwei: o.baseFeeGwei, maxFeePerGasGwei: o.maxFeePerGasGwei, feeWei: o.feeWei, expectedFeeWei: o.expectedFeeWei, balanceWei: o.balanceWei,
        reserveWei: o.reserveWei, probe: o.probe, probeBefore: o.probeBefore, probeAfter: o.probeAfter })) },
      (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  }
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
