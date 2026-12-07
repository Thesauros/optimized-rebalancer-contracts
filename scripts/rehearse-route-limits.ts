/**
 * Route limits fork rehearsal: runs the unsigned plan of prepare-route-limits.ts, unchanged, on anvil
 * forks of Base, Arbitrum and Ethereum as the impersonated Timelock owner, then proves the result.
 * Local forks only: every transaction goes to a 127.0.0.1 anvil, no key exists anywhere.
 *
 *   CROSSCHAIN_PROFILE=stand npm run rehearse:route-limits -- [--out <evidence.json>]
 *
 * Steps: start three anvil forks (ports ROUTE_LIMITS_ANVIL_PORTS, default 8620,8621,8622); record
 * the state; show that a full-size transfer is refused by the live limits; queue every call; show
 * that a call cannot run early, without the Timelock or from another sender; warp past the ETA;
 * execute the spokes, then the hub; check every postcondition, that nothing else changed, and that
 * a full-size transfer now passes the limits while one unit more does not.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { AbiCoder, Contract, Interface, JsonRpcProvider, ZeroHash, getAddress, id as hashOf, keccak256, toQuantity } from 'ethers';
import { fullNetworks, routeId, routeVersion, trustsPeer } from '../deploy/crosschain/registry';
import { CHAINS, RPC_ENV, loadManifest, type ChainKey } from './prepare-c01-adapter-replacement';
import { CHANGE, CONFIGURE_ROUTE, prepareRouteLimits, type LimitCall } from './prepare-route-limits';
import { cleanError } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ROLES = { ADMIN: '0x' + '00'.repeat(32), EXECUTOR: keccak256(Buffer.from('EXECUTOR_ROLE')), GUARDIAN: keccak256(Buffer.from('GUARDIAN_ROLE')) };
const ROUTE = '(address adapter,uint64 dstChainId,address dstAgent,uint16 maxFeeBps,bool enabled,uint128 maxPerTransfer,uint128 capacity,uint128 refillPerSecond,uint128 level,uint64 updatedAt)';
const AGENT_ABI = [
  'function getTimelock() view returns(address)', 'function nonce() view returns(uint256)', 'function asset() view returns(address)',
  'function strategy() view returns(address)', 'function vault() view returns(address)', 'function paused(uint8) view returns(bool)',
  'function idle() view returns(uint256)', 'function strategyShares() view returns(uint256)',
  'function hasRole(bytes32,address) view returns(bool)', 'function isAdapter(address) view returns(bool)', 'function isPeer(uint64,address) view returns(bool)',
  `function getRoute(bytes32) view returns(${ROUTE})`,
  'function getSent(bytes32) view returns((bytes32 routeId,uint64 dstChainId,uint64 sentAt,uint128 amount,uint128 minReceive,uint128 writtenDown))',
  'function bridgeOut(bytes32,uint256,uint256,bytes32) payable returns(bytes32)',
  `function ${CONFIGURE_ROUTE}`,
];
const VAULT_ABI = ['function pushToAgent(uint256)', 'function hasRole(bytes32,address) view returns(bool)'];
const ACCOUNTANT_ABI = ['function latestAccepted() view returns(uint64 tickId,(uint64 referenceTime,uint64 committedAt,uint64 hubBlock,uint8 status,uint8 flags,uint128 rateBid,uint128 rateOffer,uint128 navBid,uint128 navOffer,bytes32 navHash) tick)',
  'function chainSendAllowed(uint64) view returns(bool)'];
/** Custom errors a probe can meet, by selector. */
const ERRORS = Object.fromEntries(['InvalidInput()', 'InvalidConfig()', 'Unauthorized()', 'RouteDisabled()', 'LimitExceeded()', 'InsufficientIdle()', 'SendsHalted()',
  'Timelock__Unauthorized()', 'Timelock__InvalidTimestamp()', 'Timelock__NotQueued()', 'Timelock__StillLocked()', 'Timelock__Expired()', 'Timelock__ExecutionFailed()',
  'OwnableUnauthorizedAccount(address)'].map((e) => [hashOf(e).slice(0, 10), e.slice(0, e.indexOf('('))]));
