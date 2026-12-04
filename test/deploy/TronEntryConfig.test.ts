import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  BASE,
  BaseObservation,
  Env,
  StageManifest,
  TRON,
  TronObservation,
  assertStageVault,
  baseDeployParams,
  broadcastRequested,
  checkBaseEnvironment,
  checkTronEnvironment,
  connectorConstructor,
  depositLimits,
  evmAddress,
  gatewayConstructor,
  handoverOwner,
  hex20ToTron,
  hubManifestPath,
  manifestRoot,
  requireAll,
  requireFeeLimit,
  stageManifestPath,
  stageName,
  tronDeployParams,
  tronPrivateKey,
  tronToHex20,
  verifyStage,
} from '../../utils/tron-entry-config';
import { printable } from '../../scripts/tron-entry/record';
import { CODEC_VERSION, TYPE_PAYOUT_UPDATE } from '../../scripts/tron-entry/rehearsal/base-flow';

const ROOT = path.resolve(__dirname, '..', '..');
const VAULT = '0x1111111111111111111111111111111111111111';
const KEEPER = '0x2222222222222222222222222222222222222222';
const CONNECTOR = '0x3333333333333333333333333333333333333333';
const GATEWAY = '0x4444444444444444444444444444444444444444';
const MIRROR = '0x5555555555555555555555555555555555555555';
const OWNER = '0x6666666666666666666666666666666666666666';
const ZERO = '0x0000000000000000000000000000000000000000';

// The 20-byte forms below are what the chains themselves report: Base's DLN
// contracts name these as their TRON counterparts (fork test, block 55,863,000)
// and TRON's DLN contracts report this gate (read on 2026-12-04).
const KNOWN: Record<string, string> = {
  [TRON.usdt]: '0xa614f803B6FD780986A42c78Ec9c7f77e6DeD13C',
  [TRON.gate]: '0xbdaec15a41b2204890d9f493935ba868d6be05e0',
  [TRON.dlnSource]: '0xe6f924e3c42350684af70f798c3ca2533a4c5bd0',
  [TRON.dlnDestination]: '0xe8e2948b1e24e05c017aca0dce44630595c464eb',
};

const baseEnv = (extra: Env = {}): Env => ({
  TRON_ENTRY_STAGE: 'stand',
  TRON_ENTRY_VAULT: VAULT,
  TRON_ENTRY_BASE_KEEPER: KEEPER,
  ...extra,
});

const tronEnv = (extra: Env = {}): Env => ({
  TRON_ENTRY_STAGE: 'stand',
  TRON_ENTRY_TRON_KEEPER: TRON.usdt,
  TRON_ENTRY_SHARE_NAME: 'Thesauros Cross-Chain USDC (stand)',
  TRON_ENTRY_SHARE_SYMBOL: 'tcUSDC-st',
  ...extra,
});

/** The parameters of a contract's constructor, read from its source. */
function constructorOf(contract: string): { type: string; name: string }[] {
  const source = fs.readFileSync(path.join(ROOT, 'contracts', 'connectors', `${contract}.sol`), 'utf8');
  const list = /\n    constructor\(([^)]*)\)/.exec(source);
  assert.ok(list, `${contract} has no constructor`);
  return list[1]
    .split(',')
    .map((parameter) => parameter.trim().split(/\s+/))
    .map((words) => ({ type: words[0], name: words[words.length - 1] }));
}

test('TRON addresses convert to the 20-byte forms the chains report, and back', () => {
  for (const [tron, hex] of Object.entries(KNOWN)) {
    assert.equal(tronToHex20(tron).toLowerCase(), hex.toLowerCase());
    assert.equal(hex20ToTron(hex), tron);
    assert.equal(tronToHex20(`41${hex.slice(2)}`).toLowerCase(), hex.toLowerCase());
    assert.equal(tronToHex20(hex.toLowerCase()).toLowerCase(), hex.toLowerCase());
  }
});

test('a mistyped TRON address is refused instead of converted', () => {
  const wrongLast = `${TRON.usdt.slice(0, -1)}${TRON.usdt.endsWith('t') ? 'u' : 't'}`;
  assert.throws(() => tronToHex20(wrongLast), /checksum/);
  assert.throws(() => tronToHex20(TRON.usdt.slice(0, -1)), /Not a TRON address/);
  assert.throws(() => tronToHex20('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj0O'), /Not a TRON address/);
  assert.throws(() => tronToHex20(''), /Not a TRON address/);
  assert.throws(() => tronToHex20('0x1234'), /Not a TRON address/);
});

