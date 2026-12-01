/**
 * NAV snapshot engine: builds the canonical snapshot of docs/nav-reproduction.md,
 * encodes and hashes it exactly like `keccak256(abi.encode(snapshot))`, decodes
 * committed snapshots from `commitTick` calldata, and independently re-derives a
 * committed Tick to detect updater faults.
 */
import { AbiCoder, Contract, Interface, keccak256, Provider } from 'ethers';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CHAIN_AGENT, EPOCH_VAULT, ERC20, SNAPSHOT_TUPLE, STRATEGY, TICK_ACCOUNTANT } from './abi';
import { Chain, hubOf } from './config';
import { strategyShareValue } from './strategy-value';
import { blockAtOrBefore, scanMany, semaphore } from './util';
import { loadNativeSpokes, NativeSpoke } from './native';

export const KIND_IDLE = 0;
export const KIND_STRATEGY_SHARES = 1;
const WAD = 10n ** 18n;

/** Blocks re-scanned when a persisted index is loaded, as reorg insurance. */
export const INDEX_REWIND_BLOCKS = Number(process.env.INDEX_REWIND_BLOCKS ?? 5_000);

/** Default location of the persisted transfer index; a cache, safe to delete. */
export const TRANSFER_INDEX_FILE = process.env.TRANSFER_INDEX_FILE ?? 'crosschain-transfer-index.json';

export interface ChainRef {
  chainId: bigint;
  blockNumber: bigint;
  blockHash: string;
}
export interface Position {
  chainId: bigint;
  holder: string;
  strategy: string;
  kind: number;
  units: bigint;
  valueBid: bigint;
  valueOffer: bigint;
}
export interface InFlight {
  transferId: string;
  srcChainId: bigint;
  dstChainId: bigint;
  sentAt: bigint;
  amountSent: bigint;
  minReceive: bigint;
  writtenDown: bigint;
}
export interface Snapshot {
  version: number;
  tickId: bigint;
  referenceTime: bigint;
  chains: ChainRef[];
  positions: Position[];
  inFlight: InFlight[];
  hubCash: bigint;
  pendingDeposits: bigint;
  liabilities: bigint;
  totalShares: bigint;
}

export interface Totals {
  navBid: bigint;
  navOffer: bigint;
  inFlight: bigint;
  overdueInFlight: bigint;
  grossBid: bigint;
  grossOffer: bigint;
}

const coder = AbiCoder.defaultAbiCoder();

export function encodeSnapshot(s: Snapshot): string {
  return coder.encode([SNAPSHOT_TUPLE], [s]);
}

export function hashSnapshot(s: Snapshot): string {
  return keccak256(encodeSnapshot(s));
}

/** Mirrors NavSnapshot.totals + the gross rate derivation in TickAccountant. */
export function totals(s: Snapshot, maxTransit: bigint): Totals {
  let bid = s.hubCash;
  let offer = s.hubCash;
  for (const p of s.positions) {
    bid += p.valueBid;
    offer += p.valueOffer;
  }
  let inFlight = 0n;
  let overdue = 0n;
  for (const f of s.inFlight) {
    const o = f.amountSent - f.writtenDown;
    const b = f.minReceive < o ? f.minReceive : o;
    bid += b;
    offer += o;
    inFlight += o;
    if (s.referenceTime > f.sentAt && s.referenceTime - f.sentAt > maxTransit) overdue += o;
  }
  const ded = s.pendingDeposits + s.liabilities;
  const navBid = bid - ded;
  const navOffer = offer - ded;
  return {
    navBid,
    navOffer,
    inFlight,
    overdueInFlight: overdue,
    grossBid: s.totalShares === 0n ? 0n : (navBid * WAD) / s.totalShares,
    grossOffer: s.totalShares === 0n ? 0n : (navOffer * WAD) / s.totalShares,
  };
}

export function positionKey(p: Pick<Position, 'chainId' | 'holder' | 'strategy' | 'kind'>): string {
  return `${p.chainId}:${p.holder.toLowerCase()}:${p.strategy.toLowerCase()}:${p.kind}`;
}

