/** Unsigned Ethereum peer activation on the two existing chains of the stand. */
import fs from 'node:fs';
import {
  AbiCoder,
  Contract,
  FunctionFragment,
  getAddress,
  Interface,
  JsonRpcProvider,
  keccak256,
  ZeroAddress,
} from 'ethers';
import { NETWORKS, PROFILE, currentRouteId } from '../deploy/crosschain/registry';
import { ADAPTER, CHAIN_AGENT, TICK_ACCOUNTANT, TIMELOCK } from '../ops/src/abi';
import { loadManifest, Manifest, rpcUrl } from '../ops/src/config';

type Network = 'base' | 'arbitrum' | 'mainnet';
type Local = Exclude<Network, 'mainnet'>;
type Contracts = Manifest['contracts'];
type Limits = { maxFeeBps: number; maxPerTransfer: bigint; capacity: bigint; refillPerSecond: bigint };
type Route = {
  adapter: string;
  dstChainId: bigint;
  dstAgent: string;
  maxFeeBps: bigint;
  enabled: boolean;
  maxPerTransfer: bigint;
  capacity: bigint;
  refillPerSecond: bigint;
};
type PeerState = {
  remote: { set: boolean; adapter: string; domain: bigint };
  domainChainId: bigint;
  isPeer: boolean;
  route: Route;
};
type HubState = { chains: bigint[]; registered: boolean };
const timelockAbi = [
  ...TIMELOCK,
  'function queued(bytes32) view returns(bool)',
  'function GRACE_PERIOD() view returns(uint256)',
  ...['queue', 'execute', 'cancel'].map((method) => `function ${method}(address,uint256,string,bytes,uint256)`),
];
const timelockInterface = new Interface(timelockAbi);
const coder = AbiCoder.defaultAbiCoder();

function equal(a: string, b: string) {
  return getAddress(a) === getAddress(b);
}

function call(target: string, signature: string, args: unknown[]) {
  return { target: getAddress(target), signature, data: coder.encode(FunctionFragment.from(signature).inputs, args) };
}
type Call = ReturnType<typeof call>;

export function ethereumPeerChanges(source: Network, dest: Network, c: Contracts, peer: Contracts, state: PeerState) {
  const src = NETWORKS[source],
    dst = NETWORKS[dest];
  const chainId = dst.chainId,
    domain = dst.cctp.domain;
  const actions: Call[] = [];
  if (
    (state.domainChainId !== 0n && state.domainChainId !== chainId) ||
    (state.remote.set &&
      (state.remote.domain !== BigInt(domain) ||
        !equal(state.remote.adapter, peer.CctpV2Adapter) ||
        state.domainChainId !== chainId))
  )
    throw new Error(`${source}: CCTP remote or domain conflicts with ${dest}`);
  if (!state.remote.set)
    actions.push(call(c.CctpV2Adapter, 'setRemote(uint64,uint32,address)', [chainId, domain, peer.CctpV2Adapter]));
  if (!state.isPeer) actions.push(call(c.ChainAgent, 'setPeer(uint64,address,bool)', [chainId, peer.ChainAgent, true]));
  const limits: Limits | undefined = src.routes[String(chainId)];
  const route = state.route;
  if (!limits) {
    if (!equal(route.adapter, ZeroAddress) || route.enabled)
      throw new Error(`${source}: unexpected direct route to ${dest} on a receive-only peer`);
    return actions;
  }
  if (equal(route.adapter, ZeroAddress)) {
    actions.push(
      call(c.ChainAgent, 'addRoute(bytes32,address,uint64,address,uint16,uint128,uint128,uint128)', [
        currentRouteId(src, chainId),
        c.CctpV2Adapter,
        chainId,
        peer.ChainAgent,
        limits.maxFeeBps,
        limits.maxPerTransfer,
        limits.capacity,
        limits.refillPerSecond,
      ]),
    );
  } else if (
    !equal(route.adapter, c.CctpV2Adapter) ||
    route.dstChainId !== chainId ||
    !equal(route.dstAgent, peer.ChainAgent) ||
    !route.enabled ||
    route.maxFeeBps !== BigInt(limits.maxFeeBps) ||
    route.maxPerTransfer !== limits.maxPerTransfer ||
    route.capacity !== limits.capacity ||
    route.refillPerSecond !== limits.refillPerSecond
  ) {
    throw new Error(`${source}: existing route to ${dest} differs from the deployment`);
  }
  return actions;
}

export function ethereumAccountingChanges(accountant: string, peer: string, state: HubState) {
  const actions: Call[] = [],
    chainId = NETWORKS.mainnet.chainId;
  if (!state.chains.includes(chainId)) {
    const wanted = [...state.chains, chainId].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    actions.push(call(accountant, 'setChains(uint64[])', [wanted]));
  }
  if (!state.registered) actions.push(call(accountant, 'setAgent(uint64,address,bool)', [chainId, peer, true]));
  return actions;
}

