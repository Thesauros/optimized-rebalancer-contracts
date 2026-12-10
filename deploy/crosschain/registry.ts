/**
 * Cross-chain vault network registry: the single place to describe a chain.
 *
 * Adding a network = adding one entry to NETWORKS (plus its hardhat network in
 * network-config.ts), then running the phases in docs/crosschain-deployment.md
 * for the new chain and re-running phase 2 on the chains that route to it.
 *
 * Every address below was read from this repository's deployment records or
 * checked on-chain on 2026-09-28 (Ethereum on 2026-11-04):
 *  - USDC and CCTP V2 addresses and domains: test/forking/CctpV2Adapter.t.sol
 *    asserts `localDomain()` on the live deployments (Base 6, Arbitrum 3,
 *    Ethereum 0).
 *  - Aave/Morpho provider contracts: deployments/<network>/*.json (stateless,
 *    immutable configuration, reused as-is). ops/test/registry.test.ts checks
 *    every reused address of a deployed chain against its deployment record.
 *    deployments/ keeps only live chains, so a chain not deployed yet (Monad)
 *    has no record there; restore it from git history with phase 1.
 *  - Comet addresses: ProviderManager.getYieldToken on each chain.
 */

export type Role = 'hub' | 'spoke';

export interface RouteLimits {
  /** Max amount per bridgeOut, in asset units (6 decimals for USDC). */
  maxPerTransfer: bigint;
  /** Volume bucket capacity, asset units. */
  capacity: bigint;
  /** Volume bucket refill per second, asset units. */
  refillPerSecond: bigint;
  /** Max bridge fee accepted by minReceive, in bps. */
  maxFeeBps: number;
}

export interface NetworkEntry {
  /** This registry is EVM-only; native spokes use native-registry.ts. */
  family: 'evm';
  /** hardhat network name in network-config.ts */
  hardhatName: string;
  chainId: bigint;
  role: Role;
  usdc: string;
  cctp: {
    tokenMessenger: string;
    messageTransmitter: string;
    domain: number;
    /** 2000 = finalized (standard transfer), 1000 = confirmed (fast transfer). */
    minFinalityThreshold: number;
  };
  strategy: {
    name: string;
    symbol: string;
    /** Existing immutable providers reused as-is (Aave, Morpho). First entry = entry provider. */
    reusedProviders: { label: string; address: string }[];
    /** Compound V3 Comet for USDC; a fresh ProviderManager + provider are deployed for it. */
    comet?: string;
    /** Fluid fToken for USDC; a fresh FluidProvider is deployed for it. */
    fluidFToken?: string;
    /** Additional Morpho Vault V2 source; deployed separately from the V1 providers. */
    morphoV2Vault?: string;
    /** Candidate adapters awaiting governance registration on an existing strategy. */
    pendingProviderActivations?: string[];
    /**
     * Per-provider cap in bps of strategy assets; label -> bps; 0 or missing = uncapped.
     * The entry provider (first reused provider) must stay uncapped: every deposit
     * lands there first, so a cap on it would make allocations revert. The executor
     * spreads funds to the capped providers by rebalancing.
     */
    capsBps: Record<string, number>;
  };
  /** Outbound route limits towards each peer chain id. */
  routes: Record<string, RouteLimits>;
  /**
   * Route id version per destination chain id; a missing entry is version 1.
   * `ChainAgent.addRoute` never reuses an id and route endpoints (adapter,
   * destination agent) are permanent, so replacing an endpoint means adding a
   * route under the next version and bumping it here once that route is live
   * (C-01 adapter replacement: scripts/prepare-c01-adapter-replacement.ts).
   * Every tool reads the id through `currentRouteId`.
   */
  routeVersions?: Record<string, number>;
  /** Confirmation depth used by off-chain services when picking reference blocks. */
  confirmations: number;
}

const CCTP_V2_TOKEN_MESSENGER = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
const CCTP_V2_MESSAGE_TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';