function cmpAddr(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function sortPositions(ps: Position[]): Position[] {
  return [...ps].sort((a, b) => {
    if (a.chainId !== b.chainId) return a.chainId < b.chainId ? -1 : 1;
    const h = cmpAddr(a.holder, b.holder);
    if (h) return h;
    const s = cmpAddr(a.strategy, b.strategy);
    if (s) return s;
    return a.kind - b.kind;
  });
}

/*//////////////////////////////////////////////////////////////
                       TRANSFER EVENT INDEX
//////////////////////////////////////////////////////////////*/

export interface TransferEvent {
  transferId: string;
  chainKey: string;
  block: number;
  txHash: string;
  amount: bigint;
}

export type SentEvent = TransferEvent & { dstChainId: bigint; minReceive: bigint };

/**
 * A `BridgeIn` observation. `srcChainId` / `srcAgent` are the event's own fields.
 * Entries persisted before the 2026-12-01 audit lack them (legacy); the restart
 * rewind rewrites the recent ones, older ones stay matched on destination chain
 * and amount only.
 */
export interface ReceiptEvent extends TransferEvent {
  srcChainId?: bigint;
  srcAgent?: string;
}

/**
 * AUDIT-OPS-1: receipts are stored per (transferId, chain). Keyed by id alone, a
 * forged `BridgeIn` of the same id on another chain overwrote (or stood in for)
 * the real one, so a transfer could vanish from NAV or be counted twice.
 */
export function receiptKey(transferId: string, chainKey: string): string {
  return `${transferId.toLowerCase()}@${chainKey}`;
}

/** Chain identities the receipt matcher needs: every registry chain plus native spokes. */
export interface Routes {
  keyOf(chainId: bigint): string | undefined;
  chainIdOf(chainKey: string): bigint | undefined;
  /** The agent address a receipt names as its source (the EVM alias for a native spoke). */
  agentOf(chainKey: string): string | undefined;
}

export function routesOf(chains: Chain[], natives: NativeSpoke[] = []): Routes {
  const keyById = new Map<bigint, string>();
  const byKey = new Map<string, { chainId: bigint; agent?: string }>();
  for (const c of chains) {
    keyById.set(c.chainId, c.key);
    byKey.set(c.key, { chainId: c.chainId, agent: c.manifest.contracts.ChainAgent });
  }
  for (const n of natives) {
    keyById.set(n.chainId, n.key);
    byKey.set(n.key, { chainId: n.chainId, agent: n.accountingAlias });
  }
  return {
    keyOf: (chainId) => keyById.get(chainId),
    chainIdOf: (chainKey) => byKey.get(chainKey)?.chainId,
    agentOf: (chainKey) => byKey.get(chainKey)?.agent,
  };
}

/**
 * True when receipt `r` is the delivery of send `s`: booked on the send's
 * destination chain, naming the send's chain and agent as its source, for an
 * amount between `minReceive` and `amount`. A receipt that fails any of these is
 * not a delivery of `s`, whatever id it carries (AUDIT-OPS-1).
 */
export function receiptMatches(r: ReceiptEvent, s: SentEvent, routes: Routes): boolean {
  if (r.transferId.toLowerCase() !== s.transferId.toLowerCase()) return false;
  if (r.chainKey !== routes.keyOf(s.dstChainId)) return false;
  if (r.amount < s.minReceive || r.amount > s.amount) return false;
  if (r.srcChainId === undefined) return true; // legacy entry: destination chain and amount only
  if (r.srcChainId !== routes.chainIdOf(s.chainKey)) return false;
  const agent = routes.agentOf(s.chainKey);
  return !agent || !r.srcAgent || r.srcAgent.toLowerCase() === agent.toLowerCase();
}

/**
 * Incremental index of BridgeOut / BridgeIn per agent, from each manifest's
 * start block. A send is keyed by transferId on its source chain; receipts are
 * keyed by `receiptKey(transferId, chain)` and only count as a delivery when
 * `receiptMatches` the send.
 */
export class TransferIndex {
  readonly sent = new Map<string, SentEvent>();
  readonly received = new Map<string, ReceiptEvent>();

  /** Every receipt grouped by transferId (built per call; maps may be written directly). */
  receiptsById(): Map<string, ReceiptEvent[]> {
    const out = new Map<string, ReceiptEvent[]>();
    for (const r of this.received.values()) {
      const id = r.transferId.toLowerCase();
      const list = out.get(id);
      if (list) list.push(r);
      else out.set(id, [r]);
    }
    return out;
  }

  /** For every send that has one, the receipt that delivers it. */
  deliveries(routes: Routes): Map<string, ReceiptEvent> {
    const byId = this.receiptsById();
    const out = new Map<string, ReceiptEvent>();
    for (const [id, s] of this.sent) {
      const hit = (byId.get(id.toLowerCase()) ?? []).find((r) => receiptMatches(r, s, routes));
      if (hit) out.set(id, hit);
    }
    return out;
  }

  /** Receipts that deliver no indexed send: forged (AUDIT-C01), misrouted, or an index gap. */
  unmatchedReceipts(routes: Routes): ReceiptEvent[] {
    return [...this.received.values()].filter((r) => {
      const s = this.sent.get(r.transferId) ?? this.sent.get(r.transferId.toLowerCase());
      return !s || !receiptMatches(r, s, routes);
    });
  }
  private scanned = new Map<string, number>();
  private readonly syncGate = semaphore(1);

  /**
   * @param file Optional path to persist to. Without it the index lives in memory
   *   only, so every restart re-scans every chain from its manifest's start block.
   *   That scan is sequential and grows with history, while the commit window is a
   *   fixed 256 blocks — about 490 s of usable budget on Base once the reference
   *   block is set 10 confirmations deep. A cold start that outgrows the budget
   *   makes every commit revert `InvalidHubReference`, ticks stop, and all
   *   settlement and instant exits halt with it.
   */
  constructor(
    readonly file?: string,
    readonly fingerprint?: string,
    readonly readOnly = false,
    /** Per-chain identity (`chainBindings`), to recognise state saved before a network was added. */
    readonly bindings?: Record<string, string>,
  ) {}

  async load(): Promise<void> {
    if (!this.file) return;
    let raw: any;
    try {
      raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch {
      return; // absent or unreadable: fall back to a full scan from startBlock
    }
    if (this.fingerprint !== undefined && raw.fingerprint !== this.fingerprint && !this.sameDeploymentBeforeAddition(raw)) {
      // state from a different deployment: the scan marks are keyed by chain name,
      // so a fork or a stand would otherwise poison a production run
      return;
    }
    try {
      for (const [k, v] of Object.entries<any>(raw.sent ?? {})) {
        this.sent.set(k, {
          transferId: v.transferId,
          chainKey: v.chainKey,
          block: v.block,
          txHash: v.txHash,
          amount: BigInt(v.amount),
          dstChainId: BigInt(v.dstChainId),
          minReceive: BigInt(v.minReceive),
        });
      }
      for (const v of Object.values<any>(raw.received ?? {})) {
        // files written before AUDIT-OPS-1 keyed receipts by id alone and carried no
        // source; re-key them per chain (the restart rewind refreshes recent ones)
        const r: ReceiptEvent = { transferId: v.transferId, chainKey: v.chainKey, block: v.block, txHash: v.txHash, amount: BigInt(v.amount) };
        if (v.srcChainId !== undefined) r.srcChainId = BigInt(v.srcChainId);
        if (v.srcAgent !== undefined) r.srcAgent = v.srcAgent;
        this.received.set(receiptKey(r.transferId, r.chainKey), r);
      }
      for (const [k, v] of Object.entries<any>(raw.scanned ?? {})) {
        // rewind past the mark so a reorg below it cannot hide an event; replaying
        // a range is idempotent because both maps are keyed by transferId
        this.scanned.set(k, Math.max(0, Number(v) - INDEX_REWIND_BLOCKS));
      }
    } catch {
      this.sent.clear();
      this.received.clear();
      this.scanned.clear();
    }
  }

  /**
   * Adding a network to the registry changes the fingerprint, yet the saved state
   * of the chains already covered is still this deployment's. Without this check
   * the first restart after the addition would re-scan every chain from its start
   * block: a cold start, which can outgrow the 256-block commit window and stop
   * Ticks. The file is kept only if its fingerprint is exactly the one of the
   * chains it covers, with the same agent addresses; the new chain then scans from
   * its own start block.
   */
  private sameDeploymentBeforeAddition(raw: any): boolean {
    if (!this.bindings) return false;
    const covered = Object.keys(raw.scanned ?? {});
    if (!covered.length || covered.some((k) => !this.bindings![k])) return false;
    const events = [...Object.values<any>(raw.sent ?? {}), ...Object.values<any>(raw.received ?? {})];
    if (events.some((e) => !covered.includes(e.chainKey))) return false;
    return fingerprintOf(covered.map((k) => this.bindings![k])) === raw.fingerprint;
  }

  /** Written through a temp file and renamed, so a reader never sees a partial state. */
  async save(): Promise<void> {
    if (!this.file || this.readOnly) return;
    const json = JSON.stringify(
      {
        fingerprint: this.fingerprint,
        sent: Object.fromEntries(this.sent),
        received: Object.fromEntries(this.received),
        scanned: Object.fromEntries(this.scanned),
      },
      (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
    );
    const abs = path.resolve(this.file);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, json);
    await fsp.rename(tmp, abs);
  }

  async sync(chains: Chain[], upTo?: Map<string, number>): Promise<void> {
    return this.syncGate(() => this.syncRanges(chains, upTo));
  }

  private async syncRanges(chains: Chain[], upTo?: Map<string, number>): Promise<void> {
    for (const native of loadNativeSpokes()) await native.sync(this);
    for (const c of chains) {
      const agent = new Contract(c.manifest.contracts.ChainAgent, CHAIN_AGENT, c.provider);
      const head = upTo?.get(c.key) ?? (await c.provider.getBlockNumber());
      // the reorg rewind of a mark taken soon after deployment would reach below the
      // start block, where the agent has no events: on a fork those blocks are served
      // by the upstream RPC, so a public endpoint rate-limits the scan
      const from = Math.max(c.manifest.startBlock, (this.scanned.get(c.key) ?? c.manifest.startBlock - 1) + 1);
      if (from > head) continue;
      await scanMany(agent, ['BridgeOut', 'BridgeIn'], from, head, async (batch, through) => {
        for (const e of batch) {
          if (e.eventName === 'BridgeIn') {
            this.received.set(receiptKey(e.args.transferId, c.key), {
              transferId: e.args.transferId,
              chainKey: c.key,
              block: e.blockNumber,
              txHash: e.transactionHash,
              amount: e.args.amount,
              srcChainId: BigInt(e.args.srcChainId),
              srcAgent: e.args.srcAgent,
            });
            continue;
          }
          this.sent.set(e.args.transferId, {
            transferId: e.args.transferId,
            chainKey: c.key,
            block: e.blockNumber,
            txHash: e.transactionHash,
            amount: e.args.amount,
            dstChainId: e.args.dstChainId,
            minReceive: e.args.minReceive,
          });
        }
        this.scanned.set(c.key, through);
        await this.save();
      });
    }
  }
}

/**
 * Opens the shared transfer index and restores its scan progress. Every
 * long-running service should use this rather than `new TransferIndex()`, so a
 * restart costs one incremental scan instead of a full replay from each manifest's
 * start block. Concurrent writers are safe: the file is replaced atomically and a
 * stale `scanned` mark only causes a range to be re-read, which is idempotent.
 *
 * The persisted state is bound to the agent addresses it was built from, so state
 * left behind by a fork rehearsal or by the stand cannot be loaded by production.
 */
const sharedIndexes = new Map<string, Promise<TransferIndex>>();

/** The deployment identity of each chain, keyed by registry key. */
export function chainBindings(chains: Chain[]): Record<string, string> {
  return Object.fromEntries([
    ...chains.map((c) => [c.key, `${c.key}:${c.chainId}:${c.manifest.contracts.ChainAgent.toLowerCase()}`]),
    ...loadNativeSpokes().map((c) => [c.key, c.binding]),
  ]);
}

export function fingerprintOf(bindings: string[]): string {
  return keccak256(Buffer.from([...bindings].sort().join('|')));
}

export async function openTransferIndex(chains: Chain[], file: string = TRANSFER_INDEX_FILE, readOnly = false): Promise<TransferIndex> {
  const bindings = chainBindings(chains);
  const fingerprint = fingerprintOf(Object.values(bindings));
  const key = `${path.resolve(file)}:${fingerprint}:${readOnly}`;
  let pending = sharedIndexes.get(key);
  if (!pending) {
    pending = (async () => {
      const index = new TransferIndex(file, fingerprint, readOnly, bindings);
      await index.load();
      return index;
    })();
    sharedIndexes.set(key, pending);
    pending.catch(() => sharedIndexes.delete(key));
  }
  return pending;
}

/**
 * Consistent cut (docs/nav-reproduction.md step 2): advance a source reference
 * block until every receipt inside the cut has its send inside the cut.
 * Pure function over the index; returns the adjusted refs.
 *
 * `ceilings`, when given, is the deepest block each chain may be referenced at
 * (head minus its confirmation depth). A send above its ceiling cannot be
 * advanced to, so the receipt leaves the cut instead: the receiving chain's ref
 * drops below the receipt block, the transfer stays in flight and is valued at
 * minReceive. Without this the cut could reference a spoke block that is only one
 * or two confirmations deep, and because only the hub reference block is bound
 * on-chain, a reorg there would produce an accepted Tick with wrong values.
 * Lowering a ref is always safe: it stays at or before T and goes deeper. The
 * lowered ref also becomes that chain's ceiling, so a later advance can never
 * pull it back above the receipt it just dropped; every lowering strictly shrinks
 * a ceiling, every advance is bounded by one, and the loop terminates.
 */
export function consistentCut(
  refs: Map<string, number>,
  index: TransferIndex,
  ceilings?: Map<string, number>,
  routes?: Routes,
  phantoms?: Set<string>,
): Map<string, number> {
  const out = new Map(refs);
  const cap = new Map(ceilings ?? []);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [key, r] of index.received) {
      if (r.block > (out.get(r.chainKey) ?? -1)) continue;
      // AUDIT-OPS-1: a receipt proven on-chain to have no send (`findPhantomReceipts`)
      // carries none of our funds; it must not halt every snapshot
      if (phantoms?.has(key)) continue;
      const id = r.transferId;
      const s = index.sent.get(id);
      // an unexplained receipt is still fatal: it means the index missed a real send
      if (!s) throw new Error(`receipt ${id} on ${r.chainKey} has no BridgeOut in the index`);
      // a receipt that is not the delivery of `s` (other chain, other source, wrong
      // amount) does not move value from `s`, so it cannot double count it
      if (routes && !receiptMatches(r, s, routes)) continue;
      // a source outside the cut is not valued at all, so it cannot be counted twice
      if (routes && !out.has(s.chainKey)) continue;
      if (s.block <= (out.get(s.chainKey) ?? -1)) continue;
      const ceiling = cap.get(s.chainKey);
      if (ceiling !== undefined && s.block > ceiling) {
        out.set(r.chainKey, r.block - 1);
        cap.set(r.chainKey, Math.min(cap.get(r.chainKey) ?? Infinity, r.block - 1));
        changed = true;
        continue;
      }
      out.set(s.chainKey, s.block);
      changed = true;
    }
  }
  return out;
}

