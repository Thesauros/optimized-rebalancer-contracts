/**
 * Route limits: unsigned Timelock plans that bring the live ChainAgent routes of the Base hub,
 * Arbitrum and Ethereum to the limits in deploy/crosschain/registry.ts. Read-only: no signer exists
 * here and every RPC request passes the read-only allowlist of ReadOnlyRpc. The owner signs.
 *
 *   CROSSCHAIN_PROFILE=stand npm run prepare:route-limits -- \
 *     [--eta <unix>] [--eta-base <unix>] [--eta-arbitrum <unix>] [--eta-mainnet <unix>] [--out <dir>]
 *
 * The plan holds one `ChainAgent.configureRoute` per live route, queued and executed through that
 * chain's Timelock in the signature form (CFG-7). It changes the volume limits and nothing else:
 * route endpoints, the fee cap and the enabled flag must already be what the manifests and the
 * registry say, and the tool refuses on any difference instead of correcting it.
 *
 * A Timelock operation id contains its ETA. Without --eta the tool picks one ETA for every chain
 * (latest chain time + delay + 1 h), so the queue transactions must land within that hour. Re-run
 * with the ETA of a queued plan to read the same operations back with their live state (`queued`,
 * `executable`, `done`); a chain queued later gets its own --eta-<chain>.
 *
 * Order: queue everywhere, then after the ETA execute the spoke routes first and the hub routes
 * last. A hub route raised before its return route lets capital reach a spoke faster than it can
 * come back.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Contract, ZeroAddress, getAddress, keccak256, toQuantity } from 'ethers';
import { PROFILE, currentRouteId, fullNetworks, routeVersion, trustsPeer, type RouteLimits } from '../deploy/crosschain/registry';
import { CHAINS, RPC_ENV, delayedCall, loadManifest, type ChainKey, type DelayedCall } from './prepare-c01-adapter-replacement';
import { ReadOnlyRpc, cleanError, writeBundle } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
export const CHANGE = 'crosschain-route-limits';
export const CONFIGURE_ROUTE = 'configureRoute(bytes32,bool,uint16,uint128,uint128,uint128)';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** How long after generation the queue transactions may still land. */
const ETA_MARGIN = 3600;
/** `Timelock.GRACE_PERIOD`: a queued operation expires this long after its ETA. */
const GRACE_PERIOD = 14 * 86_400;
const UINT128_MAX = (1n << 128n) - 1n;
/**
 * Upper bound for one `Timelock.execute` of `configureRoute`, used only to tell the owner whether
 * the balance covers the remaining transactions. The fork rehearsal of 2026-12-04 measured 65 801
 * gas for an execute and 59 929 for a queue.
 */
const EXECUTE_GAS_BOUND = 100_000n;

const AGENT_ABI = [
  'function getTimelock() view returns(address)',
  'function getRoute(bytes32) view returns((address adapter,uint64 dstChainId,address dstAgent,uint16 maxFeeBps,bool enabled,uint128 maxPerTransfer,uint128 capacity,uint128 refillPerSecond,uint128 level,uint64 updatedAt))',
];
const TIMELOCK_ABI = ['function owner() view returns(address)', 'function delay() view returns(uint256)',
  'function queued(bytes32) view returns(bool)'];

