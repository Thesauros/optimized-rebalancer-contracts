import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AbiCoder, Interface, keccak256 } from 'ethers';
import { PROFILE, currentRouteId, fullNetworks, routeId, routeVersion, trustsPeer } from '../../deploy/crosschain/registry';
import { CHAINS, type ChainKey } from '../../scripts/prepare-c01-adapter-replacement';
import {
  CONFIGURE_ROUTE, buildRouteLimitsPlan, limitsOf, parseArgs, type LimitCall, type Limits, type LimitsSnapshot,
} from '../../scripts/prepare-route-limits';
import { AUTHORIZED, FIRST_STEP_ARGS, assertAuthorized, parseArgs as parseSenderArgs } from '../../scripts/execute-route-limits';
import { parseArgs as parseRehearsalArgs } from '../../scripts/rehearse-route-limits';

const coder = AbiCoder.defaultAbiCoder();
const reg = fullNetworks();
const manifests = Object.fromEntries(CHAINS.map((k) => [k, require(`../../deployments/${k}/crosschain.json`)])) as Record<ChainKey, any>;
const timelockIface = new Interface([
  'function queue(address,uint256,string,bytes,uint256) returns(bytes32)',
  'function execute(address,uint256,string,bytes,uint256) payable returns(bytes)',
  'function cancel(address,uint256,string,bytes,uint256)',
]);
const agentIface = new Interface([`function ${CONFIGURE_ROUTE}`]);
/** The limits every live route carried before this change (stand profile until 2026-12-04). */
const OLD: Limits = { maxFeeBps: 10, maxPerTransfer: '100000000', capacity: '200000000', refillPerSecond: '2314' };
const T0 = 1_800_000_000;

function snapshot(key: ChainKey, live: (dst: ChainKey) => Limits = () => OLD): LimitsSnapshot {
  const entry = reg[key];
  const m = manifests[key];
  const routes = CHAINS.filter((k) => k !== key && trustsPeer(entry, reg[k])).map((k) => ({
    dst: k, dstChainId: reg[k].chainId.toString(), version: routeVersion(entry, reg[k].chainId), id: currentRouteId(entry, reg[k].chainId),
    adapter: m.contracts.CctpV2Adapter, dstAgent: manifests[k].contracts.ChainAgent, enabled: true,
    live: { ...live(k), level: '199000000', updatedAt: T0 - 100_000 },
    target: limitsOf(entry.routes[reg[k].chainId.toString()]),
  }));
  return {
    key, chainId: Number(entry.chainId), role: entry.role, profile: PROFILE, block: 100, blockHash: '0x' + '11'.repeat(32), timestamp: T0,
    agent: m.contracts.ChainAgent, implementation: m.contracts.ChainAgentImplementation, implementationRuntimeHash: m.codehashes.ChainAgentImplementation,
    timelock: m.contracts.Timelock, timelockOwner: m.deployer, timelockDelay: 86_400,
    governance: m.deployer, governanceCode: '0x',
    manifest: { adapter: m.contracts.CctpV2Adapter, implementation: m.contracts.ChainAgentImplementation, implementationRuntimeHash: m.codehashes.ChainAgentImplementation },
    routes,
  };
}
type Snapshots = Record<ChainKey, LimitsSnapshot>;
const all = (edit?: (s: Snapshots) => void): Snapshots => {
  const s = Object.fromEntries(CHAINS.map((k) => [k, snapshot(k)])) as Snapshots;
  edit?.(s);
  return s;
};
const targetOf = (src: ChainKey, dst: ChainKey) => limitsOf(reg[src].routes[reg[dst].chainId.toString()]);

