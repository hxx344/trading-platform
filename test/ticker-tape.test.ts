import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAssetDb } from '../src/asset/db.ts';
import { createPositionsService } from '../src/asset/positions-service.ts';
import { position, PositionsPermissionError } from '../src/asset/positions-values.ts';
import { ContractError } from '../src/contracts.ts';
import type { NativePortfolioAccountsSnapshot } from '../src/dual-leg/native-portfolio.ts';
import { VAR_DIRECTORY_TTL_MS } from '../src/market/observer-protocol.ts';
import { createOptionsIvMonitor, type DeribitIvSource, type IvMonitorView } from '../src/options/iv-monitor.ts';
import { createReadTokens } from '../src/read-token.ts';
import { READ_BASE, READ_CACHE, READ_VERSION, restoreView, versionLength } from '../src/read-view.ts';
import { isImmutableView } from '../src/read-view-server.ts';
import type { MonitorRuntime } from '../src/service/monitor.ts';
import { createTickerTapeConfigStore, TICKER_TAPE_CONFIG_FILE } from '../src/service/ticker-tape-config.ts';
import {
  collectHeldTickerSymbols,
  normalizeHeldTickerSymbol,
  POSITION_SNAPSHOT_MAX_AGE_MS,
} from '../src/service/ticker-tape-positions.ts';
import { createTickerTapeReader, createTickerTapeService, TICKER_TAPE_CACHE_TTL_MS } from '../src/service/ticker-tape.ts';
import {
  DEFAULT_TICKER_SYMBOLS,
  MAX_AUTO_POSITION_SYMBOLS,
  MAX_CUSTOM_TICKER_SYMBOLS,
  TICKER_TAPE_CONFIG_PATH,
  TICKER_TAPE_PATH,
  parseTickerTapeConfigView,
  parseTickerTapeView,
} from '../src/ticker-tape.ts';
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

test('createTickerTapeConfigStore 持久化、乐观锁冲突、坏文件回退与异常写入保护', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ticker-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = BASE_NOW;

  // 缺省文件返回默认配置
  const store1 = createTickerTapeConfigStore({ dir, now: () => now });
  const initCfg = store1.getConfig();
  assert.equal(initCfg.revision, 0);
  assert.equal(initCfg.autoImportPositions, true);
  assert.equal(initCfg.pinPositionsFirst, true);
  assert.equal(initCfg.markPositions, true);
  assert.equal(initCfg.speed, 'normal');
  assert.deepEqual(initCfg.symbols, [...DEFAULT_TICKER_SYMBOLS]);
  assert.equal(store1.storageError(), null);

  // 正常原子写入并可由新实例重载
  const saved = store1.save({
    expectedRevision: 0,
    sections: { perpetual: true, oil: false, goldoil: true, hynix: true, anthropic: false, optionsIv: true },
    symbols: ['hype', 'BTC', 'btc', 'NVDA'],
    autoImportPositions: true,
    pinPositionsFirst: false,
    markPositions: true,
    speed: 'fast',
  });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.config.revision, 1);
    assert.equal(saved.config.updatedAt, BASE_NOW);
    assert.deepEqual(saved.config.symbols, ['HYPE', 'BTC', 'NVDA']);
    assert.equal(saved.config.sections.oil, false);
    assert.equal(saved.config.speed, 'fast');
  }

  const reloaded = createTickerTapeConfigStore({ dir, now: () => now });
  assert.equal(reloaded.storageError(), null);
  assert.deepEqual(reloaded.getConfig(), store1.getConfig());

  // 过期 expectedRevision 返回冲突且不修改状态
  const conflict = reloaded.save({
    expectedRevision: 0,
    sections: { perpetual: true, oil: true, goldoil: true, hynix: true, anthropic: true, optionsIv: true },
    symbols: ['BTC'],
    autoImportPositions: false,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'slow',
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.reason, 'conflict');
    assert.equal(conflict.current.revision, 1);
  }
  assert.equal(reloaded.getConfig().revision, 1);

  // 非法参数抛 ContractError(400)
  const validBase = {
    expectedRevision: 1,
    sections: { perpetual: true, oil: true, goldoil: true, hynix: true, anthropic: true, optionsIv: true },
    symbols: ['BTC'],
    autoImportPositions: true,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'normal',
  };
  for (const bad of [
    { ...validBase, extraKey: 1 },
    { ...validBase, expectedRevision: -1 },
    { ...validBase, sections: { perpetual: true } },
    { ...validBase, symbols: ['bad sym!'] },
    { ...validBase, symbols: Array.from({ length: MAX_CUSTOM_TICKER_SYMBOLS + 1 }, (_, i) => `T${i}`) },
    { ...validBase, speed: 'turbo' },
    { ...validBase, autoImportPositions: 'yes' },
  ]) {
    assert.throws(
      () => reloaded.save(bad),
      err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_ticker_tape_config',
    );
  }

  // 损坏 JSON 与超 16 KiB 文件均回退默认并上报 storageError；重新保存可恢复
  const filePath = join(dir, TICKER_TAPE_CONFIG_FILE);
  writeFileSync(filePath, '{bad json', 'utf8');
  const corruptStore = createTickerTapeConfigStore({ dir, now: () => now });
  assert.equal(corruptStore.getConfig().revision, 0);
  assert.ok(corruptStore.storageError()?.includes('损坏'));
  const recovered = corruptStore.save({ ...validBase, expectedRevision: 0 });
  assert.equal(recovered.ok, true);
  assert.equal(corruptStore.storageError(), null);

  writeFileSync(filePath, ' '.repeat(17 * 1024), 'utf8');
  const hugeStore = createTickerTapeConfigStore({ dir, now: () => now });
  assert.equal(hugeStore.getConfig().revision, 0);
  assert.ok(hugeStore.storageError()?.includes('16 KiB'));

  // 目标路径为非常规文件（目录）时读回退默认、写抛 503 且不篡改内存状态
  const badDir = mkdtempSync(join(tmpdir(), 'tp-ticker-dir-'));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  mkdirSync(join(badDir, TICKER_TAPE_CONFIG_FILE));
  const dirStore = createTickerTapeConfigStore({ dir: badDir, now: () => now });
  assert.equal(dirStore.getConfig().revision, 0);
  assert.ok(dirStore.storageError()?.includes('非常规文件') || dirStore.storageError()?.includes('不是常规文件'));
  assert.throws(
    () => dirStore.save({ ...validBase, expectedRevision: 0 }),
    err => err instanceof ContractError && err.status === 503 && err.code === 'ticker_tape_config_storage',
  );
  assert.equal(dirStore.getConfig().revision, 0);

  // 若环境允许创建符号链接，额外核验符号链接拒绝读写
  const symDir = mkdtempSync(join(tmpdir(), 'tp-ticker-sym-'));
  t.after(() => rmSync(symDir, { recursive: true, force: true }));
  const targetFile = join(symDir, 'real.json');
  writeFileSync(targetFile, JSON.stringify(initCfg), 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(targetFile, join(symDir, TICKER_TAPE_CONFIG_FILE));
    symlinkCreated = true;
  } catch {
    // 非管理员 Windows 可能禁止创建符号链接；上述目录路径已覆盖非正则文件分支
  }
  if (symlinkCreated) {
    const symStore = createTickerTapeConfigStore({ dir: symDir, now: () => now });
    assert.ok(symStore.storageError()?.includes('符号链接'));
    assert.throws(
      () => symStore.save({ ...validBase, expectedRevision: 0 }),
      err => err instanceof ContractError && err.status === 503,
    );
  }
});