/*//////////////////////////////////////////////////////////////
                             BUILDER
//////////////////////////////////////////////////////////////*/

export interface Built {
  snapshot: Snapshot;
  hubCheckpointIndex: bigint;
  refs: Map<string, number>;
  totals: Totals;
  unhealthy: string[];
}

/** Exported for tests; NAV and the verifier reach it through `assemble`. */
export async function positionsAt(c: Chain, block: number, prevOffers: Map<string, bigint>, unhealthy: string[]): Promise<Position[]> {
  const agentAddr = c.manifest.contracts.ChainAgent;
  const usdc = new Contract(c.entry.usdc, ERC20, c.provider);
  const agent = new Contract(agentAddr, CHAIN_AGENT, c.provider);
  const tag = { blockTag: block };
  const out: Position[] = [];
  const idle: bigint = await usdc.balanceOf(agentAddr, tag);
  if (idle > 0n) {
    out.push({ chainId: c.chainId, holder: agentAddr, strategy: '0x0000000000000000000000000000000000000000', kind: KIND_IDLE, units: idle, valueBid: idle, valueOffer: idle });
  }
  const strategyAddr: string = await agent.strategy(tag);
  const strategy = new Contract(strategyAddr, STRATEGY, c.provider);
  const shares: bigint = await strategy.balanceOf(agentAddr, tag);
  if (shares > 0n) {
    // Health before price. On the current Rebalancer `convertToAssets` reverts
    // `ProviderUnavailable` while any provider view fails, so asking for the price
    // first threw out of buildSnapshot and made the degraded branch below dead
    // code: no Tick was committed for any chain, and after maxTickAge settlement
    // and instant exits halted vault-wide.
    const { value, healthy } = await strategyShareValue(strategy, shares, block);
    const pos: Position = { chainId: c.chainId, holder: agentAddr, strategy: strategyAddr, kind: KIND_STRATEGY_SHARES, units: shares, valueBid: value, valueOffer: value };
    if (!healthy) {
      // docs/nav-reproduction.md: offer = max(bid, previous accepted offer of the same position)
      const prev = prevOffers.get(positionKey(pos)) ?? 0n;
      if (prev > pos.valueOffer) pos.valueOffer = prev;
      unhealthy.push(`${c.key}:${strategyAddr}`);
    }
    out.push(pos);
  }
  return out;
}

