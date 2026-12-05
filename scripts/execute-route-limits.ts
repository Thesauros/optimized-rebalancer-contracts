/**
 * Route limits: sends the queue or the execute transactions of a prepare-route-limits.ts plan bundle
 * as the Timelock owner, each one behind the checks below. The only script of this change that signs.
 *
 * Authorization. FIX-BRIEF 0.1 keeps agents away from keys. On 2026-12-05 the owner raised the
 * limit to 100 000 USDC per transfer, as a second step after the 25 000 USDC of 2026-12-04, and,
 * asked who sends the new operations, chose a one-off exception for exactly eight transactions:
 * `Timelock.queue` and `Timelock.execute` of
 * `configureRoute(routeId, true, 10, 100 000 USDC, 100 000 USDC, 1 157 407)` on the four live routes,
 * signed with DEPLOYER_PRIVATE_KEY. AUTHORIZED is that decision. The tool refuses every other
 * target, function, value or limit; sending anything else takes a new owner decision and an edit here.
 *
 * The eight transactions of the first step (25 000 USDC) are a separate authorization. They are
 * sent with this script as it stands on branch ops/crosschain-route-limits-20261204, and this
 * version refuses them. It also refuses to execute a route's 100 000 USDC operation while that
 * route's 25 000 USDC operation is still queued (`supersedes`): run afterwards, the older
 * operation would lower the limit again.
 *
 *   CROSSCHAIN_PROFILE=stand npm run execute:route-limits -- --plan <bundle dir> --step queue|execute \
 *     --routes base-arbitrum,arbitrum-base [--broadcast --out <evidence.json>] [--max-base-fee-gwei <n>]
 *
 * Without --broadcast nothing is signed: the run checks, simulates and prices each transaction, and
 * its RPC allowlist holds no send method. With --broadcast it sends one transaction at a time, in
 * the order of --routes, and stops at the first that fails or does not confirm. It never resends.
 * Execute the spokes in one run and the hub in the next: the hub check reads the plan made at the
 * start of its run.
 *
 * Before each transaction: the bundle's call is byte for byte what a fresh read of the chains plans
 * for the same ETA (prepareRouteLimits repeats every drift check); AUTHORIZED covers it; the key is
 * the Timelock owner's and that account carries no code; for a queue the operation is not queued yet
 * and the ETA still leaves the Timelock delay plus a margin; for an execute it is queued, past the
 * ETA, inside the grace period, the first-step operation it supersedes is no longer queued, and a
 * hub route waits for its return route (spokes first); the
 * transaction simulates; the base fee is under the cap; the balance covers gas limit x fee cap; no
 * other transaction of the account is pending. After it: the receipt, the Timelock event with the
 * same id, target, signature, data and ETA, `queued(id)`, and the route as the chain now has it.
 *
 * --fork-test swaps the key for anvil's impersonation of the owner (with --broadcast: on the forks).
 * It runs only against three 127.0.0.1 anvil forks and reads no key.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  AbiCoder, Contract, Interface, JsonRpcProvider, JsonRpcSigner, Wallet, formatUnits, keccak256, parseUnits,
  type JsonRpcPayload, type Signer,
} from 'ethers';
import { CHAINS, RPC_ENV, type ChainKey } from './prepare-c01-adapter-replacement';
import { CHANGE, CONFIGURE_ROUTE, prepareRouteLimits, type LimitCall } from './prepare-route-limits';
import { cleanError } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
const GRACE_PERIOD = 14 * 86_400;

/**
 * `supersedes`: the id of the route's first-step operation (25 000 USDC, queued on 2026-12-05 with
 * ETA `eta`). The execute step waits until the Timelock no longer holds it.
 */
