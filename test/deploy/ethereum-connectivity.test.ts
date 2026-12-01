import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AbiCoder, Interface, keccak256, ZeroAddress } from 'ethers';
import { NETWORKS } from '../../deploy/crosschain/registry';
import {
  ethereumAccountingChanges,
  ethereumPeerChanges,
  remainingOperations,
  timelockOperation,
} from '../../scripts/prepare-ethereum-connectivity';

const sender = '0x0000000000000000000000000000000000000011',
  counterparty = '0x0000000000000000000000000000000000000022';
const target = { CctpV2Adapter: sender, ChainAgent: sender },
  peer = { CctpV2Adapter: counterparty, ChainAgent: counterparty };
const empty = {
  remote: { set: false, adapter: ZeroAddress, domain: 0n },
  domainChainId: 0n,
  isPeer: false,
  route: {
    adapter: ZeroAddress,
    dstChainId: 0n,
    dstAgent: ZeroAddress,
    maxFeeBps: 0n,
    enabled: false,
    maxPerTransfer: 0n,
    capacity: 0n,
    refillPerSecond: 0n,
  },
};
const limit = NETWORKS.base.routes['1'];
const ready = {
  remote: { set: true, domain: 0n, adapter: counterparty },
  domainChainId: 1n,
  isPeer: true,
  route: {
    ...limit,
    maxFeeBps: BigInt(limit.maxFeeBps),
    adapter: sender,
    dstChainId: 1n,
    dstAgent: counterparty,
    enabled: true,
  },
};
const coder = AbiCoder.defaultAbiCoder(),
  eta = 1999999999n;
const baseline = [8453n, 42161n, 0x8000000000000005n];

test('Ethereum only adds the Base route and receives Arbitrum peer registration, without protocol or asset changes', () => {
  const fresh = ethereumPeerChanges('base', 'mainnet', target, peer, empty);
  assert.deepEqual(
    fresh.map((v) => v.signature.split('(')[0]),
    ['setRemote', 'setPeer', 'addRoute'],
  );
  assert.deepEqual(
    ethereumPeerChanges('arbitrum', 'mainnet', target, peer, empty).map((v) => v.signature.split('(')[0]),
    ['setRemote', 'setPeer'],
  );
  assert.deepEqual(ethereumPeerChanges('base', 'mainnet', target, peer, ready), []);
  assert.throws(
    () => ethereumPeerChanges('base', 'mainnet', target, peer, { ...ready, domainChainId: 42161n }),
    /conflicts/,
  );
  for (const change of [{ enabled: false }, { dstAgent: sender }, { maxFeeBps: 999n }, { dstChainId: 8453n }]) {
    assert.throws(
      () => ethereumPeerChanges('base', 'mainnet', target, peer, { ...ready, route: { ...ready.route, ...change } }),
      /differs/,
    );
  }
});

test('rejects a configured direct route between the two spokes in either direction, even when disabled', () => {
  for (const [src, dst] of [['mainnet', 'arbitrum'], ['arbitrum', 'mainnet']] as const) {
    const net = NETWORKS[dst];
    const connected = {
      ...empty,
      remote: { set: true, adapter: counterparty, domain: BigInt(net.cctp.domain) },
      domainChainId: net.chainId,
      isPeer: true,
    };
    assert.deepEqual(ethereumPeerChanges(src, dst, target, peer, connected), []);
    for (const enabled of [false, true]) {
      const route = { ...empty.route, adapter: sender, enabled };
      assert.throws(() => ethereumPeerChanges(src, dst, target, peer, { ...connected, route }), /unexpected direct route/);
    }
  }
});

test('the hub retains every existing member including a native spoke and activates membership before allowing the agent', () => {
  const c = ethereumAccountingChanges(sender, counterparty, { chains: baseline, registered: false });
  assert.deepEqual(
    c.map((v) => v.signature),
    ['setChains(uint64[])', 'setAgent(uint64,address,bool)'],
  );
  assert.deepEqual(Array.from(coder.decode(['uint64[]'], c[0].data)[0]), [1n, ...baseline]);
  assert.deepEqual(
    ethereumAccountingChanges(sender, counterparty, { chains: [1n, ...baseline], registered: true }),
    [],
  );
  assert.deepEqual(
    ethereumAccountingChanges(sender, counterparty, { chains: [1n, ...baseline], registered: false }).map(
      (v) => v.signature,
    ),
    ['setAgent(uint64,address,bool)'],
  );
});

test('queue, execute and cancel use the same ID and immutable ETA, and a stored plan cannot overwrite newly added chains', () => {
  const calls = ethereumAccountingChanges(sender, counterparty, { chains: baseline, registered: false });
  const ops = calls.map((c) => timelockOperation(c, eta));
  const forward = new Interface(
    ['queue', 'execute', 'cancel'].map((v) => 'function ' + v + '(address,uint256,string,bytes,uint256)'),
  );
  const op = ops[0];
  for (const method of ['queue', 'execute', 'cancel'] as const) {
    const args = Array.from(forward.decodeFunctionData(method, op[method]));
    assert.deepEqual(args, [op.target, 0n, op.signature, op.data, eta]);
    assert.equal(keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], args)), op.id);
  }
  const plan = {
    network: 'base' as const,
    chainId: '8453',
    timelock: sender,
    owner: sender,
    ethereumAgent: counterparty,
    ethereumAdapter: counterparty,
    eta: String(eta),
    operations: ops,
  };
  const changed = ethereumAccountingChanges(sender, counterparty, { chains: [143n, ...baseline], registered: false });
  assert.throws(
    () => remainingOperations(plan, { ...plan, operations: changed.map((c) => timelockOperation(c, eta)) }),
    /changed/,
  );
  assert.throws(() => remainingOperations(plan, { ...plan, owner: counterparty }), /owner/);
  assert.deepEqual(remainingOperations(plan, { ...plan, operations: [ops[1]] }), [ops[1]]);
  assert.deepEqual(remainingOperations(plan, { ...plan, operations: [] }), []);
});
