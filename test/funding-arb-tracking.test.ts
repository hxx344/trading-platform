import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createSettledHistory } from '../src/funding-arb/settled.ts';
import { FUNDING_ARB_DB_FILE, openFundingArbStore, type FundingArbStore } from '../src/funding-arb/store.ts';
import {
  carryFor, legIdentity, watchMatches,
  type TrackingDepth, type TrackingRecords,
} from '../src/funding-arb/tracking.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY, FUNDING_ARB_STEP_MS, buildOpportunityRow,
  type FundingArbMarketSnapshot, type FundingArbVenueLeg,
} from '../src/funding-arb/types.ts';
import type { PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 11, 1);
const key = 'crypto:CAP';
const watch = { assetKey: key, longVenue: 'bybit', shortVenue: 'binance' } as const;

function market(ts: number, longPrice = 100, shortAnn = 1.095) {
  const common: FundingArbVenueLeg = {
    venue: 'bybit', assetKey: key, symbol: 'CAP', category: 'crypto', contractSymbol: 'CAPUSDT',
    quoteCurrency: 'USDT', monitorBase: 'CAP', historyIdentity: 'bybit-id', scaled: false,
    rate: 0.0001, intervalHours: 1, nextFundingAt: ts + HOUR, annualized: 0.876, fundingAt: ts,
    bid: longPrice, ask: longPrice, mark: longPrice, bidAskAt: ts, takerFeeBps: 0,
    marketStatus: 'open', openInterestUsd: null, volume24hUsd: null,
    spreadBps: 0, spread1kBps: null, spread100kBps: null, varQuotes: null,
  };
  const short: FundingArbVenueLeg = {
    ...common, venue: 'binance', bid: 100, ask: 100, mark: 100, historyIdentity: 'binance-id',
    intervalHours: 8, nextFundingAt: ts + 8 * HOUR, rate: 0.001, annualized: shortAnn,
  };
  const snapshot: FundingArbMarketSnapshot = {
    capturedAt: ts, byAsset: new Map([[key, [common, short]]]), monitorSource: 'monitor', varSource: 'none', venues: [],
  };
  const rows = () => [buildOpportunityRow(common, short, 2, { ...DEFAULT_FUNDING_ARB_QUERY, now: ts })];
  return { snapshot, long: common, short, rows };
}

function sample(store: FundingArbStore, m: ReturnType<typeof market>) {
  store.bindWatchlist(m.snapshot);
  store.recordBuckets([m.long, m.short].map(leg => ({
    assetKey: leg.assetKey, venue: leg.venue, annRate: leg.annualized, identity: legIdentity(leg),
    rate: leg.rate, intervalH: leg.intervalHours, takerFeeBps: leg.takerFeeBps,
    bid: leg.bid, ask: leg.ask, bidAskAt: leg.bidAskAt,
    spreadBps: leg.spreadBps, spread1kBps: null, spread100kBps: null,
  })), m.snapshot.capturedAt);
}

function history(leg: FundingArbVenueLeg, ts: number): PerpetualFundingLeg {
  const from = BASE - 31 * 24 * HOUR;
  const interval = leg.intervalHours! * HOUR;
  const records = [];
  for (let time = from; time <= ts; time += interval) records.push({ time, rate: leg.rate! });
  return {
    exchange: leg.venue, key: leg.venue + ':' + leg.contractSymbol, symbol: leg.contractSymbol, identity: leg.historyIdentity!,
    status: 'ready', records, schedule: { interval, anchor: BASE }, coverage: { from, to: ts }, fetchedAt: ts,
    freshUntil: ts + HOUR, error: '',
  };
}

