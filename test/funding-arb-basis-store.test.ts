import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FUNDING_ARB_DB_FILE, openFundingArbStore, type LegBucketSample } from '../src/funding-arb/store.ts';
import { legIdentity, samples } from '../src/funding-arb/tracking.ts';
import { maintainSqlite } from '../src/service/sqlite-maintenance.ts';
import { FUNDING_ARB_STEP_MS as STEP, type FundingArbVenueLeg } from '../src/funding-arb/types.ts';

const BASE = Date.UTC(2026, 11, 1);
const long: FundingArbVenueLeg = {
  venue: 'bybit', assetKey: 'crypto:CAP', symbol: 'CAP', category: 'crypto', contractSymbol: 'CAPUSDT',
  quoteCurrency: 'USDT', historyIdentity: 'bybit-id', scaled: false, marketStatus: 'open',
  rate: 0.0001, intervalHours: 1, nextFundingAt: null, annualized: 0.876, fundingAt: BASE,
  bid: 98, ask: 100, mark: null, bidAskAt: BASE, takerFeeBps: 1,
  spreadBps: null, spread1kBps: null, spread100kBps: null, varQuotes: null,
  openInterestUsd: null, volume24hUsd: null,
};
const short: FundingArbVenueLeg = { ...long, venue: 'binance', historyIdentity: 'binance-id', bid: 99, ask: 103 };

function sample(leg: FundingArbVenueLeg, ts: number, patch?: Partial<LegBucketSample>): LegBucketSample {
  return {
    assetKey: leg.assetKey, venue: leg.venue, annRate: leg.annualized, identity: legIdentity(leg),
    rate: leg.rate, intervalH: leg.intervalHours, takerFeeBps: leg.takerFeeBps,
    bid: leg.bid, ask: leg.ask, bidAskAt: ts, spreadBps: null, spread1kBps: null, spread100kBps: null, ...patch,
  };
}

test('同一套利库压缩前后及解包后双腿复盘、合约代次、键集恢复、水位与新增样本一致', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-arb-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = BASE;
  const opts = { dir, now: () => now, asyncHydrate: true, hydrateChunkRows: 7 };
  const file = join(dir, FUNDING_ARB_DB_FILE);
  const read = () => {
    const db = new DatabaseSync(file);
    try { return samples(db, long, short, BASE, now); } finally { db.close(); }
  };
  let store = openFundingArbStore(opts);
  const view = () => [store.pairBasis(long, short, '7d', now), store.pairHistory(long.assetKey, long.venue, short.venue, 168, now)];
  try {
    for (let i = 0; i < 703; i++) {
      now = BASE + i * STEP + 123;
      store.recordBuckets([sample(long, now, { rate: Math.PI / 1e7, spread100kBps: i % 3 === 0 ? null : 0.123456789 }),
        sample(short, now, i === 200 ? { identity: 'other' } : { bid: 100 + i / 1000 })], now);
    }
    const before = view(), pairs = read();
    assert.equal(pairs.length, 702);
    store.close();
    maintainSqlite(dir, ['--pack'], () => {});
    store = openFundingArbStore(opts);
    assert.equal(store.meta().hydrating, true);
    assert.equal(store.meta().oldestBucketAt, null);
    assert.deepEqual(view(), before);
    assert.equal(store.meta().oldestBucketAt, BASE + 30 * STEP);
    assert.deepEqual(read(), pairs);
    assert.equal(store.recordBuckets([sample(long, now)], now), 0);
    now += STEP;
    assert.equal(store.recordBuckets([sample(long, now, { annRate: -1e-7, rate: -0 }), sample(short, now)], now), 2);
    assert.equal(store.storageError(), null);
    const after = view(), updated = read();
    assert.equal(updated.length, 703);
    store.close();
    maintainSqlite(dir, ['--unpack'], () => {});
    store = openFundingArbStore(opts);
    assert.deepEqual(read(), updated);
    assert.deepEqual(view(), after);
  } finally { store.close(); }
});

test('按观测时间滚动三个窗口，反向只变符号，扩容和裁剪保留中价和时间', t => {
  let ts = BASE;
  const store = openFundingArbStore({ now: () => ts });
  t.after(() => store.close());
  for (let i = 0; i <= 688; i++) {
    ts = BASE + i * STEP + 123_456;
    // 最后 17 个样本从 +200bp 变成 -200bp，两腿买卖价宽度不同。
    store.recordBuckets([
      sample(long, ts - 60_000, i >= 672 ? { bid: 100, ask: 102 } : {}),
      sample(short, ts - 55_000, i >= 672 ? { bid: 97, ask: 101 } : {}),
    ], ts);
  }
  for (const [window, count] of [['24h', 97], ['3d', 289], ['7d', 673]] as const) {
    const history = store.pairBasis(long, short, window, ts);
    assert.deepEqual(history, { window, samples: count, latestAt: ts, meanBps: 200 * (count - 34) / count, note: null });
    assert.equal(store.pairBasis(short, long, window, ts).meanBps, -history.meanBps!);
    assert.equal(store.pairBasis(long, short, window, ts + 1).samples, count - 1);
    assert.equal(store.pairBasis(long, short, window, ts - 1).latestAt, ts - STEP);
  }
  assert.notEqual(store.pairBasis(long, short, '24h', ts + 2 * STEP).meanBps, null);
  const stale = store.pairBasis(long, short, '24h', ts + 2 * STEP + 1);
  assert.equal(stale.meanBps, null);
  assert.equal(stale.latestAt, ts);
  assert.match(stale.note!, /30 分钟/);
});