/**
 * AUDIT-OPS-1: receipts with no indexed send, checked on-chain. A receipt whose
 * claimed source is not one of our agents, or whose source agent never sent that
 * id (`getSent(id).sentAt == 0`), is a phantom: it moves none of our funds, so it
 * is excluded from the cut instead of halting every snapshot (the forged `BridgeIn`
 * of AUDIT-C01). A receipt whose source did send the id means the index missed a
 * real send; it is left in, and `consistentCut` still fails closed on it.
 */
export async function findPhantomReceipts(
  index: TransferIndex,
  chains: Chain[],
  routes: Routes,
): Promise<Set<string>> {
  const phantoms = new Set<string>();
  for (const [key, r] of index.received) {
    if (index.sent.has(r.transferId)) continue;
    let srcChainId = r.srcChainId;
    const dst = chains.find((c) => c.key === r.chainKey);
    if (srcChainId === undefined && dst) {
      // legacy entry: the destination agent's own record names the source chain
      const rec = await new Contract(dst.manifest.contracts.ChainAgent, CHAIN_AGENT, dst.provider).getReceived(r.transferId);
      srcChainId = BigInt(rec.srcChainId);
    }
    const srcKey = srcChainId === undefined ? undefined : routes.keyOf(srcChainId);
    if (srcKey === undefined) {
      phantoms.add(key);
      continue;
    }
    const agent = routes.agentOf(srcKey);
    if (agent && r.srcAgent && r.srcAgent.toLowerCase() !== agent.toLowerCase()) {
      phantoms.add(key);
      continue;
    }
    const src = chains.find((c) => c.key === srcKey);
    if (!src) continue; // native source: cannot be forged (header-bound adapter); a gap stays fatal
    const sent = await new Contract(src.manifest.contracts.ChainAgent, CHAIN_AGENT, src.provider).getSent(r.transferId);
    if (BigInt(sent.sentAt) === 0n) phantoms.add(key);
  }
  return phantoms;
}