test('a stage has a name, and the name is safe to use as a file name', () => {
  assert.equal(stageName({ TRON_ENTRY_STAGE: 'stand-2' }), 'stand-2');
  assert.throws(() => stageName({}), /TRON_ENTRY_STAGE is required/);
  for (const bad of ['Stand', '2stand', 'stand/../x', 'stand one', '-stand', 'a'.repeat(32)]) {
    assert.throws(() => stageName({ TRON_ENTRY_STAGE: bad }), /TRON_ENTRY_STAGE must be/);
  }
});

test('the vault and the keeper are named explicitly: nothing defaults to a deployed address', () => {
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_VAULT: undefined })), /TRON_ENTRY_VAULT is required/);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_VAULT: ZERO })), /must not be the zero address/);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_VAULT: '0x1234' })), /20-byte hex address/);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_BASE_KEEPER: '' })), /TRON_ENTRY_BASE_KEEPER is required/);
  const params = baseDeployParams(baseEnv());
  assert.equal(params.vault, VAULT);
  assert.equal(params.keeperWindow, 3600);
  assert.equal(params.stuckDepositDelay, 7 * 24 * 3600);
  assert.equal(params.referralCode, 0);
});

test('timings outside what the connector accepts fail before a transaction does', () => {
  const day = 24 * 3600;
  assert.equal(baseDeployParams(baseEnv({ TRON_ENTRY_KEEPER_WINDOW: '0' })).keeperWindow, 0);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_KEEPER_WINDOW: String(7 * day + 1) })), /between 0 and/);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_STUCK_DEPOSIT_DELAY: String(day - 1) })), /between/);
  assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_STUCK_DEPOSIT_DELAY: String(30 * day + 1) })), /between/);
  for (const bad of ['1h', '3600.5', '-1', '1e3', ' ']) {
    if (bad.trim() === '') continue;
    assert.throws(() => baseDeployParams(baseEnv({ TRON_ENTRY_KEEPER_WINDOW: bad })), /whole number/);
  }
});

test('connector arguments are in the order of the constructor in the source', () => {
  const args = connectorConstructor(OWNER, baseDeployParams(baseEnv()));
  assert.deepEqual(
    args.map((a) => ({ type: a.type, name: a.name })),
    constructorOf('EvmTronConnector'),
  );
  const value = Object.fromEntries(args.map((a) => [a.name, a.value]));
  assert.equal(value.owner_, OWNER);
  assert.equal(value.vault_, VAULT);
  assert.equal(String(value.peerAsset_).toLowerCase(), KNOWN[TRON.usdt].toLowerCase());
  assert.equal(value.gate_, BASE.gate);
  assert.equal(value.dlnSource_, BASE.dlnSource);
  assert.equal(value.dlnDestination_, BASE.dlnDestination);
  assert.equal(value.peerChainId_, 100000026);
  assert.equal(value.keeper_, KEEPER);
});

test('gateway arguments are in the order of the constructor in the source', () => {
  const args = gatewayConstructor(TRON.gate, tronDeployParams(tronEnv()));
  assert.deepEqual(
    args.map((a) => ({ type: a.type, name: a.name })),
    constructorOf('TronGateway'),
  );
  const value = Object.fromEntries(args.map((a) => [a.name, a.value]));
  assert.equal(String(value.owner_).toLowerCase(), KNOWN[TRON.gate]);
  assert.equal(String(value.usdt_).toLowerCase(), KNOWN[TRON.usdt].toLowerCase());
  assert.equal(value.peerAsset_, BASE.usdc);
  assert.equal(String(value.gate_).toLowerCase(), KNOWN[TRON.gate]);
  assert.equal(String(value.dlnSource_).toLowerCase(), KNOWN[TRON.dlnSource]);
  assert.equal(String(value.dlnDestination_).toLowerCase(), KNOWN[TRON.dlnDestination]);
  assert.equal(value.peerChainId_, 8453);
  assert.equal(value.shareSymbol_, 'tcUSDC-st');
});

test('each side is paired with the other chain and never with itself', () => {
  const connector = Object.fromEntries(connectorConstructor(OWNER, baseDeployParams(baseEnv())).map((a) => [a.name, a.value]));
  const gateway = Object.fromEntries(gatewayConstructor(TRON.gate, tronDeployParams(tronEnv())).map((a) => [a.name, a.value]));
  assert.equal(connector.peerChainId_, TRON.deBridgeChainId);
  assert.equal(gateway.peerChainId_, BASE.chainId);
  assert.notEqual(connector.gate_, gateway.gate_);
  assert.notEqual(connector.dlnSource_, gateway.dlnSource_);
  // What one side pays out in is what the other side takes in.
  assert.equal(String(connector.peerAsset_).toLowerCase(), String(gateway.usdt_).toLowerCase());
  assert.equal(gateway.peerAsset_, BASE.usdc);
});