test('one configureRoute per live route, with the registry limits, through the Timelock in the signature form', () => {
  const plan = buildRouteLimitsPlan(all());
  assert.equal(plan.status, 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW');
  assert.equal(plan.mode, 'READ_ONLY_NO_SIGNING_NO_BROADCAST');
  assert.equal(plan.hub, 'base');
  assert.deepEqual(plan.blockers, []);
  const eta = T0 + 86_400 + 3600;
  for (const k of CHAINS) {
    const p = plan.plans[k];
    const m = manifests[k];
    assert.equal(p.calls.length, k === 'base' ? 2 : 1);
    assert.deepEqual(p.timelock, { address: m.contracts.Timelock, delay: 86_400, eta, etaIso: new Date(eta * 1000).toISOString(),
      queueNotAfter: eta - 86_400, queueNotAfterIso: new Date((eta - 86_400) * 1000).toISOString(),
      executeNotAfter: eta + 14 * 86_400, executeNotAfterIso: new Date((eta + 14 * 86_400) * 1000).toISOString() });
    for (const c of p.calls as LimitCall[]) {
      const t = targetOf(k, c.route.dst);
      assert.equal(c.target, m.contracts.ChainAgent);
      assert.equal(c.signature, CONFIGURE_ROUTE);
      assert.equal(c.route.id, routeId(reg[k].chainId, reg[c.route.dst].chainId, 2), 'the live routes are the v2 ids');
      assert.deepEqual(c.args, [c.route.id, 'true', String(t.maxFeeBps), t.maxPerTransfer, t.capacity, t.refillPerSecond]);
      assert.deepEqual(c.before, OLD);
      assert.deepEqual(c.after, t);
      assert.equal(c.done, false);
      assert.equal(c.queued, false);
      assert.equal(c.executable, false);
      // the data the Timelock appends to the selector decodes to exactly this call
      const selector = agentIface.getFunction(CONFIGURE_ROUTE)!.selector;
      const decoded = agentIface.decodeFunctionData(CONFIGURE_ROUTE, selector + c.data.slice(2));
      assert.deepEqual([...decoded].map(String), c.args);
      const tuple = [m.contracts.ChainAgent, 0n, CONFIGURE_ROUTE, c.data, BigInt(eta)];
      assert.equal(c.transactionId, keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], tuple)));
      for (const method of ['queue', 'execute', 'cancel'] as const) {
        const tx = c[method];
        assert.equal(tx.from, m.deployer);
        assert.equal(tx.to, m.contracts.Timelock);
        assert.equal(tx.value, '0');
        assert.deepEqual([...timelockIface.decodeFunctionData(method, tx.data)], tuple);
        assert.equal(c.cast[method], `cast send ${m.contracts.Timelock} "${method}(address,uint256,string,bytes,uint256)" ${m.contracts.ChainAgent} 0 "${CONFIGURE_ROUTE}" ${c.data} ${eta}`);
      }
    }
  }
});

test('the encoding matches an independent cast reference (stand profile values)', { skip: PROFILE !== 'stand' }, () => {
  // cast abi-encode / cast calldata / cast keccak, Foundry 1.10.1, for base -> arbitrum v2 and ETA 1800090000
  const plan = buildRouteLimitsPlan(all(), { eta: 1_800_090_000 });
  const c = plan.plans.base.calls.find((x) => x.route.dst === 'arbitrum')!;
  assert.equal(c.route.id, '0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866');
  assert.deepEqual(c.after, { maxFeeBps: 10, maxPerTransfer: '100000000000', capacity: '100000000000', refillPerSecond: '1157407' });
  assert.equal(c.data, '0x143a52c9788813f07be4f456f710ed973d2f5ba17c3b04db84dcb22995514866' +
    '0000000000000000000000000000000000000000000000000000000000000001' +
    '000000000000000000000000000000000000000000000000000000000000000a' +
    '000000000000000000000000000000000000000000000000000000174876e800' +
    '000000000000000000000000000000000000000000000000000000174876e800' +
    '000000000000000000000000000000000000000000000000000000000011a91f');
  assert.equal(c.transactionId, '0x1d8d49c9a1315f6a8be79a1c2510f577fbeba4a440375a582f7a255ce884f70d');
  assert.ok(c.queue.data.startsWith('0x4b9915a5'));
  assert.ok(c.execute.data.startsWith('0xb0f8b142'));
  assert.ok(c.cancel.data.startsWith('0x4cdbfad6'));
});

test('ETA: one common default, a global override, and a per-chain override', () => {
  const late = all((s) => { s.mainnet.timestamp = T0 + 50; });
  assert.ok(CHAINS.every((k) => buildRouteLimitsPlan(late).plans[k].timelock.eta === T0 + 50 + 86_400 + 3600), 'latest chain time decides');
  const fixed = buildRouteLimitsPlan(all(), { eta: T0 + 200_000, etaByChain: { mainnet: T0 + 300_000 } });
  assert.equal(fixed.plans.base.timelock.eta, T0 + 200_000);
  assert.equal(fixed.plans.arbitrum.timelock.eta, T0 + 200_000);
  assert.equal(fixed.plans.mainnet.timelock.eta, T0 + 300_000);
  assert.notEqual(fixed.plans.mainnet.calls[0].transactionId, buildRouteLimitsPlan(all(), { eta: T0 + 200_000 }).plans.mainnet.calls[0].transactionId,
    'the operation id contains the ETA');
  assert.throws(() => buildRouteLimitsPlan(all(), { eta: 0 }), /invalid ETA/);
});

