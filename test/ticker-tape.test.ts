import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { VAR_DIRECTORY_TTL_MS } from '../src/market/observer-protocol.ts';
import { createOptionsIvMonitor, type DeribitIvSource, type IvMonitorView } from '../src/options/iv-monitor.ts';
import { createReadTokens } from '../src/read-token.ts';
import { READ_BASE, READ_CACHE, READ_VERSION, restoreView, versionLength } from '../src/read-view.ts';
import type { MonitorRuntime } from '../src/service/monitor.ts';
import { createTickerTapeReader } from '../src/service/ticker-tape.ts';
import { parseTickerTapeView, TICKER_TAPE_PATH } from '../src/ticker-tape.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import { PERPETUAL_STALE_MS, type PerpetualQuote } from '../src/vendor/perpetual-stream.mjs';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const BASE_NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function perpQuote(overrides: Partial<PerpetualQuote>): PerpetualQuote {
  return {
    exchange: 'binance',
    base: 'BTC',
    symbol: 'BTCUSDT',
    quoteCurrency: 'USDT',
    contractUnit: 'base',
    mark: 95_000,
    bid: 94_995,
    ask: 95_005,
    last: 95_000,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    nextFundingAt: BASE_NOW + 3_600_000,
    markAt: BASE_NOW - 1_000,
    bidAskAt: BASE_NOW - 1_000,
    sourceTime: BASE_NOW - 1_000,
    receivedAt: BASE_NOW - 1_000,
    comparable: true,
    delisting: false,
    transport: 'ws',
    ...overrides,
  };
}

function varRow(overrides: {
  symbol: string;
  markPrice?: number;
  contractType?: 'perpetual' | 'premarket' | 'dated';
  marketStatus?: 'open' | 'closed' | 'unknown';
  fundingAnnualized?: number | null;
  quoteUpdatedAt?: number;
  liveState?: 'live' | 'idle' | 'stale';
  liveMark?: number | null;
  liveAt?: number | null;
}): VarListingDetail {
  return {
    listing: {
      symbol: overrides.symbol,
      name: overrides.symbol,
      contractType: overrides.contractType ?? 'perpetual',
      markPrice: overrides.markPrice ?? 100,
      fundingAnnualized: overrides.fundingAnnualized ?? 0.12,
      quoteUpdatedAt: overrides.quoteUpdatedAt ?? BASE_NOW - 5_000,
    },
    marketStatus: overrides.marketStatus ?? 'open',
    livePrice: {
      state: overrides.liveState ?? 'idle',
      markPrice: overrides.liveMark ?? null,
      at: overrides.liveAt ?? null,
    },
  } as unknown as VarListingDetail;
}

function ivViewFixture(now: number, overrides?: { btcStale?: boolean; btcSpot?: number | null; ethSpot?: number | null }): IvMonitorView {
  return {
    venue: 'Deribit',
    staleSeconds: 180,
    overview: {
      BTC: {
        spot: overrides?.btcSpot === undefined ? 94_800 : overrides.btcSpot,
        dvol: 56.42,
        dvolChange24h: 1.85,
        sourceAt: now - 4_000,
        receivedAt: now - 3_000,
        stale: overrides?.btcStale ?? false,
      },
      ETH: {
        spot: overrides?.ethSpot === undefined ? 3_320 : overrides.ethSpot,
        dvol: 62.1,
        dvolChange24h: -2.4,
        sourceAt: now - 4_000,
        receivedAt: now - 3_000,
        stale: false,
      },
    },
  } as unknown as IvMonitorView;
}

