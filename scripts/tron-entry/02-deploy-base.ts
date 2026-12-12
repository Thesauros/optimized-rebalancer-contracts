/**
 * Phase 2 of a TRON entry stage: deploy `EvmTronConnector` on Base, bind it
 * to the stage's gateway and set its deposit limits.
 *
 *   npm run tron-entry:deploy-base                              (dry run)
 *   TRON_ENTRY_BROADCAST=yes npm run tron-entry:deploy-base     (sends)
 *   npx hardhat run scripts/tron-entry/02-deploy-base.ts --network baseLocal   (rehearsal on a fork)
 *
 * It reads the vault and the deBridge contracts on Base and stops if they are
 * not what the configuration expects, refuses the vault of a production hub
 * deployment, and estimates the deployment against the chain. A dry run ends
 * there, saying what it would send. It needs no key: without one it estimates
 * as the address named with `TRON_ENTRY_BASE_DEPLOYER`.
 *
 * Every step looks at the chain first and sends only what is missing, so a
 * run that failed half way is simply run again. The deployer owns the
 * connector while it is being configured; with `TRON_ENTRY_BASE_OWNER` set,
 * ownership is offered to that account at the end and it has to accept.
 *
 * A rehearsal has no gateway on TRON to bind to: name a placeholder with
 * `TRON_ENTRY_GATEWAY` and redirect the record with `CROSSCHAIN_MANIFEST_DIR`.
 */
import fs from 'fs';
import { ethers, network } from 'hardhat';
import { Contract } from 'ethers';
import { codehash, send, settle } from '../../deploy/crosschain/lib';
import {
  BASE,
  HubManifestLike,
  assertStageVault,
  baseDeployParams,
  broadcastRequested,
  checkBaseEnvironment,
  connectorConstructor,
  depositLimits,
  evmAddress,
  handoverOwner,
  hex20ToTron,
  hubManifestPath,
  manifestRoot,
  requireAll,
  sameAddress,
  tronToHex20,
} from '../../utils/tron-entry-config';
import { verify } from '../../utils/verify';
import { CONNECTOR_ABI, observeBaseDeBridge, observeVault } from './observe';
import { REPO_ROOT, manifestFile, printable, readManifest, writeManifest } from './record';

const ZERO = ethers.ZeroAddress;

/** The gateway this stage binds to: the recorded one, or a named one where none is recorded. */
function stageGateway(env: NodeJS.ProcessEnv, recorded?: string): string {
  const named = env.TRON_ENTRY_GATEWAY?.trim();
  if (recorded && named && !sameAddress(recorded, tronToHex20(named))) {
    throw new Error(`TRON_ENTRY_GATEWAY is ${named}, but this stage's recorded gateway is ${hex20ToTron(recorded)}`);
  }
  if (recorded) return recorded;
  if (named) return tronToHex20(named);
  throw new Error('no gateway is recorded for this stage: run npm run tron-entry:deploy-tron first');
}

function readHubManifest(env: NodeJS.ProcessEnv): HubManifestLike | undefined {
  const file = hubManifestPath(manifestRoot(env, REPO_ROOT));
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
}

