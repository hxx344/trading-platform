import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createTokenRegimeClients } from '../src/token-regime/clients.ts';
import { TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { RadarHistory } from '../src/token-regime/radar-history.ts';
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
  assert.equal(detail.perpVenueCoverage.find(v => v.exchange === 'okx')!.oiCoin, 10);
  assert.equal(detail.perpVenueCoverage.find(v => v.exchange === 'okx')!.oiChange1hPct, null);
  assert.equal(detail.perpVenueCoverage.find(v => v.exchange === 'binance')!.oiChange1hPct, -20);
  assert.deepEqual(detail.token.oiSharedVenues, ['binance']);
  assert.equal(detail.token.oiCoinTotal, 80);
});

function fixture() {
  const f = {
    now: start, sourceAt: start, gateAvailable: true, multiplier: '0.01',
    binanceHours: 4 as number | null, premiumRequests: 0, lastBar: bucket,
    premiumRate: '0.0003', premiumNext: undefined as number | undefined, noKlines: false,
    liveOi: {} as { symbol?: string; openInterest?: string; time?: number },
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
          { symbol: 'XUSDT', markPrice: '2', openInterest: '40', openInterestValue: '80', turnover24h: '100',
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
      const premium = { symbol: 'BNUSDT', lastFundingRate: f.premiumRate, time: f.sourceAt, nextFundingTime: f.premiumNext };
        return Response.json(url.includes('symbol=') ? premium : [premium]);
      }
      if (path.endsWith('/klines') && url.includes('symbol=BNUSDT')) {
        if (f.noKlines) return Response.json([]);
        return Response.json([[f.lastBar - 4 * hour, '', '', '', '4'], [f.lastBar, '', '', '', '5']]);
      }
      if (path.endsWith('/openInterest')) return Response.json(f.liveOi);
      return Response.json([]);
    },
  });
  return { f, clients };
}

function binanceMonitor(at: number): PerpetualQuote {
  return {
    exchange: 'binance', symbol: 'BNUSDT', base: 'BN', quoteCurrency: 'USDT', receivedAt: at,
    sourceTime: at, fundingAt: at, bid: null, ask: null, mark: 5, last: 5, transport: 'ws',
    fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: null,
  };
}

