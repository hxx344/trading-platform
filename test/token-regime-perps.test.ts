import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createTokenRegimeClients } from '../src/token-regime/clients.ts';
import { TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import type { PerpetualQuote } from '../src/vendor/perpetual-stream.mjs';
import { withTempDir } from './helpers/temp-dir.ts';

const hour = 3_600_000;
const bucket = Date.UTC(2026, 11, 15, 12);
const start = bucket + 10 * 60_000;

function hourlyBar(exchange: string, bucketTs: number, oiCoin: number) {
  return {
    tokenId: 'bn', exchange, interval: '1h' as const, bucketTs, closePrice: 5,
    oiCoin, oiUsd: oiCoin * 5, fundingRate8h: null, volumeUsd: 500,
  };
}

test('观察币 id 已归属时拒绝更换 symbol，保留绑定与历史，同一符号仍可改备注', t => {
  const store = createTokenRegimeStore();
  t.after(() => store.close());
  const binding = { chainId: 1 as const, tokenAddress: '0x' + '12'.repeat(20), blockscoutBaseUrl: null, decimals: 18 };
  const saved = store.saveWatchedToken({ symbol: 'BN', chains: [binding] }, start);
  store.upsertPerpBars([hourlyBar('binance', bucket, 500)]);
  assert.throws(() => store.saveWatchedToken({ id: saved.id, symbol: 'BTC', chains: [] }, start + 1),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_input');
  assert.deepEqual(store.getWatchedToken(saved.id), saved);
  const edited = store.saveWatchedToken({ ...saved, symbol: 'bn', notes: '继续观察' }, start + 2);
  assert.equal(edited.notes, '继续观察');
  assert.equal(edited.symbol, 'BN');
  assert.equal(store.queryPerpBars(saved.id, '1h', bucket, start)[0].oiCoin, 500);
});

test('OI 详情只把活动小时当现值，过期桶不续期，1h 变化不能以自身为基准', t => {
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients: fixture().clients, now: () => bucket + 55 * 60_000 });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  store.upsertPerpBars([
    hourlyBar('bybit', bucket - 25 * hour, 99),
    hourlyBar('binance', bucket - hour, 100),
    hourlyBar('binance', bucket, 80),
    hourlyBar('okx', bucket, 10),
  ]);
  const detail = feed.detailView('bn', '24h', '1h');
  const old = detail.perpVenueCoverage.find(v => v.exchange === 'bybit')!;
  assert.equal(old.available, false);
  assert.equal(old.lastBarAt, bucket - 25 * hour);
  assert.deepEqual([old.oiCoin, old.oiChange1hPct, old.oiChange4hPct, old.oiChange24hPct], [null, null, null, null]);
  assert.equal(detail.perpVenueCoverage.find(v => v.exchange === 'okx')!.oiChange1hPct, null);
  assert.equal(detail.perpVenueCoverage.find(v => v.exchange === 'binance')!.oiChange1hPct, -20);
  assert.equal(detail.token.oiCoinTotal, 90);
});

function fixture() {
  const f = {
    now: start, sourceAt: start, gateAvailable: true, multiplier: '0.01',
    binanceHours: 4 as number | null, premiumRequests: 0, lastBar: bucket,
  };
  const clients = createTokenRegimeClients({
    now: () => f.now,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/usdt/contracts')) {
        if (!f.gateAvailable) return new Response(null, { status: 503 });
        return Response.json([
          { name: 'Y_USDT', type: 'direct', status: 'trading', quanto_multiplier: '1', funding_interval: 28800 },
          { name: 'X_USDT', type: 'direct', status: 'trading', quanto_multiplier: f.multiplier, funding_interval: 14400 },
          { name: 'Z_USDT', type: 'direct', status: 'delisted', quanto_multiplier: '1', funding_interval: 3600 },
          { name: 'A_USDT', type: 'inverse', quanto_multiplier: '1', funding_interval: 3600 },
        ]);
      }
      if (path.endsWith('/usdt/tickers')) return Response.json(['X', 'Y', 'Z', 'A', 'MISSING'].map(symbol => ({
        contract: symbol + '_USDT', mark_price: '2', total_size: '1000', volume_24h_quote: '200', funding_rate: '0.0003',
      })));
      if (path.endsWith('/market/tickers') && url.includes('bybit')) return Response.json({
        retCode: 0, time: f.sourceAt,
        result: { list: [
          { symbol: 'XUSDT', markPrice: '2', openInterest: '20', openInterestValue: '40', turnover24h: '100',
            fundingIntervalHour: '1', fundingRate: '0.000075' },
          { symbol: 'ZUSDT', fundingRate: '0.0003' },
          { symbol: 'AUSDT', fundingRate: '0.0003', fundingIntervalHour: '0' },
        ] },
      });
      if (path.endsWith('/instruments-info')) return Response.json({
        retCode: 0, result: { list: [{
          symbol: 'ZUSDT', status: 'Trading', contractType: 'LinearPerpetual', quoteCoin: 'USDT',
          settleCoin: 'USDT', baseCoin: 'Z', fundingInterval: 240,
        }] },
      });
      if (path.endsWith('/ticker/24hr')) return Response.json([{ symbol: 'BNUSDT', lastPrice: '5' }]);
      if (path.endsWith('/fundingInfo')) return Response.json(
        f.binanceHours === null ? [] : [{ symbol: 'BNUSDT', fundingIntervalHours: f.binanceHours }],
      );
      if (path.endsWith('/premiumIndex')) {
        f.premiumRequests++;
        const premium = { symbol: 'BNUSDT', lastFundingRate: '0.0003', time: f.sourceAt };
        return Response.json(url.includes('symbol=') ? premium : [premium]);
      }
      if (path.endsWith('/klines') && url.includes('symbol=BNUSDT')) {
        return Response.json([[f.lastBar - 4 * hour, '', '', '', '4'], [f.lastBar, '', '', '', '5']]);
      }
      if (path.endsWith('/openInterest')) return Response.json({});
      return Response.json([]);
    },
  });
  return { f, clients };
}