test('normalizeHeldTickerSymbol 与 collectHeldTickerSymbols 正确归一并过滤模拟/零仓/过期快照', () => {
  // 股票永续、期权、乘数缩放加密与稳定币过滤
  assert.equal(normalizeHeldTickerSymbol('AMDSTOCKUSDT', 'binance'), 'AMD');
  assert.equal(normalizeHeldTickerSymbol('BRKBUSDT', 'binance'), 'BRK.B');
  assert.equal(normalizeHeldTickerSymbol('xyz:NVDA', 'hyperliquid', 'xyz'), 'NVDA');
  assert.equal(normalizeHeldTickerSymbol('io:MU', 'hyperliquid', 'io'), 'MU');
  assert.equal(normalizeHeldTickerSymbol('BTC-27MAR26-90000-C', 'bybit'), 'BTC');
  assert.equal(normalizeHeldTickerSymbol('ETH-260327-3500-P', 'bybit'), 'ETH');
  assert.equal(normalizeHeldTickerSymbol('1000PEPEUSDT', 'binance'), 'PEPE');
  assert.equal(normalizeHeldTickerSymbol('kPEPE', 'hyperliquid'), 'PEPE');
  assert.equal(normalizeHeldTickerSymbol('kPEPE-USDC', 'hyperliquid'), 'PEPE');
  assert.equal(normalizeHeldTickerSymbol('kPEPEUSDT', 'hyperliquid'), 'PEPE');
  assert.equal(normalizeHeldTickerSymbol('SOL-27MAR26-145.5-C-USDT', 'bybit'), 'SOL');
  assert.equal(normalizeHeldTickerSymbol('xyz:NVDA', 'hyperliquid-xyz'), 'NVDA');
  assert.equal(normalizeHeldTickerSymbol('USDT', 'binance'), null);
  assert.equal(normalizeHeldTickerSymbol('USDCUSDT', 'binance'), null);
  assert.equal(normalizeHeldTickerSymbol('ASTER:AI:CONTRACT', 'aster'), null);

  // 未配置实盘的常驻 exdivArb 不得误把 sourcesReady 置为 true（P1-3）
  const notReady = collectHeldTickerSymbols({
    asset: () => ({ ready: false, positions: [] }),
    exdivArb: () => ({ liveReady: false, positions: [] }),
  }, BASE_NOW);
  assert.deepEqual(notReady, { symbols: [], ready: false });

  const now = BASE_NOW;
  const collected = collectHeldTickerSymbols({
    asset: () => ({
      ready: true,
      positions: [
        // 同一股票合约重复出现且带未去后缀 symbol，不应把 AMDSTOCK 泄漏进结果
        { exchange: 'binance', scope: 'um', symbol: 'AMDSTOCK', instrumentId: 'AMDSTOCKUSDT', fetchedAt: now - 5_000 },
        { exchange: 'binance', scope: 'um', symbol: 'AMDSTOCK', instrumentId: 'AMDSTOCKUSDT', fetchedAt: now - 4_000 },
        { exchange: 'hyperliquid', scope: 'xyz', symbol: 'NVDA', instrumentId: 'xyz:NVDA', fetchedAt: now - 10_000 },
        // 超过 30 分钟与未来 10 秒快照应被过滤
        { exchange: 'binance', scope: 'um', symbol: 'OLD', instrumentId: 'OLDUSDT', fetchedAt: now - POSITION_SNAPSHOT_MAX_AGE_MS - 1 },
        { exchange: 'binance', scope: 'um', symbol: 'FUT', instrumentId: 'FUTUSDT', fetchedAt: now + 10_000 },
      ],
    }),
    nativePortfolio: () => ({
      accounts: [
        {
          venue: 'binance',
          accountId: 'masked',
          positions: {
            receivedAt: now - 5_000,
            data: [
              { symbol: 'HYPE', venueSymbol: 'HYPEUSDT', quantity: '12.5' },
              { symbol: 'ZERO', venueSymbol: 'ZEROUSDT', quantity: '0' },
            ],
          },
        },
        {
          venue: 'okx',
          accountId: 'masked',
          positions: {
            receivedAt: now - POSITION_SNAPSHOT_MAX_AGE_MS - 1_000,
            data: [{ symbol: 'STALE', venueSymbol: 'STALE-USDT-SWAP', quantity: '5' }],
          },
        },
      ],
    } as unknown as NativePortfolioAccountsSnapshot),
    crossEx: () => ({ configured: true, owned: { GATE: '10', BINANCE: '-10', OKX: '0' } }),
    exdivArb: () => ({
      liveReady: true,
      positions: [
        { mode: 'live', status: 'open', leg1Venue: 'binance', leg1Symbol: 'TSLLUSDT', leg1Qty: '10', leg2Venue: 'hyperliquid-xyz', leg2Symbol: 'xyz:TSLA', leg2Qty: '10' },
        { mode: 'live', status: 'closing', leg1Venue: 'binance', leg1Symbol: 'ZEROLEGUSDT', leg1Qty: '0', leg2Venue: 'hyperliquid-xyz', leg2Symbol: 'xyz:NVDA', leg2Qty: '0' },
        { mode: 'shadow', status: 'open', leg1Venue: 'binance', leg1Symbol: 'FAKEUSDT', leg1Qty: '5', leg2Venue: 'hyperliquid-xyz', leg2Symbol: 'xyz:FAKE', leg2Qty: '5' },
        { mode: 'live', status: 'closed', leg1Venue: 'binance', leg1Symbol: 'DONEUSDT', leg1Qty: '5', leg2Venue: 'hyperliquid-xyz', leg2Symbol: 'xyz:DONE', leg2Qty: '5' },
      ],
    }),
    options: () => ({
      running: () => ({ runtime: {}, engine: {} }),
      state: () => ({
        positions: {
          at: now - 3_000,
          rows: [
            { symbol: 'BTC-27MAR26-90000-C', size: '0.5' },
            { symbol: 'ETH-27MAR26-3000-P', size: '0' },
          ],
        },
      }),
    }),
    oilPositions: () => ({
      accounts: [{ venue: 'binance', receivedAt: now - 2_000, long: { CLUSDT: '2' }, short: { BZUSDT: '0' } }],
    }),
    apyxExec: () => ({
      mode: 'live',
      activePositions: [
        { mode: 'live', status: 'hedged', hedgedStrcQty: '5', unwoundStrcQty: '1' },
        { mode: 'live', status: 'hedged', hedgedStrcQty: '5', unwoundStrcQty: '5' },
        { mode: 'shadow', status: 'hedged', hedgedStrcQty: '5', unwoundStrcQty: '0' },
      ],
    }),
    apyxFlashLoop: () => ({
      mode: 'live',
      activePositions: [
        { mode: 'live', status: 'active', hedgeSymbol: 'MSTRUSDT', hedgeQty: '3', unwoundHedgeQty: '0' },
      ],
    }),
  }, now);

  assert.equal(collected.ready, true);
  assert.deepEqual(collected.symbols, ['AMD', 'NVDA', 'HYPE', 'KORU', 'TSLL', 'TSLA', 'BTC', 'CL', 'STRC', 'MSTR']);
  assert.ok(!collected.symbols.includes('AMDSTOCK'));
});