const USDC = (n: number) => BigInt(n) * 1_000_000n;

/**
 * Deployment profile.
 *  - "stand": small-money test stand. A single EOA may hold governance and all
 *    operational roles (founder decision 2026-09-28: 0xafA9…8F9D until the stand
 *    has been tested with 50-100 USD), and limits are sized for that amount.
 *    Recorded in the manifest; the monitor raises a permanent warning; leave it
 *    with 06-rotate-governance.ts and a production-profile 05 plan.
 *  - "production": governance must be a contract (Safe), roles must be distinct
 *    from the deployer, launch-size limits.
 */
export type Profile = 'stand' | 'production';
export const PROFILE: Profile = (process.env.CROSSCHAIN_PROFILE as Profile) ?? 'production';
if (PROFILE !== 'stand' && PROFILE !== 'production') throw new Error(`unknown CROSSCHAIN_PROFILE ${PROFILE}`);

const ROUTE_BY_PROFILE: Record<Profile, RouteLimits> = {
  // The stand holds about 51 400 USDC, so the routes sized for the 50-100 USD test (100 USDC per
  // transfer, 200 USDC a day) no longer fit. Owner decisions:
  //  - 2026-12-04 (change crosschain-route-limits-20261204): one transfer may carry 25 000 USDC.
  //  - 2026-12-05 (change crosschain-route-limits-100k-20261205): 100 000 USDC, as a second step
  //    after the first. At the stand's size that is above the whole vault: the route limit no
  //    longer bounds a transfer, the hub's in-flight cap (60% of NAV) does.
  // The volume bucket holds one full-size transfer and refills over a day. The live routes carry
  // these values only after each Timelock has executed the plan of scripts/prepare-route-limits.ts.
  // Until then ops/src/checks/deployment.ts reports the difference as critical, so ship an ops
  // build from this registry only after that execution.
  stand: {
    maxPerTransfer: USDC(100_000),
    capacity: USDC(100_000),
    refillPerSecond: USDC(100_000) / 86_400n,
    maxFeeBps: 10,
  },
  production: {
    maxPerTransfer: USDC(250_000),
    capacity: USDC(1_000_000),
    refillPerSecond: USDC(1_000_000) / 86_400n,
    maxFeeBps: 10,
  },
};
const DEFAULT_ROUTE: RouteLimits = ROUTE_BY_PROFILE[PROFILE];

