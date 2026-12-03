/**
 * Monitor: continuous checks over the cross-chain system.
 *
 *   MONITOR_POLL_SECONDS      loop period (default 60)
 *   MONITOR_VERIFY_TICKS      "true" (default) to re-derive every new accepted Tick
 *   MONITOR_WATCH_BALANCES    comma list "label=address" of hot wallets to watch for gas
 *   MONITOR_MIN_GAS_WEI       warn threshold for watched wallets (default 0.005 ETH,
 *                             sized for an L2; MONITOR_MIN_GAS_WEI_<KEY> overrides it
 *                             per chain - Ethereum needs about 0.1 ETH per wallet)
 *   PORT_MONITOR              status port (default 8084)
 *   TELEGRAM_TOKEN, TELEGRAM_CHAT_ID   alerts (same as Rebalance-Engine)
 *
 * Endpoints: /health (503 while any critical check fails; point the existing
 * Rebalance-Engine healthchecker at it), /status (all checks as JSON),
 * /metrics (Prometheus). Alerts fire on every state change and repeat every
 * MONITOR_REPEAT_MINUTES (default 30) while a check stays critical.
 */
import { Contract, formatUnits } from 'ethers';
import path from 'node:path';
import { CHAIN_AGENT, EPOCH_VAULT, ERC20, PROVIDER, STRATEGY, TICK_ACCOUNTANT, TIMELOCK } from './abi';
import { Chain, envNumber, hubOf, identities, loadChains } from './config';
import { checkDeployment } from './checks/deployment';
import { TRANSFER_INDEX_FILE, TransferIndex, openTransferIndex, routesOf, verifyTick } from './snapshot';
import { loadNativeSpokes } from './native';
import { readableTotalAssets, strategyShareValue } from './strategy-value';
import { routeId, routeVersion } from '../../deploy/crosschain/registry';
import { EventCache, log, loop, serveStatus, telegram } from './util';

// governance history is read once and then incrementally: a provider that caps
// eth_getLogs at 100 blocks would otherwise need thousands of requests per pass
const events = new EventCache(process.env.MONITOR_EVENT_CACHE_DIR ?? path.join(path.dirname(TRANSFER_INDEX_FILE), 'monitor-events'));

const SERVICE = 'monitor';
type Severity = 'ok' | 'warn' | 'crit';

export interface Check {
  id: string;
  severity: Severity;
  message: string;
  value?: number;
}

const WAD = 10n ** 18n;
const usd = (v: bigint) => Number(formatUnits(v, 6));