test('旧库升级不沿用匿名桶，换约当桶隔离，重启、编辑备注均不改变原自选合约', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-funding-track-'));
  const old = new DatabaseSync(join(dir, FUNDING_ARB_DB_FILE));
  old.exec(`
    CREATE TABLE leg_funding_samples(asset_key TEXT, venue TEXT, bucket_at INTEGER, ann_rate REAL, rate REAL,
      interval_h REAL, spread_bps REAL, spread_1k_bps REAL, spread_100k_bps REAL, taker_fee_bps REAL,
      PRIMARY KEY(asset_key,venue,bucket_at)) WITHOUT ROWID;
    INSERT INTO leg_funding_samples(asset_key,venue,bucket_at,ann_rate) VALUES
      ('crypto:CAP','bybit',${BASE},-1),('crypto:CAP','binance',${BASE},10);
  `);
  old.close();
  let ts = BASE;
  let store = openFundingArbStore({ dir, now: () => ts });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = () => store.pairHistory(key, 'bybit', 'binance', 24, ts).points;
  const initial = market(ts);
  sample(store, initial);
  assert.equal(get().length, 0);
  const saved = store.saveWatchlist(watch, ts);
  assert.ok(watchMatches(saved, initial.long, initial.short));
  sample(store, market(ts += FUNDING_ARB_STEP_MS));
  assert.equal(get().length, 1);
  const changed = market(ts += 10_000);
  changed.long.historyIdentity = 'bybit-relisted';
  sample(store, changed);
  assert.equal(get().length, 0);
  assert.ok(!watchMatches(store.saveWatchlist({ ...watch, id: saved.id, note: 'changed' }, ts), changed.long, changed.short));
  const next = market(ts += FUNDING_ARB_STEP_MS);
  next.long.historyIdentity = changed.long.historyIdentity;
  sample(store, next);
  assert.equal(get().length, 1);
  store.close();
  store = openFundingArbStore({ dir, now: () => ts, asyncHydrate: true, hydrateChunkRows: 1 });
  store.bindWatchlist(next.snapshot);
  assert.equal(get().length, 1);
  assert.ok(!watchMatches(store.listWatchlist()[0]!, next.long, next.short));
});

test('前向榜重启不改入围，掉榜保留三期净收益与完整路径回撤，深度按原数量双档比较', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-funding-track-'));
  let ts = BASE;
  let store = openFundingArbStore({ dir, now: () => ts });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const initial = market(ts);
  sample(store, initial);
  store.saveWatchlist(watch, ts);
  const calls: string[] = [];
  const depth: TrackingDepth = async (a, b, usd, side, quantity) => {
    calls.push([side, quantity].join('/'));
    const slip = usd === 10000 ? (side === 'open' ? 0.02 : -0.02) : 0;
    return { longPrice: a.bid! + slip, shortPrice: b.ask!, at: ts };
  };
  await store.track(initial.snapshot, initial.rows, history, depth);
  assert.deepEqual(calls, ['open/10', 'open/100']);
  store.close();
  store = openFundingArbStore({ dir, now: () => ts });
  await store.track(market(ts += 60_000).snapshot, () => assert.fail('同一 6h 不重新选榜'), history, depth);
  for (ts = BASE + FUNDING_ARB_STEP_MS; ts < BASE + 24 * HOUR; ts += FUNDING_ARB_STEP_MS) {
    sample(store, market(ts, ts === BASE + HOUR ? 101 : 100));
  }
  assert.deepEqual(store.trackingTargets(ts).map(r => r.assetKey), [key]);
  store.deleteWatchlist(store.listWatchlist()[0]!.id);
  const loss = market(ts, 99);
  sample(store, loss);
  await store.track(loss.snapshot, () => [], history, depth);
  for (const hours of [72, 168]) {
    const later = market(ts = BASE + hours * HOUR);
    sample(store, later);
    await store.track(later.snapshot, () => [], history, depth);
  }
  assert.deepEqual(calls.slice(-2), ['close/10', 'close/100']);
  const stats = store.trackingReport().stats;
  for (const group of ['gap', 'net', 'watch']) {
    const book = stats.filter(row => row.group === group && row.method === 'book').sort((a, b) => a.hours - b.hours);
    assert.deepEqual(book.map(row => row.meanNetUsd), [-9.4, 1.8, 4.2]);
    assert.deepEqual(book.map(row => row.paybackPct), [0, 100, 100]);
    assert.ok(book[0]!.maxDrawdownUsd! > 19);
    assert.equal(book[0]!.contributions[0]?.netUsd, -9.4);
    assert.equal(book[1]!.maxDrawdownUsd, null, '缺中间盘口不伪造回撤');
    const large = stats.find(row => row.group === group && row.amountUsd === 10_000 && row.hours === 24);
    assert.equal(large?.sizeDecayBps, 4);
    assert.equal(large?.matchedSizes, 1);
  }
});

