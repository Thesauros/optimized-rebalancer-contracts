import type { ChainRef, InFlight, Position, TransferIndex } from './snapshot';

/** Family-neutral accounting boundary. No ethers Provider on a native spoke. */
export interface NativeSpoke {
  key: string;
  chainId: bigint;
  binding: string;
  /**
   * The EVM address the hub's bridge adapter names as this spoke's agent in
   * `BridgeIn` (e.g. `CctpSolanaAdapter.remoteAlias`); used to match receipts of
   * this spoke's sends to their source (AUDIT-OPS-1). Optional: when absent only
   * the source chain is checked.
   */
  accountingAlias?: string;
  sync(index: TransferIndex): Promise<void>;
  referenceAt(timestamp: number, ceiling?: number): Promise<ChainRef>;
  /**
   * `prevOffers` (by `positionKey`) and `unhealthy` follow the EVM
   * `positionsAt` contract: a position the spoke cannot price is valued at its
   * readable bound and offered at the previous accepted offer, and is listed in
   * `unhealthy` (docs/nav-reproduction.md, *Unhealthy strategy*).
   */
  positionsAt(slot: number, prevOffers?: Map<string, bigint>, unhealthy?: string[]): Promise<Position[]>;
  sentAt(transferId: string, slot: number): Promise<InFlight>;
  referenceHash(slot: number): Promise<string>;
}

let instances: NativeSpoke[] | undefined;
export function loadNativeSpokes(): NativeSpoke[] {
  if (!process.env.CROSSCHAIN_SOLANA_MANIFEST) return [];
  if (!instances) {
    // Lazy dependency loading keeps existing EVM-only installations functional.
    const { SolanaSpoke } = require('./solana/spoke') as typeof import('./solana/spoke');
    instances = [SolanaSpoke.fromEnvironment()];
  }
  return instances;
}