test('a stage opens with limits somebody chose', () => {
  assert.throws(() => depositLimits({}), /TRON_ENTRY_MIN_DEPOSIT is required/);
  assert.throws(() => depositLimits({ TRON_ENTRY_MIN_DEPOSIT: '5000000' }), /TRON_ENTRY_DEPOSIT_CAP is required/);
  assert.throws(() => depositLimits({ TRON_ENTRY_MIN_DEPOSIT: '0', TRON_ENTRY_DEPOSIT_CAP: '1' }), /greater than zero/);
  assert.throws(
    () => depositLimits({ TRON_ENTRY_MIN_DEPOSIT: '5000000', TRON_ENTRY_DEPOSIT_CAP: '4999999' }),
    /no deposit could pass/,
  );
  for (const bad of ['5.5', '5e6', '5 000 000', '0x10', '-1']) {
    assert.throws(() => depositLimits({ TRON_ENTRY_MIN_DEPOSIT: bad, TRON_ENTRY_DEPOSIT_CAP: '1' }), /whole number/);
  }
  assert.deepEqual(depositLimits({ TRON_ENTRY_MIN_DEPOSIT: '5000000', TRON_ENTRY_DEPOSIT_CAP: '1000000000' }), {
    minDeposit: 5_000_000n,
    depositCap: 1_000_000_000n,
  });
  // A cap of zero is the closed state the connector starts in.
  assert.equal(depositLimits({ TRON_ENTRY_MIN_DEPOSIT: '5000000', TRON_ENTRY_DEPOSIT_CAP: '0' }).depositCap, 0n);
});

test('the entry is refused on the vault of a production hub', () => {
  const stand = { profile: 'stand', contracts: { EpochVault: VAULT } };
  assert.match(assertStageVault(VAULT, stand), /"stand" profile/);
  assert.match(assertStageVault(VAULT.toUpperCase().replace('0X', '0x'), stand), /"stand" profile/);
  assert.throws(() => assertStageVault(VAULT, { profile: 'production', contracts: { EpochVault: VAULT } }), /separate stage/);
  assert.throws(() => assertStageVault(VAULT, { contracts: { EpochVault: VAULT } }), /"unknown" hub deployment/);
  // A vault the repository has no record of can only be checked on the chain, and the log says so.
  assert.match(assertStageVault(VAULT, undefined), /only checked on the chain/);
  assert.match(assertStageVault(VAULT, { profile: 'production', contracts: { EpochVault: KEEPER } }), /not the recorded hub vault/);
});

test('handover targets are read per side and checked as addresses of that side', () => {
  assert.equal(handoverOwner({}, 'base'), undefined);
  assert.equal(handoverOwner({ TRON_ENTRY_BASE_OWNER: OWNER }, 'base'), OWNER);
  assert.throws(() => handoverOwner({ TRON_ENTRY_BASE_OWNER: TRON.usdt }, 'base'), /20-byte hex address/);
  assert.equal(handoverOwner({ TRON_ENTRY_TRON_OWNER: TRON.gate }, 'tron')?.toLowerCase(), KNOWN[TRON.gate]);
  assert.throws(() => handoverOwner({ TRON_ENTRY_TRON_OWNER: 'nobody' }, 'tron'), /Not a TRON address/);
});

test('gateway deployment inputs are bounded', () => {
  const params = tronDeployParams(tronEnv());
  assert.equal(params.keeper.toLowerCase(), KNOWN[TRON.usdt].toLowerCase());
  assert.equal(params.feeLimit, 1_000_000_000);
  assert.equal(params.userFeePercentage, 100);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_ENTRY_TRON_KEEPER: '' })), /TRON_ENTRY_TRON_KEEPER is required/);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_ENTRY_SHARE_NAME: '' })), /TRON_ENTRY_SHARE_NAME is required/);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_ENTRY_SHARE_SYMBOL: 'x'.repeat(12) })), /at most 11/);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_ENTRY_SHARE_NAME: 'T\u00e9st' })), /printable ASCII/);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_FEE_LIMIT: '15000000001' })), /between 1 and 15000000000/);
  assert.throws(() => tronDeployParams(tronEnv({ TRON_USER_FEE_PERCENTAGE: '0' })), /between 1 and 100/);
});