test('迟到结算仅用到期盘口和持有期内事件，漏结算、换约及深度未成交均保留', async t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  const m = market(ts);
  sample(store, m);
  await store.track(m.snapshot, m.rows, history, async (_a, _b, usd) => usd === 1000 ? null : 'unfilled');
  const stats = (h: number) => store.trackingReport().stats.find(r => r.method === 'book' && r.group === 'gap' && r.hours === h);
  const depth = store.trackingReport().stats.filter(r => r.method === 'depth' && r.group === 'gap' && r.hours === 24);
  assert.equal(depth.find(r => r.amountUsd === 1000)?.missing, 1);
  assert.equal(depth.find(r => r.amountUsd === 1000)?.unfilled, 0);
  assert.equal(depth.find(r => r.amountUsd === 10_000)?.unfilled, 1);
  assert.equal(depth.find(r => r.amountUsd === 10_000)?.missing, 0);
  const noData: TrackingRecords = () => undefined;
  await store.track(market(ts = BASE + 24 * HOUR, 99).snapshot, () => [], noData);
  assert.equal(stats(24)?.pending, 1);
  await store.track(market(ts += HOUR, 105).snapshot, () => [], history);
  assert.equal(stats(24)?.meanNetUsd, -9.4);
  const missing: TrackingRecords = (leg, at) => {
    const h = history(leg, at);
    if (leg.venue === 'bybit') h.records = h.records.filter(r => r.time !== BASE + 32 * HOUR);
    return h;
  };
  await store.track(market(ts = BASE + 72 * HOUR).snapshot, () => [], missing);
  assert.equal(stats(72)?.completed, 0);
  const changed = market(ts = BASE + 168 * HOUR);
  changed.short.quoteCurrency = 'USDC';
  await store.track(changed.snapshot, () => [], history);
  assert.equal(stats(72)?.missing, 1);
  assert.equal(stats(168)?.missing, 1);
});

test('复盘两腿时间相差 5 秒可计价，超过 5 秒的入场、退出和中途估值均缺数', async t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  const initial = market(ts);
  initial.long.bidAskAt = ts - 5_000;
  sample(store, initial);
  await store.track(initial.snapshot, initial.rows, history);
  for (let i = 1; i <= 96; i++) {
    const m = market(ts = BASE + i * FUNDING_ARB_STEP_MS);
    if (i === 40) m.short.bidAskAt = ts - 5_001;
    sample(store, m);
  }
  const close = market(ts);
  await store.track(close.snapshot, () => [], history);
  const stats = (hours: number) => store.trackingReport().stats.find(r =>
    r.method === 'book' && r.group === 'gap' && r.hours === hours)!;
  assert.equal(stats(24).completed, 1);
  assert.equal(stats(24).drawdownSamples, 0);
  const points = store.trackingDetail(close.long, close.short, 24, ts, history).points;
  assert.equal(points[0]?.openSpreadBps, 0);
  assert.equal(points[40]?.openSpreadBps, null);
  assert.equal(points[40]?.netUsd, null);
  const stale = market(ts = BASE + 72 * HOUR);
  stale.long.bidAskAt = ts - 5_001;
  await store.track(stale.snapshot, stale.rows, history);
  assert.equal(stats(72).missing, 2, '同一轮到期和新入围都不能计价');
  assert.equal(stats(72).pending, 0);
});