test('hub calls name their return route and report when it is at the target', () => {
  const before = buildRouteLimitsPlan(all());
  for (const c of before.plans.base.calls) {
    assert.deepEqual(c.returnRoute, { network: c.route.dst, id: currentRouteId(reg[c.route.dst], reg.base.chainId), atTarget: false });
  }
  for (const k of ['arbitrum', 'mainnet'] as const) assert.equal(before.plans[k].calls[0].returnRoute, undefined);
  // Arbitrum executed, Ethereum not yet
  const partial = buildRouteLimitsPlan(all((s) => { s.arbitrum.routes[0].live = { ...s.arbitrum.routes[0].live, ...targetOf('arbitrum', 'base') }; }));
  assert.equal(partial.status, 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW');
  assert.equal(partial.plans.arbitrum.calls[0].done, true);
  assert.equal(partial.plans.base.calls.find((c) => c.route.dst === 'arbitrum')!.returnRoute!.atTarget, true);
  assert.equal(partial.plans.base.calls.find((c) => c.route.dst === 'mainnet')!.returnRoute!.atTarget, false);
  assert.match(partial.order.join('\n'), /spokes first \(arbitrum, mainnet\)/);
});

test('every route at the registry limits: nothing to do', () => {
  const plan = buildRouteLimitsPlan(Object.fromEntries(CHAINS.map((k) => [k, snapshot(k, (dst) => targetOf(k, dst))])) as Snapshots);
  assert.equal(plan.status, 'APPLIED_NOTHING_TO_DO');
  for (const k of CHAINS) assert.ok(plan.plans[k].calls.every((c) => c.done));
});

test('CFG-1: a governance key that carries code blocks its chain and withholds the transactions', () => {
  const plan = buildRouteLimitsPlan(all((s) => { s.base.governanceCode = '0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b'; }));
  assert.equal(plan.status, 'DRAFT_NOT_SIGNABLE');
  assert.equal(plan.blockers.length, 1);
  assert.match(plan.blockers[0], /^base: CFG-1/);
  assert.deepEqual(plan.plans.base.calls, []);
  assert.equal(plan.plans.base.withheld, 2);
  assert.equal(plan.plans.base.ready, false);
  assert.equal(plan.plans.arbitrum.calls.length, 1);
});

test('refuses on drift instead of correcting it', () => {
  const refuses = (edit: (s: Snapshots) => void, message: RegExp) => assert.throws(() => buildRouteLimitsPlan(all(edit)), message);
  refuses((s) => { s.base.routes[0].enabled = false; }, /is disabled and configureRoute would enable it again/);
  refuses((s) => { s.arbitrum.routes[0].adapter = '0x12a6126507012368c8a4523437f7c3422CBFea0f'; }, /arbitrum: live route to base differs from the manifests/);
  refuses((s) => { s.mainnet.routes[0].dstAgent = manifests.arbitrum.contracts.ChainAgent; }, /mainnet: live route to base differs from the manifests/);
  refuses((s) => { s.base.routes[0].live.maxFeeBps = 25; }, /live fee cap 25 bps .* this plan changes volume limits only/);
  refuses((s) => { s.base.routes[0].id = routeId(reg.base.chainId, reg[s.base.routes[0].dst].chainId, 1); }, /is not the registry's current route/);
  refuses((s) => { s.base.routes[0].target = { ...s.base.routes[0].target, capacity: '1' }; }, /snapshot target for the route to .* differs from the registry/);
  refuses((s) => { s.base.routes.pop(); }, /snapshot routes differ from the registry/);
  refuses((s) => { s.base.profile = PROFILE === 'stand' ? 'production' : 'stand'; }, /differs from CROSSCHAIN_PROFILE/);
  refuses((s) => { s.arbitrum.timelockOwner = manifests.arbitrum.contracts.ChainAgent; }, /the Timelock owner is not the governance EOA/);
  refuses((s) => { s.mainnet.implementationRuntimeHash = keccak256('0x00'); }, /ChainAgent implementation differs from the manifest/);
  refuses((s) => { s.mainnet.implementation = manifests.base.contracts.ChainAgentImplementation; }, /ChainAgent implementation differs from the manifest/);
  refuses((s) => { s.base.timelockDelay = 60; }, /invalid Timelock delay/);
  refuses((s) => { s.base.chainId = 1; }, /snapshot identity differs from the registry/);
});

test('registry targets are usable: a full-size transfer fits the bucket', () => {
  for (const k of CHAINS) {
    for (const r of snapshot(k).routes) {
      assert.ok(BigInt(r.target.maxPerTransfer) > 0n);
      assert.ok(BigInt(r.target.capacity) >= BigInt(r.target.maxPerTransfer), `${k} -> ${r.dst}`);
      assert.equal(BigInt(r.target.refillPerSecond), BigInt(r.target.capacity) / 86_400n, 'the bucket refills over a day');
    }
  }
});

test('arguments: only ETAs and the output directory', () => {
  assert.deepEqual(parseArgs([]), { eta: undefined, etaByChain: {}, out: undefined });
  assert.deepEqual(parseArgs(['--eta', '1800090000', '--eta-mainnet', '1800190000', '--out', '/tmp/x']),
    { eta: 1_800_090_000, etaByChain: { mainnet: 1_800_190_000 }, out: '/tmp/x' });
  assert.throws(() => parseArgs(['--eta', 'soon']), /--eta must be unix seconds/);
  assert.throws(() => parseArgs(['--private-key', '0x01']), /only reads chain state and cannot sign or send/);
  assert.throws(() => parseArgs(['--eta']), /unsupported argument/);
});

// ---- the sender (scripts/execute-route-limits.ts) ----------------------------------------------

const planCalls = () => {
  const plan = buildRouteLimitsPlan(all());
  return Object.fromEntries(CHAINS.flatMap((k) => plan.plans[k].calls.map((c) => [`${c.route.src}-${c.route.dst}`, c]))) as Record<string, LimitCall>;
};
const idOf = (target: string, signature: string, data: string, eta: number) =>
  keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], [target, 0, signature, data, eta]));