function mockMonitor(options: {
  enabled?: Partial<Record<'perpetual' | 'oil' | 'goldoil' | 'hynix' | 'anthropic', boolean>>;
  quotes?: PerpetualQuote[];
  throwPerpetual?: boolean;
  oil?: Record<string, unknown> | null;
  goldoil?: Record<string, unknown> | null;
  hynix?: Record<string, unknown> | null;
  anthropic?: Record<string, unknown> | null;
  anthropicShares?: number;
} = {}): MonitorRuntime {
  const flags = {
    perpetual: true,
    oil: true,
    goldoil: true,
    hynix: true,
    anthropic: true,
    ...options.enabled,
  };
  return {
    config: { anthropic: { shares: options.anthropicShares } },
    control: { enabled: (market: keyof typeof flags) => Boolean(flags[market]) },
    perpetual: {
      liveQuotes: () => {
        if (options.throwPerpetual) throw new Error('perpetual unavailable');
        return options.quotes ?? [];
      },
    },
    oil: { quote: () => options.oil ?? null },
    goldoil: { quote: () => options.goldoil ?? null },
    hynix: { quote: () => options.hynix ?? null },
    anthropic: { quote: () => options.anthropic ?? null },
  } as unknown as MonitorRuntime;
}

test('createTickerTapeReader 按交易所优先级、回退顺序与统一口径聚合行情', () => {
  let now = BASE_NOW;
  const monitor = mockMonitor({
    quotes: [
      perpQuote({ exchange: 'okx', base: 'BTC', mark: 94_900, markAt: now - 500 }),
      // 同交易所同时存在 USDT 与更新的 USDC 合约，应稳定优先选择 USDT（P2-1）
      perpQuote({ exchange: 'binance', base: 'BTC', symbol: 'BTCUSDC', quoteCurrency: 'USDC', mark: 95_200, markAt: now - 500 }),
      perpQuote({ exchange: 'binance', base: 'BTC', symbol: 'BTCUSDT', quoteCurrency: 'USDT', mark: 95_120.5, fundingRate: 0.0001, fundingIntervalHours: 8, markAt: now - 2_000 }),
      // 退市、不可比、交叉盘口、非 USD 报价与非核心币种都应过滤
      perpQuote({ exchange: 'binance', base: 'ETH', mark: 3_400, delisting: true }),
      perpQuote({ exchange: 'binance', base: 'ETH', mark: 3_410, comparable: false }),
      perpQuote({ exchange: 'binance', base: 'ETH', mark: 3_420, quoteCurrency: 'BTC' }),
      perpQuote({ exchange: 'binance', base: 'ETH', mark: null, bid: 3_310, ask: 3_305, bidAskAt: now - 1_000 }),
      perpQuote({ exchange: 'bybit', base: 'ETH', mark: null, bid: 3_300, ask: 3_302, bidAskAt: now - 3_000, fundingRate: -0.00005, fundingIntervalHours: 8 }),
      perpQuote({ exchange: 'binance', base: 'PEPE', mark: 0.00001 }),
    ],
    oil: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 5_000).toISOString(),
      staleAfterMs: 60_000,
      brent: { markPx: 74.8 },
      wti: { markPx: 71.15 },
    },
    goldoil: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 4_000).toISOString(),
      staleAfterMs: 60_000,
      xau: { price: 2_650.25 },
      ratio: { cl: 37.248 },
    },
    hynix: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 6_000).toISOString(),
      staleAfterMs: 60_000,
      adr: 145.6,
      premium: -1.345,
    },
    anthropic: {
      status: 'live',
      fetchedAt: new Date(now - 7_000).toISOString(),
      staleAfterMs: 60_000,
      binance: { markPx: 18.4 },
      xyz: { markPx: 18.0 },
    },
  });

  const reader = createTickerTapeReader({
    monitor: () => monitor,
    varDirectory: () => ({
      fetchedAt: BASE_NOW - 20_000,
      rows: [
        // BTC 已有 perpetual，不应被 Var 覆盖
        varRow({ symbol: 'BTC', markPrice: 90_000, liveState: 'live', liveMark: 90_100, liveAt: BASE_NOW - 1_000 }),
        // SOL 缺失，由 Var livePrice 补位（年化小数 0.15 => +15%）
        varRow({ symbol: 'SOL', markPrice: 205, fundingAnnualized: 0.15, liveState: 'live', liveMark: 210.5, liveAt: BASE_NOW - 2_000 }),
        // BNB 由 Var listing.markPrice 补位（兼容 WS 刚启动时的 unknown 市场状态，P2-2）
        varRow({ symbol: 'BNB', markPrice: 640.2, marketStatus: 'unknown', fundingAnnualized: -0.045, quoteUpdatedAt: BASE_NOW - 15_000 }),
        // 非永续与休市不入选
        varRow({ symbol: 'DOGE', markPrice: 0.35, contractType: 'premarket' }),
        varRow({ symbol: 'XRP', markPrice: 2.1, marketStatus: 'closed' }),
      ],
    }),
    optionsIv: () => ({ view: () => ivViewFixture(BASE_NOW) }),
    now: () => now,
  });

  const first = reader();
  assert.deepEqual(parseTickerTapeView(first), first);
  assert.deepEqual(first.activeSources, ['perpetual', 'oil', 'goldoil', 'hynix', 'anthropic', 'optionsIv', 'varDirectory']);
  assert.deepEqual(
    first.items.map(item => item.id),
    ['perp:BTC', 'perp:ETH', 'var:SOL', 'var:BNB', 'oil:brent', 'goldoil:xau', 'hynix:skh', 'anthropic:ant', 'iv:BTC', 'iv:ETH'],
  );

  const btc = first.items[0]!;
  assert.equal(btc.venue, 'Binance');
  assert.equal(btc.value, 95_120.5);
  assert.deepEqual(btc.secondary, { label: '年化', value: 10.95, unit: 'pct_annual', signed: true });
  assert.equal(btc.direction, 'up');

  const eth = first.items[1]!;
  assert.equal(eth.venue, 'Bybit');
  assert.equal(eth.value, 3_301);
  assert.deepEqual(eth.secondary, { label: '年化', value: -5.47, unit: 'pct_annual', signed: true });
  assert.equal(eth.direction, 'down');

  const sol = first.items[2]!;
  assert.equal(sol.source, 'varDirectory');
  assert.equal(sol.value, 210.5);
  assert.equal(sol.staleAfterMs, 120_000);
  assert.deepEqual(sol.secondary, { label: '年化', value: 15, unit: 'pct_annual', signed: true });

  const bnb = first.items[3]!;
  assert.equal(bnb.value, 640.2);
  assert.equal(bnb.staleAfterMs, VAR_DIRECTORY_TTL_MS);
  assert.deepEqual(bnb.secondary, { label: '年化', value: -4.5, unit: 'pct_annual', signed: true });

  const oil = first.items[4]!;
  assert.equal(oil.valueUnit, 'usdt_bbl');
  assert.deepEqual(oil.secondary, { label: 'BZ-CL', value: 3.65, unit: 'usdt_bbl', signed: true });

  const gold = first.items[5]!;
  assert.equal(gold.valueUnit, 'usdt_oz');
  assert.equal(gold.direction, 'flat');
  assert.deepEqual(gold.secondary, { label: '金油比', value: 37.25, unit: 'bbl_per_oz', signed: false });

  const skh = first.items[6]!;
  assert.equal(skh.value, 145.6);
  assert.deepEqual(skh.secondary, { label: '溢价', value: -1.34, unit: 'pct', signed: true });

  const ant = first.items[7]!;
  assert.equal(ant.symbol, 'ANT');
  assert.equal(ant.secondary?.label, '溢价');
  assert.equal(ant.secondary?.unit, 'pct');

  assert.equal(first.liveCount, 10);
  assert.equal(first.staleCount, 0);
  assert.equal(first.latestUpdatedAt, now - 2_000);

  // 未发生数据变更且未跨过过期阈值时，推进时钟 1 秒输出字节级一致（不含请求时刻字段）
  now += 1_000;
  assert.equal(JSON.stringify(reader()), JSON.stringify(first));
});

