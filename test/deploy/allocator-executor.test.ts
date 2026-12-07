import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Interface, id } from 'ethers';
import { AUTHORIZED, TARGETS, assertAuthorized, grantRequest, parseArgs, type GrantRequest } from '../../scripts/grant-allocator-executor';

const manifest = require('../../deployments/mainnet/crosschain.json');
const access = new Interface(['function grantRole(bytes32,address)', 'function revokeRole(bytes32,address)']);
/** Input of the two transactions that gave the same account the same role on Arbitrum (2026-11-12). */
const ARBITRUM_PRECEDENT = '0x2f2ff15dd8aa0f3194971a2a116679f7c2090f6939c8d4e01a2a8d7e41d55e5351469e630000000000000000000000009b77753b62d179e35c670e6179f577f4399d82fe';
const OTHER = '0x000000000000000000000000000000000000dEaD';

test('the authorization names the manifest contracts, the executor role and one account', () => {
  assert.deepEqual(TARGETS, ['ChainAgent', 'Strategy']);
  assert.equal(AUTHORIZED.chainId, 1n);
  assert.equal(BigInt(manifest.chainId), AUTHORIZED.chainId);
  for (const name of TARGETS) assert.equal(AUTHORIZED.targets[name], manifest.contracts[name]);
  assert.equal(AUTHORIZED.role, id('EXECUTOR_ROLE'));
  assert.notEqual(AUTHORIZED.account.toLowerCase(), AUTHORIZED.signer.toLowerCase());
});

test('each request is grantRole(EXECUTOR_ROLE, allocator) from the governance account, byte for byte the Arbitrum precedent', () => {
  for (const name of TARGETS) {
    const tx = grantRequest(name);
    assert.equal(tx.from, AUTHORIZED.signer);
    assert.equal(tx.to, AUTHORIZED.targets[name]);
    assert.equal(tx.value, 0n);
    assert.equal(tx.data, ARBITRUM_PRECEDENT);
    assert.doesNotThrow(() => assertAuthorized(name, tx));
  }
});

test('anything else is refused', () => {
  const ok = grantRequest('ChainAgent');
  const refused = (name: string, tx: GrantRequest, why: RegExp) => assert.throws(() => assertAuthorized(name, tx), why);
  refused('Timelock', ok, /not one of the authorized targets/);
  refused('toString', ok, /not one of the authorized targets/);
  refused('Strategy', ok, /recipient .* is not the Strategy/);
  refused('ChainAgent', { ...ok, to: manifest.contracts.Timelock }, /recipient .* is not the ChainAgent/);
  refused('ChainAgent', { ...ok, from: OTHER }, /sender .* is not the governance account/);
  refused('ChainAgent', { ...ok, value: 1n }, /carries value/);
  refused('ChainAgent', { ...ok, data: access.encodeFunctionData('revokeRole', [AUTHORIZED.role, AUTHORIZED.account]) }, /not grantRole/);
  refused('ChainAgent', { ...ok, data: access.encodeFunctionData('grantRole', [`0x${'00'.repeat(32)}`, AUTHORIZED.account]) }, /is not EXECUTOR_ROLE/);
  refused('ChainAgent', { ...ok, data: access.encodeFunctionData('grantRole', [id('GUARDIAN_ROLE'), AUTHORIZED.account]) }, /is not EXECUTOR_ROLE/);
  refused('ChainAgent', { ...ok, data: access.encodeFunctionData('grantRole', [AUTHORIZED.role, OTHER]) }, /is not the allocator/);
  refused('ChainAgent', { ...ok, data: access.encodeFunctionData('grantRole', [AUTHORIZED.role, AUTHORIZED.signer]) }, /is not the allocator/);
  refused('ChainAgent', { ...ok, data: '0x' }, /not grantRole/);
});

test('the command line: a dry run by default, a broadcast only with an evidence file', () => {
  assert.deepEqual(parseArgs([]), { broadcast: false, forkTest: false, out: undefined, maxBaseFeeGwei: undefined });
  assert.equal(parseArgs(['--fork-test']).forkTest, true);
  assert.throws(() => parseArgs(['--broadcast']), /--broadcast needs --out/);
  const sent = parseArgs(['--broadcast', '--out', 'evidence.json', '--max-base-fee-gwei', '20']);
  assert.equal(sent.broadcast, true);
  assert.match(sent.out ?? '', /evidence\.json$/);
  assert.equal(sent.maxBaseFeeGwei, '20');
  assert.throws(() => parseArgs(['--broadcast', '--broadcast', '--out', 'e.json']), /given twice/);
  assert.throws(() => parseArgs(['--account', OTHER]), /unsupported argument/);
  assert.throws(() => parseArgs(['--out']), /unsupported argument/);
  assert.throws(() => parseArgs(['--max-base-fee-gwei', 'x']), /must be a number/);
});