test('币种详情和雷达在监控和 REST 的已知结算点撤下旧费率，保留价格，收到真实零值才恢复', async t => {
  const { f, clients } = fixture();
  const quote = binanceMonitor(start);
  quote.fundingRate = 0.001;
  const due = f.premiumNext = quote.nextFundingAt = start + 1_000;
  const feed = createTokenRegimeFeed({ clients, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  const live = () => feed.detailView('bn', '24h', '1h').perpQuotes[0]!;
  assert.equal(live().fundingRate8h, 0.001);
  f.now = due;
  const state = await feed.pollOnce();
  assert.equal(live().price, 5);
  assert.equal(live().fundingRate8h, null);
  assert.equal(state.radar.find(row => row.symbol === 'BN')!.fundingRate8h, null);
  quote.nextFundingAt = due + 8 * hour;
  quote.nextFundingAtUpdatedAt = due;
  assert.equal(live().fundingRate8h, null);
  quote.fundingAt = due;
  quote.fundingRate = 0;
  assert.equal(live().fundingRate8h, 0);
});

test('雷达在结算前一秒只采样一次，后续纯读按各所期限重算中位数、费差、强度和标签', async t => {
  for (const [label, monitor, late] of [
    ['监控费率与观察池', true, false],
    ['REST 费率且未加入观察池', false, false],
    ['倒计时先到、旧期增量后到', true, true],
  ] as const) await t.test(label, async t => {
    const { f, clients } = fixture();
    const due = f.premiumNext = start + 1_000;
    // 0.1%/4h = 0.2%/8h，第二所真实零费率，合计中位数 0.1%/8h，年化费差 219 个百分点。
    f.premiumRate = '0.001';
    const first = { ...binanceMonitor(start), fundingRate: 0.002, nextFundingAt: due };
    if (late) {
      f.now = start + 500;
      Object.assign(first, { fundingAt: f.now, nextFundingAt: due + 8 * hour, nextFundingAtUpdatedAt: start });
    }
    const second = { ...binanceMonitor(start), exchange: 'bybit', nextFundingAt: due + 1_000 };
    const feed = createTokenRegimeFeed({ clients, now: () => f.now, perpetualQuotes: () => monitor ? [first, second] : [second] });
    t.after(() => feed.close());
    if (monitor) feed.saveWatchedToken({ symbol: 'BN', chains: [] });
    const initial = await feed.pollOnce();
    const before = initial.radar.find(row => row.symbol === 'BN')!;
    assert.equal(before.fundingRate8h, 0.001);
    assert.equal(before.fundingSpreadAnnPct, 219);
    assert.ok(before.tags.includes('funding_spread') && before.tags.includes('extreme_pos_funding'));
    const requests = f.premiumRequests, samples = feed.radarUsage();
    f.now = due - 1;
    const cached = feed.stateView();
    assert.equal(cached.radar.find(row => row.symbol === 'BN')!.fundingVenueCount, 2);
    f.now = due;
    const next = feed.stateView(), row = next.radar.find(r => r.symbol === 'BN')!;
    assert.deepEqual([row.fundingRate8h, row.fundingAnnualizedPct, row.fundingSpreadAnnPct, row.fundingVenueCount], [0, 0, null, 1]);
    assert.deepEqual([row.price, row.tags, row.intensity], [5, [], 0]);
    assert.equal(next.kpis.radarCandidateCount, initial.kpis.radarCandidateCount - 1);
    assert.equal(before.fundingVenueCount, 2);
    if (monitor) {
      const detail = feed.detailView('bn', '24h', '1h');
      assert.equal(detail.perpQuotes.find(q => q.exchange === 'binance')!.fundingRate8h, null);
      assert.equal(next.watchlist[0]!.fundingRate8h, 0);
    }
    f.now = due + 1_000;
    const last = feed.stateView().radar.find(r => r.symbol === 'BN')!;
    assert.deepEqual([last.fundingRate8h, last.fundingAnnualizedPct, last.fundingVenueCount, last.price], [null, null, 0, 5]);
    assert.equal(f.premiumRequests, requests);
    assert.deepEqual(feed.radarUsage(), samples);
  });
});

test('Binance 费率来源择新，同刻优先 monitor，雷达、观察池、详情和历史末桶一致', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const quote = binanceMonitor(start - 1_000);
  const feed = createTokenRegimeFeed({ clients, store, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  for (const [fundingAt, source, rate] of [
    [start - 1_000, 'binance_funding_info', 0.0006],
    [start, 'monitor', 0],
  ] as const) {
    quote.fundingAt = fundingAt;
    const state = await feed.pollOnce();
    const detail = feed.detailView('bn', '24h', '1h');
    const live = detail.perpQuotes[0];
    const saved = store.queryPerpBars('bn', '1h', bucket, f.now)[0];
    assert.deepEqual([state.radar.find(r => r.symbol === 'BN')!.fundingRate8h, state.watchlist[0].fundingRate8h,
      live.fundingRate8h, saved.fundingRate8h], [rate, rate, rate, rate]);
    assert.deepEqual([live.fundingSource, live.fundingAt, saved.fundingAt], [source, start, start]);
    assert.equal(live.fundingIntervalHours, source === 'monitor' ? 8 : 4);
  }
});

for (const [origin, target] of [['monitor', null], ['premiumIndex', null], ['monitor', 'a']] as const) {
  const scenario = target ? '单刷 A 只在雷达发布 BN' : '历史先失败再恢复';
  test(`${scenario}，${origin} 乱序旧费率不能写入 1h/4h 空桶并在下一小时误报`, async t => {
    const { f, clients } = fixture();
    f.now = f.sourceAt = bucket + 58 * 60_000;
    f.binanceHours = null;
    f.noKlines = target === null;
    const quote = binanceMonitor(f.now);
    const store = createTokenRegimeStore();
    const sent: string[] = [];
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
    if (target) {
      feed.saveWatchedToken({ symbol: 'A', chains: [] });
      feed.saveWatchedToken({ id: 'bn-alt', symbol: 'BN', chains: [] });
      const { refreshed, state } = await feed.refreshNow(target);
      assert.equal(refreshed, true);
      assert.equal(state.radar.find(r => r.symbol === 'BN')!.fundingRate8h, 0);
    } else {
      assert.equal((await feed.pollOnce()).watchlist[0].fundingRate8h, 0);
    }
    assert.equal(store.getMaxPerpBucketTs('bn', 'binance', '1h'), null);
    f.noKlines = false;
    f.now += 60_000;
    f.sourceAt = quote.fundingAt = bucket + 57 * 60_000;
    quote.receivedAt = f.now;
    quote.fundingRate = origin === 'monitor' ? 0.0009 : null;
    f.binanceHours = origin === 'premiumIndex' ? 4 : null;
    f.premiumRate = '0.00045';
    const restored = (await feed.pollOnce()).watchlist.filter(r => r.symbol === 'BN').map(r => r.fundingRate8h);
    const recovered = (['1h', '4h'] as const).map(interval => {
      const [saved] = store.queryPerpBars('bn', interval, bucket, f.now);
      return [saved.closePrice, saved.fundingRate8h, saved.fundingAt];
    });
    f.now = f.sourceAt = f.lastBar = quote.receivedAt = quote.fundingAt = bucket + hour;
    quote.fundingRate = 0;
    f.binanceHours = null;
    assert.equal((await feed.pollOnce()).watchlist.find(r => r.symbol === 'BN')!.fundingRate8h, 0);
    assert.deepEqual({ restored, recovered, sent }, {
      restored: target ? [null, null] : [null], recovered: [[5, null, null], [5, null, null]], sent: [],
    });
  });
}

test('读接口和中断的预筛不提交雷达来源、价格历史或费率水位', async t => {
  const { f, clients } = fixture();
  f.binanceHours = null;
  const quote = binanceMonitor(f.now);
  const feed = createTokenRegimeFeed({ clients, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  assert.equal(feed.stateView().watchlist[0].fundingRate8h, 0);
  assert.equal(feed.detailView('bn', '24h', '1h').perpQuotes[0].fundingRate8h, 0);
  const batch = clients.fetchBinanceOpenInterestBatch;
  clients.fetchBinanceOpenInterestBatch = async () => {
    // 初筛完成，最终发布前修改配置使本轮失效。
    feed.saveWatchedToken({ symbol: 'A', chains: [] });
    return new Map();
  };
  const interrupted = await feed.pollOnce();
  assert.deepEqual(interrupted.radar, []);
  clients.fetchBinanceOpenInterestBatch = batch;
  f.now += 4 * 60_000;
  quote.receivedAt = f.now;
  quote.fundingAt = start - 1_000;
  quote.fundingRate = 0.0009;
  const published = await feed.pollOnce();
  const bn = published.radar.find(r => r.symbol === 'BN')!;
  assert.deepEqual([interrupted.perpSourceMode, published.perpSourceMode, bn.change5mPct, bn.fundingRate8h],
    ['public_rest_fallback', 'monitor_perpetual', null, 0.0009]);
});

test('雷达保留 4h 窗口和完整容差，环回与同桶覆盖不混用旧价格或旧 OI', () => {
  const ring = new RadarHistory();
  const minute = 60_000;
  for (let i = 0; i <= 600; i++) ring.publish(i * minute, i + 0.75, { gate: i + 0.25 });
  assert.equal(ring.length, 271);
  assert.equal(ring.byteLength, 271 * 8 * 3);
  assert.deepEqual(ring.near(300 * minute, 30 * minute), { price: 330.75, oiByVenue: { gate: 330.25 } });
  assert.equal(ring.near(300 * minute - 1, 30 * minute), null);
  ring.publish(600 * minute, null, { bybit: 0 });
  assert.deepEqual(ring.near(600 * minute, 0), { price: 600.75, oiByVenue: { bybit: 0 } });
  assert.deepEqual(ring.near(599 * minute, 0), { price: 599.75, oiByVenue: { gate: 599.25 } });
  ring.publish(601 * minute, null, {});
  assert.deepEqual(ring.near(601 * minute, 0), { price: null, oiByVenue: {} });
  ring.trim(500 * minute);
  assert.equal(ring.near(501 * minute, 0), null);
  ring.trim(771 * minute);
  assert.equal(ring.length, 0);
});

function radarFixture() {
  const { clients } = fixture();
  let at = bucket, price = 100;
  let targets: readonly string[] = [];
  clients.fetchBulkPerpMarkets = async () => ({
    rows: [
      { exchange: 'hyperliquid', symbol: 'BN', base: 'BN', price, oiCoin: price, oiUsd: price * price,
        fundingRate8h: null, fundingAnnualizedPct: null, change24hPct: null, volume24hUsd: null, updatedAt: at },
      { exchange: 'hyperliquid', symbol: 'X', base: 'X', price: 1, oiCoin: 1, oiUsd: 1,
        fundingRate8h: 0.0006, fundingAnnualizedPct: 65.7, change24hPct: null, volume24hUsd: null, updatedAt: at },
    ],
    venueStatus: { hyperliquid: { ok: true, at, cooldownUntil: null, error: null } },
  });
  clients.fetchBinanceOpenInterestBatch = async symbols => { targets = symbols; return new Map(); };
  const feed = createTokenRegimeFeed({ clients, now: () => at });
  const publish = async (minute: number, value: number) => {
    at = bucket + minute * 60_000;
    price = value;
    const state = await feed.pollOnce();
    const row = state.radar.find(r => r.symbol === 'BN')!;
    assert.equal(targets.includes('BN'), row.tags.length > 0, 'Top20 预筛与展示的标签判定一致');
    return { row, first: state.radar[0]!.symbol };
  };
  return { feed, publish };
}

test('#284 雷达后台两分钟采样回拨到 59 分钟，页面每分钟采样精确命中 59 桶，预筛不误补 OI', async t => {
  const { feed, publish } = radarFixture();
  t.after(() => feed.close());
  for (let minute = 10; minute <= 60; minute += 2) await publish(minute, minute === 14 ? 202 : 100);
  feed.stateView();
  await publish(59, 110);
  await publish(59, 200); // 同一时刻覆盖
  for (let minute = 60; minute <= 73; minute++) await publish(minute, 202);
  const { row, first } = await publish(74, 202);
  assert.deepEqual([row.change15mPct, row.oiChange15mPct, row.change1hPct, row.oiChange1hPct], [1, 1, 0, 0]);
  assert.deepEqual([row.tags, row.intensity, first], [[], 0, 'X']);
  const spike = await publish(75, 404);
  assert.deepEqual([spike.row.tags, spike.row.intensity, spike.first], [['oi_surge', 'price_spike'], 80, 'BN']);
});

test('#284 雷达缺采等距取早桶，回拨淘汰未来桶，容量裁剪后不恢复已过期样本', async t => {
  const { feed, publish } = radarFixture();
  t.after(() => feed.close());
  await publish(1, 100);
  await publish(3, 200);
  assert.equal((await publish(17, 202)).row.change15mPct, 102);
  await publish(5, 100);
  assert.equal((await publish(32, 202)).row.change15mPct, null, '旧时间轴的 17 桶不再参与');
  for (let minute = 33; minute <= 1500; minute++) await publish(minute, 100);
  assert.equal((await publish(1501, 101)).row.change15mPct, 1);
  assert.deepEqual(feed.radarUsage(), { symbols: 2, points: 542, bytes: 2 * 271 * 8 * 3 });
  assert.equal((await publish(47, 100)).row.change15mPct, null, '32 桶已淘汰');
});

test('Binance 单币 OI 两个读取入口均校验合约与时效，雷达随来源到期', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const quote = binanceMonitor(f.now);
  const feed = createTokenRegimeFeed({ clients, store, now: () => f.now, perpetualQuotes: () => [quote] });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  for (const [symbol, time] of [
    ['BNUSDT', start - 300_001], ['BNUSDT', start + 5_001], ['BNUSDT', undefined],
    ['BNUSDC', start], [undefined, start],
  ] as const) {
    f.liveOi = { symbol, openInterest: '20', time };
    const radar = (await feed.pollOnce()).radar.find(r => r.symbol === 'BN')!;
    const coverage = feed.detailView('bn', '24h', '1h').perpVenueCoverage.find(v => v.exchange === 'binance')!;
    const [bar] = store.queryPerpBars('bn', '1h', bucket, f.now);
    assert.deepEqual([radar.oiCoin, radar.oiUsd, radar.oiPrimaryVenue, coverage.oiCoin, bar.oiCoin],
      [null, null, null, null, null]);
  }
  f.liveOi = { symbol: 'BNUSDT', openInterest: '20', time: start - 299_000 };
  const fresh = (await feed.pollOnce()).radar.find(r => r.symbol === 'BN')!;
  assert.deepEqual([fresh.oiCoin, fresh.oiUsd, fresh.updatedAt], [20, 100, start - 299_000]);
  assert.equal(store.queryPerpBars('bn', '1h', bucket, f.now)[0].oiCoin, 20);
  f.now += 2_000;
  assert.equal(feed.stateView().radar.some(r => r.symbol === 'BN'), false);
  f.now = f.lastBar = bucket + hour;
  f.liveOi.time = f.now - 1_000;
  const current = (await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 24))[0].bars.at(-1)!;
  assert.equal(current.oiCoin, null, '上一小时的实时 OI 不可填进新小时');
});

test('重启首轮先恢复 4h 同合约资金费率水位，避免空白 1h 桶倒灌', async () => {
  await withTempDir('tp-regime-funding-restart-', async dir => {
    const seed = createTokenRegimeStore({ dir });
    try {
      seed.saveWatchedToken({ symbol: 'BN', chains: [] }, start);
      seed.upsertPerpBars([{ ...hourlyBar('binance', bucket, 100), interval: '4h', fundingAt: start, fundingRate8h: 0 }]);
    } finally { seed.close(); }
    const { f, clients } = fixture();
    f.sourceAt = start - 1_000;
    const store = createTokenRegimeStore({ dir });
    const feed = createTokenRegimeFeed({ store, clients, now: () => f.now });
    try {
      const state = await feed.pollOnce();
      assert.equal(state.radar.find(r => r.symbol === 'BN')!.fundingRate8h, null);
      assert.equal(state.watchlist[0].fundingRate8h, null);
      assert.equal(feed.detailView('bn', '24h', '1h').perpQuotes[0].fundingRate8h, null);
      assert.equal(store.queryPerpBars('bn', '1h', bucket, start)[0].fundingRate8h, null);
      assert.equal(store.queryPerpBars('bn', '4h', bucket, start)[0].fundingRate8h, 0);
    } finally { feed.close(); }
  });
});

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

test('P1-17 Bybit V5 单边 OI 优先与双边折半，旧双边库行升级隔离且新写入保留双边旧列支持回滚', async () => {
  const clients = createTokenRegimeClients({
    now: () => start,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/v5/market/tickers') && url.includes('bybit')) {
        return Response.json({
          retCode: 0,
          time: start,
          result: {
            list: [
              {
                symbol: 'SINGLEUSDT',
                markPrice: '2',
                singleOpenInterest: '30',
                singleOpenInterestValue: '60',
                openInterest: '60',
                openInterestValue: '120',
                turnover24h: '100',
                fundingIntervalHour: '8',
                fundingRate: '0.0001',
              },
              {
                symbol: 'DOUBLEUSDT',
                markPrice: '4',
                openInterest: '50',
                openInterestValue: '200',
                turnover24h: '500',
                fundingIntervalHour: '8',
                fundingRate: '0.0001',
              },
            ],
          },
        });
      }
      if (path.endsWith('/v5/market/kline')) {
        return Response.json({
          retCode: 0,
          result: {
            list: [
              [String(bucket), '2', '2', '2', '2', '10', '20'],
              [String(bucket - hour), '2', '2', '2', '2', '10', '20'],
            ],
          },
        });
      }
      if (path.endsWith('/v5/market/open-interest')) {
        return Response.json({
          retCode: 0,
          result: {
            list: [
              { timestamp: String(bucket), singleOpenInterest: '15', openInterest: '30' },
              { timestamp: String(bucket - hour), openInterest: '40' },
            ],
          },
        });
      }
      return Response.json({ code: '0', data: [] });
    },
  });
  try {
    const bulk = await clients.fetchBulkPerpMarkets();
    const singleRow = bulk.rows.find(r => r.exchange === 'bybit' && r.symbol === 'SINGLEUSDT')!;
    const doubleRow = bulk.rows.find(r => r.exchange === 'bybit' && r.symbol === 'DOUBLEUSDT')!;
    assert.deepEqual([singleRow.oiCoin, singleRow.oiUsd], [30, 60], '存在 singleOpenInterest 时不二次折半');
    assert.deepEqual([doubleRow.oiCoin, doubleRow.oiUsd], [25, 100], '仅存在双边 openInterest 时必须折半对齐单边口径');

    const hist = await clients.fetchTokenPerpHistory('single', 'SINGLE', '1h', 24);
    const bybitHist = hist.find(h => h.exchange === 'bybit')!;
    assert.equal(bybitHist.ok, true);
    assert.deepEqual(
      bybitHist.bars.map(b => [b.bucketTs, b.oiCoin, b.oiUsd]),
      [
        [bucket - hour, 20, 40],
        [bucket, 15, 30],
      ],
    );
  } finally {
    await clients.close();
  }

  await withTempDir('tp-regime-bybit-oi-v2-', async dir => {
    const dbPath = join(dir, TOKEN_REGIME_DB_FILE);
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`CREATE TABLE perp_bar_samples (
        token_id TEXT, exchange TEXT, interval TEXT, bucket_ts INTEGER, close_price REAL,
        oi_coin REAL, oi_usd REAL, funding_rate_8h REAL, volume_usd REAL,
        PRIMARY KEY (token_id, exchange, interval, bucket_ts)
      )`);
      legacy.prepare("INSERT INTO perp_bar_samples VALUES ('bn','bybit','1h',?,2,200,400,NULL,100)").run(bucket - hour);
      legacy.prepare("INSERT INTO perp_bar_samples VALUES ('bn','binance','1h',?,2,100,200,NULL,100)").run(bucket - hour);
    } finally {
      legacy.close();
    }

    const store = createTokenRegimeStore({ dir });
    try {
      const before = store.queryPerpBars('bn', '1h', bucket - hour, start);
      const oldBybit = before.find(b => b.exchange === 'bybit')!;
      const oldBinance = before.find(b => b.exchange === 'binance')!;
      assert.deepEqual([oldBybit.oiCoin, oldBybit.oiUsd], [null, null], '升级前双边 Bybit 旧行不得混入新版单边基线');
      assert.deepEqual([oldBinance.oiCoin, oldBinance.oiUsd], [100, 200], '非 Bybit 历史行保持可读');

      store.upsertPerpBars([{
        tokenId: 'bn', exchange: 'bybit', interval: '1h', bucketTs: bucket,
        closePrice: 2, oiCoin: 100, oiUsd: 200, fundingRate8h: null, volumeUsd: 50,
      }]);
      const latestBybit = store.queryPerpBars('bn', '1h', bucket, start).find(b => b.exchange === 'bybit')!;
      assert.deepEqual([latestBybit.oiCoin, latestBybit.oiUsd], [100, 200]);
    } finally {
      store.close();
    }

    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw.prepare(
        "SELECT oi_coin, oi_usd, oi_coin_v2, oi_usd_v2 FROM perp_bar_samples WHERE exchange = 'bybit' AND bucket_ts = ?",
      ).get(bucket) as { oi_coin: number; oi_usd: number; oi_coin_v2: number; oi_usd_v2: number };
      assert.deepEqual([row.oi_coin_v2, row.oi_usd_v2], [100, 200]);
      assert.deepEqual([row.oi_coin, row.oi_usd], [200, 400], '旧列同步保留双边值确保回滚 v0.327.0 零跳变');
    } finally {
      raw.close();
    }
  });
});

