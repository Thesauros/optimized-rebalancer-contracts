import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { id } from 'ethers';
import { NETWORKS, currentRouteId, hubEntry, providerLabels, routeId, routeVersion, strategyProviders, trustsPeer } from '../../deploy/crosschain/registry';
import { chainConfigs } from '../../utils/constants';

const deployments = path.join(__dirname, '..', '..', 'deployments');

test('every reused provider and the Compound Comet match their committed record', () => {
  for (const [key, net] of Object.entries(NETWORKS)) {
    // deployments/ holds only what is live: a chain gets its folder with the cross-chain
    // manifest, and from then on every provider its Strategy reuses must have a record
    // there. A registry entry with no manifest is not deployed yet (Monad); its reused
    // address is pinned by its own test below, and the record has to come back with phase 1.
    const live = existsSync(path.join(deployments, key, 'crosschain.json'));
    if (!live) assert.ok(!existsSync(path.join(deployments, key)), `${key}: deployments/${key} without a crosschain.json`);
    for (const { label, address } of live ? net.strategy.reusedProviders : []) {
      const file = path.join(deployments, key, `${label}Provider.json`);
      assert.ok(existsSync(file), `${key}: no deployment record ${label}Provider.json`);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(address.toLowerCase(), record.address.toLowerCase(), `${key}: ${label} address`);
    }
    // The Comet is the one strategy address with no deployments/<key> record: phase 1
    // takes it from here and writes it into the ProviderManager, so nothing else in the
    // tree corroborates the value. utils/constants.ts is the table the live single-chain
    // vaults were deployed from; agreeing with it pins both the Comet and the fact that
    // it is the market for THIS chain's USDC. checks/deployment.ts reads the on-chain
    // value back at phase 4 and in the monitor.
    const pairs = (chainConfigs[Number(net.chainId)]?.cometPairs ?? []).filter((p) => p.asset.toLowerCase() === net.usdc.toLowerCase());
    if (net.strategy.comet) {
      assert.equal(pairs.length, 1, `${key}: utils/constants.ts names ${pairs.length} Comets for USDC ${net.usdc}, expected exactly one`);
      assert.equal(net.strategy.comet.toLowerCase(), pairs[0].cToken.toLowerCase(), `${key}: strategy.comet`);
    } else {
      assert.equal(pairs.length, 0, `${key}: utils/constants.ts names a Comet for this USDC but the registry has none`);
    }
  }
});

test('caps name known providers and leave the entry provider uncapped', () => {
  for (const [key, net] of Object.entries(NETWORKS)) {
    const labels = providerLabels(net);
    for (const label of Object.keys(net.strategy.capsBps)) assert.ok(labels.includes(label), `${key}: cap for unknown provider ${label}`);
    assert.equal(net.strategy.capsBps[labels[0]] ?? 0, 0, `${key}: the entry provider ${labels[0]} must stay uncapped`);
    for (const [label, bps] of Object.entries(net.strategy.capsBps)) assert.ok(bps >= 0 && bps <= 10_000, `${key}: cap ${label} ${bps} bps`);
  }
});

test('strategy providers: entry first, fresh Compound second, fresh Fluid and V2 last, as phase 1 builds them', () => {
  const mainnet = NETWORKS.mainnet;
  const fresh = {
    CompoundV3Provider: '0x00000000000000000000000000000000000000c3',
    FluidProvider: '0x00000000000000000000000000000000000000f1',
    GauntletPrimeV2MorphoProvider: '0x00000000000000000000000000000000000000a2',
  };
  assert.deepEqual(
    strategyProviders(mainnet, fresh).map((p) => p.label),
    ['SteakhouseMorpho', 'CompoundV3', 'GauntletPrimeMorpho', 'SmokehouseMorpho', 'AaveV3', 'Fluid', 'GauntletPrimeV2Morpho'],
  );
  assert.equal(strategyProviders(mainnet, fresh).at(-1)!.address, fresh.GauntletPrimeV2MorphoProvider);
  assert.deepEqual(
    strategyProviders(mainnet, { CompoundV3Provider: fresh.CompoundV3Provider }).map((p) => p.label),
    ['SteakhouseMorpho', 'CompoundV3', 'GauntletPrimeMorpho', 'SmokehouseMorpho', 'AaveV3'],
    'a fresh provider not deployed yet is absent',
  );
  for (const [key, net] of Object.entries(NETWORKS)) {
    // the manifest phase 1 leaves: only the fresh providers the entry asks for
    const deployed: Record<string, string> = {};
    if (net.strategy.comet) deployed.CompoundV3Provider = fresh.CompoundV3Provider;
    if (net.strategy.fluidFToken) deployed.FluidProvider = fresh.FluidProvider;
    if (net.strategy.morphoV2Vault) deployed.GauntletPrimeV2MorphoProvider = fresh.GauntletPrimeV2MorphoProvider;
    assert.deepEqual(strategyProviders(net, deployed).map((p) => p.label).sort(), providerLabels(net).sort(), `${key}: every label is listed once`);
  }
});

