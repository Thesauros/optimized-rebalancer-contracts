/**
 * Audit evidence for the off-chain NAV engine (ops/src/snapshot.ts).
 *
 * Every test drives the production code path: `buildSnapshot`, `consistentCut`,
 * `TransferIndex` and `openTransferIndex` run unmodified against an in-memory
 * three-chain world (Base hub, Arbitrum and Ethereum spokes) whose fake JSON-RPC
 * providers answer eth_call / eth_getLogs / eth_getBlock exactly the way the
 * deployed contracts would. Nothing here talks to a network.
 *
 * The attacker capability assumed by the "forged receipt" tests is the on-chain
 * one found in contracts/crosschain/bridges/CctpV2Adapter.sol: `finalize` never
 * checks the CCTP header `sender`/`recipient`, so a generic message sent through
 * the permissionless MessageTransmitterV2.sendMessage, with a body that imitates
 * a burn from the peer adapter, makes a ChainAgent emit
 * `BridgeIn(anyTransferId, hub, hubAgent, 1 wei)`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Interface, keccak256, toUtf8Bytes, zeroPadValue, toBeHex } from 'ethers';
import { CHAIN_AGENT, EPOCH_VAULT, ERC20, TICK_ACCOUNTANT } from '../src/abi';
import { TransferIndex, buildSnapshot, chainBindings, consistentCut, fingerprintOf, openTransferIndex, receiptKey, routesOf } from '../src/snapshot';

const G = 1_800_000_000; // genesis timestamp of the fake world
const ZERO = '0x0000000000000000000000000000000000000000';
const ONE_USDC = 1_000_000n;
const addr = (n: number) => zeroPadValue(toBeHex(n), 20);
const tid = (label: string) => keccak256(toUtf8Bytes(label));

const agentIface = new Interface(CHAIN_AGENT);

type Handler = (fn: string, args: any[], blockTag: number) => any[];

interface Spec {
  key: string;
  chainId: bigint;
  role: 'hub' | 'spoke';
  blockTime: number;
  head: number;
  /** genesis offset: block n has timestamp G + offset + n * blockTime */
  offset?: number;
  confirmations: number;
}

/** A fake JSON-RPC provider that is enough for ethers v6 Contract + snapshot.ts. */
class FakeProvider {
  readonly contracts = new Map<string, { iface: Interface; handle: Handler }>();
  readonly logs: any[] = [];
  constructor(readonly spec: Spec) {}

  ts(n: number) {
    return G + (this.spec.offset ?? 0) + n * this.spec.blockTime;
  }
  async getBlockNumber() {
    return this.spec.head;
  }
  async getBlock(tag: number | string) {
    const n = tag === 'latest' ? this.spec.head : Number(tag);
    if (n < 0 || n > this.spec.head) return null;
    return { number: n, hash: keccak256(toUtf8Bytes(`${this.spec.key}:${n}`)), timestamp: this.ts(n) };
  }
  async getLogs(f: { address: string; topics: (string | string[])[]; fromBlock: number; toBlock: number }) {
    const wanted = Array.isArray(f.topics?.[0]) ? (f.topics[0] as string[]) : [f.topics?.[0] as string];
    return this.logs.filter(
      (l) => l.address.toLowerCase() === f.address.toLowerCase() && l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock && wanted.includes(l.topics[0]),
    );
  }
  async call(tx: { to: string; data: string; blockTag?: number | string }) {
    const c = this.contracts.get(tx.to.toLowerCase());
    if (!c) throw new Error(`no fake contract at ${tx.to}`);
    const parsed = c.iface.parseTransaction({ data: tx.data })!;
    const tag = tx.blockTag === undefined || tx.blockTag === 'latest' ? this.spec.head : Number(tx.blockTag);
    return c.iface.encodeFunctionResult(parsed.fragment, c.handle(parsed.name, [...parsed.args], tag));
  }
  register(address: string, abi: string[], handle: Handler) {
    this.contracts.set(address.toLowerCase(), { iface: new Interface(abi), handle });
  }
  emit(address: string, event: 'BridgeOut' | 'BridgeIn', values: any[], blockNumber: number) {
    const { data, topics } = agentIface.encodeEventLog(event, values);
    this.logs.push({ address, topics, data, blockNumber, transactionHash: keccak256(toUtf8Bytes(`${event}:${blockNumber}:${this.logs.length}`)), index: 0 });
  }
}