/** The vault's own minimum deposit, when the vault reports one. */
async function vaultMinimumDeposit(vault: string): Promise<bigint | undefined> {
  const abi = [
    'function limits() view returns (uint128 minDeposit, uint128, uint128, uint64, uint128, uint128, uint64, uint64)',
  ];
  try {
    return (await new Contract(vault, abi, ethers.provider).limits()).minDeposit;
  } catch {
    return undefined;
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const params = baseDeployParams(env);
  const limits = depositLimits(env);
  const newOwner = handoverOwner(env, 'base');
  const broadcast = broadcastRequested(env);
  const { chainId } = await ethers.provider.getNetwork();
  if (Number(chainId) !== BASE.chainId) throw new Error(`this phase runs on Base (8453), not on chain ${chainId}`);

  const [signer] = await ethers.getSigners();
  if (broadcast && !signer) throw new Error(`no key is configured for network "${network.name}", so nothing can be sent`);
  const named = env.TRON_ENTRY_BASE_DEPLOYER?.trim();
  if (!signer && !named) throw new Error('a dry run needs the address that will deploy: set TRON_ENTRY_BASE_DEPLOYER');
  // A dry run without a key reads and estimates as the named address; with a key, as the key's own.
  const me = signer ? await signer.getAddress() : evmAddress('TRON_ENTRY_BASE_DEPLOYER', named!);
  const manifest = readManifest(env, params.stage);
  const gateway = stageGateway(env, manifest.tron?.gatewayHex);

  console.log(`\n=== TRON entry stage "${params.stage}": connector on ${network.name}${broadcast ? '' : ' (dry run)'} ===`);
  console.log(`  deployer  ${me}`);
  console.log(`  vault     ${params.vault}`);
  console.log(`  gateway   ${hex20ToTron(gateway)} (${gateway})`);
  console.log(`  keeper    ${params.keeper}`);

  console.log(`  ${assertStageVault(params.vault, readHubManifest(env))}`);
  requireAll(
    'Base is not what this stage is configured for',
    checkBaseEnvironment(await observeBaseDeBridge(ethers.provider), await observeVault(ethers.provider, params.vault)),
  );
  const vaultMinimum = await vaultMinimumDeposit(params.vault);
  if (vaultMinimum !== undefined && limits.minDeposit < vaultMinimum) {
    throw new Error(`TRON_ENTRY_MIN_DEPOSIT ${limits.minDeposit} is below the vault's own minimum ${vaultMinimum}`);
  }
  console.log('  ✓ the vault and deBridge on Base are as configured');

  if (!manifest.base) {
    const args = connectorConstructor(me, params).map((a) => a.value);
    const factory = await ethers.getContractFactory('EvmTronConnector', signer);
    const gas = await ethers.provider.estimateGas({ ...(await factory.getDeployTransaction(...args)), from: me });
    console.log(`  ✓ the deployment executes: ${gas} gas`);
    if (!broadcast) {
      console.log('\nDry run: nothing was sent. With TRON_ENTRY_BROADCAST=yes this run would');
      console.log(`  deploy EvmTronConnector(${args.join(', ')})`);
      console.log(`  call setPeer(${gateway})`);
      console.log(`  call setDepositLimits(${limits.minDeposit}, ${limits.depositCap})`);
      if (newOwner) console.log(`  call transferOwnership(${newOwner})`);
      return;
    }
    const contract = await factory.deploy(...args);
    const tx = contract.deploymentTransaction();
    const address = await contract.getAddress();
    await settle(address, tx?.hash);
    const receipt = tx ? await ethers.provider.getTransactionReceipt(tx.hash) : null;
    manifest.base = {
      network: network.name,
      deployer: me,
      connector: address,
      vault: params.vault,
      deployTx: tx?.hash ?? '',
      startBlock: receipt?.blockNumber ?? 0,
      codehash: await codehash(address),
      constructorArgs: args,
    };
    console.log(`  ✓ connector ${address}  ${tx?.hash}`);
    console.log(`  recorded in ${writeManifest(env, manifest)}`);
  } else {
    if (!sameAddress(manifest.base.vault, params.vault)) {
      throw new Error(`this stage's connector was deployed on vault ${manifest.base.vault}, not ${params.vault}`);
    }
    console.log(`  connector ${manifest.base.connector} is already deployed (${manifestFile(env, params.stage)})`);
  }

  const connector = new Contract(manifest.base.connector, CONNECTOR_ABI, signer ?? ethers.provider);
  const owner: string = await connector.owner();
  const mine = sameAddress(owner, me);
  const missing: string[] = [];

  const peer: string = await connector.peer();
  if (sameAddress(peer, ZERO)) {
    if (!mine) throw new Error(`the connector is not bound and its owner is ${owner}, not this deployer`);
    if (broadcast) await send(`connector.setPeer(${hex20ToTron(gateway)})`, connector.setPeer(gateway));
    else missing.push(`setPeer(${gateway})`);
  } else if (!sameAddress(peer, gateway)) {
    throw new Error(`the connector is bound to ${hex20ToTron(peer)}, not to this stage's gateway; the binding is permanent`);
  }

  const current = { min: await connector.minDepositAssets(), cap: await connector.depositCap() };
  if (current.min !== limits.minDeposit || current.cap !== limits.depositCap) {
    if (!mine) {
      throw new Error(`the limits are ${current.min} / ${current.cap} and only the owner ${owner} can change them`);
    }
    const call = `setDepositLimits(${limits.minDeposit}, ${limits.depositCap})`;
    if (broadcast) await send(`connector.${call}`, connector.setDepositLimits(limits.minDeposit, limits.depositCap));
    else missing.push(call);
  }

  if (newOwner && !sameAddress(owner, newOwner) && !sameAddress(await connector.pendingOwner(), newOwner)) {
    if (!mine) throw new Error(`the connector's owner is ${owner}; only it can offer ownership to ${newOwner}`);
    if (broadcast) {
      await send(`connector.transferOwnership(${newOwner})`, connector.transferOwnership(newOwner));
      console.log(`  ! ${newOwner} has to call acceptOwnership() on the connector; until then the deployer owns it`);
    } else {
      missing.push(`transferOwnership(${newOwner})`);
    }
  }

  if (!broadcast) {
    console.log(
      missing.length
        ? `\nDry run: nothing was sent. Still to send on the connector: ${missing.join(', ')}`
        : '\nDry run: nothing was sent, and nothing is missing on Base.',
    );
    return;
  }
  if (network.name === 'base') {
    const skipped = env.SKIP_VERIFY === '1' || env.SKIP_VERIFY === 'true';
    if (!skipped && env.ETHERSCAN_API_KEY) await verify(manifest.base.connector, manifest.base.constructorArgs);
    else console.log('  the connector was not submitted to the explorer; its constructor arguments are in the stage record');
  }
  console.log(`\nPhase 2 complete. Next: npm run tron-entry:pair-tron, then npm run tron-entry:verify`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
}