const ALL_NETWORKS: Record<string, NetworkEntry> = {
  base: {
    family: 'evm',
    hardhatName: 'base',
    chainId: 8453n,
    role: 'hub',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    cctp: {
      tokenMessenger: CCTP_V2_TOKEN_MESSENGER,
      messageTransmitter: CCTP_V2_MESSAGE_TRANSMITTER,
      domain: 6,
      minFinalityThreshold: 2000,
    },
    strategy: {
      name: 'Thesauros Cross-Chain Strategy (Base)',
      symbol: 'tcsUSDC-base',
      reusedProviders: [
        { label: 'AaveV3', address: '0xDDAA9700c0Da1020AE5dabC7AA0A0bb750DD317c' },
        { label: 'GauntletCoreMorpho', address: '0x51B8BdCdA5E41893737C9C3A08f528C97fCc1b8b' },
        { label: 'SteakhouseHighYieldMorpho', address: '0x9c35b8a92Fc3a305712b9dD8a1C34310eA09C61c' },
        { label: 'SteakhousePrimeMorpho', address: '0xDDf2C1f8EAf567c084dEE07658Ed3906029395b1' },
      ],
      comet: '0xb125E6687d4313864e53df431d5425969c15Eb2F',
      // Official Fluid Base deployment: fluid-contracts-public/deployments/base/fToken_fUSDC.json.
      fluidFToken: '0xf42f5795D9ac7e9D757dB633D693cD548Cfd9169',
      morphoV2Vault: '0x050cE30b927Da55177A4914EC73480238BAD56f0',
      capsBps: {
        AaveV3: 0,
        CompoundV3: 5_000,
        GauntletCoreMorpho: 4_000,
        SteakhouseHighYieldMorpho: 3_000,
        SteakhousePrimeMorpho: 4_000,
        // Release ceilings, not target allocations; activation requires governance review.
        Fluid: 3_000,
        GauntletPrimeV2Morpho: 2_000,
      },
    },
    routes: { '1': DEFAULT_ROUTE, '42161': DEFAULT_ROUTE, '143': DEFAULT_ROUTE },
    routeVersions: { '1': 2, '42161': 2 },
    confirmations: 10,
  },
  arbitrum: {
    family: 'evm',
    hardhatName: 'arbitrum',
    chainId: 42161n,
    role: 'spoke',
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    cctp: {
      tokenMessenger: CCTP_V2_TOKEN_MESSENGER,
      messageTransmitter: CCTP_V2_MESSAGE_TRANSMITTER,
      domain: 3,
      minFinalityThreshold: 2000,
    },
    strategy: {
      name: 'Thesauros Cross-Chain Strategy (Arbitrum)',
      symbol: 'tcsUSDC-arb',
      reusedProviders: [
        { label: 'AaveV3', address: '0xA34574Dae6284EDc7348C36A80242b92CFBd13A5' },
        { label: 'GauntletCoreMorpho', address: '0xeB98d46937C537efF376361536D58d78c57c40d7' },
        { label: 'SteakhouseHighYieldMorpho', address: '0x6240402d3Cb33777D4E5E6B5791bC8518AEb8B99' },
        { label: 'SteakhousePrimeMorpho', address: '0x0D9FD60E25b0C3b2416D46F7dd311b0ED6743484' },
      ],
      comet: '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf',
      // Official Fluid deployment and Morpho V2 discovery; see docs/arbitrum-crosschain-upgrade.md.
      fluidFToken: '0x1A996cb54bb95462040408C06122D45D6Cdb6096',
      morphoV2Vault: '0x610D151aE40662AE148cdBaaE1Ea5904b6AFAE78',
      pendingProviderActivations: ['Fluid', 'GauntletPrimeV2Morpho'],
      capsBps: {
        AaveV3: 0,
        CompoundV3: 5_000,
        GauntletCoreMorpho: 4_000,
        SteakhouseHighYieldMorpho: 3_000,
        SteakhousePrimeMorpho: 4_000,
        // Proposed ceilings matching Base; unsigned release inputs must explicitly confirm both.
        Fluid: 3_000,
        GauntletPrimeV2Morpho: 2_000,
      },
    },
    routes: { '8453': DEFAULT_ROUTE },
    routeVersions: { '8453': 2 },
    confirmations: 20,
  },
  mainnet: {
    family: 'evm',
    hardhatName: 'mainnet',
    chainId: 1n,
    role: 'spoke',
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    cctp: {
      tokenMessenger: CCTP_V2_TOKEN_MESSENGER,
      messageTransmitter: CCTP_V2_MESSAGE_TRANSMITTER,
      domain: 0,
      minFinalityThreshold: 2000,
    },
    strategy: {
      name: 'Thesauros Cross-Chain Strategy (Ethereum)',
      symbol: 'tcsUSDC-eth',
      // Compound and Morpho (TS-419), Fluid (TS-420), Aave (provider parity). The
      // Morpho providers are the ones the Ethereum vault already runs: MetaMorpho
      // V1.0, the version GauntletCore uses on Base, with the same MorphoProvider
      // code. Steakhouse is the entry provider as the largest of the three.
      reusedProviders: [
        { label: 'SteakhouseMorpho', address: '0x4C7e55689aCcC42562E113e04c3BDe1B2eb76622' },
        { label: 'GauntletPrimeMorpho', address: '0xBC64abbCa87289746f2B01C8ab02A78c9fC92B89' },
        { label: 'SmokehouseMorpho', address: '0x2fe36048F394A0732E8F28C43DbF351F0253C6E5' },
        // The standalone Ethereum vault already runs this provider. AaveV3Provider
        // holds no vault binding - its only immutable is the PoolAddressesProvider
        // (0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e) and every method takes the
        // vault as an argument - so the cross-chain Strategy reuses it as-is, the
        // way Base and Arbitrum do. Listed last so Steakhouse stays the entry
        // provider. Verified on mainnet 2026-11-22: reserve ACTIVE, not frozen,
        // aToken 0x98C23E9d8f34FEFb1B7BD6a91B7FF122F4e16F5c.
        { label: 'AaveV3', address: '0x107DA8Bd8a6DBaB9823E316e10abCDaC4d4D6941' },
      ],
      comet: '0xc3d688B66703497DAA19211EEdff47f25384cdc3',
      // fUSDC: an immutable fToken (no proxy) over the Fluid Liquidity layer
      fluidFToken: '0x9Fb7b4477576Fe5B32be4C1843aFB1e55F251B33',
      // Gauntlet USDC Prime (gtusdcp) on Morpho Vault V2 - the Ethereum counterpart
      // of the vault the Base spoke already runs, listed as GauntletPrimeV2 in
      // utils/constants.ts. Verified on mainnet 2026-11-22: runtime 21808 bytes,
      // identical to Base's 0x050cE30b...; asset is this spoke's USDC; both
      // MorphoV2Provider constructor gates pass (accrueInterestView, adaptersLength
      // = 1); same Gauntlet curator 0x9E33faAE38ff641094fa68c65c2cE600b3410585 as
      // Base; totalAssets 103,247,937 USDC.
      morphoV2Vault: '0x8c106EEDAd96553e64287A5A6839c3Cc78afA3D0',
      capsBps: {
        SteakhouseMorpho: 0,
        CompoundV3: 5_000,
        GauntletPrimeMorpho: 4_000,
        SmokehouseMorpho: 3_000,
        Fluid: 3_000,
        // 0 = uncapped, matching how AaveV3 is capped on Base and Arbitrum, where
        // it is the entry provider. Here it is not, so this is the one cap on this
        // spoke that is a risk decision rather than a structural requirement.
        AaveV3: 0,
        GauntletPrimeV2Morpho: 2_000,
      },
    },
    routes: { '8453': DEFAULT_ROUTE },
    routeVersions: { '8453': 2 },
    // 12 blocks x 12 s = 2.4 min behind the head, for ordinary short reorgs.
    // Bridged funds do not depend on it: CCTP attests a burn only after
    // Ethereum finality (64 blocks).
    confirmations: 12,
  },
  monad: {
    family: 'evm',
    hardhatName: 'monad',
    chainId: 143n,
    role: 'spoke',
    usdc: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603',
    // CCTP V2 is live here at the same addresses every other EVM chain uses:
    // MessageTransmitter.localDomain() returns 15 and both contracts carry the
    // same runtime codehash as on Base, Arbitrum and Ethereum.
    cctp: {
      tokenMessenger: CCTP_V2_TOKEN_MESSENGER,
      messageTransmitter: CCTP_V2_MESSAGE_TRANSMITTER,
      domain: 15,
      minFinalityThreshold: 2000,
    },
    strategy: {
      name: 'Thesauros Cross-Chain Strategy (Monad)',
      symbol: 'tcsUSDC-mon',
      // The standalone Monad vault already runs this provider, and it is the only
      // venue on the chain this registry can name. AaveV3Provider has one
      // immutable, the PoolAddressesProvider 0x34793Fb9935F7bB5E5aE920fb963F39063E7A615,
      // and no storage of its own, so the cross-chain Strategy reuses it under
      // delegatecall and holds its own position: getSource ignores its arguments
      // and returns the Pool 0x69a5F9AD4f96ebf0a0C792dD42a01cC5C0102fef, so the
      // pin recorded at registration cannot drift. Verified on-chain 2026-11-22:
      // USDC reserve ACTIVE and not frozen, aToken
      // 0x35a73BAcb179d3740395A3ceCc87FF2e581d6042, 86,352,043 USDC supplied.
      reusedProviders: [
        { label: 'AaveV3', address: '0xAeEcf7F780e88B155df330434Ef29b2B077024e0' },
      ],
      // No comet, no fluidFToken, no morphoV2Vault. chainConfigs[143] lists empty
      // cometPairs and morphoVaults, and Fluid publishes no Monad deployment, so
      // Aave is the whole strategy and therefore the entry provider.
      capsBps: {
        AaveV3: 0,
      },
    },
    routes: { '8453': DEFAULT_ROUTE },
    // 20 blocks at the measured 0.307 s Monad block time is about 6 s behind the
    // head, the same wall-clock depth Arbitrum's 20 blocks give at 0.284 s. Monad
    // reorg behaviour is not yet observed, so this is the closest analogue rather
    // than a measured value; bridged funds do not depend on it, since CCTP
    // attestation is what gates a transfer.
    confirmations: 20,
  },
};

