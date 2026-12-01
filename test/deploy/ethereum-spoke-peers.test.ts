import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deploymentNetworks, writeManifest, type Manifest } from '../../deploy/crosschain/lib';
import { NETWORKS } from '../../deploy/crosschain/registry';

const base: Manifest = require('../../deployments/base/crosschain.json');
const arbitrum: Manifest = require('../../deployments/arbitrum/crosschain.json');

test('Ethereum setup and standalone verification retain deployed peers and reject missing routes or unfinished manifests', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-spoke-peers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previousRoot = process.env.CROSSCHAIN_MANIFEST_DIR;
  const previousMode = process.env.CROSSCHAIN_SPOKE_DEPLOYED_PEERS;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.CROSSCHAIN_MANIFEST_DIR;
    else process.env.CROSSCHAIN_MANIFEST_DIR = previousRoot;
    if (previousMode === undefined) delete process.env.CROSSCHAIN_SPOKE_DEPLOYED_PEERS;
    else process.env.CROSSCHAIN_SPOKE_DEPLOYED_PEERS = previousMode;
  });
  process.env.CROSSCHAIN_MANIFEST_DIR = dir;
  delete process.env.CROSSCHAIN_SPOKE_DEPLOYED_PEERS;
  assert.equal(deploymentNetworks('mainnet'), NETWORKS); // strict phase 4 still checks the full registry
  process.env.CROSSCHAIN_SPOKE_DEPLOYED_PEERS = '1';
  assert.throws(() => deploymentNetworks('base'), /only to a spoke/);
  writeManifest(arbitrum);
  assert.throws(() => deploymentNetworks('mainnet'), /missing base manifest for declared route mainnet->base/);
  writeManifest(base);
  assert.deepEqual(Object.keys(deploymentNetworks('mainnet')).sort(), ['arbitrum', 'base', 'mainnet']);
  const monad = { ...arbitrum, network: 'monad', chainId: '143', phase: 0 };
  writeManifest(monad);
  assert.throws(() => deploymentNetworks('mainnet'), /incomplete monad deployment manifest/);
  writeManifest({ ...monad, phase: 1, contracts: { ...arbitrum.contracts, ChainAgent: '0x0000000000000000000000000000000000000000' } });
  assert.throws(() => deploymentNetworks('mainnet'), /monad manifest has no valid ChainAgent/);
  writeManifest({ ...monad, phase: 1 });
  assert.deepEqual(Object.keys(deploymentNetworks('mainnet')).sort(), Object.keys(NETWORKS).sort());
});