type Manifest = ReturnType<typeof loadManifest>;
export type Limits = { maxFeeBps: number; maxPerTransfer: string; capacity: string; refillPerSecond: string };
export type RouteState = {
  dst: ChainKey; dstChainId: string; version: number; id: string;
  adapter: string; dstAgent: string; enabled: boolean;
  live: Limits & { level: string; updatedAt: number };
  /** The registry's limits for this route under CROSSCHAIN_PROFILE. */
  target: Limits;
};
export type LimitsSnapshot = {
  key: ChainKey; chainId: number; role: 'hub' | 'spoke'; profile: string;
  block: number; blockHash: string; timestamp: number;
  agent: string; implementation: string; implementationRuntimeHash: string;
  timelock: string; timelockOwner: string; timelockDelay: number;
  /** Governance EOA: Timelock owner in the stand profile. */
  governance: string; governanceCode: string;
  manifest: { adapter: string; implementation: string; implementationRuntimeHash: string };
  routes: RouteState[];
};
export type LimitCall = DelayedCall & {
  route: { src: ChainKey; dst: ChainKey; id: string; version: number };
  before: Limits; after: Limits;
  /** The live route already carries `after`. */
  done: boolean;
  /** Queued, past its ETA and `Timelock.execute` simulates successfully (filled from chain state). */
  executable: boolean;
  /** Hub routes only: the spoke's route back. Execute the hub route once this one is at its target. */
  returnRoute?: { network: ChainKey; id: string; atTarget: boolean };
  /** Copy-paste form for the owner; append `--rpc-url <rpc>` and the signer flags. */
  cast: { queue: string; execute: string; cancel: string };
};
export type EtaOptions = { eta?: number; etaByChain?: Partial<Record<ChainKey, number>> };

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const limitsOf = (l: RouteLimits): Limits => ({ maxFeeBps: l.maxFeeBps, maxPerTransfer: l.maxPerTransfer.toString(),
  capacity: l.capacity.toString(), refillPerSecond: l.refillPerSecond.toString() });
