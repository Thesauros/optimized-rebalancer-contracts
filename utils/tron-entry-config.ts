import path from 'path';
import {
  concat,
  decodeBase58,
  encodeBase58,
  getAddress,
  getBytes,
  hexlify,
  sha256,
  toBeHex,
} from 'ethers';

/**
 * Everything the TRON entry deployment decides without touching a network:
 * the external contracts it depends on, how its inputs are read and checked,
 * what the two constructors receive, where a stage is recorded, and what a
 * correctly deployed stage looks like. Nothing here opens a connection or
 * reads a key, so all of it is covered by `test/deploy/TronEntryConfig.test.ts`.
 *
 * The addresses below were read from the chains, not from documentation
 * (2026-12-04): each DLN contract on TRON reports the gate below as its
 * `deBridgeGate()`, the Base DLN contracts name the TRON ones as their TRON
 * counterparts, and the TRON ones name the Base ones back. The scripts in
 * `scripts/tron-entry` read all of it again before they send anything, and
 * `04-verify.ts` reads it again afterwards.
 */

export const BASE = Object.freeze({
  chainId: 8453,
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  gate: '0xc1656B63D9EEBa6d114f6bE19565177893e5bCBF',
  dlnSource: '0xeF4fB24aD0916217251F553c0596F8Edc630EB66',
  dlnDestination: '0xE7351Fd770A37282b91D153Ee690B63579D6dd7f',
});

export const TRON = Object.freeze({
  /** deBridge's own id for TRON. It is not TRON's chain id. */
  deBridgeChainId: 100000026,
  fullHost: 'https://api.trongrid.io',
  usdt: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  gate: 'TTGA4XQ419jodtFSMFiwYqfgG2uSLRBsnn',
  dlnSource: 'TX2Ut1reF59i2WPzsYVoMfA25EkUkavnd5',
  dlnDestination: 'TXCbCdoHjg28g36X5jnWTP88mRzx54RqXp',
});

/** DLN's value for a chain whose addresses are 20 bytes and whose orders are cancelled the EVM way. */
export const DLN_ENGINE_EVM = 1;

/** Bounds the contracts themselves enforce, repeated here to fail before a transaction does. */
export const LIMITS = Object.freeze({
  maxKeeperWindow: 7 * 24 * 3600,
  minStuckDepositDelay: 24 * 3600,
  maxStuckDepositDelay: 30 * 24 * 3600,
});

export type Env = Record<string, string | undefined>;

export interface BaseDeployParams {
  stage: string;
  vault: string;
  keeper: string;
  keeperWindow: number;
  stuckDepositDelay: number;
  referralCode: number;
}

export interface DepositLimits {
  minDeposit: bigint;
  depositCap: bigint;
}

export interface TronDeployParams {
  stage: string;
  keeper: string;
  shareName: string;
  shareSymbol: string;
  feeLimit: number;
  originEnergyLimit: number;
  userFeePercentage: number;
}

export interface ConstructorArg {
  name: string;
  type: string;
  value: string | number;
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function integer(env: Env, name: string, fallback: number | undefined, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) {
    if (fallback === undefined) throw new Error(`${name} is required`);
    return fallback;
  }
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got "${raw}"`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}, got ${raw}`);
  }
  return value;
}

function amount(env: Env, name: string): bigint {
  const raw = required(env, name);
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a whole number of the asset's smallest units, got "${raw}"`);
  }
  return BigInt(raw);
}