test('退出后补齐截止为 20 小时，最晚重试在截止时刻，超过截止不再读取', async t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  const initial = market(ts);
  await store.track(initial.snapshot, initial.rows, history);
  const stats = (hours: number) => store.trackingReport().stats.find(r =>
    r.method === 'book' && r.group === 'gap' && r.hours === hours)!;
  const retry = (at: number, read: TrackingRecords) => store.track(market(ts = at).snapshot, () => [], read);
  await retry(BASE + 24 * HOUR, () => undefined);
  await retry(BASE + 44 * HOUR - 60_000, () => undefined);
  await retry(BASE + 44 * HOUR, history);
  assert.equal(stats(24).completed, 1);
  await retry(BASE + 72 * HOUR, () => undefined);
  let lateReads = 0;
  await retry(BASE + 92 * HOUR + 1, (leg, at) => {
    lateReads++;
    return history(leg, at);
  });
  assert.equal(lateReads, 0);
  assert.equal(stats(72).missing, 1);
  assert.equal(stats(72).completed, 0);
});

test('按入场和退出时不同费率扣四笔费用，不将跨计价或错时双档列为可比收益', async t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  const m = market(ts);
  m.long.takerFeeBps = 1;
  m.short.takerFeeBps = 2;
  const depth: TrackingDepth = async (_a, _b, usd) => ({
    longPrice: 100, shortPrice: 100, at: usd === 1000 ? ts : ts - 7000,
  });
  await store.track(m.snapshot, m.rows, history, depth);
  const close = market(ts += 24 * HOUR);
  close.long.takerFeeBps = 3;
  close.short.takerFeeBps = 4;
  await store.track(close.snapshot, () => [], history, depth);
  const results = store.trackingReport().stats.filter(r => r.group === 'gap' && r.hours === 24);
  assert.equal(results.find(r => r.method === 'book')?.meanNetUsd, -0.4);
  assert.equal(results.find(r => r.amountUsd === 10000)?.sizeDecayBps, null);
  const other = market(ts += 6 * HOUR);
  other.short.quoteCurrency = 'USDC';
  await store.track(other.snapshot, other.rows, history, depth);
  const stats = store.trackingReport().stats.find(r => r.method === 'book' && r.group === 'gap' && r.hours === 24)!;
  assert.equal(stats.total, 2);
  assert.equal(stats.missing, 1);
  assert.equal(stats.completed, 1);
  await store.track(market(ts += 31 * 24 * HOUR).snapshot, () => [], history);
  assert.equal(store.trackingReport().stats.length, 0);
});

test('详情以实际结算时刻和指定金额复盘，缺盘口断线，正费差寿命不含截断和断采区间', t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  for (let i = 0; i <= 96; i++) {
    const m = market(ts = BASE + i * FUNDING_ARB_STEP_MS, 100, i === 0 || i === 32 ? 0.5 : 1.095);
    if (i === 40) m.long.bidAskAt = ts - 65_000;
    if (i !== 64) sample(store, m);
  }
  const m = market(ts);
  const view = store.trackingDetail(m.long, m.short, 24, ts, history, 2_000);
  assert.equal(view.points.find(p => p.at === BASE + 7 * HOUR)?.fundingUsd, -1.4);
  assert.equal(view.points.find(p => p.at === BASE + 8 * HOUR)?.fundingUsd, 0.4);
  assert.equal(view.points.find(p => p.at === BASE + 10 * HOUR)?.netUsd, null);
  assert.equal(view.worst24hUsd, 1.2);
  assert.equal(view.positiveHours, 7.75);
  assert.equal(view.pastRuns, 1);
  assert.equal(view.medianLifeHours, 7.75);
  assert.equal(view.paybackPct, 100);
  assert.equal(view.openPercentile, 100);
  const earlier = history(m.long, ts);
  earlier.records.pop();
  assert.equal(carryFor(earlier, history(m.short, ts))(BASE, ts, 1000), null);
});