const volumeEqual = (a: Limits, b: Limits) => a.maxPerTransfer === b.maxPerTransfer && a.capacity === b.capacity && a.refillPerSecond === b.refillPerSecond;
const atTarget = (r: RouteState) => volumeEqual(r.live, r.target) && r.live.maxFeeBps === r.target.maxFeeBps;
const iso = (t: number) => new Date(t * 1000).toISOString();
/** 6-decimal asset units as a decimal string, for descriptions only. */
function usdc(units: string): string {
  const v = BigInt(units);
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${v / 1_000_000n}${frac ? '.' + frac : ''}`;
}

function assertTarget(key: ChainKey, dst: ChainKey, t: Limits) {
  const [per, cap, refill] = [BigInt(t.maxPerTransfer), BigInt(t.capacity), BigInt(t.refillPerSecond)];
  if (per <= 0n || refill <= 0n || per > UINT128_MAX || cap > UINT128_MAX || refill > UINT128_MAX) {
    throw new Error(`${key}: registry limits for the route to ${dst} are out of range`);
  }
  // `_consume` refuses any amount above the bucket level, so a bucket smaller than one transfer
  // makes the per-transfer limit unreachable
  if (cap < per) throw new Error(`${key}: registry capacity for the route to ${dst} is below maxPerTransfer; a full-size transfer could never pass`);
  if (!Number.isInteger(t.maxFeeBps) || t.maxFeeBps < 0 || t.maxFeeBps >= 10_000) throw new Error(`${key}: registry fee cap for the route to ${dst} is invalid`);
}

/**
 * Pure plan builder. Throws on drift that makes the plan unsafe; a chain whose governance key still
 * carries code (CFG-1) gets a blocker and no transactions.
 */
export function buildRouteLimitsPlan(snapshots: Record<ChainKey, LimitsSnapshot>, options: EtaOptions = {}) {
  const registry = fullNetworks();
  const hubs = CHAINS.filter((k) => registry[k].role === 'hub');
  if (hubs.length !== 1) throw new Error('the plan needs exactly one hub among its chains');
  const hub = hubs[0];
  for (const key of CHAINS) {
    const s = snapshots[key];
    const entry = registry[key];
    if (!s || s.key !== key || BigInt(s.chainId) !== entry.chainId || s.role !== entry.role) throw new Error(`${key}: snapshot identity differs from the registry`);
    if (s.profile !== PROFILE) throw new Error(`${key}: manifest profile ${s.profile} differs from CROSSCHAIN_PROFILE=${PROFILE}; the target limits would be wrong`);
    if (!same(s.timelockOwner, s.governance)) throw new Error(`${key}: the Timelock owner is not the governance EOA; this plan assumes the stand's single key`);
    if (!same(s.implementation, s.manifest.implementation) || s.implementationRuntimeHash !== s.manifest.implementationRuntimeHash) {
      throw new Error(`${key}: ChainAgent implementation differs from the manifest`);
    }
    if (!Number.isSafeInteger(s.timelockDelay) || s.timelockDelay < 1800 || s.timelockDelay > 30 * 86_400) throw new Error(`${key}: invalid Timelock delay`);
    const expected = CHAINS.filter((k) => k !== key && trustsPeer(entry, registry[k]));
    if (s.routes.length !== expected.length || expected.some((k) => !s.routes.some((r) => r.dst === k))) {
      throw new Error(`${key}: snapshot routes differ from the registry's hub <-> spoke routes`);
    }
    for (const r of s.routes) {
      const peer = registry[r.dst];
      const want = entry.routes[peer.chainId.toString()];
      if (!want) throw new Error(`${key}: the registry has no route to ${r.dst}`);
      if (r.version !== routeVersion(entry, peer.chainId) || r.id !== currentRouteId(entry, peer.chainId) || r.dstChainId !== peer.chainId.toString()) {
        throw new Error(`${key}: snapshot route to ${r.dst} is not the registry's current route`);
      }
      if (!same(r.adapter, s.manifest.adapter) || !same(r.dstAgent, snapshots[r.dst]?.agent)) throw new Error(`${key}: live route to ${r.dst} differs from the manifests`);
      if (!r.enabled) throw new Error(`${key}: the route to ${r.dst} is disabled and configureRoute would enable it again; resolve that first`);
      if (JSON.stringify(r.target) !== JSON.stringify(limitsOf(want))) throw new Error(`${key}: snapshot target for the route to ${r.dst} differs from the registry`);
      assertTarget(key, r.dst, r.target);
      if (r.live.maxFeeBps !== r.target.maxFeeBps) {
        throw new Error(`${key}: live fee cap ${r.live.maxFeeBps} bps on the route to ${r.dst} differs from the registry's ${r.target.maxFeeBps}; this plan changes volume limits only`);
      }
    }
  }

  const common = Math.max(...CHAINS.map((k) => snapshots[k].timestamp + snapshots[k].timelockDelay)) + ETA_MARGIN;
  const etaOf = (key: ChainKey) => options.etaByChain?.[key] ?? options.eta ?? common;

  function chainPlan(key: ChainKey) {
    const s = snapshots[key];
    const gov = getAddress(s.governance);
    const eta = etaOf(key);
    if (!Number.isSafeInteger(eta) || eta <= 0) throw new Error(`${key}: invalid ETA ${eta}`);
    const blockers = s.governanceCode === '0x' ? []
      : [`CFG-1: governance EOA carries code ${s.governanceCode} on ${key}; clear the EIP-7702 delegation before signing anything`];
    const calls: LimitCall[] = s.routes.map((r) => {
      const t = r.target;
      const live: Limits = { maxFeeBps: r.live.maxFeeBps, maxPerTransfer: r.live.maxPerTransfer, capacity: r.live.capacity, refillPerSecond: r.live.refillPerSecond };
      const c = delayedCall(s.timelock, gov, s.agent, CONFIGURE_ROUTE,
        [r.id, true, t.maxFeeBps, BigInt(t.maxPerTransfer), BigInt(t.capacity), BigInt(t.refillPerSecond)], eta,
        `route ${key} -> ${r.dst} v${r.version} ${r.id}: per transfer ${usdc(live.maxPerTransfer)} -> ${usdc(t.maxPerTransfer)} USDC, ` +
        `bucket ${usdc(live.capacity)} -> ${usdc(t.capacity)} USDC, refill ${live.refillPerSecond} -> ${t.refillPerSecond} units/s, fee cap ${t.maxFeeBps} bps and enabled unchanged`);
      const back = key === hub ? snapshots[r.dst].routes.find((x) => x.dst === hub) : undefined;
      if (key === hub && !back) throw new Error(`${r.dst}: no route back to the hub`);
      const timelockCall = (method: string) => `cast send ${s.timelock} "${method}(address,uint256,string,bytes,uint256)" ${s.agent} 0 "${CONFIGURE_ROUTE}" ${c.data} ${eta}`;
      return {
        ...c, route: { src: key, dst: r.dst, id: r.id, version: r.version }, before: live, after: t, done: atTarget(r), executable: false,
        ...(back ? { returnRoute: { network: r.dst, id: back.id, atTarget: atTarget(back) } } : {}),
        cast: { queue: timelockCall('queue'), execute: timelockCall('execute'), cancel: timelockCall('cancel') },
      };
    });
    return {
      network: key, chainId: s.chainId, role: s.role, snapshot: s,
      signer: `Timelock owner ${gov}`,
      blockers, ready: blockers.length === 0,
      timelock: { address: s.timelock, delay: s.timelockDelay, eta, etaIso: iso(eta),
        queueNotAfter: eta - s.timelockDelay, queueNotAfterIso: iso(eta - s.timelockDelay),
        executeNotAfter: eta + GRACE_PERIOD, executeNotAfterIso: iso(eta + GRACE_PERIOD) },
      calls: blockers.length ? [] : calls,
      withheld: blockers.length ? calls.length : 0,
      postconditions: s.routes.map((r) => `getRoute(${r.id}) on ${s.agent}: enabled, adapter ${r.adapter}, dstAgent ${r.dstAgent}, maxFeeBps ${r.target.maxFeeBps}, ` +
        `maxPerTransfer ${r.target.maxPerTransfer}, capacity ${r.target.capacity}, refillPerSecond ${r.target.refillPerSecond}; level and updatedAt as before`),
    };
  }
  const plans = Object.fromEntries(CHAINS.map((k) => [k, chainPlan(k)])) as Record<ChainKey, ReturnType<typeof chainPlan>>;
  const spokes = CHAINS.filter((k) => k !== hub);
  return {
    status: planStatus(plans, snapshots),
    mode: 'READ_ONLY_NO_SIGNING_NO_BROADCAST', change: CHANGE, profile: PROFILE, hub,
    blockers: CHAINS.flatMap((k) => plans[k].blockers.map((b) => `${k}: ${b}`)),
    warnings: [] as string[],
    order: [
      `Queue: every call's \`queue\` transaction, any order, each before its chain's queueNotAfter`,
      `After the ETA: execute on the spokes first (${spokes.join(', ')}), in any order`,
      `Then execute the ${hub} calls; each waits until its returnRoute reads atTarget (regenerate with the same ETA to check)`,
      'Then ship an ops build made from this registry: until then the monitor reports the route limits as a critical difference',
    ],
    plans,
  };
}