test('合并 monitor 与 REST 后，独立价格和 OI 时间仍能令雷达过期', async t => {
  const { f, clients } = fixture();
  f.sourceAt = f.now - 299_000;
  const quote: PerpetualQuote = {
    exchange: 'bybit', symbol: 'XUSDT', base: 'X', quoteCurrency: 'USDT', receivedAt: f.now,
    sourceTime: f.now, fundingAt: f.now, bid: null, ask: null, mark: 2, markAt: f.now,
    last: null, transport: 'ws', fundingRate: 0.0003, fundingIntervalHours: 4, nextFundingAt: null,
  };
  const feed = createTokenRegimeFeed({ clients, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'X', chains: [] });
  const x = (await feed.pollOnce()).radar.find(r => r.symbol === 'X')!;
  assert.deepEqual([x.oiPrimaryVenue, x.oiUsd, x.oiToVolume24h, x.price, x.updatedAt], ['bybit', 60, 0.2, 2, f.sourceAt]);
  f.now += 2_000;
  assert.equal(feed.stateView().radar.some(r => r.symbol === 'X'), false);
  const bybit = feed.detailView('x', '24h', '1h').perpQuotes.find(q => q.exchange === 'bybit')!;
  assert.deepEqual([bybit.oiCoin, bybit.oiUsd, bybit.volume24hUsd, bybit.price], [null, null, null, 2]);
  assert.equal(bybit.fundingRate8h, 0.0006);
  f.sourceAt = f.now;
  quote.markAt = f.now - 299_000;
  quote.mark = 3;
  assert.equal((await feed.pollOnce()).radar.find(r => r.symbol === 'X')!.updatedAt, quote.markAt);
  f.now += 2_000;
  assert.equal(feed.stateView().radar.some(r => r.symbol === 'X'), false);
  assert.equal(feed.detailView('x', '24h', '1h').perpQuotes.find(q => q.exchange === 'bybit')!.price, 2);
});

test('前一小时和同桶乱序费率不参与坍塌比较，持久化与临时水位均生效', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const sent: string[] = [];
  f.now = f.sourceAt = bucket + 60_000;
  f.binanceHours = null;
  clients.fetchTokenPerpHistory = async () => []; // 无新桶也要守住前次成功采样的来源时间
  const quote: PerpetualQuote = {
    exchange: 'binance', symbol: 'BNUSDT', base: 'BN', quoteCurrency: 'USDT', receivedAt: f.now,
    sourceTime: f.now, fundingAt: bucket - 30_000, bid: null, ask: null, mark: 5,
    last: null, transport: 'ws', fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: null,
  };
  const feed = createTokenRegimeFeed({
    clients, store, now: () => f.now, perpetualQuotes: () => [quote], alertRobotName: '离线替身',
    alertNotify: text => { sent.push(text); return true; },
  });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  const config = feed.alertsView();
  feed.saveAlerts({ expectedRevision: config.revision, config: {
    ...config.config, enabled: true, regimeSwitchEnabled: false, fundingCollapseEnabled: true,
  } });
  store.upsertPerpBars([{ ...hourlyBar('binance', bucket - hour, 100), fundingRate8h: 0.0009, fundingAt: bucket - 10_000 }]);
  assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, null);
  assert.equal(sent.length, 0, '上一小时 11:59:30 的值不能与更晚的 11:59:50 基线比较');
  store.upsertPerpBars([{ ...hourlyBar('binance', bucket, 100), fundingRate8h: 0.0009, fundingAt: bucket + 40_000 }]);
  quote.fundingAt = bucket + 30_000;
  assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, null);
  assert.equal(sent.length, 0, '不能落后于库中同合约已观察值');
  quote.fundingAt = bucket + 50_000;
  quote.fundingRate = 0.0009;
  assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, 0.0009);
  quote.fundingAt = bucket + 45_000;
  quote.fundingRate = 0;
  assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, null);
  assert.equal(sent.length, 0, '不能落后于运行中已观察值');
  quote.fundingAt = f.now;
  assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /8h 折算资金费率.*binance 0\.090%→0\.000%/);
});