type Route = { network: ChainKey; chainId: bigint; timelock: string; agent: string; routeId: string; supersedes: { id: string; eta: number } };
/** The first step's limits, kept only to derive and test the `supersedes` ids. Not authorized here. */
export const FIRST_STEP_ARGS = { enabled: true, maxFeeBps: 10n, maxPerTransfer: 25_000_000_000n, capacity: 25_000_000_000n, refillPerSecond: 289_351n };
/** The owner's decisions as data. See the header. */
export const AUTHORIZED = {
  decision: 'Owner, 2026-12-05: 100 000 USDC per cross-chain transfer, as a second step after the 25 000 USDC operations, and the agent sends the ' +
    'four queue and the four execute transactions of that step with DEPLOYER_PRIVATE_KEY, a one-off exception to FIX-BRIEF 0.1',
  signer: '0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D',
  keyEnv: 'DEPLOYER_PRIVATE_KEY',
  signature: CONFIGURE_ROUTE,
  args: { enabled: true, maxFeeBps: 10n, maxPerTransfer: 100_000_000_000n, capacity: 100_000_000_000n, refillPerSecond: 1_157_407n },
  routes: {
    'base-arbitrum': { network: 'base', chainId: 8453n, timelock: '0x540cAab5492014084502c1dB6F15644eedCa87ee', agent: '0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83',
      routeId: '0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866',
      supersedes: { id: '0x203461ced7291b25a09586c37a62a7b31ded07b7b981bfa272796a2caf69f738', eta: 1_796_549_400 } },
    'base-mainnet': { network: 'base', chainId: 8453n, timelock: '0x540cAab5492014084502c1dB6F15644eedCa87ee', agent: '0x3BAf244cAB9a35F75e5F606704Ad7A9D09C16B83',
      routeId: '0xbbe60cde613646e3f796335d009912739dce6d174b1da48915f65ea238312e51',
      supersedes: { id: '0x04ee0f91b6542f36aad8e057dd3f25c2e58e7c1a8337c67f88ad3ece46d00276', eta: 1_796_549_400 } },
    'arbitrum-base': { network: 'arbitrum', chainId: 42161n, timelock: '0x5383077e9BD3D476ab52d257f552Caa6C8Ebb948', agent: '0x10DaB1A9BB794A53849D295fF08768345888Ddd9',
      routeId: '0x2dcc1dcc7e55819b608e2566486da07e448664e4263fe38e21c3d0687791fdc0',
      supersedes: { id: '0xb62ad11a8eeeafc80c0982720b71ab0d2b859a369a6cd4dd6ced57d6195f3397', eta: 1_796_549_400 } },
    'mainnet-base': { network: 'mainnet', chainId: 1n, timelock: '0x7a5Ae7F0a2FE2F555b92C2e237381c04040F60Bc', agent: '0x0f273129689D44e7cB87995A8C64FBEb1CECdFB4',
      routeId: '0x9c181a9871ca0f703b7dc3c0b7cb44912056e7b087e4ffe63d464420fc07f9ab',
      supersedes: { id: '0xb4e3338799d2d13b5815040f4ef2e882768b09a80bba271e90a6a1af984e1e58', eta: 1_796_562_000 } },
  } as Record<string, Route>,
};
export type Step = 'queue' | 'execute';

/**
 * Per-chain sending policy, fees in gwei. maxFeePerGas is the larger of `feeCapPct` percent of the
 * base fee and `minFeeCapGwei`, plus the tip. The floor is there for Base, where the ops services
 * send from the same account every hour: a transaction stuck under a rising base fee would hold
 * their nonces. A cap costs nothing unless the base fee reaches it.
 */
const POLICY: Record<ChainKey, { maxBaseFeeGwei: string; tipMinGwei: string; tipMaxGwei: string; feeCapPct: bigint; minFeeCapGwei: string; gasBufferPct: bigint;
  confirmations: number; waitMs: number; extraFeeWei: bigint }> = {
  // extraFeeWei: allowance for the OP-stack L1 data fee, which is charged outside gas limit x gas price
  base: { maxBaseFeeGwei: '2', tipMinGwei: '0.01', tipMaxGwei: '1', feeCapPct: 200n, minFeeCapGwei: '0.5', gasBufferPct: 130n, confirmations: 5, waitMs: 180_000, extraFeeWei: 20_000_000_000_000n },
  arbitrum: { maxBaseFeeGwei: '2', tipMinGwei: '0', tipMaxGwei: '0.1', feeCapPct: 200n, minFeeCapGwei: '0.3', gasBufferPct: 150n, confirmations: 10, waitMs: 180_000, extraFeeWei: 0n },
  mainnet: { maxBaseFeeGwei: '15', tipMinGwei: '0.05', tipMaxGwei: '3', feeCapPct: 150n, minFeeCapGwei: '0', gasBufferPct: 130n, confirmations: 3, waitMs: 900_000, extraFeeWei: 0n },
};