test('createTickerTapeReader 在禁用监控、来源异常、Deribit 现货回退与过期标记下保持隔离', () => {
  const now = BASE_NOW;
  const monitor = mockMonitor({
    enabled: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false },
    throwPerpetual: true,
    oil: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 1_000).toISOString(),
      staleAfterMs: 60_000,
      brent: { markPx: 75 },
      wti: { markPx: 71 },
    },
  });

  const reader = createTickerTapeReader({
    monitor: () => monitor,
    optionsIv: () => ({ view: () => ivViewFixture(now, { btcStale: true }) }),
    now: () => now,
  });

  const view = reader();
  assert.deepEqual(view.activeSources, ['perpetual', 'optionsIv']);
  // perpetual 抛错时不影响 optionsIv，且由 Deribit 现货为 BTC/ETH 补位
  assert.deepEqual(view.items.map(i => i.id), ['spot:BTC', 'spot:ETH', 'iv:BTC', 'iv:ETH']);
  assert.equal(view.items[0]!.stale, true);
  assert.equal(view.items[1]!.stale, false);
  assert.equal(view.staleCount, 2);
  assert.equal(view.liveCount, 2);

  // 超过 PERPETUAL_STALE_MS 或未来时钟超前时标记 stale
  const staleReader = createTickerTapeReader({
    monitor: () => mockMonitor({
      enabled: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false },
      quotes: [
        perpQuote({ base: 'BTC', markAt: now - PERPETUAL_STALE_MS - 1_000 }),
        perpQuote({ base: 'ETH', markAt: now + 10_000 }),
      ],
    }),
    now: () => now,
  });
  const staleView = staleReader();
  assert.equal(staleView.staleCount, 2);
  assert.equal(staleView.liveCount, 0);
  assert.ok(staleView.items.every(item => item.stale));
});

