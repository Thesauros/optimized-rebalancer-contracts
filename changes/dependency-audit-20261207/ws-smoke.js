// Exercises one installed copy of the `ws` package. Loopback sockets only.
//
//   node ws-smoke.js <ws package dir> <capped|uncapped> [<ethers package dir>]
//
// A: a message round trip, then five spaced pings, each answered by a pong.
// B: the case of GHSA-37g9-w4hg-h9qr: a burst of pings that arrives in one
//    write. A patched ws caps the automatic pongs that are pending and drops
//    the connection ("capped"). An affected ws answers every ping
//    ("uncapped"). The second argument says which of the two is expected.
// C: with an ethers package given, a JSON-RPC round trip through
//    ethers.WebSocketProvider, and which copy of ws that ethers loads.
//
// From the repository root, after `npm ci` in both trees:
//   node changes/dependency-audit-20261207/ws-smoke.js ops/node_modules/ws capped ops/node_modules/ethers
//   node changes/dependency-audit-20261207/ws-smoke.js node_modules/ethers/node_modules/ws capped node_modules/ethers
//   node changes/dependency-audit-20261207/ws-smoke.js node_modules/ws capped
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const [wsArg, expectation, ethersArg] = process.argv.slice(2);
if (!wsArg || !['capped', 'uncapped'].includes(expectation)) {
  console.error('usage: node ws-smoke.js <ws package dir> <capped|uncapped> [<ethers package dir>]');
  process.exit(2);
}
const wsDir = path.resolve(wsArg);
const ethersDir = ethersArg ? path.resolve(ethersArg) : null;
const WebSocket = require(wsDir);
const { version } = require(path.join(wsDir, 'package.json'));

const BURST = 2000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const once = (emitter, event) => new Promise((resolve) => emitter.once(event, (...args) => resolve(args)));

function listen(onConnection) {
  return new Promise((resolve) => {
    const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 }, () => resolve(wss));
    wss.on('connection', onConnection);
  });
}

// A client and the server's end of the same connection. The server echoes.
async function pair() {
  let serverEnd;
  const wss = await listen((socket) => {
    serverEnd = socket;
    socket.on('message', (message) => socket.send(message.toString()));
    socket.on('error', () => {});
  });
  const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
  client.on('error', () => {});
  await once(client, 'open');
  return { wss, client, serverEnd };
}

async function roundTripAndSpacedPings() {
  const { wss, client, serverEnd } = await pair();
  client.send('hello');
  const [message] = await once(client, 'message');
  assert.strictEqual(message.toString(), 'hello');

  let pongs = 0;
  serverEnd.on('pong', () => pongs++);
  for (let i = 0; i < 5; i++) {
    serverEnd.ping(Buffer.from(String(i)));
    await sleep(25);
  }
  await sleep(150);
  assert.strictEqual(pongs, 5, 'every spaced ping is answered');
  assert.strictEqual(client.readyState, WebSocket.OPEN, 'the connection stays open');
  client.terminate();
  wss.close();
  return 'round trip ok; 5 of 5 spaced pings answered; connection open';
}

async function pingBurst() {
  const { wss, client, serverEnd } = await pair();
  let pongs = 0;
  let dropped = false;
  serverEnd.on('pong', () => pongs++);
  client.once('close', () => { dropped = true; });

  // Corked, so the frames leave in one write and reach the client together.
  serverEnd._socket.cork();
  for (let i = 0; i < BURST; i++) serverEnd.ping();
  serverEnd._socket.uncork();
  for (let waited = 0; waited < 2000 && !dropped && pongs < BURST; waited += 50) await sleep(50);
  await sleep(100);

  if (expectation === 'capped') {
    assert.ok(dropped, 'a patched ws drops the connection');
    assert.ok(pongs < BURST, 'a patched ws does not answer the whole burst');
  } else {
    assert.ok(!dropped, 'an affected ws keeps the connection');
    assert.strictEqual(pongs, BURST, 'an affected ws answers the whole burst');
  }
  client.terminate();
  wss.close();
  return `${BURST} pings in one burst: ${dropped ? 'client dropped the connection' : 'connection kept'}; ${pongs} pongs came back`;
}

async function ethersRoundTrip() {
  const { ethers } = require(ethersDir);
  // The copy of ws that this ethers loads: walk up from its entry file.
  let dir = path.dirname(require.resolve('ws', { paths: [ethersDir] }));
  while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
  const loaded = require(path.join(dir, 'package.json')).version;
  assert.strictEqual(dir, wsDir, 'ethers loads the copy of ws under test');

  const results = { eth_chainId: '0x2105', eth_blockNumber: '0x10' };
  const answer = (request) => ({ jsonrpc: '2.0', id: request.id, result: results[request.method] ?? null });
  const wss = await listen((socket) => {
    socket.on('message', (raw) => {
      const body = JSON.parse(raw.toString());
      socket.send(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
    });
  });
  const provider = new ethers.WebSocketProvider(`ws://127.0.0.1:${wss.address().port}`);
  const network = await provider.getNetwork();
  const block = await provider.getBlockNumber();
  assert.strictEqual(network.chainId, 8453n);
  assert.strictEqual(block, 16);
  await provider.destroy();
  wss.close();
  return `ethers ${ethers.version} over ws ${loaded}: chain id and block number read back`;
}

(async () => {
  console.log(`ws ${version}, expected ${expectation}`);
  console.log('  A:', await roundTripAndSpacedPings());
  console.log('  B:', await pingBurst());
  if (ethersDir) console.log('  C:', await ethersRoundTrip());
  process.exit(0);
})().catch((error) => {
  console.log('  FAILED:', error && error.message ? error.message : error);
  process.exit(1);
});