const ROUTE = '(address adapter,uint64 dstChainId,address dstAgent,uint16 maxFeeBps,bool enabled,uint128 maxPerTransfer,uint128 capacity,uint128 refillPerSecond,uint128 level,uint64 updatedAt)';
const TIMELOCK = new Interface([
  'function queue(address target,uint256 value,string signature,bytes data,uint256 timestamp) returns(bytes32)',
  'function execute(address target,uint256 value,string signature,bytes data,uint256 timestamp) payable returns(bytes)',
  'function owner() view returns(address)', 'function delay() view returns(uint256)', 'function queued(bytes32) view returns(bool)',
  'event Queued(bytes32 indexed txId,address indexed target,uint256 value,string signature,bytes data,uint256 timestamp)',
  'event Executed(bytes32 indexed txId,address indexed target,uint256 value,string signature,bytes data,uint256 timestamp)',
]);
const AGENT = new Interface([
  `function getRoute(bytes32) view returns(${ROUTE})`,
  'event RouteConfigured(bytes32 indexed routeId,bool enabled,uint16 maxFeeBps,uint128 maxPerTransfer,uint128 capacity,uint128 refillPerSecond)',
]);
const ARG_TYPES = ['bytes32', 'bool', 'uint16', 'uint128', 'uint128', 'uint128'];
const coder = AbiCoder.defaultAbiCoder();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const iso = (t: number) => new Date(t * 1000).toISOString();
const gwei = (v: bigint) => formatUnits(v, 'gwei');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type PlanCall = Pick<LimitCall, 'target' | 'signature' | 'data' | 'eta' | 'transactionId' | 'queue' | 'execute'>;

/** Throws unless `call[step]` is one of the eight authorized transactions for the route `name`. Pure. */
export function assertAuthorized(name: string, step: Step, call: PlanCall): void {
  const route = Object.prototype.hasOwnProperty.call(AUTHORIZED.routes, name) ? AUTHORIZED.routes[name] : undefined;
  const fail = (what: string): never => { throw new Error(`${name} ${step}: ${what}; the owner's authorization does not cover this transaction`); };
  if (!route) return fail('not one of the authorized routes');
  if (step !== 'queue' && step !== 'execute') return fail('not an authorized step');
  const tx = call[step];
  if (!tx) return fail('the plan has no such transaction');
  if (!same(tx.from, AUTHORIZED.signer)) fail(`sender ${tx.from} is not the governance account`);
  if (!same(tx.to, route.timelock)) fail(`recipient ${tx.to} is not the chain's Timelock`);
  if (BigInt(tx.value) !== 0n) fail('the transaction carries value');
  let parsed: ReturnType<Interface['parseTransaction']> = null;
  try { parsed = TIMELOCK.parseTransaction({ data: tx.data }); } catch { /* not a Timelock call */ }
  if (!parsed || parsed.name !== step) return fail(`the calldata is not Timelock.${step}`);
  const [target, value, signature, data, timestamp] = parsed.args as unknown as [string, bigint, string, string, bigint];
  if (!same(target, route.agent)) fail(`target ${target} is not the chain's ChainAgent`);
  if (value !== 0n) fail('the queued call carries value');
  if (signature !== AUTHORIZED.signature) fail(`signature "${signature}" is not ${AUTHORIZED.signature}`);
  const a = AUTHORIZED.args;
  const expected = coder.encode(ARG_TYPES, [route.routeId, a.enabled, a.maxFeeBps, a.maxPerTransfer, a.capacity, a.refillPerSecond]);
  if (!same(data, expected)) fail('configureRoute arguments differ from the authorized route id and limits');
  if (!Number.isSafeInteger(call.eta) || call.eta <= 0 || timestamp !== BigInt(call.eta)) fail('the ETA in the calldata differs from the plan');
  const tuple = [route.agent, 0n, AUTHORIZED.signature, expected, BigInt(call.eta)];
  if (!same(tx.data, TIMELOCK.encodeFunctionData(step, tuple))) fail('the calldata is not the canonical encoding of this call');
  const id = keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], tuple));
  if (call.transactionId !== id) fail(`operation id ${call.transactionId} is not the id of this call`);
  if (!same(call.target, route.agent) || call.signature !== AUTHORIZED.signature || !same(call.data, expected)) fail('the plan fields differ from the calldata');
}

