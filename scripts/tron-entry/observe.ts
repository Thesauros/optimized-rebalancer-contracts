/**
 * Reads what the stage scripts and `04-verify.ts` judge: the state of both
 * contracts and of the deBridge contracts they stand on, from both chains.
 * Read-only. What the readings must be is decided in
 * `utils/tron-entry-config.ts`.
 */
import { Interface, Provider, Contract } from 'ethers';
import { BASE, BaseObservation, TRON, TronObservation, tronToHex20 } from '../../utils/tron-entry-config';
import { TronClient, read, runtimeCode } from './tron';

/** Shared by the connector and the gateway: both are deBridge peers owned in two steps. */
const PEER_ABI = [
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function gate() view returns (address)',
  'function dlnSource() view returns (address)',
  'function dlnDestination() view returns (address)',
  'function peerChainId() view returns (uint256)',
  'function peer() view returns (address)',
  'function peerAsset() view returns (address)',
  'function keeper() view returns (address)',
  'function messageFee() view returns (uint256)',
  'function orderFee() view returns (uint256)',
  'function setPeer(address)',
  'function transferOwnership(address)',
];

export const CONNECTOR_ABI = new Interface([
  ...PEER_ABI,
  'function vault() view returns (address)',
  'function asset() view returns (address)',
  'function keeperWindow() view returns (uint64)',
  'function stuckDepositDelay() view returns (uint64)',
  'function minDepositAssets() view returns (uint256)',
  'function depositCap() view returns (uint256)',
  'function paused() view returns (bool)',
  'function setDepositLimits(uint256,uint256)',
]);

export const GATEWAY_ABI = new Interface([
  ...PEER_ABI,
  'function usdt() view returns (address)',
  'function shareToken() view returns (address)',
  'function depositHookGas() view returns (uint32)',
  'function minRedeemShares() view returns (uint256)',
]);

const TOKEN_ABI = new Interface([
  'function decimals() view returns (uint8)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function totalSupply() view returns (uint256)',
  'function gateway() view returns (address)',
]);

const VAULT_ABI = new Interface([
  'function asset() view returns (address)',
  'function decimals() view returns (uint8)',
  // Only an epoch vault has these; reading them is how a vault of another kind is told apart.
  'function currentEpoch() view returns (uint64)',
  'function paused(uint8) view returns (bool)',
]);

const GATE_ABI = new Interface([
  'function getChainToConfig(uint256) view returns (uint256 fixedNativeFee, bool isSupported, uint16 transferFeeBps)',
]);

const DLN_ABI = new Interface([
  'function deBridgeGate() view returns (address)',
  'function chainEngines(uint256) view returns (uint8)',
  'function dlnDestinationAddresses(uint256) view returns (bytes)',
  'function dlnSourceAddresses(uint256) view returns (bytes)',
  'function externalCallAdapter() view returns (address)',
]);

const ADAPTER_ABI = new Interface(['function defaultExecutor() view returns (address)']);

/** A 20-byte address deBridge keeps as `bytes`; anything else is returned as it is, to fail a comparison. */
function address20(value: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(value) ? tronToHex20(value) : value;
}

/*//////////////////////////////////////////////////////////////
                                 BASE
//////////////////////////////////////////////////////////////*/

async function hasCode(provider: Provider, address: string): Promise<boolean> {
  return (await provider.getCode(address)) !== '0x';
}

export async function observeBaseDeBridge(provider: Provider): Promise<BaseObservation['deBridge']> {
  const gate = new Contract(BASE.gate, GATE_ABI, provider);
  const source = new Contract(BASE.dlnSource, DLN_ABI, provider);
  const destination = new Contract(BASE.dlnDestination, DLN_ABI, provider);
  const adapter: string = await destination.externalCallAdapter();
  const executor: string = await new Contract(adapter, ADAPTER_ABI, provider).defaultExecutor();
  return {
    gateSupportsTron: (await gate.getChainToConfig(TRON.deBridgeChainId)).isSupported,
    sourceEngine: Number(await source.chainEngines(TRON.deBridgeChainId)),
    destinationEngine: Number(await destination.chainEngines(TRON.deBridgeChainId)),
    tronDlnSource: address20(await destination.dlnSourceAddresses(TRON.deBridgeChainId)),
    tronDlnDestination: address20(await source.dlnDestinationAddresses(TRON.deBridgeChainId)),
    adapterHasCode: await hasCode(provider, adapter),
    executorHasCode: await hasCode(provider, executor),
  };
}