test('跨所单腿恢复时独立保留旧库高精度费率，扩容后盘口、配对时刻和另一腿保持一致', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-basis-precision-'));
  const now = BASE + 70 * STEP + 123;
  const opts = { dir, now: () => now };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = openFundingArbStore(opts);
  try {
    for (let i = 0; i < 70; i++) {
      const ts = BASE + i * STEP + 123;
      seed.recordBuckets([sample(long, ts), sample(short, ts)], ts);
    }
  } finally { seed.close(); }
  const db = new DatabaseSync(join(dir, FUNDING_ARB_DB_FILE));
  try {
    db.prepare('UPDATE leg_funding_samples SET ann_rate=? WHERE venue=? AND bucket_at=?')
      .run(-0.0123456789, long.venue, BASE + 32 * STEP);
  } finally { db.close(); }
  const store = openFundingArbStore({ ...opts, asyncHydrate: true, hydrateChunkRows: 13 });
  try {
    const read = () => store.pairHistory(long.assetKey, long.venue, short.venue, 24, now).points;
    const points = read();
    assert.equal(points.length, 70);
    assert.deepEqual(points[32], {
      at: BASE + 32 * STEP, longAnn: -0.0123456789, shortAnn: short.annualized, diffAnn: 0.888346,
    });
    assert.equal(points[31]!.longAnn, long.annualized);
    assert.equal(store.recordBuckets([sample(long, now), sample(short, now)], now), 2);
    assert.equal(read().length, 71);
    assert.deepEqual(store.pairBasis(long, short, '24h', now), {
      window: '24h', samples: 71, latestAt: now, meanBps: 200, note: null,
    });
  } finally { store.close(); }
});

test('过滤无效、错时、休市及跨桶重放盘口，不用费率代替价格，样本数和跨度分别设限', t => {
  const store = openFundingArbStore({ now: () => BASE });
  t.after(() => store.close());
  let ts = BASE;
  const history = () => store.pairBasis(long, short, '24h', ts);
  for (const patch of [
    { bid: null }, { ask: 90 }, { bid: 0 }, { bid: 0.3, ask: 0.4 }, { closed: true }, { bidAskAt: null },
  ]) {
    store.recordBuckets([sample(long, ts, patch), sample(short, ts)], ts);
    ts += STEP;
  }
  for (const [a, b] of [[-5_001, 0], [-60_001, -60_000], [5_001, 5_000]]) {
    store.recordBuckets([sample(long, ts + a), sample(short, ts + b)], ts);
    ts += STEP;
  }
  // 同桶但分两次观测，各有一条记录，盘口时间相同也不能合并。
  store.recordBuckets([sample(long, ts)], ts);
  store.recordBuckets([sample(short, ts)], ts + 1);
  ts += STEP;
  assert.equal(history().samples, 0);
  assert.equal(history().meanBps, null);
  assert.ok(history().note);
  ts += STEP - 1;
  store.recordBuckets([sample(long, ts), sample(short, ts + 5_000)], ts);
  assert.equal(history().samples, 0);
  ts += 5_000;
  store.recordBuckets([sample(long, ts - 5_000), sample(short, ts)], ts);
  assert.equal(history().samples, 1);
  assert.equal(history().latestAt, ts - 5_000);
  assert.match(history().note!, /16 个/);
  for (let i = 0; i < 15; i++) {
    ts += STEP;
    store.recordBuckets([sample(long, ts), sample(short, ts)], ts);
  }
  assert.equal(history().samples, 16);
  assert.equal(history().meanBps, null);
  assert.match(history().note!, /4 小时/);
  ts += STEP;
  store.recordBuckets([sample(long, ts), sample(short, ts)], ts);
  assert.equal(history().meanBps, 200);
  assert.equal(store.pairBasis(long, short, '3d', ts).meanBps, null);
});

test('同桶换约立即隔离，连续落盘 A→B→A 只读最后一代，旧身份、跨币和缩放腿不参与', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-basis-identity-'));
  let ts = BASE;
  let store = openFundingArbStore({ dir, now: () => ts });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const changed = { ...long, listedAt: BASE };
  const history = (leg = long) => store.pairBasis(leg, short, '24h', ts);
  for (let i = 0; i <= 16; i++) {
    ts = BASE + i * STEP + 123_456;
    store.recordBuckets([sample(long, ts - 60_000), sample(short, ts - 55_000)], ts);
  }
  const original = history();
  assert.equal(original.meanBps, 200);
  store.close();
  store = openFundingArbStore({ dir, now: () => ts, asyncHydrate: true, hydrateChunkRows: 5 });
  assert.deepEqual(history(), original);
  assert.equal(history(changed).samples, 0);
  assert.match(history({ ...long, quoteCurrency: 'USDC' }).note!, /计价币/);
  assert.match(history({ ...long, scaled: true }).note!, /倍率/);
  assert.match(history({ ...long, historyIdentity: null }).note!, /身份/);
  ts += 1;
  store.recordBuckets([sample(changed, ts)], ts);
  assert.equal(history().samples, 0);
  assert.equal(history(changed).samples, 0);
  ts += STEP;
  store.recordBuckets([sample(changed, ts), sample(short, ts)], ts);
  assert.equal(history(changed).samples, 1);
  ts += STEP;
  store.recordBuckets([sample(long, ts, { closed: true }), sample(short, ts)], ts);
  assert.equal(history().samples, 0);
  ts += STEP;
  store.recordBuckets([sample(long, ts), sample(short, ts)], ts);
  const before = history();
  assert.equal(before.samples, 1);
  assert.equal(before.meanBps, null);
  store.close();
  store = openFundingArbStore({ dir, now: () => ts, asyncHydrate: true, hydrateChunkRows: 1 });
  assert.deepEqual(history(), before);
  assert.equal(history(changed).samples, 0);
});