test('HTTP GET /api/ticker-tape：仅会话可访问，拒绝只读令牌与查询参数，支持 ReadViewCache 204 协商', async t => {
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const publicToken = readTokens.generate({ name: 'readonly-test', scopes: ['public'] }).token;
  let price = 95_000;
  let updatedAt = BASE_NOW - 1_000;

  const reader = createTickerTapeReader({
    monitor: () => mockMonitor({
      enabled: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false },
      quotes: [perpQuote({ base: 'BTC', mark: price, markAt: updatedAt })],
    }),
    now: () => BASE_NOW,
  });

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'ticker-http-token',
    readTokens,
    views: { tickerTape: reader },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  });

  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  assert.equal((await fetch(base + TICKER_TAPE_PATH)).status, 401);

  const denied = await fetch(base + TICKER_TAPE_PATH, {
    headers: { authorization: 'Bearer ' + publicToken },
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { code: string }).code, 'read_only');

  const login = await fetch(base + '/login?token=ticker-http-token', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  const badQuery = await fetch(base + TICKER_TAPE_PATH + '?extra=1', { headers: { cookie } });
  assert.equal(badQuery.status, 400);
  assert.equal((await badQuery.json() as { code: string }).code, 'invalid_query');

  const r1 = await fetch(base + TICKER_TAPE_PATH, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(r1.status, 200);
  const ver1 = r1.headers.get(READ_VERSION);
  assert.ok(ver1, '应返回 ReadViewCache 版本头');
  const raw1 = await r1.text();
  const body1 = parseTickerTapeView(JSON.parse(raw1));
  assert.equal(body1.items.length, 1);
  assert.equal(body1.items[0]!.value, 95_000);

  const r2 = await fetch(base + TICKER_TAPE_PATH, { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r2.status, 204);
  assert.equal(await r2.text(), '');

  price = 95_500;
  updatedAt = BASE_NOW;
  const r3 = await fetch(base + TICKER_TAPE_PATH, { headers: { cookie, [READ_CACHE]: ver1 } });
  assert.equal(r3.status, 200);
  const ver3 = r3.headers.get(READ_VERSION)!;
  assert.ok(ver3 && ver3 !== ver1);
  const raw3 = await r3.text();
  const decoded3 = r3.headers.get(READ_BASE) === ver1
    ? restoreView(raw1, JSON.parse(raw3), versionLength(ver3))
    : raw3;
  const body3 = parseTickerTapeView(JSON.parse(decoded3));
  assert.equal(body3.items[0]!.value, 95_500);

  // 未装配 views.tickerTape 时返回 404
  const bareServer = createExecutorServer({ executor: harness.ex, accessToken: 'bare-token' });
  await new Promise<void>(resolve => bareServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => bareServer.close(() => resolve())));
  const bareBase = 'http://127.0.0.1:' + (bareServer.address() as AddressInfo).port;
  const bareLogin = await fetch(bareBase + '/login?token=bare-token', { redirect: 'manual' });
  const bareCookie = bareLogin.headers.get('set-cookie')!.split(';')[0]!;
  const notFound = await fetch(bareBase + TICKER_TAPE_PATH, { headers: { cookie: bareCookie } });
  assert.equal(notFound.status, 404);
});