test('P1-19 三所历史 OI 限流透传冷却，L214 闭合历史桶仅允许 NULL OI 单向补齐且绝不覆写已确认值', async () => {
  const clients = createTokenRegimeClients({
    now: () => start,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/fapi/v1/klines')) return Response.json([[bucket, '', '', '', '5', '', '', '100']]);
      if (path.endsWith('/futures/data/openInterestHist')) return new Response('rate limited', { status: 429 });
      if (path.endsWith('/fapi/v1/openInterest')) return Response.json({});
      if (path.endsWith('/fapi/v1/premiumIndex') || path.endsWith('/fapi/v1/fundingInfo')) return Response.json([]);
      if (path.endsWith('/api/v5/market/candles')) return Response.json({ code: '0', data: [[String(bucket), '5', '5', '5', '5', '10', '50', '50']] });
      if (path.endsWith('/api/v5/rubik/stat/contracts/open-interest-history')) return Response.json({ code: '50011', data: [] });
      if (path.endsWith('/v5/market/kline')) return Response.json({ retCode: 0, result: { list: [[String(bucket), '5', '5', '5', '5', '10', '50']] } });
      if (path.endsWith('/v5/market/open-interest')) return Response.json({ retCode: 10006, result: { list: [] } });
      return Response.json([]);
    },
  });
  try {
    const res = await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 24);
    assert.equal(res.every(r => r.ok), true, 'K 线正常时子请求 OI 限流保留 K 线但必须触发冷却');
    const cd = clients.getCooldownSnapshot();
    assert.ok((cd['venue:binance'] ?? 0) > start, 'Binance openInterestHist 429 必须触发 venue:binance 冷却');
    assert.ok((cd['venue:okx'] ?? 0) > start, 'OKX open-interest-history 50011 必须触发 venue:okx 冷却');
    assert.ok((cd['venue:bybit'] ?? 0) > start, 'Bybit open-interest 10006 必须触发 venue:bybit 冷却');
  } finally {
    await clients.close();
  }

  await withTempDir('tp-regime-oi-null-backfill-', async dir => {
    const store = createTokenRegimeStore({ dir });
    try {
      for (const exchange of ['binance', 'bybit'] as const) {
        store.upsertPerpBars([
          { tokenId: 'bn', exchange, interval: '1h', bucketTs: bucket - 2 * hour, closePrice: 5, oiCoin: 50, oiUsd: 250, fundingRate8h: null, volumeUsd: 100 },
          { tokenId: 'bn', exchange, interval: '1h', bucketTs: bucket - hour, closePrice: 5, oiCoin: null, oiUsd: null, fundingRate8h: null, volumeUsd: 100 },
          { tokenId: 'bn', exchange, interval: '1h', bucketTs: bucket, closePrice: 5, oiCoin: 80, oiUsd: 400, fundingRate8h: null, volumeUsd: 100 },
        ]);
        // 后续轮询补回闭合历史桶的 OI：仅 bucket-hour 为 NULL 允许补齐；bucket-2h 已有值绝不可被覆写（L214）
        store.upsertPerpBars([
          { tokenId: 'bn', exchange, interval: '1h', bucketTs: bucket - 2 * hour, closePrice: 99, oiCoin: 999, oiUsd: 9999, fundingRate8h: null, volumeUsd: 999 },
          { tokenId: 'bn', exchange, interval: '1h', bucketTs: bucket - hour, closePrice: 99, oiCoin: 60, oiUsd: 300, fundingRate8h: null, volumeUsd: 999 },
        ]);
      }
      const rows = store.queryPerpBars('bn', '1h', bucket - 2 * hour, start);
      for (const exchange of ['binance', 'bybit'] as const) {
        const b2 = rows.find(r => r.exchange === exchange && r.bucketTs === bucket - 2 * hour)!;
        const b1 = rows.find(r => r.exchange === exchange && r.bucketTs === bucket - hour)!;
        assert.deepEqual([b2.closePrice, b2.oiCoin, b2.oiUsd], [5, 50, 250], `${exchange} 已确认闭合桶不可覆写`);
        assert.deepEqual([b1.closePrice, b1.oiCoin, b1.oiUsd], [5, 60, 300], `${exchange} 缺失 NULL OI 闭合桶应单向补齐且不改价格`);
      }
    } finally {
      store.close();
    }

    const raw = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
    try {
      const filledBybit = raw.prepare(
        "SELECT oi_coin, oi_usd, oi_coin_v2, oi_usd_v2 FROM perp_bar_samples WHERE exchange = 'bybit' AND bucket_ts = ?",
      ).get(bucket - hour) as { oi_coin: number; oi_usd: number; oi_coin_v2: number; oi_usd_v2: number };
      assert.deepEqual([filledBybit.oi_coin_v2, filledBybit.oi_usd_v2, filledBybit.oi_coin, filledBybit.oi_usd], [60, 300, 120, 600]);
    } finally {
      raw.close();
    }
  });
});