interface Sent {
  id: string;
  dstChainId: bigint;
  amount: bigint;
  minReceive: bigint;
  block: number;
}

/**
 * Base (hub), Arbitrum and Ethereum. Agents hold only idle USDC (no strategy
 * shares), the vault checkpoint holds `hubCash`, nothing pending, no liabilities.
 */
function world(opts: { arbitrumHead?: number; arbitrumOffset?: number; extraChainIds?: bigint[] } = {}) {
  const specs: Spec[] = [
    { key: 'base', chainId: 8453n, role: 'hub', blockTime: 2, head: 10_000, confirmations: 10 },
    { key: 'arbitrum', chainId: 42161n, role: 'spoke', blockTime: 1, head: opts.arbitrumHead ?? 30_000, offset: opts.arbitrumOffset, confirmations: 20 },
    { key: 'mainnet', chainId: 1n, role: 'spoke', blockTime: 12, head: 2_000, confirmations: 12 },
  ];
  const sends = new Map<string, Sent[]>(specs.map((s) => [s.key, []]));
  const idle = new Map<string, { from: number; amount: bigint }[]>(specs.map((s) => [s.key, []]));
  const hubCash = 1_000_000n * ONE_USDC;
  const chains = specs.map((s, i) => {
    const provider = new FakeProvider(s);
    const agent = addr(0x1000 + i);
    const usdc = addr(0x2000 + i);
    const strategy = addr(0x3000 + i);
    const contracts: Record<string, string> = { ChainAgent: agent, Strategy: strategy };
    if (s.role === 'hub') Object.assign(contracts, { TickAccountant: addr(0x4000), EpochVault: addr(0x5000) });
    provider.register(agent, CHAIN_AGENT, (fn, args, tag) => {
      if (fn === 'strategy') return [strategy];
      if (fn === 'getReceived') return [[0n, 0n, 0n]];
      if (fn === 'getSent') {
        const rec = sends.get(s.key)!.find((x) => x.id === args[0] && x.block <= tag);
        if (!rec) return [[ZERO_B32, 0n, 0n, 0n, 0n, 0n]];
        return [[ZERO_B32, rec.dstChainId, BigInt(provider.ts(rec.block)), rec.amount, rec.minReceive, 0n]];
      }
      throw new Error(`unexpected agent call ${fn}`);
    });
    provider.register(usdc, ERC20, (fn, args, tag) => {
      if (fn !== 'balanceOf') throw new Error(fn);
      if (args[0].toLowerCase() !== agent.toLowerCase()) return [0n];
      return [idle.get(s.key)!.filter((x) => x.from <= tag).reduce((a, x) => a + x.amount, 0n)];
    });
    provider.register(strategy, ['function balanceOf(address) view returns (uint256)'], () => [0n]);
    if (s.role === 'hub') {
      provider.register(addr(0x4000), TICK_ACCOUNTANT, (fn) => {
        if (fn === 'chainIds') return [[1n, 8453n, 42161n, ...(opts.extraChainIds ?? [])]];
        if (fn === 'lastTickId') return [5n];
        if (fn === 'config') return [[300n, 480n, 7200n, 3600n, 10n ** 16n, 10n ** 15n, 25n * 10n ** 16n, 0n]];
        throw new Error(`unexpected accountant call ${fn}`);
      });
      provider.register(addr(0x5000), EPOCH_VAULT, (fn) => {
        if (fn === 'checkpointCount') return [1n];
        if (fn === 'checkpointAt') return [[1n, hubCash, 0n, 0n, 1_000_000n * ONE_USDC]];
        throw new Error(`unexpected vault call ${fn}`);
      });
    }
    return {
      key: s.key,
      chainId: s.chainId,
      entry: { role: s.role, usdc, confirmations: s.confirmations },
      manifest: { startBlock: 1, contracts },
      provider,
    } as any;
  });
  const byKey = (k: string) => chains.find((c: any) => c.key === k)!;
  return {
    chains,
    hubCash,
    byKey,
    /** the source agent's bridgeOut: BridgeOut event + its getSent record + idle debit */
    bridgeOut(src: string, dst: string, id: string, amount: bigint, block: number) {
      const s = byKey(src);
      const d = byKey(dst);
      sends.get(src)!.push({ id, dstChainId: d.chainId, amount, minReceive: amount, block });
      s.provider.emit(s.manifest.contracts.ChainAgent, 'BridgeOut', [id, ZERO_B32, ZERO_B32, d.chainId, d.manifest.contracts.ChainAgent, amount, amount], block);
    },
    /** a BridgeIn on `dst`, honest or forged; `credit` is what the agent's balance gained */
    bridgeIn(dst: string, id: string, srcChainId: bigint, srcAgent: string, amount: bigint, block: number, credit = amount) {
      const d = byKey(dst);
      d.provider.emit(d.manifest.contracts.ChainAgent, 'BridgeIn', [id, srcChainId, srcAgent, amount], block);
      idle.get(dst)!.push({ from: block, amount: credit });
    },
    fund(chain: string, amount: bigint, block: number) {
      idle.get(chain)!.push({ from: block, amount });
    },
  };
}
const ZERO_B32 = '0x' + '00'.repeat(32);