test('Kraken USD 与 Binance USDT 复盘仅累计已结算费率差，错时、漏笔和换约均不补零', t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  const btc = (at: number) => {
    const m = market(at, 100, at === BASE || at === BASE + 8 * HOUR ? 0.5 : 1.095);
    const asset = { assetKey: 'crypto:BTC', symbol: 'BTC', monitorBase: 'BTC' };
    Object.assign(m.long, asset, { venue: 'kraken', contractSymbol: 'PF_XBTUSD', quoteCurrency: 'USD', historyIdentity: 'kraken-id' });
    Object.assign(m.short, asset, { contractSymbol: 'BTCUSDT' });
    m.snapshot.byAsset = new Map([[asset.assetKey, [m.long, m.short]]]);
    return m;
  };
  for (let i = 0; i <= 96; i++) {
    const m = btc(ts = BASE + i * FUNDING_ARB_STEP_MS);
    if (i === 40) m.long.bidAskAt = ts - 5_001;
    sample(store, m);
  }
  const { long, short } = btc(ts);
  const settled: TrackingRecords = (leg, at) => history(leg.venue === 'kraken' ? { ...leg, rate: 0.00005 } : leg, at);
  const view = store.trackingDetail(long, short, 24, ts, settled, 2_000);
  assert.ok(view.crossCurrency);
  assert.equal(view.points[28]?.fundingPct, -0.035);
  assert.equal(view.points[32]?.fundingPct, 0.06);
  assert.equal(view.points[40]?.fundingPct, null);
  assert.equal(view.points.at(-1)?.fundingPct, 0.18);
  assert.equal(store.trackingDetail(short, long, 24, ts, settled, 10_000).points.at(-1)?.fundingPct, -0.18);
  assert.ok(view.points.every(p => p.fundingUsd === null && p.netUsd === null));
  assert.equal(view.worst24hUsd, null);
  assert.equal(view.paybackSamples, 0);
  assert.equal(view.paybackPct, null);
  const missing = store.trackingDetail(long, short, 24, ts, (leg, at) => {
    const data = history(leg, at);
    if (leg === long) data.records = data.records.filter(r => r.time % (2 * HOUR) === 0);
    return data;
  });
  assert.equal(missing.points[0]?.fundingPct, 0);
  assert.ok(missing.points.slice(4).every(p => p.fundingPct === null));
  const old = store.trackingDetail(long, short, 24, ts, (leg, at) => history(leg === long ? { ...leg, historyIdentity: 'old' } : leg, at));
  assert.ok(old.points.every(p => p.fundingPct === null));
  assert.equal(store.trackingDetail({ ...long, historyIdentity: 'new' }, short, 24, ts, history).points.length, 0);
});

test('趋势按两腿各自已结算事件，支持 30 天，6h 窗无慢腿结算、过期或身份变化时留空', async () => {
  const ts = BASE + 7 * HOUR;
  const m = market(ts);
  const a = history(m.long, ts), b = history(m.short, ts);
  const service = createSettledHistory(() => ({
    running: () => true, liveQuotes: () => [],
    fundingHistory: async () => ({ schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } }),
  }), () => ts, new AbortController().signal);
  service.sync(m.snapshot, []);
  await service.poll();
  assert.equal(service.trend(m.long, m.short, ts)[6], null);
  assert.equal(service.trend(m.long, m.short, ts)[720], 0.219);
  assert.equal(service.trend(m.long, m.short, ts)[24], 0.219);
  assert.equal(service.records(m.long, ts + HOUR + 1), undefined);
  assert.equal(service.records({ ...m.long, historyIdentity: 'other' }, ts), undefined);
});