for (const [venue, period, restart, rollover, limited] of [
  ['binance', '1h', true, false, true], ['okx', '4h', false, false, true], ['bybit', '4h', true, true, true],
  ['binance', '1h', false, true, false], ['okx', '4h', false, true, false],
] as const) {
  const scenario = limited ? `历史 OI 限流后回补首轮最老桶，重启=${restart}，跨桶=${rollover}` : '正常跨桶收盘只更新上轮末桶价量';
  test(`#266 ${venue} ${period} ${scenario}`, async () => {
    await withTempDir('tp-regime-oi-repair-', async dir => {
      let clock = start, failed = limited;
      const step = period === '1h' ? hour : 4 * hour;
      const first = bucket - 99 * step;
      const calls: Array<{ venue: string; period: string; limit: number; oi: boolean; end: number | null }> = [];
      const open = () => {
        const store = createTokenRegimeStore({ dir });
        const clients = createTokenRegimeClients({
          now: () => clock,
          fetchImpl: async raw => {
            const { hostname, pathname, searchParams: params } = new URL(raw);
            const exchange = hostname.includes('binance') ? 'binance' : hostname.includes('okx') ? 'okx' : 'bybit';
            if (pathname.endsWith('/openInterest')) return new Response('', { status: 503 });
            if (!params.has('limit')) return Response.json([]);
            const frame = params.get('period') ?? params.get('bar') ?? params.get('intervalTime') ?? params.get('interval');
            const interval = ['4h', '4H', '240'].includes(frame!) ? '4h' : '1h';
            const size = interval === '1h' ? hour : 4 * hour;
            const limit = Number(params.get('limit'));
            const oi = /open-interest|openInterestHist/.test(pathname);
            const end = Number(params.get(exchange === 'okx' ? 'end' : 'endTime')) || null;
            calls.push({ venue: exchange, period: interval, limit, oi, end });
            if (failed && exchange === venue && period === interval && oi) {
              return new Response('', { status: 429, headers: { 'Retry-After': '120' } });
            }
            const last = Math.floor((end ?? clock) / size) * size;
            const times = Array.from({ length: limit }, (_, i) => last - (limit - 1 - i) * size);
            const values = times.map(ts => {
              if (!oi) {
                const price = clock === start || failed ? '5' : '9';
                return [ts, '', '', '', price, '', price + '0', price + '0'];
              }
              if (exchange === 'binance') return { timestamp: ts, sumOpenInterest: '10', sumOpenInterestValue: '50' };
              if (exchange === 'okx') return [ts, '100', '10', '50'];
              return { timestamp: ts, openInterest: '20' };
            });
            if (exchange === 'binance') return Response.json(values);
            if (exchange === 'okx') return Response.json({ code: '0', data: values.reverse() });
            return Response.json({ retCode: 0, result: { list: values.reverse() } });
          },
        });
        clients.fetchBulkPerpMarkets = async () => ({ rows: [], venueStatus: {} });
        clients.fetchBinanceOpenInterestBatch = async () => new Map();
        return { store, feed: createTokenRegimeFeed({ store, clients, now: () => clock }) };
      };
      let stack = open();
      const read = () => stack.store.queryPerpBars('bn', period, first, bucket).filter(b => b.exchange === venue);
      try {
        stack.feed.saveWatchedToken({ symbol: 'BN', chains: [] });
        const firstPoll = await stack.feed.pollOnce();
        assert.equal(read().length, 100);
        const tail = () => read().slice(98).map(b => [b.closePrice, b.volumeUsd]);
        assert.deepEqual(tail(), [[5, 50], [5, 50]]);
        if (!limited) {
          assert.equal(firstPoll.sources.find(s => s.key === 'history_oi')!.degraded, false);
          stack.store.upsertPerpBars([{ ...read()[99]!, closePrice: 11, volumeUsd: 110, oiCoin: 77 }], { oiOnly: true });
          assert.deepEqual(tail(), [[5, 50], [5, 50]], '只补 OI 不能覆写活动桶的价量与已有 OI');
          assert.equal(read()[99]!.oiCoin, 10);
          clock += step;
          await stack.feed.pollOnce();
          assert.deepEqual(tail(), [[5, 50], [9, 90]], '第 99 桶已闭合，第 100 桶须更新为最终价量');
          assert.equal(stack.store.getMaxPerpBucketTs('bn', venue, period), bucket + step);
          return;
        }
        assert.equal(read()[0]!.oiCoin, null);
        assert.match(firstPoll.sources.find(s => s.key === 'history_oi')!.error!, new RegExp(`${venue} ${period} 缺 99 桶`));
        const coverage = stack.feed.detailView('bn', '30d', period).perpVenueCoverage.find(v => v.exchange === venue)!;
        assert.match(coverage.error!, /历史 OI 覆盖不足/);
        stack.store.upsertPerpBars([{ ...read()[1]!, oiCoin: 77, oiUsd: 385 }]);
        calls.length = 0;
        clock += 60_000;
        await stack.feed.pollOnce(undefined, { forceSlow: true });
        assert.equal(calls.filter(c => c.venue === venue).length, 0, '手动轮不绕过 429 冷却');
        if (restart) {
          stack.feed.close();
          stack = open();
          const gap = stack.store.perpOiGaps('bn', clock).find(g => g.exchange === venue && g.interval === period);
          assert.deepEqual([gap?.missing, gap?.retryAt], [98, start + 120_000]);
          await stack.feed.pollOnce(undefined, { forceSlow: true });
          assert.equal(calls.filter(c => c.venue === venue).length, 0, '重启后仍遵守 429 冷却');
        }
        calls.length = 0;
        failed = false;
        clock += rollover ? step : 60_000;
        await stack.feed.pollOnce();
        assert.equal(read()[0]!.oiCoin, 10, '最老桶补齐');
        assert.deepEqual([read()[1]!.oiCoin, read()[1]!.closePrice, read()[98]!.closePrice], [77, 5, 5]);
        if (rollover) assert.deepEqual(tail(), [[5, 50], [9, 90]], '普通采样同时补 OI 仍要收盘');
        if (!restart && period === '4h') assert.deepEqual(tail(), [[5, 50], [5, 50]], '只补 OI 保留活动桶价量');
        assert.equal(read().filter(b => b.oiCoin === null).length, 0);
        assert.deepEqual(calls.filter(c => c.limit === 100 && c.period === period), [
          { venue, period, limit: 100, oi: true, end: rollover ? bucket + step - 1 : null },
        ], '仅缺口所使用单次扩大后的 OI 请求');
        if (!restart && period === '4h') assert.equal(calls.filter(c => c.period === period).length, 1, '4h 提前重试只补 OI');
        calls.length = 0;
        clock += 60_000;
        const next = await stack.feed.pollOnce();
        assert.equal(calls.some(c => c.limit === 100 && c.period === period), false);
        if (!rollover) assert.equal(next.sources.find(s => s.key === 'history_oi')!.degraded, false);
        stack.feed.close();
        stack = open();
        calls.length = 0;
        clock += 60_000;
        await stack.feed.pollOnce();
        assert.equal(read()[0]!.oiCoin, 10);
        assert.equal(calls.some(c => c.limit === 100 && c.period === period), false, '已补齐重启后保持增量');
      } finally { stack.feed.close(); }
    });
  });
}