/**
 * Rehearsal only: REHEARSAL_NETWORKS=base,arbitrum narrows the registry to those
 * keys, so ops/rehearsal/run.sh can hand over the existing chains first and then
 * add a network the way production does (phase 5 through the Timelock).
 *
 * A narrowed registry is not harmless. `05-governance-plan.ts` derives the hub
 * accountant's chain set from NETWORKS, so a plan built from a narrowed registry
 * queues a `setChains` that drops every chain left out, and
 * `TickAccountant._setChains` has no guard against removing one: the accountant
 * would stop tracking a chain that still holds capital and NAV would book none of
 * it. Phase 5 refuses to plan such a removal; `fullNetworks()` below is what it
 * compares against.
 */
function selectNetworks(only?: string): Record<string, NetworkEntry> {
  if (!only) return ALL_NETWORKS;
  const keys = only.split(',').map((k) => k.trim()).filter(Boolean);
  for (const k of keys) if (!ALL_NETWORKS[k]) throw new Error(`REHEARSAL_NETWORKS: unknown network ${k}`);
  return Object.fromEntries(keys.map((k) => [k, ALL_NETWORKS[k]]));
}

export const NETWORKS: Record<string, NetworkEntry> = selectNetworks(process.env.REHEARSAL_NETWORKS);