/** Reads the vault as an epoch vault. A vault of another kind fails here, by name. */
export async function observeVault(provider: Provider, address: string): Promise<BaseObservation['vault']> {
  if (!(await hasCode(provider, address))) throw new Error(`no contract at the vault address ${address}`);
  const vault = new Contract(address, VAULT_ABI, provider);
  try {
    await vault.currentEpoch();
    await vault.paused(0);
  } catch {
    throw new Error(`${address} does not answer as an epoch vault; the connector works with EpochVault only`);
  }
  return { asset: await vault.asset(), decimals: Number(await vault.decimals()) };
}

export async function observeBase(provider: Provider, connector: string): Promise<BaseObservation> {
  const { chainId } = await provider.getNetwork();
  const c = new Contract(connector, CONNECTOR_ABI, provider);
  const vault: string = await c.vault();
  return {
    chainId: Number(chainId),
    connector: {
      address: connector,
      hasCode: await hasCode(provider, connector),
      owner: await c.owner(),
      pendingOwner: await c.pendingOwner(),
      vault,
      asset: await c.asset(),
      peerAsset: await c.peerAsset(),
      gate: await c.gate(),
      dlnSource: await c.dlnSource(),
      dlnDestination: await c.dlnDestination(),
      peerChainId: String(await c.peerChainId()),
      peer: await c.peer(),
      keeper: await c.keeper(),
      keeperWindow: String(await c.keeperWindow()),
      stuckDepositDelay: String(await c.stuckDepositDelay()),
      minDepositAssets: String(await c.minDepositAssets()),
      depositCap: String(await c.depositCap()),
      paused: await c.paused(),
      messageFee: String(await c.messageFee()),
      orderFee: String(await c.orderFee()),
    },
    vault: await observeVault(provider, vault),
    deBridge: await observeBaseDeBridge(provider),
  };
}

/*//////////////////////////////////////////////////////////////
                                 TRON
//////////////////////////////////////////////////////////////*/

export async function observeTronDeBridge(client: TronClient): Promise<TronObservation['deBridge']> {
  const gate = tronToHex20(TRON.gate);
  const source = tronToHex20(TRON.dlnSource);
  const destination = tronToHex20(TRON.dlnDestination);
  return {
    gateSupportsBase: (await read(client, gate, GATE_ABI, 'getChainToConfig', [BASE.chainId])).isSupported,
    sourceGate: (await read(client, source, DLN_ABI, 'deBridgeGate'))[0],
    destinationGate: (await read(client, destination, DLN_ABI, 'deBridgeGate'))[0],
    sourceEngine: Number((await read(client, source, DLN_ABI, 'chainEngines', [BASE.chainId]))[0]),
    destinationEngine: Number((await read(client, destination, DLN_ABI, 'chainEngines', [BASE.chainId]))[0]),
    baseDlnSource: address20((await read(client, destination, DLN_ABI, 'dlnSourceAddresses', [BASE.chainId]))[0]),
    baseDlnDestination: address20((await read(client, source, DLN_ABI, 'dlnDestinationAddresses', [BASE.chainId]))[0]),
  };
}

export async function observeUsdtDecimals(client: TronClient): Promise<number> {
  return Number((await read(client, tronToHex20(TRON.usdt), TOKEN_ABI, 'decimals'))[0]);
}

export async function observeTron(client: TronClient, gateway: string): Promise<TronObservation> {
  const one = async (name: string) => (await read(client, gateway, GATEWAY_ABI, name))[0];
  const shareToken: string = await one('shareToken');
  const token = async (name: string) => (await read(client, shareToken, TOKEN_ABI, name))[0];
  return {
    gateway: {
      address: tronToHex20(gateway),
      hasCode: (await runtimeCode(client, gateway)) !== '0x',
      owner: await one('owner'),
      pendingOwner: await one('pendingOwner'),
      usdt: await one('usdt'),
      peerAsset: await one('peerAsset'),
      gate: await one('gate'),
      dlnSource: await one('dlnSource'),
      dlnDestination: await one('dlnDestination'),
      peerChainId: String(await one('peerChainId')),
      peer: await one('peer'),
      keeper: await one('keeper'),
      shareToken,
      depositHookGas: String(await one('depositHookGas')),
      minRedeemShares: String(await one('minRedeemShares')),
      messageFee: String(await one('messageFee')),
      orderFee: String(await one('orderFee')),
    },
    shareToken: {
      gateway: await token('gateway'),
      decimals: Number(await token('decimals')),
      name: await token('name'),
      symbol: await token('symbol'),
      totalSupply: String(await token('totalSupply')),
    },
    usdtDecimals: await observeUsdtDecimals(client),
    deBridge: await observeTronDeBridge(client),
  };
}
