/**
 * The TRON side of the stage scripts: reading contracts, simulating and
 * sending transactions through a TRON node. Everything a script decides is in
 * `utils/tron-entry-config.ts`; this file only talks to the node.
 */
import fs from 'fs';
import path from 'path';
import { AbiCoder, Interface, Result, keccak256 } from 'ethers';
import { TronWeb } from 'tronweb';
import { ConstructorArg, Env, TRON, hex20ToTron, tronPrivateKey, tronToHex20 } from '../../utils/tron-entry-config';
import { REPO_ROOT } from './record';

export interface TronClient {
  web: TronWeb;
  /** 20-byte address constant calls are made from. */
  caller: string;
  /** 20-byte address of the key in use, when there is one. */
  signer?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** TRON hex (`41` + 40 digits), the form the node's API takes. */
export function nodeAddress(hex20: string): string {
  return `41${tronToHex20(hex20).slice(2).toLowerCase()}`;
}

/**
 * The address a dry run reads and simulates from: the one named with
 * `TRON_ENTRY_TRON_DEPLOYER`, or the one the key in the environment belongs
 * to. The key is used here to derive the address and nowhere else, so the
 * client a dry run gets cannot sign.
 */
export function readOnlyCaller(env: Env): string {
  const named = env.TRON_ENTRY_TRON_DEPLOYER?.trim();
  if (named) return tronToHex20(named);
  if (env.TRON_DEPLOYER_PRIVATE_KEY?.trim()) {
    const address = TronWeb.address.fromPrivateKey(tronPrivateKey(env));
    if (address) return tronToHex20(address);
  }
  throw new Error('a dry run needs the address that will deploy: set TRON_ENTRY_TRON_DEPLOYER');
}

/**
 * A client for `TRON_FULL_HOST` (TRON mainnet through TronGrid by default).
 * Without a key it can only read and simulate, and `caller` must be given.
 */
export function connect(env: Env, options: { privateKey?: string; caller?: string }): TronClient {
  const apiKey = env.TRONGRID_API_KEY?.trim();
  const web = new TronWeb({
    fullHost: env.TRON_FULL_HOST?.trim() || TRON.fullHost,
    privateKey: options.privateKey,
    headers: apiKey ? { 'TRON-PRO-API-KEY': apiKey } : undefined,
  });
  const signer = options.privateKey ? tronToHex20(web.defaultAddress.base58 as string) : undefined;
  const caller = options.caller ? tronToHex20(options.caller) : signer;
  if (!caller) throw new Error('a TRON client needs a key or an address to read from');
  return { web, caller, signer };
}

/** The public node answers 429 under load; a request is retried a few times before it fails. */
async function request<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error: any) {
      const text = String(error?.message ?? error);
      const limited = text.includes('429') || error?.response?.status === 429;
      if (!limited || attempt >= 5) throw error;
      await sleep(2000 * (attempt + 1));
    }
  }
}

async function post(client: TronClient, endpoint: string, body: Record<string, unknown>): Promise<any> {
  return request(() => client.web.fullNode.request(endpoint, body, 'post'));
}

function nodeMessage(result: any): string {
  const raw = result?.message;
  if (!raw) return '';
  try {
    return Buffer.from(raw, 'hex').toString('utf8');
  } catch {
    return String(raw);
  }
}

/** Calls a view function and decodes what it returns. */
export async function read(
  client: TronClient,
  address: string,
  abi: Interface,
  name: string,
  args: unknown[] = [],
): Promise<Result> {
  const fragment = abi.getFunction(name);
  if (!fragment) throw new Error(`no function ${name} in the ABI`);
  const response = await request(() =>
    client.web.transactionBuilder.triggerConstantContract(
      nodeAddress(address),
      fragment.format('sighash'),
      { rawParameter: abi.encodeFunctionData(fragment, args).slice(10) } as any,
      [],
      nodeAddress(client.caller),
    ),
  );
  const result: any = (response as any).result;
  const output = (response as any).constant_result?.[0];
  if (!result?.result || output === undefined) {
    throw new Error(`${name} on ${hex20ToTron(address)} failed: ${nodeMessage(result) || 'the call reverted'}`);
  }
  return abi.decodeFunctionResult(fragment, `0x${output}`);
}

/** The runtime code at an address, `0x` when there is none. */
export async function runtimeCode(client: TronClient, address: string): Promise<string> {
  const info = await post(client, 'wallet/getcontractinfo', { value: nodeAddress(address) });
  return info?.runtimecode ? `0x${info.runtimecode}` : '0x';
}

/** Sun charged for one unit of energy that is not covered by staked energy. */
export async function energyPrice(client: TronClient): Promise<number> {
  const response = await post(client, 'wallet/getchainparameters', {});
  const entry = (response?.chainParameter ?? []).find((p: any) => p.key === 'getEnergyFee');
  if (!entry?.value) throw new Error('the node did not report the energy price');
  return Number(entry.value);
}

/** TRX balance of an account, in sun. */
export async function balance(client: TronClient, address: string): Promise<number> {
  return request(() => client.web.trx.getBalance(nodeAddress(address)));
}

export function encodeConstructor(args: ConstructorArg[]): string {
  return AbiCoder.defaultAbiCoder().encode(
    args.map((a) => a.type),
    args.map((a) => a.value),
  );
}

