import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fundingBackfill } from '../src/funding-arb/backfill.ts';
import { createFundingArbFeed } from '../src/funding-arb/feed.ts';
import { buildFundingArbSnapshot, type FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import type { FundingArbVenueId } from '../src/funding-arb/types.ts';
import type { PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';
import type { FundingArchiveProgress } from '../src/vendor/perpetual-funding-history-service.mjs';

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
  assert.partialDeepStrictEqual(row(), { market: 2, queued: 1, covered30d: 1, progress: 0.5 });
  assert.equal(monitor.historyReads, 0, '读取进度不应触发历史登记');
});

test('合约换身份、重新上市或身份未核实时，不沿用同名合约的旧历史', t => {
  const a = quote('A'), b = quote('B'), c = quote('C'), d = quote('D');
  const { row } = market(t, [
    { ...a, historyIdentity: 'new' }, { ...b, listedAt: NOW - DAY }, { ...c, historyIdentity: null }, d,
  ], history(a), history(b), history(c), { ...history(d), status: 'unsupported' });
  assert.partialDeepStrictEqual(row(), {
    market: 4, queued: 0, unsupported: 1, covered30d: 0, status: 'unqueued', progress: 0, etaMs: null,
  });
});

test('恰好 720 小时的零费率记录可用，32 天查完仍须校验前置记录、缺口、末笔与时效', t => {
  const btc = quote('BTC'), full = history(btc);
  const { row, legs } = market(t, [btc], history(btc, 30));
  assert.partialDeepStrictEqual(row(), { covered30d: 1, scanned: 0, progress: 0 });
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

test('兼容旧服务时未登记合约计入剩余，读取失败、限流、停滞、旧快照和停采均撤下估时', t => {
  const btc = quote('BTC'), recent = quote('NEW', 'binance', NOW - 4 * DAY), failed = quote('ERR');
  const { row, feed, legs, timing, monitor } = market(t, [btc, recent, failed, quote('IDLE')],
    history(btc, 8), history(recent, 2), { ...history(failed, 4), status: 'error', error: 'timeout' });
  assert.partialDeepStrictEqual(row(), {
    market: 4, queued: 3, failed: 1, progress: 0, status: 'retry', etaMs: null,
  });
  timing.speed = DAY / 1_000;
  assert.equal(row().etaMs, null);
  legs.set(failed.historyIdentity, history(failed, 4));
  // 每秒向前补一天，所有待查合约余 24 + 2 + 28 + 32 天。
  assert.partialDeepStrictEqual(row(), { status: 'running', etaMs: 86_000 });
  timing.cooldownUntil = NOW + 1_000;
  assert.partialDeepStrictEqual(row(), { status: 'cooldown', etaMs: null });
  monitor.now += 1_000;
  timing.stalled = true;
  assert.partialDeepStrictEqual(row(), { status: 'stalled', etaMs: null });
  timing.stalled = false;
  legs.set(recent.historyIdentity, history(recent, 4));
  assert.partialDeepStrictEqual(row(), { scanned: 1, covered30d: 0, scannedWithout30d: 1, etaMs: 84_000, progress: 0.25 });
  monitor.now = NOW + 90_001;
  assert.partialDeepStrictEqual(row(), { status: 'stale', etaMs: null });
  monitor.running = false;
  assert.equal(feed.stateView().backfill.available, false);
  assert.partialDeepStrictEqual(row(), { status: 'unavailable', etaMs: null });
});

function directory() {
  const archive = new Map<string, FundingArchiveProgress>();
  function add(key: string, patch: Partial<FundingArchiveProgress> = {}) {
    const item: FundingArchiveProgress = {
      exchange: key.split(':')[0], state: 'idle', remaining: 0, covered30d: true,
      boundary: 'listing', deepRemaining: 0, gap: false, records: 100, ...patch,
    };
    archive.set(key, item);
    return item;
  }
  const snapshot = buildFundingArbSnapshot({ now: NOW, monitorRunning: true, monitorQuotes: [] });
  const timing = () => ({ speed: DAY / 1_000 as number | null, deepSpeed: DAY / 2_000, cooldownUntil: 0, stalled: false });
  const a = timing(), b = timing();
  const venues = new Map([['binance', a], ['bybit', b]]);
  const report = (now = NOW, storageError?: string, catalogs?: Map<string, boolean>) =>
    fundingBackfill(snapshot, { archive, legs: new Map(), venues, storageError, catalogs }, now);
  return { add, report, a, b };
}

test('目录未到齐或断流后不能以先到的一所代替全市场，不支持历史的场所不参与等待', () => {
  const { add, report } = directory();
  const catalogs = new Map([['binance', false], ['bybit', false], ['kraken', false]]);
  const view = () => report(NOW, undefined, catalogs);
  assert.deepEqual(view().catalogs, { received: 0, expected: 2, missing: ['binance', 'bybit'] });
  add('binance:A');
  catalogs.set('binance', true);
  assert.partialDeepStrictEqual(view(), { catalogs: { received: 1, missing: ['bybit'] },
    total: { market: 1, scanned: 1, progress: null, status: 'unavailable', etaMs: null, archiveEtaMs: null } });
  assert.equal(view().venues.find(v => v.id === 'binance')?.progress, 1);
  const second = add('bybit:B', { remaining: DAY, boundary: null });
  assert.equal(view().total?.etaMs, null);
  catalogs.set('bybit', true);
  assert.partialDeepStrictEqual(view().total!, { progress: 0.5, etaMs: 1_000 });
  Object.assign(second, { remaining: 0, boundary: 'listing' });
  assert.equal(view().total?.status, 'incremental');
  catalogs.set('binance', false);
  assert.equal(view().total?.progress, null);
});

test('没有即时行情时从真实合约目录计数，500 个已查任务不代表已覆盖同所多计价及长尾', () => {
  const { add, report } = directory();
  for (let i = 0; i < 500; i++) add('binance:A' + i + 'USDT');
  add('binance:A1USDC', { state: 'pending', remaining: 32 * DAY, deepRemaining: null, records: 0, covered30d: false, boundary: null });
  add('binance:A1ABC', { state: 'unsupported', covered30d: false, records: 0, boundary: null });
  add('kraken:A', { state: 'unsupported', covered30d: false, records: 0, boundary: null });
  add('bybit:B', { state: 'active', remaining: DAY, boundary: null, deepRemaining: DAY });
  const { total, venues } = report();
  assert.partialDeepStrictEqual(venues.find(v => v.id === 'binance')!, {
    market: 502, queued: 501, scanned: 500, unsupported: 1, waiting: 1, progress: 500 / 501, etaMs: 32_000,
  });
  assert.partialDeepStrictEqual(total!, {
    market: 504, unsupported: 2, scanned: 500, progress: 500 / 502, covered30d: 501, active: 1,
    archived: 500, records: 50_100, etaMs: 32_000, archiveEtaMs: null,
  });
});

test('各所实测吞吐按最慢所估时，失败、缺数、断源、写入异常和旧快照不能冒充进度', () => {
  const { add, report, a, b } = directory();
  const partial = { state: 'waiting', remaining: 3 * DAY, covered30d: false, boundary: null, deepRemaining: DAY } as const;
  add('binance:A', partial);
  const item = add('bybit:B', { ...partial, remaining: 7 * DAY });
  assert.equal(report().total!.etaMs, 7_000);
  assert.equal(report().total!.archiveEtaMs, null);
  a.speed = null;
  assert.equal(report().total!.etaMs, null);
  a.speed = DAY / 1_000;
  b.cooldownUntil = NOW + 1_000;
  assert.partialDeepStrictEqual(report().total!, { etaMs: null, status: 'cooldown' });
  assert.equal(report(NOW + 1_000).total!.etaMs, 7_000);
  b.cooldownUntil = 0;
  item.state = 'error';
  assert.partialDeepStrictEqual(report().total!, { etaMs: null, status: 'retry', failed: 1 });
  item.state = 'unavailable';
  assert.partialDeepStrictEqual(report().total!, { etaMs: null, unavailable: 1, failed: 0 });
  item.state = 'active';
  assert.partialDeepStrictEqual(report(NOW, '写入失败'), { storageError: '写入失败', total: { etaMs: null } });
  assert.partialDeepStrictEqual(report(NOW + 90_001).total!, { etaMs: null, status: 'stale' });
});

test('历史追溯仅在近期完成且边界可估时提供 ETA，区分真实上市、公开接口限制、历史不足与缺口', () => {
  const { add, report } = directory();
  const one = add('binance:A', { state: 'active', boundary: null, deepRemaining: 8 * DAY });
  const two = add('bybit:B', { state: 'waiting', boundary: null, deepRemaining: null });
  add('binance:NEW', { covered30d: false });
  add('bybit:OLD', { covered30d: false, gap: true, boundary: 'limit' });
  assert.partialDeepStrictEqual(report().total!, {
    status: 'archiving', scanned: 4, progress: 1, archived: 2, limited: 1, gaps: 1, covered30d: 2,
    scannedWithout30d: 2, etaMs: null, archiveEtaMs: null,
  });
  two.deepRemaining = 12 * DAY;
  assert.equal(report().total!.archiveEtaMs, 24_000);
  two.state = 'error';
  two.covered30d = false;
  assert.partialDeepStrictEqual(report().total!, { failed: 1, scannedWithout30d: 2, archiveEtaMs: null });
  one.state = two.state = 'idle';
  one.boundary = 'limit';
  two.boundary = 'listing';
  one.deepRemaining = two.deepRemaining = 0;
  assert.partialDeepStrictEqual(report().total!, { status: 'incremental', archived: 4, limited: 2, archiveEtaMs: null });
});
