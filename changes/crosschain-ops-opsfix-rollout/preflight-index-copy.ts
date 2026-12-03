/**
 * OPS-1 rollout preflight (read-only). Runs the fixed NAV engine against a COPY of
 * the production transfer index and the live chains, and fails unless:
 *
 *   1. TransferIndex.load() accepts the copy (same deployment fingerprint) and
 *      migrates every legacy id-keyed receipt to the per-(transferId, chain) key;
 *   2. index.unmatchedReceipts(routes) is empty, before and after catching up;
 *   3. findPhantomReceipts() finds nothing;
 *   4. buildSnapshot() completes;
 *   5. verifyTick() reproduces the latest accepted Tick (and the latest Tick, if
 *      it differs).
 *
 * The index is opened read-only (save() is a no-op), so not even the copy is
 * written. No keys are read, nothing is signed or sent.
 *
 * Inside the release image, with the copy mounted read-only:
 *
 *   docker run --rm --env-file <rpc-only env file> \
 *     -e CROSSCHAIN_NETWORKS=base,arbitrum,mainnet \
 *     -v <dir with the copy>:/preflight:ro \
 *     -v $PWD/changes/crosschain-ops-opsfix-rollout/preflight-index-copy.ts:/app/ops/opsfix-preflight.ts:ro \
 *     <image> opsfix-preflight.ts /preflight/transfer-index.json [/out/migrated.json]
 *
 * The optional second path receives the migrated state in the new on-disk format
 * (used only to rehearse the rollback hazard; never point it at the live volume).
 * Every printed line is passed through a URL redactor (OPS-6: RPC URLs carry keys).
 */
import crypto from 'crypto';
import fs from 'fs';
import { Contract } from 'ethers';
import { TICK_ACCOUNTANT } from './src/abi';
import { hubOf, loadChains } from './src/config';
import { loadNativeSpokes } from './src/native';
import {
  TransferIndex,
  buildSnapshot,
  chainBindings,
  committedSnapshot,
  findPhantomReceipts,
  fingerprintOf,
  offersOf,
  receiptKey,
  routesOf,
  verifyTick,
} from './src/snapshot';