const X = tid('hub->arbitrum #2');
const AMOUNT = 250_000n * ONE_USDC; // production maxPerTransfer

test('O1/baseline: an undelivered hub->arbitrum transfer is valued in flight', async () => {
  delete process.env.CROSSCHAIN_SOLANA_MANIFEST;
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  const built = await buildSnapshot(w.chains, new TransferIndex(), new Map());
  assert.equal(built.snapshot.inFlight.length, 1);
  assert.equal(built.snapshot.inFlight[0].transferId, X);
  assert.equal(built.totals.navBid, w.hubCash + AMOUNT);
});

// AUDIT-OPS-1 FIXED. On the audited commit `ebe0cac` the forged 1-wei receipt on
// Ethereum removed the real 250k transfer from NAV (navBid = hubCash + 1 wei).
test('O1/(i) fixed: a forged 1-wei BridgeIn of the same id on ANOTHER spoke no longer hides the real transfer', async () => {
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  // forged on Ethereum through the CctpV2Adapter gap: srcAgent = hub agent (a configured peer), 1 wei donated
  w.bridgeIn('mainnet', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, 1n, 1_500);
  const index = new TransferIndex();
  const built = await buildSnapshot(w.chains, index, new Map());
  assert.equal(built.snapshot.inFlight.length, 1, 'the 250k transfer is still in flight');
  assert.equal(built.snapshot.inFlight[0].transferId, X);
  // NAV = hub cash + the transfer + the attacker's 1 wei donation on Ethereum
  assert.equal(built.totals.navBid, w.hubCash + AMOUNT + 1n);
  // and the receipt is reported as a stray (the monitor raises it as critical)
  const strays = index.unmatchedReceipts(routesOf(w.chains));
  assert.equal(strays.length, 1);
  assert.equal(strays[0].chainKey, 'mainnet');
});

// AUDIT-OPS-1 FIXED. On `ebe0cac` this receipt made buildSnapshot (and verifyTick)
// throw `has no BridgeOut in the index` on every attempt: Ticks stopped for good.
test('O1/(ii) fixed: a BridgeIn whose id no agent ever sent is excluded instead of halting Ticks', async () => {
  const w = world();
  w.bridgeIn('arbitrum', tid('never sent'), 8453n, w.byKey('base').manifest.contracts.ChainAgent, 1n, 19_000);
  const index = new TransferIndex();
  for (let attempt = 0; attempt < 3; attempt++) {
    const built = await buildSnapshot(w.chains, index, new Map());
    assert.equal(built.snapshot.inFlight.length, 0);
    assert.equal(built.totals.navBid, w.hubCash + 1n, 'only the donated wei is valued, on Arbitrum idle');
  }
  // without the on-chain phantom proof the pure cut still fails closed (index gap safety)
  assert.throws(() => consistentCut(new Map([['base', 9_990], ['arbitrum', 19_980], ['mainnet', 1_665]]), index), /has no BridgeOut/);
});