/**
 * The registry as written, ignoring REHEARSAL_NETWORKS. A function rather than an
 * exported constant so that reading the unnarrowed set stays a deliberate act.
 */
export function fullNetworks(): Record<string, NetworkEntry> {
  return ALL_NETWORKS;
}

/**
 * Derived protocol bounds. Three of the configured values are not independent;
 * they are computed here so the relations cannot drift when a limit is retuned.
 */

/** Hub block time. Base and the OP Stack produce a block every 2 s. */
const HUB_BLOCK_TIME = 2n;
/** EVM `blockhash` window, enforced by `TickAccountant._validateHubBinding`. */
const BLOCKHASH_WINDOW = 256n;
/** Hard ceiling on snapshot age on the hub: 256 blocks x 2 s = 512 s. */
const SNAPSHOT_AGE_CEILING = BLOCKHASH_WINDOW * HUB_BLOCK_TIME;

/**
 * Kept below the ceiling on purpose. A snapshot that is too old then fails as
 * `InvalidTime`, which names the problem, instead of `InvalidHubReference`,
 * which does not distinguish "stale" from "reorged" from "wrong checkpoint".
 */
const MAX_SNAPSHOT_AGE = 8n * 60n;

/** Staleness breaker: how long settlement may lag the last accepted Tick. */
const MAX_TICK_AGE = 2n * 3600n;