test('a placeholder is not a key, and a key never appears in an error', () => {
  const key = 'a1'.repeat(32);
  assert.equal(tronPrivateKey({ TRON_DEPLOYER_PRIVATE_KEY: `0x${key}` }), key);
  assert.throws(() => tronPrivateKey({}), /TRON_DEPLOYER_PRIVATE_KEY is required/);
  for (const bad of ['a'.repeat(64), `0x${'0'.repeat(64)}`, key.slice(2), `${key}ff`, 'not-a-key']) {
    assert.throws(
      () => tronPrivateKey({ TRON_DEPLOYER_PRIVATE_KEY: bad }),
      (error: Error) => /not a private key/.test(error.message) && !error.message.includes(bad),
    );
  }
});

test('a fee limit that would not cover the simulated deployment is refused', () => {
  // The gateway deployment simulated on TRON mainnet on 2026-12-04: 2,998,530 energy at 100 sun.
  assert.equal(requireFeeLimit(2_998_530, 100, 1_000_000_000), 359_823_600);
  assert.throws(() => requireFeeLimit(2_998_530, 100, 300_000_000), /does not cover/);
  assert.throws(() => requireFeeLimit(2_998_530, 420, 1_000_000_000), /does not cover/);
});

test('stages are recorded apart, and a rehearsal can be recorded elsewhere', () => {
  const root = manifestRoot({}, '/repo');
  assert.equal(root, path.join('/repo', 'deployments'));
  assert.equal(manifestRoot({ CROSSCHAIN_MANIFEST_DIR: '/tmp/rehearsal' }, '/repo'), '/tmp/rehearsal');
  assert.equal(stageManifestPath(root, 'stand'), path.join('/repo', 'deployments', 'tron-entry', 'stand.json'));
  assert.notEqual(stageManifestPath(root, 'stand'), stageManifestPath(root, 'stand-2'));
  assert.equal(hubManifestPath(root), path.join('/repo', 'deployments', 'base', 'crosschain.json'));
});

/*//////////////////////////////////////////////////////////////
                             VERIFICATION
//////////////////////////////////////////////////////////////*/

const manifest = (): StageManifest => ({
  stage: 'stand',
  tron: {
    deployer: TRON.gate,
    gateway: hex20ToTron(GATEWAY),
    gatewayHex: GATEWAY,
    shareToken: hex20ToTron(MIRROR),
    shareTokenHex: MIRROR,
    deployTx: 'aa',
    runtimeCodeHash: '0x01',
  },
  base: {
    network: 'base',
    deployer: OWNER,
    connector: CONNECTOR,
    vault: VAULT,
    deployTx: '0xbb',
    startBlock: 1,
    codehash: '0x02',
    constructorArgs: [],
  },
});

const goodBase = (): BaseObservation => ({
  chainId: 8453,
  connector: {
    address: CONNECTOR,
    hasCode: true,
    owner: OWNER,
    pendingOwner: ZERO,
    vault: VAULT,
    asset: BASE.usdc,
    peerAsset: KNOWN[TRON.usdt],
    gate: BASE.gate,
    dlnSource: BASE.dlnSource,
    dlnDestination: BASE.dlnDestination,
    peerChainId: '100000026',
    peer: GATEWAY,
    keeper: KEEPER,
    keeperWindow: '3600',
    stuckDepositDelay: '604800',
    minDepositAssets: '5000000',
    depositCap: '1000000000',
    paused: false,
    messageFee: '1000000000000000',
    orderFee: '1000000000000000',
  },
  vault: { asset: BASE.usdc, decimals: 6 },
  deBridge: {
    gateSupportsTron: true,
    sourceEngine: 1,
    destinationEngine: 1,
    tronDlnSource: KNOWN[TRON.dlnSource],
    tronDlnDestination: KNOWN[TRON.dlnDestination],
    adapterHasCode: true,
    executorHasCode: true,
  },
});

const goodTron = (): TronObservation => ({
  gateway: {
    address: GATEWAY,
    hasCode: true,
    owner: OWNER,
    pendingOwner: ZERO,
    usdt: KNOWN[TRON.usdt],
    peerAsset: BASE.usdc,
    gate: KNOWN[TRON.gate],
    dlnSource: KNOWN[TRON.dlnSource],
    dlnDestination: KNOWN[TRON.dlnDestination],
    peerChainId: '8453',
    peer: CONNECTOR,
    keeper: KEEPER,
    shareToken: MIRROR,
    depositHookGas: '1000000',
    minRedeemShares: '1000000',
    messageFee: '4000000',
    orderFee: '4000000',
  },
  shareToken: { gateway: GATEWAY, decimals: 6, name: 'Mirror', symbol: 'M', totalSupply: '0' },
  usdtDecimals: 6,
  deBridge: {
    gateSupportsBase: true,
    sourceGate: KNOWN[TRON.gate],
    destinationGate: KNOWN[TRON.gate],
    sourceEngine: 1,
    destinationEngine: 1,
    baseDlnSource: BASE.dlnSource,
    baseDlnDestination: BASE.dlnDestination,
  },
});