test('O1/(ii) guard: a receipt whose source DID send the id (an index gap) still fails closed', async () => {
  const w = world();
  // the hub really sent it, but the hub's BridgeOut log is missing from the index (RPC gap)
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  const base = w.byKey('base').provider as FakeProvider;
  base.logs.splice(base.logs.findIndex((l) => l.blockNumber === 9_000), 1);
  w.bridgeIn('arbitrum', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, AMOUNT, 19_500);
  await assert.rejects(buildSnapshot(w.chains, new TransferIndex(), new Map()), /has no BridgeOut in the index/);
});

// AUDIT-OPS-1 FIXED. On `ebe0cac` the forged Ethereum receipt overwrote the real one
// (index keyed by id), so the delivered 250k was valued twice: hubCash + 2 x amount.
test('O1/(iii) fixed: a forged receipt on another chain can no longer overwrite the real one', async () => {
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  // honest delivery on Arbitrum inside the cut: the agent's idle now holds the 250k
  w.bridgeIn('arbitrum', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, AMOUNT, 19_500);
  // forged receipt on Ethereum within its confirmation depth (block 1995 > ref 1665+), scanned after Arbitrum
  w.bridgeIn('mainnet', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, 1n, 1_995);
  const built = await buildSnapshot(w.chains, new TransferIndex(), new Map());
  const arbIdle = built.snapshot.positions.find((p) => p.chainId === 42161n)?.valueBid ?? 0n;
  assert.equal(arbIdle, AMOUNT, 'delivered funds are valued on Arbitrum');
  assert.equal(built.snapshot.inFlight.length, 0, 'and only there');
  assert.equal(built.totals.navBid, w.hubCash + AMOUNT, 'NAV counts the transfer once');
});

test('O3: a spoke whose RPC head is hours behind is referenced without any freshness bound', async () => {
  // Arbitrum's confirmed head ends 4h+ before the hub reference time
  const w = world({ arbitrumHead: 5_000 });
  w.fund('arbitrum', 400_000n * ONE_USDC, 100);
  const built = await buildSnapshot(w.chains, new TransferIndex(), new Map());
  const hubTime = Number(built.snapshot.referenceTime);
  const arbRef = built.refs.get('arbitrum')!;
  const arbTime = (await w.byKey('arbitrum').provider.getBlock(arbRef))!.timestamp;
  assert.ok(hubTime - arbTime > 4 * 3600, `spoke ref is ${(hubTime - arbTime) / 3600}h older than the hub reference`);
  assert.equal(built.totals.navBid, w.hubCash + 400_000n * ONE_USDC, 'the stale spoke value is committed as current');
});

test('O8: the persisted index is trusted without integrity; anyone who can write /data can drop a transfer from NAV', async () => {
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'audit-index-')), 'transfer-index.json');
  // everything needed for the fingerprint is public (chain key, chain id, agent address)
  const fingerprint = fingerprintOf(Object.values(chainBindings(w.chains)));
  writeFileSync(
    file,
    JSON.stringify({
      fingerprint,
      sent: {},
      received: { [X]: { transferId: X, chainKey: 'arbitrum', block: 1, txHash: '0xforged', amount: '1' } },
      scanned: {},
    }),
  );
  const index = await openTransferIndex(w.chains, file);
  assert.ok(index.received.has(receiptKey(X, 'arbitrum')), 'the planted receipt is loaded');
  // AUDIT-OPS-1 narrows it: a planted receipt that does not match the send (here 1 wei
  // < minReceive) no longer removes the transfer. On `ebe0cac` it did (navBid = hubCash).
  let built = await buildSnapshot(w.chains, index, new Map());
  assert.equal(built.snapshot.inFlight.length, 1, 'a non-matching planted receipt is ignored');
  // OPEN (OPS-2): a planted receipt crafted to match (full amount, right source) still
  // drops the transfer, because the file has no integrity protection
  index.received.set(receiptKey(X, 'arbitrum'), { transferId: X, chainKey: 'arbitrum', block: 1, txHash: '0xforged', amount: AMOUNT, srcChainId: 8453n, srcAgent: w.byKey('base').manifest.contracts.ChainAgent });
  built = await buildSnapshot(w.chains, index, new Map());
  assert.equal(built.snapshot.inFlight.length, 0, 'the real 250k transfer is gone from the snapshot');
  assert.equal(built.totals.navBid, w.hubCash);
});

