import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { AbiCoder, FunctionFragment, Interface, ZeroAddress, getAddress, keccak256 } from 'ethers';
import { PROFILE, fullNetworks, routeId, trustsPeer } from '../../deploy/crosschain/registry';
import {
  CHAINS, LEGACY_CHAIN_AGENT_RUNTIME_HASH, buildC01Plan, parseArgs,
  type Build, type ChainKey, type ChainSnapshot, type DelayedCall, type PlannedCall,
} from '../../scripts/prepare-c01-adapter-replacement';

const coder = AbiCoder.defaultAbiCoder();
const manifests = Object.fromEntries(CHAINS.map((k) => [k, require(`../../deployments/${k}/crosschain.json`)])) as Record<ChainKey, any>;
const addr = (n: number) => getAddress('0x' + n.toString(16).padStart(40, '0'));
const IMPL = { base: addr(0x1001), arbitrum: addr(0x1002), mainnet: addr(0x1003) };
const ADAPTER = { base: addr(0x2001), arbitrum: addr(0x2002), mainnet: addr(0x2003) };
const RUNTIME = keccak256('0x6001');
const build: Build = {
  implementation: { creation: '0x6001', runtimeHash: RUNTIME, provenance: {} },
  adapter: { creationByChain: { base: '0xaa', arbitrum: '0xbb', mainnet: '0xcc' }, runtimeHashByChain: { base: RUNTIME, arbitrum: RUNTIME, mainnet: RUNTIME }, provenance: {} },
};
const timelockIface = new Interface(['function queue(address,uint256,string,bytes,uint256) returns(bytes32)']);

function snapshot(key: ChainKey, opts: { deployed?: boolean } = {}): ChainSnapshot {
  const reg = fullNetworks();
  const entry = reg[key];
  const m = manifests[key];
  const routes = CHAINS.filter((k) => k !== key && trustsPeer(entry, reg[k])).map((k) => ({
    dst: k, dstChainId: reg[k].chainId.toString(), dstAgent: manifests[k].contracts.ChainAgent,
    limits: { maxFeeBps: 10, maxPerTransfer: '100000000', capacity: '200000000', refillPerSecond: '2314' },
    current: { version: 1, id: routeId(entry.chainId, reg[k].chainId, 1), adapter: m.contracts.CctpV2Adapter, dstAgent: manifests[k].contracts.ChainAgent, enabled: true },
    next: { version: 2, id: routeId(entry.chainId, reg[k].chainId, 2), adapter: ZeroAddress, enabled: false },
  }));
  const spokePeers = CHAINS.filter((k) => k !== key && !trustsPeer(entry, reg[k]))
    .map((k) => ({ key: k, chainId: reg[k].chainId.toString(), agent: manifests[k].contracts.ChainAgent, trusted: true }));
  const remotes = Object.fromEntries(CHAINS.filter((k) => k !== key).map((k) => [reg[k].chainId.toString(), { domain: 0, adapter: ZeroAddress, set: false }]));
  return {
    key, chainId: Number(entry.chainId), role: entry.role, profile: PROFILE, block: 100, blockHash: '0x' + '11'.repeat(32), timestamp: 1_800_000_000,
    agent: m.contracts.ChainAgent, asset: entry.usdc, implementation: m.contracts.ChainAgentImplementation, implementationRuntimeHash: LEGACY_CHAIN_AGENT_RUNTIME_HASH,
    proxyAdmin: addr(0x3000 + Number(entry.chainId % 1000n)), proxyAdminOwner: m.deployer, adminInterfaceVersion: '5.0.0',
    timelock: m.contracts.Timelock, timelockOwner: m.deployer, timelockDelay: 86_400,
    governance: m.deployer, governanceCode: '0x', guardianHasRole: true,
    oldAdapter: m.contracts.CctpV2Adapter, oldAdapterRuntimeHash: m.codehashes.CctpV2Adapter, oldAdapterTrusted: true,
    cctp: { domain: entry.cctp.domain, tokenMessenger: entry.cctp.tokenMessenger, messageTransmitter: entry.cctp.messageTransmitter, minFinalityThreshold: 2000 },
    nonce: 0, inFlight: [], routes, spokePeers,
    ...(opts.deployed ? {
      newImplementation: { address: IMPL[key], runtimeHash: RUNTIME, matchesBuild: true },
      newAdapter: { address: ADAPTER[key], runtimeMatchesBuild: true, governance: m.deployer, agent: m.contracts.ChainAgent, remotes },
    } : {}),
  };
}
const all = (opts: { deployed?: boolean } = {}) => Object.fromEntries(CHAINS.map((k) => [k, snapshot(k, opts)])) as Record<ChainKey, ChainSnapshot>;
const txs = <T>(plan: ReturnType<typeof buildC01Plan>, key: ChainKey, step: number) => plan.plans[key].steps[step - 1].transactions as T[];