/**
 * `_usableTick` requires BOTH `now - committedAt <= maxTickAge` AND
 * `now - referenceTime <= maxClearingDelay`. A reference time precedes its commit
 * by up to `maxSnapshotAge`, so a clearing delay shorter than the sum makes
 * clearing impossible while the accountant still reports itself healthy: the
 * updater looks fresh, every `clearDeposits`/`clearRedeems` reverts `TickNotUsable`,
 * and `bridgeSendsAllowed` stays true, so nothing signals the deadlock. The extra
 * 15 min is build and inclusion slack for the NAV service.
 */
const MAX_CLEARING_DELAY = MAX_TICK_AGE + MAX_SNAPSHOT_AGE + 15n * 60n;

/** Largest down-move one accepted Tick can carry; beyond it the Tick quarantines. */
const DOWN_BUCKET_CAPACITY = 2n * 10n ** 15n; // 0.2%

/**
 * `instantRedeem` is the only backward-priced path, and a pending `commitTick` is
 * public calldata, so its rate is known before it lands. Exiting just ahead of a
 * Tick that books a loss avoids that loss and costs only the instant fee, so the
 * front-run pays exactly when the loss can exceed the fee. The largest loss one
 * accepted Tick can book is the down bucket's capacity, which gives the rule
 * `instantFee >= DOWN_BUCKET_CAPACITY`. 0.25% keeps a margin if governance ever
 * widens the bucket; `checks/deployment.ts` fails the deploy if it does not.
 */
const INSTANT_FEE = 25n * 10n ** 14n; // 0.25%

if (MAX_SNAPSHOT_AGE >= SNAPSHOT_AGE_CEILING) {
  throw new Error(`maxSnapshotAge ${MAX_SNAPSHOT_AGE}s is unreachable: the hub blockhash window is ${SNAPSHOT_AGE_CEILING}s`);
}
if (MAX_CLEARING_DELAY < MAX_TICK_AGE + MAX_SNAPSHOT_AGE) {
  throw new Error('maxClearingDelay below maxTickAge + maxSnapshotAge makes clearing impossible while ticks still look fresh');
}
if (INSTANT_FEE < DOWN_BUCKET_CAPACITY) {
  throw new Error('instantFee below the down bucket capacity makes front-running commitTick a risk-free profit');
}

/** Mirrors `TickAccountant.MAX_UP_CAPACITY` / `MAX_UP_REFILL_PER_SECOND`. */
const MAX_UP_CAPACITY = 2n * 10n ** 16n; // 2%
const MAX_UP_REFILL_PER_SECOND = 10n ** 18n / 31_536_000n; // 100% a year

/** Hub-only protocol parameters per profile (docs/crosschain-limits.md explains each). */
const COMMON_ACCOUNTANT = {
  minTickInterval: 5n * 60n,
  maxSnapshotAge: MAX_SNAPSHOT_AGE,
  maxTickAge: MAX_TICK_AGE,
  maxTransit: 3600n,
  maxSpread: 10n ** 16n, // 1%
  depositClearingMaxDown: 10n ** 15n, // 0.1%
  maxOverdueInFlight: 0n,
  /**
   * Per-chain concentration cap as a 1e18 fraction of gross bid assets; 0 disables
   * it. Gross rather than NAV, because NAV nets off pending deposits and
   * liabilities, which would inflate every chain's apparent share during a large
   * deposit or redemption epoch. It blocks sends INTO a chain that is over, never
   * sends out of it and never settlement.
   *
   * Decision, restated because TS-419 met the condition an earlier version of this
   * comment set for enabling it: the cap stays DISABLED with three chains
   * (docs/crosschain-deployment.md §6a, "Left out on purpose"). There is still no
   * target allocation to size a cap against - capital is moved by hand through the
   * operator CLI - so any value would either be breached on day one (all capital
   * starts on the hub) or would be an arbitrary ceiling on a decision nobody has
   * taken. Accepted consequence: no on-chain ceiling limits how much of the vault
   * can sit on one chain, and the per-provider caps on Ethereum already sum to 120%
   * of strategy assets (Compound 50% + GauntletPrime 40% + Smokehouse 30%, entry
   * uncapped), 150% once TS-420 adds Fluid. Enabling it stays a separate Timelock
   * decision (`setMaxChainExposure` through `05-governance-plan.ts`) and needs a
   * written target allocation first.
   */
  maxChainExposure: 0n,
};

