/**
 * Deployment integrity checks, shared by `deploy/crosschain/04-verify.ts` and
 * the monitor. Read-only. Each check states what the registry and manifests
 * say must be true on-chain.
 */
import { Contract, Provider, ZeroAddress, getAddress, id, keccak256 } from 'ethers';
import { ACCESS, ADAPTER, ADMIN_ROLE, CHAIN_AGENT, EPOCH_VAULT, MORPHO_V2_VAULT, OWNABLE, PROVIDER, PROVIDER_MANAGER, STRATEGY, TICK_ACCOUNTANT, TIMELOCK } from '../abi';
import { NETWORKS, NetworkEntry, currentRouteId, providerLabels, routeId, routeVersion, strategyProviders, trustsPeer } from '../../../deploy/crosschain/registry';
import { loadNativeSpokes } from '../native';

const EXECUTOR_ROLE = id('EXECUTOR_ROLE');
const GUARDIAN_ROLE = id('GUARDIAN_ROLE');
const NAV_UPDATER_ROLE = id('NAV_UPDATER_ROLE');
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
/** `CompoundV3Provider.getIdentifier()`: the key its Comet is registered under in the ProviderManager. */
const COMPOUND_IDENTIFIER = 'Compound_V3_Provider';
/**
 * Returned by `curator()` on every genuine Gauntlet-curated Morpho vault, on Base,
 * Ethereum and Arbitrum alike, and marked verified in Morpho's curator registry.
 */
const GAUNTLET_CURATOR = '0x9E33faAE38ff641094fa68c65c2cE600b3410585';

export interface CheckResult {
  ok: boolean;
  label: string;
  detail: string;
}

export interface ManifestLike {
  network: string;
  profile?: string;
  deployer: string;
  phase: number;
  contracts: Record<string, string>;
  codehashes: Record<string, string>;
}

export interface Identities {
  safe: string;
  navUpdater: string;
  executor: string;
  guardian: string;
}

const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

async function slotAddress(provider: Provider, at: string, slot: string): Promise<string> {
  const raw = await provider.getStorage(at, slot);
  return getAddress('0x' + raw.slice(26));
}