test('draft without deployed addresses: only containment (step 1) is executable', () => {
  const plan = buildC01Plan(all(), build);
  assert.equal(plan.status, 'DRAFT_NOT_SIGNABLE');
  for (const k of CHAINS) {
    const steps = plan.plans[k].steps;
    assert.deepEqual(steps.map((s) => s.step), [1, 2, 3, 4, 5]);
    const step1 = txs<PlannedCall>(plan, k, 1);
    assert.equal(step1.length, k === 'base' ? 2 : 1);
    for (const c of step1) {
      assert.equal(c.signature, 'disableRoute(bytes32)');
      assert.ok(plan.plans[k].snapshot.routes.some((r) => r.current.id === c.args[0] && r.current.version === 1));
    }
    for (const s of steps.slice(1)) assert.equal(s.transactions.length, 0, `${k} step ${s.step} withheld`);
    assert.equal(plan.plans[k].deployments.implementation.data, '0x6001');
  }
});

test('ready plan follows the brief order with hub <-> spoke remotes, v2 routes and CFG-9 peer removal', () => {
  const plan = buildC01Plan(all({ deployed: true }), build);
  assert.equal(plan.status, 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW', plan.blockers.join('; '));
  const reg = fullNetworks();
  for (const k of CHAINS) {
    const m = manifests[k];
    const s = plan.plans[k].snapshot;
    const [upgrade] = txs<PlannedCall>(plan, k, 2);
    assert.equal(upgrade.signature, 'upgradeAndCall(address,address,bytes)');
    assert.deepEqual(upgrade.args, [m.contracts.ChainAgent, IMPL[k], '0x']);
    assert.equal(upgrade.to, s.proxyAdmin);
    assert.deepEqual(txs<PlannedCall>(plan, k, 3).map((c) => [c.signature, c.args[0]]), [['disableAdapter(address)', m.contracts.CctpV2Adapter]]);

    const step4 = txs<PlannedCall>(plan, k, 4);
    const remotes = step4.filter((c) => c.signature === 'setRemote(uint64,uint32,address)');
    const trusted = CHAINS.filter((p) => p !== k && trustsPeer(reg[k], reg[p]));
    assert.deepEqual(remotes.map((c) => c.args), trusted.map((p) => [reg[p].chainId.toString(), String(reg[p].cctp.domain), ADAPTER[p]]));
    assert.ok(step4.every((c) => c.to === ADAPTER[k] && c.from === m.deployer));
    assert.deepEqual(step4.at(-1)!.args, [m.contracts.Timelock], 'governance handed over last');

    const step5 = txs<DelayedCall>(plan, k, 5);
    const names = step5.map((c) => c.signature.split('(')[0]);
    const spokes = s.spokePeers.length;
    assert.deepEqual(names, ['setAdapter', 'setAdapter', ...s.routes.map(() => 'addRoute'), ...Array(spokes).fill('setPeer')]);
    assert.deepEqual(step5[0].args, [m.contracts.CctpV2Adapter, 'false']);
    assert.deepEqual(step5[1].args, [ADAPTER[k], 'true']);
    for (const [i, r] of s.routes.entries()) {
      assert.deepEqual(step5[2 + i].args, [routeId(reg[k].chainId, BigInt(r.dstChainId), 2), ADAPTER[k], r.dstChainId, r.dstAgent, '10', '100000000', '200000000', '2314']);
    }
    for (const c of step5.filter((x) => x.signature.startsWith('setPeer'))) {
      assert.equal(c.args[2], 'false');
      assert.ok(s.spokePeers.some((p) => p.agent === c.args[1] && p.chainId === c.args[0]));
    }
    assert.equal(k === 'base' ? 0 : 1, spokes, 'only the spokes trust each other today');
    for (const c of step5) {
      // CFG-7: the signature form, canonical, and calldata that matches it
      assert.equal(FunctionFragment.from(c.signature).format('sighash'), c.signature);
      assert.equal(c.eta, 1_800_000_000 + 86_400 + 3600);
      const tuple = [c.target, 0n, c.signature, c.data, BigInt(c.eta)];
      assert.deepEqual([...timelockIface.decodeFunctionData('queue', c.queue.data)], tuple);
      assert.equal(c.transactionId, keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], tuple)));
      assert.equal(c.queue.to, m.contracts.Timelock);
      assert.equal(c.queue.from, m.deployer);
    }
  }
});