async function inFlightAt(chains: Chain[], refs: Map<string, number>, index: TransferIndex, natives: NativeSpoke[] = [], routes: Routes = routesOf(chains, natives)): Promise<InFlight[]> {
  const byKey = new Map(chains.map((c) => [c.key, c]));
  const receipts = index.receiptsById();
  const out: InFlight[] = [];
  for (const [id, s] of index.sent) {
    if (!refs.has(s.chainKey)) continue;
    if (s.block > refs.get(s.chainKey)!) continue;
    // AUDIT-OPS-1: only the receipt that delivers `s` ends its flight: on its
    // destination chain, from its source, for at least minReceive. A destination
    // outside the cut (a dropped chain) is delivered by any matching receipt.
    const delivered = (receipts.get(id.toLowerCase()) ?? []).some(
      (r) => receiptMatches(r, s, routes) && (!refs.has(r.chainKey) || r.block <= refs.get(r.chainKey)!),
    );
    if (delivered) continue;
    const native = natives.find((c) => c.key === s.chainKey);
    if (native) { out.push(await native.sentAt(id, refs.get(s.chainKey)!)); continue; }
    const src = byKey.get(s.chainKey)!;
    const agent = new Contract(src.manifest.contracts.ChainAgent, CHAIN_AGENT, src.provider);
    const rec = await agent.getSent(id, { blockTag: refs.get(s.chainKey)! });
    out.push({
      transferId: id,
      srcChainId: src.chainId,
      dstChainId: BigInt(rec.dstChainId),
      sentAt: BigInt(rec.sentAt),
      amountSent: BigInt(rec.amount),
      minReceive: BigInt(rec.minReceive),
      writtenDown: BigInt(rec.writtenDown),
    });
  }
  return out.sort((a, b) => (BigInt(a.transferId) < BigInt(b.transferId) ? -1 : 1));
}