test('#266 历史 OI 拒绝负值、保留零值，旧库中的负值也显示缺口并允许单向修补', async () => {
  await withTempDir('tp-regime-invalid-oi-', async dir => {
    let repaired = false;
    const oldest = bucket - 60 * hour;
    const clients = createTokenRegimeClients({
      now: () => start,
      fetchImpl: async raw => {
        const { hostname, pathname, searchParams } = new URL(raw);
        if (!searchParams.has('limit')) return Response.json([]);
        const oi = /open-interest|openInterestHist/.test(pathname);
        const times = Number(searchParams.get('limit')) === 100 ? [oldest, bucket - hour, bucket] : [bucket - hour, bucket];
        const rows = times.map(ts => {
          if (!oi) return [ts, '', '', '', '5', '', '50', '50'];
          const value = repaired ? '10' : ts === oldest ? '-1' : '0';
          if (hostname.includes('binance')) return { timestamp: ts, sumOpenInterest: value, sumOpenInterestValue: value };
          if (hostname.includes('okx')) return [ts, '100', value, value];
          return { timestamp: ts, singleOpenInterest: value };
        });
        if (hostname.includes('binance')) return Response.json(rows);
        if (hostname.includes('okx')) return Response.json({ code: '0', data: rows });
        return Response.json({ retCode: 0, result: { list: rows } });
      },
    });
    clients.fetchBulkPerpMarkets = async () => ({ rows: [], venueStatus: {} });
    clients.fetchBinanceOpenInterestBatch = async () => new Map();
    const store = createTokenRegimeStore({ dir });
    const feed = createTokenRegimeFeed({ store, clients, now: () => start });
    try {
      feed.saveWatchedToken({ symbol: 'BN', chains: [] });
      const results = await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 100);
      for (const result of results) {
        assert.deepEqual(result.bars.map(b => [b.oiCoin, b.oiUsd]), [[null, null], [0, 0], [0, 0]], result.exchange);
        store.upsertPerpBars(result.bars);
      }
      const raw = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      try {
        raw.prepare('UPDATE perp_bar_samples SET oi_coin=-1, oi_usd=-1, oi_coin_v2=-1, oi_usd_v2=-1 WHERE bucket_ts=?').run(oldest);
      } finally { raw.close(); }
      const before = store.queryPerpBars('bn', '1h', oldest, oldest);
      assert.equal(before.length, 3);
      assert.ok(before.every(b => b.oiCoin === null && b.oiUsd === null));
      assert.deepEqual(store.perpOiGaps('bn', start).map(g => g.missing), [1, 1, 1]);
      assert.equal(feed.stateView().sources.find(s => s.key === 'history_oi')!.degraded, true);
      repaired = true;
      await feed.pollOnce();
      const filled = store.queryPerpBars('bn', '1h', oldest, oldest);
      assert.deepEqual(filled.map(b => [b.exchange, b.oiCoin, b.oiUsd]), [
        ['binance', 10, 10], ['bybit', 10, 50], ['okx', 10, 10],
      ]);
      const zeros = store.queryPerpBars('bn', '1h', bucket - hour, bucket - hour);
      assert.deepEqual(zeros.map(b => [b.oiCoin, b.oiUsd]), [[0, 0], [0, 0], [0, 0]]);
      assert.deepEqual(store.perpOiGaps('bn', start), []);
      assert.equal(feed.stateView().sources.find(s => s.key === 'history_oi')!.degraded, false);
    } finally { feed.close(); }
  });
});