const failures = (base: BaseObservation, tron: TronObservation, record: StageManifest = manifest()) =>
  verifyStage(record, base, tron)
    .filter((check) => !check.ok)
    .map((check) => check.label);

test('a stage deployed as designed passes every check', () => {
  const checks = verifyStage(manifest(), goodBase(), goodTron());
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  assert.ok(checks.filter((c) => !c.fact).length >= 30);
  // Addresses are compared whatever their letter case.
  const upper = goodBase();
  upper.connector.peer = GATEWAY.toUpperCase().replace('0X', '0x');
  assert.deepEqual(failures(upper, goodTron()), []);
});

const baseFaults: [string, (b: BaseObservation) => void, string[]][] = [
  ['another chain', (b) => (b.chainId = 1), ['Base chain id']],
  ['no connector code', (b) => (b.connector.hasCode = false), ['connector has code']],
  ['another connector than recorded', (b) => (b.connector.address = OWNER), ['connector is the recorded one', 'gateway is bound to the connector']],
  ['another vault than recorded', (b) => (b.connector.vault = OWNER), ['connector vault is the recorded one']],
  ['vault over another asset', (b) => (b.vault.asset = OWNER), ['connector asset is the vault asset', 'vault asset is Base USDC']],
  ['vault shares with other decimals', (b) => (b.vault.decimals = 18), ['vault shares have 6 decimals', 'mirror token has the vault share decimals']],
  ['payout in another token', (b) => (b.connector.peerAsset = OWNER), ['connector pays out in TRON USDT']],
  ['another gate', (b) => (b.connector.gate = OWNER), ['connector gate']],
  ['another DlnSource', (b) => (b.connector.dlnSource = OWNER), ['connector DlnSource']],
  ['another DlnDestination', (b) => (b.connector.dlnDestination = OWNER), ['connector DlnDestination']],
  ['another peer chain', (b) => (b.connector.peerChainId = '1'), ['connector peer chain is TRON']],
  ['connector not bound', (b) => (b.connector.peer = ZERO), ['connector is bound to the gateway']],
  ['connector bound elsewhere', (b) => (b.connector.peer = OWNER), ['connector is bound to the gateway']],
  ['gate does not send to TRON', (b) => (b.deBridge.gateSupportsTron = false), ['Base gate sends to TRON']],
  ['TRON not an EVM-engine chain for DlnSource', (b) => (b.deBridge.sourceEngine = 2), ['Base DlnSource treats TRON as an EVM-engine chain']],
  ['TRON not an EVM-engine chain for DlnDestination', (b) => (b.deBridge.destinationEngine = 0), ['Base DlnDestination treats TRON as an EVM-engine chain']],
  ['Base names another TRON DlnSource', (b) => (b.deBridge.tronDlnSource = OWNER), ['Base names the TRON DlnSource in use']],
  ['Base names another TRON DlnDestination', (b) => (b.deBridge.tronDlnDestination = '0x'), ['Base names the TRON DlnDestination in use']],
  ['no adapter', (b) => (b.deBridge.adapterHasCode = false), ['Base external call adapter has code']],
  ['no executor', (b) => (b.deBridge.executorHasCode = false), ['Base external call executor has code']],
];

for (const [name, fault, expected] of baseFaults) {
  test(`verification catches on Base: ${name}`, () => {
    const base = goodBase();
    fault(base);
    assert.deepEqual(failures(base, goodTron()).sort(), [...expected].sort());
  });
}