test('Asset positionsService.peekHeld 仅返回纯公开标的引用并尊重权限吊销与零仓过滤', async t => {
  const db = openAssetDb(':memory:');
  t.after(() => db.close());
  const credentials = new Map<string, unknown>();
  let rev = 0;
  const saveConn = (key: string, value: unknown) => {
    const encrypted = `enc-${++rev}`;
    credentials.set(encrypted, value);
    db.prepare('INSERT INTO connections(exchange,encrypted,updated_at) VALUES(?,?,?) ON CONFLICT(exchange) DO UPDATE SET encrypted=excluded.encrypted')
      .bind(key, encrypted, new Date(BASE_NOW).toISOString()).run();
  };
  saveConn('binance', { exchange: 'binance', apiKey: 'synthetic-key', apiSecret: 'synthetic-secret' });
  const unseal = (v: string) => credentials.get(v);

  let clock = BASE_NOW;
  let allowPerm = true;
  const service = createPositionsService({
    now: () => clock,
    permission: async () => {
      if (!allowPerm) throw new PositionsPermissionError();
    },
    read: async (_credentials, scopeId) => (
      scopeId === 'um'
        ? [
            { ...position('NVDASTOCKUSDT', 'long', '12.5', 'NVDA'), unrealizedPnl: '999.99' },
            position('ZEROUSDT', 'long', '0', 'ZERO'),
          ]
        : []
    ),
  });
  t.after(() => service.close());

  // 尚未读取前无缓存
  assert.deepEqual(service.peekHeld(db), { ready: false, positions: [] });

  await service.read(() => db, unseal);
  await service.idle();
  const snap = service.peekHeld(db);
  assert.equal(snap.ready, true);
  assert.equal(snap.positions.length, 1);
  assert.deepEqual(Object.keys(snap.positions[0]!).sort(), ['exchange', 'fetchedAt', 'instrumentId', 'scope', 'symbol']);
  assert.equal(snap.positions[0]!.instrumentId, 'NVDASTOCKUSDT');
  assert.ok(!JSON.stringify(snap).includes('999.99'));
  assert.ok(!JSON.stringify(snap).includes('12.5'));

  // 超过 30 分钟后忽略过期快照
  clock += POSITION_SNAPSHOT_MAX_AGE_MS + 1_000;
  assert.deepEqual(service.peekHeld(db), { ready: false, positions: [] });

  // 凭据被吊销后 peekHeld 必须立即排除
  clock = BASE_NOW + 120_000;
  await service.read(() => db, unseal);
  await service.idle();
  assert.equal(service.peekHeld(db).positions.length, 1);

  allowPerm = false;
  clock += 120_000;
  await service.read(() => db, unseal);
  await service.idle();
  assert.deepEqual(service.peekHeld(db), { ready: false, positions: [] });

  // 共享 Variational 会话被吊销或过期时，peekHeld 必须立即排除（P1-4）
  let varStatus: 'ready' | 'rejected' | 'expired' = 'ready';
  const sharedVar = {
    view: () => ({
      available: true as const,
      configured: true,
      revision: 1,
      expiresAt: null,
      updatedAt: null,
      status: varStatus,
      error: '',
      autoRefresh: { configured: false, status: 'idle', updatedAt: null, expiresAt: null, lastRefreshedAt: null, error: '' },
      addressMasked: '0x1234...abcd',
      credentialVersion: 1,
      canRemove: true,
    }),
    current: () => ({ token: 'tok', revision: 1, status: varStatus }),
  };
  const emptyDb = openAssetDb(':memory:');
  t.after(() => emptyDb.close());
  const varService = createPositionsService({
    now: () => clock,
    variationalSession: sharedVar,
    permission: async () => {},
    read: async () => [position('HYPE-PERP', 'long', '4', 'HYPE')],
  });
  t.after(() => varService.close());
  await varService.read(() => emptyDb, unseal);
  await varService.idle();
  assert.equal(varService.peekHeld(emptyDb).positions.length, 1);

  varStatus = 'rejected';
  assert.deepEqual(varService.peekHeld(emptyDb), { ready: false, positions: [] });
  varStatus = 'expired';
  assert.deepEqual(varService.peekHeld(emptyDb), { ready: false, positions: [] });
});

