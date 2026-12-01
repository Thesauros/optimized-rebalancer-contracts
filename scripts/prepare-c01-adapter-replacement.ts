/**
 * C-01 (audit 2026-12-01): unsigned plans that replace the live, vulnerable CctpV2Adapters on the
 * Base hub, Arbitrum and Ethereum. Read-only: no signer exists here and every RPC request passes the
 * read-only allowlist of ReadOnlyRpc. The owner deploys and signs every transaction.
 *
 *   FOUNDRY_PROFILE=release forge build contracts/crosschain/ChainAgent.sol contracts/crosschain/bridges/CctpV2Adapter.sol
 *   CROSSCHAIN_PROFILE=stand npm run prepare:c01-adapter-replacement -- \
 *     [--implementation-base 0x..] [--implementation-arbitrum 0x..] [--implementation-mainnet 0x..] \
 *     [--adapter-base 0x..] [--adapter-arbitrum 0x..] [--adapter-mainnet 0x..] [--eta <unix>] [--out <dir>]
 *
 * Order per chain (audit/2026-12-01-crosschain/FIX-BRIEF.md §4 WP3, C01 §6):
 *   1. guardian: disableRoute on every live EVM route (instant);
 *   2. ProxyAdmin owner: upgradeAndCall of the ChainAgent proxy to this branch's implementation
 *      (adds disableAdapter; storage layout unchanged);
 *   3. guardian: disableAdapter(old adapter) (instant);
 *   4. deployer: deploy the header-bound CctpV2Adapter, setRemote for every hub <-> spoke peer,
 *      transferGovernance(Timelock);
 *   5. Timelock owner: queue, wait the delay, execute setAdapter(old, false), setAdapter(new, true),
 *      addRoute under the next route version with registry limits and, on spokes, setPeer(.., false)
 *      for every spoke <-> spoke peer that exists (CFG-9, owner decision D2).
 * Timelock calls use the signature form, never raw calldata with an empty signature (CFG-7).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AbiCoder, Contract, FunctionFragment, Interface, ZeroAddress, getAddress, keccak256, toQuantity } from 'ethers';
import { PROFILE, fullNetworks, routeId, routeVersion, trustsPeer, type NetworkEntry, type RouteLimits } from '../deploy/crosschain/registry';
import { ReadOnlyRpc, cleanError, writeBundle } from './prepare-gauntlet-v2-deploy';

const ROOT = path.resolve(__dirname, '..');
export const CHANGE = 'crosschain-c01-adapter-replacement';
export const CHAINS = ['base', 'arbitrum', 'mainnet'] as const;
export type ChainKey = (typeof CHAINS)[number];
export const RPC_ENV: Record<ChainKey, string> = { base: 'BASE_RPC_URL', arbitrum: 'ARBITRUM_RPC_URL', mainnet: 'ETHEREUM_RPC_URL' };
/** Runtime of the live ChainAgent implementation on all three chains: a build of d705dd9 (verified 2026-12-01). */
export const LEGACY_CHAIN_AGENT_RUNTIME_HASH = '0xe55493176a611f9137ce67c128b581a60c6f868b0d9ef55c116ecad1e5d7b50f';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const GUARDIAN_ROLE = keccak256(Buffer.from('GUARDIAN_ROLE'));
const ETA_MARGIN = 3600;
/** Upper bound on transfers walked per agent for the in-flight check. */
const MAX_NONCE = 1000;

export const AGENT_ABI = [
  'function getTimelock() view returns(address)', 'function nonce() view returns(uint256)',
  'function asset() view returns(address)', 'function hasRole(bytes32,address) view returns(bool)',
  'function isAdapter(address) view returns(bool)', 'function isPeer(uint64,address) view returns(bool)',
  'function getRoute(bytes32) view returns((address adapter,uint64 dstChainId,address dstAgent,uint16 maxFeeBps,bool enabled,uint128 maxPerTransfer,uint128 capacity,uint128 refillPerSecond,uint128 level,uint64 updatedAt))',
  'function getSent(bytes32) view returns((bytes32 routeId,uint64 dstChainId,uint64 sentAt,uint128 amount,uint128 minReceive,uint128 writtenDown))',
  'function getReceived(bytes32) view returns((uint64 srcChainId,uint64 receivedAt,uint128 amount))',
  'function disableRoute(bytes32)', 'function disableAdapter(address)',
];
export const ADAPTER_ABI = [
  'function governance() view returns(address)', 'function agent() view returns(address)', 'function asset() view returns(address)',
  'function remotes(uint64) view returns(uint32 domain,address adapter,bool set)',
  'function setRemote(uint64,uint32,address)', 'function transferGovernance(address)',
];
const ADMIN_ABI = ['function owner() view returns(address)', 'function UPGRADE_INTERFACE_VERSION() view returns(string)',
  'function upgradeAndCall(address,address,bytes) payable'];