const tronFaults: [string, (t: TronObservation) => void, string[]][] = [
  ['no gateway code', (t) => (t.gateway.hasCode = false), ['gateway has code']],
  ['another gateway than recorded', (t) => (t.gateway.address = OWNER), ['gateway is the recorded one', 'connector is bound to the gateway', 'mirror token is minted by the gateway']],
  ['gateway over another token', (t) => (t.gateway.usdt = OWNER), ['gateway takes TRON USDT']],
  ['USDT with other decimals', (t) => (t.usdtDecimals = 18), ['TRON USDT has 6 decimals']],
  ['orders for another asset', (t) => (t.gateway.peerAsset = OWNER), ['gateway orders ask for Base USDC']],
  ['another gate', (t) => (t.gateway.gate = OWNER), ['gateway gate']],
  ['another DlnSource', (t) => (t.gateway.dlnSource = OWNER), ['gateway DlnSource']],
  ['another DlnDestination', (t) => (t.gateway.dlnDestination = OWNER), ['gateway DlnDestination']],
  ['another peer chain', (t) => (t.gateway.peerChainId = '1'), ['gateway peer chain is Base']],
  ['gateway not bound', (t) => (t.gateway.peer = ZERO), ['gateway is bound to the connector']],
  ['gateway bound elsewhere', (t) => (t.gateway.peer = OWNER), ['gateway is bound to the connector']],
  ['mirror minted by somebody else', (t) => (t.shareToken.gateway = OWNER), ['mirror token is minted by the gateway']],
  ['mirror with other decimals', (t) => (t.shareToken.decimals = 18), ['mirror token has the vault share decimals']],
  ['gate does not send to Base', (t) => (t.deBridge.gateSupportsBase = false), ['TRON gate sends to Base']],
  ['Base not an EVM-engine chain for DlnSource', (t) => (t.deBridge.sourceEngine = 0), ['TRON DlnSource treats Base as an EVM-engine chain']],
  ['Base not an EVM-engine chain for DlnDestination', (t) => (t.deBridge.destinationEngine = 3), ['TRON DlnDestination treats Base as an EVM-engine chain']],
  ['TRON names another Base DlnSource', (t) => (t.deBridge.baseDlnSource = OWNER), ['TRON names the Base DlnSource in use']],
  ['TRON names another Base DlnDestination', (t) => (t.deBridge.baseDlnDestination = OWNER), ['TRON names the Base DlnDestination in use']],
  ['DlnSource on another gate', (t) => (t.deBridge.sourceGate = OWNER), ['TRON DlnSource uses the gate in use']],
  ['DlnDestination on another gate', (t) => (t.deBridge.destinationGate = OWNER), ['TRON DlnDestination uses the gate in use']],
];

for (const [name, fault, expected] of tronFaults) {
  test(`verification catches on TRON: ${name}`, () => {
    const tron = goodTron();
    fault(tron);
    assert.deepEqual(failures(goodBase(), tron).sort(), [...expected].sort());
  });
}

test('settings an owner may change are reported and never fail a stage', () => {
  const base = goodBase();
  const tron = goodTron();
  base.connector.keeper = ZERO;
  base.connector.depositCap = '0';
  base.connector.paused = true;
  base.connector.pendingOwner = KEEPER;
  tron.gateway.keeper = ZERO;
  tron.gateway.depositHookGas = '300000';
  const checks = verifyStage(manifest(), base, tron);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  const facts = Object.fromEntries(checks.filter((c) => c.fact).map((c) => [c.label, c.detail]));
  assert.equal(facts['deposit cap, asset units'], '0 (closed)');
  assert.equal(facts['deposits paused'], 'true');
  assert.equal(facts['connector owner still to accept'], KEEPER);
  assert.equal(facts['deposit hook gas'], '300000');
});

test('the checks a deployment runs first stop it with every failure named', () => {
  const base = goodBase();
  base.deBridge.sourceEngine = 0;
  base.vault.decimals = 18;
  assert.throws(
    () => requireAll('Base is not ready', checkBaseEnvironment(base.deBridge, base.vault)),
    (error: Error) =>
      error.message.startsWith('Base is not ready:') &&
      error.message.includes('vault shares have 6 decimals: 18, expected 6') &&
      error.message.includes('Base DlnSource treats TRON as an EVM-engine chain: 0, expected 1'),
  );
  const tron = goodTron();
  assert.doesNotThrow(() => requireAll('TRON is not ready', checkTronEnvironment(tron.deBridge, tron.usdtDecimals)));
  tron.deBridge.baseDlnDestination = OWNER;
  assert.throws(() => requireAll('TRON is not ready', checkTronEnvironment(tron.deBridge, tron.usdtDecimals)), /Base DlnDestination/);
});

/*//////////////////////////////////////////////////////////////
                               SCRIPTS
//////////////////////////////////////////////////////////////*/

const SCRIPTS = ['01-deploy-tron.ts', '02-deploy-base.ts', '03-pair-tron.ts', '04-verify.ts', 'rehearsal/base-flow.ts'];

test('the phase scripts run only when they are the program, never when they are loaded', () => {
  // `hardhat deploy` loads every file under deploy/ whatever its tags, and a
  // script that starts on load would run against the selected network.
  for (const name of SCRIPTS) {
    const source = fs.readFileSync(path.join(ROOT, 'scripts', 'tron-entry', name), 'utf8');
    assert.match(source, /\nif \(require\.main === module\) \{\n  main\(\)/, name);
    assert.doesNotMatch(source, /^main\(/m, name);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'deploy', 'tron-entry')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'deploy', 'deploy-base-tron-connector.ts')), false);
});

test('no npm script runs hardhat-deploy over the whole deploy folder', () => {
  const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    if (/hardhat deploy\b/.test(command)) assert.match(command, /--deploy-scripts /, name);
  }
});