/**
 * Runs a contract creation against the node's current state without sending
 * anything. Returns the energy it used and the code it would leave.
 */
export async function simulateDeployment(
  client: TronClient,
  bytecode: string,
  args: ConstructorArg[],
  owner: string,
): Promise<{ energy: number; runtime: string }> {
  const response = await post(client, 'wallet/triggerconstantcontract', {
    owner_address: nodeAddress(owner),
    data: bytecode.replace(/^0x/, '') + encodeConstructor(args).slice(2),
    call_value: 0,
  });
  const output = response?.constant_result?.[0];
  if (!response?.result?.result || !output) {
    throw new Error(`the deployment does not execute: ${nodeMessage(response?.result) || JSON.stringify(response?.result ?? {})}`);
  }
  return { energy: Number(response.energy_used ?? 0), runtime: `0x${output}` };
}

async function transactionInfo(client: TronClient, txid: string): Promise<any | undefined> {
  const info: any = await request(() => client.web.trx.getTransactionInfo(txid));
  return info && info.id ? info : undefined;
}

/** Where a contract transaction stands: in a block and successful, in a block and failed, or not in a block. */
export async function transactionOutcome(client: TronClient, txid: string): Promise<'success' | 'failed' | 'unknown'> {
  const info = await transactionInfo(client, txid);
  if (!info) return 'unknown';
  return info.receipt?.result === 'SUCCESS' ? 'success' : 'failed';
}

/** Waits until a transaction is in a block and requires the contract call in it to have succeeded. */
export async function confirmed(client: TronClient, txid: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(3000);
    const info = await transactionInfo(client, txid);
    if (!info) continue;
    const outcome = info.receipt?.result;
    if (outcome === 'SUCCESS') return;
    const reason = info.resMessage ? Buffer.from(info.resMessage, 'hex').toString('utf8') : outcome ?? info.result;
    throw new Error(`transaction ${txid} failed: ${reason}`);
  }
  throw new Error(`transaction ${txid} was not confirmed within 3 minutes; check it before sending anything again`);
}

async function broadcast(client: TronClient, transaction: any): Promise<string> {
  const signed = await client.web.trx.sign(transaction);
  const sent: any = await request(() => client.web.trx.sendRawTransaction(signed));
  if (!sent?.result) {
    throw new Error(`the node refused the transaction: ${nodeMessage(sent) || sent?.code || 'no reason given'}`);
  }
  return signed.txID;
}

/** Sends a contract creation. Returns as soon as it is broadcast; confirm it with `confirmed`. */
export async function deploy(
  client: TronClient,
  input: {
    name: string;
    abi: unknown[];
    bytecode: string;
    args: ConstructorArg[];
    feeLimit: number;
    userFeePercentage: number;
    originEnergyLimit: number;
  },
): Promise<{ txid: string; address: string }> {
  if (!client.signer) throw new Error('a deployment needs a key');
  const transaction: any = await request(() =>
    client.web.transactionBuilder.createSmartContract(
      {
        name: input.name,
        abi: input.abi as any,
        bytecode: input.bytecode.replace(/^0x/, ''),
        rawParameter: encodeConstructor(input.args),
        feeLimit: input.feeLimit,
        callValue: 0,
        userFeePercentage: input.userFeePercentage,
        originEnergyLimit: input.originEnergyLimit,
      } as any,
      nodeAddress(client.signer!),
    ),
  );
  const address = tronToHex20(transaction.contract_address);
  const txid = await broadcast(client, transaction);
  return { txid, address };
}

/** Sends a call to a contract and waits for it to succeed. */
export async function send(
  client: TronClient,
  address: string,
  abi: Interface,
  name: string,
  args: unknown[],
  feeLimit: number,
): Promise<string> {
  if (!client.signer) throw new Error('a transaction needs a key');
  const fragment = abi.getFunction(name);
  if (!fragment) throw new Error(`no function ${name} in the ABI`);
  const response: any = await request(() =>
    client.web.transactionBuilder.triggerSmartContract(
      nodeAddress(address),
      fragment.format('sighash'),
      { feeLimit, callValue: 0, rawParameter: abi.encodeFunctionData(fragment, args).slice(10) } as any,
      [],
      nodeAddress(client.signer!),
    ),
  );
  if (!response?.result?.result || !response.transaction) {
    throw new Error(`${name} cannot be built: ${nodeMessage(response?.result) || 'the node gave no reason'}`);
  }
  const txid = await broadcast(client, response.transaction);
  await confirmed(client, txid);
  return txid;
}

/** A TronBox build artifact, refused when it was built from another source than the one in the tree. */
export function artifact(name: string): { abi: any[]; bytecode: string; deployedBytecode: string } {
  const file = path.join(REPO_ROOT, 'build', 'tron-contracts', `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing; run npm run compile:tron`);
  const built = JSON.parse(fs.readFileSync(file, 'utf8'));
  const source = path.join(REPO_ROOT, 'contracts', 'connectors', `${name}.sol`);
  if (built.source !== fs.readFileSync(source, 'utf8')) {
    throw new Error(`${file} was not built from the current ${name}.sol; run npm run compile:tron`);
  }
  return { abi: built.abi, bytecode: built.bytecode, deployedBytecode: built.deployedBytecode };
}

export function codeHash(code: string): string {
  return keccak256(code);
}