function planStatus(plans: Record<ChainKey, { blockers: string[] }>, snapshots: Record<ChainKey, LimitsSnapshot>) {
  if (CHAINS.every((k) => snapshots[k].routes.every(atTarget))) return 'APPLIED_NOTHING_TO_DO' as const;
  if (CHAINS.some((k) => plans[k].blockers.length)) return 'DRAFT_NOT_SIGNABLE' as const;
  return 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW' as const;
}

/** Reads one chain at one block. */
export async function snapshotLimits(rpc: ReadOnlyRpc, key: ChainKey, manifests: Record<ChainKey, Manifest>): Promise<LimitsSnapshot> {
  const reg = fullNetworks();
  const entry = reg[key];
  const m = manifests[key];
  if (m.network !== key || m.chainId !== entry.chainId.toString() || m.role !== entry.role) throw new Error(`${key}: manifest identity mismatch`);
  if (BigInt(await rpc.send('eth_chainId', [])) !== entry.chainId) throw new Error(`${key}: RPC serves another chain`);
  const block = await rpc.getBlock('latest');
  if (!block?.hash) throw new Error(`${key}: no canonical snapshot block`);
  const at = { blockTag: block.number };
  const agentAddr = getAddress(m.contracts.ChainAgent);
  const agent = new Contract(agentAddr, AGENT_ABI, rpc);
  const implementation = getAddress('0x' + (await rpc.getStorage(agentAddr, IMPL_SLOT, block.number)).slice(-40));
  const timelock = getAddress(await agent.getTimelock(at));
  if (!same(timelock, m.contracts.Timelock)) throw new Error(`${key}: agent Timelock differs from the manifest`);
  const tl = new Contract(timelock, TIMELOCK_ABI, rpc);
  const [timelockOwner, delay, implCode, governanceCode] = await Promise.all([tl.owner(at), tl.delay(at),
    rpc.getCode(implementation, block.number), rpc.getCode(m.deployer, block.number)]);

  const routes: RouteState[] = [];
  for (const peerKey of CHAINS) {
    if (peerKey === key) continue;
    const peer = reg[peerKey];
    const version = routeVersion(entry, peer.chainId);
    const id = currentRouteId(entry, peer.chainId);
    const r = await agent.getRoute(id, at);
    if (!trustsPeer(entry, peer)) {
      if (r.adapter !== ZeroAddress) throw new Error(`${key}: unexpected spoke <-> spoke route to ${peerKey}`);
      continue;
    }
    const limits = entry.routes[peer.chainId.toString()];
    if (!limits) throw new Error(`${key}: registry has no route to ${peerKey}`);
    if (r.adapter === ZeroAddress) throw new Error(`${key}: no live route to ${peerKey} under the registry's current id ${id}`);
    routes.push({
      dst: peerKey, dstChainId: r.dstChainId.toString(), version, id, adapter: getAddress(r.adapter), dstAgent: getAddress(r.dstAgent), enabled: r.enabled,
      live: { maxFeeBps: Number(r.maxFeeBps), maxPerTransfer: r.maxPerTransfer.toString(), capacity: r.capacity.toString(),
        refillPerSecond: r.refillPerSecond.toString(), level: r.level.toString(), updatedAt: Number(r.updatedAt) },
      target: limitsOf(limits),
    });
  }
  // registry routes to chains without a manifest (Monad) must not exist on chain: this plan would not cover them
  for (const [other, net] of Object.entries(reg)) {
    if ((CHAINS as readonly string[]).includes(other) || !entry.routes[net.chainId.toString()]) continue;
    const r = await agent.getRoute(currentRouteId(entry, net.chainId), at);
    if (r.adapter !== ZeroAddress) throw new Error(`${key}: live route to ${other}, which this plan does not cover`);
  }
  return {
    key, chainId: Number(entry.chainId), role: entry.role, profile: m.profile, block: block.number, blockHash: block.hash, timestamp: block.timestamp,
    agent: agentAddr, implementation, implementationRuntimeHash: keccak256(implCode),
    timelock, timelockOwner: getAddress(timelockOwner), timelockDelay: Number(delay),
    governance: getAddress(m.deployer), governanceCode: governanceCode.toLowerCase(),
    manifest: { adapter: getAddress(m.contracts.CctpV2Adapter), implementation: getAddress(m.contracts.ChainAgentImplementation),
      implementationRuntimeHash: m.codehashes.ChainAgentImplementation },
    routes,
  };
}