/**
 * Runs a phase script as a program, cut off from this machine: an empty
 * working directory and an empty env file, so no developer `.env` is read
 * (dotenv falls back to `./.env` when the file it is pointed at is missing),
 * and a node address nothing listens on.
 */
function run(script: string, env: Env, sandbox: string) {
  const emptyEnvFile = path.join(sandbox, 'empty.env');
  fs.writeFileSync(emptyEnvFile, '');
  const program = script.endsWith('.ts') ? [path.join(ROOT, 'scripts', 'tron-entry', script)] : ['--eval', script];
  return spawnSync(
    process.execPath,
    ['--require', path.join(ROOT, 'node_modules', 'ts-node', 'register', 'transpile-only'), ...program],
    {
      encoding: 'utf8',
      cwd: sandbox,
      env: {
        PATH: process.env.PATH,
        NODE_PATH: path.join(ROOT, 'node_modules'),
        TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
        DOTENV_CONFIG_PATH: emptyEnvFile,
        TRON_FULL_HOST: 'http://127.0.0.1:1',
        BASE_RPC_URL: 'http://127.0.0.1:1',
        CROSSCHAIN_MANIFEST_DIR: path.join(sandbox, 'deployments'),
        ...env,
      } as NodeJS.ProcessEnv,
    },
  );
}

function sandboxed(t: { after: (fn: () => void) => void }): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tron-entry-test-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  return sandbox;
}

test('a script run by these tests cannot see a key from the developer environment', (t) => {
  const sandbox = sandboxed(t);
  const probe = "require('dotenv/config'); console.log(Object.keys(process.env).filter((k) => /KEY|MNEMONIC/.test(k)).length)";
  const result = run(probe, {}, sandbox);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '0');
});

test('sending is something a phase is told to do, never something it infers', (t) => {
  assert.equal(broadcastRequested({}), false);
  assert.equal(broadcastRequested({ TRON_ENTRY_BROADCAST: ' ' }), false);
  assert.equal(broadcastRequested({ TRON_ENTRY_BROADCAST: 'yes' }), true);
  for (const vague of ['1', 'true', 'YES', 'y', 'no']) {
    assert.throws(() => broadcastRequested({ TRON_ENTRY_BROADCAST: vague }), /must be "yes"/);
  }

  const sandbox = sandboxed(t);
  // Without the instruction a phase never asks for a key: it wants only the address to simulate from.
  let result = run('01-deploy-tron.ts', tronEnv(), sandbox);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a dry run needs the address that will deploy/);
  assert.doesNotMatch(result.stderr, /PRIVATE_KEY/);

  // Given the address, the dry run goes on to read the chain, with no key anywhere.
  result = run('01-deploy-tron.ts', tronEnv({ TRON_ENTRY_TRON_DEPLOYER: TRON.gate }), sandbox);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\(dry run\)/);
  assert.match(result.stderr, /ECONNREFUSED|connect|network/i);

  // With the instruction and no key it stops before it reads anything.
  result = run('01-deploy-tron.ts', tronEnv({ TRON_ENTRY_BROADCAST: 'yes' }), sandbox);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TRON_DEPLOYER_PRIVATE_KEY is required/);
  assert.equal(result.stdout, '');

  result = run('01-deploy-tron.ts', tronEnv({ TRON_ENTRY_BROADCAST: 'true' }), sandbox);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be "yes"/);
});

test('the TRON phases refuse to start without a stage or a recorded deployment', (t) => {
  const sandbox = sandboxed(t);
  let result = run('01-deploy-tron.ts', {}, sandbox);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TRON_ENTRY_STAGE is required/);

  for (const script of ['03-pair-tron.ts', '04-verify.ts']) {
    result = run(script, { TRON_ENTRY_STAGE: 'stand' }, sandbox);
    assert.equal(result.status, 1, script);
    assert.match(result.stderr, /no gateway is recorded|not fully deployed/, script);
  }
  assert.equal(fs.existsSync(path.join(sandbox, 'deployments')), false, 'a refused run wrote a record');
});

test('node URLs are removed from errors before they are printed', () => {
  assert.equal(printable(new Error('could not reach https://node.example/v1/secret-key?x=1 (timeout)')), 'could not reach [URL] (timeout)');
  assert.equal(printable('plain text'), 'plain text');
});