test('createTickerTapeService 持仓自动导入、置顶标注、板块优先级、配额防饿死与零隐私泄露', () => {
  const now = BASE_NOW;
  const extraQuotes = Array.from({ length: 18 }, (_, i) => perpQuote({
    exchange: 'binance',
    base: `COIN${i}`,
    symbol: `COIN${i}USDT`,
    mark: 10 + i,
    markAt: now - 1_000,
  }));
  const monitor = mockMonitor({
    quotes: [
      perpQuote({ exchange: 'binance', base: 'BTC', symbol: 'BTCUSDT', mark: 95_000, markAt: now - 1_000 }),
      perpQuote({ exchange: 'hl-xyz', base: 'EQUITY:NVDA', symbol: 'xyz:NVDA', quoteCurrency: 'USDC', mark: 142.5, markAt: now - 1_000 }),
      // 乘数合约 quote.mark 已在流层除回单币价，直接采用不二次缩放
      perpQuote({ exchange: 'binance', base: '1000PEPE', symbol: '1000PEPEUSDT', mark: 0.000018, markAt: now - 1_000 }),
      perpQuote({ exchange: 'binance', base: 'CL', symbol: 'CLUSDT', mark: 71.2, markAt: now - 1_000 }),
      ...extraQuotes,
    ],
    oil: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 2_000).toISOString(),
      staleAfterMs: 60_000,
      brent: { markPx: 74.8 },
      wti: { markPx: 71.2 },
    },
    hynix: {
      source: 'Binance',
      status: 'live',
      fetchedAt: new Date(now - 2_000).toISOString(),
      staleAfterMs: 60_000,
      adr: 145.6,
      premium: 1.25,
    },
  });

  // 20 个无报价现货币在前，后面跟着有报价的 NVDA、PEPE 与 18 个有报价币；验证不会饿死 16 个自动导入配额
  const unmappedHeld = Array.from({ length: 20 }, (_, i) => ({
    exchange: 'binance' as const,
    scope: 'spot',
    symbol: `UNMAPPED${i}`,
    instrumentId: `UNMAPPED${i}USDT`,
    fetchedAt: now - 2_000,
  }));
  const service = createTickerTapeService({
    monitor: () => monitor,
    heldPositions: {
      asset: () => ({
        ready: true,
        positions: [
          ...unmappedHeld,
          { exchange: 'hyperliquid', scope: 'xyz', symbol: 'NVDA', instrumentId: 'xyz:NVDA', fetchedAt: now - 2_000 },
          { exchange: 'binance', scope: 'um', symbol: '1000PEPE', instrumentId: '1000PEPEUSDT', fetchedAt: now - 2_000 },
          { exchange: 'binance', scope: 'um', symbol: 'CL', instrumentId: 'CLUSDT', fetchedAt: now - 2_000 },
          ...Array.from({ length: 18 }, (_, i) => ({
            exchange: 'binance' as const,
            scope: 'um',
            symbol: `COIN${i}`,
            instrumentId: `COIN${i}USDT`,
            fetchedAt: now - 2_000,
          })),
        ],
      }),
    },
    now: () => now,
  });

  const view1 = service.view();
  assert.deepEqual(parseTickerTapeView(view1), view1);
  // 持仓置顶且标注 fromPosition；CL 由 oil:brent 专项卡去重承载，不重复出现 perp:CL
  assert.equal(view1.items[0]!.id, 'perp:NVDA');
  assert.equal(view1.items[0]!.category, 'equity');
  assert.equal(view1.items[0]!.fromPosition, true);
  const pepe = view1.items.find(item => item.id === 'perp:PEPE');
  assert.ok(pepe);
  assert.equal(pepe.value, 0.000018);
  assert.equal(pepe.fromPosition, true);
  assert.equal(view1.items.some(item => item.id === 'perp:CL'), false, '原油专项启用时不得重复生成 perp:CL');
  const oilCard = view1.items.find(item => item.id === 'oil:brent');
  assert.ok(oilCard && oilCard.fromPosition === true);
  // 非自选额外持仓受 MAX_AUTO_POSITION_SYMBOLS（16）限制：NVDA + PEPE + COIN0..COIN13 共 16 个
  const extraHeldPerps = view1.items.filter(item => item.id.startsWith('perp:') && !DEFAULT_TICKER_SYMBOLS.includes(item.symbol as typeof DEFAULT_TICKER_SYMBOLS[number]));
  assert.equal(extraHeldPerps.length, MAX_AUTO_POSITION_SYMBOLS);

  // configView 上报可匹配持仓与 unmappedCount，且 JSON 中绝不含私有字段
  const cfg1 = service.configView();
  assert.deepEqual(parseTickerTapeConfigView(cfg1), cfg1);
  assert.equal(cfg1.detectedPositions.sourcesReady, true);
  assert.equal(cfg1.detectedPositions.unmappedCount, 20);
  assert.ok(cfg1.detectedPositions.symbols.includes('NVDA'));
  assert.ok(cfg1.detectedPositions.symbols.includes('PEPE'));
  assert.ok(cfg1.detectedPositions.symbols.includes('CL'));
  const serialized = JSON.stringify({ view1, cfg1 });
  for (const forbidden of ['quantity', 'notional', 'unrealizedPnl', 'accountName', 'accountId', 'uid', 'walletAddress']) {
    assert.ok(!serialized.includes(`"${forbidden}"`), `响应不得泄露私有字段 ${forbidden}`);
  }

  // 关闭原油板块后，即使持有 CL 也不得通过永续把 CL 拉回；同时关闭置顶和徽章
  const save1 = service.saveConfig({
    expectedRevision: 0,
    sections: { perpetual: true, oil: false, goldoil: true, hynix: true, anthropic: true, optionsIv: true },
    symbols: ['BTC'],
    autoImportPositions: true,
    pinPositionsFirst: false,
    markPositions: false,
    speed: 'slow',
  });
  assert.equal(save1.conflict, false);
  const view2 = service.view();
  assert.equal(view2.speed, 'slow');
  assert.equal(view2.configRevision, 1);
  assert.equal(view2.items[0]!.id, 'perp:BTC', '关闭置顶时保留自选优先顺序');
  assert.equal(view2.items.some(item => item.id === 'oil:brent' || item.id === 'perp:CL'), false, '关闭原油板块后持仓不得绕过开关');
  assert.equal(view2.items.some(item => item.fromPosition), false, '关闭徽章时不得输出 fromPosition');

  // 关闭自动导入持仓后仅展示自选与启用板块
  const save2 = service.saveConfig({
    expectedRevision: 1,
    sections: { perpetual: true, oil: false, goldoil: false, hynix: true, anthropic: false, optionsIv: false },
    symbols: ['BTC'],
    autoImportPositions: false,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'normal',
  });
  assert.equal(save2.conflict, false);
  assert.deepEqual(service.view().items.map(item => item.id), ['perp:BTC', 'hynix:skh']);

  // Variational 乘数缩放合约回退必须按乘数除回单币价，绝不放大 1000 倍（P1-1）
  const varScaledService = createTickerTapeService({
    monitor: () => mockMonitor({ enabled: { perpetual: false, oil: false, goldoil: false, hynix: false, anthropic: false } }),
    varDirectory: () => ({
      fetchedAt: now - 2_000,
      rows: [
        varRow({ symbol: '1000PEPE', markPrice: 0.018, liveState: 'live', liveMark: 0.0185, liveAt: now - 1_000 }),
      ],
    }),
    heldPositions: {
      asset: () => ({
        ready: true,
        positions: [{ exchange: 'binance', scope: 'um', symbol: '1000PEPE', instrumentId: '1000PEPEUSDT', fetchedAt: now - 1_000 }],
      }),
    },
    now: () => now,
  });
  const scaledView = varScaledService.view();
  const varPepe = scaledView.items.find(item => item.id === 'var:PEPE');
  assert.ok(varPepe);
  assert.ok(Math.abs(varPepe.value - 0.0000185) < 1e-10, `expected 0.0000185, got ${varPepe.value}`);
});