export function timelockOperation(change: Call, eta: bigint) {
  const args = [change.target, 0n, change.signature, change.data, eta];
  return {
    ...change,
    value: '0',
    id: keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], args)),
    queue: timelockInterface.encodeFunctionData('queue', args),
    execute: timelockInterface.encodeFunctionData('execute', args),
    cancel: timelockInterface.encodeFunctionData('cancel', args),
  };
}
type Operation = ReturnType<typeof timelockOperation>;
type SavedPlan = {
  network: Local;
  chainId: string;
  ethereumAgent: string;
  ethereumAdapter: string;
  timelock: string;
  owner: string;
  eta: string;
  operations: Operation[];
};

export function remainingOperations(prepared: SavedPlan, current: SavedPlan): Operation[] {
  for (const key of ['network', 'chainId', 'ethereumAgent', 'ethereumAdapter', 'timelock', 'owner', 'eta'] as const)
    if (prepared[key] !== current[key]) throw new Error(`saved plan differs from live binding: ${key}`);
  let prior = -1;
  for (const op of current.operations) {
    const at = prepared.operations.findIndex((x) => x.id === op.id);
    const saved = prepared.operations[at];
    if (
      at <= prior ||
      !saved ||
      Object.keys(op).some((field) => op[field as keyof Operation] !== saved[field as keyof Operation])
    )
      throw new Error('required connectivity changed since preparation; inspect the queued batch before proceeding');
    prior = at;
  }
  return current.operations;
}

async function snapshot(key: Network, provider: JsonRpcProvider, expectedOwner: string) {
  const m = loadManifest(key),
    entry = NETWORKS[key];
  if (
    !entry ||
    m.network !== key ||
    String(m.chainId) !== entry.chainId.toString() ||
    m.role !== entry.role ||
    m.phase < 3 ||
    (m.profile ?? 'production') !== PROFILE
  )
    throw new Error(`${key}: expected matching phase-3 ${PROFILE} manifest`);
  const [network, block] = await Promise.all([provider.getNetwork(), provider.getBlock('latest')]);
  if (!block?.hash || network.chainId !== entry.chainId) throw new Error(`${key}: RPC chain or block mismatch`);
  const c = m.contracts,
    blockTag = block.number,
    at = { blockTag };
  // Verify the implementation behind each proxy as well as its deployed shell.
  const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  for (const proxy of key === 'base' ? ['ChainAgent', 'TickAccountant'] : ['ChainAgent']) {
    const slot = await provider.getStorage(c[proxy], implementationSlot, blockTag);
    const implementation = c[proxy + 'Implementation'];
    if (
      !equal('0x' + slot.slice(-40), implementation) ||
      keccak256(await provider.getCode(implementation, blockTag)) !== m.codehashes[proxy + 'Implementation']
    )
      throw new Error(`${key}: active ${proxy} implementation differs from deployment`);
  }
  for (const [addressKey, hashKey] of [
    ['Timelock', 'Timelock'],
    ['ChainAgent', 'ChainAgent#proxy'],
    ['CctpV2Adapter', 'CctpV2Adapter'],
    ...(key === 'base' ? [['TickAccountant', 'TickAccountant#proxy']] : []),
  ]) {
    const code = await provider.getCode(c[addressKey], blockTag);
    if (code === '0x' || keccak256(code) !== m.codehashes[hashKey])
      throw new Error(`${key}: ${addressKey} differs from deployment`);
  }
  const agent = new Contract(c.ChainAgent, CHAIN_AGENT, provider);
  const adapter = new Contract(
    c.CctpV2Adapter,
    [...ADAPTER, 'function chainIdOfDomain(uint32) view returns(uint64)'],
    provider,
  );
  const timelock = new Contract(c.Timelock, timelockAbi, provider);
  const [owner, delay, grace, agentGov, adapterGov, boundAgent, trusted] = await Promise.all([
    timelock.owner(at),
    timelock.delay(at),
    timelock.GRACE_PERIOD(at),
    agent.getTimelock(at),
    adapter.governance(at),
    adapter.agent(at),
    agent.isAdapter(c.CctpV2Adapter, at),
  ]);
  if (
    !equal(owner, expectedOwner) ||
    !equal(agentGov, c.Timelock) ||
    !equal(adapterGov, c.Timelock) ||
    !equal(boundAgent, c.ChainAgent) ||
    !trusted
  )
    throw new Error(`${key}: governance owner or adapter wiring differs from release`);
  return {
    key,
    provider,
    m,
    block,
    at,
    owner: getAddress(owner),
    delay: BigInt(delay),
    grace: BigInt(grace),
    timelock,
    agent,
    adapter,
  };
}