const TIMELOCK_ABI = ['function owner() view returns(address)', 'function delay() view returns(uint256)',
  'function queued(bytes32) view returns(bool)',
  'function queue(address,uint256,string,bytes,uint256) returns(bytes32)',
  'function execute(address,uint256,string,bytes,uint256) payable returns(bytes)',
  'function cancel(address,uint256,string,bytes,uint256)'];

type Tx = { from: string; to: string; value: '0'; data: string };
export type PlannedCall = Tx & { description: string; signature: string; args: string[]; done: boolean };
export type DelayedCall = {
  description: string; target: string; signature: string; args: string[]; data: string; eta: number;
  transactionId: string; queued: boolean; queue: Tx; execute: Tx; cancel: Tx;
};
export type RouteSnapshot = {
  dst: ChainKey; dstChainId: string; dstAgent: string; limits: { maxFeeBps: number; maxPerTransfer: string; capacity: string; refillPerSecond: string };
  current: { version: number; id: string; adapter: string; dstAgent: string; enabled: boolean };
  next: { version: number; id: string; adapter: string; enabled: boolean };
};
export type ChainSnapshot = {
  key: ChainKey; chainId: number; role: 'hub' | 'spoke'; profile: string;
  block: number; blockHash: string; timestamp: number;
  agent: string; asset: string; implementation: string; implementationRuntimeHash: string;
  proxyAdmin: string; proxyAdminOwner: string; adminInterfaceVersion: string;
  timelock: string; timelockOwner: string; timelockDelay: number;
  /** Governance EOA: deployer, ProxyAdmin/Timelock owner, guardian and ADMIN in the stand profile. */
  governance: string; governanceCode: string; guardianHasRole: boolean;
  oldAdapter: string; oldAdapterRuntimeHash: string; oldAdapterTrusted: boolean;
  cctp: { domain: number; tokenMessenger: string; messageTransmitter: string; minFinalityThreshold: number };
  nonce: number; inFlight: { transferId: string; dstChainId: string; amount: string }[];
  routes: RouteSnapshot[];
  spokePeers: { key: ChainKey; chainId: string; agent: string; trusted: boolean }[];
  newImplementation?: { address: string; runtimeHash: string; matchesBuild: boolean };
  newAdapter?: { address: string; runtimeMatchesBuild: boolean; governance: string; agent: string;
    remotes: Record<string, { domain: number; adapter: string; set: boolean }> };
};
export type Build = {
  implementation: { creation: string; runtimeHash: string; provenance: Record<string, unknown> };
  adapter: { creationByChain: Record<ChainKey, string>; runtimeHashByChain: Record<ChainKey, string>; provenance: Record<string, unknown> };
};

const coder = AbiCoder.defaultAbiCoder();
const agentIface = new Interface(AGENT_ABI);
const adapterIface = new Interface(ADAPTER_ABI);
const adminIface = new Interface(ADMIN_ABI);
const timelockIface = new Interface(TIMELOCK_ABI);
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
function address(value: string): string {
  const a = getAddress(value);
  if (a === ZeroAddress) throw new Error('zero address is not a release target');
  return a;
}
const limitsOf = (l: RouteLimits) => ({ maxFeeBps: l.maxFeeBps, maxPerTransfer: l.maxPerTransfer.toString(),
  capacity: l.capacity.toString(), refillPerSecond: l.refillPerSecond.toString() });

/** The route id versions this change moves to: one above the registry's current one. */
export function nextRouteVersion(entry: NetworkEntry, dstChainId: bigint): number {
  return routeVersion(entry, dstChainId) + 1;
}

function call(from: string, to: string, iface: Interface, signature: string, args: unknown[], description: string, done: boolean): PlannedCall {
  const fragment = iface.getFunction(signature);
  if (!fragment) throw new Error(`unknown function ${signature}`);
  return { description, from, to, value: '0', data: iface.encodeFunctionData(fragment, args), signature: fragment.format('sighash'),
    args: args.map(String), done };
}

export function delayedCall(timelock: string, owner: string, target: string, signature: string, args: unknown[], eta: number,
  description: string): DelayedCall {
  // Signature form: Timelock prepends the selector of `signature` to `data` (CFG-7 forbids the raw form).
  const fragment = FunctionFragment.from(signature);
  if (fragment.format('sighash') !== signature) throw new Error(`non-canonical Timelock signature ${signature}`);
  const data = coder.encode(fragment.inputs, args);
  const tuple = [target, 0, signature, data, eta];
  const tx = (method: string): Tx => ({ from: owner, to: timelock, value: '0', data: timelockIface.encodeFunctionData(method, tuple) });
  return { description, target, signature, args: args.map(String), data, eta,
    transactionId: keccak256(coder.encode(['address', 'uint256', 'string', 'bytes', 'uint256'], tuple)),
    queued: false, queue: tx('queue'), execute: tx('execute'), cancel: tx('cancel') };
}

/**
 * Pure plan builder. Throws on drift that makes any plan unsafe; returns blockers for missing
 * owner inputs (deployed addresses) or preconditions (WP1, in-flight transfers), in which case
 * the affected steps carry no executable transactions.
 */