async function hubFieldsAt(hub: Chain, block: number) {
  const vault = new Contract(hub.manifest.contracts.EpochVault, EPOCH_VAULT, hub.provider);
  const n: bigint = await vault.checkpointCount({ blockTag: block });
  const idx = n - 1n;
  const cp = await vault.checkpointAt(idx, { blockTag: block });
  return { idx, cash: BigInt(cp.cash), pendingDeposits: BigInt(cp.pendingDeposits), liabilities: BigInt(cp.liabilities), totalShares: BigInt(cp.totalSupply) };
}

async function chainRefs(chains: Chain[], refs: Map<string, number>): Promise<ChainRef[]> {
  const out: ChainRef[] = [];
  for (const c of [...chains].sort((a, b) => (a.chainId < b.chainId ? -1 : 1))) {
    const b = await c.provider.getBlock(refs.get(c.key)!);
    out.push({ chainId: c.chainId, blockNumber: BigInt(b!.number), blockHash: b!.hash! });
  }
  return out;
}

/**
 * Builds the next snapshot. Hub reference = hub head - confirmations (it must
 * stay within 256 blocks of the commit); spokes = last confirmed block at or
 * before the hub reference time; then the consistent-cut fixpoint.
 */
export async function buildSnapshot(allChains: Chain[], index: TransferIndex, prevOffers: Map<string, bigint>): Promise<Built> {
  const hub = hubOf(allChains);
  // the chain set is the accountant's, not the registry's: while a new network's
  // setChains is still queued in the Timelock, snapshots must not include it
  const onChain: bigint[] = (await new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider).chainIds()).map((x: bigint) => BigInt(x));
  const chains = allChains.filter((c) => onChain.includes(c.chainId));
  const natives = loadNativeSpokes().filter((c) => onChain.includes(c.chainId));
  const missing = onChain.filter((id) => ![...chains,...natives].some((c) => c.chainId === id));
  if (missing.length) throw new Error(`accountant tracks chains not configured here: ${missing.join(',')}`);
  // Catch up before selecting the short-lived hub reference.
  await index.sync(chains);
  const heads = new Map<string, number>();
  for (const c of chains) heads.set(c.key, await c.provider.getBlockNumber());

  const conf = (c: Chain) => Number(process.env[`CONFIRMATIONS_${c.key.toUpperCase()}`] ?? c.entry.confirmations);
  const confirmedHeads = new Map<string, number>();
  for (const c of chains) confirmedHeads.set(c.key, heads.get(c.key)! - conf(c));

  const refs = new Map<string, number>();
  const hubRef = confirmedHeads.get(hub.key)!;
  refs.set(hub.key, hubRef);
  const t = (await hub.provider.getBlock(hubRef))!.timestamp;
  for (const c of chains) {
    if (c === hub) continue;
    const confirmed = confirmedHeads.get(c.key)!;
    const lo = c.manifest.startBlock;
    const ts = (await c.provider.getBlock(lo))!.timestamp;
    refs.set(c.key, ts > t ? lo : await blockAtOrBefore(c.provider, t, lo, confirmed));
  }
  for (const c of natives) {
    const ref = await c.referenceAt(t);
    refs.set(c.key, Number(ref.blockNumber));
    confirmedHeads.set(c.key, Number(ref.blockNumber));
  }

  // the index runs to the raw heads so a receipt is never seen without its send;
  // the cut is what enforces confirmation depth, by dropping such a receipt back
  // into flight rather than referencing an unconfirmed block
  await index.sync(chains, heads);
  // AUDIT-OPS-1: receipts are matched against their send using every registry chain
  // (a dropped chain's receipts must still resolve), and on-chain-proven phantoms
  // are excluded rather than fatal
  const routes = routesOf(allChains, loadNativeSpokes());
  const phantoms = await findPhantomReceipts(index, allChains, routes);
  if (phantoms.size) console.warn(`[nav] ignoring ${phantoms.size} receipt(s) no agent of ours sent: ${[...phantoms].join(', ')}`);
  const cut = await nativeConsistentCut(refs, index, confirmedHeads, natives, t,
    async (cut) => (await hub.provider.getBlock(cut.get(hub.key)!))!.timestamp, routes, phantoms);
  return assemble(chains, index, cut, prevOffers, undefined, natives, routes);
}

/** Snap native refs to actual immutable observations after each causal rollback. */
export async function nativeConsistentCut(
  refs: Map<string,number>,
  index: TransferIndex,
  ceilings: Map<string,number>,
  natives: NativeSpoke[],
  timestamp: number,
  hubTime?: (cut:Map<string,number>)=>Promise<number>,
  routes?: Routes,
  phantoms?: Set<string>,
): Promise<Map<string,number>> {
  let cut = new Map(refs);
  const cap = new Map(ceilings);
  for (let attempt = 0; attempt < 1024; attempt++) {
    const next = consistentCut(cut,index,cap,routes,phantoms);
    if (hubTime) timestamp = await hubTime(next);
    let changed = false;
    for (const c of natives) {
      const current = next.get(c.key)!;
      const ref = await c.referenceAt(timestamp,current);
      if (Number(ref.blockNumber) !== current) {
        next.set(c.key,Number(ref.blockNumber)); cap.set(c.key,Number(ref.blockNumber)); changed = true;
      }
    }
    if (!changed) return next;
    cut = next;
  }
  throw new Error('native consistent cut did not converge');
}