export async function prepareRouteLimits(urls: Record<ChainKey, string>, inputs: EtaOptions = {}, root = ROOT) {
  const manifests = Object.fromEntries(CHAINS.map((k) => [k, loadManifest(k, root)])) as Record<ChainKey, Manifest>;
  const rpcs = Object.fromEntries(CHAINS.map((k) => [k, new ReadOnlyRpc(urls[k], Number(fullNetworks()[k].chainId),
    { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 })])) as Record<ChainKey, ReadOnlyRpc>;
  try {
    const snapshots = {} as Record<ChainKey, LimitsSnapshot>;
    for (const k of CHAINS) snapshots[k] = await snapshotLimits(rpcs[k], k, manifests);
    const plan = buildRouteLimitsPlan(snapshots, inputs);
    const gas = {} as Record<ChainKey, Record<string, string | boolean>>;
    // Timelock state of every operation, a simulation of what can run now, and the owner's gas
    for (const k of CHAINS) {
      const s = snapshots[k];
      const p = plan.plans[k];
      const tl = new Contract(s.timelock, TIMELOCK_ABI, rpcs[k]);
      const tag = toQuantity(s.block);
      let queueGas = 0n;
      let pending = 0n;
      for (const c of p.calls) {
        c.queued = await tl.queued(c.transactionId, { blockTag: s.block });
        if (c.done) continue;
        pending += 1n;
        if (c.queued) {
          if (s.timestamp >= c.eta) c.executable = await rpcs[k].send('eth_call', [{ ...c.execute, value: '0x0' }, tag]).then(() => true, () => false);
          continue;
        }
        if (c.eta < s.timestamp + s.timelockDelay) {
          plan.warnings.push(`${k}: ${c.transactionId} is not queued and its ETA ${iso(c.eta)} is closer than the Timelock delay, so queue would revert; ` +
            `regenerate without --eta-${k} to get a new operation for it`);
          continue;
        }
        await rpcs[k].send('eth_call', [{ ...c.queue, value: '0x0' }, tag]);
        queueGas += BigInt(await rpcs[k].send('eth_estimateGas', [{ ...c.queue, value: '0x0' }, tag]));
      }
      const [balance, gasPrice] = await Promise.all([rpcs[k].send('eth_getBalance', [s.governance, tag]), rpcs[k].send('eth_gasPrice', [])]);
      const need = (queueGas + pending * EXECUTE_GAS_BOUND) * BigInt(gasPrice);
      gas[k] = { owner: s.governance, balanceWei: BigInt(balance).toString(), gasPriceWei: BigInt(gasPrice).toString(),
        queueGasEstimate: queueGas.toString(), executeGasBound: (pending * EXECUTE_GAS_BOUND).toString(), estimatedCostWei: need.toString(),
        note: 'execution gas at the current gas price; an L2 adds its L1 data fee on top', sufficient: BigInt(balance) >= need };
      if (BigInt(balance) < need) {
        plan.warnings.push(`${k}: the owner holds ${BigInt(balance)} wei and the remaining queue and execute transactions need about ${need} wei at the current gas price; top it up first`);
      }
      const head = await rpcs[k].getBlock(s.block);
      if (head?.hash !== s.blockHash) throw new Error(`${k}: snapshot block reorged; regenerate`);
    }
    return { ...plan, gas };
  } finally {
    for (const k of CHAINS) rpcs[k].destroy();
  }
}