/** A copy of `c` whose queue and execute transactions carry other Timelock arguments, with a matching id. */
function recall(c: LimitCall, edit: { target?: string; signature?: string; data?: string; eta?: number }): LimitCall {
  const n = { target: c.target, signature: c.signature, data: c.data, eta: c.eta, ...edit };
  const tuple = [n.target, 0, n.signature, n.data, n.eta];
  return { ...c, ...n, transactionId: idOf(n.target, n.signature, n.data, n.eta),
    queue: { ...c.queue, data: timelockIface.encodeFunctionData('queue', tuple) }, execute: { ...c.execute, data: timelockIface.encodeFunctionData('execute', tuple) } };
}

test('sender: the authorization is the plan, all four routes and both steps', { skip: PROFILE !== 'stand' }, () => {
  const calls = planCalls();
  assert.deepEqual(Object.keys(calls).sort(), Object.keys(AUTHORIZED.routes).sort());
  for (const [name, c] of Object.entries(calls)) {
    const route = AUTHORIZED.routes[name];
    const m = manifests[route.network];
    assert.equal(route.chainId, reg[route.network].chainId);
    assert.deepEqual([route.timelock, route.agent, AUTHORIZED.signer], [m.contracts.Timelock, m.contracts.ChainAgent, m.deployer]);
    assert.equal(route.routeId, c.route.id);
    assert.deepEqual({ ...AUTHORIZED.args, enabled: undefined }, { enabled: undefined, maxFeeBps: BigInt(c.after.maxFeeBps), maxPerTransfer: BigInt(c.after.maxPerTransfer),
      capacity: BigInt(c.after.capacity), refillPerSecond: BigInt(c.after.refillPerSecond) });
    assert.equal(AUTHORIZED.args.enabled, true);
    assertAuthorized(name, 'queue', c);
    assertAuthorized(name, 'execute', c);
  }
});