async function assemble(chains: Chain[], index: TransferIndex, refs: Map<string, number>, prevOffers: Map<string, bigint>, tickIdOverride?: bigint, natives: NativeSpoke[] = [], routes: Routes = routesOf(chains, natives)): Promise<Built> {
  const hub = hubOf(chains);
  const accountant = new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider);
  const unhealthy: string[] = [];
  let positions: Position[] = [];
  for (const c of chains) positions = positions.concat(await positionsAt(c, refs.get(c.key)!, prevOffers, unhealthy));
  for (const c of natives) positions = positions.concat(await c.positionsAt(refs.get(c.key)!, prevOffers, unhealthy));
  const hubBlock = refs.get(hub.key)!;
  const hubFields = await hubFieldsAt(hub, hubBlock);
  const tickId = tickIdOverride ?? BigInt(await accountant.lastTickId()) + 1n;
  const nativeRefs = await Promise.all(natives.map(async (c) => ({
    chainId:c.chainId,
    blockNumber:BigInt(refs.get(c.key)!),
    blockHash:await c.referenceHash(refs.get(c.key)!),
  })));
  const snapshot: Snapshot = {
    version: 1,
    tickId,
    referenceTime: BigInt((await hub.provider.getBlock(hubBlock))!.timestamp),
    chains: [...await chainRefs(chains, refs), ...nativeRefs].sort((a,b) => a.chainId < b.chainId ? -1 : 1),
    positions: sortPositions(positions),
    inFlight: await inFlightAt(chains, refs, index, natives, routes),
    hubCash: hubFields.cash,
    pendingDeposits: hubFields.pendingDeposits,
    liabilities: hubFields.liabilities,
    totalShares: hubFields.totalShares,
  };
  const cfg = await accountant.config();
  return { snapshot, hubCheckpointIndex: hubFields.idx, refs, totals: totals(snapshot, BigInt(cfg.maxTransit)), unhealthy };
}

/*//////////////////////////////////////////////////////////////
                    COMMITTED SNAPSHOTS AND VERIFY
//////////////////////////////////////////////////////////////*/

const accountantIface = new Interface(TICK_ACCOUNTANT);

function toSnapshot(r: any): Snapshot {
  return {
    version: Number(r.version),
    tickId: BigInt(r.tickId),
    referenceTime: BigInt(r.referenceTime),
    chains: r.chains.map((c: any) => ({ chainId: BigInt(c.chainId), blockNumber: BigInt(c.blockNumber), blockHash: c.blockHash })),
    positions: r.positions.map((p: any) => ({ chainId: BigInt(p.chainId), holder: p.holder, strategy: p.strategy, kind: Number(p.kind), units: BigInt(p.units), valueBid: BigInt(p.valueBid), valueOffer: BigInt(p.valueOffer) })),
    inFlight: r.inFlight.map((f: any) => ({ transferId: f.transferId, srcChainId: BigInt(f.srcChainId), dstChainId: BigInt(f.dstChainId), sentAt: BigInt(f.sentAt), amountSent: BigInt(f.amountSent), minReceive: BigInt(f.minReceive), writtenDown: BigInt(f.writtenDown) })),
    hubCash: BigInt(r.hubCash),
    pendingDeposits: BigInt(r.pendingDeposits),
    liabilities: BigInt(r.liabilities),
    totalShares: BigInt(r.totalShares),
  };
}

/** Finds and decodes the snapshot committed for `tickId` (from the commitTick calldata). */
export async function committedSnapshot(hub: Chain, tickId: bigint): Promise<{ snapshot: Snapshot; txHash: string; block: number } | undefined> {
  const accountant = new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider);
  const tick = await accountant.getTick(tickId);
  if (Number(tick.status) === 0 || tickId === 0n) return undefined;
  // the commit happened a few blocks after the hub reference block
  const from = Number(tick.hubBlock);
  const to = Math.min(from + 300, await hub.provider.getBlockNumber());
  const logs = (await scanMany(accountant, ['TickCommitted'], from, to))
    .filter((event) => BigInt(event.args.tickId) === tickId);
  if (logs.length === 0) throw new Error(`TickCommitted(${tickId}) not found in [${from}, ${to}]`);
  const tx = await hub.provider.getTransaction(logs[0].transactionHash);
  const parsed = accountantIface.parseTransaction({ data: tx!.data });
  if (!parsed || parsed.name !== 'commitTick') {
    throw new Error(`tick ${tickId} was not committed by a direct commitTick call (tx ${tx!.hash}); use a trace-capable RPC`);
  }
  return { snapshot: toSnapshot(parsed.args[0]), txHash: tx!.hash, block: logs[0].blockNumber };
}

export function offersOf(s: Snapshot): Map<string, bigint> {
  return new Map(s.positions.map((p) => [positionKey(p), p.valueOffer]));
}

export interface VerifyResult {
  tickId: bigint;
  ok: boolean;
  mismatches: string[];
}

/**
 * Independent re-derivation of a committed Tick: recompute every field from the
 * chains at the snapshot's own reference blocks and compare. Any difference is
 * an updater fault (docs/nav-reproduction.md §3).
 */
