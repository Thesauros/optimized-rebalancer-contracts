/**
 * Phase 1 of a TRON entry stage: deploy `TronGateway` on TRON. The gateway
 * creates its mirror token in the same transaction.
 *
 *   npm run tron-entry:deploy-tron                              (dry run)
 *   TRON_ENTRY_BROADCAST=yes npm run tron-entry:deploy-tron     (sends)
 *
 * It reads the deBridge contracts on TRON and stops if they are not what the
 * configuration expects. Then it simulates the deployment on the node, and
 * stops if it does not execute or the fee limit would not cover it. A dry run
 * ends there: nothing is signed, and no key is needed, only the address that
 * will deploy (`TRON_ENTRY_TRON_DEPLOYER`, or the address of the key in the
 * environment).
 *
 * A stage is deployed once. Running this again for a recorded stage changes
 * nothing; another deployment is another `TRON_ENTRY_STAGE`. A run that was
 * cut off after it sent the deployment picks that transaction up again
 * instead of sending a second one.
 */
import 'dotenv/config';
import {
  StageManifest,
  broadcastRequested,
  checkTronEnvironment,
  gatewayConstructor,
  hex20ToTron,
  requireAll,
  requireFeeLimit,
  tronDeployParams,
  tronPrivateKey,
  tronToHex20,
} from '../../utils/tron-entry-config';
import { GATEWAY_ABI, observeTronDeBridge, observeUsdtDecimals } from './observe';
import { manifestFile, printable, readManifest, writeManifest } from './record';
import {
  TronClient,
  artifact,
  balance,
  codeHash,
  confirmed,
  connect,
  deploy,
  energyPrice,
  read,
  readOnlyCaller,
  runtimeCode,
  simulateDeployment,
  transactionOutcome,
} from './tron';

/** A TRON transaction that was not included ten minutes after it was sent never will be. */
const PENDING_EXPIRES_MS = 10 * 60 * 1000;

const bytes = (hex: string) => (hex.length - 2) / 2;

/** Records a confirmed deployment: reads the gateway back and writes the stage record. */
async function record(client: TronClient, env: NodeJS.ProcessEnv, manifest: StageManifest): Promise<void> {
  const pending = manifest.tronPending!;
  const deployed = await runtimeCode(client, pending.gatewayHex);
  if (deployed === '0x') {
    throw new Error(`transaction ${pending.deployTx} succeeded but left no code at ${hex20ToTron(pending.gatewayHex)}`);
  }
  const shareToken = tronToHex20((await read(client, pending.gatewayHex, GATEWAY_ABI, 'shareToken'))[0]);
  manifest.tron = {
    deployer: pending.deployer,
    gateway: hex20ToTron(pending.gatewayHex),
    gatewayHex: pending.gatewayHex,
    shareToken: hex20ToTron(shareToken),
    shareTokenHex: shareToken,
    deployTx: pending.deployTx,
    runtimeCodeHash: codeHash(deployed),
  };
  delete manifest.tronPending;
  const file = writeManifest(env, manifest);
  console.log(`  ✓ gateway ${manifest.tron.gateway}`);
  console.log(`  ✓ mirror  ${manifest.tron.shareToken}`);
  console.log(`\nRecorded in ${file}. Next: npm run tron-entry:deploy-base`);
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const params = tronDeployParams(env);
  const broadcast = broadcastRequested(env);
  const client = broadcast
    ? connect(env, { privateKey: tronPrivateKey(env) })
    : connect(env, { caller: readOnlyCaller(env) });
  const deployer = client.signer ?? client.caller;

  console.log(`\n=== TRON entry stage "${params.stage}": gateway on TRON${broadcast ? '' : ' (dry run)'} ===`);
  console.log(`  deployer  ${hex20ToTron(deployer)}`);
  console.log(`  keeper    ${hex20ToTron(params.keeper)}`);
  console.log(`  mirror    ${params.shareName} (${params.shareSymbol})`);

  const manifest = readManifest(env, params.stage);
  if (manifest.tron) {
    console.log(`\nAlready deployed: gateway ${manifest.tron.gateway} (${manifestFile(env, params.stage)}). Nothing sent.`);
    return;
  }

  if (manifest.tronPending) {
    const pending = manifest.tronPending;
    const outcome = await transactionOutcome(client, pending.deployTx);
    if (outcome === 'success') {
      console.log(`  an earlier run sent ${pending.deployTx}, and it succeeded`);
      if (broadcast) await record(client, env, manifest);
      else console.log('\nDry run: the record was left as it is. Run with TRON_ENTRY_BROADCAST=yes to complete it.');
      return;
    }
    if (outcome === 'unknown' && Date.now() - pending.sentAt < PENDING_EXPIRES_MS) {
      throw new Error(`an earlier run sent ${pending.deployTx} and it is not in a block yet; run this again in a few minutes`);
    }
    console.log(`  an earlier run sent ${pending.deployTx}; it ${outcome === 'failed' ? 'failed' : 'was never included'}`);
    if (broadcast) {
      delete manifest.tronPending;
      writeManifest(env, manifest);
    }
  }

  requireAll(
    'deBridge on TRON is not what this stage is configured for',
    checkTronEnvironment(await observeTronDeBridge(client), await observeUsdtDecimals(client)),
  );
  console.log('  ✓ deBridge on TRON and USDT are as configured');

  const built = artifact('TronGateway');
  const args = gatewayConstructor(deployer, params);
  const simulation = await simulateDeployment(client, built.bytecode, args, deployer);
  // Immutables are filled in at deployment, so the code can only be compared by size.
  if (bytes(simulation.runtime) !== bytes(built.deployedBytecode)) {
    throw new Error('the simulated deployment leaves code of another size than the compiled gateway');
  }
  const price = await energyPrice(client);
  const worstCase = requireFeeLimit(simulation.energy, price, params.feeLimit);
  const funds = await balance(client, deployer);
  console.log(`  ✓ the deployment executes: ${simulation.energy} energy, at most ${worstCase / 1e6} TRX at ${price} sun`);
  console.log(`  deployer balance ${funds / 1e6} TRX, fee limit ${params.feeLimit / 1e6} TRX`);

  if (!broadcast) {
    console.log('\nDry run: nothing was signed or sent. Send with TRON_ENTRY_BROADCAST=yes.');
    return;
  }
  if (funds < worstCase) {
    throw new Error(`the deployer holds ${funds / 1e6} TRX; the deployment may burn up to ${worstCase / 1e6} TRX`);
  }

  const sent = await deploy(client, {
    // The node accepts contract names of at most 32 bytes, so the stage is not part of it.
    name: 'TronGateway',
    abi: built.abi,
    bytecode: built.bytecode,
    args,
    feeLimit: params.feeLimit,
    userFeePercentage: params.userFeePercentage,
    originEnergyLimit: params.originEnergyLimit,
  });
  manifest.tronPending = {
    deployer: hex20ToTron(deployer),
    deployTx: sent.txid,
    gatewayHex: sent.address,
    sentAt: Date.now(),
  };
  writeManifest(env, manifest);
  console.log(`  sent ${sent.txid}; the gateway will be ${hex20ToTron(sent.address)}`);
  await confirmed(client, sent.txid);
  await record(client, env, manifest);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
}