export async function checkDeployment(
  provider: Provider,
  key: string,
  m: ManifestLike,
  manifests: Record<string, ManifestLike>,
  ids: Identities,
  networks: Record<string, NetworkEntry> = NETWORKS,
  purpose: 'verify' | 'monitor' = 'verify',
): Promise<CheckResult[]> {
  const entry: NetworkEntry = networks[key];
  const c = m.contracts;
  const out: CheckResult[] = [];
  const check = (ok: boolean, label: string, detail = '') => out.push({ ok, label, detail });

  check(m.phase >= 3, 'manifest phase', `phase ${m.phase} (3 = handed over)`);
  const stand = m.profile === 'stand';
  // in the stand profile governance may deliberately be the deployer EOA itself
  const deployerIsGovernance = stand && eq(ids.safe, m.deployer);
  if (stand) check(true, 'profile', 'STAND: single-EOA governance allowed; rotate before real TVL (06-rotate-governance.ts)');
  else {
    const code = await provider.getCode(ids.safe);
    check(code !== '0x', 'governance is a contract', code === '0x' ? `${ids.safe} has no code` : ids.safe);
  }

  // proxies: ProxyAdmin owned by the Safe, implementation unchanged since deployment
  const proxies: [string, string][] = [
    ['Strategy', 'StrategyImplementation'],
    ['ChainAgent', 'ChainAgentImplementation'],
  ];
  if (entry.role === 'hub') proxies.push(['TickAccountant', 'TickAccountantImplementation'], ['EpochVault', 'EpochVaultImplementation']);
  for (const [proxy, impl] of proxies) {
    const admin = await slotAddress(provider, c[proxy], ADMIN_SLOT);
    const owner = await new Contract(admin, OWNABLE, provider).owner();
    check(eq(owner, ids.safe), `${proxy} ProxyAdmin owner`, `${owner}`);
    const implNow = await slotAddress(provider, c[proxy], IMPL_SLOT);
    check(eq(implNow, c[impl]), `${proxy} implementation`, `${implNow} (manifest ${c[impl]})`);
    if (m.codehashes[impl]) {
      const h = keccak256(await provider.getCode(implNow));
      check(h === m.codehashes[impl], `${proxy} implementation code`, h === m.codehashes[impl] ? 'matches deployment' : `code hash ${h} differs from deployment`);
    }
  }

  // Timelock
  const tl = new Contract(c.Timelock, TIMELOCK, provider);
  check(eq(await tl.owner(), ids.safe), 'Timelock owner', await tl.owner());

  // AccessManager contracts
  const managed: [string, string[]][] = [
    ['Strategy', [EXECUTOR_ROLE]],
    ['ChainAgent', [EXECUTOR_ROLE, GUARDIAN_ROLE]],
  ];
  if (entry.role === 'hub') managed.push(['TickAccountant', [NAV_UPDATER_ROLE, GUARDIAN_ROLE]], ['EpochVault', [EXECUTOR_ROLE, GUARDIAN_ROLE]]);
  const roleHolder: Record<string, string> = { [EXECUTOR_ROLE]: ids.executor, [GUARDIAN_ROLE]: ids.guardian, [NAV_UPDATER_ROLE]: ids.navUpdater };
  const roleName: Record<string, string> = { [EXECUTOR_ROLE]: 'EXECUTOR', [GUARDIAN_ROLE]: 'GUARDIAN', [NAV_UPDATER_ROLE]: 'NAV_UPDATER' };
  for (const [name, roles] of managed) {
    const ct = new Contract(c[name], ACCESS, provider);
    check(await ct.hasRole(ADMIN_ROLE, ids.safe), `${name} ADMIN = Safe`);
    if (!deployerIsGovernance) check(!(await ct.hasRole(ADMIN_ROLE, m.deployer)), `${name} deployer has no ADMIN`);
    for (const r of [EXECUTOR_ROLE, GUARDIAN_ROLE, NAV_UPDATER_ROLE]) {
      if (eq(roleHolder[r], m.deployer) && stand) continue; // designated holder in the stand profile
      if (await ct.hasRole(r, m.deployer)) check(false, `${name} deployer holds ${roleName[r]}`);
    }
    for (const r of roles) check(await ct.hasRole(r, roleHolder[r]), `${name} ${roleName[r]}`, roleHolder[r]);
    check(eq(await ct.getTimelock(), c.Timelock), `${name} timelock = Timelock`, await ct.getTimelock());
  }

  // transport
  const adapter = new Contract(c.CctpV2Adapter, ADAPTER, provider);
  check(eq(await adapter.governance(), c.Timelock), 'CctpV2Adapter governance = Timelock', await adapter.governance());
  check(eq(await adapter.agent(), c.ChainAgent), 'CctpV2Adapter agent');
  const agent = new Contract(c.ChainAgent, CHAIN_AGENT, provider);
  check(await agent.isAdapter(c.CctpV2Adapter), 'ChainAgent trusts its adapter');
  check(eq(await agent.strategy(), c.Strategy), 'ChainAgent strategy');
  if (entry.role === 'hub') check(eq(await agent.vault(), c.EpochVault), 'hub ChainAgent vault');

  for (const [peerKey, peer] of Object.entries(networks)) {
    if (peerKey === key) continue;
    const pm = manifests[peerKey];
    if (!pm) {
      check(false, `peer ${peerKey} manifest`, 'missing');
      continue;
    }
    const r = await adapter.remotes(peer.chainId);
    if (!trustsPeer(entry, peer)) {
      // CFG-9: spokes must not trust each other
      check(!r.set, `no adapter remote ${peerKey} (spoke <-> spoke)`, r.set ? `${r.adapter} domain ${r.domain}` : undefined);
      check(!(await agent.isPeer(peer.chainId, pm.contracts.ChainAgent)), `no agent peer ${peerKey} (spoke <-> spoke)`);
      continue;
    }
    check(r.set && eq(r.adapter, pm.contracts.CctpV2Adapter) && Number(r.domain) === peer.cctp.domain, `adapter remote ${peerKey}`, `${r.adapter} domain ${r.domain}`);
    check(await agent.isPeer(peer.chainId, pm.contracts.ChainAgent), `agent peer ${peerKey}`);
    const limits = entry.routes[peer.chainId.toString()];
    if (limits) {
      const route = await agent.getRoute(currentRouteId(entry, peer.chainId));
      check(
        eq(route.adapter, c.CctpV2Adapter) && eq(route.dstAgent, pm.contracts.ChainAgent) && route.enabled && BigInt(route.maxPerTransfer) === limits.maxPerTransfer && BigInt(route.capacity) === limits.capacity,
        `route ${key}->${peerKey}`,
        `enabled=${route.enabled} dst=${route.dstAgent}`,
      );
    }
  }

  // strategy wiring and caps
  const strategy = new Contract(c.Strategy, STRATEGY, provider);
  const providers: string[] = await strategy.getProviders();
  const listed = strategyProviders(entry, c);
  const expected = listed.map((p) => p.address);
  check(providers.length === expected.length && providers.every((p, i) => eq(p, expected[i])), 'strategy providers', providers.join(','));
  check(eq(await strategy.getEntryProvider(), expected[0]), 'strategy entry provider');
  const labelled: Record<string, string> = Object.fromEntries(listed.map((p) => [p.label, p.address]));
  for (const label of providerLabels(entry)) {
    // A candidate can be absent only before activation. The exact on-chain list above
    // still detects an unexpected registration or substitution during this window.
    if (!labelled[label] && purpose === 'monitor' && entry.strategy.pendingProviderActivations?.includes(label)) {
      check(true, `pending provider registration ${label}`, 'awaiting governance registration');
      continue;
    }
    check(!!labelled[label], `strategy provider manifest ${label}`, labelled[label] ?? 'not deployed; provider activation is pending');
  }
  for (const [label, bps] of Object.entries(entry.strategy.capsBps)) {
    if (!labelled[label]) continue; // Report a missing deployment without calling an undefined address.
    const cap = BigInt(await strategy.getProviderCap(labelled[label]));
    check(cap === BigInt(bps), `strategy cap ${label}`, `${cap} bps`);
  }
  for (const [label, manifestKey, source] of [
    ['Fluid', 'FluidProvider', entry.strategy.fluidFToken],
    ['GauntletPrimeV2Morpho', 'GauntletPrimeV2MorphoProvider', entry.strategy.morphoV2Vault],
  ] as const) {
    if (!source || !labelled[label]) continue;
    const actual = await new Contract(labelled[label], PROVIDER, provider).getSource(entry.usdc, c.Strategy, ZeroAddress);
    check(eq(actual, source), `strategy source ${label}`, `${actual}; expected ${source}`);
    const expectedHash = m.codehashes[manifestKey];
    const code = await provider.getCode(labelled[label]);
    const hash = keccak256(code);
    check(!!expectedHash && code !== '0x' && eq(hash, expectedHash), `strategy provider code ${label}`,
      expectedHash ? `${hash}; expected ${expectedHash}` : 'missing pinned runtime hash');
  }
  // Six Morpho Vault V2 contracts across Ethereum and Arbitrum carry the name and symbol of
  // the genuine Gauntlet vaults; two are actively dangerous, one being an empty vault with a
  // byte-identical name and symbol and the other a 15% performance fee wrapper under a
  // different curator that resolves to a V1 MetaMorpho. The check above only proves the
  // provider points where the registry says, so a registry that named a decoy would pass it.
  // curator() and asset() are what actually identify the vault.
  if (entry.strategy.morphoV2Vault && labelled.GauntletPrimeV2Morpho) {
    const v2 = new Contract(entry.strategy.morphoV2Vault, MORPHO_V2_VAULT, provider);
    const curator: string = await v2.curator();
    check(eq(curator, GAUNTLET_CURATOR), 'morpho v2 curator', eq(curator, GAUNTLET_CURATOR) ? curator : `${curator}, expected Gauntlet ${GAUNTLET_CURATOR}`);
    const v2Asset: string = await v2.asset();
    check(eq(v2Asset, entry.usdc), 'morpho v2 asset', eq(v2Asset, entry.usdc) ? v2Asset : `${v2Asset}, spoke USDC is ${entry.usdc}`);
  }
  if (c.ProviderManager) {
    const pmgr = new Contract(c.ProviderManager, OWNABLE, provider);
    const owner = await pmgr.owner();
    check(eq(owner, ids.safe), 'ProviderManager owner = Safe', eq(owner, ids.safe) ? owner : `${owner} (Safe must acceptOwnership)`);
    // CompoundV3Provider resolves its Comet through the ProviderManager, so a wrong
    // yield token there points the strategy's Compound leg at another market while
    // every address in the manifest still matches and the provider list still checks
    // out. Phase 1 sets it from entry.strategy.comet; this is the only place that
    // reads it back.
    if (entry.strategy.comet) {
      const comet: string = await new Contract(c.ProviderManager, PROVIDER_MANAGER, provider).getYieldToken(COMPOUND_IDENTIFIER, entry.usdc);
      check(eq(comet, entry.strategy.comet), 'ProviderManager Compound Comet', eq(comet, entry.strategy.comet) ? comet : `${comet}, registry says ${entry.strategy.comet}`);
    } else {
      check(false, 'ProviderManager Compound Comet', 'a ProviderManager is deployed but the registry entry has no strategy.comet');
    }
  }

  // hub wiring
  if (entry.role === 'hub') {
    const accountant = new Contract(c.TickAccountant, TICK_ACCOUNTANT, provider);
    const vault = new Contract(c.EpochVault, EPOCH_VAULT, provider);
    check(eq(await accountant.vault(), c.EpochVault), 'accountant vault');
    check(eq(await vault.accountant(), c.TickAccountant), 'vault accountant');
    check(eq(await vault.hubAgent(), c.ChainAgent), 'vault hubAgent');
    const chainIds: bigint[] = (await accountant.chainIds()).map((x: bigint) => BigInt(x));
    const native = loadNativeSpokes();
    const want = [...Object.values(networks).map((n) => n.chainId), ...native.map((n) => n.chainId)].sort((a, b) => (a < b ? -1 : 1));
    check(chainIds.join() === want.join(), 'accountant chain set', chainIds.join(','));
    for (const [netKey, net] of Object.entries(networks)) {
      const nm = manifests[netKey];
      if (nm) check(await accountant.isAgent(net.chainId, nm.contracts.ChainAgent), `accountant agent ${netKey}`);
    }
    for (const spoke of native) {
      const { SolanaSpoke } = await import('../solana/spoke');
      const { aliasOf } = await import('../solana/codec');
      if (!(spoke instanceof SolanaSpoke)) throw new Error('unsupported native deployment check');
      const alias = aliasOf(spoke.agent);
      check(await accountant.isAgent(spoke.chainId,alias),`accountant agent ${spoke.key}`);
      check(await agent.isPeer(spoke.chainId,alias),`hub native peer ${spoke.key}`);
      check(await agent.isAdapter(spoke.manifest.hubAdapter),`hub native adapter ${spoke.key}`);
      const route = await agent.getRoute(routeId(entry.chainId,spoke.chainId,routeVersion(entry,spoke.chainId)));
      check(eq(route.dstAgent,alias) && eq(route.adapter,spoke.manifest.hubAdapter),`hub native route ${spoke.key}`);
    }
    const fees = await accountant.getFees();
    check(eq(fees.treasury, ids.safe), 'fee treasury = Safe', fees.treasury);

    // Parameter coherence. These relations span two contracts and are set by
    // separate Timelock calls, so no contract can enforce them; each violation is
    // a silent stall rather than a revert at the time it is introduced.
    const cfg = await accountant.config();
    const [, down] = await accountant.buckets();
    const epochCfg = await vault.epochConfig();
    const lim = await vault.limits();
    const hubBlockTime = 2n; // Base / OP Stack
    const snapshotCeiling = 256n * hubBlockTime; // EVM blockhash window
    check(
      BigInt(cfg.maxSnapshotAge) < snapshotCeiling,
      'maxSnapshotAge inside the blockhash window',
      `${cfg.maxSnapshotAge}s against a ${snapshotCeiling}s ceiling: older snapshots fail as InvalidHubReference, which does not say why`,
    );
    check(
      BigInt(epochCfg.maxClearingDelay) >= BigInt(cfg.maxTickAge) + BigInt(cfg.maxSnapshotAge),
      'maxClearingDelay covers maxTickAge + maxSnapshotAge',
      `${epochCfg.maxClearingDelay}s against ${BigInt(cfg.maxTickAge) + BigInt(cfg.maxSnapshotAge)}s needed: below it every clear reverts TickNotUsable while ticks still look fresh`,
    );
    check(
      BigInt(lim.instantFee) >= BigInt(down.capacity),
      'instantFee covers the down bucket capacity',
      `${lim.instantFee} against ${down.capacity}: below it, exiting ahead of a pending commitTick that books a loss is risk-free`,
    );
    check(
      BigInt(cfg.minTickInterval) >= BigInt(entry.confirmations) * hubBlockTime,
      'minTickInterval covers the confirmation depth',
      `${cfg.minTickInterval}s against ${BigInt(entry.confirmations) * hubBlockTime}s: below it the hub reference block can precede the previous commit block`,
    );
    const exposure = BigInt(await accountant.maxChainExposure());
    check(true, 'maxChainExposure', exposure === 0n ? 'disabled' : `${(Number(exposure) / 1e16).toFixed(2)}% of gross bid assets per chain`);
  }
  return out;
}