const agentIface = new Interface(AGENT_ABI);
const coder = AbiCoder.defaultAbiCoder();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Local = { key: ChainKey; url: string; rpc: JsonRpcProvider; anvil: ChildProcess; forkBlock: number; forkTimestamp: number };
const executed: { chain: ChainKey; step: string; description: string; from: string; to: string; hash: string; gasUsed: string }[] = [];
const checks: { chain: ChainKey | 'all'; label: string; ok: boolean; detail?: string }[] = [];
const check = (chain: ChainKey | 'all', label: string, ok: boolean, detail?: string) => checks.push({ chain, label, ok, ...(detail ? { detail } : {}) });

async function startFork(key: ChainKey, port: number): Promise<Local> {
  const upstream = process.env[RPC_ENV[key]];
  if (!upstream) throw new Error(`${RPC_ENV[key]} is required`);
  const anvil = spawn('anvil', ['--fork-url', upstream, '--port', String(port), '--host', '127.0.0.1', '--no-storage-caching',
    '--retries', '10', '--timeout', '60000', '--silent'], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  const rpc = new JsonRpcProvider(url, Number(fullNetworks()[key].chainId), { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await rpc.send('anvil_nodeInfo', []);
      break;
    } catch {
      if (i > 120 || anvil.exitCode !== null) throw new Error(`${key}: anvil fork on port ${port} did not start`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const block = await rpc.getBlock('latest');
  return { key, url, rpc, anvil, forkBlock: block!.number, forkTimestamp: block!.timestamp };
}

async function sendAs(l: Local, step: string, tx: { from: string; to: string; data: string; description: string }) {
  if (!l.url.startsWith('http://127.0.0.1:')) throw new Error('rehearsal sends only to a local anvil fork');
  await l.rpc.send('anvil_impersonateAccount', [tx.from]);
  const hash: string = await l.rpc.send('eth_sendTransaction', [{ from: tx.from, to: tx.to, data: tx.data, value: '0x0' }]);
  let receipt = await l.rpc.getTransactionReceipt(hash);
  for (let i = 0; !receipt && i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    receipt = await l.rpc.getTransactionReceipt(hash);
  }
  if (!receipt) throw new Error(`${l.key} ${step}: ${tx.description} not mined (${hash})`);
  if (receipt.status !== 1) throw new Error(`${l.key} ${step}: ${tx.description} reverted (${hash})`);
  executed.push({ chain: l.key, step, description: tx.description, from: tx.from, to: tx.to, hash, gasUsed: receipt.gasUsed.toString() });
  return receipt;
}

/** `ok`, or the name of the custom error an eth_call reverted with. `time` overrides block.timestamp. */
async function probe(l: Local, tx: { from: string; to: string; data: string }, time?: number): Promise<string> {
  try {
    await l.rpc.send('eth_call', [{ from: tx.from, to: tx.to, data: tx.data }, 'latest', ...(time === undefined ? [] : [{}, { time: toQuantity(time) }])]);
    return 'ok';
  } catch (e) {
    const x = e as { data?: unknown; error?: { data?: unknown }; info?: { error?: { data?: unknown } } };
    const data = [x.data, x.error?.data, x.info?.error?.data].find((d) => typeof d === 'string' && /^0x[0-9a-fA-F]{8}/.test(d)) as string | undefined;
    return data ? ERRORS[data.slice(0, 10).toLowerCase()] ?? `revert ${data.slice(0, 10)}` : `revert without data: ${cleanError(e).slice(0, 120)}`;
  }
}
/** A `bridgeOut` along `route` with the lowest minReceive the route's fee cap allows. */
function bridgeOut(from: string, agent: string, route: string, amount: bigint, maxFeeBps: number) {
  const minReceive = (amount * BigInt(10_000 - maxFeeBps) + 9_999n) / 10_000n;
  return { from, to: agent, data: agentIface.encodeFunctionData('bridgeOut', [route, amount, minReceive, ZeroHash]) };
}

/** Everything the limit change must leave as it was (apart from the three limit fields, listed separately). */
async function agentState(l: Local) {
  const m = loadManifest(l.key);
  const entry = fullNetworks()[l.key];
  const a = new Contract(m.contracts.ChainAgent, AGENT_ABI, l.rpc);
  const nonce = Number(await a.nonce());
  const peers: Record<string, boolean> = {};
  const routes: Record<string, Record<string, string | boolean | number>> = {};
  for (const k of CHAINS) {
    if (k === l.key) continue;
    const peer = fullNetworks()[k];
    peers[`${k}:${loadManifest(k).contracts.ChainAgent}`] = await a.isPeer(peer.chainId, loadManifest(k).contracts.ChainAgent);
    if (!trustsPeer(entry, peer)) continue;
    for (let v = 1; v <= routeVersion(entry, peer.chainId); v++) {
      const r = await a.getRoute(routeId(entry.chainId, peer.chainId, v));
      routes[`${k}:v${v}`] = { adapter: r.adapter, dstChainId: r.dstChainId.toString(), dstAgent: r.dstAgent, maxFeeBps: Number(r.maxFeeBps), enabled: r.enabled,
        maxPerTransfer: r.maxPerTransfer.toString(), capacity: r.capacity.toString(), refillPerSecond: r.refillPerSecond.toString(),
        level: r.level.toString(), updatedAt: r.updatedAt.toString() };
    }
  }
  const sent: Record<string, string[]> = {};
  for (let n = 1; n <= nonce; n++) {
    const transfer = keccak256(coder.encode(['uint256', 'address', 'uint256'], [entry.chainId, m.contracts.ChainAgent, n]));
    const s = await a.getSent(transfer);
    sent[transfer] = [s.routeId, s.dstChainId, s.sentAt, s.amount, s.minReceive, s.writtenDown].map(String);
  }
  const roles: Record<string, boolean> = {};
  for (const [name, role] of Object.entries(ROLES)) roles[name] = await a.hasRole(role, m.deployer);
  return {
    nonce, asset: await a.asset(), strategy: await a.strategy(), vault: await a.vault(), timelock: await a.getTimelock(),
    implementation: getAddress('0x' + (await l.rpc.getStorage(m.contracts.ChainAgent, IMPL_SLOT)).slice(-40)),
    paused: [await a.paused(0), await a.paused(1)], idle: (await a.idle()).toString(), strategyShares: (await a.strategyShares()).toString(),
    roles, peers, routes, sent, adapterTrusted: await a.isAdapter(m.contracts.CctpV2Adapter),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args[0] !== '--out' || args.length !== 2)) throw new Error('usage: rehearse-route-limits.ts [--out <evidence.json>]');
  if (!args[1]) throw new Error('--out <evidence.json> is required: the evidence belongs to one dated change under changes/');
  const out = path.resolve(args[1]);
  const ports = (process.env.ROUTE_LIMITS_ANVIL_PORTS ?? '8620,8621,8622').split(',').map(Number);
  const reg = fullNetworks();
  const forks = {} as Record<ChainKey, Local>;
  try {
    for (const [i, k] of CHAINS.entries()) forks[k] = await startFork(k, ports[i]);
    const urls = Object.fromEntries(CHAINS.map((k) => [k, forks[k].url])) as Record<ChainKey, string>;
    const manifests = Object.fromEntries(CHAINS.map((k) => [k, loadManifest(k)])) as Record<ChainKey, ReturnType<typeof loadManifest>>;
    const hub = CHAINS.find((k) => reg[k].role === 'hub')!;
    const spokes = CHAINS.filter((k) => k !== hub);

    // the plan and the owner's gas as the forked chains have them, before the forks fund the owner
    const draft = await prepareRouteLimits(urls);
    const statuses = [{ stage: 'draft on the fresh forks', status: draft.status, blockers: draft.blockers, warnings: draft.warnings }];
    check('all', 'the plan is signable', draft.status === 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW', draft.blockers.join('; '));
    const eta = draft.plans[hub].timelock.eta;
    check('all', 'one ETA for every chain', CHAINS.every((k) => draft.plans[k].timelock.eta === eta), String(eta));
    const ownerGas = draft.gas;
    for (const k of CHAINS) await forks[k].rpc.send('anvil_setBalance', [manifests[k].deployer, toQuantity(10n ** 19n)]);
    const before = Object.fromEntries(await Promise.all(CHAINS.map(async (k) => [k, await agentState(forks[k])])));

    // The hub refuses to send while its last Tick is older than maxTickAge, and the warp below ages
    // it. Hub probes therefore run at a block time just after that Tick: same state, fresh Tick.
    const accountant = new Contract(manifests[hub].contracts.TickAccountant, ACCOUNTANT_ABI, forks[hub].rpc);
    const hubTime = Number((await accountant.latestAccepted()).tick.committedAt) + 60;
    const timeOf = (k: ChainKey) => (k === hub ? hubTime : undefined);
    const probes: { chain: ChainKey; route: string; stage: string; amount: string; result: string }[] = [];
    const sendProbe = async (k: ChainKey, c: LimitCall, stage: string, amount: bigint) => {
      const result = await probe(forks[k], bridgeOut(manifests[k].deployer, manifests[k].contracts.ChainAgent, c.route.id, amount, c.after.maxFeeBps), timeOf(k));
      probes.push({ chain: k, route: `${c.route.src} -> ${c.route.dst}`, stage, amount: amount.toString(), result });
      return result;
    };

    for (const k of CHAINS) {
      const m = manifests[k];
      check(k, 'the executor used by the probes holds EXECUTOR_ROLE on the agent', before[k].roles.EXECUTOR, m.deployer);
      for (const c of draft.plans[k].calls) {
        check(k, `Timelock call uses the signature form: ${c.signature}`, c.signature === CONFIGURE_ROUTE && c.queue.data.length > 10);
        check(k, `before: ${c.route.src} -> ${c.route.dst} refuses ${c.after.maxPerTransfer} units with LimitExceeded`,
          (await sendProbe(k, c, 'before', BigInt(c.after.maxPerTransfer))) === 'LimitExceeded', probes[probes.length - 1].result);
        const direct = await probe(forks[k], { from: m.deployer, to: m.contracts.ChainAgent, data: hashOf(CONFIGURE_ROUTE).slice(0, 10) + c.data.slice(2) });
        check(k, `configureRoute sent by the owner without the Timelock reverts (${c.route.dst})`, direct === 'Unauthorized', direct);
        const stranger = await probe(forks[k], { ...c.queue, from: m.contracts.ChainAgent });
        check(k, `queue from an address that is not the Timelock owner reverts (${c.route.dst})`, stranger === 'OwnableUnauthorizedAccount', stranger);
        const unqueued = await probe(forks[k], c.execute);
        check(k, `execute of an operation that is not queued reverts (${c.route.dst})`, unqueued === 'Timelock__NotQueued', unqueued);
        await sendAs(forks[k], 'queue', { ...c.queue, description: `queue ${c.description}` });
      }
    }

    const queuedPlan = await prepareRouteLimits(urls, { eta });
    statuses.push({ stage: 'every call queued', status: queuedPlan.status, blockers: queuedPlan.blockers, warnings: queuedPlan.warnings });
    for (const k of CHAINS) {
      const ids = (p: typeof draft) => p.plans[k].calls.map((c) => c.transactionId).join();
      check(k, 'regenerating with the same ETA reproduces the operation ids', ids(queuedPlan) === ids(draft));
      check(k, 'every call reads queued and not yet executable', queuedPlan.plans[k].calls.every((c) => c.queued && !c.executable && !c.done));
      for (const c of queuedPlan.plans[k].calls) {
        const early = await probe(forks[k], c.execute);
        check(k, `execute before the ETA reverts (${c.route.dst})`, early === 'Timelock__StillLocked', early);
      }
      check(k, 'queueing changes no agent state', JSON.stringify(await agentState(forks[k])) === JSON.stringify(before[k]));
    }

    for (const k of CHAINS) {
      const now = (await forks[k].rpc.getBlock('latest'))!.timestamp;
      await forks[k].rpc.send('evm_increaseTime', [eta - now + 1]);
      await forks[k].rpc.send('evm_mine', []);
    }
    const ready = await prepareRouteLimits(urls, { eta });
    statuses.push({ stage: 'past the ETA', status: ready.status, blockers: ready.blockers, warnings: ready.warnings });
    for (const k of CHAINS) check(k, 'past the ETA every call reads executable', ready.plans[k].calls.every((c) => c.queued && c.executable && !c.done));
    check(hub, 'hub calls report their return routes as not yet at the target', ready.plans[hub].calls.every((c) => c.returnRoute?.atTarget === false));

    // the documented order: spokes first, then the hub
    for (const k of spokes) for (const c of ready.plans[k].calls) await sendAs(forks[k], 'execute', { ...c.execute, description: `execute ${c.description}` });
    const spokesDone = await prepareRouteLimits(urls, { eta });
    statuses.push({ stage: 'spokes executed', status: spokesDone.status, blockers: spokesDone.blockers, warnings: spokesDone.warnings });
    for (const k of spokes) check(k, 'spoke call reads done and no longer queued', spokesDone.plans[k].calls.every((c) => c.done && !c.queued));
    check(hub, 'hub calls now report their return routes at the target', spokesDone.plans[hub].calls.every((c) => c.returnRoute?.atTarget === true));
    for (const c of spokesDone.plans[hub].calls) await sendAs(forks[hub], 'execute', { ...c.execute, description: `execute ${c.description}` });
    const final = await prepareRouteLimits(urls, { eta });
    statuses.push({ stage: 'every call executed', status: final.status, blockers: final.blockers, warnings: final.warnings });
    check('all', 'the plan reads applied', final.status === 'APPLIED_NOTHING_TO_DO' && CHAINS.every((k) => final.plans[k].calls.every((c) => c.done && !c.queued)));

    // postconditions and preservation
    const after = Object.fromEntries(await Promise.all(CHAINS.map(async (k) => [k, await agentState(forks[k])])));
    for (const k of CHAINS) {
      const m = manifests[k];
      const agent = new Contract(m.contracts.ChainAgent, AGENT_ABI, forks[k].rpc);
      const now = BigInt((await forks[k].rpc.getBlock('latest'))!.timestamp);
      for (const c of draft.plans[k].calls) {
        const r = await agent.getRoute(c.route.id);
        const peer = reg[c.route.dst];
        check(k, `route ${k} -> ${c.route.dst}: enabled, endpoints and fee cap unchanged, limits = registry`,
          r.enabled && same(r.adapter, m.contracts.CctpV2Adapter) && same(r.dstAgent, manifests[c.route.dst].contracts.ChainAgent) && r.dstChainId === peer.chainId &&
          Number(r.maxFeeBps) === c.after.maxFeeBps && r.maxPerTransfer.toString() === c.after.maxPerTransfer &&
          r.capacity.toString() === c.after.capacity && r.refillPerSecond.toString() === c.after.refillPerSecond,
          `${r.maxPerTransfer} / ${r.capacity} / ${r.refillPerSecond}`);
        const level = r.level + (now - r.updatedAt) * r.refillPerSecond;
        check(k, `route ${k} -> ${c.route.dst}: the bucket reads full`, level >= r.capacity, `stored level ${r.level}, last used ${r.updatedAt}`);
      }
      // only the three limit fields of the current routes changed
      const b = structuredClone(before[k]) as Awaited<ReturnType<typeof agentState>>;
      for (const c of draft.plans[k].calls) Object.assign(b.routes[`${c.route.dst}:v${c.route.version}`], { maxPerTransfer: c.after.maxPerTransfer, capacity: c.after.capacity, refillPerSecond: c.after.refillPerSecond });
      const a = after[k] as typeof b;
      const diff = (Object.keys(b) as (keyof typeof b)[]).filter((f) => JSON.stringify(b[f]) !== JSON.stringify(a[f]));
      check(k, 'every other agent field unchanged (nonce, transfers, roles, strategy, vault, timelock, implementation, pauses, balances, peers, adapter, old routes, bucket level)',
        diff.length === 0, diff.join(','));
    }

    // a full-size transfer now passes the limits; one unit more does not
    const hubAgent = new Contract(manifests[hub].contracts.ChainAgent, AGENT_ABI, forks[hub].rpc);
    const full = BigInt(draft.plans[hub].calls[0].after.maxPerTransfer);
    const idle: bigint = await hubAgent.idle();
    let pushed = 0n;
    if (idle < full) {
      // give the hub agent the amount from the vault's free cash, the way the executor would
      const vault = new Contract(manifests[hub].contracts.EpochVault, VAULT_ABI, forks[hub].rpc);
      check(hub, 'the executor holds EXECUTOR_ROLE on the vault', await vault.hasRole(ROLES.EXECUTOR, manifests[hub].deployer));
      pushed = full - idle;
      await sendAs(forks[hub], 'functional', { from: manifests[hub].deployer, to: manifests[hub].contracts.EpochVault,
        data: new Interface(VAULT_ABI).encodeFunctionData('pushToAgent', [pushed]), description: `pushToAgent ${pushed} units from the vault's free cash` });
    }
    for (const k of CHAINS) {
      const agent = new Contract(manifests[k].contracts.ChainAgent, AGENT_ABI, forks[k].rpc);
      const have: bigint = await agent.idle();
      for (const c of draft.plans[k].calls) {
        const amount = BigInt(c.after.maxPerTransfer);
        const expected = have >= amount ? 'ok' : 'InsufficientIdle';
        const result = await sendProbe(k, c, 'after', amount);
        check(k, `after: ${c.route.src} -> ${c.route.dst} passes the limits for ${amount} units (${expected === 'ok' ? 'the whole send simulates, CCTP burn included' : 'stops only at the idle balance'})`,
          result === expected, result);
        const above = await sendProbe(k, c, 'after', amount + 1n);
        check(k, `after: ${c.route.src} -> ${c.route.dst} refuses ${amount + 1n} units with LimitExceeded`, above === 'LimitExceeded', above);
      }
    }
    check(hub, 'the hub send simulated in full for both routes', probes.filter((p) => p.chain === hub && p.stage === 'after' && p.result === 'ok').length === draft.plans[hub].calls.length);

    const evidence = {
      change: CHANGE, kind: 'fork rehearsal (anvil forks, impersonated owner, no keys, nothing broadcast)',
      generatedAt: new Date().toISOString(),
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
      workingTreeDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim()),
      forks: Object.fromEntries(CHAINS.map((k) => [k, { upstream: `anvil --fork-url $${RPC_ENV[k]}`, forkBlock: forks[k].forkBlock, forkTimestamp: forks[k].forkTimestamp }])),
      eta, etaIso: new Date(eta * 1000).toISOString(),
      ownerGasOnTheForkedChains: { note: 'read before the forks set the owner balance to 10 ETH; the rehearsal does not prove the live balance is enough', ...ownerGas },
      hubProbeTime: { blockTime: hubTime, note: 'hub probes run as eth_call with block.timestamp just after the last accepted Tick; the warp makes that Tick stale and the hub then refuses every send' },
      functionalPush: { units: pushed.toString(), note: 'pushToAgent on the hub fork after the postcondition checks, so the full send can simulate' },
      planStatuses: statuses,
      operations: CHAINS.flatMap((k) => draft.plans[k].calls.map((c) => ({ network: k, route: `${c.route.src} -> ${c.route.dst}`, transactionId: c.transactionId,
        target: c.target, signature: c.signature, args: c.args, before: c.before, after: c.after }))),
      executed, probes, checks,
      summary: { checks: checks.length, failed: checks.filter((c) => !c.ok).map((c) => `${c.chain}: ${c.label}${c.detail ? ` (${c.detail})` : ''}`) },
      stateBefore: before, stateAfter: after,
    };
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    console.log(JSON.stringify({ out, checks: checks.length, failed: evidence.summary.failed,
      gas: executed.map((e) => `${e.chain} ${e.step} ${e.gasUsed}`) }, null, 2));
    if (evidence.summary.failed.length) process.exitCode = 1;
  } finally {
    for (const k of CHAINS) {
      forks[k]?.rpc.destroy();
      forks[k]?.anvil.kill();
    }
  }
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