const HUB_BY_PROFILE = {
  stand: {
    vaultName: 'Thesauros Cross-Chain USDC (stand)',
    vaultSymbol: 'tcUSDC-stand',
    seedAssets: USDC(1),
    strategySeedAssets: USDC(1),
    accountant: { ...COMMON_ACCOUNTANT, maxInFlightRatio: 60n * 10n ** 16n }, // 60%: a test moves half the stand across
    upBucket: { capacity: 5n * 10n ** 15n, refillPerSecond: (2n * 10n ** 17n) / 31_536_000n },
    downBucket: { capacity: DOWN_BUCKET_CAPACITY, refillPerSecond: 10n ** 15n / 86_400n },
    epoch: { minDuration: 3600n, maxDuration: 2n * 3600n, minTicks: 1n, maxClearingDelay: MAX_CLEARING_DELAY },
    limits: {
      minDeposit: USDC(1),
      maxEpochDeposits: USDC(500),
      minimumBuffer: USDC(0),
      minBufferRatio: 5n * 10n ** 16n, // 5%; applied to the existing stand through Timelock
      maxInstantWithdrawal: USDC(25),
      dailyInstantLimit: USDC(50),
      instantFee: INSTANT_FEE,
      instantMaxTickAge: MAX_TICK_AGE,
    },
    fees: { management: 0n, performance: 0n },
  },
  production: {
    vaultName: 'Thesauros Cross-Chain USDC',
    vaultSymbol: 'tcUSDC',
    seedAssets: USDC(1),
    strategySeedAssets: USDC(1),
    accountant: { ...COMMON_ACCOUNTANT, maxInFlightRatio: 25n * 10n ** 16n }, // 25%
    upBucket: { capacity: 5n * 10n ** 15n, refillPerSecond: (2n * 10n ** 17n) / 31_536_000n }, // 0.5%, 20% APR
    downBucket: { capacity: DOWN_BUCKET_CAPACITY, refillPerSecond: 10n ** 15n / 86_400n }, // 0.2%, 0.1%/day
    epoch: { minDuration: 4n * 3600n, maxDuration: 6n * 3600n, minTicks: 1n, maxClearingDelay: MAX_CLEARING_DELAY },
    limits: {
      minDeposit: USDC(10),
      maxEpochDeposits: USDC(5_000_000),
      minimumBuffer: USDC(10_000),
      minBufferRatio: 5n * 10n ** 16n, // 5% of bid NAV
      maxInstantWithdrawal: USDC(10_000),
      dailyInstantLimit: USDC(50_000),
      instantFee: INSTANT_FEE,
      instantMaxTickAge: MAX_TICK_AGE,
    },
    fees: { management: 0n, performance: 0n },
  },
};

export const HUB_PARAMS = HUB_BY_PROFILE[PROFILE];
for (const [name, p] of Object.entries(HUB_BY_PROFILE)) {
  if (p.upBucket.capacity > MAX_UP_CAPACITY || p.upBucket.refillPerSecond > MAX_UP_REFILL_PER_SECOND) {
    throw new Error(`${name}: the up bucket exceeds the TickAccountant ceiling, setBuckets would revert`);
  }
}