const redact = (s: string) => s.replace(/(https?|wss?):\/\/[^\s"']+/g, '<redacted-url>');
for (const level of ['log', 'warn', 'error'] as const) {
  const orig = console[level].bind(console);
  console[level] = (...args: any[]) => orig(...args.map((a) => redact(typeof a === 'string' ? a : a instanceof Error ? `${a.stack ?? a.message}` : JSON.stringify(a, big))));
}
function big(_k: string, v: unknown) {
  return typeof v === 'bigint' ? v.toString() : v;
}
const sha256 = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail, big)}`);
}

async function main() {
  const file = process.argv[2];
  const out = process.argv[3];
  if (!file) throw new Error('usage: opsfix-preflight.ts <copy of transfer-index.json> [migrated output]');
  const before = sha256(file);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`index copy sha256=${before} sent=${Object.keys(raw.sent ?? {}).length} received=${Object.keys(raw.received ?? {}).length} scanned=${JSON.stringify(raw.scanned)}`);
  const legacyKeys = Object.keys(raw.received ?? {}).filter((k) => !k.includes('@'));
  console.log(`legacy (id-keyed, no srcChainId) receipts in the copy: ${legacyKeys.length}`);

  const chains = loadChains();
  const hub = hubOf(chains);
  console.log(`runtime networks: ${chains.map((c) => `${c.key}(${c.chainId}) agent=${c.manifest.contracts.ChainAgent}`).join(', ')}`);
  const bindings = chainBindings(chains);
  const fingerprint = fingerprintOf(Object.values(bindings));
  check('1a fingerprint of the copy equals this release\'s deployment fingerprint', raw.fingerprint === fingerprint, { file: raw.fingerprint, release: fingerprint });

  // load() silently falls back to an empty index on a foreign fingerprint or a
  // parse error, so "no exception" proves nothing: compare the loaded contents
  const index = new TransferIndex(file, fingerprint, true, bindings);
  await index.load();
  check('1b load() kept every send', index.sent.size === Object.keys(raw.sent ?? {}).length, { loaded: index.sent.size });
  check('1c load() kept every receipt', index.received.size === Object.keys(raw.received ?? {}).length, { loaded: index.received.size });
  const migrated = Object.values<any>(raw.received ?? {}).every((v) => index.received.has(receiptKey(v.transferId, v.chainKey)));
  check('1d every receipt re-keyed per (transferId, chain)', migrated, [...index.received.keys()]);
  console.log(`scan marks after load (rewound by INDEX_REWIND_BLOCKS): ${JSON.stringify(Object.fromEntries((index as any).scanned))}`);

  const routes = routesOf(chains, loadNativeSpokes());
  const unmatchedLoaded = index.unmatchedReceipts(routes);
  check('2a unmatchedReceipts(routes) empty right after load', unmatchedLoaded.length === 0, unmatchedLoaded);
  const deliveries = index.deliveries(routes);
  console.log(`deliveries after load: ${deliveries.size}/${index.sent.size}`);

  const accountant = new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider);
  const acceptedId: bigint = BigInt(await accountant.lastAcceptedTickId());
  const lastId: bigint = BigInt(await accountant.lastTickId());
  console.log(`hub TickAccountant: lastTickId=${lastId} lastAcceptedTickId=${acceptedId}`);
  const last = await committedSnapshot(hub, acceptedId);

  const t0 = Date.now();
  const built = await buildSnapshot(chains, index, last ? offersOf(last.snapshot) : new Map());
  const s = built.snapshot;
  check('4 buildSnapshot completed', true, {
    seconds: Math.round((Date.now() - t0) / 1000),
    tickId: s.tickId,
    referenceTime: s.referenceTime,
    refs: Object.fromEntries(built.refs),
    positions: s.positions.length,
    inFlight: s.inFlight,
    hubCash: s.hubCash,
    pendingDeposits: s.pendingDeposits,
    liabilities: s.liabilities,
    totalShares: s.totalShares,
    totals: built.totals,
    unhealthy: built.unhealthy,
  });

  const unmatchedSynced = index.unmatchedReceipts(routes);
  check('2b unmatchedReceipts(routes) empty after catching up to the heads', unmatchedSynced.length === 0, unmatchedSynced);
  console.log(`index after catch-up: sent=${index.sent.size} received=${index.received.size} deliveries=${index.deliveries(routes).size} legacyReceipts=${[...index.received.values()].filter((r) => r.srcChainId === undefined).length}`);
  const phantoms = await findPhantomReceipts(index, chains, routes);
  check('3 findPhantomReceipts() empty', phantoms.size === 0, [...phantoms]);

  const ids = [...new Set([acceptedId, lastId])].filter((id) => id > 0n);
  for (const id of ids) {
    const r = await verifyTick(chains, index, id);
    check(`5 verifyTick(${id}) reproduced`, r.ok, r.mismatches);
  }

  check('copy unchanged by the run (read-only index)', sha256(file) === before);

  if (out) {
    // the migrated state as the new code would persist it (rollback rehearsal only)
    const w = new TransferIndex(out, fingerprint, false, bindings);
    for (const [k, v] of index.sent) w.sent.set(k, v);
    for (const [k, v] of index.received) w.received.set(k, v);
    for (const [k, v] of (index as any).scanned) (w as any).scanned.set(k, v);
    await w.save();
    console.log(`migrated state written to ${out}`);
  }

  console.log(failures ? `OPSFIX PREFLIGHT FAILED (${failures})` : 'OPSFIX PREFLIGHT PASSED');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  console.log('OPSFIX PREFLIGHT FAILED (exception)');
  process.exit(2);
});