export async function verifyTick(allChains: Chain[], index: TransferIndex, tickId: bigint): Promise<VerifyResult> {
  let chains = allChains;
  const hub = hubOf(chains);
  const committed = await committedSnapshot(hub, tickId);
  if (!committed) return { tickId, ok: true, mismatches: [] };
  const s = committed.snapshot;
  const natives = loadNativeSpokes().filter((c) => s.chains.some((r) => r.chainId === c.chainId));
  const mismatches: string[] = [];

  const accountant = new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider);
  const tick = await accountant.getTick(tickId);
  if (hashSnapshot(s) !== tick.navHash) mismatches.push('navHash does not match the committed calldata');

  const refs = new Map<string, number>();
  for (const r of s.chains) {
    if (![...chains,...natives].some((c) => c.chainId === r.chainId)) mismatches.push(`snapshot chain ${r.chainId} is not configured here`);
  }
  chains = chains.filter((c) => s.chains.some((r) => r.chainId === c.chainId));
  for (const c of chains) {
    const ref = s.chains.find((r) => r.chainId === c.chainId)!;
    const b = await c.provider.getBlock(Number(ref.blockNumber));
    if (!b || b.hash !== ref.blockHash) mismatches.push(`${c.key}: block ${ref.blockNumber} hash mismatch (reorg or wrong reference)`);
    refs.set(c.key, Number(ref.blockNumber));
  }
  for (const c of natives) {
    await c.sync(index);
    const ref = s.chains.find((r) => r.chainId === c.chainId)!;
    const selected = await c.referenceAt(Number(s.referenceTime),Number(ref.blockNumber));
    if (selected.blockNumber !== ref.blockNumber || selected.blockHash !== ref.blockHash) mismatches.push(`${c.key}: checkpoint or finalized block hash mismatch`);
    refs.set(c.key,Number(ref.blockNumber));
  }
  if (mismatches.length) return { tickId, ok: false, mismatches };

  await index.sync(chains);
  // AUDIT-OPS-1: same receipt matching and phantom exclusion as the builder, so a
  // forged receipt can neither halt verification nor hide an updater fault
  const routes = routesOf(allChains, loadNativeSpokes());
  const phantoms = await findPhantomReceipts(index, allChains, routes);
  const fix = consistentCut(refs, index, undefined, routes, phantoms);
  for (const [k, v] of fix) if (v !== refs.get(k)) mismatches.push(`${k}: inconsistent cut, a receipt inside the cut has its send after block ${refs.get(k)}`);

  // previous accepted snapshot for the unhealthy-offer rule
  let prevOffers = new Map<string, bigint>();
  for (let id = tickId - 1n; id > 0n; id--) {
    const t = await accountant.getTick(id);
    if (Number(t.status) === 1 || Number(t.status) === 3) {
      const prev = await committedSnapshot(hub, id);
      if (prev) prevOffers = offersOf(prev.snapshot);
      break;
    }
  }

  const rebuilt = (await assemble(chains, index, refs, prevOffers, s.tickId, natives, routes)).snapshot;
  if (rebuilt.referenceTime !== s.referenceTime) {
    mismatches.push(`referenceTime ${s.referenceTime} is not the hub reference block's timestamp ${rebuilt.referenceTime}`);
  }
  const fields: (keyof Snapshot)[] = ['hubCash', 'pendingDeposits', 'liabilities', 'totalShares'];
  for (const f of fields) if (rebuilt[f] !== s[f]) mismatches.push(`${String(f)}: committed ${s[f]} vs derived ${rebuilt[f]}`);
  const want = new Map(rebuilt.positions.map((p) => [positionKey(p), p]));
  const got = new Map(s.positions.map((p) => [positionKey(p), p]));
  for (const [k, p] of want) {
    const q = got.get(k);
    if (!q) mismatches.push(`position ${k} missing (value ${p.valueBid})`);
    else if (q.units !== p.units || q.valueBid !== p.valueBid || q.valueOffer !== p.valueOffer) {
      mismatches.push(`position ${k}: committed units/bid/offer ${q.units}/${q.valueBid}/${q.valueOffer} vs derived ${p.units}/${p.valueBid}/${p.valueOffer}`);
    }
  }
  for (const k of got.keys()) if (!want.has(k)) mismatches.push(`position ${k} not held on-chain`);
  const wantF = new Map(rebuilt.inFlight.map((f) => [f.transferId, f]));
  const gotF = new Map(s.inFlight.map((f) => [f.transferId, f]));
  for (const [id, f] of wantF) {
    const g = gotF.get(id);
    if (!g) mismatches.push(`in-flight ${id} missing`);
    else if (g.amountSent !== f.amountSent || g.minReceive !== f.minReceive || g.writtenDown !== f.writtenDown || g.sentAt !== f.sentAt) mismatches.push(`in-flight ${id} fields differ`);
  }
  for (const id of gotF.keys()) if (!wantF.has(id)) mismatches.push(`in-flight ${id} not in flight at the cut`);
  if (!mismatches.length && hashSnapshot(rebuilt) !== tick.navHash) mismatches.push('re-derived snapshot hashes differently');
  return { tickId, ok: mismatches.length === 0, mismatches };
}

export async function latestBlockTimestamp(p: Provider): Promise<number> {
  return (await p.getBlock('latest'))!.timestamp;
}