test('Base expansion appends Fluid and V2 while retaining the five original venues', () => {
  const base = NETWORKS.base;
  const addresses = {
    CompoundV3Provider: '0x0000000000000000000000000000000000000001',
    FluidProvider: '0x0000000000000000000000000000000000000002',
    GauntletPrimeV2MorphoProvider: '0x0000000000000000000000000000000000000003',
  };
  assert.deepEqual(strategyProviders(base, addresses).map((p) => p.label), [
    'AaveV3', 'CompoundV3', 'GauntletCoreMorpho', 'SteakhouseHighYieldMorpho',
    'SteakhousePrimeMorpho', 'Fluid', 'GauntletPrimeV2Morpho',
  ]);
  assert.equal(base.strategy.fluidFToken, '0xf42f5795D9ac7e9D757dB633D693cD548Cfd9169');
  assert.equal(base.strategy.morphoV2Vault, chainConfigs[8453].morphoVaults.find((v) => v.version === 2)!.vaultAddress);
  assert.equal(base.strategy.capsBps.Fluid, 3_000);
  assert.equal(base.strategy.capsBps.GauntletPrimeV2Morpho, 2_000);
});

test('Ethereum expands with Aave, Fluid and Morpho V2', () => {
  const mainnet = NETWORKS.mainnet;
  assert.equal(mainnet.strategy.morphoV2Vault, chainConfigs[1].morphoVaults.find((v) => v.version === 2)!.vaultAddress);
  assert.equal(mainnet.strategy.capsBps.GauntletPrimeV2Morpho, 2_000);
  assert.equal(mainnet.strategy.capsBps.Fluid, 3_000);
  // Provider parity with the standalone Ethereum vault, which already runs this
  // AaveV3Provider. It is appended, so Steakhouse stays the entry provider.
  const aave = mainnet.strategy.reusedProviders.find((p) => p.label === 'AaveV3');
  assert.ok(aave, 'mainnet: AaveV3 is registered');
  assert.equal(mainnet.strategy.reusedProviders[0].label, 'SteakhouseMorpho', 'the entry provider is unchanged');
  assert.equal(aave!.address, '0x107DA8Bd8a6DBaB9823E316e10abCDaC4d4D6941');
});

test('Monad is an Aave-only spoke whose single provider is also its entry', () => {
  const monad = NETWORKS.monad;
  assert.equal(monad.role, 'spoke');
  assert.equal(monad.chainId, 143n);
  // Measured on-chain: MessageTransmitter.localDomain() on Monad returns 15, and both CCTP
  // contracts carry the same runtime codehash there as on Base, Arbitrum and Ethereum.
  assert.equal(monad.cctp.domain, 15);
  assert.equal(monad.usdc.toLowerCase(), chainConfigs[143].asset.toLowerCase(), 'the spoke asset is Monad USDC');

  // Aave is the only venue Monad has that this registry can name, so it is the whole strategy
  // and therefore the entry provider, which has to stay uncapped. The address is the
  // AaveV3Provider of the standalone Monad vault, created in transaction
  // 0x9c3e0844750bb6273100c71165669d331125d15838b590415439bec53e648ccd. Its deployment
  // record left the tree with the standalone vaults; it is
  // deployments/monad/AaveV3Provider.json at commit 725e983, to restore with phase 1.
  assert.deepEqual(monad.strategy.reusedProviders, [
    { label: 'AaveV3', address: '0xAeEcf7F780e88B155df330434Ef29b2B077024e0' },
  ]);
  assert.deepEqual(monad.strategy.capsBps, { AaveV3: 0 });
  assert.deepEqual(strategyProviders(monad, {}).map((p) => p.label), ['AaveV3']);

  // chainConfigs[143] lists no Comet and no Morpho vault, and Fluid publishes no Monad
  // deployment, so none of the three optional venues may be set: setting `comet` would fail
  // the Comet cross-check above, and the other two would deploy a provider over a market
  // that does not exist.
  assert.equal(monad.strategy.comet, undefined);
  assert.equal(monad.strategy.fluidFToken, undefined);
  assert.equal(monad.strategy.morphoV2Vault, undefined);
  assert.deepEqual(chainConfigs[143].cometPairs, []);
  assert.deepEqual(chainConfigs[143].morphoVaults, []);

  // 20 blocks at Monad's measured 0.307 s block time is about 6 s, the wall-clock depth
  // Arbitrum's 20 blocks give at 0.284 s. Not a measured reorg depth.
  assert.equal(monad.confirmations, 20);
  assert.deepEqual(Object.keys(monad.routes), ['8453'], 'routes to the hub only');
  assert.ok(NETWORKS.base.routes['143'], 'the hub routes back');
});

test('the hub routes to every spoke and every spoke routes back to the hub', () => {
  const [hubKey, hub] = hubEntry();
  for (const [key, net] of Object.entries(NETWORKS)) {
    if (key === hubKey) continue;
    assert.equal(net.role, 'spoke', `${key} role`);
    assert.ok(hub.routes[net.chainId.toString()], `no route ${hubKey} -> ${key}`);
    assert.ok(net.routes[hub.chainId.toString()], `no route ${key} -> ${hubKey}`);
  }
  for (const net of Object.values(NETWORKS)) {
    for (const dst of Object.keys(net.routes)) {
      assert.ok(Object.values(NETWORKS).some((n) => n.chainId.toString() === dst), `route to unknown chain ${dst}`);
    }
  }
});

