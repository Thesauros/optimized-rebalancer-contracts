/**
 * Phase 3 of a TRON entry stage: bind the gateway on TRON to the stage's
 * connector on Base. From this transaction on the stage is live, within the
 * deposit limits set in phase 2.
 *
 *   npm run tron-entry:pair-tron                              (dry run)
 *   TRON_ENTRY_BROADCAST=yes npm run tron-entry:pair-tron     (sends)
 *
 * The binding is permanent, so it is only made once Base agrees: the recorded
 * connector has code, sits on Base, and is itself bound to this gateway.
 *
 * With `TRON_ENTRY_TRON_OWNER` set, ownership of the gateway is offered to
 * that account afterwards, and it has to accept.
 */
import 'dotenv/config';
import { JsonRpcProvider } from 'ethers';
import { BASE_URL } from '../../network-config';
import {
  BASE,
  broadcastRequested,
  handoverOwner,
  hex20ToTron,
  sameAddress,
  stageName,
  tronPrivateKey,
} from '../../utils/tron-entry-config';
import { GATEWAY_ABI, observeBase } from './observe';
import { printable, readManifest, writeManifest } from './record';
import { connect, read, readOnlyCaller, send } from './tron';

const ZERO = '0x0000000000000000000000000000000000000000';

/** Fee limit of one configuration call. They use a few tens of thousands of energy. */
const CALL_FEE_LIMIT = 100_000_000;

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const stage = stageName(env);
  const newOwner = handoverOwner(env, 'tron');
  const broadcast = broadcastRequested(env);
  const manifest = readManifest(env, stage);
  if (!manifest.tron) throw new Error('no gateway is recorded for this stage: run npm run tron-entry:deploy-tron first');
  if (!manifest.base) throw new Error('no connector is recorded for this stage: run npm run tron-entry:deploy-base first');
  const gateway = manifest.tron.gatewayHex;
  const connector = manifest.base.connector;

  console.log(`\n=== TRON entry stage "${stage}": binding the gateway${broadcast ? '' : ' (dry run)'} ===`);
  console.log(`  gateway    ${manifest.tron.gateway}`);
  console.log(`  connector  ${connector} (recorded on ${manifest.base.network})`);

  const provider = new JsonRpcProvider(BASE_URL, BASE.chainId, { staticNetwork: true });
  try {
    const base = await observeBase(provider, connector);
    if (!base.connector.hasCode) throw new Error(`there is no contract at ${connector} on Base`);
    if (!sameAddress(base.connector.peer, gateway)) {
      throw new Error(
        `the connector on Base is bound to ${base.connector.peer}, not to this gateway; ` +
          'the gateway must not be bound to it',
      );
    }
  } finally {
    provider.destroy();
  }
  console.log('  ✓ the connector on Base is bound to this gateway');

  const client = broadcast
    ? connect(env, { privateKey: tronPrivateKey(env) })
    : connect(env, { caller: readOnlyCaller(env) });
  const me = client.signer ?? client.caller;
  const owner: string = (await read(client, gateway, GATEWAY_ABI, 'owner'))[0];
  const mine = sameAddress(owner, me);
  const missing: string[] = [];

  const peer: string = (await read(client, gateway, GATEWAY_ABI, 'peer'))[0];
  if (sameAddress(peer, ZERO)) {
    if (!mine) throw new Error(`the gateway is not bound and its owner is ${hex20ToTron(owner)}, not ${hex20ToTron(me)}`);
    if (broadcast) {
      manifest.tron.pairTx = await send(client, gateway, GATEWAY_ABI, 'setPeer', [connector], CALL_FEE_LIMIT);
      writeManifest(env, manifest);
      console.log(`  ✓ gateway.setPeer(${connector})  ${manifest.tron.pairTx}`);
    } else {
      missing.push(`setPeer(${connector})`);
    }
  } else if (sameAddress(peer, connector)) {
    console.log('  the gateway is already bound to the connector');
  } else {
    throw new Error(`the gateway is bound to ${peer}, not to this stage's connector; the binding is permanent`);
  }

  if (newOwner && !sameAddress(owner, newOwner)) {
    const pending: string = (await read(client, gateway, GATEWAY_ABI, 'pendingOwner'))[0];
    if (!sameAddress(pending, newOwner)) {
      if (!mine) throw new Error(`the gateway's owner is ${hex20ToTron(owner)}; only it can offer ownership`);
      if (broadcast) {
        const txid = await send(client, gateway, GATEWAY_ABI, 'transferOwnership', [newOwner], CALL_FEE_LIMIT);
        console.log(`  ✓ gateway.transferOwnership(${hex20ToTron(newOwner)})  ${txid}`);
      } else {
        missing.push(`transferOwnership(${hex20ToTron(newOwner)})`);
      }
    }
    if (broadcast) {
      console.log(`  ! ${hex20ToTron(newOwner)} has to call acceptOwnership() on the gateway; until then this key owns it`);
    }
  }

  if (!broadcast) {
    console.log(
      missing.length
        ? `\nDry run: nothing was signed or sent. Still to send on the gateway: ${missing.join(', ')}`
        : '\nDry run: nothing was signed or sent, and nothing is missing on TRON.',
    );
    return;
  }
  console.log('\nPhase 3 complete. Next: npm run tron-entry:verify');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(printable(error));
    process.exitCode = 1;
  });
}