export function parseArgs(argv: string[]) {
  const flags = ['--broadcast', '--fork-test'];
  const values = ['--plan', '--step', '--routes', '--out', '--max-base-fee-gwei', '--min-queue-margin'];
  const got: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (Object.prototype.hasOwnProperty.call(got, a)) throw new Error(`${a} given twice`);
    if (flags.includes(a)) got[a] = 'true';
    else if (values.includes(a) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) got[a] = argv[++i];
    else throw new Error(`unsupported argument ${a}`);
  }
  const step = got['--step'];
  if (step !== 'queue' && step !== 'execute') throw new Error('--step queue|execute is required');
  if (!got['--plan']) throw new Error('--plan <bundle dir> is required');
  const routes = (got['--routes'] ?? '').split(',').filter(Boolean);
  const known = Object.keys(AUTHORIZED.routes);
  if (!routes.length || routes.some((r) => !known.includes(r)) || new Set(routes).size !== routes.length) {
    throw new Error(`--routes takes a comma-separated list of ${known.join(', ')}, each once`);
  }
  const broadcast = got['--broadcast'] === 'true';
  if (broadcast && !got['--out']) throw new Error('--broadcast needs --out <evidence.json>');
  if (got['--max-base-fee-gwei'] !== undefined && !/^\d+(\.\d+)?$/.test(got['--max-base-fee-gwei'])) throw new Error('--max-base-fee-gwei must be a number of gwei');
  if (got['--min-queue-margin'] !== undefined && !/^\d+$/.test(got['--min-queue-margin'])) throw new Error('--min-queue-margin must be whole seconds');
  return { plan: path.resolve(got['--plan']), step: step as Step, routes, broadcast, forkTest: got['--fork-test'] === 'true',
    out: got['--out'] ? path.resolve(got['--out']) : undefined, maxBaseFeeGwei: got['--max-base-fee-gwei'],
    minQueueMargin: Number(got['--min-queue-margin'] ?? 300) };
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
const routeView = (r: any) => ({ adapter: r.adapter as string, dstChainId: r.dstChainId.toString() as string, dstAgent: r.dstAgent as string, maxFeeBps: Number(r.maxFeeBps),
  enabled: r.enabled as boolean, maxPerTransfer: r.maxPerTransfer.toString() as string, capacity: r.capacity.toString() as string,
  refillPerSecond: r.refillPerSecond.toString() as string, level: r.level.toString() as string, updatedAt: Number(r.updatedAt) });