export async function runChecks(chains: Chain[], index: TransferIndex, verified: Map<string, boolean>): Promise<Check[]> {
  const out: Check[] = [];
  const add = (id: string, severity: Severity, message: string, value?: number) => out.push({ id, severity, message, value });
  const hub = hubOf(chains);
  const now = Math.floor(Date.now() / 1000);

  // RPC liveness and head freshness
  for (const c of chains) {
    try {
      const b = await c.provider.getBlock('latest');
      const lag = now - b!.timestamp;
      add(`rpc.${c.key}`, lag > 300 ? 'crit' : lag > 60 ? 'warn' : 'ok', `${c.key} head ${b!.number}, ${lag}s old`, lag);
    } catch (e) {
      add(`rpc.${c.key}`, 'crit', `${c.key} RPC failing: ${String(e).slice(0, 120)}`);
    }
  }

  const accountant = new Contract(hub.manifest.contracts.TickAccountant, TICK_ACCOUNTANT, hub.provider);
  const vault = new Contract(hub.manifest.contracts.EpochVault, EPOCH_VAULT, hub.provider);
  const usdc = new Contract(hub.entry.usdc, ERC20, hub.provider);
  const cfg = await accountant.config();
  const [latestId, latest] = await accountant.latestAccepted();
  const hubNow = (await hub.provider.getBlock('latest'))!.timestamp;

  // Ticks
  const age = hubNow - Number(latest.committedAt);
  const maxAge = Number(cfg.maxTickAge);
  add('tick.age', age > maxAge ? 'crit' : age > maxAge * 0.75 ? 'warn' : 'ok', `latest accepted tick ${latestId} is ${Math.round(age / 60)} min old (max ${maxAge / 60})`, age);
  const quarantined: boolean = await accountant.quarantined();
  const frozen: boolean = await accountant.frozen();
  add('tick.quarantine', quarantined ? 'crit' : 'ok', quarantined ? `tick ${await accountant.lastTickId()} quarantined: settlement frozen until ratify or in-bounds tick` : 'no quarantine');
  add('tick.frozen', frozen && !quarantined ? 'crit' : 'ok', frozen && !quarantined ? 'guardian freeze active' : 'not frozen');
  const flags = Number(latest.flags);
  add('tick.flag.downMove', flags & 1 ? 'warn' : 'ok', flags & 1 ? 'latest tick moved down beyond the deposit threshold: deposit clearing waits' : 'ok');
  add('tick.flag.overdue', flags & 2 ? 'crit' : 'ok', flags & 2 ? 'overdue in-flight transfers: entries and hub sends halted' : 'ok');
  add('tick.flag.inFlight', flags & 4 ? 'warn' : 'ok', flags & 4 ? 'in-flight above limit: hub sends halted' : 'ok');
  const [up, down] = await accountant.buckets();
  for (const [name, b] of [['up', up], ['down', down]] as const) {
    const level = Math.min(Number(b.capacity), Number(b.level) + (hubNow - Number(b.updatedAt)) * Number(b.refillPerSecond));
    const pct = (level / Number(b.capacity)) * 100;
    add(`tick.bucket.${name}`, pct < 10 ? 'warn' : 'ok', `${name} bucket ${pct.toFixed(0)}% available`, pct);
  }
  add('tick.rate', 'ok', `bid ${Number((BigInt(latest.rateBid) * 1_000_000n) / WAD) / 1e6}, nav ${usd(BigInt(latest.navBid)).toFixed(2)} USDC`, Number(BigInt(latest.navBid) / 1_000_000n));

  // Independent re-derivation of every committed tick, not only the latest: a
  // tick committed while the monitor was down, or superseded before a pass ran,
  // is still checked. Bounded per pass so a long backlog cannot stall the loop;
  // a failed verdict stays critical until the process restarts.
  if (process.env.MONITOR_VERIFY_TICKS !== 'false') {
    const lastId = Number(await accountant.lastTickId());
    const perPass = envNumber('MONITOR_VERIFY_PER_PASS', 5);
    const backlog = envNumber('MONITOR_VERIFY_BACKLOG', 50);
    let done = 0;
    for (let id = Math.max(1, lastId - backlog + 1); id <= lastId && done < perPass; id++) {
      const key = id.toString();
      if (verified.has(key)) continue;
      done++;
      try {
        const r = await verifyTick(chains, index, BigInt(id));
        verified.set(key, r.ok);
        if (!r.ok) log(SERVICE, 'tick verification failed', { tickId: key, mismatches: r.mismatches });
      } catch (e) {
        add(`tick.verify.${key}`, 'warn', `tick ${key} verification error: ${String(e).slice(0, 160)}`);
      }
    }
    const failed = [...verified].filter(([, ok]) => !ok).map(([k]) => k);
    const pending = Math.max(0, Math.min(lastId, backlog) - [...verified.keys()].filter((k) => Number(k) > lastId - backlog).length);
    add(
      'tick.verify',
      failed.length ? 'crit' : 'ok',
      failed.length ? `ticks ${failed.join(',')} do not reproduce` : `last ${Math.min(lastId, backlog) - pending} ticks re-derived identically${pending ? `, ${pending} pending` : ''}`,
    );
  }

  // Agent set: positions are read only from the manifest agents, so an extra
  // agent allowed on-chain would hold value the snapshot never counts
  {
    const allowed = new Map<string, Set<string>>();
    const updates = await events.get(`agents:${hub.key}`, accountant, ['AgentUpdated'], hub.manifest.startBlock, await hub.provider.getBlockNumber());
    for (const ev of updates) {
      const key = ev.args.chainId.toString();
      const set = allowed.get(key) ?? new Set<string>();
      if (ev.args.allowed) set.add(ev.args.agent.toLowerCase());
      else set.delete(ev.args.agent.toLowerCase());
      allowed.set(key, set);
    }
    for (const c of chains) {
      const set = allowed.get(c.chainId.toString()) ?? new Set<string>();
      const want = c.manifest.contracts.ChainAgent.toLowerCase();
      const ok = set.size === 1 && set.has(want);
      add(`agents.${c.key}`, ok ? 'ok' : 'crit', ok ? `${c.key}: exactly the manifest agent is allowed` : `${c.key}: allowed agents [${[...set].join(', ')}], manifest ${want}`);
    }
  }

  // Vault solvency and liquidity
  const [cash, pending, liabilities, reserved] = await vault.accounting();
  const bal: bigint = await usdc.balanceOf(hub.manifest.contracts.EpochVault);
  add('vault.solvency', BigInt(cash) >= BigInt(pending) + BigInt(reserved) ? 'ok' : 'crit', `cash ${usd(cash)} vs pending ${usd(pending)} + reserved ${usd(reserved)}`);
  add('vault.backing', bal >= BigInt(cash) ? 'ok' : 'crit', `USDC balance ${usd(bal)} vs accounted cash ${usd(cash)}`);
  const unfunded = BigInt(liabilities) - BigInt(reserved);
  add('vault.unfunded', unfunded > 0n ? 'warn' : 'ok', `unfunded cleared redemptions ${usd(unfunded)} USDC`, usd(unfunded));

  // Epochs
  const ec = await vault.epochConfig();
  const current: bigint = await vault.currentEpoch();
  const openE = await vault.getEpoch(current);
  const openFor = hubNow - Number(openE.openedAt);
  add('epoch.open', openFor > Number(ec.maxDuration) + 3600 ? 'warn' : 'ok', `epoch ${current} open ${Math.round(openFor / 60)} min (max ${Number(ec.maxDuration) / 60})`, openFor);
  const [nextDeposit, nextRedeem, nextFund] = await vault.cursors();
  for (const [name, cursor] of [['deposits', nextDeposit], ['redeems', nextRedeem]] as const) {
    if (BigInt(cursor) < current) {
      const e = await vault.getEpoch(cursor);
      const waiting = hubNow - Number(e.closedAt);
      add(`epoch.clear.${name}`, waiting > 6 * 3600 ? 'crit' : waiting > 2 * 3600 ? 'warn' : 'ok', `epoch ${cursor} ${name} uncleared for ${Math.round(waiting / 60)} min`, waiting);
    } else add(`epoch.clear.${name}`, 'ok', `${name} cleared up to epoch ${BigInt(current) - 1n}`);
  }
  if (BigInt(nextFund) < BigInt(nextRedeem)) {
    const e = await vault.getEpoch(nextFund);
    const waiting = hubNow - Number(e.closedAt);
    add('epoch.funding', waiting > 72 * 3600 ? 'crit' : waiting > 24 * 3600 ? 'warn' : 'ok', `epoch ${nextFund} redemptions (${usd(BigInt(e.assetsOwed))} USDC) unfunded for ${Math.round(waiting / 3600)} h`, waiting);
  } else add('epoch.funding', 'ok', 'all cleared redemptions funded');

  // Pauses
  const pausedDomains: number[] = [];
  for (let d = 0; d < 6; d++) if (await vault.paused(d)) pausedDomains.push(d);
  add('vault.paused', pausedDomains.length ? 'warn' : 'ok', pausedDomains.length ? `vault domains paused: ${pausedDomains.join(',')}` : 'no vault pauses');

  // Transfers in flight
  await index.sync(chains);
  let inFlightTotal = 0n;
  let oldest = 0;
  const maxTransit = Number(cfg.maxTransit);
  // AUDIT-OPS-1: a transfer is delivered only by the receipt that matches it; any
  // other receipt is a forged or misrouted BridgeIn (the AUDIT-C01 signature)
  const natives = loadNativeSpokes();
  const routes = routesOf(chains, natives);
  const deliveries = index.deliveries(routes);
  const strays = index.unmatchedReceipts(routes);
  add(
    'transfer.strayReceipts',
    strays.length ? 'crit' : 'ok',
    strays.length
      ? `${strays.length} BridgeIn without a matching BridgeOut (forged/misrouted): ${strays.map((r) => `${r.transferId.slice(0, 10)}@${r.chainKey}`).join(', ')}`
      : 'every receipt matches its send',
    strays.length,
  );
  for (const [id, s] of index.sent) {
    if (deliveries.has(id)) continue;
    const src = chains.find((c) => c.key === s.chainKey);
    let sentAt: number;
    let outstanding: bigint;
    if (src) {
      const agent = new Contract(src.manifest.contracts.ChainAgent, CHAIN_AGENT, src.provider);
      const rec = await agent.getSent(id);
      sentAt = Number(rec.sentAt);
      outstanding = BigInt(rec.amount) - BigInt(rec.writtenDown);
    } else {
      // AUDIT-OPS-7: a native (Solana) source is read through its spoke, not `chains`
      const native = natives.find((n) => n.key === s.chainKey);
      if (!native) {
        add(`transfer.${id.slice(0, 10)}`, 'warn', `transfer ${id} from unconfigured source ${s.chainKey}`);
        continue;
      }
      const ref = await native.referenceAt(now);
      const f = await native.sentAt(id, Number(ref.blockNumber));
      sentAt = Number(f.sentAt);
      outstanding = f.amountSent - f.writtenDown;
    }
    const ageS = now - sentAt;
    inFlightTotal += outstanding;
    oldest = Math.max(oldest, ageS);
    if (ageS > maxTransit) add(`transfer.${id.slice(0, 10)}`, ageS > 4 * maxTransit ? 'crit' : 'warn', `transfer ${id} from ${s.chainKey} undelivered for ${Math.round(ageS / 60)} min`, ageS);
  }
  add('transfer.inFlight', 'ok', `${usd(inFlightTotal)} USDC in flight, oldest ${Math.round(oldest / 60)} min`, usd(inFlightTotal));

  // Per chain: strategy health, exposure, route buckets, pauses
  for (const c of chains) {
    const agent = new Contract(c.manifest.contracts.ChainAgent, CHAIN_AGENT, c.provider);
    const strategy = new Contract(c.manifest.contracts.Strategy, STRATEGY, c.provider);
    // Actions.Withdraw blocks deallocate, hence recalls, epoch funding and every
    // queued redemption; ADMIN can set it instantly (threat model T27)
    const [depositPaused, withdrawPaused]: boolean[] = [await strategy.paused(0), await strategy.paused(1)];
    add(
      `strategy.${c.key}.paused`,
      withdrawPaused ? 'crit' : depositPaused ? 'warn' : 'ok',
      withdrawPaused ? `${c.key} strategy WITHDRAW paused: recalls and all queued redemptions are blocked` : depositPaused ? `${c.key} strategy deposits paused` : `${c.key} strategy not paused`,
    );
    // one block for every strategy read: a view that starts failing between two
    // calls would otherwise make totalAssets() revert and abort the whole pass
    const at = { blockTag: await c.provider.getBlockNumber() };
    const healthy: boolean = await strategy.providersHealthy(at);
    if (!healthy) {
      // totalAssets() reverts on the current Rebalancer; name what fails instead
      const { blocked, readable } = await strategyShareValue(strategy, 0n, at.blockTag);
      const failing = (readable ?? (await readableTotalAssets(strategy, at.blockTag))).failing;
      add(
        `strategy.${c.key}.health`,
        'crit',
        `${c.key} strategy provider view failing (${failing.join(', ') || 'provider not identified'}): deposits refused` +
          (blocked ? ', withdrawals, deallocations and queued redemptions revert' : '') +
          '; NAV values the strategy at its readable lower bound',
      );
    } else {
      add(`strategy.${c.key}.health`, 'ok', `${c.key} strategy providers healthy`);
      const total: bigint = await strategy.totalAssets(at);
      if (total > 0n) {
        for (const p of (await strategy.getProviders(at)) as string[]) {
          const cap = Number(await strategy.getProviderCap(p, at));
          if (cap === 0) continue;
          let balance = 0n;
          try {
            balance = await new Contract(p, PROVIDER, c.provider).getDepositBalance(c.manifest.contracts.Strategy, c.manifest.contracts.Strategy, at);
          } catch {
            continue;
          }
          const bps = Number((balance * 10_000n) / total);
          add(`strategy.${c.key}.cap.${p.slice(0, 8)}`, bps > cap ? 'warn' : 'ok', `${c.key} provider ${p} at ${bps} bps of strategy (cap ${cap})`, bps);
        }
      }
    }
    for (const [peerKey, peer] of chains.filter((x) => x.key !== c.key).map((x) => [x.key, x] as const)) {
      const route = await agent.getRoute(routeId(c.chainId, peer.chainId, routeVersion(c.entry, peer.chainId)));
      if (route.adapter === '0x0000000000000000000000000000000000000000') continue;
      const level = Math.min(Number(route.capacity), Number(route.level) + (now - Number(route.updatedAt)) * Number(route.refillPerSecond));
      const pct = Number(route.capacity) === 0 ? 0 : (level / Number(route.capacity)) * 100;
      add(`route.${c.key}.${peerKey}`, !route.enabled ? 'warn' : pct < 10 ? 'warn' : 'ok', `${c.key}->${peerKey} route ${route.enabled ? 'enabled' : 'DISABLED'}, bucket ${pct.toFixed(0)}%`, pct);
    }
    const agentPaused: number[] = [];
    for (const d of [0, 1]) if (await agent.paused(d)) agentPaused.push(d);
    add(`agent.${c.key}.paused`, agentPaused.length ? 'warn' : 'ok', agentPaused.length ? `${c.key} agent domains paused: ${agentPaused.join(',')}` : `${c.key} agent not paused`);
  }

  // Governance integrity and pending timelock actions
  for (const c of chains) {
    if (c.manifest.profile === 'stand') {
      add(`governance.${c.key}.standMode`, 'warn', `${c.key} runs the STAND profile: one EOA holds governance and roles; limits are stand-sized. Rotate (06-rotate-governance) before real TVL.`);
    }
  }
  const ids = identities();
  const manifests = Object.fromEntries(chains.map((c) => [c.key, c.manifest]));
  const networks = Object.fromEntries(chains.map((c) => [c.key, c.entry]));
  for (const c of chains) {
    if (ids.safe) {
      const results = await checkDeployment(c.provider, c.key, c.manifest, manifests, ids, networks, 'monitor');
      const failed = results.filter((r) => !r.ok);
      add(`governance.${c.key}`, failed.length ? 'crit' : 'ok', failed.length ? `${c.key}: ${failed.map((f) => `${f.label} (${f.detail})`).join('; ').slice(0, 400)}` : `${c.key}: ${results.length} deployment checks pass`);
    }
    const tl = new Contract(c.manifest.contracts.Timelock, TIMELOCK, c.provider);
    const head = await c.provider.getBlockNumber();
    const from = Math.max(c.manifest.startBlock, head - envNumber('MONITOR_TIMELOCK_LOOKBACK_BLOCKS', 500_000));
    const history = (await events.get(`timelock:${c.key}`, tl, ['Queued', 'Executed', 'Cancelled'], from, head)).filter((e) => e.blockNumber >= from);
    const done = new Set(history.filter((e) => e.eventName !== 'Queued').map((e) => e.args.txId));
    const open = history.filter((q) => q.eventName === 'Queued' && !done.has(q.args.txId));
    add(`timelock.${c.key}`, open.length ? 'warn' : 'ok', open.length ? `${c.key}: ${open.length} queued governance tx: ${open.map((q) => `${q.args.signature}@${q.args.target} eta ${new Date(Number(q.args.timestamp) * 1000).toISOString()}`).join('; ')}` : `${c.key}: no queued governance tx`);
  }

  // Hot wallet gas. The threshold is per chain because the cost of running out is
  // not the same everywhere: one Ethereum strategy operation is 2.4-3.9 M gas
  // (0.005-0.02 ETH at 2-5 gwei) and the relayer pays L1 gas to deliver every CCTP
  // transfer, while a Base or Arbitrum operation costs a fraction of a cent. One
  // global value sized for the L2s never fires on Ethereum, so the wallet runs dry
  // silently and transfers sit in flight past maxTransit.
  // MONITOR_MIN_GAS_WEI_<KEY> overrides MONITOR_MIN_GAS_WEI for one chain.
  const minGasFor = (c: Chain) => BigInt(process.env[`MONITOR_MIN_GAS_WEI_${c.key.toUpperCase()}`] || process.env.MONITOR_MIN_GAS_WEI || '5000000000000000');
  for (const item of (process.env.MONITOR_WATCH_BALANCES ?? '').split(',').filter(Boolean)) {
    const [label, address] = item.includes('=') ? item.split('=') : [item, item];
    for (const c of chains) {
      const b = await c.provider.getBalance(address);
      add(`gas.${label}.${c.key}`, b < minGasFor(c) ? 'warn' : 'ok', `${label} on ${c.key}: ${formatUnits(b, 18)} ETH`, Number(formatUnits(b, 18)));
    }
  }
  return out;
}