test('趋势 6h 按区间积分计算：1h/8h 同年化零利差不虚报 +29.2%，4h/4h 不跳变，有缺口或超 6h 无结算返回 null（#77 §六 P1-2）', async () => {
  // 1) 1h (0.0001 -> 87.6%) vs 8h (0.0008 -> 87.6%)：真实利差 0%，在 8h/10h/13h 均应精确为 0，在 14h 无慢腿结算为 null
  for (const offsetH of [8, 10, 13, 14]) {
    const ts = BASE + offsetH * HOUR;
    const m = market(ts);
    const equalShort: FundingArbVenueLeg = { ...m.short, rate: 0.0008, annualized: 0.876 };
    const snap: FundingArbMarketSnapshot = { ...m.snapshot, byAsset: new Map([[key, [m.long, equalShort]]]) };
    const a = history(m.long, ts), b = history(equalShort, ts);
    const service = createSettledHistory(() => ({
      running: () => true, liveQuotes: () => [],
      fundingHistory: async () => ({ schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } }),
    }), () => ts, new AbortController().signal);
    service.sync(snap, []);
    await service.poll();
    assert.equal(service.trend(m.long, equalShort, ts)[6], offsetH === 14 ? null : 0, `1h vs 8h 零利差 offset=${offsetH}h`);
  }

  // 2) 1h (87.6%) vs 8h (109.5%)：真实利差 21.9%，在 8h 与 10h 应为 0.219（不按 8/6 放大为 0.584）
  for (const offsetH of [8, 10]) {
    const ts = BASE + offsetH * HOUR;
    const m = market(ts);
    const a = history(m.long, ts), b = history(m.short, ts);
    const service = createSettledHistory(() => ({
      running: () => true, liveQuotes: () => [],
      fundingHistory: async () => ({ schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } }),
    }), () => ts, new AbortController().signal);
    service.sync(m.snapshot, []);
    await service.poll();
    assert.equal(service.trend(m.long, m.short, ts)[6], 0.219, `1h vs 8h 正利差 offset=${offsetH}h`);
  }

  // 3) 4h vs 4h（43.8% vs 87.6%，真实利差 43.8%）：在 8h/10h/12h 均应稳定输出 0.438，不随 1/2 次结算在 -33%/+33% 间跳变
  for (const offsetH of [8, 10, 12]) {
    const ts = BASE + offsetH * HOUR;
    const m = market(ts);
    const long4h: FundingArbVenueLeg = { ...m.long, intervalHours: 4, rate: 0.0002, annualized: 0.438, nextFundingAt: ts + 4 * HOUR };
    const short4h: FundingArbVenueLeg = { ...m.short, intervalHours: 4, rate: 0.0004, annualized: 0.876, nextFundingAt: ts + 4 * HOUR };
    const snap: FundingArbMarketSnapshot = { ...m.snapshot, byAsset: new Map([[key, [long4h, short4h]]]) };
    const a = history(long4h, ts), b = history(short4h, ts);
    const service = createSettledHistory(() => ({
      running: () => true, liveQuotes: () => [],
      fundingHistory: async () => ({ schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } }),
    }), () => ts, new AbortController().signal);
    service.sync(snap, []);
    await service.poll();
    assert.equal(service.trend(long4h, short4h, ts)[6], 0.438, `4h vs 4h 稳定利差 offset=${offsetH}h`);
  }

  // 4) 积分区间含缺失结算缺口时 6h 返回 null
  {
    const ts = BASE + 10 * HOUR;
    const m = market(ts);
    const a = history(m.long, ts), b = history(m.short, ts);
    a.records = a.records.filter(r => r.time !== BASE + 5 * HOUR);
    const service = createSettledHistory(() => ({
      running: () => true, liveQuotes: () => [],
      fundingHistory: async () => ({ schemaVersion: 1, generatedAt: ts, legs: { [a.key]: a, [b.key]: b } }),
    }), () => ts, new AbortController().signal);
    service.sync(m.snapshot, []);
    await service.poll();
    assert.equal(service.trend(m.long, m.short, ts)[6], null);
  }
});

test('旧年化榜保留缺成本的最高费差，净收益榜同币改选另一腿', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-funding-control-'));
  const store = openFundingArbStore({ dir, now: () => BASE, asyncHydrate: false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const m = market(BASE);
  const extra: FundingArbVenueLeg = { ...m.short, venue: 'bitget', annualized: 4, historyIdentity: 'bitget-id', takerFeeBps: null };
  m.snapshot.byAsset.get(key)!.push(extra);
  await store.track(m.snapshot, () => [...m.rows(), buildOpportunityRow(m.long, extra, 3, { ...DEFAULT_FUNDING_ARB_QUERY, now: BASE })], history);
  const stats = store.trackingReport().stats.filter(r => r.hours === 24 && r.method === 'book');
  assert.equal(stats.find(r => r.group === 'gap')!.missing, 1);
  assert.equal(stats.find(r => r.group === 'net')!.pending, 1);
});