for (const period of ['1h', '4h'] as const) {
  test(`#266 仅 ${period} 回补退避，1h 小页遇到更长的 Retry-After，重启后批量和单币请求都等到新期限`, async () => {
    await checkLongerRetryAfter(period);
  });
}

async function checkLongerRetryAfter(period: '1h' | '4h') {
  await withTempDir('tp-regime-oi-second-limit-', async dir => {
    let now = start;
    const calls: string[] = [];
    const open = () => {
      const store = createTokenRegimeStore({ dir });
      const clients = createTokenRegimeClients({
        now: () => now,
        fetchImpl: async raw => {
          const { hostname, pathname, searchParams } = new URL(raw);
          if (!hostname.includes('binance')) return Response.json([]);
          calls.push(pathname);
          const limit = Number(searchParams.get('limit'));
          const frame = searchParams.get('interval') ?? searchParams.get('period');
          const step = frame === '4h' ? 4 * hour : hour;
          const times = Array.from({ length: limit }, (_, i) => bucket - (limit - 1 - i) * step);
          if (pathname.endsWith('/klines')) {
            return Response.json(times.map(ts => [ts, '', '', '', '5']));
          }
          if (pathname.endsWith('/openInterestHist')) {
            calls.push(`oi:${frame}:${limit}`);
            if (now === start && frame === period) return new Response('', { status: 503 });
            if (now === start + 20_000 && frame === '1h') return new Response('', { status: 429, headers: { 'Retry-After': '300' } });
            return Response.json(times.map(timestamp => ({ timestamp, sumOpenInterest: '10', sumOpenInterestValue: '50' })));
          }
          return Response.json([]);
        },
      });
      return { store, feed: createTokenRegimeFeed({ store, clients, now: () => now }) };
    };
    let stack = open();
    try {
      stack.feed.saveWatchedToken({ symbol: 'BN', chains: [] });
      await stack.feed.pollOnce();
      assert.ok(calls.includes(`oi:${period}:100`));
      const gaps = stack.store.perpOiGaps('bn', now);
      assert.deepEqual(gaps.map(g => [g.interval, g.missing, g.attempts, g.retryAt]), [[period, 99, 1, start + 60_000]]);
      const first = gaps[0]!;
      calls.length = 0;
      now += 20_000;
      await stack.feed.pollOnce(undefined, { forceSlow: period === '1h' });
      assert.deepEqual(calls.filter(c => c.startsWith('oi:')), ['oi:1h:24']);
      stack.feed.close();
      now += 10_000;
      stack = open();
      const until = start + 320_000;
      assert.equal(stack.store.oiVenueCooldowns(now).binance, until);
      const after = stack.store.perpOiGaps('bn', now);
      assert.deepEqual(after.map(g => ({ ...g })), [{ ...first, retryAt: until, venueUntil: until }]);
      calls.length = 0;
      await stack.feed.pollOnce(undefined, { forceSlow: true });
      now = until - 1;
      await stack.feed.pollOnce();
      assert.equal(calls.length, 0);
      now = until;
      await stack.feed.pollOnce();
      assert.ok(calls.includes(`oi:${period}:100`));
      assert.ok(calls.some(path => path.endsWith('/ticker/24hr')));
      assert.equal(stack.store.perpOiGaps('bn', now).length, 0);
    } finally { stack.feed.close(); }
  });
}