test('sender: refuses every transaction the owner did not authorize', { skip: PROFILE !== 'stand' }, () => {
  const calls = planCalls();
  const c = calls['base-arbitrum'];
  const refuses = (label: string, name: string, step: string, call: LimitCall, why: RegExp) =>
    assert.throws(() => assertAuthorized(name, step as 'queue', call), (e: Error) => why.test(e.message) && /does not cover this transaction/.test(e.message), label);
  const args = (over: Partial<Record<'id' | 'enabled' | 'fee' | 'per' | 'cap' | 'refill', unknown>>) => coder.encode(['bytes32', 'bool', 'uint16', 'uint128', 'uint128', 'uint128'],
    [over.id ?? c.route.id, over.enabled ?? true, over.fee ?? 10, over.per ?? 100_000_000_000n, over.cap ?? 100_000_000_000n, over.refill ?? 1_157_407n]);
  assert.equal(recall(c, { data: args({}) }).transactionId, c.transactionId, 'the helper rebuilds the authorized call');

  for (const step of ['queue', 'execute']) {
    refuses('a larger per-transfer limit', 'base-arbitrum', step, recall(c, { data: args({ per: 100_000_000_001n }) }), /arguments differ/);
    refuses('a larger bucket', 'base-arbitrum', step, recall(c, { data: args({ cap: 200_000_000_000n }) }), /arguments differ/);
    refuses('another refill', 'base-arbitrum', step, recall(c, { data: args({ refill: 1_157_408n }) }), /arguments differ/);
    refuses('the first step\'s limits', 'base-arbitrum', step,
      recall(c, { data: args({ per: FIRST_STEP_ARGS.maxPerTransfer, cap: FIRST_STEP_ARGS.capacity, refill: FIRST_STEP_ARGS.refillPerSecond }) }), /arguments differ/);
    refuses('another fee cap', 'base-arbitrum', step, recall(c, { data: args({ fee: 11 }) }), /arguments differ/);
    refuses('disabling the route', 'base-arbitrum', step, recall(c, { data: args({ enabled: false }) }), /arguments differ/);
    refuses('another route id', 'base-arbitrum', step, recall(c, { data: args({ id: calls['base-mainnet'].route.id }) }), /arguments differ/);
    refuses('trailing argument bytes', 'base-arbitrum', step, recall(c, { data: c.data + '00'.repeat(32) }), /arguments differ/);
    refuses('another target', 'base-arbitrum', step, recall(c, { target: manifests.base.contracts.EpochVault }), /not the chain's ChainAgent/);
    refuses('another function of the agent', 'base-arbitrum', step, recall(c, { signature: 'disableRoute(bytes32)' }), /signature/);
    refuses('the raw form', 'base-arbitrum', step, recall(c, { signature: '', data: agentIface.getFunction('configureRoute')!.selector + c.data.slice(2) }), /signature/);
    refuses('the route of another name', 'base-arbitrum', step, calls['base-mainnet'], /arguments differ/);
    refuses('a spoke call sent to the hub Timelock', 'arbitrum-base', step, { ...calls['arbitrum-base'], [step]: { ...calls['arbitrum-base'][step as 'queue'], to: manifests.base.contracts.Timelock } }, /not the chain's Timelock/);
    refuses('another sender', 'base-arbitrum', step, { ...c, [step]: { ...c[step as 'queue'], from: manifests.base.contracts.ChainAgent } }, /not the governance account/);
    refuses('value', 'base-arbitrum', step, { ...c, [step]: { ...c[step as 'queue'], value: '1' } }, /carries value/);
    refuses('an ETA that is not the calldata\'s', 'base-arbitrum', step, { ...c, eta: c.eta + 1 }, /ETA in the calldata/);
    refuses('an id that is not the call\'s', 'base-arbitrum', step, { ...c, transactionId: calls['base-mainnet'].transactionId }, /operation id/);
    refuses('bytes after the calldata', 'base-arbitrum', step, { ...c, [step]: { ...c[step as 'queue'], data: c[step as 'queue'].data + '00' } }, /canonical encoding/);
    refuses('plan fields that differ from the calldata', 'base-arbitrum', step, { ...c, target: manifests.base.contracts.EpochVault }, /plan fields differ/);
    for (const name of ['arbitrum-mainnet', 'base', '__proto__', 'constructor', '']) refuses(`route name "${name}"`, name, step, c, /not one of the authorized routes/);
  }
  refuses('cancel in place of queue', 'base-arbitrum', 'queue', { ...c, queue: c.cancel }, /not Timelock\.queue/);
  refuses('execute in place of queue', 'base-arbitrum', 'queue', { ...c, queue: c.execute }, /not Timelock\.queue/);
  refuses('queue in place of execute', 'base-arbitrum', 'execute', { ...c, execute: c.queue }, /not Timelock\.execute/);
  refuses('a step that is not queue or execute', 'base-arbitrum', 'cancel', c, /not an authorized step/);
});

test('sender: each route names the first-step operation it supersedes', () => {
  // ids as the Timelocks hold them since 2026-12-05: bundle crosschain-route-limits-2026-12-05T11-16-43-808Z
  const first = FIRST_STEP_ARGS;
  assert.deepEqual(first, { enabled: true, maxFeeBps: 10n, maxPerTransfer: 25_000_000_000n, capacity: 25_000_000_000n, refillPerSecond: 289_351n });
  const etas: Record<string, number> = { 'base-arbitrum': 1_796_549_400, 'base-mainnet': 1_796_549_400, 'arbitrum-base': 1_796_549_400, 'mainnet-base': 1_796_562_000 };
  assert.deepEqual(Object.keys(AUTHORIZED.routes).sort(), Object.keys(etas).sort());
  for (const [name, route] of Object.entries(AUTHORIZED.routes)) {
    const data = coder.encode(['bytes32', 'bool', 'uint16', 'uint128', 'uint128', 'uint128'],
      [route.routeId, first.enabled, first.maxFeeBps, first.maxPerTransfer, first.capacity, first.refillPerSecond]);
    assert.equal(route.supersedes.eta, etas[name], name);
    assert.equal(route.supersedes.id, idOf(route.agent, AUTHORIZED.signature, data, route.supersedes.eta), name);
  }
  assert.equal(new Set(Object.values(AUTHORIZED.routes).map((r) => r.supersedes.id)).size, 4);
  // the second step is larger than the first in every volume field
  for (const f of ['maxPerTransfer', 'capacity', 'refillPerSecond'] as const) assert.ok(AUTHORIZED.args[f] > first[f], f);
});

test('sender arguments: a plan, a step and authorized routes; --broadcast needs an evidence file', () => {
  const base = ['--plan', '/tmp/plan', '--step', 'queue', '--routes', 'base-arbitrum,arbitrum-base'];
  assert.deepEqual(parseSenderArgs(base), { plan: '/tmp/plan', step: 'queue', routes: ['base-arbitrum', 'arbitrum-base'], broadcast: false, forkTest: false,
    out: undefined, maxBaseFeeGwei: undefined, minQueueMargin: 300 });
  assert.deepEqual(parseSenderArgs([...base, '--broadcast', '--out', '/tmp/e.json', '--max-base-fee-gwei', '7.5', '--min-queue-margin', '600', '--fork-test']),
    { plan: '/tmp/plan', step: 'queue', routes: ['base-arbitrum', 'arbitrum-base'], broadcast: true, forkTest: true, out: '/tmp/e.json', maxBaseFeeGwei: '7.5', minQueueMargin: 600 });
  assert.throws(() => parseSenderArgs([...base, '--broadcast']), /--broadcast needs --out/);
  assert.throws(() => parseSenderArgs(['--plan', '/tmp/plan', '--step', 'cancel', '--routes', 'base-arbitrum']), /--step queue\|execute/);
  assert.throws(() => parseSenderArgs(['--step', 'queue', '--routes', 'base-arbitrum']), /--plan/);
  assert.throws(() => parseSenderArgs(['--plan', '/tmp/plan', '--step', 'queue']), /--routes takes/);
  assert.throws(() => parseSenderArgs(['--plan', '/tmp/plan', '--step', 'queue', '--routes', 'base-arbitrum,arbitrum-mainnet']), /--routes takes/);
  assert.throws(() => parseSenderArgs(['--plan', '/tmp/plan', '--step', 'queue', '--routes', 'base-arbitrum,base-arbitrum']), /each once/);
  assert.throws(() => parseSenderArgs([...base, '--private-key', '0x01']), /unsupported argument/);
  assert.throws(() => parseSenderArgs([...base, '--step', 'execute']), /given twice/);
  assert.throws(() => parseSenderArgs([...base, '--max-base-fee-gwei', 'low']), /number of gwei/);
});

test('rehearsal arguments: an evidence file, and optionally the bundle of an earlier step', () => {
  assert.deepEqual(parseRehearsalArgs(['--out', '/tmp/e.json']), { out: '/tmp/e.json', after: undefined });
  assert.deepEqual(parseRehearsalArgs(['--after', '/tmp/bundle', '--out', '/tmp/e.json']), { out: '/tmp/e.json', after: '/tmp/bundle' });
  assert.throws(() => parseRehearsalArgs([]), /--out <evidence\.json> is required/);
  assert.throws(() => parseRehearsalArgs(['--after', '/tmp/bundle']), /--out <evidence\.json> is required/);
  assert.throws(() => parseRehearsalArgs(['--out']), /usage/);
  assert.throws(() => parseRehearsalArgs(['--out', '/tmp/e.json', '--out', '/tmp/f.json']), /usage/);
  assert.throws(() => parseRehearsalArgs(['--out', '/tmp/e.json', '--broadcast', 'x']), /usage/);
});