test('O10: an event removed by a reorg is never pruned from the index, even after the restart rewind', async () => {
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  // a delivery lands in an unconfirmed Arbitrum block; the index scans raw heads
  w.bridgeIn('arbitrum', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, AMOUNT, 29_990);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'audit-reorg-')), 'transfer-index.json');
  const first = await openTransferIndex(w.chains, file);
  await first.sync(w.chains);
  assert.ok(first.received.has(receiptKey(X, 'arbitrum')));
  // the block is reorged out and the delivery is not re-included
  const arb = w.byKey('arbitrum').provider as FakeProvider;
  arb.logs.splice(arb.logs.findIndex((l) => l.blockNumber === 29_990), 1);
  // a fresh process reloads the file; the 5000-block rewind re-reads the range...
  const restarted = new TransferIndex(file, fingerprintOf(Object.values(chainBindings(w.chains))));
  await restarted.load();
  await restarted.sync(w.chains);
  // ...but nothing deletes the orphaned receipt, so the relayer and the monitor keep
  // treating X as delivered and NAV drops it once the block number falls inside the cut
  assert.ok(restarted.received.has(receiptKey(X, 'arbitrum')), 'orphaned receipt survives');
});

test('O11: an RPC failure message carries the full RPC URL (with its API key) into logs, /status and Telegram', async () => {
  const http = await import('node:http');
  const { providerFor } = await import('../src/config');
  const server = http.createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"boom"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  process.env.RPC_AUDITLEAK = `http://127.0.0.1:${port}/base/SECRET-PROJECT-ID`;
  const provider = providerFor('auditleak', 8453n);
  try {
    await assert.rejects(provider.getBlockNumber(), (e: any) => {
      // exactly what util.loop logs, relayer.ts puts into `lastError` and Telegram,
      // and monitor.ts copies into the `rpc.<chain>` check message
      assert.ok(String(e.message).includes('SECRET-PROJECT-ID'), String(e.message).slice(0, 200));
      return true;
    });
  } finally {
    provider.destroy();
    server.close();
    delete process.env.RPC_AUDITLEAK;
  }
});

// AUDIT-OPS-1 FIXED. On `ebe0cac` the index dropped srcChainId/srcAgent and keyed
// receipts by id alone.
test('O1/abi fixed: the index keeps a receipt\'s source and keys it per chain', async () => {
  const ev = agentIface.getEvent('BridgeIn')!;
  assert.deepEqual(ev.inputs.map((i) => i.name), ['transferId', 'srcChainId', 'srcAgent', 'amount']);
  const w = world();
  w.bridgeOut('base', 'arbitrum', X, AMOUNT, 9_000);
  w.bridgeIn('arbitrum', X, 8453n, w.byKey('base').manifest.contracts.ChainAgent, AMOUNT, 19_500);
  const index = new TransferIndex();
  await index.sync(w.chains);
  const r = index.received.get(receiptKey(X, 'arbitrum'))!;
  assert.equal(r.srcChainId, 8453n);
  assert.equal(r.srcAgent!.toLowerCase(), w.byKey('base').manifest.contracts.ChainAgent.toLowerCase());
  assert.equal(index.deliveries(routesOf(w.chains)).get(X)?.chainKey, 'arbitrum');
});

