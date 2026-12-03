/**
 * C-01 fork rehearsal: runs the unsigned plan of prepare-c01-adapter-replacement.ts, unchanged, on
 * anvil forks of Base, Arbitrum and Ethereum as the impersonated owners, then proves the result.
 * Local forks only: every transaction goes to a 127.0.0.1 anvil, no key exists anywhere.
 *
 *   FOUNDRY_PROFILE=release forge build contracts/crosschain/ChainAgent.sol contracts/crosschain/bridges/CctpV2Adapter.sol
 *   CROSSCHAIN_PROFILE=stand node --require ts-node/register/transpile-only scripts/rehearse-c01-adapter-replacement.ts [--out <evidence.json>]
 *
 * Steps: start three anvil forks (ports C01_ANVIL_PORTS, default 8610,8611,8612); simulate WP1 by
 * clearing the governance EOA's EIP-7702 designator; snapshot the state; execute plan steps 1-5 in
 * the order the owner will (deploying the implementation and the adapters from the plan's own
 * creation code), warping past each Timelock's delay; check every postcondition and that nothing
 * else changed; compare ChainAgent storage layouts with the live build (d705dd9); then run
 * test/forking/C01AdapterReplacementRehearsal.t.sol against the forks (real CCTP round trips,
 * forged message, old adapter).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { AbiCoder, Contract, JsonRpcProvider, ZeroAddress, getAddress, keccak256, toQuantity } from 'ethers';
import { fullNetworks, routeId, trustsPeer } from '../deploy/crosschain/registry';
import {
  AGENT_ABI, ADAPTER_ABI, CHAINS, CHANGE, RPC_ENV, loadManifest, prepareC01,
  type ChainKey, type DelayedCall, type PlannedCall,
} from './prepare-c01-adapter-replacement';
import { cleanError } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
const LEGACY_COMMIT = 'd705dd9';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ROLES = { ADMIN: '0x' + '00'.repeat(32), EXECUTOR: keccak256(Buffer.from('EXECUTOR_ROLE')), GUARDIAN: keccak256(Buffer.from('GUARDIAN_ROLE')) };
const VIEW_ABI = [...AGENT_ABI, 'function strategy() view returns(address)', 'function vault() view returns(address)',
  'function paused(uint8) view returns(bool)', 'function idle() view returns(uint256)', 'function strategyShares() view returns(uint256)'];
const coder = AbiCoder.defaultAbiCoder();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Local = { key: ChainKey; url: string; rpc: JsonRpcProvider; anvil: ChildProcess; forkBlock: number; forkTimestamp: number };
const executed: { chain: ChainKey; step: string; description: string; from: string; to: string | null; hash: string; gasUsed: string }[] = [];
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

async function sendAs(l: Local, step: string, tx: { from: string; to: string | null; data: string; description: string }) {
  if (!l.url.startsWith('http://127.0.0.1:')) throw new Error('rehearsal sends only to a local anvil fork');
  await l.rpc.send('anvil_impersonateAccount', [tx.from]);
  const hash: string = await l.rpc.send('eth_sendTransaction', [{ from: tx.from, ...(tx.to ? { to: tx.to } : {}), data: tx.data, value: '0x0' }]);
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

/** Everything the replacement must leave as it was (apart from the intended changes, listed separately). */
async function agentState(l: Local) {
  const m = loadManifest(l.key);
  const entry = fullNetworks()[l.key];
  const a = new Contract(m.contracts.ChainAgent, VIEW_ABI, l.rpc);
  const nonce = Number(await a.nonce());
  const peers: Record<string, boolean> = {};
  const routes: Record<string, unknown> = {};
  for (const k of CHAINS) {
    if (k === l.key) continue;
    const peer = fullNetworks()[k];
    const agent = loadManifest(k).contracts.ChainAgent;
    peers[`${k}:${agent}`] = await a.isPeer(peer.chainId, agent);
    if (trustsPeer(entry, peer)) {
      const r = await a.getRoute(routeId(entry.chainId, peer.chainId, 1));
      routes[k] = { adapter: r.adapter, dstChainId: r.dstChainId.toString(), dstAgent: r.dstAgent, maxFeeBps: Number(r.maxFeeBps), enabled: r.enabled,
        maxPerTransfer: r.maxPerTransfer.toString(), capacity: r.capacity.toString(), refillPerSecond: r.refillPerSecond.toString(),
        level: r.level.toString(), updatedAt: r.updatedAt.toString() };
    }
  }
  const sent: Record<string, unknown> = {};
  for (let n = 1; n <= nonce; n++) {
    const id = keccak256(coder.encode(['uint256', 'address', 'uint256'], [entry.chainId, m.contracts.ChainAgent, n]));
    const s = await a.getSent(id);
    sent[id] = [s.routeId, s.dstChainId, s.sentAt, s.amount, s.minReceive, s.writtenDown].map(String);
  }
  const roles: Record<string, boolean> = {};
  for (const [name, role] of Object.entries(ROLES)) roles[name] = await a.hasRole(role, m.deployer);
  return {
    nonce, asset: await a.asset(), strategy: await a.strategy(), vault: await a.vault(), timelock: await a.getTimelock(),
    paused: [await a.paused(0), await a.paused(1)], idle: (await a.idle()).toString(), strategyShares: (await a.strategyShares()).toString(),
    roles, peers, routes, sent, oldAdapterTrusted: await a.isAdapter(m.contracts.CctpV2Adapter),
  };
}

