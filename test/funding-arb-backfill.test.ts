import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import type { FundingArbVenueId } from '../src/funding-arb/types.ts';
import type { PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';

const NOW = Date.UTC(2026, 11, 15);
const DAY = 86_400_000;
const PERIOD = DAY / 3;

function quote(base: string, exchange = 'binance', listedAt = NOW - 60 * DAY) {
  const symbol = base + 'USDT';
  return {
    exchange, base, symbol, listedAt, quoteCurrency: 'USDT', historyIdentity: exchange + ':' + symbol,
    fundingIntervalHours: 8, nextFundingAt: NOW + PERIOD, fundingAt: NOW - 1_000, fundingRate: 0.0001,
  };
}

function history(q: ReturnType<typeof quote>, days = 32): PerpetualFundingLeg {
  const from = NOW - days * DAY;
  return {
    exchange: q.exchange, symbol: q.symbol, key: q.exchange + ':' + q.symbol, identity: q.historyIdentity,
    listedAt: q.listedAt, status: 'ready', error: '', fetchedAt: NOW, freshUntil: NOW + PERIOD,
    coverage: { from, to: NOW }, schedule: { interval: PERIOD, anchor: NOW },
    records: Array.from({ length: days * 3 + 1 }, (_, i) => ({ time: from + i * PERIOD, rate: 0 })),
  };
}

function market(t: TestContext, quotes: FundingArbRawPerpetualQuote[], ...cached: PerpetualFundingLeg[]) {
  const legs = new Map(cached.map(leg => [leg.key, leg]));
  const timing = { speed: null as number | null, cooldownUntil: 0, stalled: false };
  const progress = { legs, venues: new Map([['binance', timing]]) };
  const monitor = { now: NOW, running: true, historyReads: 0 };
  const feed = createFundingArbFeed({
    now: () => monitor.now, asyncHydrate: false, enableExternalFallback: false,
    perpetual: () => ({
      running: () => monitor.running, liveQuotes: () => quotes, fundingProgress: () => progress,
      async fundingHistory() {
        monitor.historyReads++;
        return { schemaVersion: 1, generatedAt: monitor.now, legs: {} };
      },
    }),
  });
  t.after(() => feed.close());
  const row = (id: FundingArbVenueId = 'binance') => feed.stateView().backfill.venues.find(v => v.id === id)!;
  return { feed, row, legs, timing, monitor };
}

test('回补范围取筛选前的有效合约，单所计入、重复腿只计一次，淘汰后立即移出队列', t => {
  const btc = quote('BTC'), solo = quote('SOLO'), stale = quote('OLD');
  const { feed, row, legs, monitor } = market(t, [
    btc, quote('BTC', 'bybit'), quote('BTC', 'okx'), quote('K', 'kraken'),
    { ...btc, symbol: 'BTCUSDC', quoteCurrency: 'USDC' },
    solo, { ...solo, base: 'ALIAS' }, { ...stale, fundingAt: NOW - 301_000 },
  ], history(btc), history(solo), history(stale));

  const all = feed.stateView();
  const filtered = feed.stateView({ venue: 'gate', search: 'NONE', pageSize: 1 });
  assert.ok(all.rows.length > 0);
  assert.equal(filtered.rows.length, 0);
  assert.deepEqual(filtered.backfill, all.backfill);
  assert.equal(all.backfill.venues.length, 12);
  assert.equal(all.backfill.available, true);
  assert.partialDeepStrictEqual(row(), { market: 2, queued: 2, scanned: 2, covered30d: 2, progress: 1 });
  assert.equal(row('bybit').status, 'unqueued');
  assert.equal(row('gate').status, 'offline');
  assert.equal(row('kraken').status, 'unsupported');
  assert.equal(row('variational').status, 'unsupported');
  legs.delete(solo.historyIdentity);
  assert.partialDeepStrictEqual(row(), { market: 2, queued: 1, covered30d: 1 });
  assert.equal(monitor.historyReads, 0, '读取进度不应触发历史登记');
});

test('合约换身份、重新上市或身份未核实时，不沿用同名合约的旧历史', t => {
  const a = quote('A'), b = quote('B'), c = quote('C'), d = quote('D');
  const { row } = market(t, [
    { ...a, historyIdentity: 'new' }, { ...b, listedAt: NOW - DAY }, { ...c, historyIdentity: null }, d,
  ], history(a), history(b), history(c), { ...history(d), status: 'unsupported' });
  assert.partialDeepStrictEqual(row(), {
    market: 4, queued: 0, unsupported: 1, covered30d: 0, status: 'unqueued', progress: null, etaMs: null,
  });
});

test('恰好 720 小时的零费率记录可用，32 天查完仍须校验前置记录、缺口、末笔与时效', t => {
  const btc = quote('BTC'), full = history(btc);
  const { row, legs } = market(t, [btc], history(btc, 30));
  assert.partialDeepStrictEqual(row(), { covered30d: 1, scanned: 0, progress: 30 / 32 });
  legs.set(full.key, full);
  assert.partialDeepStrictEqual(row(), { covered30d: 1, scanned: 1, status: 'scanned' });
  const invalid: Record<string, Partial<PerpetualFundingLeg>> = {
    空记录: { records: [] },
    无前置: { records: full.records.filter(r => r.time > NOW - 30 * DAY) },
    中间缺口: { records: full.records.filter(r => r.time !== NOW - DAY) },
    缺末笔: { records: full.records.slice(0, -1) },
    过期: { freshUntil: NOW - 1 },
    读取失败: { error: 'timeout' },
  };
  for (const [reason, patch] of Object.entries(invalid)) {
    legs.set(full.key, { ...full, ...patch });
    assert.partialDeepStrictEqual(row(), { covered30d: 0, scanned: 1, progress: 1, etaMs: null }, reason);
  }
});

test('按上市以来的目标跨度加权，估时排除失败与未入队合约，限流、停滞、旧快照和停采均撤下估时', t => {
  const btc = quote('BTC'), recent = quote('NEW', 'binance', NOW - 4 * DAY), failed = quote('ERR');
  const { row, feed, legs, timing, monitor } = market(t, [btc, recent, failed, quote('IDLE')],
    history(btc, 8), history(recent, 2), { ...history(failed, 4), status: 'error', error: 'timeout' });
  assert.partialDeepStrictEqual(row(), {
    market: 4, queued: 3, failed: 1, progress: 14 / 68, status: 'measuring', etaMs: null,
  });
  timing.speed = DAY / 1_000; // 每秒向前补一天，正常队列余 24 + 2 天
  assert.partialDeepStrictEqual(row(), { status: 'running', etaMs: 26_000 });
  timing.cooldownUntil = NOW + 1_000;
  assert.partialDeepStrictEqual(row(), { status: 'cooldown', etaMs: null });
  monitor.now += 1_000;
  timing.stalled = true;
  assert.partialDeepStrictEqual(row(), { status: 'stalled', etaMs: null });
  timing.stalled = false;
  legs.set(recent.historyIdentity, history(recent, 4));
  assert.partialDeepStrictEqual(row(), { scanned: 1, covered30d: 0, scannedWithout30d: 1, etaMs: 24_000 });
  monitor.now = NOW + 90_001;
  assert.partialDeepStrictEqual(row(), { status: 'stale', etaMs: null });
  monitor.running = false;
  assert.equal(feed.stateView().backfill.available, false);
  assert.partialDeepStrictEqual(row(), { status: 'unavailable', etaMs: null });
});
