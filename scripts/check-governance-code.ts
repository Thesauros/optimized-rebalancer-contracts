/**
 * Read-only check for CFG-1: the governance EOA must carry no code (no EIP-7702 delegation)
 * on any chain that has a cross-chain deployment manifest (deployments/<network>/crosschain.json).
 *
 * Usage:
 *   node --require ts-node/register/transpile-only scripts/check-governance-code.ts
 *   ... [--address 0x...] [--chains base,arbitrum,mainnet] [--json]
 *
 * RPC per network: BASE_RPC_URL, ARBITRUM_RPC_URL, ETHEREUM_RPC_URL from .env, falling back to
 * public endpoints. URLs are never printed. Exit code 0 only if code == 0x on every chain.
 * No signer is created; the script only calls eth_getCode, eth_getTransactionCount, eth_chainId.
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { JsonRpcProvider, getAddress } from 'ethers';

dotenv.config();

const GOVERNANCE = '0xafA9ed53c33bbD8DE300481ce150dB3D35738F9D';

const RPC: Record<string, { env: string; fallback: string }> = {
  base: { env: 'BASE_RPC_URL', fallback: 'https://mainnet.base.org' },
  arbitrum: { env: 'ARBITRUM_RPC_URL', fallback: 'https://arb1.arbitrum.io/rpc' },
  mainnet: { env: 'ETHEREUM_RPC_URL', fallback: 'https://ethereum-rpc.publicnode.com' },
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function manifests(): { network: string; chainId: number }[] {
  const dir = path.join(__dirname, '..', 'deployments');
  return fs
    .readdirSync(dir)
    .filter((n) => fs.existsSync(path.join(dir, n, 'crosschain.json')))
    .map((n) => {
      const m = JSON.parse(fs.readFileSync(path.join(dir, n, 'crosschain.json'), 'utf8'));
      return { network: String(m.network ?? n), chainId: Number(m.chainId) };
    });
}

async function main() {
  const address = getAddress(arg('--address') ?? GOVERNANCE);
  const only = arg('--chains')?.split(',');
  const json = process.argv.includes('--json');

  const chains = manifests().filter((c) => !only || only.includes(c.network));
  if (chains.length === 0) throw new Error('no chains selected');

  const results = [];
  for (const c of chains) {
    const cfg = RPC[c.network];
    if (!cfg) throw new Error(`no RPC mapping for network ${c.network}`);
    const source = process.env[cfg.env] ? cfg.env : 'public fallback';
    const provider = new JsonRpcProvider(process.env[cfg.env] || cfg.fallback, undefined, {
      staticNetwork: true,
    });
    const [chainId, block, code, nonce] = await Promise.all([
      provider.send('eth_chainId', []).then((h: string) => Number(h)),
      provider.getBlockNumber(),
      provider.getCode(address, 'latest'),
      provider.getTransactionCount(address, 'latest'),
    ]);
    if (chainId !== c.chainId) {
      throw new Error(`${c.network}: RPC (${source}) reports chainId ${chainId}, manifest says ${c.chainId}`);
    }
    const delegatedTo = code.startsWith('0xef0100') && code.length === 48 ? getAddress('0x' + code.slice(8)) : null;
    results.push({ network: c.network, chainId, block, rpc: source, code, delegatedTo, nonce, ok: code === '0x' });
  }

  const ok = results.every((r) => r.ok);
  if (json) {
    console.log(JSON.stringify({ address, ok, results }));
  } else {
    console.log(`address ${address}`);
    for (const r of results) {
      const what = r.ok ? 'code == 0x' : r.delegatedTo ? `DELEGATED to ${r.delegatedTo}` : `HAS CODE ${r.code.slice(0, 20)}...`;
      console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.network.padEnd(9)} chainId ${String(r.chainId).padEnd(6)} block ${r.block} nonce ${r.nonce}  ${what}`);
    }
    console.log(ok ? 'all chains: code == 0x' : 'NOT CLEAR on at least one chain');
  }
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  // ethers errors can embed the request URL; strip URLs so API keys never reach the terminal.
  console.error(String(e instanceof Error ? e.message : e).replace(/(https?|wss?):\/\/\S+/g, '<rpc>'));
  process.exit(2);
});