/** Storage layout (d705dd9 vs this branch) and the d705dd9 runtime, built with the live settings. */
function legacyEvidence() {
  const normalize = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(normalize);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'astId').map(([k, v]) => [k.replace(/\)\d+/g, ')'), normalize(v)]));
    return typeof x === 'string' ? x.replace(/\)\d+/g, ')') : x;
  };
  const inspect = (cwd: string) => JSON.parse(execFileSync('forge', ['inspect', 'contracts/crosschain/ChainAgent.sol:ChainAgent', 'storageLayout', '--json'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c01-legacy-'));
  try {
    execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${LEGACY_COMMIT} contracts remappings.txt | tar -x -C "${tmp}"`]);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmp, 'node_modules'));
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'));
    fs.writeFileSync(path.join(tmp, 'foundry.toml'), "[profile.default]\nsolc_version = '0.8.33'\noptimizer = true\noptimizer_runs = 200\n" +
      "evm_version = 'paris'\nsrc = 'contracts'\nout = 'out'\nlibs = ['node_modules', 'lib']\ncache_path = 'cache_forge'\n");
    const legacy = normalize(inspect(tmp)) as { storage: { label: string; slot: string; offset: number; type: string }[] };
    const current = normalize(inspect(ROOT)) as typeof legacy;
    const identical = JSON.stringify(legacy) === JSON.stringify(current);
    execFileSync('forge', ['build', 'contracts/crosschain/ChainAgent.sol'], { cwd: tmp, stdio: 'ignore' });
    const runtime: string = JSON.parse(fs.readFileSync(path.join(tmp, 'out/ChainAgent.sol/ChainAgent.json'), 'utf8')).deployedBytecode.object;
    return { runtime, layout: {
      command: 'forge inspect contracts/crosschain/ChainAgent.sol:ChainAgent storageLayout --json (astIds stripped)',
      before: `${LEGACY_COMMIT} (live implementation source)`, after: 'this branch', identical,
      normalizedHash: keccak256(Buffer.from(JSON.stringify(current))),
      entries: current.storage.map((e) => `${e.label} slot ${e.slot} +${e.offset} ${e.type}`),
    } };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args[0] !== '--out' || args.length !== 2)) throw new Error('usage: rehearse-c01-adapter-replacement.ts [--out <evidence.json>]');
  const out = path.resolve(args[1] ?? path.join(ROOT, 'changes', CHANGE, 'fork-rehearsal.json'));
  const ports = (process.env.C01_ANVIL_PORTS ?? '8610,8611,8612').split(',').map(Number);
  const forks = {} as Record<ChainKey, Local>;
  try {
    for (const [i, k] of CHAINS.entries()) forks[k] = await startFork(k, ports[i]);
    const urls = Object.fromEntries(CHAINS.map((k) => [k, forks[k].url])) as Record<ChainKey, string>;
    const manifests = Object.fromEntries(CHAINS.map((k) => [k, loadManifest(k)])) as Record<ChainKey, ReturnType<typeof loadManifest>>;

    // WP1 is a precondition: simulate its outcome (the EOA has no code) on every fork
    const wp1: Record<string, string> = {};
    for (const k of CHAINS) {
      const eoa = manifests[k].deployer;
      wp1[k] = await forks[k].rpc.getCode(eoa);
      await forks[k].rpc.send('anvil_setCode', [eoa, '0x']);
      await forks[k].rpc.send('anvil_setBalance', [eoa, toQuantity(10n ** 19n)]);
    }
    const before = Object.fromEntries(await Promise.all(CHAINS.map(async (k) => [k, await agentState(forks[k])])));

    // the live implementation is a build of d705dd9 (code equal apart from the CBOR metadata tail)
    const legacy = legacyEvidence();
    const layout = legacy.layout;
    check('all', 'ChainAgent storage layout identical to the live build', layout.identical);
    const withoutMetadata = (code: string) => {
      const b = Buffer.from(code.slice(2), 'hex');
      return b.subarray(0, b.length - 2 - b.readUInt16BE(b.length - 2)).toString('hex');
    };
    const liveImplementation: Record<string, unknown> = {};
    for (const k of CHAINS) {
      const impl = getAddress('0x' + (await forks[k].rpc.getStorage(manifests[k].contracts.ChainAgent, IMPL_SLOT)).slice(-40));
      const code = await forks[k].rpc.getCode(impl);
      const matches = withoutMetadata(code) === withoutMetadata(legacy.runtime);
      liveImplementation[k] = { address: impl, runtimeHash: keccak256(code), matchesD705dd9BuildWithoutMetadata: matches };
      check(k, `live ChainAgent implementation is a build of ${LEGACY_COMMIT}`, matches && same(impl, manifests[k].contracts.ChainAgentImplementation), impl);
    }

    // draft: steps 1 + deployment of the implementation
    const draft = await prepareC01(urls, { implementation: {}, adapter: {} });
    const statuses = [{ stage: 'draft', status: draft.status, blockers: draft.blockers }];
    for (const k of CHAINS) for (const c of draft.plans[k].steps[0].transactions as PlannedCall[]) await sendAs(forks[k], 'step 1', c);
    const implementation = {} as Record<ChainKey, string>;
    for (const k of CHAINS) {
      const d = draft.plans[k].deployments.implementation;
      const r = await sendAs(forks[k], 'step 2 deploy', { from: d.from, to: null, data: d.data, description: 'deploy ChainAgent implementation' });
      implementation[k] = getAddress(r.contractAddress!);
    }
    const withImpl = await prepareC01(urls, { implementation, adapter: {} });
    statuses.push({ stage: 'implementations deployed, steps 1 done', status: withImpl.status, blockers: withImpl.blockers });
    for (const k of CHAINS) {
      check(k, 'step 1 reported done after execution', (withImpl.plans[k].steps[0].transactions as PlannedCall[]).every((c) => c.done));
      for (const st of [1, 2]) for (const c of withImpl.plans[k].steps[st].transactions as PlannedCall[]) await sendAs(forks[k], `step ${st + 1}`, c);
    }
    const adapter = {} as Record<ChainKey, string>;
    for (const k of CHAINS) {
      const d = withImpl.plans[k].deployments.adapter;
      const r = await sendAs(forks[k], 'step 4 deploy', { from: d.from, to: null, data: d.data, description: 'deploy header-bound CctpV2Adapter' });
      adapter[k] = getAddress(r.contractAddress!);
    }
    const final = await prepareC01(urls, { implementation, adapter });
    statuses.push({ stage: 'adapters deployed, steps 1-3 done (final plan)', status: final.status, blockers: final.blockers });
    check('all', 'final plan is signable once WP1 is done and addresses are known', final.status === 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW', final.blockers.join('; '));
    for (const k of CHAINS) {
      const p = final.plans[k];
      check(k, 'steps 1-3 reported done', [0, 1, 2].every((i) => (p.steps[i].transactions as PlannedCall[]).every((c) => c.done)));
      for (const c of p.steps[3].transactions as PlannedCall[]) await sendAs(forks[k], 'step 4', c);
      for (const c of p.steps[4].transactions as DelayedCall[]) {
        check(k, `Timelock call uses the signature form: ${c.signature}`, c.signature.length > 0 && c.queue.data.length > 10);
        await sendAs(forks[k], 'step 5 queue', { ...c.queue, description: `queue ${c.description}` });
      }
    }
    for (const k of CHAINS) {
      const p = final.plans[k];
      const now = (await forks[k].rpc.getBlock('latest'))!.timestamp;
      const wait = p.timelock.eta - now + 1;
      check(k, 'execution before the ETA reverts', await forks[k].rpc.call({ ...(p.steps[4].transactions as DelayedCall[])[0].execute }).then(() => false, () => true));
      await forks[k].rpc.send('evm_increaseTime', [wait]);
      await forks[k].rpc.send('evm_mine', []);
      for (const c of p.steps[4].transactions as DelayedCall[]) await sendAs(forks[k], 'step 5 execute', { ...c.execute, description: `execute ${c.description}` });
    }

    // postconditions and preservation
    const after = Object.fromEntries(await Promise.all(CHAINS.map(async (k) => [k, await agentState(forks[k])])));
    for (const k of CHAINS) {
      const entry = fullNetworks()[k];
      const m = manifests[k];
      const l = forks[k];
      const agent = new Contract(m.contracts.ChainAgent, VIEW_ABI, l.rpc);
      const ad = new Contract(adapter[k], ADAPTER_ABI, l.rpc);
      const impl = getAddress('0x' + (await l.rpc.getStorage(m.contracts.ChainAgent, IMPL_SLOT)).slice(-40));
      check(k, 'ChainAgent implementation = deployed release build', same(impl, implementation[k]) &&
        keccak256(await l.rpc.getCode(impl)) === final.plans[k].deployments.implementation.expectedRuntimeHash, impl);
      check(k, 'isAdapter(old) == false', !(await agent.isAdapter(m.contracts.CctpV2Adapter)));
      check(k, 'isAdapter(new) == true', await agent.isAdapter(adapter[k]));
      check(k, 'new adapter governance = Timelock', same(await ad.governance(), m.contracts.Timelock));
      check(k, 'new adapter agent = ChainAgent', same(await ad.agent(), m.contracts.ChainAgent));
      for (const peerKey of CHAINS) {
        if (peerKey === k) continue;
        const peer = fullNetworks()[peerKey];
        const remote = await ad.remotes(peer.chainId);
        const peerAgent = manifests[peerKey].contracts.ChainAgent;
        if (trustsPeer(entry, peer)) {
          check(k, `new adapter remote ${peerKey}`, remote.set && same(remote.adapter, adapter[peerKey]) && Number(remote.domain) === peer.cctp.domain);
          check(k, `agent peer ${peerKey} kept`, await agent.isPeer(peer.chainId, peerAgent));
          const limits = entry.routes[peer.chainId.toString()];
          const v1 = await agent.getRoute(routeId(entry.chainId, peer.chainId, 1));
          const v2 = await agent.getRoute(routeId(entry.chainId, peer.chainId, 2));
          check(k, `v1 route ${k}->${peerKey} disabled, endpoints unchanged`, !v1.enabled && same(v1.adapter, m.contracts.CctpV2Adapter) && same(v1.dstAgent, peerAgent));
          check(k, `v2 route ${k}->${peerKey} enabled through the new adapter with registry limits`,
            v2.enabled && same(v2.adapter, adapter[k]) && same(v2.dstAgent, peerAgent) && v2.dstChainId === peer.chainId &&
            Number(v2.maxFeeBps) === limits.maxFeeBps && v2.maxPerTransfer === limits.maxPerTransfer &&
            v2.capacity === limits.capacity && v2.refillPerSecond === limits.refillPerSecond && v2.level === limits.capacity);
        } else {
          check(k, `no adapter remote ${peerKey} (CFG-9)`, !remote.set);
          check(k, `agent peer ${peerKey} removed (CFG-9)`, !(await agent.isPeer(peer.chainId, peerAgent)));
        }
      }
      // only the intended fields changed
      const b = structuredClone(before[k]) as any;
      const a = structuredClone(after[k]) as any;
      for (const r of Object.values(b.routes) as any[]) r.enabled = false;
      for (const key of Object.keys(b.peers)) if (!trustsPeer(entry, fullNetworks()[key.split(':')[0] as ChainKey])) b.peers[key] = false;
      b.oldAdapterTrusted = false;
      const diff = Object.keys(b).filter((f) => JSON.stringify(b[f]) !== JSON.stringify(a[f]));
      check(k, 'every other agent field unchanged (nonce, transfers, roles, strategy, vault, timelock, pauses, balances, v1 route state)', diff.length === 0, diff.join(','));
    }

    // Foundry proof on the upgraded forks
    const env = { ...process.env, C01_FORK_BASE: urls.base, C01_FORK_ARBITRUM: urls.arbitrum, C01_FORK_ETHEREUM: urls.mainnet,
      C01_NEW_ADAPTER_BASE: adapter.base, C01_NEW_ADAPTER_ARBITRUM: adapter.arbitrum, C01_NEW_ADAPTER_ETHEREUM: adapter.mainnet };
    let forgeOut = '';
    try {
      forgeOut = execFileSync('forge', ['test', '--match-path', 'test/forking/C01AdapterReplacementRehearsal.t.sol', '--json'],
        { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
    } catch (e) {
      forgeOut = (e as { stdout?: string }).stdout ?? '';
    }
    const suites = JSON.parse(forgeOut.slice(forgeOut.indexOf('{')));
    const foundry: Record<string, string> = {};
    for (const suite of Object.values(suites) as any[]) {
      for (const [name, r] of Object.entries(suite.test_results) as [string, any][]) foundry[name] = r.status + (r.reason ? `: ${r.reason}` : '');
    }
    for (const [name, status] of Object.entries(foundry)) check('all', `forge ${name}`, status === 'Success', status);
    check('all', 'forge rehearsal suite ran all 6 tests', Object.keys(foundry).length === 6);

    const evidence = {
      change: CHANGE, kind: 'fork rehearsal (anvil forks, impersonated owners, no keys, nothing broadcast)',
      generatedAt: new Date().toISOString(),
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
      workingTreeDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim()),
      forks: Object.fromEntries(CHAINS.map((k) => [k, { upstream: `anvil --fork-url $${RPC_ENV[k]}`, forkBlock: forks[k].forkBlock, forkTimestamp: forks[k].forkTimestamp }])),
      wp1Simulated: { note: 'the governance EOA code was cleared with anvil_setCode to model WP1 (CFG-1) done', codeBefore: wp1 },
      planStatuses: statuses,
      deployedOnFork: { implementation, adapter },
      build: final.build,
      executed,
      storageLayout: layout,
      liveImplementation,
      foundry: { suite: 'test/forking/C01AdapterReplacementRehearsal.t.sol', results: foundry },
      checks,
      summary: { checks: checks.length, failed: checks.filter((c) => !c.ok).map((c) => `${c.chain}: ${c.label}${c.detail ? ` (${c.detail})` : ''}`) },
      stateBefore: before, stateAfter: after,
    };
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    const planDir = path.join(path.dirname(out), 'rehearsal-final-plan');
    fs.rmSync(planDir, { recursive: true, force: true });
    fs.mkdirSync(planDir, { recursive: true });
    for (const k of CHAINS) fs.writeFileSync(path.join(planDir, `${k}.json`), JSON.stringify(final.plans[k], null, 2) + '\n');
    console.log(JSON.stringify({ out, checks: checks.length, failed: evidence.summary.failed, foundry }, null, 2));
    if (evidence.summary.failed.length) process.exitCode = 1;
  } finally {
    for (const k of CHAINS) {
      forks[k]?.rpc.destroy();
      forks[k]?.anvil.kill();
    }
  }
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