// AUDIT-SOL-3 FIXED. On `0e40b3f` a Solana checkpoint position with
// `observationFailed` made `SolanaSpoke.positionsAt` throw, so buildSnapshot
// failed and NAV halted on EVERY chain. The program now writes the flag only for
// a strategy the guardian marked unreadable (no CPI, value 0), and NAV applies the
// EVM unhealthy-strategy rule: bid 0, offer = the previous accepted offer.
test('SOL-3 fixed: a Solana position flagged unreadable is valued bid 0 / previous offer and the snapshot builds', async () => {
  const { PublicKey } = require('@solana/web3.js') as typeof import('@solana/web3.js');
  const { SOLANA } = require('../../deploy/crosschain/native-registry') as typeof import('../../deploy/crosschain/native-registry');
  const { SolanaSpoke } = require('../src/solana/spoke') as typeof import('../src/solana/spoke');
  const { aliasOf, decodeCheckpoint, discriminator, u64 } = require('../src/solana/codec') as typeof import('../src/solana/codec');
  const { positionKey } = require('../src/snapshot') as typeof import('../src/snapshot');
  const pk = (n: number) => new PublicKey(Buffer.alloc(32, n));
  const program = pk(9),
    seed = Buffer.alloc(32, 10),
    agent = PublicKey.findProgramAddressSync([Buffer.from('agent'), seed], program)[0],
    idle = PublicKey.findProgramAddressSync([Buffer.from('idle'), agent.toBuffer()], program)[0],
    reserve = pk(1);
  const spoke = new SolanaSpoke({} as any, {
    family: 'solana',
    network: SOLANA.network,
    program: program.toBase58(),
    seed: `0x${seed.toString('hex')}`,
    agent: agent.toBase58(),
    idle: idle.toBase58(),
    hubAdapter: `0x${'11'.repeat(20)}`,
    hubAgent: `0x${'22'.repeat(20)}`,
    maxCheckpointAgeSeconds: 120,
    strategies: [{ protocol: 'kamino-lending', reserve: reserve.toBase58(), market: pk(2).toBase58() }],
  });
  // the hub reference is Base block 9_990 (head 10_000 minus 10 confirmations)
  const refTime = G + 9_990 * 2;
  const checkpoint = (failed: number, value: bigint) =>
    decodeCheckpoint(
      Buffer.concat([
        discriminator('account:Checkpoint'),
        agent.toBuffer(),
        u64(0n), u64(500n), u64(BigInt(refTime - 10)), u64(3n * ONE_USDC),
        Buffer.from([1, 0, 0, 0]),
        reserve.toBuffer(), u64(5n * ONE_USDC), u64(value), Buffer.from([failed]),
        Buffer.from([0]), Buffer.alloc(32), u64(0n), u64(0n), u64(0n),
      ]),
    );
  spoke.checkpoints.push(checkpoint(1, 0n));
  spoke.blockHashes.set(500, `0x${'55'.repeat(32)}`);
  // the checkpoints are already in memory; no RPC behind this spoke
  (spoke as any).sync = async () => {};
  const flagged = positionKey({ chainId: SOLANA.accountingId, holder: aliasOf(agent), strategy: aliasOf(reserve), kind: 1 });
  const previousOffer = 5_200_000n;

  process.env.CROSSCHAIN_SOLANA_MANIFEST = 'in-memory';
  const fromEnvironment = SolanaSpoke.fromEnvironment;
  SolanaSpoke.fromEnvironment = () => spoke;
  try {
    const w = world({ extraChainIds: [SOLANA.accountingId] });
    const built = await buildSnapshot(w.chains, new TransferIndex(), new Map([[flagged, previousOffer]]));
    const solana = built.snapshot.positions.filter((p) => p.chainId === SOLANA.accountingId);
    assert.deepEqual(
      solana.map((p) => [p.kind, p.units, p.valueBid, p.valueOffer]),
      [
        [0, 3n * ONE_USDC, 3n * ONE_USDC, 3n * ONE_USDC],
        [1, 5n * ONE_USDC, 0n, previousOffer],
      ],
    );
    assert.deepEqual(built.unhealthy, [`solana:${reserve.toBase58()}`]);
    assert.ok(built.snapshot.chains.some((c) => c.chainId === SOLANA.accountingId && c.blockNumber === 500n));
    assert.equal(built.totals.navBid, w.hubCash + 3n * ONE_USDC);
    assert.equal(built.totals.navOffer, w.hubCash + 3n * ONE_USDC + previousOffer);

    // fail-closed for anything the program does not write: a value next to the flag
    spoke.checkpoints.length = 0;
    spoke.checkpoints.push(checkpoint(1, 5n * ONE_USDC));
    await assert.rejects(buildSnapshot(w.chains, new TransferIndex(), new Map()), /flagged unreadable with a value/);
  } finally {
    SolanaSpoke.fromEnvironment = fromEnvironment;
    delete process.env.CROSSCHAIN_SOLANA_MANIFEST;
  }
});