async function peerChanges(src: Awaited<ReturnType<typeof snapshot>>, dst: Awaited<ReturnType<typeof snapshot>>) {
  const chain = NETWORKS[dst.key],
    local = NETWORKS[src.key],
    to = dst.m.contracts,
    at = src.at;
  const [remote, domainChainId, isPeer, route] = await Promise.all([
    src.adapter.remotes(chain.chainId, at),
    src.adapter.chainIdOfDomain(chain.cctp.domain, at),
    src.agent.isPeer(chain.chainId, to.ChainAgent, at),
    src.agent.getRoute(currentRouteId(local, chain.chainId), at),
  ]);
  return ethereumPeerChanges(src.key, dst.key, src.m.contracts, to, { remote, domainChainId, isPeer, route });
}

async function run() {
  const argv = process.argv.slice(2);
  if (
    argv.length !== 4 ||
    !['--eta', '--check'].includes(argv[1]) ||
    argv[3] === '' ||
    !['base', 'arbitrum'].includes(argv[0])
  )
    throw new Error(
      'usage: prepare-ethereum-connectivity.ts <base|arbitrum> <--eta UNIX_SECONDS|--check ORIGINAL_JSON> <new-output.json>',
    );
  const key = argv[0] as Local,
    checked = argv[1] === '--check';
  const saved: SavedPlan | undefined = checked ? JSON.parse(fs.readFileSync(argv[2], 'utf8')) : undefined;
  const eta = BigInt(saved ? saved.eta : argv[2]);
  const expectedOwner = process.env.CROSSCHAIN_SAFE;
  if (!expectedOwner || equal(expectedOwner, ZeroAddress))
    throw new Error('set CROSSCHAIN_SAFE to the expected Timelock owner');
  const localRpc = new JsonRpcProvider(rpcUrl(key)),
    ethRpc = new JsonRpcProvider(rpcUrl('mainnet'));
  try {
    const [src, eth] = await Promise.all([
      snapshot(key, localRpc, expectedOwner),
      snapshot('mainnet', ethRpc, expectedOwner),
    ]);
    if ((await peerChanges(eth, src)).length) throw new Error(`mainnet phase-2 connectivity to ${key} is incomplete`);
    const calls = await peerChanges(src, eth);
    if (key === 'base') {
      const accountant = new Contract(src.m.contracts.TickAccountant, TICK_ACCOUNTANT, localRpc);
      if (!equal(await accountant.getTimelock(src.at), src.m.contracts.Timelock))
        throw new Error('Base accountant Timelock mismatch');
      const [chains, registered] = await Promise.all([
        accountant.chainIds(src.at),
        accountant.isAgent(1n, eth.m.contracts.ChainAgent, src.at),
      ]);
      calls.push(
        ...ethereumAccountingChanges(src.m.contracts.TickAccountant, eth.m.contracts.ChainAgent, {
          chains,
          registered,
        }),
      );
    }
    const now = BigInt(src.block.timestamp);
    if (!checked && calls.length && eta < now + src.delay)
      throw new Error('ETA leaves less than the current Timelock delay');
    const plan: SavedPlan = {
      network: key,
      chainId: src.m.chainId,
      ethereumAgent: eth.m.contracts.ChainAgent,
      ethereumAdapter: eth.m.contracts.CctpV2Adapter,
      timelock: src.m.contracts.Timelock,
      owner: src.owner,
      eta: String(eta),
      operations: calls.map((c) => timelockOperation(c, eta)),
    };
    if (saved) remainingOperations(saved, plan);
    const statuses = await Promise.all(
      plan.operations.map(async (op) => {
        const queued = await src.timelock.queued(op.id, src.at);
        const status = queued
          ? now < eta
            ? 'waiting'
            : now <= eta + src.grace
            ? 'executable'
            : 'expired'
          : now + src.delay <= eta
          ? 'queueable'
          : 'queue-window-closed';
        return { id: op.id, queued, status };
      }),
    );
    // An already satisfied operation may still be queued if another governance action
    // satisfied it. In particular, a stale setChains must never be executed.
    const obsolete = (saved?.operations ?? []).filter((op) => !plan.operations.some((pending) => pending.id === op.id));
    const supersededQueued = [];
    for (const op of obsolete) {
      if (await src.timelock.queued(op.id, src.at)) supersededQueued.push(op.id);
    }
    const result = {
      ...plan,
      supersededQueued,
      delay: String(src.delay),
      expiresAt: String(eta + src.grace),
      statuses,
      sourceBlock: { number: src.block.number, hash: src.block.hash },
      ethereumBlock: { number: eth.block.number, hash: eth.block.hash },
    };
    fs.writeFileSync(argv[3], JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(`${key}: ${calls.length} outstanding Ethereum connectivity operations, ETA ${eta}. Wrote ${argv[3]}`);
  } finally {
    localRpc.destroy();
    ethRpc.destroy();
  }
}
if (require.main === module)
  run().catch((error) => {
    // Relay local validation messages; ethers transport errors can include authenticated RPC URLs.
    console.error(error.code ? `Ethereum connectivity read failed (${error.code})` : error.message);
    process.exitCode = 1;
  });