test('HTTP GET/PUT /api/ticker-tape/config 鉴权、CSRF、409 冲突与底栏立即刷新无陈旧 204', async t => {
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const publicToken = readTokens.generate({ name: 'readonly-cfg', scopes: ['public'] }).token;
  const service = createTickerTapeService({
    dir: harness.dir,
    monitor: () => mockMonitor({
      enabled: { perpetual: true, oil: true, goldoil: false, hynix: false, anthropic: false },
      quotes: [
        perpQuote({ base: 'BTC', symbol: 'BTCUSDT', mark: 95_000, markAt: BASE_NOW - 1_000 }),
        perpQuote({ base: 'HYPE', symbol: 'HYPEUSDT', mark: 24.5, markAt: BASE_NOW - 1_000 }),
      ],
      oil: {
        source: 'Binance',
        status: 'live',
        fetchedAt: new Date(BASE_NOW - 1_000).toISOString(),
        staleAfterMs: 60_000,
        brent: { markPx: 75 },
        wti: { markPx: 71 },
      },
    }),
    now: () => BASE_NOW,
  });

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'ticker-cfg-token',
    readTokens,
    views: { tickerTape: service.view, tickerTapeConfig: { view: service.configView, save: service.saveConfig } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  });

  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  assert.equal((await fetch(base + TICKER_TAPE_CONFIG_PATH)).status, 401);
  assert.equal((await fetch(base + TICKER_TAPE_CONFIG_PATH, { headers: { authorization: 'Bearer ' + publicToken } })).status, 403);
  assert.equal((await fetch(base + TICKER_TAPE_CONFIG_PATH, {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + publicToken, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  })).status, 403);

  const login = await fetch(base + '/login?token=ticker-cfg-token', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  // 查询参数拒绝 400（GET 与 PUT 均拒绝，P2-1）
  assert.equal((await fetch(base + TICKER_TAPE_CONFIG_PATH + '?a=1', { headers: { cookie } })).status, 400);
  const badPutQuery = await fetch(base + TICKER_TAPE_CONFIG_PATH + '?a=1', {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: '{}',
  });
  assert.equal(badPutQuery.status, 400);
  assert.equal((await badPutQuery.json() as { code: string }).code, 'invalid_query');

  // 初始读取配置与底栏快照（记录 READ_VERSION）
  const cfgRes = await fetch(base + TICKER_TAPE_CONFIG_PATH, { headers: { cookie } });
  assert.equal(cfgRes.status, 200);
  const cfg0 = parseTickerTapeConfigView(await cfgRes.json());
  assert.equal(cfg0.config.revision, 0);

  const tape0 = await fetch(base + TICKER_TAPE_PATH, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(tape0.status, 200);
  const ver0 = tape0.headers.get(READ_VERSION)!;
  assert.ok(ver0);

  // 缺少 x-pa-executor CSRF 头应被拒绝
  const noCsrf = await fetch(base + TICKER_TAPE_CONFIG_PATH, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ ...cfg0.config, expectedRevision: 0 }),
  });
  assert.equal(noCsrf.status, 403);

  // 合法 PUT 更新配置，紧接着带旧 READ_VERSION 请求 /api/ticker-tape 必须立刻返回 200 新配置
  const nextPayload = {
    expectedRevision: 0,
    sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false },
    symbols: ['HYPE', 'BTC'],
    autoImportPositions: false,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'fast',
  };
  const put1 = await fetch(base + TICKER_TAPE_CONFIG_PATH, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(nextPayload),
  });
  assert.equal(put1.status, 200);
  const cfg1 = parseTickerTapeConfigView(await put1.json());
  assert.equal(cfg1.config.revision, 1);
  assert.deepEqual(cfg1.config.symbols, ['HYPE', 'BTC']);

  const tape1 = await fetch(base + TICKER_TAPE_PATH, { headers: { cookie, [READ_CACHE]: ver0 } });
  assert.equal(tape1.status, 200, '配置变更后不应返回旧 204');
  const rawTape0 = await tape0.text();
  const rawTape1 = await tape1.text();
  const ver1 = tape1.headers.get(READ_VERSION)!;
  const decoded1 = tape1.headers.get(READ_BASE) === ver0
    ? restoreView(rawTape0, JSON.parse(rawTape1), versionLength(ver1))
    : rawTape1;
  const view1 = parseTickerTapeView(JSON.parse(decoded1));
  assert.equal(view1.configRevision, 1);
  assert.equal(view1.speed, 'fast');
  assert.deepEqual(view1.items.map(i => i.id), ['perp:HYPE', 'perp:BTC']);

  // 过期 expectedRevision 返回 409 config_changed 与最新 current 视图
  const putConflict = await fetch(base + TICKER_TAPE_CONFIG_PATH, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(nextPayload),
  });
  assert.equal(putConflict.status, 409);
  const conflictBody = await putConflict.json() as { code: string; current: unknown };
  assert.equal(conflictBody.code, 'config_changed');
  assert.equal(parseTickerTapeConfigView(conflictBody.current).config.revision, 1);

  // 未装配 views.tickerTapeConfig 时返回 404
  const bareServer = createExecutorServer({ executor: harness.ex, accessToken: 'bare-cfg' });
  await new Promise<void>(resolve => bareServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => bareServer.close(() => resolve())));
  const bareBase = 'http://127.0.0.1:' + (bareServer.address() as AddressInfo).port;
  const bareLogin = await fetch(bareBase + '/login?token=bare-cfg', { redirect: 'manual' });
  const bareCookie = bareLogin.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await fetch(bareBase + TICKER_TAPE_CONFIG_PATH, { headers: { cookie: bareCookie } })).status, 404);
});