test('WP1 gates every step on the delegated chain only; an in-flight transfer gates the destination containment', () => {
  const s = all({ deployed: true });
  s.base.governanceCode = '0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b';
  s.mainnet.inFlight = [{ transferId: '0x' + '22'.repeat(32), dstChainId: '42161', amount: '1' }];
  const plan = buildC01Plan(s, build);
  assert.equal(plan.status, 'DRAFT_NOT_SIGNABLE');
  for (const step of plan.plans.base.steps) assert.equal(step.transactions.length, 0);
  assert.ok(plan.plans.mainnet.steps[0].transactions.length > 0, 'mainnet containment stays available');
  assert.ok(plan.plans.arbitrum.steps[0].transactions.length > 0, 'arbitrum route disable stays available');
  assert.equal(plan.plans.arbitrum.steps[2].transactions.length, 0, 'old Arbitrum adapter stays until the transfer lands');
  assert.equal(plan.plans.arbitrum.steps[4].transactions.length, 0);
  assert.ok(plan.plans.mainnet.steps[2].transactions.length > 0, 'the source chain is not gated by its own outbound transfer');
});

test('refuses drift instead of planning around it', () => {
  const cases: [string, (s: Record<ChainKey, ChainSnapshot>) => void, RegExp][] = [
    ['implementation drift', (s) => { s.arbitrum.implementationRuntimeHash = '0x' + '00'.repeat(32); }, /implementation drift/],
    ['next route id taken', (s) => { s.base.routes[0].next.adapter = addr(0xbad); }, /already used/],
    ['live route on another adapter', (s) => { s.mainnet.routes[0].current.adapter = addr(0xbad); }, /differs from the manifest/],
    ['profile', (s) => { s.base.profile = PROFILE === 'stand' ? 'production' : 'stand'; }, /CROSSCHAIN_PROFILE/],
    ['wrong implementation build', (s) => { s.base.newImplementation!.matchesBuild = false; }, /release build/],
    ['adapter for another agent', (s) => { s.mainnet.newAdapter!.agent = addr(0xbad); }, /release build for this agent/],
    ['owner rotated', (s) => { s.arbitrum.timelockOwner = addr(0x5afe); }, /single key/],
  ];
  for (const [name, mutate, error] of cases) {
    const s = all({ deployed: true });
    mutate(s);
    assert.throws(() => buildC01Plan(s, build), error, name);
  }
  assert.throws(() => buildC01Plan(all({ deployed: true }), build, { eta: 1_800_000_000 }), /ETA/);
});

test('the generator has no signer and accepts no signing input', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../scripts/prepare-c01-adapter-replacement.ts'), 'utf8');
  for (const forbidden of ['Wallet', 'getSigner', 'privateKey', 'PRIVATE_KEY', 'eth_sendTransaction', 'sendTransaction', 'signTransaction']) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
  assert.throws(() => parseArgs(['--private-key', '0x01']), /cannot deploy, sign or send/);
  assert.throws(() => parseArgs(['--eta', 'soon']), /unix seconds/);
  assert.deepEqual(parseArgs(['--adapter-base', ADAPTER.base, '--eta', '1900000000']).adapter.base, ADAPTER.base);
});