/** Governance and operational identities; must be set in the environment. */
export function identities() {
  const need = (key: string) => {
    const v = process.env[key];
    if (!v) throw new Error(`${key} is not set`);
    return v;
  };
  return {
    /** Safe multisig: ADMIN_ROLE, ProxyAdmin owner, Timelock owner, treasury. */
    safe: need('CROSSCHAIN_SAFE'),
    navUpdater: need('CROSSCHAIN_NAV_UPDATER'),
    executor: need('CROSSCHAIN_EXECUTOR'),
    guardian: need('CROSSCHAIN_GUARDIAN'),
    timelockDelay: BigInt(process.env.CROSSCHAIN_TIMELOCK_DELAY ?? '86400'),
    stand: PROFILE === 'stand',
  };
}

export function hubEntry(): [string, NetworkEntry] {
  const hubs = Object.entries(NETWORKS).filter(([, n]) => n.role === 'hub');
  if (hubs.length !== 1) throw new Error('registry must contain exactly one hub');
  return hubs[0];
}

/**
 * The strategy's providers in the order phase 1 initializes them: the entry
 * provider, the fresh Compound provider, the other reused providers, then the
 * fresh Fluid and Morpho V2 providers. Fresh providers are read from the chain's manifest; one
 * not deployed (yet) is absent.
 */
export function strategyProviders(entry: NetworkEntry, contracts: Record<string, string>): { label: string; address: string }[] {
  const [first, ...rest] = entry.strategy.reusedProviders;
  const fresh = (label: string, key: string) => (contracts[key] ? [{ label, address: contracts[key] }] : []);
  return [
    first,
    ...(entry.strategy.comet ? fresh('CompoundV3', 'CompoundV3Provider') : []),
    ...rest,
    ...(entry.strategy.fluidFToken ? fresh('Fluid', 'FluidProvider') : []),
    ...(entry.strategy.morphoV2Vault ? fresh('GauntletPrimeV2Morpho', 'GauntletPrimeV2MorphoProvider') : []),
  ];
}

/** The labels a cap may name: the reused providers and the fresh ones the entry asks for. */
export function providerLabels(entry: NetworkEntry): string[] {
  const labels = entry.strategy.reusedProviders.map((p) => p.label);
  if (entry.strategy.comet) labels.push('CompoundV3');
  if (entry.strategy.fluidFToken) labels.push('Fluid');
  if (entry.strategy.morphoV2Vault) labels.push('GauntletPrimeV2Morpho');
  return labels;
}

export function entryByChainId(chainId: bigint): [string, NetworkEntry] {
  const found = Object.entries(NETWORKS).find(([, n]) => n.chainId === chainId);
  if (!found) throw new Error(`chain ${chainId} is not in the cross-chain registry`);
  return found;
}

/**
 * Stable, human-derivable route id: keccak256("thesauros.route.v<version>:<src>-><dst>").
 * Version 1 is the id every route was created with; it must stay byte-identical.
 */
export function routeId(srcChainId: bigint, dstChainId: bigint, version = 1): string {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error(`invalid route version ${version}`);
  const { id } = require('ethers') as typeof import('ethers');
  return id(`thesauros.route.v${version}:${srcChainId}->${dstChainId}`);
}

/** The registry's current route version from `entry` to `dstChainId` (1 when not set). */
export function routeVersion(entry: NetworkEntry, dstChainId: bigint): number {
  return entry.routeVersions?.[dstChainId.toString()] ?? 1;
}

/** The id tools must use for the route from `entry` to `dstChainId`. */
export function currentRouteId(entry: NetworkEntry, dstChainId: bigint): string {
  return routeId(entry.chainId, dstChainId, routeVersion(entry, dstChainId));
}

/**
 * Whether two agents trust each other (peer + adapter remote). Only hub <-> spoke
 * pairs do: spokes never route to each other, and a spoke <-> spoke peer only widens
 * the origins a forged message can claim (audit CFG-9, removed with C-01).
 */
export function trustsPeer(a: NetworkEntry, b: NetworkEntry): boolean {
  return a.chainId !== b.chainId && (a.role === 'hub' || b.role === 'hub');
}