/** A 20-byte EVM address, checksummed. Rejects the zero address. */
export function evmAddress(name: string, value: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${name} must be a 20-byte hex address, got "${value}"`);
  // Lower-cased first: a mixed-case value with a wrong checksum is still an
  // address, and ethers would otherwise reject it with a less helpful message.
  const address = getAddress(value.toLowerCase());
  if (/^0x0{40}$/.test(address)) throw new Error(`${name} must not be the zero address`);
  return address;
}

export function sameAddress(a?: string, b?: string): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function doubleSha256(bytes: Uint8Array): Uint8Array {
  return getBytes(sha256(sha256(bytes)));
}

/**
 * The 20 bytes of a TRON address, as the EVM-form address deBridge and both
 * contracts use for it. Accepts base58 (`T...`), TRON hex (`41` + 40 digits)
 * and plain 20-byte hex. A base58 address with a wrong checksum is rejected.
 */
export function tronToHex20(value: string): string {
  const text = value.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) return getAddress(text.toLowerCase());
  if (/^41[0-9a-fA-F]{40}$/.test(text)) return getAddress(`0x${text.slice(2).toLowerCase()}`);
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) throw new Error(`Not a TRON address: "${value}"`);

  const raw = getBytes(toBeHex(decodeBase58(text), 25));
  const payload = raw.slice(0, 21);
  const checksum = doubleSha256(payload).slice(0, 4);
  if (payload[0] !== 0x41 || hexlify(checksum) !== hexlify(raw.slice(21))) {
    throw new Error(`TRON address fails its checksum: "${value}"`);
  }
  return getAddress(hexlify(payload.slice(1)));
}

/** The base58 form of a 20-byte address, as TRON wallets and explorers show it. */
export function hex20ToTron(value: string): string {
  const payload = getBytes(`0x41${getAddress(value.toLowerCase()).slice(2)}`);
  return encodeBase58(concat([payload, doubleSha256(payload).slice(0, 4)]));
}

/**
 * Whether a phase may send transactions. Every phase reads, checks and
 * simulates first and then stops; it signs and sends only when it is told to
 * with `TRON_ENTRY_BROADCAST=yes`. A key lying in `.env` is not an instruction.
 */
export function broadcastRequested(env: Env): boolean {
  const value = env.TRON_ENTRY_BROADCAST?.trim();
  if (!value) return false;
  if (value !== 'yes') throw new Error('TRON_ENTRY_BROADCAST must be "yes" to send transactions, or unset for a dry run');
  return true;
}

/**
 * The stage a deployment belongs to. It names the stage's record, so two
 * stages can never overwrite each other, and it has no default.
 */
export function stageName(env: Env): string {
  const stage = required(env, 'TRON_ENTRY_STAGE');
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(stage)) {
    throw new Error('TRON_ENTRY_STAGE must be lower-case letters, digits and dashes, starting with a letter');
  }
  return stage;
}

/*//////////////////////////////////////////////////////////////
                              BASE SIDE
//////////////////////////////////////////////////////////////*/

/** Inputs of the connector's constructor. The vault has no default on purpose. */
export function baseDeployParams(env: Env): BaseDeployParams {
  return {
    stage: stageName(env),
    vault: evmAddress('TRON_ENTRY_VAULT', required(env, 'TRON_ENTRY_VAULT')),
    keeper: evmAddress('TRON_ENTRY_BASE_KEEPER', required(env, 'TRON_ENTRY_BASE_KEEPER')),
    keeperWindow: integer(env, 'TRON_ENTRY_KEEPER_WINDOW', 3600, 0, LIMITS.maxKeeperWindow),
    stuckDepositDelay: integer(
      env,
      'TRON_ENTRY_STUCK_DEPOSIT_DELAY',
      7 * 24 * 3600,
      LIMITS.minStuckDepositDelay,
      LIMITS.maxStuckDepositDelay,
    ),
    referralCode: integer(env, 'DEBRIDGE_REFERRAL_CODE', 0, 0, 0xffffffff),
  };
}

/** Constructor arguments of `EvmTronConnector`, in the constructor's order. */
export function connectorConstructor(owner: string, params: BaseDeployParams): ConstructorArg[] {
  return [
    { name: 'owner_', type: 'address', value: evmAddress('owner', owner) },
    { name: 'vault_', type: 'address', value: params.vault },
    { name: 'peerAsset_', type: 'address', value: tronToHex20(TRON.usdt) },
    { name: 'gate_', type: 'address', value: BASE.gate },
    { name: 'dlnSource_', type: 'address', value: BASE.dlnSource },
    { name: 'dlnDestination_', type: 'address', value: BASE.dlnDestination },
    { name: 'peerChainId_', type: 'uint256', value: TRON.deBridgeChainId },
    { name: 'referralCode_', type: 'uint32', value: params.referralCode },
    { name: 'keeper_', type: 'address', value: params.keeper },
    { name: 'keeperWindow_', type: 'uint64', value: params.keeperWindow },
    { name: 'stuckDepositDelay_', type: 'uint64', value: params.stuckDepositDelay },
  ];
}

/**
 * The connector's deposit limits. Both are required: a stage opens with
 * limits somebody chose, never with defaults. A cap of zero keeps it closed.
 */
export function depositLimits(env: Env): DepositLimits {
  const minDeposit = amount(env, 'TRON_ENTRY_MIN_DEPOSIT');
  const depositCap = amount(env, 'TRON_ENTRY_DEPOSIT_CAP');
  if (minDeposit === 0n) throw new Error('TRON_ENTRY_MIN_DEPOSIT must be greater than zero');
  if (depositCap !== 0n && depositCap < minDeposit) {
    throw new Error('TRON_ENTRY_DEPOSIT_CAP is below TRON_ENTRY_MIN_DEPOSIT, so no deposit could pass');
  }
  return { minDeposit, depositCap };
}

/** The account a side is handed to once it is configured, if one is named. */
export function handoverOwner(env: Env, side: 'base' | 'tron'): string | undefined {
  const name = side === 'base' ? 'TRON_ENTRY_BASE_OWNER' : 'TRON_ENTRY_TRON_OWNER';
  const value = env[name]?.trim();
  if (!value) return undefined;
  return side === 'base' ? evmAddress(name, value) : tronToHex20(value);
}

export interface HubManifestLike {
  profile?: string;
  contracts?: Record<string, string>;
}

/**
 * Decides whether a stage may be built on `vault`, given the hub deployment
 * recorded in the repository. The entry is a stage of its own: it is refused
 * on the vault of a production hub. Returns what was established, for the log.
 */
export function assertStageVault(vault: string, hub: HubManifestLike | undefined): string {
  const recorded = hub?.contracts?.EpochVault;
  if (!recorded) return 'no hub deployment is recorded here, so the vault was only checked on the chain';
  if (!sameAddress(recorded, vault)) {
    return `the vault is not the recorded hub vault ${recorded}; it was only checked on the chain`;
  }
  if (hub?.profile !== 'stand') {
    throw new Error(
      `TRON_ENTRY_VAULT is the vault of the recorded "${hub?.profile ?? 'unknown'}" hub deployment. ` +
        'The TRON entry is a separate stage and is deployed on a stand vault only; ' +
        'taking it to a production vault is a change of its own.',
    );
  }
  return 'the vault is the recorded hub vault of the "stand" profile';
}

/*//////////////////////////////////////////////////////////////
                              TRON SIDE
//////////////////////////////////////////////////////////////*/

function label(env: Env, name: string, maxLength: number): string {
  const value = required(env, name);
  if (value.length > maxLength || !/^[\x20-\x7e]+$/.test(value)) {
    throw new Error(`${name} must be at most ${maxLength} printable ASCII characters`);
  }
  return value;
}

/** Inputs of the gateway's constructor and of the deployment transaction. */
export function tronDeployParams(env: Env): TronDeployParams {
  return {
    stage: stageName(env),
    keeper: tronToHex20(required(env, 'TRON_ENTRY_TRON_KEEPER')),
    shareName: label(env, 'TRON_ENTRY_SHARE_NAME', 64),
    shareSymbol: label(env, 'TRON_ENTRY_SHARE_SYMBOL', 11),
    feeLimit: integer(env, 'TRON_FEE_LIMIT', 1_000_000_000, 1, 15_000_000_000),
    originEnergyLimit: integer(env, 'TRON_ORIGIN_ENERGY_LIMIT', 10_000_000, 1, 10_000_000),
    userFeePercentage: integer(env, 'TRON_USER_FEE_PERCENTAGE', 100, 1, 100),
  };
}

/**
 * Constructor arguments of `TronGateway`, in the constructor's order, with
 * addresses in their 20-byte form. `owner` is the deployer: it binds the
 * connector and then hands the gateway over.
 */
export function gatewayConstructor(owner: string, params: TronDeployParams): ConstructorArg[] {
  return [
    { name: 'owner_', type: 'address', value: tronToHex20(owner) },
    { name: 'usdt_', type: 'address', value: tronToHex20(TRON.usdt) },
    { name: 'peerAsset_', type: 'address', value: BASE.usdc },
    { name: 'gate_', type: 'address', value: tronToHex20(TRON.gate) },
    { name: 'dlnSource_', type: 'address', value: tronToHex20(TRON.dlnSource) },
    { name: 'dlnDestination_', type: 'address', value: tronToHex20(TRON.dlnDestination) },
    { name: 'peerChainId_', type: 'uint256', value: BASE.chainId },
    { name: 'keeper_', type: 'address', value: params.keeper },
    { name: 'shareName_', type: 'string', value: params.shareName },
    { name: 'shareSymbol_', type: 'string', value: params.shareSymbol },
  ];
}

/** A TRON private key, checked for shape and for the obvious placeholders. Never logged. */
export function tronPrivateKey(env: Env): string {
  const key = required(env, 'TRON_DEPLOYER_PRIVATE_KEY').replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(key) || /^([0-9a-fA-F])\1{63}$/.test(key)) {
    throw new Error('TRON_DEPLOYER_PRIVATE_KEY is not a private key, or is a placeholder');
  }
  return key;
}

/**
 * What a deployment may cost at most, in sun, against the fee limit it is
 * sent with. Fails when the limit would not cover the simulated energy with
 * a fifth to spare, which is how a deployment burns its fee and still fails.
 */
export function requireFeeLimit(energy: number, sunPerEnergy: number, feeLimit: number): number {
  const cost = Math.ceil(energy * 1.2) * sunPerEnergy;
  if (cost > feeLimit) {
    throw new Error(
      `TRON_FEE_LIMIT of ${feeLimit} sun does not cover the simulated ${energy} energy ` +
        `at ${sunPerEnergy} sun with a 20% margin (${cost} sun)`,
    );
  }
  return cost;
}

/*//////////////////////////////////////////////////////////////
                            STAGE RECORD
//////////////////////////////////////////////////////////////*/

export interface StageManifest {
  stage: string;
  /** A gateway deployment that was sent and not yet seen in a block. */
  tronPending?: {
    deployer: string;
    deployTx: string;
    gatewayHex: string;
    sentAt: number;
  };
  tron?: {
    deployer: string;
    gateway: string;
    gatewayHex: string;
    shareToken: string;
    shareTokenHex: string;
    deployTx: string;
    /** keccak256 of the gateway's runtime code as compiled. */
    runtimeCodeHash: string;
    pairTx?: string;
  };
  base?: {
    network: string;
    deployer: string;
    connector: string;
    vault: string;
    deployTx: string;
    startBlock: number;
    /** keccak256 of the connector's code as deployed. */
    codehash: string;
    constructorArgs: (string | number)[];
  };
}

/** Root of the deployment records; `CROSSCHAIN_MANIFEST_DIR` redirects a rehearsal. */
export function manifestRoot(env: Env, repoRoot: string): string {
  return env.CROSSCHAIN_MANIFEST_DIR?.trim() || path.join(repoRoot, 'deployments');
}

export function stageManifestPath(root: string, stage: string): string {
  return path.join(root, 'tron-entry', `${stage}.json`);
}

export function hubManifestPath(root: string): string {
  return path.join(root, 'base', 'crosschain.json');
}

/*//////////////////////////////////////////////////////////////
                             VERIFICATION
//////////////////////////////////////////////////////////////*/

/** What `04-verify.ts` reads from Base. Addresses in hex, numbers as strings. */
export interface BaseObservation {
  chainId: number;
  connector: {
    address: string;
    hasCode: boolean;
    owner: string;
    pendingOwner: string;
    vault: string;
    asset: string;
    peerAsset: string;
    gate: string;
    dlnSource: string;
    dlnDestination: string;
    peerChainId: string;
    peer: string;
    keeper: string;
    keeperWindow: string;
    stuckDepositDelay: string;
    minDepositAssets: string;
    depositCap: string;
    paused: boolean;
    messageFee: string;
    orderFee: string;
  };
  vault: { asset: string; decimals: number };
  deBridge: {
    gateSupportsTron: boolean;
    sourceEngine: number;
    destinationEngine: number;
    /** What Base's DLN contracts name as their TRON counterparts. */
    tronDlnSource: string;
    tronDlnDestination: string;
    adapterHasCode: boolean;
    executorHasCode: boolean;
  };
}

/** What `04-verify.ts` reads from TRON. Addresses in their 20-byte hex form. */
export interface TronObservation {
  gateway: {
    address: string;
    hasCode: boolean;
    owner: string;
    pendingOwner: string;
    usdt: string;
    peerAsset: string;
    gate: string;
    dlnSource: string;
    dlnDestination: string;
    peerChainId: string;
    peer: string;
    keeper: string;
    shareToken: string;
    depositHookGas: string;
    minRedeemShares: string;
    messageFee: string;
    orderFee: string;
  };
  shareToken: { gateway: string; decimals: number; name: string; symbol: string; totalSupply: string };
  usdtDecimals: number;
  deBridge: {
    gateSupportsBase: boolean;
    sourceGate: string;
    destinationGate: string;
    sourceEngine: number;
    destinationEngine: number;
    /** What TRON's DLN contracts name as their Base counterparts. */
    baseDlnSource: string;
    baseDlnDestination: string;
  };
}

export interface Check {
  label: string;
  ok: boolean;
  detail?: string;
  /** A reading reported for the reader to judge; it cannot fail. */
  fact?: boolean;
}

const ZERO = '0x0000000000000000000000000000000000000000';

function equal(label: string, actual: string | number | boolean, expected: string | number | boolean): Check {
  const ok = String(actual).toLowerCase() === String(expected).toLowerCase();
  return { label, ok, detail: ok ? String(actual) : `${actual}, expected ${expected}` };
}

function fact(label: string, value: string | number | boolean): Check {
  return { label, ok: true, detail: String(value), fact: true };
}

/** deBridge on Base and the vault: what must hold before a connector is deployed, and after. */
export function checkBaseEnvironment(d: BaseObservation['deBridge'], vault: BaseObservation['vault']): Check[] {
  return [
    equal('vault asset is Base USDC', vault.asset, BASE.usdc),
    equal('vault shares have 6 decimals', vault.decimals, 6),
    equal('Base gate sends to TRON', d.gateSupportsTron, true),
    equal('Base DlnSource treats TRON as an EVM-engine chain', d.sourceEngine, DLN_ENGINE_EVM),
    equal('Base DlnDestination treats TRON as an EVM-engine chain', d.destinationEngine, DLN_ENGINE_EVM),
    equal('Base names the TRON DlnSource in use', d.tronDlnSource, tronToHex20(TRON.dlnSource)),
    equal('Base names the TRON DlnDestination in use', d.tronDlnDestination, tronToHex20(TRON.dlnDestination)),
    equal('Base external call adapter has code', d.adapterHasCode, true),
    equal('Base external call executor has code', d.executorHasCode, true),
  ];
}

/** deBridge on TRON and USDT: what must hold before a gateway is deployed, and after. */
export function checkTronEnvironment(t: TronObservation['deBridge'], usdtDecimals: number): Check[] {
  return [
    equal('TRON USDT has 6 decimals', usdtDecimals, 6),
    equal('TRON gate sends to Base', t.gateSupportsBase, true),
    equal('TRON DlnSource treats Base as an EVM-engine chain', t.sourceEngine, DLN_ENGINE_EVM),
    equal('TRON DlnDestination treats Base as an EVM-engine chain', t.destinationEngine, DLN_ENGINE_EVM),
    equal('TRON names the Base DlnSource in use', t.baseDlnSource, BASE.dlnSource),
    equal('TRON names the Base DlnDestination in use', t.baseDlnDestination, BASE.dlnDestination),
    equal('TRON DlnSource uses the gate in use', t.sourceGate, tronToHex20(TRON.gate)),
    equal('TRON DlnDestination uses the gate in use', t.destinationGate, tronToHex20(TRON.gate)),
  ];
}

/** Throws with every failed check listed, so a script stops before it sends anything. */
export function requireAll(what: string, checks: Check[]): void {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) return;
  throw new Error(`${what}:\n${failed.map((c) => `  - ${c.label}: ${c.detail ?? 'failed'}`).join('\n')}`);
}

/**
 * Compares a deployed stage with what the design requires of it. Every check
 * that can fail is about structure: who is bound to whom, on which chain,
 * over which deBridge contracts and which tokens. Settings an owner may
 * change (keeper, limits, hook gas) are reported, not judged.
 */
export function verifyStage(manifest: StageManifest, base: BaseObservation, tron: TronObservation): Check[] {
  const c = base.connector;
  const g = tron.gateway;
  const checks: Check[] = [];

  // Base: the connector and what it stands on.
  checks.push(equal('Base chain id', base.chainId, BASE.chainId));
  checks.push(equal('connector has code', c.hasCode, true));
  if (manifest.base) checks.push(equal('connector is the recorded one', c.address, manifest.base.connector));
  if (manifest.base) checks.push(equal('connector vault is the recorded one', c.vault, manifest.base.vault));
  checks.push(equal('connector asset is the vault asset', c.asset, base.vault.asset));
  checks.push(equal('connector pays out in TRON USDT', c.peerAsset, tronToHex20(TRON.usdt)));
  checks.push(equal('connector gate', c.gate, BASE.gate));
  checks.push(equal('connector DlnSource', c.dlnSource, BASE.dlnSource));
  checks.push(equal('connector DlnDestination', c.dlnDestination, BASE.dlnDestination));
  checks.push(equal('connector peer chain is TRON', c.peerChainId, TRON.deBridgeChainId));
  checks.push(equal('connector is bound to the gateway', c.peer, g.address));
  checks.push(...checkBaseEnvironment(base.deBridge, base.vault));

  // TRON: the gateway and its mirror.
  checks.push(equal('gateway has code', g.hasCode, true));
  if (manifest.tron) checks.push(equal('gateway is the recorded one', g.address, manifest.tron.gatewayHex));
  checks.push(equal('gateway takes TRON USDT', g.usdt, tronToHex20(TRON.usdt)));
  checks.push(equal('gateway orders ask for Base USDC', g.peerAsset, BASE.usdc));
  checks.push(equal('gateway gate', g.gate, tronToHex20(TRON.gate)));
  checks.push(equal('gateway DlnSource', g.dlnSource, tronToHex20(TRON.dlnSource)));
  checks.push(equal('gateway DlnDestination', g.dlnDestination, tronToHex20(TRON.dlnDestination)));
  checks.push(equal('gateway peer chain is Base', g.peerChainId, BASE.chainId));
  checks.push(equal('gateway is bound to the connector', g.peer, c.address));
  checks.push(equal('mirror token is minted by the gateway', tron.shareToken.gateway, g.address));
  checks.push(equal('mirror token has the vault share decimals', tron.shareToken.decimals, base.vault.decimals));
  checks.push(...checkTronEnvironment(tron.deBridge, tron.usdtDecimals));

  // Reported, not judged.
  checks.push(fact('connector owner', c.owner));
  if (!sameAddress(c.pendingOwner, ZERO)) checks.push(fact('connector owner still to accept', c.pendingOwner));
  checks.push(fact('connector keeper', c.keeper));
  checks.push(fact('keeper window, seconds', c.keeperWindow));
  checks.push(fact('stuck deposit delay, seconds', c.stuckDepositDelay));
  checks.push(fact('minimum deposit, asset units', c.minDepositAssets));
  checks.push(fact('deposit cap, asset units', c.depositCap === '0' ? '0 (closed)' : c.depositCap));
  checks.push(fact('deposits paused', c.paused));
  checks.push(fact('Base message fee / order fee, wei', `${c.messageFee} / ${c.orderFee}`));
  checks.push(fact('gateway owner', hex20ToTron(g.owner)));
  if (!sameAddress(g.pendingOwner, ZERO)) checks.push(fact('gateway owner still to accept', hex20ToTron(g.pendingOwner)));
  checks.push(fact('gateway keeper', hex20ToTron(g.keeper)));
  checks.push(fact('deposit hook gas', g.depositHookGas));
  checks.push(fact('minimum redemption, shares', g.minRedeemShares));
  checks.push(fact('TRON message fee / order fee, sun', `${g.messageFee} / ${g.orderFee}`));
  checks.push(fact('mirror token', `${tron.shareToken.name} (${tron.shareToken.symbol}), supply ${tron.shareToken.totalSupply}`));
  return checks;
}