type RouteView = ReturnType<typeof routeView>;
/** The route fields no transfer changes: everything but the bucket level and its timestamp. */
const settings = (r: RouteView) => JSON.stringify([r.adapter, r.dstChainId, r.dstAgent, r.maxFeeBps, r.enabled, r.maxPerTransfer, r.capacity, r.refillPerSecond]);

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

  // ---- the bundle, and the same plan read fresh from the chains --------------------------------
  const manifest = readJson(path.join(args.plan, 'manifest.json'));
  if (manifest.change !== CHANGE) throw new Error(`the bundle belongs to ${manifest.change}, not ${CHANGE}`);
  const bundle = Object.fromEntries(CHAINS.map((k) => [k, readJson(path.join(args.plan, `${k}.json`))])) as Record<ChainKey, any>;
  const etaByChain = Object.fromEntries(CHAINS.map((k) => [k, bundle[k].timelock.eta])) as Record<ChainKey, number>;
  const live = await prepareRouteLimits(urls, { etaByChain });
  if (live.blockers.length) throw new Error(`the live plan has blockers: ${live.blockers.join('; ')}`);

  const selected = args.routes.map((name) => {
    const route = AUTHORIZED.routes[name];
    const find = (calls: LimitCall[]) => calls.filter((c) => c.route.id === route.routeId);
    const [planned, fresh] = [find(bundle[route.network].calls), find(live.plans[route.network].calls)];
    if (planned.length !== 1 || fresh.length !== 1) throw new Error(`${name}: the bundle or the live plan does not hold exactly one call for this route`);
    for (const c of [planned[0], fresh[0]]) assertAuthorized(name, args.step, c);
    for (const f of ['target', 'signature', 'data', 'eta', 'transactionId', 'queue', 'execute'] as const) {
      if (JSON.stringify(planned[0][f]) !== JSON.stringify(fresh[0][f])) throw new Error(`${name}: bundle field ${f} differs from the plan the chains give now; regenerate the bundle`);
    }
    return { name, route, call: planned[0], state: fresh[0] };
  });

  // ---- providers and the signer ----------------------------------------------------------------
  const sendMethods = mode === 'broadcast' ? ['eth_sendRawTransaction'] : mode === 'fork-test' ? ['anvil_nodeInfo', 'anvil_impersonateAccount', 'eth_sendTransaction']
    : args.forkTest ? ['anvil_nodeInfo'] : [];
  const rpcs = {} as Record<ChainKey, GuardedRpc>;
  for (const k of new Set(selected.map((s) => s.route.network))) rpcs[k] = new GuardedRpc(urls[k], Number(live.plans[k].chainId), sendMethods);
  let wallet: Wallet | undefined;
  if (!args.forkTest) {
    const raw = process.env[AUTHORIZED.keyEnv];
    if (!raw) throw new Error(`${AUTHORIZED.keyEnv} is required`);
    wallet = new Wallet(raw.startsWith('0x') ? raw : `0x${raw}`);
    if (!same(wallet.address, AUTHORIZED.signer)) throw new Error(`${AUTHORIZED.keyEnv} is the key of ${wallet.address}, not of the governance account ${AUTHORIZED.signer}`);
  }
  const signerOf = async (k: ChainKey): Promise<Signer> => {
    if (wallet) return wallet.connect(rpcs[k]);
    await rpcs[k].send('anvil_impersonateAccount', [AUTHORIZED.signer]);
    return new JsonRpcSigner(rpcs[k], AUTHORIZED.signer);
  };

  const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  const evidence = {
    change: CHANGE, kind: `Timelock ${args.step} of the route-limit plan`, mode, authorization: AUTHORIZED.decision, signer: AUTHORIZED.signer,
    startedAt: new Date().toISOString(), finishedAt: '',
    plan: { bundle: path.relative(ROOT, args.plan), generatedAt: manifest.generatedAt, sourceCommit: manifest.sourceCommit, workingTreeDirty: manifest.workingTreeDirty },
    runner: { sourceCommit: git('rev-parse', 'HEAD'), workingTreeDirty: Boolean(git('status', '--porcelain')), scriptHash: keccak256(fs.readFileSync(__filename)) },
    operations: [] as Record<string, unknown>[],
  };
  const save = () => {
    if (!args.out) return;
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(`${args.out}.tmp`, JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    fs.renameSync(`${args.out}.tmp`, args.out);
  };

  try {
    for (const s of selected) {
      const { name, route, call, state } = s;
      const k = route.network;
      const rpc = rpcs[k];
      const policy = POLICY[k];
      const tx = call[args.step];
      const op: Record<string, unknown> = { route: name, network: k, chainId: Number(route.chainId), step: args.step, transactionId: call.transactionId,
        eta: call.eta, etaIso: iso(call.eta), to: tx.to, data: tx.data, result: '' };
      evidence.operations.push(op);
      const stop = (why: string): never => { op.result = `REFUSED: ${why}`; throw new Error(`${name} ${args.step}: ${why}`); };

      if (BigInt(await rpc.send('eth_chainId', [])) !== route.chainId) stop('the RPC serves another chain');
      if (args.forkTest) await rpc.send('anvil_nodeInfo', []);
      const timelock = new Contract(route.timelock, TIMELOCK, rpc);
      const agent = new Contract(route.agent, AGENT, rpc);
      if (!same(await timelock.owner(), AUTHORIZED.signer)) stop('the governance account is not the Timelock owner');
      if ((await rpc.getCode(AUTHORIZED.signer)) !== '0x') stop('the governance account carries code (CFG-1)');
      const [delay, head] = [Number(await timelock.delay()), await rpc.getBlock('latest')];
      if (!head || head.baseFeePerGas == null) return stop('the latest block has no base fee');
      const queuedNow: boolean = await timelock.queued(call.transactionId);
      if (queuedNow !== state.queued) stop('queued(id) changed while this run was reading; run again');

      // ---- state of the operation --------------------------------------------------------------
      if (state.done) { op.result = 'SKIPPED: the route already carries the target limits'; save(); continue; }
      if (args.step === 'queue') {
        if (queuedNow) { op.result = 'SKIPPED: already queued'; save(); continue; }
        const margin = call.eta - (head.timestamp + delay);
        if (margin < args.minQueueMargin) stop(`the ETA ${iso(call.eta)} leaves ${margin} s over the Timelock delay, under the ${args.minQueueMargin} s margin; regenerate the plan with a later ETA`);
        op.queueMarginSeconds = margin;
      } else {
        if (!queuedNow) stop('the operation is not queued');
        if (head.timestamp < call.eta) stop(`locked until ${iso(call.eta)}; the chain is at ${iso(head.timestamp)}`);
        if (head.timestamp > call.eta + GRACE_PERIOD) stop('the operation expired');
        if (await timelock.queued(route.supersedes.id)) {
          stop(`the first-step operation ${route.supersedes.id} of this route (25 000 USDC, ETA ${iso(route.supersedes.eta)}) is still queued; ` +
            'execute it first, or have the owner cancel it: run after this one it would lower the limit again');
        }
        if (state.returnRoute && !state.returnRoute.atTarget) stop(`the return route on ${state.returnRoute.network} is not at the target yet; execute the spoke first`);
        if (!state.executable) stop('Timelock.execute does not simulate');
      }

      // ---- simulation, gas, fee, balance, nonce ------------------------------------------------
      const request = { from: AUTHORIZED.signer, to: tx.to, data: tx.data };
      const returned = await rpc.call(request);
      if (args.step === 'queue' && returned !== call.transactionId) stop(`the simulated queue returns ${returned}, not the operation id`);
      const gasLimit = (BigInt(await rpc.estimateGas(request)) * policy.gasBufferPct) / 100n;
      const cap = parseUnits(args.maxBaseFeeGwei ?? policy.maxBaseFeeGwei, 'gwei');
      if (head.baseFeePerGas > cap) stop(`the base fee is ${gwei(head.baseFeePerGas)} gwei, above the cap of ${gwei(cap)} gwei; wait, or pass --max-base-fee-gwei`);
      let tip = BigInt(await rpc.send('eth_maxPriorityFeePerGas', []));
      const [tipMin, tipMax] = [parseUnits(policy.tipMinGwei, 'gwei'), parseUnits(policy.tipMaxGwei, 'gwei')];
      // anvil suggests a flat 1 gwei on every fork; on a live chain a suggestion above the ceiling is a reason to stop
      if (tip > tipMax && !args.forkTest) stop(`the node suggests a priority fee of ${gwei(tip)} gwei, above the ${policy.tipMaxGwei} gwei this tool pays`);
      tip = tip > tipMax ? tipMax : tip < tipMin ? tipMin : tip;
      const [scaled, floor] = [(head.baseFeePerGas * policy.feeCapPct) / 100n, parseUnits(policy.minFeeCapGwei, 'gwei')];
      const maxFeePerGas = (scaled > floor ? scaled : floor) + tip;
      const balance = await rpc.getBalance(AUTHORIZED.signer);
      const reserve = gasLimit * maxFeePerGas + policy.extraFeeWei;
      Object.assign(op, { gasLimit, baseFeeGwei: gwei(head.baseFeePerGas), maxFeePerGasGwei: gwei(maxFeePerGas), maxPriorityFeePerGasGwei: gwei(tip),
        balanceWei: balance, reserveWei: reserve, expectedFeeWei: (gasLimit * 100n / policy.gasBufferPct) * (head.baseFeePerGas + tip) });
      if (balance < reserve) stop(`the balance of ${formatUnits(balance, 18)} ETH is under the ${formatUnits(reserve, 18)} ETH this transaction can reserve`);
      let nonce = await rpc.getTransactionCount(AUTHORIZED.signer, 'pending');
      for (let i = 0; nonce !== (await rpc.getTransactionCount(AUTHORIZED.signer, 'latest')); i++) {
        // another sender shares this account on Base; let its transaction land first
        if (i >= 30) stop('another transaction of the governance account stays pending');
        await sleep(2000);
        nonce = await rpc.getTransactionCount(AUTHORIZED.signer, 'pending');
      }
      op.nonce = nonce;
      const before = routeView(await agent.getRoute(route.routeId));
      op.routeBefore = before;

      if (mode === 'dry-run') { op.result = 'DRY RUN: every check passed; nothing signed'; continue; }

      // ---- send --------------------------------------------------------------------------------
      const signer = await signerOf(k);
      if (!same(await signer.getAddress(), AUTHORIZED.signer)) stop('the signer is not the governance account');
      const sent = await signer.sendTransaction({ to: tx.to, data: tx.data, value: 0n, chainId: route.chainId, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas: tip, type: 2 });
      Object.assign(op, { txHash: sent.hash, sentAt: new Date().toISOString(), result: 'SENT, not confirmed yet' });
      save();
      // an anvil fork mines only when a transaction arrives, so a fork test cannot wait for more blocks
      const receipt = await rpc.waitForTransaction(sent.hash, args.forkTest ? 1 : policy.confirmations, policy.waitMs);
      if (!receipt) return stop(`${sent.hash} has no receipt`);
      const block = await rpc.getBlock(receipt.blockNumber);
      Object.assign(op, { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, blockTime: block ? iso(block.timestamp) : '', status: receipt.status,
        gasUsed: receipt.gasUsed, effectiveGasPriceGwei: gwei(receipt.gasPrice), feeWei: receipt.fee });
      save();
      if (receipt.status !== 1) stop(`${sent.hash} reverted`);

      // ---- what the chain has now --------------------------------------------------------------
      const event = args.step === 'queue' ? 'Queued' : 'Executed';
      const logs = receipt.logs.filter((l) => same(l.address, route.timelock)).map((l) => TIMELOCK.parseLog({ topics: [...l.topics], data: l.data })).filter((l) => l?.name === event);
      const e = logs.length === 1 ? logs[0]!.args : undefined;
      if (!e || e.txId !== call.transactionId || !same(e.target, route.agent) || e.value !== 0n || e.signature !== AUTHORIZED.signature || !same(e.data, call.data) ||
        e.timestamp !== BigInt(call.eta)) stop(`${sent.hash} does not carry exactly one ${event} event of this operation`);
      if ((await timelock.queued(call.transactionId)) !== (args.step === 'queue')) stop(`queued(id) is not ${args.step === 'queue'} after ${sent.hash}`);
      const after = routeView(await agent.getRoute(route.routeId));
      op.routeAfter = after;
      if (args.step === 'queue') {
        if (settings(after) !== settings(before)) stop('the route settings changed across the queue transaction');
      } else {
        const a = AUTHORIZED.args;
        const configured = receipt.logs.filter((l) => same(l.address, route.agent)).map((l) => AGENT.parseLog({ topics: [...l.topics], data: l.data })).filter((l) => l?.name === 'RouteConfigured');
        const c = configured.length === 1 ? configured[0]!.args : undefined;
        if (!c || c.routeId !== route.routeId || c.enabled !== a.enabled || c.maxFeeBps !== a.maxFeeBps || c.maxPerTransfer !== a.maxPerTransfer ||
          c.capacity !== a.capacity || c.refillPerSecond !== a.refillPerSecond) stop(`${sent.hash} does not carry exactly one RouteConfigured event with the authorized limits`);
        const want = { ...before, maxFeeBps: Number(a.maxFeeBps), enabled: a.enabled, maxPerTransfer: a.maxPerTransfer.toString(), capacity: a.capacity.toString(),
          refillPerSecond: a.refillPerSecond.toString() };
        if (settings(after) !== settings(want)) stop('the route does not read the authorized limits with its other settings unchanged');
      }
      op.result = args.step === 'queue' ? 'QUEUED' : 'EXECUTED';
      save();
    }
  } finally {
    evidence.finishedAt = new Date().toISOString();
    save();
    for (const rpc of Object.values(rpcs)) rpc.destroy();
    console.log(JSON.stringify({ mode, step: args.step, out: args.out ? path.relative(ROOT, args.out) : undefined,
      operations: evidence.operations.map((o) => ({ route: o.route, result: o.result, transactionId: o.transactionId, etaIso: o.etaIso, txHash: o.txHash, block: o.blockNumber,
        nonce: o.nonce, gasLimit: o.gasLimit, gasUsed: o.gasUsed, baseFeeGwei: o.baseFeeGwei, maxFeePerGasGwei: o.maxFeePerGasGwei, feeWei: o.feeWei, expectedFeeWei: o.expectedFeeWei,
        balanceWei: o.balanceWei, reserveWei: o.reserveWei, queueMarginSeconds: o.queueMarginSeconds })) },
      (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  }
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