async function main() {
  const chains = loadChains();
  const index = await openTransferIndex(chains, undefined, true);
  const verified = new Map<string, boolean>();
  let checks: Check[] = [];
  let lastPass = 0;
  let lastError = '';
  const previous = new Map<string, Severity>();
  const lastAlert = new Map<string, number>();
  const repeatMs = envNumber('MONITOR_REPEAT_MINUTES', 30) * 60_000;

  serveStatus(SERVICE, envNumber('PORT_MONITOR', 8084), {
    healthy: () => lastError === '' && Date.now() - lastPass < 10 * 60_000 && !checks.some((c) => c.severity === 'crit'),
    status: () => ({ lastPass: new Date(lastPass).toISOString(), lastError, checks }),
    metrics: () => {
      const sev = { ok: 0, warn: 1, crit: 2 };
      const lines = ['# HELP thesauros_check_severity 0 ok, 1 warn, 2 crit', '# TYPE thesauros_check_severity gauge'];
      for (const c of checks) lines.push(`thesauros_check_severity{check="${c.id}"} ${sev[c.severity]}`);
      lines.push('# HELP thesauros_check_value numeric value of the check', '# TYPE thesauros_check_value gauge');
      for (const c of checks) if (c.value !== undefined && Number.isFinite(c.value)) lines.push(`thesauros_check_value{check="${c.id}"} ${c.value}`);
      return lines.join('\n') + '\n';
    },
  });

  await loop(SERVICE, envNumber('MONITOR_POLL_SECONDS', 60) * 1000, async () => {
    try {
      checks = await runChecks(chains, index, verified);
      const seen = new Set<string>();
      for (const c of checks) {
        seen.add(c.id);
        const before = previous.get(c.id) ?? 'ok';
        const repeat = c.severity === 'crit' && Date.now() - (lastAlert.get(c.id) ?? 0) > repeatMs;
        if (c.severity !== before || repeat) {
          const icon = c.severity === 'crit' ? '🔴' : c.severity === 'warn' ? '🟠' : '✅';
          if (c.severity !== 'ok' || before !== 'ok') await telegram(`${icon} [thesauros crosschain] ${c.id}\n${c.message}`);
          lastAlert.set(c.id, Date.now());
        }
        previous.set(c.id, c.severity);
      }
      for (const [id, sev] of previous) if (!seen.has(id) && sev !== 'ok') {
        await telegram(`✅ [thesauros crosschain] ${id} resolved`);
        previous.set(id, 'ok');
      }
      if (process.argv.includes('--once')) console.log(JSON.stringify(checks, null, 2));
      lastPass = Date.now();
      lastError = '';
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      throw e;
    }
  });
}

if (require.main === module) {
  main().catch((e) => {
    log(SERVICE, 'fatal', { error: String(e) });
    process.exit(1);
  });
}
