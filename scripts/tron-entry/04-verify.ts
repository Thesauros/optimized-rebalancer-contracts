/**
 * Read-only verification of a TRON entry stage, from both chains. Needs no
 * key. Exits non-zero if any check fails.
 *
 *   npm run tron-entry:verify
 *
 * It checks structure: that the two contracts are the recorded ones with the
 * recorded code, are bound to each other, and stand on the deBridge contracts
 * and tokens the design names, which in turn know each other. Settings an
 * owner may change are printed for the reader to judge.
 */
import 'dotenv/config';
import { JsonRpcProvider, keccak256 } from 'ethers';
import { BASE_URL } from '../../network-config';
import { BASE, Check, stageName, verifyStage } from '../../utils/tron-entry-config';
import { observeBase, observeTron } from './observe';
import { printable, readManifest } from './record';
import { connect, runtimeCode } from './tron';

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const stage = stageName(env);
  const manifest = readManifest(env, stage);
  if (!manifest.tron || !manifest.base) {
    throw new Error(
      `stage "${stage}" is not fully deployed: ` +
        `${manifest.tron ? '' : 'no gateway recorded; '}${manifest.base ? '' : 'no connector recorded'}`,
    );
  }
  console.log(`\n=== TRON entry stage "${stage}": verification ===`);
  console.log(`  connector  ${manifest.base.connector} (Base)`);
  console.log(`  gateway    ${manifest.tron.gateway} (TRON)\n`);

  const provider = new JsonRpcProvider(BASE_URL, BASE.chainId, { staticNetwork: true });
  // Constant calls need a caller; the gateway's own address serves, since nothing is sent.
  const client = connect(env, { caller: manifest.tron.gatewayHex });
  let checks: Check[];
  try {
    const base = await observeBase(provider, manifest.base.connector);
    const tron = await observeTron(client, manifest.tron.gatewayHex);
    checks = verifyStage(manifest, base, tron);

    const connectorCode = keccak256(await provider.getCode(manifest.base.connector));
    const gatewayCode = keccak256(await runtimeCode(client, manifest.tron.gatewayHex));
    checks.unshift(
      {
        label: 'connector code is the recorded code',
        ok: connectorCode === manifest.base.codehash,
        detail: connectorCode === manifest.base.codehash ? connectorCode : `${connectorCode}, recorded ${manifest.base.codehash}`,
      },
      {
        label: 'gateway code is the recorded code',
        ok: gatewayCode === manifest.tron.runtimeCodeHash,
        detail: gatewayCode === manifest.tron.runtimeCodeHash ? gatewayCode : `${gatewayCode}, recorded ${manifest.tron.runtimeCodeHash}`,
      },
    );
  } finally {
    provider.destroy();
  }

  const judged = checks.filter((c) => !c.fact);
  const failed = judged.filter((c) => !c.ok).length;
  for (const check of judged) {
    console.log(`  ${check.ok ? '✓' : '✗'} ${check.label}${check.detail ? `  (${check.detail})` : ''}`);
  }
  console.log('\n  Settings, for the reader to judge:');
  for (const check of checks.filter((c) => c.fact)) console.log(`    ${check.label}: ${check.detail}`);
  console.log(`\n${judged.length - failed}/${judged.length} checks passed for stage "${stage}"`);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
}