test('ticker-tape 1,000ms markImmutableView 微缓存：命中复用引用、1s 到期/行情修订/配置保存/过期翻转立即失效', () => {
  assert.equal(TICKER_TAPE_CACHE_TTL_MS, 1_000);
  let now = BASE_NOW;
  let quotesVer = 1;
  let liveQuotesArr = [perpQuote({ base: 'BTC', symbol: 'BTCUSDT', mark: 95_000, markAt: now - (PERPETUAL_STALE_MS - 400) })];
  let oilPrice = 74.5;
  let heldCalls = 0;

  const monitor = {
    config: { anthropic: {} },
    control: { enabled: (m: string) => m === 'perpetual' || m === 'oil' },
    perpetual: {
      quotesVersion: () => quotesVer,
      liveQuotes: () => liveQuotesArr,
    },
    oil: {
      quote: () => ({
        source: 'Binance',
        status: 'live',
        fetchedAt: new Date(now - 2_000).toISOString(),
        staleAfterMs: 60_000,
        brent: { markPx: oilPrice },
        wti: { markPx: 71.0 },
      }),
    },
    goldoil: null,
    hynix: null,
    anthropic: null,
  } as unknown as MonitorRuntime;

  const service = createTickerTapeService({
    monitor: () => monitor,
    heldPositions: {
      asset: () => {
        heldCalls++;
        return { ready: true, positions: [{ exchange: 'binance', scope: 'um', symbol: 'BTC', instrumentId: 'BTCUSDT', fetchedAt: now - 1_000 }] };
      },
    },
    now: () => now,
  });

  const v0 = service.view();
  assert.equal(isImmutableView(v0), true);
  assert.equal(heldCalls, 1);
  assert.equal(v0.items.find(i => i.id === 'perp:BTC')?.stale, false);

  // < 1,000ms 且未跨过过期边界、行情与配置未变时直接复用同一不可变视图引用，不重复扫描持仓源
  now += 200;
  // 保持 oil fetchedAt 不随 now 漂移，先用固定 fetchedAt 验证纯微缓存命中
  const fixedOilFetchedAt = new Date(BASE_NOW - 2_000).toISOString();
  (monitor.oil as { quote: () => unknown }).quote = () => ({
    source: 'Binance',
    status: 'live',
    fetchedAt: fixedOilFetchedAt,
    staleAfterMs: 60_000,
    brent: { markPx: oilPrice },
    wti: { markPx: 71.0 },
  });
  const vBase = service.view();
  const baseHeldCalls = heldCalls;
  now += 150;
  assert.strictEqual(service.view(), vBase);
  assert.equal(heldCalls, baseHeldCalls + 1, '轻量同步读取持仓摘要纳入 currentStamp，未变化时复用同一不可变视图引用');

  // 即使仍在 < 1,000ms 窗口内，BTC 跨过 staleAfterMs 过期阈值（BASE_NOW + 401）时必须立刻失效重算 stale=true
  now = BASE_NOW + 401;
  const vStaleFlip = service.view();
  assert.notStrictEqual(vStaleFlip, vBase);
  assert.equal(vStaleFlip.items.find(i => i.id === 'perp:BTC')?.stale, true);

  // < 1,000ms 内永续 quotesVersion 递增且返回新快照数组时立即失效
  assert.strictEqual(service.view(), vStaleFlip);
  quotesVer++;
  liveQuotesArr = [perpQuote({ base: 'BTC', symbol: 'BTCUSDT', mark: 96_200, markAt: now })];
  const vQuoteChanged = service.view();
  assert.notStrictEqual(vQuoteChanged, vStaleFlip);
  assert.equal(vQuoteChanged.items.find(i => i.id === 'perp:BTC')?.value, 96_200);
  assert.equal(vQuoteChanged.items.find(i => i.id === 'perp:BTC')?.stale, false);

  // < 1,000ms 内专项原油价格变化立即失效
  oilPrice = 75.8;
  const vOilChanged = service.view();
  assert.notStrictEqual(vOilChanged, vQuoteChanged);
  assert.equal(vOilChanged.items.find(i => i.id === 'oil:brent')?.value, 75.8);

  // < 1,000ms 内 saveConfig 立即失效
  const saved = service.saveConfig({
    expectedRevision: 0,
    sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false },
    symbols: ['BTC'],
    autoImportPositions: true,
    pinPositionsFirst: true,
    markPositions: true,
    speed: 'fast',
  });
  assert.equal(saved.conflict, false);
  const vCfgChanged = service.view();
  assert.notStrictEqual(vCfgChanged, vOilChanged);
  assert.equal(vCfgChanged.speed, 'fast');
  assert.equal(vCfgChanged.items.some(i => i.id === 'oil:brent'), false);

  // 满 1,000ms 后自动到期重算
  now += 999;
  assert.strictEqual(service.view(), vCfgChanged);
  now += 1;
  const vAfterTtl = service.view();
  assert.notStrictEqual(vAfterTtl, vCfgChanged);
  assert.equal(isImmutableView(vAfterTtl), true);

  // #105 P2: < 1,000ms 内新开/平仓改变 heldPositions 时必须立即失效，且无 quotesVersion 降级源 >64 条新数组也立即失效
  let dynamicHeld = [{ exchange: 'binance' as const, scope: 'um', symbol: 'BTC', instrumentId: 'BTCUSDT', fetchedAt: now }];
  let rawQuotes = Array.from({ length: 70 }, (_, idx) => perpQuote({
    base: idx === 0 ? 'BTC' : idx === 69 ? 'TAIL' : `C${idx}`,
    symbol: idx === 0 ? 'BTCUSDT' : idx === 69 ? 'TAILUSDT' : `C${idx}USDT`,
    mark: 100 + idx,
    markAt: now,
  }));
  const noVerMonitor = {
    config: {},
    control: { enabled: (m: string) => m === 'perpetual' },
    perpetual: { liveQuotes: () => rawQuotes },
    oil: null,
    goldoil: null,
    hynix: null,
    anthropic: null,
  } as unknown as MonitorRuntime;
  const heldSvc = createTickerTapeService({
    monitor: () => noVerMonitor,
    heldPositions: { asset: () => ({ ready: true, positions: dynamicHeld }) },
    now: () => now,
  });
  const vh1 = heldSvc.view();
  assert.equal(vh1.items.some(i => i.id === 'perp:TAIL'), false);
  // 100ms 内新增 TAIL 持仓 -> 立即出现在滚动条且置顶标记 fromPosition
  now += 100;
  dynamicHeld = [
    ...dynamicHeld,
    { exchange: 'binance' as const, scope: 'um', symbol: 'TAIL', instrumentId: 'TAILUSDT', fetchedAt: now },
  ];
  const vh2 = heldSvc.view();
  assert.notStrictEqual(vh2, vh1);
  assert.equal(vh2.items.find(i => i.id === 'perp:TAIL')?.fromPosition, true);
  // 100ms 内无 quotesVersion 且长度 >64 的第 70 条报价变动（返回新数组引用）-> 立即失效重算
  now += 100;
  rawQuotes = rawQuotes.map((q, idx) => (idx === 69 ? perpQuote({ base: 'TAIL', symbol: 'TAILUSDT', mark: 999, markAt: now }) : q));
  const vh3 = heldSvc.view();
  assert.notStrictEqual(vh3, vh2);
  assert.equal(vh3.items.find(i => i.id === 'perp:TAIL')?.value, 999);
});