export function buildC01Plan(snapshots: Record<ChainKey, ChainSnapshot>, build: Build, options: { eta?: number } = {}) {
  const registry = fullNetworks();
  for (const key of CHAINS) {
    const s = snapshots[key];
    const entry = registry[key];
    if (!s || s.key !== key || BigInt(s.chainId) !== entry.chainId || s.role !== entry.role) throw new Error(`${key}: snapshot identity differs from the registry`);
    if (s.profile !== PROFILE) throw new Error(`${key}: manifest profile ${s.profile} differs from CROSSCHAIN_PROFILE=${PROFILE}; route limits would be wrong`);
    if (s.adminInterfaceVersion !== '5.0.0') throw new Error(`${key}: expected an OZ 5 ProxyAdmin`);
    if (!same(s.timelockOwner, s.governance) || !same(s.proxyAdminOwner, s.governance)) {
      throw new Error(`${key}: Timelock/ProxyAdmin owner is not the governance EOA; this plan assumes the stand's single key`);
    }
    if (!s.guardianHasRole) throw new Error(`${key}: governance EOA lost GUARDIAN_ROLE on the agent`);
    const upgraded = !!s.newImplementation && same(s.implementation, s.newImplementation.address);
    if (!upgraded && s.implementationRuntimeHash !== LEGACY_CHAIN_AGENT_RUNTIME_HASH) throw new Error(`${key}: ChainAgent implementation drift`);
    if (!Number.isSafeInteger(s.timelockDelay) || s.timelockDelay < 1800) throw new Error(`${key}: invalid Timelock delay`);
    for (const r of s.routes) {
      if (r.current.version !== 1) throw new Error(`${key}: route ${r.dst} is already at version ${r.current.version}; this plan replaces v1 routes only`);
      if (!same(r.current.adapter, s.oldAdapter) || !same(r.current.dstAgent, r.dstAgent)) throw new Error(`${key}: live route to ${r.dst} differs from the manifest`);
      if (r.next.adapter !== ZeroAddress && !(s.newAdapter && same(r.next.adapter, s.newAdapter.address))) {
        throw new Error(`${key}: next route id ${r.next.id} to ${r.dst} is already used by another adapter`);
      }
    }
  }

  const blockers: Record<ChainKey, string[]> = { base: [], arbitrum: [], mainnet: [] };
  const newAdapter: Partial<Record<ChainKey, string>> = {};
  for (const key of CHAINS) {
    const s = snapshots[key];
    if (s.governanceCode !== '0x') blockers[key].push(`WP1 (CFG-1): governance EOA carries code ${s.governanceCode} on ${key}; clear the EIP-7702 delegation first`);
    if (s.inFlight.length) blockers[key].push(`${s.inFlight.length} transfer(s) from ${key} not yet received; disabling the old adapter on the destination strands them`);
    if (!s.newImplementation) blockers[key].push('new ChainAgent implementation not deployed yet (step 2 needs its address)');
    else if (!s.newImplementation.matchesBuild || s.newImplementation.runtimeHash !== build.implementation.runtimeHash) {
      throw new Error(`${key}: deployed implementation ${s.newImplementation.address} does not match this branch's release build`);
    }
    if (!s.newAdapter) blockers[key].push('new CctpV2Adapter not deployed yet (steps 4-5 need its address)');
    else {
      if (!s.newAdapter.runtimeMatchesBuild || !same(s.newAdapter.agent, s.agent)) throw new Error(`${key}: deployed adapter ${s.newAdapter.address} does not match the release build for this agent`);
      newAdapter[key] = address(s.newAdapter.address);
    }
  }
  const adaptersReady = CHAINS.every((k) => newAdapter[k]);

  const plans = {} as Record<ChainKey, ReturnType<typeof chainPlan>>;
  function chainPlan(key: ChainKey) {
    const s = snapshots[key];
    const entry = registry[key];
    const gov = address(s.governance);
    const local = blockers[key];
    const wp1 = local.filter((b) => b.startsWith('WP1'));
    const inFlightAnywhere = CHAINS.flatMap((k) => snapshots[k].inFlight.filter((t) => BigInt(t.dstChainId) === entry.chainId)
      .map((t) => `${k} -> ${key} transfer ${t.transferId} (${t.amount}) not received`));
    const upgraded = !!s.newImplementation && same(s.implementation, s.newImplementation.address);

    const step1 = s.routes.filter((r) => r.current.adapter !== ZeroAddress).map((r) => call(gov, s.agent, agentIface, 'disableRoute(bytes32)', [r.current.id],
      `disable v${r.current.version} route ${key} -> ${r.dst} (old adapter ${s.oldAdapter})`, !r.current.enabled));
    const step2 = s.newImplementation ? [call(gov, s.proxyAdmin, adminIface, 'upgradeAndCall(address,address,bytes)',
      [s.agent, address(s.newImplementation.address), '0x'], `upgrade ChainAgent ${s.agent} to ${s.newImplementation.address} (adds disableAdapter)`, upgraded)] : [];
    const step3 = [call(gov, s.agent, agentIface, 'disableAdapter(address)', [s.oldAdapter], `disable old adapter ${s.oldAdapter} (instant, needs step 2)`, !s.oldAdapterTrusted)];
    const trusted = CHAINS.filter((k) => k !== key && trustsPeer(entry, registry[k]));
    const step4calls: PlannedCall[] = [];
    if (adaptersReady) {
      const mine = s.newAdapter!;
      for (const peer of trusted) {
        const p = registry[peer];
        const have = mine.remotes[p.chainId.toString()];
        step4calls.push(call(gov, newAdapter[key]!, adapterIface, 'setRemote(uint64,uint32,address)', [p.chainId, p.cctp.domain, newAdapter[peer]!],
          `new adapter remote ${peer}: domain ${p.cctp.domain}, adapter ${newAdapter[peer]}`,
          !!have?.set && have.domain === p.cctp.domain && same(have.adapter, newAdapter[peer])));
      }
      step4calls.push(call(gov, newAdapter[key]!, adapterIface, 'transferGovernance(address)', [s.timelock],
        `hand adapter governance to the Timelock ${s.timelock}`, same(mine.governance, s.timelock)));
    }
    const delay = s.timelockDelay;
    const eta = options.eta ?? s.timestamp + delay + ETA_MARGIN;
    if (!Number.isSafeInteger(eta) || eta < s.timestamp + delay) throw new Error(`${key}: ETA ${eta} is earlier than snapshot + Timelock delay; regenerate`);
    const step5: DelayedCall[] = [];
    if (newAdapter[key]) {
      const tl = (target: string, signature: string, args: unknown[], description: string) =>
        step5.push(delayedCall(s.timelock, gov, target, signature, args, eta, description));
      tl(s.agent, 'setAdapter(address,bool)', [s.oldAdapter, false], `stop trusting the old adapter ${s.oldAdapter}`);
      tl(s.agent, 'setAdapter(address,bool)', [newAdapter[key], true], `trust the new adapter ${newAdapter[key]}`);
      for (const r of s.routes) {
        tl(s.agent, 'addRoute(bytes32,address,uint64,address,uint16,uint128,uint128,uint128)',
          [r.next.id, newAdapter[key], BigInt(r.dstChainId), r.dstAgent, r.limits.maxFeeBps, BigInt(r.limits.maxPerTransfer),
            BigInt(r.limits.capacity), BigInt(r.limits.refillPerSecond)],
          `route ${key} -> ${r.dst} v${r.next.version} ${r.next.id} through the new adapter, ${PROFILE} limits`);
      }
      for (const p of s.spokePeers.filter((x) => x.trusted)) {
        tl(s.agent, 'setPeer(uint64,address,bool)', [BigInt(p.chainId), p.agent, false], `remove spoke <-> spoke peer ${p.key} ${p.agent} (CFG-9, D2)`);
      }
    }
    const step = (n: number, title: string, signer: string, txs: unknown[], stepBlockers: string[], dependsOn: string[] = []) =>
      ({ step: n, title, signer, waitsForWP1: true, dependsOn, blockers: stepBlockers, ready: stepBlockers.length === 0, transactions: stepBlockers.length ? [] : txs });
    return {
      network: key, chainId: s.chainId, role: s.role, snapshot: s,
      steps: [
        step(1, 'Guardian: disable every live EVM route (instant)', `guardian ${gov}`, step1, wp1),
        step(2, 'ProxyAdmin owner: upgrade the ChainAgent proxy to the release implementation', `ProxyAdmin owner ${gov}`, step2,
          [...wp1, ...(s.newImplementation ? [] : ['deploy the implementation (deployments.implementation) and regenerate with --implementation-' + key])],
          ['step 1']),
        step(3, 'Guardian: disable the old adapter (instant)', `guardian ${gov}`, step3,
          [...wp1, ...(s.newImplementation ? [] : ['step 2 must be executed first']), ...inFlightAnywhere], ['step 2', 'every in-flight transfer to this chain received']),
        step(4, 'Deployer: deploy the new adapter, set hub <-> spoke remotes, hand governance to the Timelock', `deployer ${gov}`, step4calls,
          [...wp1, ...(adaptersReady ? [] : ['all three new adapters must be deployed (deployments.adapter) and passed with --adapter-<chain>'])],
          ['new adapters deployed on all three chains']),
        step(5, 'Timelock owner: queue now, execute after the delay', `Timelock owner ${gov}`, step5,
          [...wp1, ...(newAdapter[key] ? [] : ['the new adapter address is needed']), ...inFlightAnywhere],
          ['step 3', 'step 4 on all three chains']),
      ],
      deployments: {
        implementation: { from: gov, to: null, value: '0', data: build.implementation.creation, expectedRuntimeHash: build.implementation.runtimeHash,
          deployed: s.newImplementation?.address ?? null, note: 'no constructor arguments; the same creation code on every chain' },
        adapter: { from: gov, to: null, value: '0', data: build.adapter.creationByChain[key], expectedRuntimeHash: build.adapter.runtimeHashByChain[key],
          deployed: newAdapter[key] ?? null,
          constructor: { asset: s.asset, agent: s.agent, governance: gov, tokenMessenger: s.cctp.tokenMessenger,
            messageTransmitter: s.cctp.messageTransmitter, minFinalityThreshold: s.cctp.minFinalityThreshold } },
      },
      timelock: { address: s.timelock, delay, eta, etaIso: new Date(eta * 1000).toISOString() },
      afterExecution: afterExecution(key, s, newAdapter[key]),
      postconditions: [
        `isAdapter(${s.oldAdapter}) == false and isAdapter(new adapter) == true on ${s.agent}`,
        ...s.routes.map((r) => `route ${key} -> ${r.dst}: v1 ${r.current.id} disabled; v${r.next.version} ${r.next.id} enabled through the new adapter with registry limits`),
        ...s.spokePeers.map((p) => `isPeer(${p.chainId}, ${p.agent}) == false (CFG-9)`),
        `new adapter governance == Timelock ${s.timelock}; remotes only for ${trusted.join(', ')}`,
        `ChainAgent implementation == the release build (runtime ${build.implementation.runtimeHash})`,
      ],
    };
  }
  for (const key of CHAINS) plans[key] = chainPlan(key);
  const all = CHAINS.flatMap((k) => blockers[k].map((b) => `${k}: ${b}`));
  return {
    status: all.length ? 'DRAFT_NOT_SIGNABLE' : 'UNSIGNED_READY_FOR_FORK_AND_HUMAN_REVIEW',
    mode: 'READ_ONLY_NO_SIGNING_NO_BROADCAST', change: CHANGE, profile: PROFILE, blockers: all,
    build: { implementation: build.implementation.provenance, adapter: build.adapter.provenance },
    order: [
      'All chains: step 1 (contain), then wait until every in-flight transfer is received',
      'All chains: step 2, then step 3 (old adapters can no longer book receipts)',
      'All chains: deploy the new adapter; regenerate with all three --adapter-<chain>; step 4 on every chain',
      'All chains: step 5 queue; after the delay step 5 execute; then one small real round trip hub -> spoke -> hub per spoke',
      'Then update deployments/*/crosschain.json and the registry route versions (afterExecution)',
    ],
    plans,
  };
}