test('chain ids and CCTP domains are unique', () => {
  const nets = Object.values(NETWORKS);
  assert.equal(new Set(nets.map((n) => n.chainId)).size, nets.length, 'chain ids');
  assert.equal(new Set(nets.map((n) => n.cctp.domain)).size, nets.length, 'CCTP domains');
});

test('Arbitrum expansion preserves legacy venues and uses distinct native-USDC sources', () => {
  const arb = NETWORKS.arbitrum;
  const manifest = JSON.parse(readFileSync(path.join(deployments, 'arbitrum/crosschain.json'), 'utf8'));
  const original = strategyProviders(arb, manifest.contracts);
  assert.equal(original.length, 5, 'committed manifest must not invent deployments');
  const adapters = { ...manifest.contracts,
    FluidProvider: '0x00000000000000000000000000000000000000f1',
    GauntletPrimeV2MorphoProvider: '0x00000000000000000000000000000000000000a2',
  };
  const expanded = strategyProviders(arb, adapters);
  assert.deepEqual(expanded.slice(0, 5), original);
  assert.deepEqual(expanded.map(p => p.label), ['AaveV3', 'CompoundV3', 'GauntletCoreMorpho',
    'SteakhouseHighYieldMorpho', 'SteakhousePrimeMorpho', 'Fluid', 'GauntletPrimeV2Morpho']);
  assert.equal(arb.usdc, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831');
  assert.equal(arb.strategy.fluidFToken, '0x1A996cb54bb95462040408C06122D45D6Cdb6096');
  assert.equal(arb.strategy.morphoV2Vault, '0x610D151aE40662AE148cdBaaE1Ea5904b6AFAE78');
  assert.notEqual(arb.strategy.fluidFToken, NETWORKS.base.strategy.fluidFToken);
  assert.notEqual(arb.strategy.morphoV2Vault, NETWORKS.base.strategy.morphoV2Vault);
  assert.equal(arb.strategy.capsBps.Fluid, 3000);
  assert.equal(arb.strategy.capsBps.GauntletPrimeV2Morpho, 2000);
});

test('v1 route ids stay byte-identical to the ids live on chain (C-01 / CFG-10)', () => {
  // read from ChainAgent.getRoute on Base, Arbitrum and Ethereum on 2026-12-01
  const live: [bigint, bigint, string][] = [
    [8453n, 42161n, '0x3a21b0f9bf52a5f009060183ca1cb102c14d5045dca736657c2a8a46ac7b20bc'],
    [8453n, 1n, '0x7b80d03cfd464c88e3d622ec7981125d9c3191854dadb0fe313fc5a740427da5'],
    [42161n, 8453n, '0x08999361c91e2fe9faa91a1850b300df0ee688f248ac24e22d78ff53449ca4e3'],
    [1n, 8453n, '0xd65c6b8f7a023256a37c89de4a81e3bd6d0e3022995e0c5d445b79407fb215a7'],
  ];
  for (const [src, dst, id] of live) {
    assert.equal(routeId(src, dst), id, `default version ${src}->${dst}`);
    assert.equal(routeId(src, dst, 1), id, `explicit v1 ${src}->${dst}`);
  }
  // the version is part of the hashed string, nothing else changes
  assert.equal(routeId(8453n, 42161n, 2), id('thesauros.route.v2:8453->42161'));
  assert.notEqual(routeId(8453n, 42161n, 2), routeId(8453n, 42161n, 1));
  for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => routeId(1n, 8453n, bad), /invalid route version/);
});

test('tools read the registry route version; a missing version is v1', () => {
  for (const net of Object.values(NETWORKS)) {
    for (const dst of Object.keys(net.routes)) {
      assert.equal(routeVersion(net, BigInt(dst)), net.routeVersions?.[dst] ?? 1);
      assert.equal(currentRouteId(net, BigInt(dst)), routeId(net.chainId, BigInt(dst), routeVersion(net, BigInt(dst))));
    }
  }
  const bumped = { ...NETWORKS.arbitrum, routeVersions: { '8453': 2 } };
  assert.equal(currentRouteId(bumped, 8453n), routeId(42161n, 8453n, 2));
  const unversioned = { ...NETWORKS.arbitrum, routeVersions: undefined };
  assert.equal(currentRouteId(unversioned, 8453n), routeId(42161n, 8453n, 1));
});

test('only hub <-> spoke pairs trust each other (CFG-9)', () => {
  const [, hub] = hubEntry();
  for (const a of Object.values(NETWORKS)) {
    assert.equal(trustsPeer(a, a), false, 'never itself');
    for (const b of Object.values(NETWORKS)) {
      if (a === b) continue;
      assert.equal(trustsPeer(a, b), a === hub || b === hub, `${a.chainId} <-> ${b.chainId}`);
      assert.equal(trustsPeer(a, b), trustsPeer(b, a), 'symmetric');
    }
  }
});