test('address helpers refuse what is not an address', () => {
  assert.throws(() => evmAddress('X', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'), /X must be a 20-byte hex address/);
  assert.equal(evmAddress('X', BASE.usdc.toLowerCase()), BASE.usdc);
});

/*//////////////////////////////////////////////////////////////
                              REHEARSAL
//////////////////////////////////////////////////////////////*/

test('the rehearsal acts as deBridge only on a local fork', (t) => {
  const sandbox = sandboxed(t);
  // Acting as the gate is impersonation: a live node must be refused before anything is asked of it.
  for (const url of [undefined, 'https://mainnet.base.org', 'http://10.0.0.5:8545', 'http://localhost.example:8545']) {
    const result = run('rehearsal/base-flow.ts', { TRON_ENTRY_STAGE: 'stand', LOCAL_BASE_RPC: url }, sandbox);
    assert.equal(result.status, 1, String(url));
    assert.match(result.stderr, /local fork only/, String(url));
  }
  // A node on this machine is still asked what it is; nothing answers here.
  const local = run('rehearsal/base-flow.ts', { TRON_ENTRY_STAGE: 'stand', LOCAL_BASE_RPC: 'http://127.0.0.1:1' }, sandbox);
  assert.equal(local.status, 1);
  assert.doesNotMatch(local.stderr, /local fork only/);
});

test('the rehearsal speaks the message format of the contracts', () => {
  const codec = fs.readFileSync(path.join(ROOT, 'contracts', 'connectors', 'libraries', 'ConnectorCodec.sol'), 'utf8');
  const constant = (name: string) => Number(new RegExp(`uint8 internal constant ${name} = (\\d+);`).exec(codec)?.[1]);
  assert.equal(CODEC_VERSION, constant('VERSION'));
  assert.equal(TYPE_PAYOUT_UPDATE, constant('TYPE_PAYOUT_UPDATE'));
});

test('the rehearsal cuts itself off from live keys and the forked node before it runs anything', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'tron-entry', 'rehearsal', 'run.sh'), 'utf8');
  const cutOff = script.indexOf('export DEPLOYER_PRIVATE_KEY= TRON_DEPLOYER_PRIVATE_KEY=');
  const repointed = script.indexOf('export BASE_RPC_URL="$LOCAL" LOCAL_BASE_RPC="$LOCAL"');
  // The first line that runs phase 2: not a comment, and not the definition of the helper.
  const firstRun = /^(?!\s*#)(?!phase2\(\)).*\bphase2\b/m.exec(script)?.index ?? -1;
  assert.ok(cutOff > 0 && repointed > 0 && firstRun > 0);
  assert.ok(cutOff < firstRun && repointed < firstRun, 'a script runs before the keys are shadowed');
  for (const line of script.split('\n').filter((l) => /npx hardhat|ts-node/.test(l) && !l.trimStart().startsWith('#'))) {
    assert.ok(script.indexOf(line) > cutOff, line);
    if (/npx hardhat/.test(line)) assert.match(line, /--network baseLocal/, line);
  }
  assert.doesNotMatch(script, /--network base(?!Local)/);
});

test('every variable the tooling reads is described in .env.example', () => {
  const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  const sources = ['utils/tron-entry-config.ts', ...['record.ts', 'tron.ts', 'observe.ts', ...SCRIPTS].map((f) => `scripts/tron-entry/${f}`)];
  const read = new Set<string>();
  for (const file of sources) {
    // Read either directly, `env.NAME`, or by a name the source spells out as a string, `'NAME'`:
    // passed to a helper, chosen by a condition, or kept in a constant.
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)|'([A-Z][A-Z0-9]*_[A-Z0-9_]+)'/g)) {
      read.add(match[1] ?? match[2]);
    }
  }
  // Given for one run, never kept in a file: the instruction to send, and the rehearsal's stand-ins.
  const perRun = new Set(['TRON_ENTRY_BROADCAST', 'TRON_ENTRY_GATEWAY', 'LOCAL_BASE_RPC', 'CROSSCHAIN_MANIFEST_DIR']);
  for (const name of ['TRON_ENTRY_VAULT', 'TRON_DEPLOYER_PRIVATE_KEY', 'TRON_ENTRY_TRON_OWNER', 'TRON_FEE_LIMIT', 'TRONGRID_API_KEY']) {
    assert.ok(read.has(name), `the scan missed ${name}`);
  }
  for (const name of read) {
    if (perRun.has(name)) assert.doesNotMatch(example, new RegExp(`^${name}=`, 'm'), `${name} must not be kept in a file`);
    else assert.match(example, new RegExp(`^${name}=`, 'm'), `${name} is not in .env.example`);
  }
  // Nothing of the tooling this replaced is left to mislead.
  for (const gone of ['TRON_NETWORK', 'TRON_MESSENGER_ADAPTER', 'BASE_REBALANCER', 'TRON_PAYOUT_EXECUTOR', 'nile']) {
    assert.doesNotMatch(example, new RegExp(gone), gone);
  }
});