test('#266 缺口持续时指数退避，明确无合约不反复回补', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients, now: () => f.now });
  t.after(() => feed.close());
  const calls: string[] = [];
  clients.fetchBulkPerpMarkets = async () => ({ rows: [], venueStatus: {} });
  clients.fetchTokenPerpHistory = async (tokenId, _symbol, interval, limit, _signal, plan) => {
    calls.push(`${interval}:${limit}:${[...plan!.keys()]}`);
    return [...plan!.keys()].map(exchange => ({
      exchange, ok: exchange === 'binance', notListed: exchange !== 'binance',
      bars: exchange === 'binance' ? [{ ...hourlyBar(exchange, bucket - 60 * hour, 10), tokenId, interval, oiCoin: null, oiUsd: null }] : [],
      latestOiCoin: null, latestFunding8h: null, error: null,
    }));
  };
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  for (let i = 0; i < 4; i++, f.now += 60_000) await feed.pollOnce();
  assert.deepEqual(calls, ['1h:100:binance,okx,bybit', '4h:100:binance,okx,bybit',
    '1h:100:binance', '4h:100:binance', '1h:24:binance', '1h:100:binance', '4h:100:binance']);
});

test('#266 最早一页持续缺数时仍轮转后续窗口，不让单个旧缺口挡住近期修复', async t => {
  const { f, clients } = fixture();
  const store = createTokenRegimeStore();
  const feed = createTokenRegimeFeed({ store, clients, now: () => f.now });
  t.after(() => feed.close());
  feed.saveWatchedToken({ symbol: 'BN', chains: [] });
  const holes = [bucket - 210 * hour, bucket - 80 * hour];
  store.upsertPerpBars(holes.map(ts => ({ ...hourlyBar('binance', ts, 1), oiCoin: null, oiUsd: null })));
  const windows: number[] = [];
  clients.fetchBulkPerpMarkets = async () => ({ rows: [], venueStatus: {} });
  clients.fetchTokenPerpHistory = async (_id, _symbol, interval, _limit, _signal, plan) => {
    const target = plan?.get('binance')?.gaps?.[0];
    if (interval !== '1h' || !target) return [];
    windows.push(target.bucketTs);
    if (target.bucketTs === holes[0]) return [];
    return [{ exchange: 'binance', ok: true, bars: [hourlyBar('binance', target.bucketTs, 50)],
      latestOiCoin: null, latestFunding8h: null, error: null }];
  };
  for (let i = 0; i < 3; i++, f.now += 60_000) await feed.pollOnce();
  assert.deepEqual(windows, [...holes, holes[0]]);
  assert.equal(store.perpOiGaps('bn', f.now)[0]?.missing, 1);
});