test('#201 Gate 张数通过同合约的有效规格换算，feed 的主所、成交额比和明细一致', async t => {
  const { f, clients } = fixture();
  const feed = createTokenRegimeFeed({ clients, now: () => f.now });
  t.after(() => feed.close());
  feed.saveWatchedToken({ id: 'x', symbol: 'X', chains: [] });
  const state = await feed.pollOnce();
  const x = state.radar.find(r => r.symbol === 'X')!;
  assert.deepEqual([x.oiPrimaryVenue, x.oiCoin, x.oiUsd, x.oiToVolume24h], ['bybit', 20, 60, 0.2]);
  const y = state.radar.find(r => r.symbol === 'Y')!;
  assert.deepEqual([y.oiPrimaryVenue, y.oiCoin, y.oiUsd, y.oiToVolume24h], ['gate', 1000, 2000, 10]);
  assert.deepEqual(feed.detailView('x', '24h', '1h').perpQuotes.map(q => [q.exchange, q.oiCoin, q.oiUsd]),
    [['bybit', 20, 40], ['gate', 10, 20]]);
  for (const symbol of ['Z', 'A', 'MISSING']) {
    const row = state.radar.find(r => r.symbol === symbol)!;
    assert.deepEqual([row.oiUsd, row.oiCoin, row.oiPrimaryVenue, row.oiToVolume24h], [null, null, null, null]);
  }
  assert.match(state.sources.find(s => s.key === 'bulk_perp')!.error!, /gate:.*乘数/);

  for (const invalid of ['0', '-1', 'NaN', '']) {
    f.multiplier = invalid;
    const row = (await clients.fetchBulkPerpMarkets()).rows.find(r => r.symbol === 'X_USDT')!;
    assert.deepEqual([row.oiContracts, row.contractSize, row.oiCoin, row.oiUsd], [1000, null, null, null]);
  }
  f.gateAvailable = false;
  f.now += 60_000;
  const degraded = (await feed.pollOnce()).radar.find(r => r.symbol === 'X')!;
  assert.deepEqual([degraded.oiUsd, degraded.oiToVolume24h], [40, 0.4]);
  const gate = feed.detailView('x', '24h', '1h').perpQuotes.find(q => q.exchange === 'gate')!;
  assert.deepEqual([gate.oiContracts, gate.contractSize, gate.oiCoin, gate.fundingRate8h], [1000, null, null, null]);
});

test('#202 Bybit 小时/分钟与 Gate 秒制费率归一，1/4/8h、未知周期及无效来源时间', async t => {
  const { f, clients } = fixture();
  t.after(() => clients.close());
  const snapshot = await clients.fetchBulkPerpMarkets();
  for (const [symbol, hours, expected] of [
    ['XUSDT', 1, 0.0006], ['X_USDT', 4, 0.0006], ['ZUSDT', 4, 0.0006], ['Y_USDT', 8, 0.0003],
    ['AUSDT', null, null], ['Z_USDT', null, null],
  ] as const) {
    const row = snapshot.rows.find(r => r.symbol === symbol)!;
    assert.deepEqual([row.fundingIntervalHours, row.fundingRate8h], [hours, expected], symbol);
    if (expected === null) assert.equal(row.fundingAnnualizedPct, null);
    else assert.ok(Math.abs(row.fundingAnnualizedPct! - expected * 109500) < 1e-9);
  }
  for (const sourceAt of [start - 300_001, start + 5_001, 0]) {
    f.sourceAt = sourceAt;
    const batch = await clients.fetchBulkPerpMarkets();
    assert.equal(batch.venueStatus.bybit.ok, false);
    assert.equal(batch.rows.find(r => r.symbol === 'BNUSDT')!.fundingRate8h, null);
  }
});