function afterExecution(key: ChainKey, s: ChainSnapshot, adapter?: string) {
  return {
    manifest: `deployments/${key}/crosschain.json`,
    contracts: { CctpV2Adapter: adapter ?? '<new adapter>', ChainAgentImplementation: s.newImplementation?.address ?? '<new implementation>' },
    codehashes: { CctpV2Adapter: 'keccak256 of the new adapter runtime (deployments.adapter.expectedRuntimeHash)',
      ChainAgentImplementation: 'keccak256 of the new implementation runtime (deployments.implementation.expectedRuntimeHash)' },
    txs: 'deployment transactions of both contracts; deploymentHistory: previous adapter/implementation, upgrade and Timelock execution txs',
    registry: `deploy/crosschain/registry.ts ${key}.routeVersions = { ${s.routes.map((r) => `'${r.dstChainId}': ${r.next.version}`).join(', ')} }`,
    verify: `npx hardhat run deploy/crosschain/04-verify.ts --network ${netOf(key).hardhatName} (ops/src/checks/deployment.ts) must pass`,
  };
}
const netOf = (key: ChainKey) => fullNetworks()[key];

/** Foundry release artifact (`FOUNDRY_PROFILE=release`) with compiler settings and source freshness checked. */
export function loadReleaseArtifact(name: string, source: string, root = ROOT) {
  const file = path.join(root, 'out/release', path.basename(source), `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`missing ${path.relative(root, file)}; run FOUNDRY_PROFILE=release forge build ${source}`);
  const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
  const meta = artifact.metadata;
  if (!meta?.compiler?.version?.startsWith('0.8.33+') || meta.settings?.evmVersion !== 'paris' ||
      meta.settings?.optimizer?.enabled !== true || meta.settings?.optimizer?.runs !== 200) {
    throw new Error(`${name}: build with solc 0.8.33, optimizer 200, EVM Paris (FOUNDRY_PROFILE=release)`);
  }
  if (meta.settings?.compilationTarget?.[source] !== name) throw new Error(`${name}: artifact compilation target mismatch`);
  for (const [src, info] of Object.entries(meta.sources) as [string, { keccak256: string }][]) {
    const onDisk = path.join(root, src);
    if (!fs.existsSync(onDisk) || keccak256(fs.readFileSync(onDisk)) !== info.keccak256) throw new Error(`${name}: stale build input ${src}`);
  }
  const creation: string = artifact.bytecode.object;
  const runtime: string = artifact.deployedBytecode.object;
  if (!/^0x[0-9a-f]+$/i.test(creation) || Object.keys(artifact.bytecode.linkReferences ?? {}).length) throw new Error(`${name}: unlinked or empty bytecode`);
  return { abi: artifact.abi, creation, runtime, provenance: { contract: `${source}:${name}`, compiler: meta.compiler.version,
    evmVersion: meta.settings.evmVersion, optimizer: meta.settings.optimizer, metadataHash: keccak256(Buffer.from(artifact.rawMetadata)),
    creationHash: keccak256(creation), sources: Object.keys(meta.sources).length } };
}

type Manifest = { network: string; chainId: string; role: string; profile: string; deployer: string; contracts: Record<string, string>; codehashes: Record<string, string> };
export function loadManifest(key: ChainKey, root = ROOT): Manifest {
  return JSON.parse(fs.readFileSync(path.join(root, 'deployments', key, 'crosschain.json'), 'utf8'));
}

/** Reads one chain at one block. Cross-chain facts (in-flight receipts) are filled in by `prepareC01`. */
export async function snapshotChain(rpc: ReadOnlyRpc, key: ChainKey, manifests: Record<ChainKey, Manifest>,
  inputs: { implementation?: string; adapter?: string }, build: { implementationRuntime: string; adapterCreation: string }): Promise<ChainSnapshot> {
  const reg = fullNetworks();
  const entry = reg[key];
  const m = manifests[key];
  if (m.network !== key || m.chainId !== entry.chainId.toString() || m.role !== entry.role) throw new Error(`${key}: manifest identity mismatch`);
  if (BigInt(await rpc.send('eth_chainId', [])) !== entry.chainId) throw new Error(`${key}: RPC serves another chain`);
  const block = await rpc.getBlock('latest');
  if (!block?.hash) throw new Error(`${key}: no canonical snapshot block`);
  const at = { blockTag: block.number };
  const agentAddr = address(m.contracts.ChainAgent);
  const oldAdapter = address(m.contracts.CctpV2Adapter);
  const agent = new Contract(agentAddr, AGENT_ABI, rpc);
  const slot = async (s: string) => address('0x' + (await rpc.getStorage(agentAddr, s, block.number)).slice(-40));
  const [implementation, proxyAdmin] = await Promise.all([slot(IMPL_SLOT), slot(ADMIN_SLOT)]);
  const admin = new Contract(proxyAdmin, ADMIN_ABI, rpc);
  const timelock = address(await agent.getTimelock(at));
  if (!same(timelock, m.contracts.Timelock)) throw new Error(`${key}: agent Timelock differs from the manifest`);
  const tl = new Contract(timelock, TIMELOCK_ABI, rpc);
  const [proxyAdminOwner, adminInterfaceVersion, timelockOwner, delay, nonce, asset, oldAdapterTrusted, guardianHasRole,
    implCode, governanceCode, oldAdapterCode] = await Promise.all([
    admin.owner(at), admin.UPGRADE_INTERFACE_VERSION(at), tl.owner(at), tl.delay(at), agent.nonce(at), agent.asset(at),
    agent.isAdapter(oldAdapter, at), agent.hasRole(GUARDIAN_ROLE, m.deployer, at),
    rpc.getCode(implementation, block.number), rpc.getCode(m.deployer, block.number), rpc.getCode(oldAdapter, block.number)]);
  if (!same(asset, entry.usdc)) throw new Error(`${key}: agent asset differs from the registry`);
  const oldAdapterRuntimeHash = keccak256(oldAdapterCode);
  if (oldAdapterRuntimeHash !== m.codehashes.CctpV2Adapter) throw new Error(`${key}: live adapter code differs from the manifest`);

  const routes: RouteSnapshot[] = [];
  const spokePeers: ChainSnapshot['spokePeers'] = [];
  for (const peerKey of CHAINS) {
    if (peerKey === key) continue;
    const peer = reg[peerKey];
    const peerAgent = address(manifests[peerKey].contracts.ChainAgent);
    if (!trustsPeer(entry, peer)) {
      spokePeers.push({ key: peerKey, chainId: peer.chainId.toString(), agent: peerAgent, trusted: await agent.isPeer(peer.chainId, peerAgent, at) });
      const v1 = await agent.getRoute(routeId(entry.chainId, peer.chainId), at);
      if (v1.adapter !== ZeroAddress) throw new Error(`${key}: unexpected spoke <-> spoke route to ${peerKey}`);
      continue;
    }
    const limits = entry.routes[peer.chainId.toString()];
    if (!limits) throw new Error(`${key}: registry has no route to ${peerKey}`);
    const version = routeVersion(entry, peer.chainId);
    const nextVersion = nextRouteVersion(entry, peer.chainId);
    const currentId = routeId(entry.chainId, peer.chainId, version);
    const nextId = routeId(entry.chainId, peer.chainId, nextVersion);
    const [cur, nxt] = await Promise.all([agent.getRoute(currentId, at), agent.getRoute(nextId, at)]);
    routes.push({ dst: peerKey, dstChainId: peer.chainId.toString(), dstAgent: peerAgent, limits: limitsOf(limits),
      current: { version, id: currentId, adapter: getAddress(cur.adapter), dstAgent: getAddress(cur.dstAgent), enabled: cur.enabled },
      next: { version: nextVersion, id: nextId, adapter: getAddress(nxt.adapter), enabled: nxt.enabled } });
  }
  // registry routes to chains without a manifest (Monad) must not exist on chain under any id we would reuse
  for (const [other, net] of Object.entries(reg)) {
    if ((CHAINS as readonly string[]).includes(other) || !entry.routes[net.chainId.toString()]) continue;
    const r = await agent.getRoute(routeId(entry.chainId, net.chainId, routeVersion(entry, net.chainId)), at);
    if (r.adapter !== ZeroAddress) throw new Error(`${key}: live route to ${other}, which this plan does not cover`);
  }

  let newImplementation: ChainSnapshot['newImplementation'];
  if (inputs.implementation) {
    const code = await rpc.getCode(address(inputs.implementation), block.number);
    newImplementation = { address: address(inputs.implementation), runtimeHash: keccak256(code), matchesBuild: code.toLowerCase() === build.implementationRuntime.toLowerCase() };
  }
  let newAdapter: ChainSnapshot['newAdapter'];
  if (inputs.adapter) {
    const a = address(inputs.adapter);
    const [code, expected] = await Promise.all([rpc.getCode(a, block.number),
      rpc.send('eth_call', [{ from: m.deployer, data: build.adapterCreation, gas: '0x1312d00' }, toQuantity(block.number)])]);
    const ad = new Contract(a, ADAPTER_ABI, rpc);
    const remotes: NonNullable<ChainSnapshot['newAdapter']>['remotes'] = {};
    for (const peerKey of CHAINS) {
      if (peerKey === key) continue;
      const r = await ad.remotes(reg[peerKey].chainId, at);
      remotes[reg[peerKey].chainId.toString()] = { domain: Number(r.domain), adapter: getAddress(r.adapter), set: r.set };
    }
    newAdapter = { address: a, runtimeMatchesBuild: code !== '0x' && code.toLowerCase() === String(expected).toLowerCase(),
      governance: address(await ad.governance(at)), agent: address(await ad.agent(at)), remotes };
  }
  return {
    key, chainId: Number(entry.chainId), role: entry.role, profile: m.profile, block: block.number, blockHash: block.hash, timestamp: block.timestamp,
    agent: agentAddr, asset: getAddress(asset), implementation, implementationRuntimeHash: keccak256(implCode),
    proxyAdmin, proxyAdminOwner: getAddress(proxyAdminOwner), adminInterfaceVersion,
    timelock, timelockOwner: getAddress(timelockOwner), timelockDelay: Number(delay),
    governance: address(m.deployer), governanceCode: governanceCode.toLowerCase(), guardianHasRole,
    oldAdapter, oldAdapterRuntimeHash, oldAdapterTrusted,
    cctp: { domain: entry.cctp.domain, tokenMessenger: getAddress(entry.cctp.tokenMessenger),
      messageTransmitter: getAddress(entry.cctp.messageTransmitter), minFinalityThreshold: entry.cctp.minFinalityThreshold },
    nonce: Number(nonce), inFlight: [], routes, spokePeers, newImplementation, newAdapter,
  };
}

export function adapterCreation(artifact: { abi: any[]; creation: string }, key: ChainKey, m: Manifest): string {
  const entry = fullNetworks()[key];
  const args = coder.encode(['address', 'address', 'address', 'address', 'address', 'uint32'],
    [entry.usdc, m.contracts.ChainAgent, m.deployer, entry.cctp.tokenMessenger, entry.cctp.messageTransmitter, entry.cctp.minFinalityThreshold]);
  return artifact.creation + args.slice(2);
}

export async function prepareC01(urls: Record<ChainKey, string>,
  inputs: { implementation: Partial<Record<ChainKey, string>>; adapter: Partial<Record<ChainKey, string>>; eta?: number }, root = ROOT) {
  const impl = loadReleaseArtifact('ChainAgent', 'contracts/crosschain/ChainAgent.sol', root);
  const adapter = loadReleaseArtifact('CctpV2Adapter', 'contracts/crosschain/bridges/CctpV2Adapter.sol', root);
  const manifests = Object.fromEntries(CHAINS.map((k) => [k, loadManifest(k, root)])) as Record<ChainKey, Manifest>;
  const rpcs = Object.fromEntries(CHAINS.map((k) => [k, new ReadOnlyRpc(urls[k], Number(fullNetworks()[k].chainId),
    { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 })])) as Record<ChainKey, ReadOnlyRpc>;
  try {
    const creation = Object.fromEntries(CHAINS.map((k) => [k, adapterCreation(adapter, k, manifests[k])])) as Record<ChainKey, string>;
    const snapshots = {} as Record<ChainKey, ChainSnapshot>;
    const runtimeByChain = {} as Record<ChainKey, string>;
    for (const k of CHAINS) {
      snapshots[k] = await snapshotChain(rpcs[k], k, manifests, { implementation: inputs.implementation[k], adapter: inputs.adapter[k] },
        { implementationRuntime: impl.runtime, adapterCreation: creation[k] });
      const runtime = await rpcs[k].send('eth_call', [{ from: manifests[k].deployer, data: creation[k], gas: '0x1312d00' }, toQuantity(snapshots[k].block)]);
      if (runtime === '0x') throw new Error(`${k}: adapter constructor simulation returned empty code`);
      runtimeByChain[k] = keccak256(runtime);
    }
    // in flight: every transfer an agent ever sent must have a receipt on its destination
    const byChainId = Object.fromEntries(CHAINS.map((k) => [fullNetworks()[k].chainId.toString(), k])) as Record<string, ChainKey>;
    for (const k of CHAINS) {
      const s = snapshots[k];
      if (s.nonce > MAX_NONCE) throw new Error(`${k}: nonce ${s.nonce} exceeds the in-flight walk bound`);
      const agent = new Contract(s.agent, AGENT_ABI, rpcs[k]);
      for (let n = 1; n <= s.nonce; n++) {
        const id = keccak256(coder.encode(['uint256', 'address', 'uint256'], [s.chainId, s.agent, n]));
        const sent = await agent.getSent(id, { blockTag: s.block });
        const dst = byChainId[sent.dstChainId.toString()];
        if (!dst) throw new Error(`${k}: transfer ${id} went to chain ${sent.dstChainId}, outside this plan`);
        const d = snapshots[dst];
        const received = await new Contract(d.agent, AGENT_ABI, rpcs[dst]).getReceived(id, { blockTag: d.block });
        if (received.receivedAt === 0n) s.inFlight.push({ transferId: id, dstChainId: sent.dstChainId.toString(), amount: sent.amount.toString() });
      }
    }
    const plan = buildC01Plan(snapshots, {
      implementation: { creation: impl.creation, runtimeHash: keccak256(impl.runtime), provenance: impl.provenance },
      adapter: { creationByChain: creation, runtimeHashByChain: runtimeByChain, provenance: adapter.provenance },
    }, { eta: inputs.eta });
    // annotate Timelock state and simulate what can run on the snapshot state as it is
    for (const k of CHAINS) {
      const s = snapshots[k];
      const tl = new Contract(s.timelock, TIMELOCK_ABI, rpcs[k]);
      const p = plan.plans[k];
      for (const c of p.steps[4].transactions as DelayedCall[]) {
        c.queued = await tl.queued(c.transactionId, { blockTag: s.block });
        if (!c.queued) await rpcs[k].send('eth_call', [{ ...c.queue, value: '0x0' }, toQuantity(s.block)]);
      }
      for (const st of [p.steps[0], p.steps[1]]) {
        for (const c of st.transactions as PlannedCall[]) if (!c.done) await rpcs[k].send('eth_call', [{ ...c, value: '0x0' }, toQuantity(s.block)]);
      }
      const head = await rpcs[k].getBlock(s.block);
      if (head?.hash !== s.blockHash) throw new Error(`${k}: snapshot block reorged; regenerate`);
    }
    return plan;
  } finally {
    for (const k of CHAINS) rpcs[k].destroy();
  }
}

export function parseArgs(args: string[]) {
  const values = [...CHAINS.flatMap((k) => [`--implementation-${k}`, `--adapter-${k}`]), '--eta', '--out'];
  for (let i = 0; i < args.length; i += 2) {
    if (!values.includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error(`unsupported argument ${args[i]}; this tool only reads chain state and cannot deploy, sign or send`);
    }
  }
  const option = (k: string) => { const i = args.indexOf(k); return i < 0 ? undefined : args[i + 1]; };
  const eta = option('--eta');
  if (eta !== undefined && !/^\d+$/.test(eta)) throw new Error('--eta must be unix seconds');
  return {
    implementation: Object.fromEntries(CHAINS.map((k) => [k, option(`--implementation-${k}`)])) as Partial<Record<ChainKey, string>>,
    adapter: Object.fromEntries(CHAINS.map((k) => [k, option(`--adapter-${k}`)])) as Partial<Record<ChainKey, string>>,
    eta: eta === undefined ? undefined : Number(eta), out: option('--out'),
  };
}

export function writePlanBundle(out: string, plan: Awaited<ReturnType<typeof prepareC01>>, root = ROOT) {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  writeBundle(out, {
    ...Object.fromEntries(CHAINS.map((k) => [`${k}.json`, plan.plans[k]])),
    'manifest.json': { change: CHANGE, generatedAt: new Date().toISOString(), status: plan.status, mode: plan.mode, profile: plan.profile,
      blockers: plan.blockers, order: plan.order, build: plan.build, sourceCommit: git('rev-parse', 'HEAD'),
      workingTreeDirty: Boolean(git('status', '--porcelain')), preparationScriptHash: keccak256(fs.readFileSync(__filename)) },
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
  const plan = await prepareC01(urls, args);
  const out = path.resolve(args.out ?? path.join(ROOT, 'deployments/plans', `${CHANGE}-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  writePlanBundle(out, plan);
  console.log(JSON.stringify({ status: plan.status, out, blockers: plan.blockers }, null, 2));
  if (plan.blockers.length) process.exitCode = 2;
}

if (require.main === module) main().catch((error) => { console.error(cleanError(error)); process.exitCode = 1; });