export function parseArgs(args: string[]) {
  const values = ['--eta', ...CHAINS.map((k) => `--eta-${k}`), '--out'];
  for (let i = 0; i < args.length; i += 2) {
    if (!values.includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`unsupported argument ${args[i]}; this tool only reads chain state and cannot sign or send`);
    }
  }
  const option = (k: string) => { const i = args.indexOf(k); return i < 0 ? undefined : args[i + 1]; };
  const unix = (k: string) => {
    const v = option(k);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new Error(`${k} must be unix seconds`);
    return Number(v);
  };
  const etaByChain = Object.fromEntries(CHAINS.map((k) => [k, unix(`--eta-${k}`)]).filter(([, v]) => v !== undefined)) as Partial<Record<ChainKey, number>>;
  return { eta: unix('--eta'), etaByChain, out: option('--out') };
}

export function writePlanBundle(out: string, plan: Awaited<ReturnType<typeof prepareRouteLimits>>, root = ROOT) {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  writeBundle(out, {
    ...Object.fromEntries(CHAINS.map((k) => [`${k}.json`, plan.plans[k]])),
    'manifest.json': { change: CHANGE, generatedAt: new Date().toISOString(), status: plan.status, mode: plan.mode, profile: plan.profile,
      blockers: plan.blockers, warnings: plan.warnings, order: plan.order, gas: plan.gas,
      operations: CHAINS.flatMap((k) => plan.plans[k].calls.map((c) => ({ network: k, route: `${c.route.src} -> ${c.route.dst}`, transactionId: c.transactionId,
        eta: c.eta, etaIso: iso(c.eta), queued: c.queued, executable: c.executable, done: c.done }))),
      sourceCommit: git('rev-parse', 'HEAD'), workingTreeDirty: Boolean(git('status', '--porcelain')),
      preparationScriptHash: keccak256(fs.readFileSync(__filename)) },
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const urls = {} as Record<ChainKey, string>;
  for (const k of CHAINS) {
    const url = process.env[RPC_ENV[k]];
    if (!url) throw new Error(`${RPC_ENV[k]} is required`);
    urls[k] = url;
  }
  const plan = await prepareRouteLimits(urls, args);
  const out = path.resolve(args.out ?? path.join(ROOT, 'deployments/plans', `${CHANGE}-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  writePlanBundle(out, plan);
  console.log(JSON.stringify({ status: plan.status, out, blockers: plan.blockers, warnings: plan.warnings,
    operations: CHAINS.flatMap((k) => plan.plans[k].calls.map((c) => ({ network: k, route: `${c.route.src} -> ${c.route.dst}`, transactionId: c.transactionId,
      etaIso: iso(c.eta), queued: c.queued, executable: c.executable, done: c.done }))) }, null, 2));
  if (plan.blockers.length) process.exitCode = 2;
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