test('#202 Binance 按来源时间写活动桶，切换 monitor → REST → monitor 不改变含义或借用旧费率', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const quote: PerpetualQuote = {
    exchange: 'binance', symbol: 'BNUSDT', base: 'BN', quoteCurrency: 'USDT', receivedAt: start,
    sourceTime: start, fundingAt: start, bid: null, ask: null, mark: 5, last: 5, transport: 'ws',
    fundingRate: 0.0006, fundingIntervalHours: 8, nextFundingAt: null,
  };
  const feed = createTokenRegimeFeed({ clients, store, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ id: 'bn', symbol: 'BN', chains: [] });
  let rounds = 0;
  for (const source of ['monitor', 'binance_funding_info', 'monitor']) {
    f.now += 60_000;
    f.sourceAt = quote.receivedAt = f.now;
    quote.fundingAt = source === 'monitor' ? f.now : f.now - 300_001;
    const state = await feed.pollOnce();
    assert.equal(f.premiumRequests, ++rounds, '全市场、1h、4h 每轮复用同一份快照');
    assert.ok(state.radar.find(r => r.symbol === 'BN')!.tags.includes('extreme_pos_funding'));
    const detail = feed.detailView('bn', '24h', '1h');
    const live = detail.perpQuotes[0]!;
    assert.equal(live.fundingSource, source);
    assert.equal(live.fundingRateRaw, source === 'monitor' ? 0.0006 : 0.0003);
    assert.equal(live.fundingIntervalHours, source === 'monitor' ? 8 : 4);
    assert.equal(live.fundingRate8h, 0.0006);
    assert.ok(Math.abs(live.fundingAnnualizedPct! - 65.7) < 1e-9);
    assert.equal(detail.series.at(-1)!.fundingByVenue.binance, 0.0006);
    assert.equal(detail.series[0]!.fundingRate8h, null, '不可向旧桶回填本轮费率');
  }
  // 两个非空来源相冲突时，末桶也必须遵循当前详情的同一取值优先级。
  quote.fundingRate = 0.0009;
  quote.receivedAt = quote.fundingAt = ++f.now;
  await feed.pollOnce();
  assert.equal(store.queryPerpBars('bn', '1h', bucket, f.now)[0]!.fundingRate8h, 0.0009);
  f.binanceHours = null;
  quote.fundingAt = undefined;
  const unavailable = await feed.pollOnce();
  assert.equal(unavailable.watchlist[0]!.fundingRate8h, null);
  assert.equal(unavailable.radar.find(r => r.symbol === 'BN')!.fundingRate8h, null);
  assert.equal(feed.detailView('bn', '24h', '1h').perpQuotes[0]!.fundingIntervalHours, null);
  f.now += 300_001;
  assert.equal(feed.stateView().radar.length, 0);
});

test('#202 Binance 单币客户端不把当前费率写回已闭合桶，周期缺失或无效均置空', async t => {
  const { f, clients } = fixture();
  t.after(() => clients.close());
  const read = async () => (await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 24))[0]!;
  const first = await read();
  assert.equal(first.latestFunding8h, 0.0006);
  assert.equal(first.bars.at(-1)!.fundingRate8h, 0.0006);
  f.lastBar -= hour;
  assert.equal((await read()).bars.at(-1)!.fundingRate8h, null);
  f.lastBar = bucket;
  for (const value of [null, 0, -1, 169]) {
    f.binanceHours = value;
    assert.equal((await read()).bars.at(-1)!.fundingRate8h, null);
  }
});

test('#202 旧版原值不混入新基线，重启后同桶旧来源不覆写已观察的规范值', () => {
  withTempDir('tp-regime-funding-', dir => {
    const dbPath = join(dir, TOKEN_REGIME_DB_FILE);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE perp_bar_samples (
        token_id TEXT, exchange TEXT, interval TEXT, bucket_ts INTEGER, close_price REAL,
        oi_coin REAL, oi_usd REAL, funding_rate_8h REAL, volume_usd REAL,
        PRIMARY KEY (token_id, exchange, interval, bucket_ts)
      )`);
      db.prepare("INSERT INTO perp_bar_samples VALUES ('bn','binance','1h',?,5,40,200,0.0003,100)").run(bucket);
    } finally { db.close(); }
    const store = createTokenRegimeStore({ dir });
    const [bar] = store.queryPerpBars('bn', '1h', bucket, start);
    try {
      assert.deepEqual([bar.oiCoin, bar.closePrice, bar.fundingRate8h], [40, 5, null]);
      store.upsertPerpBars([{ ...bar, fundingRate8h: 0.0006, fundingAt: start }]);
    } finally { store.close(); }
    const reopened = createTokenRegimeStore({ dir });
    try {
      reopened.upsertPerpBars([{ ...bar, fundingRate8h: 0.0001, fundingAt: start - 1 }]);
      const [saved] = reopened.queryPerpBars('bn', '1h', bucket, start);
      assert.deepEqual([saved.fundingRate8h, saved.fundingAt], [0.0006, start]);
    } finally { reopened.close(); }
    const old = new DatabaseSync(dbPath);
    try {
      assert.equal(old.prepare('SELECT funding_rate_8h FROM perp_bar_samples').get()!.funding_rate_8h, 0.0003);
    } finally { old.close(); }
  });
});