test('createTickerTapeReader 与真实 createOptionsIvMonitor 集成（合法 7d 窗口，绝不静默抛错，P1-1）', async () => {
  const now = BASE_NOW;
  const source: DeribitIvSource = {
    async dvol({ currency, resolution }) {
      const base = currency === 'BTC' ? 54 : 62;
      const step = resolution === '3600' ? 3_600_000 : 86_400_000;
      return {
        candles: [
          { time: now - 25 * step, open: base - 2, high: base - 1, low: base - 3, close: base - 1.5 },
          { time: now - step, open: base - 1, high: base + 1, low: base - 1, close: base },
        ],
        complete: true,
        sourceAt: now - 2_000,
        receivedAt: now - 1_000,
      };
    },
    async rv() {
      return { points: [{ time: now - 3_600_000, value: 48 }], sourceAt: now - 2_000, receivedAt: now - 1_000 };
    },
    async bookSummary(currency) {
      const spot = currency === 'BTC' ? 95_200 : 3_340;
      return {
        rows: [{
          instrumentName: `${currency}-27MAR26-100000-C`,
          markIv: 55,
          bidPrice: 0.05,
          askPrice: 0.052,
          midPrice: 0.051,
          markPrice: 0.051,
          underlyingPrice: spot,
          underlyingIndex: `${currency.toLowerCase()}_usd`,
          openInterest: 100,
          volume: 10,
          volumeUsd: 50_000,
          creationTimestamp: now - 2_000,
        }],
        sourceAt: now - 2_000,
        receivedAt: now - 1_000,
      };
    },
    async instruments(currency) {
      return {
        rows: [{
          instrumentName: `${currency}-27MAR26-100000-C`,
          strike: currency === 'BTC' ? 100_000 : 3_500,
          optionType: 'call',
          expirationTimestamp: now + 30 * 86_400_000,
          settlementPeriod: 'month',
          isActive: true,
          tickSize: 0.0005,
          minTradeAmount: 0.1,
        }],
        sourceAt: now - 2_000,
        receivedAt: now - 1_000,
      };
    },
  };

  const ivMonitor = createOptionsIvMonitor({ source, store: null, now: () => now, log() {} });
  await ivMonitor.refreshOnce(new AbortController().signal);
  const reader = createTickerTapeReader({
    optionsIv: () => ivMonitor,
    now: () => now,
  });
  const view = reader();
  assert.deepEqual(parseTickerTapeView(view), view);
  assert.deepEqual(view.activeSources, ['optionsIv']);
  assert.deepEqual(view.items.map(item => item.id), ['spot:BTC', 'spot:ETH', 'iv:BTC', 'iv:ETH']);
  assert.equal(view.items[0]!.value, 95_200);
  assert.equal(view.items[2]!.symbol, 'BTC DVOL');
  assert.equal(view.items[2]!.value, 54);
  assert.equal(view.items[3]!.symbol, 'ETH DVOL');
  assert.equal(view.items[3]!.value, 62);
  assert.equal(view.staleCount, 0);
});