test('P1-20 OKX/Bybit 严格校验业务码与结构化 notListed，临时业务错误与含“无”字报错不误封 100 根回补', async () => {
  let nowTs = start;
  let okxCode = '50001';
  let bybitRetCode = 10002;
  const clients = createTokenRegimeClients({
    now: () => nowTs,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/api/v5/public/open-interest') || path.endsWith('/api/v5/market/tickers')) {
        return Response.json({ code: okxCode, msg: 'service busy', data: [] });
      }
      if (path.endsWith('/api/v5/market/candles')) {
        return Response.json({ code: okxCode, msg: 'err', data: [] });
      }
      if (path.endsWith('/api/v5/rubik/stat/contracts/open-interest-history')) {
        return Response.json({ code: '0', data: [] });
      }
      if (path.endsWith('/v5/market/kline')) {
        return Response.json({ retCode: bybitRetCode, retMsg: 'err', result: { list: [] } });
      }
      if (path.endsWith('/v5/market/open-interest')) {
        return Response.json({ retCode: 0, result: { list: [] } });
      }
      if (path.endsWith('/fapi/v1/klines')) return Response.json([[bucket, '', '', '', '5', '', '', '100']]);
      return Response.json([]);
    },
  });
  try {
    const bulkErr = await clients.fetchBulkPerpMarkets();
    assert.equal(bulkErr.venueStatus.okx.ok, false, 'OKX 非 0 业务码不得静默判成空列表成功');

    // 越过 bulk 失败的 30s 冷却后验证单币历史对非 0 业务码的严格校验
    nowTs += 31_000;
    const transientHist = await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 100);
    const okxErr = transientHist.find(r => r.exchange === 'okx')!;
    const bybitErr = transientHist.find(r => r.exchange === 'bybit')!;
    assert.deepEqual([okxErr.ok, okxErr.notListed], [false, false]);
    assert.match(okxErr.error ?? '', /50001/);
    assert.deepEqual([bybitErr.ok, bybitErr.notListed], [false, false]);
    assert.match(bybitErr.error ?? '', /10002/);

    okxCode = '51001';
    bybitRetCode = 10001;
    const unlistedHist = await clients.fetchTokenPerpHistory('bn', 'BN', '1h', 100);
    const okxUnlisted = unlistedHist.find(r => r.exchange === 'okx')!;
    const bybitUnlisted = unlistedHist.find(r => r.exchange === 'bybit')!;
    assert.deepEqual([okxUnlisted.ok, okxUnlisted.notListed], [false, true]);
    assert.deepEqual([bybitUnlisted.ok, bybitUnlisted.notListed], [false, true]);
  } finally {
    await clients.close();
  }

  await withTempDir('tp-regime-not-listed-feed-', async dir => {
    let clock = start;
    let conclusive = false;
    const calls: Array<{ interval: string; limit: number }> = [];
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'nl', symbol: 'NL', chains: [] }, clock - 60_000);
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => clock,
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async (tokenId, _symbol, interval, limit) => {
          calls.push({ interval, limit });
          const bar = { tokenId, exchange: 'binance', interval, bucketTs: bucket, closePrice: 2, oiCoin: 100, oiUsd: 200, fundingRate8h: 0, volumeUsd: 100 };
          return [
            { exchange: 'binance', ok: true, notListed: false, bars: [bar], latestOiCoin: 100, latestFunding8h: 0, error: null },
            conclusive
              ? { exchange: 'okx', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 OKX 合约数据' }
              : { exchange: 'okx', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无法连接 OKX（服务暂不可用）' },
            conclusive
              ? { exchange: 'bybit', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 Bybit 合约数据' }
              : { exchange: 'bybit', ok: false, notListed: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: 'Bybit K线返回业务错误 retCode=10002' },
          ];
        },
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      await feed.pollOnce();
      assert.deepEqual(calls, [{ interval: '1h', limit: 100 }, { interval: '4h', limit: 100 }]);
      // 第 2 轮（+1m）：上一轮 OKX 报错虽然含“无”字但 notListed=false，1h 必须继续 100 根补拉（4h 已有 binance 走 4h 节流）
      clock += 60_000;
      await feed.pollOnce();
      assert.deepEqual(calls.slice(2), [{ interval: '1h', limit: 100 }]);
      // 第 3 轮（+4h）：4h 节流到期，由于 OKX/Bybit 尚未结构化确认 notListed，4h 仍必须按 100 根回补而非降为 12 根
      clock += 4 * hour;
      conclusive = true;
      await feed.pollOnce();
      assert.deepEqual(calls.slice(3), [{ interval: '1h', limit: 100 }, { interval: '4h', limit: 100 }]);
      // 第 4 轮（+1m）：已结构化返回 notListed=true，1h 降为 24 根且 4h 跳过
      clock += 60_000;
      await feed.pollOnce();
      assert.deepEqual(calls.slice(5), [{ interval: '1h', limit: 24 }]);
      // 第 5 轮（+4h）：4h 节流到期后降为增量 12 根
      clock += 4 * hour;
      await feed.pollOnce();
      assert.deepEqual(calls.slice(6), [{ interval: '1h', limit: 24 }, { interval: '4h', limit: 12 }]);
    } finally {
      feed.close();
    }
  });
});

test('peekMarketMetrics 忽略已禁用与无公开协议标识的自定义总量链上小币，且多条同符号记录按最新 sampledAt 原子选取不半边拼合', t => {
  const store = createTokenRegimeStore();
  let clock = start;
  const feed = createTokenRegimeFeed({ store, clients: fixture().clients, now: () => clock });
  t.after(() => feed.close());

  // 1) 已禁用观察币：即使有新鲜估值也不得导出
  const disabledTok = store.saveWatchedToken({ id: 'dis-eth', symbol: 'ETH', llamaSlug: 'ethereum', enabled: false, chains: [] }, clock);
  store.upsertValuationSample({
    tokenId: disabledTok.id,
    bucketAt: bucket,
    sampledAt: clock - 1_000,
    tvlUsd: null,
    fdvUsd: 999_000_000_000,
    mcapUsd: 999_000_000_000,
    tvlFdvRatio: null,
    source: 'coingecko',
  });
  assert.equal(feed.peekMarketMetrics(clock).byBase.has('ETH'), false);

  // 2) 自定义手工 totalSupply 且无 llamaSlug 的链上小币：防止同名冲突污染永续估值
  const customChainTok = store.saveWatchedToken({ id: 'custom-eden', symbol: 'EDEN', totalSupply: 1_000_000_000, llamaSlug: null, enabled: true, chains: [] }, clock);
  store.upsertValuationSample({
    tokenId: customChainTok.id,
    bucketAt: bucket,
    sampledAt: clock - 500,
    tvlUsd: null,
    fdvUsd: 50_000_000_000,
    mcapUsd: null,
    tvlFdvRatio: null,
    source: 'dex-custom',
  });
  assert.equal(feed.peekMarketMetrics(clock).byBase.has('EDEN'), false);

  // 3) 两条启用的同符号记录：旧记录同时有 fdvUsd 与 mcapUsd，新记录仅有 mcapUsd（fdvUsd=null），必须整组原子采用新记录（fdvUsd 归 null，绝不借用旧记录 fdvUsd）
  const olderEth = store.saveWatchedToken({ id: 'eth-old', symbol: 'ETH', llamaSlug: 'ethereum', enabled: true, chains: [] }, clock);
  const newerEth = store.saveWatchedToken({ id: 'eth-new', symbol: 'ETH', llamaSlug: 'ethereum-v2', enabled: true, chains: [] }, clock);
  store.upsertValuationSample({
    tokenId: olderEth.id,
    bucketAt: bucket,
    sampledAt: clock - 5_000,
    tvlUsd: null,
    fdvUsd: 420_000_000_000,
    mcapUsd: 410_000_000_000,
    tvlFdvRatio: null,
    source: 'defillama',
  });
  store.upsertValuationSample({
    tokenId: newerEth.id,
    bucketAt: bucket,
    sampledAt: clock - 1_000,
    tvlUsd: null,
    fdvUsd: null,
    mcapUsd: 360_000_000_000,
    tvlFdvRatio: null,
    source: 'coingecko',
  });
  const ethMetric = feed.peekMarketMetrics(clock).byBase.get('ETH');
  assert.ok(ethMetric);
  assert.equal(ethMetric.marketCapUsd, 360_000_000_000);
  assert.equal(ethMetric.fdvUsd, null, '不得跨同符号记录拼合旧记录的 fdvUsd');
});
