/**
 * Rollback rehearsal (offline, no RPC, no keys). Run inside the PREVIOUS image
 * (source c998eb1) to show what the old NAV engine does with an index file:
 *
 *   docker run --rm --network none \
 *     -v <dir>:/preflight:ro \
 *     -v $PWD/changes/crosschain-ops-opsfix-rollout/rollback-hazard-check.ts:/app/ops/rollback-hazard-check.ts:ro \
 *     <previous image> rollback-hazard-check.ts /preflight/<index file>
 *
 * It loads the file with the old TransferIndex (fingerprint taken from the file, so
 * the deployment-binding check is not what is being tested) and runs the old
 * consistentCut at the file's own scan marks, which is the pure step every
 * buildSnapshot / verifyTick goes through.
 */
import fs from 'fs';
import { TransferIndex, consistentCut } from './src/snapshot';

async function main() {
  const file = process.argv[2];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const index = new TransferIndex(file, raw.fingerprint, true);
  await index.load();
  console.log(`loaded sent=${index.sent.size} received=${index.received.size} keys=${JSON.stringify([...index.received.keys()])}`);
  const refs = new Map<string, number>(Object.entries<number>(raw.scanned).map(([k, v]) => [k, Number(v)]));
  try {
    consistentCut(refs, index);
    console.log('OLD ENGINE OK: consistentCut accepted this file');
  } catch (e: any) {
    console.log(`OLD ENGINE FAILS: consistentCut threw: ${e.message}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
