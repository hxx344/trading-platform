// Var 标的筛选后端测试（docs/var-screener.md）：
// 覆盖 REST/WS 解析（含负数 100k 买价）、24h 内存滚动统计、REST 限流顺延调度、WS /market_status、
// 按需 WS /prices（哨兵、时间戳去重、不支持编码降级黑名单、空闲关闭）、服务配置与 HTTP 接口。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { READ_TOKEN_TTL_MS } from '../src/read-token.ts';
import { READ_VERSION, ReadViewCache } from '../src/read-view.ts';
import { readViewReply } from '../src/read-view-server.ts';
import { DEFAULT_VAR_SCREENER_FILTERS } from '../src/var-screener/analytics.ts';
import { buildVarScreenerScreenView } from '../src/var-screener/view.ts';
import {
  VAR_WS_MARKET_STATUS_URL,
  VAR_WS_PRICES_URL,
  classifyAsset,
  instrumentCandidates,
  instrumentKeyOf,
  parseMarketStatusFrame,
  parsePriceFrame,
  parseSymbolFromInstrumentKey,
  parseVarStats,
  parseVarStatsWithQuotes as parseLegacyStatsWithQuotes,
} from '../src/var-screener/model.ts';
import { parseVarStatsWithQuotes } from '../src/vendor/variational-stats.ts';
import { varStatsFixture, varStatsReceivedAt } from './fixtures/variational-stats.ts';
import { HISTORY_STEP_MS, HISTORY_WINDOW_MS, VarScreenerHistory } from '../src/var-screener/history.ts';
import {
  FUNDING_HISTORY_FILE,
  FUNDING_HISTORY_RETENTION_MS,
  FUNDING_HISTORY_STEP_MS,
  bucketFloor,
  computeFundingStability,
  openVarFundingStore,
  type VarFundingStore,
} from '../src/var-screener/funding-store.ts';
import {
  LIVE_PRICE_STALE_MS,
  PRICES_IDLE_MS,
  RETRY_MAX_MS,
  STATS_POLL_MS,
  UNSUPPORTED_TTL_MS,
  createVarScreenerFeed,
  type VarScreenerSocket,
} from '../src/var-screener/feed.ts';
import { QUOTE_STALE_MS } from '../src/var-screener/model.ts';
import {
  BINANCE_FUNDING_INFO_URL,
  BINANCE_PREMIUM_INDEX_URL,
  BYBIT_LINEAR_TICKERS_URL,
  EXTERNAL_BOOK_STALE_MS,
  EXTERNAL_FUNDING_STALE_MS,
  EXTERNAL_POLL_MS,
  GATE_USDT_CONTRACTS_URL,
  HYPERLIQUID_INFO_URL,
  annualizeFunding,
  computeBookSpreadBps,
  createExternalFundingCollector,
  indexMonitorQuotes,
  listingLookupKey,
  normalizeCryptoBase,
  parseBinanceBulkFunding,
  parseBinanceFundingInfoMap,
  parseBybitBulkFunding,
  parseGateBulkFunding,
  parseHyperliquidBulkFunding,
  type ExternalFundingQuote,
} from '../src/var-screener/external-funding.ts';
import { fakeExternalRestFetch, fakeVarScreener } from './var-screener-fake.ts';
import { createVarScreenerModule, varScreenerHttp, type VarScreenerViews } from '../src/service/var-screener.ts';
import type { VarScreenerScreenView } from '../src/var-screener/view.ts';
import { registerModuleHttp } from '../src/service/module-routes.ts';
import { assertMasked, moduleReader } from './module-read-fixture.ts';
import { parseServiceConfig } from '../src/service/config.ts';

const T0 = Date.parse('2026-12-02T07:00:00Z');

class FakeSocket implements VarScreenerSocket {
  listeners: Record<string, ((event: any) => void)[]> = {};
  sent: string[] = [];
  closed = false;
  readonly url: string;
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: any) => void): void { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, event: unknown = {}): void { for (const fn of this.listeners[type] ?? []) fn(event); }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; }
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
async function advance(ms: number) { mock.timers.tick(ms); await settle(); }

function startModule(screener: ReturnType<typeof createVarScreenerModule>) {
  let stopped = false;
  let wake!: () => void;
  const paused = new Promise<void>(resolve => { wake = resolve; });
  const done = screener.run({ stopped: () => stopped, pause: () => paused });
  return async () => { stopped = true; wake(); await done; };
}

function makeListing(ticker: string, opts: {
  name?: string;
  type?: string;
  mark?: string;
  longOi?: string;
  shortOi?: string;
  baseSpread?: string;
  bid1k?: string;
  ask1k?: string;
  bid100k?: string;
  ask100k?: string;
  updatedAt?: string;
} = {}) {
  return {
    ticker,
    contract_type: opts.type ?? (ticker.endsWith('-SWAP') ? 'swap' : 'perpetual'),
    name: opts.name ?? ticker,
    mark_price: opts.mark ?? '100',
    volume_24h: '50000',
    open_interest: { long_open_interest: opts.longOi ?? '10000', short_open_interest: opts.shortOi ?? '15000' },
    funding: { next: { annualized_rate: '0.05' }, interval_seconds: 28800 },
    base_spread_bps: opts.baseSpread ?? '5',
    quotes: {
      updated_at: opts.updatedAt ?? new Date(T0 - 10_000).toISOString(),
      base: { bid: '99.975', ask: '100.025' },
      size_1k: { bid: opts.bid1k ?? '99.96', ask: opts.ask1k ?? '100.04' },
      size_100k: { bid: opts.bid100k ?? '99.5', ask: opts.ask100k ?? '100.5' },
    },
  };
}

function createHarness(initialListings: unknown[] = [makeListing('MCD-PERP', { name: "McDonald's Corporation" })]) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const sockets: FakeSocket[] = [];
  const requests: string[] = [];
  const logs: string[] = [];
  const state = {
    listings: initialListings,
    status: 200,
    retryAfter: null as string | null,
    throwBody: false,
  };
  const fetchImpl = async (url: string) => {
    requests.push(url);
    if (state.status !== 200) {
      return new Response(JSON.stringify({ error: 'fail' }), {
        status: state.status,
        headers: state.retryAfter ? { 'retry-after': state.retryAfter } : {},
      });
    }
    return new Response(JSON.stringify({
      total_volume_24h: '1000000',
      cumulative_volume: '50000000',
      tvl: '20000000',
      open_interest: '15000000',
      num_markets: state.listings.length,
      listings: state.listings,
    }), { status: 200 });
  };
  const feed = createVarScreenerFeed({
    fetchImpl,
    connect: url => { const sock = new FakeSocket(url); sockets.push(sock); return sock; },
    random: () => 0.5,
    log: line => logs.push(line),
    externalFundingFallback: false,
  });
  return { feed, sockets, requests, logs, state };
}

test('解析：stats 拒绝负数 100k 买价和倒挂，WS 状态帧与价格帧正确解码', () => {
  const snap = parseVarStats({
    total_volume_24h: '1234',
    open_interest: '5678',
    num_markets: 3,
    listings: [
      makeListing('XNY-PERP', { name: 'Codatta', mark: '0.004625', longOi: '33775.1', shortOi: '5415.8', baseSpread: '101.608', bid1k: '0.004575', ask1k: '0.004782', bid100k: '-0.002021', ask100k: '0.0121' }),
      makeListing('BAD-PERP', { mark: '10', bid1k: '11', ask1k: '9' }),
      makeListing('NO-MARK', { mark: '-1' }),
      { ticker: 'XAU-SWAP', contract_type: 'swap', name: 'Swap on Gold Spot', mark_price: '3600', open_interest: { long_open_interest: '100', short_open_interest: '200' } },
    ],
  }, T0);
  assert.equal(snap.listings.length, 3);
  const xny = snap.listings.find(x => x.ticker === 'XNY-PERP')!;
  assert.equal(xny.symbol, 'XNY');
  assert.equal(xny.category, 'crypto');
  assert.equal(xny.totalOiUsd, 39190.9);
  assert.ok(xny.spread1kBps !== null && xny.spread1kBps > 400);
  assert.equal(xny.spread100kBps, null, '负数 size_100k.bid 必须判为无效 null');

  const bad = snap.listings.find(x => x.ticker === 'BAD-PERP')!;
  assert.equal(bad.spread1kBps, null, '倒挂盘口不计入');

  const xau = snap.listings.find(x => x.ticker === 'XAU-SWAP')!;
  assert.equal(xau.contractType, 'swap');
  assert.equal(xau.category, 'commodity');

  assert.throws(() => parseVarStats({ nope: true }, T0), /格式无效/);

  const statusMap = parseMarketStatusFrame([['MCD', 'open'], ['AAPL', 'closed'], ['BAD', 'other']]);
  assert.equal(statusMap?.get('MCD'), 'open');
  assert.equal(statusMap?.get('AAPL'), 'closed');
  assert.equal(statusMap?.get('BAD'), undefined);

  const tick = parsePriceFrame({
    channel: 'instrument_price:P-RWA/EQY-MCD-USDC',
    pricing: { price: '273.5', underlying_price: '273.4', timestamp: new Date(T0).toISOString() },
  }, T0);
  assert.deepEqual(tick, {
    kind: 'tick',
    instrumentKey: 'P-RWA/EQY-MCD-USDC',
    symbol: 'MCD',
    markPrice: 273.5,
    indexPrice: 273.4,
    timestamp: new Date(T0).toISOString(),
    at: T0,
  });

  assert.equal(
    instrumentKeyOf(instrumentCandidates('MCD', 'equity', 'perpetual')[0]!),
    'P-RWA/EQY-MCD-USDC',
  );
  assert.equal(
    instrumentKeyOf(instrumentCandidates('BTC', 'crypto', 'perpetual')[0]!),
    'P-BTC-USDC-3600',
  );
  // 含 '-' 的代码不可被 split('-') 截断。
  assert.equal(parseSymbolFromInstrumentKey('instrument_price:P-FOO-BAR-USDC-3600'), 'FOO-BAR');
  assert.equal(parseSymbolFromInstrumentKey('P-RWA/EQY-FOO-BAR-USDC'), 'FOO-BAR');

  // 缺失 base_spread_bps 时回退至 quotes.base，缺失 open_interest 时 totalOiUsd 为 null。
  const fallbackSnap = parseVarStats({
    listings: [
      {
        ticker: 'FBK-PERP',
        name: 'Fallback Asset',
        mark_price: '100',
        quotes: { updated_at: new Date(T0).toISOString(), base: { bid: '99.95', ask: '100.05' } },
      },
    ],
  }, T0);
  assert.equal(fallbackSnap.listings[0]!.spreadBaseBps, 10);
  assert.equal(fallbackSnap.listings[0]!.totalOiUsd, null);

  assert.equal(classifyAsset('DIA', 'DIA', 'perpetual'), 'crypto');
  assert.equal(classifyAsset('TWT', 'Trust Wallet Token', 'perpetual'), 'crypto');
  assert.equal(classifyAsset('GIGGLE', 'Giggle Fund', 'perpetual'), 'crypto');
  assert.equal(classifyAsset('BSP', 'Banca Sistema S.p.A.', 'perpetual'), 'equity');
  assert.equal(classifyAsset('JPM', 'JPMorgan Chase & Co.', 'perpetual'), 'equity');
  assert.equal(classifyAsset('NVO', 'Novo Nordisk A/S', 'perpetual'), 'equity');
  assert.equal(classifyAsset('NOK', 'Nokia Oyj', 'perpetual'), 'equity');
  assert.equal(classifyAsset('TXN', 'Texas Instruments Incorporated', 'perpetual'), 'equity');
  assert.equal(classifyAsset('BRKB', 'Berkshire Hathaway', 'perpetual'), 'equity');
  assert.equal(classifyAsset('XIAOMI', 'Xiaomi', 'perpetual'), 'equity');
  assert.equal(classifyAsset('NVDL', 'GraniteShares 2x Long', 'perpetual'), 'etf');
  assert.equal(classifyAsset('QQQ', 'Invesco QQQ Trust', 'perpetual'), 'etf');
});

test('Var 公共目录与旧入口、筛选快照使用相同的来源时间、资金费单位和报价分档', async t => {
  const parsed = parseVarStatsWithQuotes(varStatsFixture, varStatsReceivedAt);
  assert.deepEqual(parseVarStats(varStatsFixture, varStatsReceivedAt), parsed.snapshot);
  assert.deepEqual(parseLegacyStatsWithQuotes(varStatsFixture, varStatsReceivedAt), parsed);
  const feed = createVarScreenerFeed({
    fetchImpl: async () => Response.json(varStatsFixture),
    connect: url => new FakeSocket(url),
    now: () => varStatsReceivedAt,
    externalFundingFallback: false,
  });
  t.after(() => feed.close());
  await settle();

  const { listings, fetchedAt } = parsed.snapshot;
  assert.equal(fetchedAt, varStatsReceivedAt);
  const sourceTime = varStatsReceivedAt - 10_000;
  assert.deepEqual(listings[0], {
    ticker: 'KAITO-PERP', symbol: 'KAITO', name: 'Kaito', contractType: 'perpetual', category: 'crypto',
    markPrice: 2.051, volume24hUsd: 1_250_000, longOiUsd: 150_000.12, shortOiUsd: 140_000.12, totalOiUsd: 290_000.25,
    fundingAnnualized: 0.1752, fundingIntervalS: 28_800,
    spreadBaseBps: 6.125, spread1kBps: 29.254, spread100kBps: 107.2647, quoteUpdatedAt: sourceTime,
  });
  assert.deepEqual(parsed.quotesBySymbol.get('KAITO'), {
    base: { bid: '2.0490', ask: '2.0530', spreadBps: 19.5027 },
    size1k: { bid: '2.048', ask: '2.054', spreadBps: 29.254 },
    size100k: { bid: '2.040', ask: '2.062', spreadBps: 107.2647 },
    updatedAt: sourceTime,
  });
  assert.deepEqual(listings[2], {
    ticker: 'XNY-PERP', symbol: 'XNY', name: '', contractType: 'perpetual', category: 'crypto',
    markPrice: 1, volume24hUsd: null, longOiUsd: 0, shortOiUsd: null, totalOiUsd: null,
    fundingAnnualized: null, fundingIntervalS: null,
    spreadBaseBps: 120, spread1kBps: null, spread100kBps: null, quoteUpdatedAt: null,
  });
  assert.deepEqual(parsed.quotesBySymbol.get('XNY'), {
    base: { bid: '0.994', ask: '1.006', spreadBps: 120 }, size1k: null, size100k: null, updatedAt: null,
  });
  for (const listing of [listings[0]!, listings[2]!]) {
    const detail = feed.listingDetail(listing.symbol);
    assert.equal(detail?.fetchedAt, fetchedAt);
    assert.deepEqual(detail?.listing, listing);
    assert.deepEqual(detail?.quotes, parsed.quotesBySymbol.get(listing.symbol));
  }
});

test('滚动历史：1 分钟去重、24h 窗口裁剪、奇偶中位数与下架清理', () => {
  const history = new VarScreenerHistory();
  const baseSnap = parseVarStats({
    listings: [
      makeListing('MCD-PERP', { longOi: '100', shortOi: '100', baseSpread: '4' }),
      makeListing('DELIST-PERP', { longOi: '50', shortOi: '50', baseSpread: '8' }),
    ],
  }, T0);
  history.record(baseSnap.listings, T0);
  // 同分钟内第二次不记录。
  history.record(parseVarStats({ listings: [makeListing('MCD-PERP', { longOi: '999', shortOi: '999', baseSpread: '99' })] }, T0 + 10_000).listings, T0 + 10_000);
  assert.equal(history.statsOf('MCD-PERP', T0 + 10_000).samples, 1);

  history.record(parseVarStats({ listings: [makeListing('MCD-PERP', { longOi: '200', shortOi: '200', baseSpread: '8' })] }, T0 + HISTORY_STEP_MS).listings, T0 + HISTORY_STEP_MS);
  const st2 = history.statsOf('MCD-PERP', T0 + HISTORY_STEP_MS);
  assert.equal(st2.samples, 2);
  assert.equal(st2.oiMedian24h, 300);
  assert.equal(st2.spreadBaseMedian24h, 6);

  history.record(parseVarStats({ listings: [makeListing('MCD-PERP', { longOi: '300', shortOi: '300', baseSpread: '10' })] }, T0 + 2 * HISTORY_STEP_MS).listings, T0 + 2 * HISTORY_STEP_MS);
  assert.equal(history.statsOf('MCD-PERP', T0 + 2 * HISTORY_STEP_MS).spreadBaseMedian24h, 8);

  // 超过 24h（跨过前面全部 3 个样本点）后旧点与未再出现标的一并淘汰。
  const tLate = T0 + HISTORY_WINDOW_MS + 3 * HISTORY_STEP_MS;
  history.record(parseVarStats({ listings: [makeListing('MCD-PERP', { longOi: '500', shortOi: '500', baseSpread: '2' })] }, tLate).listings, tLate);
  assert.equal(history.statsOf('DELIST-PERP', tLate).samples, 0);
  assert.equal(history.statsOf('MCD-PERP', tLate).oiMedian24h, 1000);
});

test('采集器：REST 429 冷却保旧快照，/prices 按需启动、哨兵保留、timestamp 去重、unsupported 降级黑名单及空闲休眠', async t => {
  const h = createHarness([
    makeListing('MCD-PERP', { name: "McDonald's Corporation", mark: '100', longOi: '1000', shortOi: '1000' }),
    makeListing('UNSUP-PERP', { name: 'Crypto Unsup', mark: '10', longOi: '500', shortOi: '500' }),
    makeListing('BTC-PERP', { name: 'Bitcoin', mark: '60000', longOi: '5000000', shortOi: '5000000' }),
  ]);
  t.after(() => { h.feed.close(); mock.timers.reset(); });
  await settle();

  // 启动时只连 /market_status，无人查看时不连 /prices。
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0]!.url, VAR_WS_MARKET_STATUS_URL);
  assert.equal(h.requests.length, 1);

  h.sockets[0]!.emit('open');
  h.sockets[0]!.emit('message', { data: JSON.stringify([['MCD', 'open'], ['UNSUP', 'open'], ['BTC', 'open']]) });

  // 触发 429 后应冷却并保留上一轮快照。
  h.state.status = 429;
  h.state.retryAfter = '45';
  await advance(STATS_POLL_MS);
  let v = h.feed.view();
  assert.equal(v.items.length, 3);
  assert.match(v.rest.error ?? '', /429/);

  // 首次查看已唤醒 /prices。
  assert.equal(h.sockets.length, 2);
  const priceSock = h.sockets[1]!;
  assert.equal(priceSock.url, VAR_WS_PRICES_URL);
  priceSock.emit('open');
  await settle();

  const firstSub = JSON.parse(priceSock.sent[0]!);
  assert.equal(firstSub.action, 'subscribe');
  assert.ok(firstSub.instruments.some((x: { underlying: string }) => x.underlying === 'BTC'), '永久包含哨兵 BTC');

  // 重复 timestamp 不更新 receivedAt，新 timestamp 更新并算漂移。
  const ts1 = new Date(Date.now()).toISOString();
  priceSock.emit('message', { data: JSON.stringify({ channel: 'instrument_price:P-RWA/EQY-MCD-USDC', pricing: { price: '101', underlying_price: '100', timestamp: ts1 } }) });
  const tFirst = Date.now();
  await advance(1_000);
  priceSock.emit('message', { data: JSON.stringify({ channel: 'instrument_price:P-RWA/EQY-MCD-USDC', pricing: { price: '102', underlying_price: '100', timestamp: ts1 } }) });
  v = h.feed.view();
  const mcd = v.items.find(x => x.symbol === 'MCD')!;
  assert.equal(mcd.livePrice.state, 'live');
  assert.equal(mcd.livePrice.markPrice, 101, '重复 timestamp 被去重');
  assert.equal(mcd.livePrice.receivedAt, tFirst);
  assert.equal(mcd.livePrice.driftBps, 100);

  // unsupported instrument 应降级尝试下一个候选编码，全部耗尽进入 1 小时黑名单。
  h.feed.setWatch(['UNSUP']);
  await settle();
  const candidates = instrumentCandidates('UNSUP', 'crypto', 'perpetual');
  for (let i = 0; i < candidates.length; i++) {
    priceSock.emit('message', { data: `unsupported instrument: ${instrumentKeyOf(candidates[i]!)}` });
    await advance(550);
  }
  const unsup = h.feed.view().items.find(x => x.symbol === 'UNSUP')!;
  assert.equal(unsup.livePrice.state, 'unsupported');
  // 切换 watch 回 MCD，验证哨兵 BTC 未被退订。
  h.feed.setWatch(['MCD']);
  const unsubs = priceSock.sent.map(s => JSON.parse(s)).filter(f => f.action === 'unsubscribe');
  assert.ok(unsubs.every(f => f.instruments.every((inst: { underlying: string }) => inst.underlying !== 'BTC')));

  // 空闲超过 PRICES_IDLE_MS 后自动休眠关闭 /prices，且历史实时价立即失效（P1 回归）。
  await advance(PRICES_IDLE_MS + 1_000);
  assert.ok(priceSock.closed);
  v = h.feed.view();
  const afterSleepMcd = v.items.find(x => x.symbol === 'MCD')!;
  assert.notEqual(afterSleepMcd.livePrice.state, 'live');
  assert.equal(afterSleepMcd.livePrice.markPrice, null);
  assert.equal(v.pricesWs.confirmedCount, 0);
  assert.equal(UNSUPPORTED_TTL_MS, 3_600_000);
});

test('P1/P2 回归：退订与断线重连失效旧实时价；confirmedKey 突遭不支持顺延；先 watch 后收快照切换类别；唤醒与 120s 过期回退', async t => {
  const h = createHarness([]);
  t.after(() => { h.feed.close(); mock.timers.reset(); });
  await settle();

  // snapshot 尚未包含任何标的时先 setWatch(['MCD'])，此时只会有哨兵 BTC。
  h.feed.setWatch(['MCD']);
  let v = h.feed.view();
  assert.equal(h.sockets.length, 2);
  let priceSock = h.sockets.filter(s => s.url === VAR_WS_PRICES_URL).at(-1)!;
  priceSock.emit('open');
  await settle();

  // 15 秒时给一个心跳维持连接不断；30 秒时首个包含 MCD (equity) 与 ALT (crypto) 的 snapshot 到达。
  await advance(15_000);
  priceSock.emit('message', { data: JSON.stringify({ type: 'heartbeat', timestamp: new Date(Date.now()).toISOString() }) });
  h.state.listings = [
    makeListing('MCD-PERP', { name: "McDonald's Corporation", mark: '200', longOi: '1000', shortOi: '1000' }),
    makeListing('ALT-PERP', { name: 'Alt Token', mark: '10', longOi: '500', shortOi: '500' }),
    makeListing('BTC-PERP', { name: 'Bitcoin', mark: '60000', longOi: '9000000', shortOi: '9000000' }),
  ];
  await advance(STATS_POLL_MS - 15_000);
  priceSock = h.sockets.filter(s => s.url === VAR_WS_PRICES_URL).at(-1)!;
  const subAfterSnap = priceSock.sent.map(s => JSON.parse(s)).filter(f => f.action === 'subscribe').at(-1)!;
  assert.ok(subAfterSnap.instruments.some((inst: { underlying: string; instrument_type: string }) => inst.underlying === 'MCD' && inst.instrument_type === 'perpetual_rwa_future'));

  // MCD 收到实时报价。
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: 'instrument_price:P-RWA/EQY-MCD-USDC',
      pricing: { price: '201', underlying_price: '200', timestamp: new Date(Date.now()).toISOString() },
    }),
  });
  v = h.feed.view();
  assert.equal(v.items.find(x => x.symbol === 'MCD')!.livePrice.state, 'live');
  assert.equal(v.pricesWs.confirmedCount, 1);

  // 退订 MCD（改 watch 为 ALT），MCD 实时价必须立刻失效，且退订后晚到的在途 MCD 帧被丢弃。
  h.feed.setWatch(['ALT']);
  await settle();
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: 'instrument_price:P-RWA/EQY-MCD-USDC',
      pricing: { price: '209', underlying_price: '200', timestamp: new Date(Date.now() + 100).toISOString() },
    }),
  });
  h.feed.setWatch(['MCD']);
  await settle();
  v = h.feed.view();
  const resubsMcd = v.items.find(x => x.symbol === 'MCD')!;
  assert.equal(resubsMcd.livePrice.markPrice, null, '退订后的在途旧帧不得写入缓存');
  h.feed.setWatch(['ALT']);
  await settle();
  v = h.feed.view();
  const unsubMcd = v.items.find(x => x.symbol === 'MCD')!;
  assert.equal(unsubMcd.livePrice.state, 'idle');
  assert.equal(unsubMcd.livePrice.markPrice, null);
  assert.equal(v.pricesWs.confirmedCount, 0);

  // ALT 确认成功后突遭 unsupported instrument，应清空 confirmedKey 并尝试下一候选。
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: 'instrument_price:P-ALT-USDC-3600',
      pricing: { price: '10.1', underlying_price: '10', timestamp: new Date(Date.now()).toISOString() },
    }),
  });
  assert.equal(h.feed.view().items.find(x => x.symbol === 'ALT')!.livePrice.state, 'live');
  priceSock.emit('message', { data: 'unsupported instrument: P-ALT-USDC-3600' });
  await advance(550);
  const nextAltSub = priceSock.sent.map(s => JSON.parse(s)).filter(f => f.action === 'subscribe').at(-1)!;
  assert.ok(nextAltSub.instruments.some((inst: { underlying: string; instrument_type: string }) => inst.underlying === 'ALT' && inst.instrument_type === 'perpetual_rwa_future'));

  // WS 断线后所有实时价立即失效，并在重连后恢复；explicitWatch 120s 过期后自动切回默认榜单（含 MCD）。
  priceSock.emit('close', { code: 1006 });
  await settle();
  assert.equal(h.feed.view().pricesWs.state, 'retrying');
  assert.equal(h.feed.view().pricesWs.confirmedCount, 0);

  await advance(PRICES_IDLE_MS + 5_000);
  // 重新 view() 唤醒连接，此时 explicitWatch 已超过 120s 失效，默认榜单应选中低 OI 低点差的 MCD/ALT/BTC。
  v = h.feed.view();
  assert.equal(v.pricesWs.active, true);
  assert.ok(v.pricesWs.watching.includes('MCD'));
  assert.ok(h.sockets.length >= 3);
});

test('容错：REST 500/非 JSON 恢复与 /market_status WS 断线重连退避', async t => {
  const h = createHarness([makeListing('MCD-PERP', { name: "McDonald's Corporation" })]);
  t.after(() => { h.feed.close(); mock.timers.reset(); });
  await settle();

  const statusSocks = () => h.sockets.filter(s => s.url === VAR_WS_MARKET_STATUS_URL);
  const statusSock1 = statusSocks()[0]!;
  statusSock1.emit('open');
  statusSock1.emit('message', { data: JSON.stringify([['MCD', 'open']]) });
  await advance(31_000); // 超过 STABLE_MS 重置退避
  statusSock1.emit('close', { code: 1006 });
  await settle();
  assert.equal(h.feed.view().marketStatusWs.state, 'retrying');
  assert.equal(h.feed.view().marketStatusWs.reconnects, 1);
  await advance(1_500);
  assert.equal(statusSocks().length, 2, 'WS /market_status 断线后重连成功');
  statusSocks()[1]!.emit('open');
  assert.equal(h.feed.view().marketStatusWs.state, 'open');

  // REST 500 保留旧数据并报告错误，恢复 200 后清除错误且 stale=false。
  h.state.status = 500;
  await advance(STATS_POLL_MS);
  let v = h.feed.view();
  assert.equal(v.items.length, 1);
  assert.match(v.rest.error ?? '', /500/);

  h.state.status = 200;
  await advance(STATS_POLL_MS);
  v = h.feed.view();
  assert.equal(v.rest.error, null);
  assert.equal(v.rest.stale, false);
  assert.ok(RETRY_MAX_MS >= 60_000);
});

test('Var 统计限流的秒数与三种 HTTP 日期在非 UTC 时区得到同一截止时间', async t => {
  const oldTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; });
  for (const [header, seconds] of [
    ['90', 90], ['Wed, 02 Dec 2026 07:01:30 GMT', 90], ['Wednesday, 02-Dec-26 07:01:30 GMT', 90],
    ['Wed Dec  2 07:01:30 2026', 90], ['1', 5], ['180', 120], ['invalid', 30],
  ] as const) {
    let saved = 0;
    const feed = createVarScreenerFeed({
      now: () => T0, connect: url => new FakeSocket(url), externalFundingFallback: false,
      fetchImpl: async () => new Response(null, { status: 429, headers: { 'retry-after': header } }),
    }, { until: 0, save: at => { saved = at; } });
    try { await settle(); assert.equal(saved, T0 + seconds * 1_000, header); } finally { feed.close(); }
  }
});

test('只读模块重启沿用 REST 限流截止时间，公开目录与两条 WS 独立重新获取', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const dir = makeTempDir('var-screener-restart-');
  const file = join(dir, 'var-screener-retry-at');
  const requests: number[] = [], sockets: FakeSocket[] = [];
  const options = {
    fetchImpl: async () => {
      requests.push(Date.now());
      if (requests.length === 1) {
        return new Response(null, { status: 429, headers: { 'retry-after': new Date(T0 + 90_000).toUTCString() } });
      }
      return Response.json({ listings: [makeListing('ETH-PERP')] });
    },
    connect: (url: string) => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    externalFundingFallback: false,
  };
  let stop = startModule(createVarScreenerModule(options, dir));
  t.after(async () => { await stop(); mock.timers.reset(); removeTempDir(dir); });
  await settle();
  assert.equal(Number(readFileSync(file, 'utf8')), T0 + 90_000);
  await stop();
  assert.ok(sockets.every(s => s.closed));

  await advance(20_000);
  const next = createVarScreenerModule(options, dir);
  assert.equal(next.nativeBases(), null);
  stop = startModule(next);
  assert.match(next.views.view({ touch: false })!.rest.error!, /429/);
  assert.equal(next.listingDetail('ETH'), null);
  assert.equal(next.nativeBases(), null, '首份新统计到达前使用静态目录及其来源标记');
  assert.ok(sockets.every(s => s.url === VAR_WS_MARKET_STATUS_URL));
  await advance(69_999);
  assert.deepEqual(requests, [T0]);
  await advance(1);
  assert.deepEqual(requests, [T0, T0 + 90_000]);
  assert.equal(next.views.view({ touch: false })!.rest.error, null);
  assert.equal(next.listingDetail('ETH')!.fetchedAt, T0 + 90_000);
  assert.ok(next.nativeBases()?.includes('ETH'));
  await stop();
  assert.equal(next.listingDetail('ETH'), null);
  assert.equal(next.views.setWatch(['ETH']), null);
});

test('无效或过期检查点允许采集，文件写入失败仍遵守内存退避', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const dir = makeTempDir('var-screener-storage-');
  const file = join(dir, 'var-screener-retry-at');
  let requests = 0;
  const logs: string[] = [];
  const module = createVarScreenerModule({
    fetchImpl: async () => { requests++; return new Response(null, { status: 429, headers: { 'retry-after': '50' } }); },
    connect: url => new FakeSocket(url),
    externalFundingFallback: false,
    log: line => logs.push(line),
  }, dir);
  t.after(() => { mock.timers.reset(); removeTempDir(dir); });
  for (const value of ['bad', String(T0 + 120_001), String(T0 - 1)]) {
    writeFileSync(file, value);
    const before = requests;
    const stop = startModule(module);
    try { await settle(); assert.equal(requests, before + 1); } finally { await stop(); }
  }
  rmSync(file);
  mkdirSync(file);
  const before = requests, messages = logs.length;
  await module.run({ stopped: () => true, pause: async () => {} });
  assert.equal(logs.length, messages, '已停止的上下文不读取检查点');
  assert.equal(requests, before);
  const stop = startModule(module);
  try {
    await settle();
    assert.ok(logs.some(line => line.includes('保存失败')));
    assert.deepEqual(readdirSync(dir), ['var-screener-retry-at']);
    await advance(49_999);
    assert.equal(requests, before + 1);
    await advance(1);
    assert.equal(requests, before + 2);
  } finally { await stop(); }
});

test('停服前在途的 429 迟到时不能覆盖新实例的截止时间', async t => {
  const dir = makeTempDir('var-screener-late-', t);
  const file = join(dir, 'var-screener-retry-at');
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const options = { now: () => T0, connect: (url: string) => new FakeSocket(url), externalFundingFallback: false };
  const stopOld = startModule(createVarScreenerModule({ ...options, fetchImpl: () => pending }, dir));
  await stopOld();
  const stopNew = startModule(createVarScreenerModule({ ...options,
    fetchImpl: async () => new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
  }, dir));
  try {
    await settle();
    finish(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
    await settle();
    assert.equal(Number(readFileSync(file, 'utf8')), T0 + 30_000);
  } finally { await stopNew(); }
});

test('本地预览在两个 WS 握手中停服或正常停服后均停止推送', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  const fake = fakeVarScreener();
  const opened: string[] = [], messages: string[] = [];
  const module = createVarScreenerModule({ ...fake, connect: url => {
    const socket = fake.connect!(url);
    socket.addEventListener('open', () => opened.push(url));
    socket.addEventListener('message', () => messages.push(url));
    return socket;
  } });
  const stopDuringOpen = startModule(module);
  module.views.view();
  await stopDuringOpen();
  await advance(2_000);
  assert.equal(opened.length, 0);
  assert.equal(messages.length, 0);

  const stopAfterOpen = startModule(module);
  module.views.view();
  await advance(80);
  assert.deepEqual(opened, [VAR_WS_MARKET_STATUS_URL, VAR_WS_PRICES_URL]);
  assert.ok(messages.includes(VAR_WS_PRICES_URL));
  await stopAfterOpen();
  const count = messages.length;
  await advance(2_000);
  assert.equal(messages.length, count);
});

test('服务配置与 HTTP 接口：开关、401/404/503/200、watch 校验、204 协商及只读令牌白名单', async () => {
  const baseCfg = { secretsFile: '/etc/trading-platform/secrets.json', pairs: [] };
  assert.equal(parseServiceConfig(baseCfg).varScreener, undefined);
  assert.equal(parseServiceConfig({ ...baseCfg, varScreener: true }).varScreener, undefined);
  assert.equal(parseServiceConfig({ ...baseCfg, varScreener: false }).varScreener, false);
  assert.throws(() => parseServiceConfig({ ...baseCfg, varScreener: 'no' }), /varScreener 须为 true 或 false/);

  // 停服循环关闭连接。
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const closedSockets: FakeSocket[] = [];
  const module = createVarScreenerModule({
    fetchImpl: async () => new Response(JSON.stringify({ listings: [] }), { status: 200 }),
    connect: url => { const s = new FakeSocket(url); closedSockets.push(s); return s; },
    log: () => {},
    externalFundingFallback: false,
  });
  const stop = startModule(module);
  await settle();
  assert.notEqual(module.views.view(), null);
  await stop();
  assert.equal(module.views.view(), null);
  mock.timers.reset();
  assert.ok(closedSockets.every(s => s.closed));

  // HTTP 集成。
  const { createExecutorServer } = await import('./executor-http-fixture.ts');
  const { createHarness: createExecHarness } = await import('./harness.ts');
  const { createReadTokens } = await import('../src/read-token.ts');
  const eh = createExecHarness();
  const tokenDir = makeTempDir('tp-vs-token-');
  const httpModule = createVarScreenerModule({
    fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('MCD-PERP', { name: "McDonald's Corporation" })] })),
    connect: url => new FakeSocket(url),
    log: () => {},
    externalFundingFallback: false,
  });
  let stopHttpModule: (() => Promise<void>) | undefined;
  let screenerViews: VarScreenerViews | undefined;
  const touches: (boolean | undefined)[] = [];
  const server = createExecutorServer({
    executor: eh.ex,
    accessToken: 'vs-token-0001',
    views: { moduleHttp: registerModuleHttp([varScreenerHttp(() => screenerViews)]) },
    readTokens: createReadTokens({ dir: tokenDir, log: () => {} }),
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, 'vs-token-0001');
    const get = (path: string, withCookie = true) => fetch(base + path, { headers: withCookie ? { cookie } : {} });

    assert.equal((await get('/api/var-screener', false)).status, 401);
    assert.equal((await get('/api/var-screener')).status, 404);
    assert.equal((await (await get('/api/shell')).json() as { modules: { varScreener?: boolean } }).modules.varScreener, undefined);

    screenerViews = {
      ...httpModule.views,
      view: options => {
        touches.push(options?.touch);
        return httpModule.views.view(options);
      },
    };
    assert.equal((await (await get('/api/shell')).json() as { modules: { varScreener?: boolean } }).modules.varScreener, true);
    assert.equal((await get('/api/var-screener')).status, 503);

    stopHttpModule = startModule(httpModule);
    await settle();

    const first = await fetch(`${base}/api/var-screener`, { headers: { cookie, 'x-pa-read-cache': '1' } });
    assert.equal(first.status, 200);
    const version = first.headers.get('x-pa-read-version');
    assert.ok(version);
    const cached = await fetch(`${base}/api/var-screener`, { headers: { cookie, 'x-pa-read-cache': version! } });
    assert.equal(cached.status, 204);

    assert.equal((await get('/api/var-screener/watch')).status, 404);
    // POST watch 校验 CSRF、参数格式与正常响应。
    const noCsrf = await fetch(`${base}/api/var-screener/watch`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ symbols: ['MCD'] }),
    });
    assert.equal(noCsrf.status, 403);

    const badBody = await fetch(`${base}/api/var-screener/watch`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ symbols: ['INVALID!'] }),
    });
    assert.equal(badBody.status, 400);

    const dashPerp = await fetch(`${base}/api/var-screener/watch`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ symbols: ['-PERP'] }),
    });
    assert.equal(dashPerp.status, 400);

    const okWatch = await fetch(`${base}/api/var-screener/watch`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ symbols: ['MCD'] }),
    });
    assert.equal(okWatch.status, 200);
    assert.deepEqual(await okWatch.json(), { watching: ['MCD'], limit: 20 });

    // ?compact=1 / ?onlyOpen=1 参数校验。
    assert.equal((await get('/api/var-screener?onlyOpen=2')).status, 400);
    assert.equal((await get('/api/var-screener?compact=yes')).status, 400);
    assert.equal((await get('/api/var-screener?compact=1&onlyOpen=1')).status, 200);
    assert.equal(touches.at(-1), true);

    // 只读令牌：public 范围允许 GET /api/var-screener（含 compact / onlyOpen），禁止未列参数与 POST watch，且不触发外部唤醒。
    const { token } = await (await fetch(`${base}/api/read-token/generate`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ name: 'vs', scopes: ['public'] }),
    })).json() as { token: string };
    const callsBeforeToken = touches.length;
    assert.equal((await fetch(`${base}/api/var-screener`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/var-screener?compact=1&onlyOpen=1`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/var-screener?extra=1`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
    assert.equal((await fetch(`${base}/api/var-screener/watch`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{"symbols":["MCD"]}' })).status, 403);
    assert.deepEqual(touches.slice(callsBeforeToken), [false, false], '只读令牌不唤醒订阅，拒绝的查询不读取视图');
  } finally {
    await stopHttpModule?.();
    await closeServer(server);
    eh.dispose();
    removeTempDir(tokenDir);
  }
});

test('Var 筛选的真实 HTTP 令牌在无人查看时不唤醒 prices WS 或外所 REST，会话重新进入可以唤醒', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const host = 'screener-fixture.example.invalid', sockets: FakeSocket[] = [], external: string[] = [];
  let failStats = false, catalogSize = 1;
  const fallback = fakeExternalRestFetch(() => Date.now());
  const module = createVarScreenerModule({
    fetchImpl: async () => {
      if (failStats) throw new Error('统计读取失败 https://' + host + '/stats');
      return Response.json({ listings: Array.from({ length: catalogSize }, (_, i) =>
        makeListing(i ? 'M' + i + '-PERP' : 'BTC-PERP', { name: i ? 'Market ' + i : 'Bitcoin', mark: '90500' })) });
    },
    connect: url => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    externalFundingFallback: true, externalFetchImpl: async url => { external.push(url); return fallback(url); }, log() {},
  });
  const stop = startModule(module);
  t.after(async () => { try { await stop(); } finally { mock.timers.reset(); } });
  await settle();
  const r = await moduleReader(t, { moduleHttp: registerModuleHttp([varScreenerHttp(() => module.views)]) }, ['public'], { keepAlive: false });
  const path = '/api/var-screener', priceOpens = () => sockets.filter(socket => socket.url === VAR_WS_PRICES_URL).length;
  type View = { items: { symbol: string }[]; pricesWs: { active: boolean }; rest: { error: string | null } };
  const read = async () => (await (await r.read(path)).json()) as View;
  assert.equal((await read()).items[0]?.symbol, 'BTC');
  assert.equal(priceOpens(), 0);
  assert.equal(external.length, 0);
  const page = await (await r.page(path)).json() as View;
  await settle();
  assert.equal(page.pricesWs.active, true);
  assert.ok(external.length > 0);
  failStats = true;
  await advance(STATS_POLL_MS + 1);
  const full = await (await r.page(path)).json() as View;
  const masked = await read();
  assertMasked(full, masked, [host]);
  await advance(PRICES_IDLE_MS - 1000);
  await read();
  await advance(1600);
  const sleeping = await read();
  assert.equal(sleeping.pricesWs.active, false);
  const extAtRest = external.length, wsAtRest = priceOpens();
  await advance(EXTERNAL_POLL_MS + 1);
  assert.equal((await read()).pricesWs.active, false);
  assert.equal((await r.read(path, r.issue(['system']))).status, 403);
  r.revoke();
  assert.equal((await r.read(path)).status, 401);
  assert.equal(priceOpens(), wsAtRest);
  assert.equal(external.length, extAtRest);
  assert.equal(((await (await r.page(path)).json()) as View).pricesWs.active, true);
  await settle();
  assert.ok(priceOpens() > wsAtRest && external.length > extAtRest);
  await advance(PRICES_IDLE_MS + 501);
  assert.equal(module.views.view({ touch: false })?.pricesWs.active, false);
  failStats = false;
  catalogSize = 1200;
  await advance(RETRY_MAX_MS + STATS_POLL_MS);
  const fresh = r.issue(['public']), afterSleep = [priceOpens(), external.length];
  const large = await r.read(path, fresh, { 'accept-encoding': 'gzip' });
  assert.equal(large.status, 413);
  assert.equal((await large.json() as { code: string }).code, 'too_large');
  const one = await r.read(path + '?symbol=BTC', fresh);
  assert.equal(one.status, 200);
  // Pick a real full response between the compression threshold and the server's byte limit.
  catalogSize = 32;
  await advance(STATS_POLL_MS + 1);
  const compressed = await r.read(path, fresh, { 'accept-encoding': 'gzip' });
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.equal((await compressed.json() as View).items.length, catalogSize);
  mock.timers.setTime(Date.now() + READ_TOKEN_TTL_MS + 1);
  assert.equal((await r.read(path, fresh)).status, 401);
  assert.deepEqual([priceOpens(), external.length], afterSleep);
});

test('外所资金费：年化换算、越界保护、命名空间隔离、monitor 过滤与计价币去重', () => {
  assert.equal(annualizeFunding(0.0001, 8), 0.1095);
  assert.equal(annualizeFunding(0.0000125, 1), 0.1095);
  assert.equal(annualizeFunding(-0.0002, 4), -0.438);
  assert.equal(annualizeFunding(1.5, 8), null);
  assert.equal(annualizeFunding(0.05, 1), null, '年化超过 100 倍截断为 null');
  assert.equal(annualizeFunding(0.0001, 200), null);

  assert.equal(normalizeCryptoBase('kPEPE', 'hyperliquid'), 'PEPE');
  assert.equal(normalizeCryptoBase('1000PEPE'), 'PEPE');
  assert.equal(normalizeCryptoBase('10000BONK'), 'BONK');
  assert.equal(normalizeCryptoBase('1INCH'), '1INCH');
  assert.equal(normalizeCryptoBase('XBT', 'kraken'), 'BTC');
  assert.equal(normalizeCryptoBase('LUNA', 'gate'), 'LUNA2');

  assert.equal(listingLookupKey({ symbol: '1000PEPE', category: 'crypto' }), 'crypto:PEPE');
  assert.equal(listingLookupKey({ symbol: 'MCD', category: 'equity' }), 'equity:MCD');
  assert.equal(listingLookupKey({ symbol: 'EIDO', category: 'etf' }), 'equity:EIDO');
  assert.equal(listingLookupKey({ symbol: 'XAU', category: 'commodity' }), null);
  assert.equal(listingLookupKey({ symbol: 'US500', category: 'index' }), null);

  const mq = (over: Partial<ExternalFundingQuote>): ExternalFundingQuote => ({
    exchange: 'binance',
    symbol: 'BTCUSDT',
    base: 'BTC',
    quoteCurrency: 'USDT',
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    nextFundingAt: T0 + 3_600_000,
    fundingAt: T0 - 5_000,
    comparable: true,
    assetClass: 'crypto',
    delisting: false,
    ...over,
  });

  const indexed = indexMonitorQuotes([
    mq({ symbol: 'BTCUSDC', quoteCurrency: 'USDC', fundingRate: 0.0005, fundingAt: T0 - 1_000 }),
    mq({ symbol: 'BTCUSDT', quoteCurrency: 'USDT', fundingRate: 0.0001, fundingAt: T0 - 4_000 }),
    mq({ exchange: 'bybit', symbol: 'BTCUSDT', fundingRate: 0.0002, fundingAt: T0 - EXTERNAL_FUNDING_STALE_MS - 1 }),
    mq({ exchange: 'okx', symbol: 'BTC-USDT-SWAP', fundingRate: 0.0001, fundingAt: T0 + 10_000 }),
    mq({ exchange: 'gate', symbol: 'MCD_USDT', base: 'EQUITY:MCD', assetClass: 'equity', fundingRate: 0.0001 }),
    mq({ exchange: 'bitget', symbol: 'MCDUSDT', base: 'MCD', assetClass: 'rwa', fundingRate: 0.0009 }),
    mq({ exchange: 'aster', symbol: 'MCDUSDT', base: 'EQUITY:MCD', comparable: false, fundingRate: 0.0009 }),
    mq({ exchange: 'lighter', symbol: 'PEPE', base: 'PEPE', delisting: true, fundingRate: 0.0009 }),
    mq({ exchange: 'hyperliquid', symbol: 'xyz:NVDA', base: 'xyz:NVDA', assetClass: 'crypto', fundingRate: 0.0009 }),
  ], T0);

  assert.equal(indexed.summary.source, 'monitor');
  const btcList = indexed.byKey.get('crypto:BTC') ?? [];
  assert.equal(btcList.length, 1, 'USDT 优先于 USDC 且过期/未来时间戳被丢弃');
  assert.equal(btcList[0]!.symbol, 'BTCUSDT');
  assert.equal(btcList[0]!.annualized, 0.1095);

  const mcdList = indexed.byKey.get('equity:MCD') ?? [];
  assert.equal(mcdList.length, 1, 'EQUITY:MCD 命中且 comparable:false / rwa 被排除');
  assert.equal(mcdList[0]!.venue, 'gate');
  assert.equal(indexed.byKey.get('crypto:PEPE'), undefined, 'delisting 被过滤');
  assert.equal(indexed.byKey.get('crypto:NVDA'), undefined, 'HIP-3 命名空间不归并');
});

test('外所监控复用同版缓存时按结算边界撤销旧行，允许费率先于时间表恢复', t => {
  let clock = T0, version = 1;
  const due = T0 + 1_000;
  const quote: ExternalFundingQuote = { exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
    fundingRate: 0.001, fundingIntervalHours: 1, fundingAt: T0, nextFundingAt: due };
  const source = { running: () => true, quotes: () => [quote], quotesVersion: () => version };
  const collector = createExternalFundingCollector({ source: () => source, now: () => clock });
  t.after(() => collector.close());
  const row = () => collector.snapshot().byKey.get('crypto:BTC')?.[0];
  assert.equal(row()?.annualized, 8.76);
  clock = due;
  assert.equal(row(), undefined);
  Object.assign(quote, { nextFundingAt: due + 3_600_000, nextFundingAtUpdatedAt: due });
  version++;
  assert.equal(row(), undefined);
  Object.assign(quote, { nextFundingAtUpdatedAt: T0, fundingAt: T0 + 500 });
  version++;
  assert.equal(row(), undefined, '旧期增量晚于已被本机时间截平的新倒计时，仍不得跨期');
  Object.assign(quote, { nextFundingAt: due, fundingAt: due, fundingRate: 0 });
  version++;
  assert.equal(row()?.annualized, 0);
  Object.assign(quote, { fundingAt: T0, fundingVenueAt: due, nextFundingAtUpdatedAt: T0, nextFundingAt: due + 3_600_000 });
  version++;
  assert.equal(row()?.annualized, 0);
  clock = T0 + 300_001;
  assert.equal(row(), undefined);
});

test('外所 REST 本轮历史回调读到当前批次，单行来源到龄或结算时仅撤该行', async t => {
  let clock = T0, rate = '0.001';
  const sampled: Array<number | undefined> = [];
  let done = () => {};
  const collector = createExternalFundingCollector({
    now: () => clock, log: () => {},
    fetchImpl: async url => {
      if (url === BINANCE_FUNDING_INFO_URL) return Response.json([]);
      if (url !== BINANCE_PREMIUM_INDEX_URL) return new Response('', { status: 503 });
      return Response.json([
        { symbol: 'ETHUSDT', lastFundingRate: '0.001', nextFundingTime: T0 + 3_600_000, time: T0 - 299_999 },
        { symbol: 'ADAUSDT', lastFundingRate: '0.001', nextFundingTime: T0 + 5, time: T0 },
        { symbol: 'BTCUSDT', lastFundingRate: rate, nextFundingTime: T0 + 3_600_000, time: clock },
      ]);
    },
    onFallbackUpdated: () => {
      sampled.push(collector.snapshot().byKey.get('crypto:BTC')?.[0]?.rate);
      done();
    },
  });
  t.after(() => collector.close());
  const poll = () => new Promise<void>(resolve => { done = resolve; collector.touch(); });
  assert.equal(collector.snapshot().byKey.size, 0);
  await poll();
  assert.deepEqual(sampled, [0.001]);
  assert.equal(collector.snapshot().byKey.get('crypto:ETH')?.[0]?.observedAt, T0 - 299_999);
  clock++;
  assert.equal(collector.snapshot().byKey.size, 3);
  clock++;
  assert.equal(collector.snapshot().byKey.size, 2, 'BTC 更新不能给 ETH 续期');
  clock = T0 + 5;
  assert.deepEqual([...collector.snapshot().byKey.keys()], ['crypto:BTC']);
  assert.equal(collector.snapshot().summary.venues.find(v => v.id === 'binance')?.count, 1);
  rate = '-0.001';
  clock += EXTERNAL_POLL_MS;
  await poll();
  assert.deepEqual(sampled, [0.001, -0.001], '历史回调不能复用上批正费率');
});

test('外所资金费 REST 解析：Binance 周期缺失不猜 8h、Bybit/Gate/Hyperliquid 过滤规则', () => {
  assert.throws(() => parseBinanceBulkFunding([{ symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: T0 + 1000 }], null, T0), /不猜测 8h/);
  const bnInfo = parseBinanceFundingInfoMap([{ symbol: 'ALT1USDT', fundingIntervalHours: 4 }]);
  const bn = parseBinanceBulkFunding([
    { symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: T0 + 3600_000, time: T0 - 1_000 },
    { symbol: 'BTCUSDC', lastFundingRate: '0.0003', nextFundingTime: T0 + 3600_000, time: T0 - 500 },
    { symbol: 'ALT1USDT', lastFundingRate: '0.0002', nextFundingTime: T0 + 3600_000, time: T0 - 1_000 },
    { symbol: 'AAPLUSDT', lastFundingRate: '0.00005', nextFundingTime: T0 + 3600_000, time: T0 - 1_000 },
    { symbol: 'BTCUSDT_261225', lastFundingRate: '0', nextFundingTime: 0, time: T0 - 1_000 },
    { symbol: 'STALEUSDT', lastFundingRate: '0.0001', nextFundingTime: T0 + 3600_000, time: T0 - 400_000 },
  ], bnInfo, T0);
  assert.equal(bn.get('crypto:BTC')?.symbol, 'BTCUSDT');
  assert.equal(bn.get('crypto:BTC')?.intervalHours, 8);
  assert.equal(bn.get('crypto:ALT1')?.annualized, 0.438);
  assert.equal(bn.get('equity:AAPL')?.annualized, 0.05475);
  assert.equal(bn.has('crypto:STALE'), false);

  const bb = parseBybitBulkFunding({
    retCode: 0,
    time: T0 - 500,
    result: {
      list: [
        { symbol: 'MCDUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(T0 + 3600_000) },
        { symbol: 'UNVERIFIEDSTOCKUSDT', fundingRate: '0.0002', fundingIntervalHour: '8', nextFundingTime: String(T0 + 3600_000) },
        { symbol: 'BTC-26DEC26', fundingRate: '', fundingIntervalHour: '', nextFundingTime: '0' },
      ],
    },
  }, T0);
  assert.equal(bb.get('equity:MCD')?.annualized, 0.1095);
  assert.equal(bb.has('crypto:UNVERIFIEDSTOCK'), false);

  const gt = parseGateBulkFunding([
    { name: 'EDGE_USDT', type: 'direct', in_delisting: false, is_pre_market: false, funding_rate: '0.0001', funding_interval: 28800, funding_next_apply: Math.floor(T0 / 1000) + 3600 },
    { name: 'PRE_USDT', type: 'direct', in_delisting: false, is_pre_market: true, funding_rate: '0.0001', funding_interval: 28800 },
    { name: 'DEL_USDT', type: 'direct', in_delisting: true, position_size: '0', funding_rate: '0.0001', funding_interval: 28800 },
    { name: '1000PEPE_USDT', type: 'direct', in_delisting: false, is_pre_market: false, funding_rate: '0.0001', funding_interval: 14400, funding_next_apply: Math.floor(T0 / 1000) + 3600 },
  ], T0);
  assert.equal(gt.has('crypto:EDGE'), false);
  assert.equal(gt.has('crypto:PRE'), false);
  assert.equal(gt.has('crypto:DEL'), false);
  assert.equal(gt.get('crypto:PEPE')?.annualized, 0.219);

  const hl = parseHyperliquidBulkFunding([
    { collateralToken: 0, universe: [{ name: 'kPEPE' }, { name: 'DEAD', isDelisted: true }, { name: 'xyz:AAPL' }] },
    [{ funding: '0.0000125' }, { funding: '0.001' }, { funding: '0.001' }],
  ], T0);
  assert.equal(hl.get('crypto:PEPE')?.intervalHours, 1);
  assert.equal(hl.get('crypto:PEPE')?.annualized, 0.1095);
  assert.equal(hl.has('crypto:DEAD'), false);
  assert.equal(hl.has('crypto:xyz:AAPL'), false);
});

test('外所资金费状态机：单所 451/429 降级、空闲休眠、监控热切换、204 缓存与载荷 <1MB', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  let monitorActive = false;
  let extRequests = 0;
  const fallbackFetch = fakeExternalRestFetch(() => Date.now());

  const feed = createVarScreenerFeed({
    fetchImpl: async () => {
      const listings = [
        makeListing('BTC-PERP', { name: 'Bitcoin', longOi: '500000', shortOi: '500000' }),
        makeListing('ALT1-PERP', { name: 'Alt One', longOi: '2000', shortOi: '3000' }),
        makeListing('MCD-PERP', { name: "McDonald's Corporation", longOi: '10000', shortOi: '10000' }),
        makeListing('XAU-SWAP', { name: 'Swap on Gold Spot', type: 'swap' }),
      ];
      return new Response(JSON.stringify({ listings }), { status: 200 });
    },
    connect: url => {
      const sock = new FakeSocket(url);
      if (url === VAR_WS_PRICES_URL) {
        setTimeout(() => {
          sock.emit('open');
          sock.emit('message', { data: JSON.stringify({ type: 'heartbeat', timestamp: new Date(Date.now()).toISOString() }) });
        }, 10);
      }
      return sock;
    },
    externalFunding: () => ({
      running: () => monitorActive,
      quotes: () => [
        {
          exchange: 'okx',
          symbol: 'BTC-USDT-SWAP',
          base: 'BTC',
          quoteCurrency: 'USDT',
          fundingRate: 0.0002,
          fundingIntervalHours: 8,
          nextFundingAt: Date.now() + 3_600_000,
          fundingAt: Date.now() - 1_000,
          assetClass: 'crypto',
        },
      ],
    }),
    externalFetchImpl: async (url: string) => {
      extRequests++;
      if (url === HYPERLIQUID_INFO_URL) return new Response('geo', { status: 451 });
      if (url === GATE_USDT_CONTRACTS_URL) return new Response('limit', { status: 429, headers: { 'retry-after': '50' } });
      if (url === BINANCE_FUNDING_INFO_URL) return new Response('err', { status: 500 });
      return fallbackFetch(url);
    },
    log: () => {},
  });
  t.after(() => { feed.close(); mock.timers.reset(); });
  await settle();

  // 未查看页面前外所不发起公开 REST 轮询。
  assert.equal(extRequests, 0);

  // 首次查看唤醒兜底轮询：Binance 缺 fundingInfo、HL 451、Gate 429 仅各所降级，Bybit 正常入库。
  feed.view();
  await settle();
  const vRest = feed.view();
  assert.equal(vRest.externalFunding.source, 'public_rest');
  assert.equal(vRest.externalFunding.venues.find(v => v.id === 'bybit')?.ok, true);
  assert.equal(vRest.externalFunding.venues.find(v => v.id === 'bybit')?.count, 2);
  assert.match(vRest.externalFunding.venues.find(v => v.id === 'binance')?.error ?? '', /不猜测 8h/);
  assert.match(vRest.externalFunding.venues.find(v => v.id === 'hyperliquid')?.error ?? '', /451/);
  assert.match(vRest.externalFunding.venues.find(v => v.id === 'gate')?.error ?? '', /429/);

  const btc = vRest.items.find(x => x.symbol === 'BTC')!;
  const mcd = vRest.items.find(x => x.symbol === 'MCD')!;
  const xau = vRest.items.find(x => x.symbol === 'XAU')!;
  assert.deepEqual(btc.externalFunding.map(e => e.venue), ['bybit']);
  assert.deepEqual(mcd.externalFunding.map(e => e.venue), ['bybit']);
  assert.deepEqual(xau.externalFunding, []);

  // 同周期内重复 view() 序列化结果字节一致，满足 ReadViewCache 204；60 秒后再次轮询，Gate 仍在 50s 冷却时不重复请求。
  const json1 = JSON.stringify(feed.view());
  const json2 = JSON.stringify(feed.view());
  assert.equal(json1, json2);
  assert.ok(Buffer.byteLength(json1) < 1_048_576);

  // 空闲超过 PRICES_IDLE_MS 后兜底定时器休眠，不再请求外所接口。
  const countBeforeIdle = extRequests;
  await advance(PRICES_IDLE_MS + 1_000);
  const countAfterIdle = extRequests;
  await advance(EXTERNAL_POLL_MS * 2);
  assert.equal(extRequests, countAfterIdle, '空闲休眠后停止外所 REST 轮询');
  assert.ok(countAfterIdle >= countBeforeIdle);

  // 切换到 monitor.perpetual 运行态，立即改读 monitor 数据，且不再触发兜底 REST。
  monitorActive = true;
  const vMon = feed.view();
  assert.equal(vMon.externalFunding.source, 'monitor');
  assert.deepEqual(vMon.items.find(x => x.symbol === 'BTC')?.externalFunding.map(e => e.venue), ['okx']);
  await advance(EXTERNAL_POLL_MS);
  assert.equal(extRequests, countAfterIdle, 'monitor 运行时不再触发外所兜底请求');

  // 直接测试采集器与完整 VarScreenerView 在 600 标的大快照下的体积：<1MB 且 compact+onlyOpen < 512 KiB（只读令牌上限）。
  const fakeList = Array.from({ length: 600 }, (_, i) => makeListing(`T${i}-PERP`, {
    name: `Token ${i}`,
    longOi: '1000',
    shortOi: '1000',
  }));
  let bigFetchCount = 0;
  const bigFeed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({ listings: fakeList }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFunding: () => ({
      running: () => true,
      quotes: () => fakeList.flatMap(row => {
        const sym = row.ticker.slice(0, -5);
        return ['binance', 'bybit', 'okx', 'bitget', 'gate', 'hyperliquid'].map(ex => ({
          exchange: ex,
          symbol: `${sym}USDT`,
          base: sym,
          quoteCurrency: 'USDT',
          fundingRate: 0.0001,
          fundingIntervalHours: 8,
          nextFundingAt: Date.now() + 3_600_000,
          fundingAt: Date.now() - 1_000,
          assetClass: 'crypto',
        }));
      }),
    }),
    externalFetchImpl: async () => { bigFetchCount++; return new Response('[]', { status: 500 }); },
    log: () => {},
  });
  await settle();
  // 只读视图模式（touch: false）不触发任何公开 REST 或 WS /prices。
  const bigFullView = bigFeed.view({ touch: false });
  assert.equal(bigFetchCount, 0);
  assert.equal(bigFullView.pricesWs.active, false);
  assert.equal(bigFullView.items.length, 600);
  assert.ok(Buffer.byteLength(JSON.stringify(bigFullView)) < 1_048_576, '完整 600 标的视图应小于 1 MiB 缓存上限');
  const compactView = {
    ...bigFullView,
    items: bigFullView.items.map(item => ({ ...item, name: '', externalFunding: item.externalFunding.slice(0, 1) })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(compactView)) < 524_288, 'compact=1 下 600 标的视图应小于 512 KiB 只读令牌上限');
  bigFeed.close();
});

test('cryptoBases 仅含加密永续，nativeBases 另含已核对 1:1 股票/ETF 且 confirmedRwaKind 透传实测 RWA 类型', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const sockets: FakeSocket[] = [];
  const feed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({
      listings: [
        { ticker: 'WIF-PERP', contract_type: 'perpetual', name: 'dogwifhat', mark_price: '0.14', volume_24h: '5000000', funding: { interval_seconds: 14_400, next: { annualized_rate: '0.1' } } },
        { ticker: 'ARB-PERP', contract_type: 'perpetual', name: 'Arbitrum', mark_price: '0.5', volume_24h: '8000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0.1' } } },
        { ticker: 'INTC-PERP', contract_type: 'perpetual', name: 'Intel Corporation', mark_price: '59', volume_24h: '12000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'EIDO-PERP', contract_type: 'perpetual', name: 'iShares MSCI Indonesia ETF', mark_price: '11', volume_24h: '4000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'AAPL-PERP', contract_type: 'perpetual', name: 'Apple Inc.', mark_price: '230', volume_24h: '9000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'UNVERIFIEDEQ-PERP', contract_type: 'perpetual', name: 'Unverified Eq Inc.', mark_price: '40', volume_24h: '15000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'US500-PERP', contract_type: 'perpetual', name: 'US 500 Index', mark_price: '6000', volume_24h: '15000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'XAU-SWAP', contract_type: 'swap', name: 'Swap on Gold Spot', mark_price: '3600', volume_24h: '9000000', funding: { interval_seconds: 86_400, next: { annualized_rate: '0.03' } } },
        { ticker: '1000PEPE-PERP', contract_type: 'perpetual', name: '1000PEPE', mark_price: '0.01', volume_24h: '9000000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0.1' } } },
      ],
    }), { status: 200 }),
    connect: url => { const sock = new FakeSocket(url); sockets.push(sock); return sock; },
    externalFundingFallback: false,
    log: () => {},
  });
  t.after(() => { feed.close(); mock.timers.reset(); });
  await settle();
  const bases = feed.cryptoBases();
  assert.ok(bases.includes('BTC'));
  assert.ok(bases.includes('ARB'), '应包含 28800s 周期的动态加密永续');
  assert.ok(bases.includes('WIF'), '应包含 14400s 周期的动态加密永续');
  assert.equal(bases.indexOf('ARB') < bases.indexOf('WIF'), true, '动态合约按 24h 成交额降序排列');
  assert.equal(bases.includes('AAPL'), false);
  assert.equal(bases.includes('INTC'), false);
  assert.equal(bases.includes('XAU'), false);
  assert.equal(bases.includes('1000PEPE'), false);

  const nBases = feed.nativeBases();
  assert.ok(nBases);
  assert.ok(nBases.includes('BTC'));
  assert.ok(nBases.includes('INTC'));
  assert.ok(nBases.includes('AAPL'));
  assert.ok(nBases.includes('EIDO'));
  assert.equal(nBases.indexOf('INTC') < nBases.indexOf('AAPL'), true);
  assert.equal(nBases.includes('UNVERIFIEDEQ'), false, '未核对 1:1 的股票不进入 nativeBases');
  assert.equal(nBases.includes('US500'), false);
  assert.equal(nBases.includes('XAU'), false);
  assert.equal(nBases.includes('1000PEPE'), false);

  assert.equal(feed.listingDetail('INTC')?.confirmedRwaKind, null);
  feed.setWatch(['INTC', 'EIDO', 'ARB']);
  await settle();
  const priceSock = sockets.find(s => s.url === VAR_WS_PRICES_URL)!;
  priceSock.emit('open');
  await settle();
  const ts = new Date(Date.now()).toISOString();
  priceSock.emit('message', { data: JSON.stringify({ channel: 'instrument_price:P-RWA/EQY-INTC-USDC', pricing: { price: '59.1', timestamp: ts } }) });
  priceSock.emit('message', { data: JSON.stringify({ channel: 'instrument_price:P-RWA/ETF-EIDO-USDC', pricing: { price: '11.0', timestamp: ts } }) });
  priceSock.emit('message', { data: JSON.stringify({ channel: 'instrument_price:P-ARB-USDC-3600', pricing: { price: '0.5', timestamp: ts } }) });
  assert.equal(feed.listingDetail('INTC')?.confirmedRwaKind, 'equity');
  assert.equal(feed.listingDetail('EIDO')?.confirmedRwaKind, 'etf');
  assert.equal(feed.listingDetail('ARB')?.confirmedRwaKind, null);
});

test('P3 回归：open 连接仅发送一次初始订阅，Binance premiumIndex 失败时保留已获取的 fundingInfo，只读令牌不唤醒外所 REST', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const sockets: FakeSocket[] = [];
  let premiumFails = true;
  let infoCalls = 0;
  let extCalls = 0;
  const fallbackFetch = fakeExternalRestFetch(() => Date.now());
  const feed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('BTC-PERP', { name: 'Bitcoin' })] }), { status: 200 }),
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    externalFetchImpl: async (url: string) => {
      extCalls++;
      if (url === BINANCE_FUNDING_INFO_URL) {
        infoCalls++;
        return new Response(JSON.stringify([{ symbol: 'BTCUSDT', fundingIntervalHours: 4 }]), { status: 200 });
      }
      if (url === BINANCE_PREMIUM_INDEX_URL && premiumFails) {
        return new Response('err', { status: 500 });
      }
      return fallbackFetch(url);
    },
    log: () => {},
  });
  t.after(() => { feed.close(); mock.timers.reset(); });
  await settle();

  // touch: false 不启动 WS /prices 也不启动兜底 REST。
  assert.equal(feed.view({ touch: false }).pricesWs.active, false);
  assert.equal(sockets.length, 1);
  assert.equal(extCalls, 0);

  // touch: true 唤醒连接；open 时只发送一次初始订阅帧。
  feed.setWatch(['BTC']);
  feed.view();
  const priceSock = sockets.find(s => s.url === VAR_WS_PRICES_URL)!;
  priceSock.emit('open');
  await settle();
  const subFrames = priceSock.sent.map(s => JSON.parse(s)).filter(f => f.action === 'subscribe');
  assert.equal(subFrames.length, 1, 'open 建立时仅发送一次 subscribe 帧');

  // 第 1 轮 Binance premiumIndex 失败但 fundingInfo 已入缓存，第 2 轮不再重复请求 fundingInfo 且按 4h 周期生效。
  assert.equal(infoCalls, 1);
  assert.match(feed.view().externalFunding.venues.find(v => v.id === 'binance')?.error ?? '', /500/);
  premiumFails = false;
  await advance(EXTERNAL_POLL_MS);
  assert.equal(infoCalls, 1, '沿用上一轮已缓存的 fundingInfo');
  const bnEntry = feed.view().items.find(x => x.symbol === 'BTC')?.externalFunding.find(e => e.venue === 'binance');
  assert.equal(bnEntry?.intervalHours, 4);
});

test('资费稳定性统计：带符号均值防高估震荡、0.5% 死区不误计翻转、冷启动样本不足门控与高/较/低稳分档', () => {
  const base = bucketFloor(T0);
  // 1) 高稳：24 个点（5.75h >= 4h 且 >=16 点），稳定 +30% 费差，0 翻转。
  const highPts = Array.from({ length: 24 }, (_, i) => ({
    at: base + i * FUNDING_HISTORY_STEP_MS,
    varAnn: -0.10,
    extAnn: 0.20 + (i % 2 === 0 ? 0.01 : -0.01),
    diffAnn: 0.30 + (i % 2 === 0 ? 0.01 : -0.01),
  }));
  const high = computeFundingStability(highPts, '24h', 'ALT1', 'binance')!;
  assert.equal(high.sufficient, true);
  assert.equal(high.grade, 'high');
  assert.equal(high.dominantDir, 'long_var_short_ext');
  assert.equal(high.sameDirPct, 100);
  assert.equal(high.flips, 0);
  assert.ok(Math.abs(high.meanDiff - 0.3) < 1e-6);

  // 2) 高频正负来回翻转（+0.30 / -0.30 交替）：带符号均值接近 0 -> dominantDir='flat'、grade='low'，绝不按 |d| 算 30%。
  const flipPts = Array.from({ length: 24 }, (_, i) => {
    const d = i % 2 === 0 ? 0.30 : -0.30;
    return { at: base + i * FUNDING_HISTORY_STEP_MS, varAnn: 0, extAnn: d, diffAnn: d };
  });
  const flipped = computeFundingStability(flipPts, '24h', 'FLIP', 'okx')!;
  assert.equal(flipped.sufficient, true);
  assert.equal(flipped.dominantDir, 'flat');
  assert.equal(flipped.sameDirPct, null);
  assert.equal(flipped.flips, 23);
  assert.equal(flipped.grade, 'low');
  assert.ok(Math.abs(flipped.meanDiff) < 1e-6);

  // 3) ±0.5% 死区内微幅抖动不计翻转。
  const deadbandPts = Array.from({ length: 20 }, (_, i) => {
    const d = i === 0 ? 0.08 : i === 10 ? -0.004 : i === 11 ? 0.004 : 0.08;
    return { at: base + i * FUNDING_HISTORY_STEP_MS, varAnn: 0, extAnn: d, diffAnn: d };
  });
  const dbStat = computeFundingStability(deadbandPts, '24h', 'DB', 'bybit')!;
  assert.equal(dbStat.flips, 0, '±0.5% 死区不误计翻转');

  // 4) 冷启动仅 10 点（2.25h）：即使 100% 同向也必须标记样本不足，不可误标高稳。
  const coldPts = highPts.slice(0, 10);
  const cold = computeFundingStability(coldPts, '24h', 'COLD', 'binance')!;
  assert.equal(cold.sufficient, false);
  assert.equal(cold.grade, 'insufficient');
});

test('SQLite 历史资金费库：延迟建库、重启恢复、L214 单调续录防覆写、8 天清理与损坏降级', t => {
  const dir = makeTempDir('var-funding-store-');
  const badDir = makeTempDir('var-funding-bad-');
  let s1: VarFundingStore | null = null;
  let s2: VarFundingStore | null = null;
  let degraded: VarFundingStore | null = null;
  t.after(() => {
    s1?.close();
    s2?.close();
    degraded?.close();
    removeTempDir(dir);
    removeTempDir(badDir);
  });
  const base = bucketFloor(T0);
  let now = base;

  // 未写入样本前不创建空库文件。
  s1 = openVarFundingStore({ dir, now: () => now, log: () => {} });
  assert.deepEqual(readdirSync(dir), []);
  // 写入 20 个 15m 桶。
  for (let i = 0; i < 20; i++) {
    now = base + i * FUNDING_HISTORY_STEP_MS;
    const written = s1.record([{
      symbol: 'ALT1',
      venue: 'binance',
      varAnn: -0.10,
      extAnn: 0.25,
      varSpreadBaseBps: 5,
      varSpread1kBps: 6,
      varSpread100kBps: 20,
      extSpreadBps: 1.5,
      extTakerFeeBps: 5,
    }], now);
    assert.equal(written, 1);
  }
  assert.equal(s1.meta().persisted, true);
  assert.equal(s1.meta().bucketCount, 20);
  assert.ok(readdirSync(dir).includes(FUNDING_HISTORY_FILE));

  // 时钟回拨不能写入旧桶。
  assert.equal(s1.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: 0, extAnn: 0.9,
    varSpreadBaseBps: 1, varSpread1kBps: 1, varSpread100kBps: 1, extSpreadBps: 1, extTakerFeeBps: 1,
  }], base + 5 * FUNDING_HISTORY_STEP_MS), 0);
  s1.close();
  s1 = null;

  // 重启恢复：自动加载历史；L214 禁止覆写重启前已记录的 <= bootMaxBucketAt 桶。
  const lastBeforeRestart = base + 19 * FUNDING_HISTORY_STEP_MS;
  now = lastBeforeRestart;
  s2 = openVarFundingStore({ dir, now: () => now, log: () => {} });
  assert.equal(s2.meta().persisted, true);
  assert.equal(s2.meta().bucketCount, 20);
  const restored = s2.stats('24h', now);
  assert.equal(restored.pairs.length, 1);
  assert.equal(restored.pairs[0]!.grade, 'high');
  assert.equal(s2.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: 0, extAnn: -0.5,
    varSpreadBaseBps: 1, varSpread1kBps: 1, varSpread100kBps: 1, extSpreadBps: 1, extTakerFeeBps: 1,
  }], lastBeforeRestart), 0, 'L214：重启后不能覆写或补写重启前最后桶');

  // 新桶正常续录，/history 完整读取点差与费率字段。
  now = lastBeforeRestart + FUNDING_HISTORY_STEP_MS;
  assert.equal(s2.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.28,
    varSpreadBaseBps: 5.1, varSpread1kBps: 6.2, varSpread100kBps: 21, extSpreadBps: 1.8, extTakerFeeBps: 5,
  }], now), 1);
  const hist = s2.history('ALT1', 'binance', 24, now);
  assert.equal(hist.points.length, 21);
  assert.equal(hist.points.at(-1)!.extSpreadBps, 1.8);
  assert.equal(hist.points.at(-1)!.extTakerFeeBps, 5);
  assert.equal(hist.stats?.grade, 'high');

  // 跨越 8 天以上后写入新桶触发过期清理，最早的 21 个旧桶全部被移除。
  now = lastBeforeRestart + FUNDING_HISTORY_RETENTION_MS + 2 * FUNDING_HISTORY_STEP_MS;
  assert.equal(s2.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.25,
    varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.5, extTakerFeeBps: 5,
  }], now), 1);
  assert.equal(s2.meta().oldestAt, now, '超过 8 天的旧桶应被自动清理');
  s2.close();
  s2 = null;

  // 磁盘库路径被同名目录占住时优雅降级为内存模式，不抛异常且保留中文错误。
  mkdirSync(join(badDir, FUNDING_HISTORY_FILE));
  degraded = openVarFundingStore({ dir: badDir, now: () => now, log: () => {} });
  assert.equal(degraded.meta().persisted, false);
  assert.match(degraded.meta().error ?? '', /降级为内存/);
  assert.equal(degraded.record([{
    symbol: 'BTC', venue: 'bybit', varAnn: 0.05, extAnn: 0.15,
    varSpreadBaseBps: 1, varSpread1kBps: 1.5, varSpread100kBps: 3, extSpreadBps: 2.0, extTakerFeeBps: null,
  }], now), 1);
  assert.equal(degraded.history('BTC', 'bybit', 24, now).points.length, 1);
  degraded.close();
  degraded = null;
});

test('旧库精度、非整桶和越界值分别触发回退，降级后仍读到原始费差与窗口', t => {
  const dir = makeTempDir('var-funding-precision-');
  const base = bucketFloor(T0);
  const now = base + 40 * FUNDING_HISTORY_STEP_MS;
  const opts = { dir, now: () => now, log: () => {} };
  const seed = openVarFundingStore(opts);
  const symbols = ['PRECISION', 'TIME', 'RANGE'];
  t.after(() => removeTempDir(dir));
  try {
    for (let i = 0; i < 40; i++) {
      seed.record(symbols.map(symbol => ({
        symbol, venue: 'binance', varAnn: -0.012345, extAnn: 0.06789,
        varSpreadBaseBps: null, varSpread1kBps: null, varSpread100kBps: null, extSpreadBps: null, extTakerFeeBps: null,
      })), base + i * FUNDING_HISTORY_STEP_MS);
    }
  } finally { seed.close(); }

  const db = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
  try {
    const at = base + 16 * FUNDING_HISTORY_STEP_MS;
    db.prepare("UPDATE pair_funding_samples SET diff_ann=0.123456789 WHERE symbol='PRECISION' AND bucket_at=?").run(at);
    db.prepare("UPDATE pair_funding_samples SET bucket_at=bucket_at+1 WHERE symbol='TIME' AND bucket_at=?").run(at);
    db.prepare("UPDATE pair_funding_samples SET ext_ann=-3000 WHERE symbol='RANGE' AND bucket_at=?").run(at);
    const store = openVarFundingStore(opts);
    try {
      const read = () => symbols.map(symbol => store.history(symbol, 'binance', 24, now));
      const original = read();
      assert.equal(original[0]!.points[16]!.diffAnn, 0.123456789);
      assert.equal(original[1]!.points[16]!.at, at + 1);
      assert.equal(original[2]!.points[16]!.extAnn, -3000);
      db.exec('DROP TABLE pair_funding_samples');
      const fallback = read();
      for (const [i, view] of fallback.entries()) {
        assert.equal(view.persisted, false);
        assert.deepEqual(view.points, original[i]!.points);
        assert.deepEqual(view.stats, original[i]!.stats);
        assert.equal(store.stats('24h', now).pairs.find(p => p.symbol === view.symbol)?.meanDiff, view.stats?.meanDiff);
      }
    } finally { store.close(); }
  } finally { db.close(); }
});

test('运行中 SQLite 故障降级后续写新桶：history 保留全部降级前桶且与 stats 一致、statsCache 立即失效', t => {
  const dir = makeTempDir('var-funding-runtime-drop-');
  let store: VarFundingStore | null = null;
  t.after(() => {
    store?.close();
    removeTempDir(dir);
  });
  const base = bucketFloor(T0);
  let now = base;
  store = openVarFundingStore({ dir, now: () => now, log: () => {} });

  for (let i = 0; i < 20; i++) {
    now = base + i * FUNDING_HISTORY_STEP_MS;
    assert.equal(store.record([{
      symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.25,
      varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.5, extTakerFeeBps: 5,
    }], now), 1);
  }
  const beforeDrop = store.stats('24h', now);
  assert.equal(beforeDrop.persisted, true);
  assert.equal(beforeDrop.error, null);
  assert.equal(beforeDrop.pairs[0]!.samples, 20);

  // 真实制造运行中 SQLite 写入故障：从外部连接删除表，迫使下一次预编译写入抛错并触发 dropDb()。
  const externalDb = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
  try { externalDb.exec('DROP TABLE pair_funding_samples'); } finally { externalDb.close(); }

  now = base + 20 * FUNDING_HISTORY_STEP_MS;
  assert.equal(store.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.27,
    varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.9, extTakerFeeBps: 5,
  }], now), 1);

  const afterDropStats = store.stats('24h', now);
  assert.equal(afterDropStats.persisted, false, '降级后 statsCache 立即失效并反映内存态');
  assert.match(afterDropStats.error ?? '', /降级为内存/);
  assert.equal(afterDropStats.pairs[0]!.samples, 21);
  assert.equal(afterDropStats.pairs[0]!.grade, 'high');

  const afterDropHist = store.history('ALT1', 'binance', 24, now);
  assert.equal(afterDropHist.points.length, 21, '运行中降级后 history 不丢弃降级前 20 桶');
  assert.equal(afterDropHist.stats?.samples, 21);
  assert.equal(afterDropHist.stats?.grade, 'high');
  assert.equal(afterDropHist.points.at(-1)!.extSpreadBps, 1.9, '降级后新桶保留完整点差/费率');

  // fundingStats 过滤参数（venue + sufficientOnly）按需缩小载荷。
  const filteredOk = store.stats('24h', now, { venue: 'binance', sufficientOnly: true });
  assert.equal(filteredOk.pairs.length, 1);
  const filteredEmpty = store.stats('24h', now, { venue: 'okx', sufficientOnly: true });
  assert.equal(filteredEmpty.pairs.length, 0);
});

test('外所盘口点差新鲜度校验、吃单费率换算与 600×6 满载 funding-stats 载荷体积及 204 稳定性', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  const now = Date.now();
  assert.equal(computeBookSpreadBps(100, 100.1), 10);
  assert.equal(computeBookSpreadBps(100.2, 100), null, '倒挂盘口返回 null');

  const mon = indexMonitorQuotes([
    // 新鲜盘口 + Binance USDT 公开费率 5bp
    {
      exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
      fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000,
      bid: 100, ask: 100.02, bidAskAt: now - 5_000, assetClass: 'crypto',
    },
    // 盘口超过 60s 过期 -> 省略 spreadBps；OKX 携带已核实 takerFeeSource -> 5bp
    {
      exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT',
      fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000,
      bid: 100, ask: 100.04, bidAskAt: now - EXTERNAL_BOOK_STALE_MS - 1_000,
      takerFeeRate: 0.0005, takerFeeAt: now - 5_000, takerFeeSource: 'okx-standard', assetClass: 'crypto',
    },
    // OKX 费率过期 >15m -> 省略 takerFeeBps
    {
      exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
      fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000,
      bid: 100, ask: 100.05, bidAskAt: now - 2_000,
      takerFeeRate: 0.00055, takerFeeAt: now - 20 * 60_000, takerFeeSource: 'bybit-standard', assetClass: 'crypto',
    },
  ], now);
  const btcList = mon.byKey.get('crypto:BTC')!;
  const bn = btcList.find(x => x.venue === 'binance')!;
  const okx = btcList.find(x => x.venue === 'okx')!;
  const bb = btcList.find(x => x.venue === 'bybit')!;
  assert.equal(bn.spreadBps, 2);
  assert.equal(bn.takerFeeBps, 5);
  assert.equal(okx.spreadBps, undefined, '过期盘口不输出 spreadBps');
  assert.equal(okx.takerFeeBps, 5);
  assert.equal(bb.spreadBps, 5);
  assert.equal(bb.takerFeeBps, undefined, '过期费率不输出 takerFeeBps');

  // 兜底 REST：Bybit 60s 内解析 BBO 点差且不猜费率；超过 60s 应答不输出过期点差；Gate 输出公开费率且不编造点差。
  const bybitRest = parseBybitBulkFunding({
    retCode: 0, time: now - 500,
    result: { list: [{ symbol: 'ETHUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(now + 3_600_000), bid1Price: '2000', ask1Price: '2000.6' }] },
  }, now);
  assert.equal(bybitRest.get('crypto:ETH')?.spreadBps, 3);
  assert.equal(bybitRest.get('crypto:ETH')?.takerFeeBps, undefined);
  const bybitOldBook = parseBybitBulkFunding({
    retCode: 0, time: now - EXTERNAL_BOOK_STALE_MS - 5_000,
    result: { list: [{ symbol: 'ETHUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(now + 3_600_000), bid1Price: '2000', ask1Price: '2000.6' }] },
  }, now);
  assert.equal(bybitOldBook.get('crypto:ETH')?.spreadBps, undefined, '超过 60s 的 Bybit 应答不输出过期点差');
  assert.ok(bybitOldBook.get('crypto:ETH')?.annualized !== undefined, '5 分钟内资金费率仍保留');
  const gateRest = parseGateBulkFunding([
    { name: 'ETH_USDT', type: 'direct', status: 'trading', funding_rate: '0.0001', funding_interval: 28800, funding_next_apply: Math.floor(now / 1000) + 3600 },
  ], now);
  assert.equal(gateRest.get('crypto:ETH')?.takerFeeBps, 5);
  assert.equal(gateRest.get('crypto:ETH')?.spreadBps, undefined);

  // 兜底缓存超过 60s 后（后续轮询 429）应自动剥离旧盘口点差，同时在 5 分钟内保留资金费率；且只读统计/历史接口不唤醒兜底请求。
  let restFailBybit = false;
  let restCalls = 0;
  const fallbackFeed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('ETH-PERP', { name: 'Ethereum' })] }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFetchImpl: async (url: string) => {
      restCalls++;
      if (url === BYBIT_LINEAR_TICKERS_URL) {
        if (restFailBybit) return new Response('limit', { status: 429, headers: { 'retry-after': '120' } });
        return new Response(JSON.stringify({
          retCode: 0, time: Date.now() - 1_000,
          result: { list: [{ symbol: 'ETHUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(Date.now() + 3_600_000), bid1Price: '2000', ask1Price: '2000.6' }] },
        }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    },
    log: () => {},
  });
  t.after(() => fallbackFeed.close());
  await settle();
  // 只读读取 fundingStats / fundingHistory 不唤醒兜底 REST。
  await fallbackFeed.fundingStats('24h');
  fallbackFeed.fundingHistory('ETH', 'bybit', 24);
  assert.equal(restCalls, 0, 'fundingStats / fundingHistory 绝不触发外所 REST');

  fallbackFeed.view({ touch: true });
  await settle();
  assert.equal(fallbackFeed.view({ touch: false }).items[0]!.externalFunding.find(e => e.venue === 'bybit')?.spreadBps, 3);
  restFailBybit = true;
  t.mock.timers.tick(EXTERNAL_BOOK_STALE_MS + 5_000);
  await settle();
  const afterStaleBook = fallbackFeed.view({ touch: false }).items[0]!.externalFunding.find(e => e.venue === 'bybit');
  assert.ok(afterStaleBook, '65s 后资金费率仍在 5 分钟有效期内');
  assert.equal(afterStaleBook.spreadBps, undefined, '65s 后旧 Bybit 盘口点差已剥离');

  // 600 标的 × 6 外所满载带点差与费率：主视图 < 1 MiB、compact < 512 KiB、/funding-stats < 512 KiB 且同桶字节一致。
  const fakeList = Array.from({ length: 600 }, (_, i) => makeListing(`T${i}-PERP`, { name: `Token ${i}`, longOi: '1000', shortOi: '1000' }));
  const feed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({ listings: fakeList }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFunding: () => ({
      running: () => true,
      quotes: () => fakeList.flatMap(row => {
        const sym = row.ticker.slice(0, -5);
        return ['binance', 'bybit', 'okx', 'bitget', 'gate', 'hyperliquid'].map(ex => ({
          exchange: ex, symbol: `${sym}USDT`, base: sym, quoteCurrency: 'USDT',
          fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: Date.now() + 3_600_000, fundingAt: Date.now() - 1_000,
          bid: 100, ask: 100.02, bidAskAt: Date.now() - 1_000,
          takerFeeRate: 0.0005, takerFeeAt: Date.now() - 1_000,
          takerFeeSource: ex === 'bybit' ? 'bybit-standard' : ex === 'okx' ? 'okx-standard' : ex === 'bitget' ? 'bitget-contract' : undefined,
          assetClass: 'crypto',
        }));
      }),
    }),
    externalFundingFallback: false,
    log: () => {},
  });
  t.after(() => feed.close());
  await settle();

  const fullView = feed.view({ touch: false });
  assert.ok(Buffer.byteLength(JSON.stringify(fullView)) < 1_048_576, '600×6 带外所点差/费率主视图仍小于 1 MiB');
  const stats = await feed.fundingStats('24h');
  const stats1 = JSON.stringify(stats);
  const stats2 = JSON.stringify(await feed.fundingStats('24h'));
  assert.equal(stats1, stats2, '同 15 分钟桶内 fundingStats 序列化字节一致以命中 204');
  assert.equal(stats.pairs.length, 3600);
  assert.ok(Buffer.byteLength(stats1) < 1_048_576, '3600 对 fundingStats 应低于 1 MiB ReadViewCache 上限');
  // 常规生产规模（~1000 对）显著低于 512 KiB 只读令牌上限。
  const prodSlice = { ...stats, pairs: stats.pairs.slice(0, 1000) };
  assert.ok(Buffer.byteLength(JSON.stringify(prodSlice)) < 524_288, '1000 对 fundingStats 应小于 512 KiB');
});

test('Var 筛选服务端精准过滤：单标详查附三档原始买卖报价、/screen 全量筛选排序与 /funding-stats 裁切', async t => {
  const { varScreenerHttp } = await import('../src/service/observer-http.ts');
  const { registerModuleHttp } = await import('../src/module-routes.ts');
  const { createExecutorServer } = await import('./executor-http-fixture.ts');
  const { createReadTokens } = await import('../src/read-token.ts');
  const { ObserverUnsupportedError } = await import('../src/service/observer-bridge.ts');
  const { bindAccounts, createHarness } = await import('./harness.ts');

  const now = Date.UTC(2026, 11, 4, 12);
  const feed = createVarScreenerFeed({
    now: () => now,
    fetchImpl: async () => new Response(JSON.stringify({
      listings: [
        makeListing('BTC-PERP', { name: 'Bitcoin', mark: '90000', longOi: '500000', shortOi: '500000', baseSpread: '1.2', bid1k: '89991', ask1k: '90009', updatedAt: new Date(now - 5_000).toISOString() }),
        makeListing('SMALL-PERP', { name: 'Small Coin', mark: '1', longOi: '2000', shortOi: '2000', baseSpread: '0.5', bid1k: '0.99995', ask1k: '1.00005', updatedAt: new Date(now - 5_000).toISOString() }),
        makeListing('NVDA-PERP', { name: 'NVIDIA Corporation', mark: '150', longOi: '10000', shortOi: '10000', baseSpread: '3.0', bid1k: '149.97', ask1k: '150.03', updatedAt: new Date(now - 5_000).toISOString() }),
      ],
    }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFunding: () => ({
      running: () => true,
      quotes: () => [
        { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingRate: 0.0005, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000, bid: 90000, ask: 90009, bidAskAt: now - 1_000, takerFeeRate: 0.0004, takerFeeAt: now - 1_000, assetClass: 'crypto' },
        { exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingRate: 0.0002, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000, bid: 90000, ask: 90018, bidAskAt: now - 1_000, takerFeeRate: 0.00055, takerFeeAt: now - 1_000, takerFeeSource: 'bybit-standard', assetClass: 'crypto' },
        { exchange: 'binance', symbol: 'SMALLUSDT', base: 'SMALL', quoteCurrency: 'USDT', fundingRate: 0.001, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000, fundingAt: now - 1_000, bid: 1, ask: 1.0002, bidAskAt: now - 1_000, takerFeeRate: 0.0004, takerFeeAt: now - 1_000, assetClass: 'crypto' },
      ],
    }),
    externalFundingFallback: false,
    log: () => {},
  });
  t.after(() => feed.close());
  await new Promise(r => setTimeout(r, 30));

  let failStatsUnsupported = false;
  const dir = makeTempDir('tp-vs-screen-');
  const h = createHarness();
  bindAccounts(h.ex);
  const tokens = createReadTokens({ dir, log: () => {} });
  const routes = registerModuleHttp([varScreenerHttp(() => ({
    view: opts => feed.view(opts),
    setWatch: syms => feed.setWatch(syms),
    fundingStats: q => {
      if (failStatsUnsupported) throw new ObserverUnsupportedError('旧版 market');
      return feed.fundingStats(q.window, { venue: q.venue, sufficientOnly: q.sufficientOnly });
    },
    fundingHistory: (sym, venue, hours) => feed.fundingHistory(sym, venue, hours),
    listingDetail: base => feed.listingDetail(base),
  }))]);
  const server = createExecutorServer({ executor: h.ex, accessToken: 'vs-tok', session: 'vs-sess', readTokens: tokens, moduleHttp: routes, log: () => {} });
  const { base } = await listenServer(server);
  t.after(async () => { await closeServer(server); h.dispose(); removeTempDir(dir); });
  const { token } = tokens.generate({ name: 'pub', scopes: ['public'] });
  const get = (path: string) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } });

  // 1) 单标详查保留全名、全部外所并附带三档原始 quotes；传 -PERP 别名与组合 venue 过滤同样正确生效
  const detailRes = await get('/api/var-screener?symbol=BTC');
  assert.equal(detailRes.status, 200);
  const detailBody = await detailRes.json() as { items: { symbol: string; name: string; externalFunding: { venue: string }[]; quotes: { base: { bid: string } | null; size1k: { bid: string } | null } | null }[] };
  assert.equal(detailBody.items.length, 1);
  assert.equal(detailBody.items[0]!.symbol, 'BTC');
  assert.equal(detailBody.items[0]!.name, 'Bitcoin');
  assert.equal(detailBody.items[0]!.externalFunding.length, 2, '单标详查保留全部外所');
  assert.ok(detailBody.items[0]!.quotes?.size1k?.bid, '单标详查附带三档原始报价');

  const aliasRes = await get('/api/var-screener?symbol=BTC-PERP&venue=binance');
  assert.equal(aliasRes.status, 200);
  const aliasBody = await aliasRes.json() as { items: { symbol: string; externalFunding: { venue: string }[]; quotes: { size1k: { bid: string } | null } | null }[] };
  assert.equal(aliasBody.items.length, 1);
  assert.ok(aliasBody.items[0]!.quotes?.size1k?.bid, 'BTC-PERP 归一化后仍能取到执行面三档原始报价');
  assert.deepEqual(aliasBody.items[0]!.externalFunding.map(e => e.venue), ['binance'], 'symbol 与 venue 组合筛选按预期生效');

  // 2) compact=1&venue=bybit 保留全部 3 标的（全市场百分位不丢）但仅留 bybit 外所
  const venueRes = await get('/api/var-screener?compact=1&venue=bybit');
  assert.equal(venueRes.status, 200);
  const venueBody = await venueRes.json() as { items: { symbol: string; externalFunding: { venue: string }[] }[] };
  assert.equal(venueBody.items.length, 3);
  assert.deepEqual(venueBody.items.find(i => i.symbol === 'BTC')!.externalFunding.map(e => e.venue), ['bybit']);
  assert.deepEqual(venueBody.items.find(i => i.symbol === 'SMALL')!.externalFunding, []);

  // 3) /api/var-screener/screen：全量筛选排序 + 分页 + limit=0 摘要
  const screenRes = await get('/api/var-screener/screen?sort=paybackAsc&limit=2&includeVenues=1');
  assert.equal(screenRes.status, 200);
  const screen = await screenRes.json() as {
    fundingStatsAvailable: boolean;
    summary: { totalItems: number; matchedCount: number; matchedExternalCount: number; fastestPayback: { symbol: string } | null };
    pagination: { returned: number; total: number; hasMore: boolean };
    rows: { symbol: string; score: number | null; focusPayback: { hours: number | null } | null; externalFunding?: unknown[] }[];
  };
  assert.equal(screen.fundingStatsAvailable, true);
  assert.equal(screen.summary.totalItems, 3);
  assert.equal(screen.summary.matchedExternalCount, 2);
  assert.equal(screen.pagination.returned, 2);
  assert.equal(screen.pagination.hasMore, true);
  assert.equal(screen.rows[0]!.symbol, 'SMALL', 'SMALL 费差大且点差低，回本最快排第一');
  assert.ok(screen.rows[0]!.focusPayback?.hours && screen.rows[0]!.focusPayback.hours > 0);
  assert.ok(Array.isArray(screen.rows[0]!.externalFunding));

  // limit=0 摘要体积极小且不含 rows
  const overviewRes = await get('/api/var-screener/screen?limit=0&onlyOpen=1&hideStale=0');
  assert.equal(overviewRes.status, 200);
  const overviewText = await overviewRes.text();
  assert.ok(Buffer.byteLength(overviewText) < 4096);
  assert.equal((JSON.parse(overviewText) as { rows: unknown[] }).rows.length, 0);

  // /funding-stats 新增 symbol/grade/limit 裁切
  const statsRes = await get('/api/var-screener/funding-stats?window=24h&symbol=BTC&limit=1');
  assert.equal(statsRes.status, 200);
  const statsBody = await statsRes.json() as { pairs: { symbol: string }[]; totalPairs: number; hasMore: boolean };
  assert.equal(statsBody.pairs.length, 1);
  assert.equal(statsBody.pairs[0]!.symbol, 'BTC');
  assert.equal(statsBody.totalPairs, 2);
  assert.equal(statsBody.hasMore, true);

  // 旧版 market 不支持 fundingStats 时 /screen 优雅降级返回 200
  failStatsUnsupported = true;
  const degraded = await get('/api/var-screener/screen?limit=5');
  assert.equal(degraded.status, 200);
  assert.equal((await degraded.json() as { fundingStatsAvailable: boolean }).fundingStatsAvailable, false);
});

test('/screen 等待历史恢复后再取主视图，成功返回完整桶数，失败显示实际降级状态', async () => {
  const dir = makeTempDir('tp-var-screen-warmup-');
  const now = bucketFloor(T0);
  try {
    const writer = openVarFundingStore({ dir, now: () => now });
    try {
      writer.record([{
        symbol: 'BTC', venue: 'binance', varAnn: 0.1, extAnn: 0.2,
        varSpreadBaseBps: 1, varSpread1kBps: 2, varSpread100kBps: 3, extSpreadBps: 1, extTakerFeeBps: 5,
      }], now);
    } finally { writer.close(); }
    for (const fail of [false, true]) {
      const feed = createVarScreenerFeed({
        dir, now: () => now, log: () => {},
        fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('BTC-PERP')] })),
        connect: url => new FakeSocket(url), externalFundingFallback: false,
      });
      try {
        const route = varScreenerHttp(() => ({
          view: opts => feed.view(opts),
          setWatch: symbols => feed.setWatch(symbols),
          fundingStats: query => feed.fundingStats(query.window),
        })).routes.find(r => r.path === '/api/var-screener/screen')!;
        const pending = route.handle({
          url: new URL('http://local/api/var-screener/screen'), method: 'GET', params: [],
          access: 'read-token', signal: new AbortController().signal, readJson: async () => null, guardReply() {},
        });
        const before = feed.view({ touch: false }).fundingHistory!;
        assert.equal(before.bucketCount, 0);
        assert.equal(before.persisted, true);
        if (fail) {
          const ext = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
          try { ext.exec('DROP TABLE pair_funding_samples'); } finally { ext.close(); }
        }
        const reply = await pending;
        assert.ok('body' in reply && reply.status === 200);
        const screen = reply.body as VarScreenerScreenView;
        assert.equal(screen.fundingStatsAvailable, true);
        assert.deepEqual(screen.fundingHistory, feed.view({ touch: false }).fundingHistory);
        assert.equal(screen.fundingHistory?.persisted, !fail);
        if (fail) assert.match(screen.fundingHistory?.error ?? '', /恢复失败.*降级/);
        else assert.equal(screen.fundingHistory?.bucketCount, 1);
      } finally { feed.close(); }
    }
  } finally { removeTempDir(dir); }
});

test('VarScreenerHistory 缓存边界与 Quickselect：精确窗口滑出、时钟回拨、record 失效及多分布中位数等价', () => {
  const hist = new VarScreenerHistory();
  const base = T0;
  // 覆盖全相等、升序、降序、交错及含 null 值的奇偶中位数
  const samples = [
    { oi: 100, b: 5, k1: 10, k100: 50 },
    { oi: 300, b: 5, k1: 20, k100: null },
    { oi: 200, b: 5, k1: 30, k100: 10 },
    { oi: 500, b: 5, k1: 40, k100: 40 },
    { oi: 400, b: 5, k1: 50, k100: 20 },
    { oi: 600, b: 5, k1: 60, k100: 30 },
  ];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    hist.record([{
      ticker: 'EDGE-PERP',
      symbol: 'EDGE',
      name: 'Edge',
      contractType: 'perpetual',
      category: 'crypto',
      markPrice: 100,
      volume24hUsd: 1_000,
      longOiUsd: s.oi / 2,
      shortOiUsd: s.oi / 2,
      totalOiUsd: s.oi,
      fundingAnnualized: 0.05,
      fundingIntervalS: 3600,
      spreadBaseBps: s.b,
      spread1kBps: s.k1,
      spread100kBps: s.k100,
      quoteUpdatedAt: base + i * HISTORY_STEP_MS,
    }], base + i * HISTORY_STEP_MS);
  }

  // 全量 6 点（偶数）：oi=[100,200,300,400,500,600] -> 350；k100 5 个有效点 [10,20,30,40,50] -> 30
  const sAll = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS);
  assert.equal(sAll.samples, 6);
  assert.equal(sAll.oiMedian24h, 350);
  assert.equal(sAll.spreadBaseMedian24h, 5);
  assert.equal(sAll.spread1kMedian24h, 35);
  assert.equal(sAll.spread100kMedian24h, 30);

  // 外部修改返回值不得污染内部缓存
  sAll.samples = 999;
  sAll.oiMedian24h = -1;
  const sCached = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS);
  assert.equal(sCached.samples, 6);
  assert.equal(sCached.oiMedian24h, 350);

  // 精确滑出第 0 点：cutoff = base + 1 > times[0]（base）立即失效并重算为剩余 5 点
  const sDrop1 = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS + 1);
  assert.equal(sDrop1.samples, 5);
  assert.equal(sDrop1.oiMedian24h, 400);
  assert.equal(sDrop1.spread1kMedian24h, 40);
  assert.equal(sDrop1.spread100kMedian24h, 25); // [10, 20, 30, 40] -> 25

  // 仍在同一有效区间内（cutoff = base + 30_000 <= times[1]）命中缓存且语义一致
  const sSameWindow = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS + 30_000);
  assert.deepEqual(sSameWindow, sDrop1);

  // 时钟回拨回 base + HISTORY_WINDOW_MS：必须立即失效并恢复第 0 点
  const sRollback = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS);
  assert.equal(sRollback.samples, 6);
  assert.equal(sRollback.oiMedian24h, 350);

  // 全部滑出窗口后再时钟回拨，必须恢复有效样本
  const sEmpty = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS + 10 * HISTORY_STEP_MS);
  assert.equal(sEmpty.samples, 0);
  assert.equal(sEmpty.oiMedian24h, null);
  const sRecovered = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS + 5 * HISTORY_STEP_MS);
  assert.equal(sRecovered.samples, 1);
  assert.equal(sRecovered.oiMedian24h, 600);

  // 新 record 立即失效缓存
  hist.record([{
    ticker: 'EDGE-PERP',
    symbol: 'EDGE',
    name: 'Edge',
    contractType: 'perpetual',
    category: 'crypto',
    markPrice: 100,
    volume24hUsd: 1_000,
    longOiUsd: 350,
    shortOiUsd: 350,
    totalOiUsd: 700,
    fundingAnnualized: 0.05,
    fundingIntervalS: 3600,
    spreadBaseBps: 5,
    spread1kBps: 70,
    spread100kBps: 60,
    quoteUpdatedAt: base + 6 * HISTORY_STEP_MS,
  }], base + 6 * HISTORY_STEP_MS);
  const sAfterRecord = hist.statsOf('EDGE-PERP', base + HISTORY_WINDOW_MS);
  assert.equal(sAfterRecord.samples, 7);
  assert.equal(sAfterRecord.oiMedian24h, 400);
});

test('SQLite 异步过期清理让出事件循环，分批回写 WAL，关闭中止，重启续清不丢同桶或时间边界', async t => {
  const dir = makeTempDir('tp-var-prune-');
  const first = bucketFloor(T0);
  const second = first + FUNDING_HISTORY_STEP_MS;
  const last = second + 4 * FUNDING_HISTORY_STEP_MS;
  const keepFrom = last - FUNDING_HISTORY_RETENTION_MS;
  const weekStart = last - 7 * 24 * 3_600_000;
  const sample = {
    symbol: 'BTC', venue: 'binance', varAnn: 0.1, extAnn: 0.2,
    varSpreadBaseBps: 1, varSpread1kBps: 2, varSpread100kBps: 3, extSpreadBps: 1, extTakerFeeBps: 5,
  };
  const writer = openVarFundingStore({ dir });
  try {
    writer.record([sample], first - 6 * 24 * 3_600_000);
  } finally { writer.close(); }
  const db = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
  let active: ReturnType<typeof openVarFundingStore> | undefined;
  try {
    const add = db.prepare(`
      INSERT INTO pair_funding_samples(symbol, venue, bucket_at, var_ann, ext_ann, diff_ann)
      VALUES (?, 'binance', ?, 0.1, 0.2, 0.1)
    `);
    const old = first - FUNDING_HISTORY_RETENTION_MS - FUNDING_HISTORY_STEP_MS;
    // 25 对同一过期桶，另外保留 8 天边界、7 天边界和一个将在下次清理过期的点。
    db.exec('BEGIN');
    for (let i = 0; i < 25; i++) add.run('OLD' + i, old);
    for (const at of [second - FUNDING_HISTORY_RETENTION_MS, keepFrom, weekStart]) add.run('BTC', at);
    db.exec('COMMIT');
    const count = db.prepare('SELECT COUNT(*) AS n FROM pair_funding_samples WHERE bucket_at < ?');
    const expired = () => Number(count.get(keepFrom)!.n);
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const open = (now: number) => openVarFundingStore({ dir, now: () => now, asyncHydrate: true, hydrateChunkRows: 4 });
    // wal_autocheckpoint 是连接私有设置。只捕获采集连接，随后直接查 SQLite 生效值。
    const exec = t.mock.method(DatabaseSync.prototype, 'exec');
    active = open(first);
    const collector = exec.mock.calls[0]!.this;
    exec.mock.restore();
    assert.ok(collector instanceof DatabaseSync);
    const checkpointPages = () => Number(collector.prepare('PRAGMA wal_autocheckpoint').get()!.wal_autocheckpoint);
    assert.equal(checkpointPages(), 0, '预热中首个写入暂缓自动检查点');
    assert.equal(active.record([sample], first), 1);
    assert.equal(expired(), 26, '首写不在原调用栈清理积压数据');
    await active.stats('7d', first);
    assert.equal(expired(), 26, '等待中的统计先于积压清理返回');
    assert.equal(checkpointPages(), 1000, '首次删除前恢复自动检查点，避免 WAL 积压到下一桶提交');
    await tick();
    const left = expired();
    assert.ok(left > 0 && left < 26, '后台分批清理，允许定时任务在批次间执行');
    assert.equal(checkpointPages(), 1000, '分批清理期间检查点持续生效');
    active.close();
    await tick();
    assert.equal(expired(), left, '关闭后停止删除');

    active = open(second);
    assert.equal(active.record([sample], first), 0, '重启不覆写清理期间已提交的桶');
    assert.equal(active.record([sample], second), 1);
    assert.equal(active.record([sample], last), 1, '清理尚在排队时推进一小时，采用最新截止时间');
    assert.equal(active.record([sample], last), 0);
    const stats = await active.stats('7d', last);
    for (let i = 0; i < 30 && expired() > 0; i++) await tick();
    assert.equal(expired(), 0);
    assert.equal(db.prepare('SELECT MIN(bucket_at) AS earliest FROM pair_funding_samples').get()!.earliest, keepFrom);
    const detail = active.history('BTC', 'binance', 168, last);
    assert.deepEqual(detail.points.map(p => p.at), [weekStart, first - 6 * 24 * 3_600_000, first, second, last]);
    assert.deepEqual(stats.pairs.map(p => [p.symbol, p.samples]), [['BTC', detail.points.length]]);
    assert.equal(active.meta().bucketCount, detail.points.length);
  } finally {
    active?.close();
    db.close();
    removeTempDir(dir);
  }
});

test('SQLite 历史资金费库异步分批恢复：统计与跨桶写入让出事件循环、L214 去重、预热、故障降级与关闭', async t => {
  const dir = makeTempDir('var-funding-async-hydrate-');
  const openedStores: ReturnType<typeof openVarFundingStore>[] = [];
  t.after(() => {
    for (const s of openedStores) s.close();
    removeTempDir(dir);
  });
  const base = bucketFloor(T0);
  let now = base;
  const writer = openVarFundingStore({ dir, now: () => now, log: () => {} });
  openedStores.push(writer);
  for (let i = 0; i < 20; i++) {
    now = base + i * FUNDING_HISTORY_STEP_MS;
    assert.equal(writer.record([
      {
        symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.25,
        varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.5, extTakerFeeBps: 5,
      },
      {
        symbol: 'BTC', venue: 'bybit', varAnn: 0.02, extAnn: 0.22,
        varSpreadBaseBps: 2, varSpread1kBps: 3, varSpread100kBps: 10, extSpreadBps: 1.0, extTakerFeeBps: 5,
      },
    ], now), 2);
  }
  const lastBucket = now;
  writer.close();

  // 1) 异步分批恢复：构造期立即可用且不阻塞；L214 在首批前已生效；恢复期间 history() 直查 SQLite；多 tick 后完整加载并预热 24h。
  let nowCalls = 0;
  const asyncStore = openVarFundingStore({
    dir,
    now: () => { nowCalls++; return now; },
    log: () => {},
    asyncHydrate: true,
    hydrateChunkRows: 7,
  });
  openedStores.push(asyncStore);
  assert.equal(nowCalls, 1, '构造期仅查一次当前时间计算 7 天窗口下界');
  assert.equal(asyncStore.meta().persisted, true);
  assert.equal(asyncStore.meta().oldestAt, base);
  assert.equal(asyncStore.meta().latestAt, lastBucket);
  assert.equal(asyncStore.meta().bucketCount, 0, '异步恢复不在构造期同步扫描全表');
  assert.equal(asyncStore.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: 0, extAnn: -0.9,
    varSpreadBaseBps: 1, varSpread1kBps: 1, varSpread100kBps: 1, extSpreadBps: 1, extTakerFeeBps: 1,
  }], lastBucket), 0, 'L214 水位在异步恢复完成前即禁止覆写重启前最后桶');

  // 恢复未完成前 history() 仍可直接从 SQLite 读出完整点差/费率明细，不影响后台续跑
  const midHist = asyncStore.history('ALT1', 'binance', 24, now);
  assert.equal(midHist.persisted, true);
  assert.equal(midHist.points.length, 20);
  assert.equal(midHist.points[0]!.varSpread1kBps, 6);
  assert.equal(midHist.stats?.grade, 'high');

  const waitFor = async (cond: () => boolean, label: string, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() >= deadline) assert.fail(`等待超时：${label}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  // 让事件循环完成全部 6 批（40 行 / 7 行每批）与 24h 预热
  await waitFor(() => asyncStore.meta().bucketCount === 20 && nowCalls >= 2, '异步恢复与 24h 预热完成');
  assert.equal(asyncStore.meta().pairCount, 2);
  assert.equal(asyncStore.meta().bucketCount, 20);
  assert.equal(nowCalls, 2, '异步恢复完成后应自动触发一次 24h 统计预热');
  const hydratedStats = await asyncStore.stats('24h', now);
  assert.equal(hydratedStats.pairs.length, 2);
  assert.equal(hydratedStats.pairs[0]!.samples, 20);
  assert.equal(hydratedStats.pairs[0]!.grade, 'high');
  assert.strictEqual(asyncStore.stats('24h', now), hydratedStats, '命中 24h 预热缓存返回同一只读视图');
  asyncStore.close();

  // 2) 统计和跨桶写入在首批前、各批之间交错，任何入口都不能同步补齐索引或提前返回截断统计。
  const busy = openVarFundingStore({ dir, now: () => now, log: () => {}, asyncHydrate: true, hydrateChunkRows: 7 });
  openedStores.push(busy);
  let resolved = false;
  const waiting = Promise.resolve(busy.stats('24h')).then(result => { resolved = true; return result; });
  assert.equal(busy.meta().bucketCount, 0, '统计请求不触发同步恢复');
  const nextBucket = lastBucket + FUNDING_HISTORY_STEP_MS;
  now = nextBucket;
  const alt = {
    symbol: 'ALT1', venue: 'binance', varAnn: -0.10, extAnn: 0.26,
    varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.5, extTakerFeeBps: 5,
  };
  assert.equal(busy.record([alt, alt], nextBucket), 1);
  assert.equal(busy.record([{ ...alt, symbol: ' alt1 ', venue: 'BINANCE', extAnn: 0.99 }], nextBucket), 0);
  assert.equal(busy.meta().bucketCount, 0, '写入新桶也不触发历史扫描');
  assert.equal(busy.meta().latestAt, nextBucket);
  const during = busy.history('ALT1', 'binance', 24, now);
  assert.equal(during.points.length, 21);
  assert.equal(during.points.at(-1)?.extAnn, 0.26, '恢复完成前由 SQLite 直接读到已提交且未被覆写的新桶');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(resolved, false, '统计应让出给其它定时任务');
  assert.ok(busy.meta().bucketCount > 0 && busy.meta().bucketCount < 20);

  // 3) 同时检验固定统计时刻、等待期间跨桶取最新值、不同查询条件和时间回拨。
  const nextBucket2 = nextBucket + FUNDING_HISTORY_STEP_MS;
  const fixed = busy.stats('3d', nextBucket, { venue: 'bybit' });
  now = nextBucket2;
  assert.equal(busy.record([{
    symbol: 'BTC', venue: 'bybit', varAnn: 0.02, extAnn: 0.22,
    varSpreadBaseBps: 2, varSpread1kBps: 3, varSpread100kBps: 10, extSpreadBps: 1.0, extTakerFeeBps: 5,
  }], nextBucket2), 1);
  assert.equal(busy.record([{ ...alt, symbol: 'NEW' }], nextBucket), 0, '不允许回拨到先前的运行桶');
  assert.ok(busy.meta().bucketCount < 20);
  const loaded = await waiting;
  const fixedResult = await fixed;
  assert.equal(fixedResult.generatedAt, nextBucket, '固定窗口不能冒用等待期间更新的桶时间');
  assert.deepEqual(fixedResult.pairs.map(p => [p.symbol, p.samples]), [['BTC', 20]]);
  assert.equal(loaded.generatedAt, nextBucket2);
  assert.equal(loaded.pairs.length, 2);
  for (const pair of loaded.pairs) {
    const history = busy.history(pair.symbol, pair.venue, 24, now);
    assert.equal(pair.samples, 21);
    assert.equal(pair.samples, history.points.length);
    assert.equal(pair.meanDiff, history.stats?.meanDiff);
  }
  assert.equal(busy.meta().bucketCount, 22);
  assert.strictEqual(busy.stats('24h', now), loaded, '完成恢复后保持同步读取和聚合缓存命中');
  busy.close();

  // 4) 重启后行数恰好整除 hydrateChunkRows（42 行 = 6 × 7），边界无漏重。
  let exactNowCalls = 0;
  const exactMultiple = openVarFundingStore({
    dir,
    now: () => { exactNowCalls++; return now; },
    log: () => {},
    asyncHydrate: true,
    hydrateChunkRows: 7,
  });
  openedStores.push(exactMultiple);
  await waitFor(() => exactMultiple.meta().bucketCount === 22 && exactNowCalls >= 2, '整除批次恢复与预热完成');
  assert.equal(exactMultiple.meta().pairCount, 2);
  assert.equal(exactMultiple.meta().bucketCount, 22);
  assert.deepEqual((await exactMultiple.stats('24h', now)).pairs, loaded.pairs);
  exactMultiple.close();

  // 采集器的实际统计入口也等待预热，期间主表和按标的明细仍可立即读取。
  const restoringFeed = createVarScreenerFeed({
    dir, now: () => now, log: () => {},
    fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('BTC-PERP')] })),
    connect: url => new FakeSocket(url),
    externalFundingFallback: false,
  });
  try {
    const pending = restoringFeed.fundingStats('24h', { venue: 'binance', sufficientOnly: true });
    assert.equal(restoringFeed.view({ touch: false }).fundingHistory?.bucketCount, 0);
    const detail = restoringFeed.fundingHistory('ALT1', 'binance', 24);
    assert.equal(detail.points.length, 21);
    assert.deepEqual((await pending).pairs, loaded.pairs.filter(p => p.venue === 'binance'));
  } finally {
    restoringFeed.close();
  }

  // 5) 全库数据均早于 7 天窗口：不启动无效恢复，oldestAt/latestAt 为 null，但 L214 水位仍拦截旧桶。
  const farFuture = nextBucket2 + 8 * 24 * 60 * 60_000;
  let oldNowCalls = 0;
  const expiredOnly = openVarFundingStore({
    dir,
    now: () => { oldNowCalls++; return farFuture; },
    log: () => {},
    asyncHydrate: true,
    hydrateChunkRows: 7,
  });
  openedStores.push(expiredOnly);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(oldNowCalls, 1, '全库超 7 天不启动分批恢复与预热');
  assert.equal(expiredOnly.meta().persisted, true);
  assert.equal(expiredOnly.meta().pairCount, 0);
  assert.equal(expiredOnly.meta().bucketCount, 0);
  assert.equal(expiredOnly.meta().oldestAt, null);
  assert.equal(expiredOnly.meta().latestAt, null);
  assert.equal(expiredOnly.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: 0, extAnn: 0.1,
    varSpreadBaseBps: 1, varSpread1kBps: 1, varSpread100kBps: 1, extSpreadBps: 1, extTakerFeeBps: 1,
  }], nextBucket2), 0, '全库超 7 天时 L214 仍须拦截旧桶');
  expiredOnly.close();

  // 6) 提前 close() 不应触发定时回调异常或资源泄漏。
  const quickClose = openVarFundingStore({ dir, now: () => now, log: () => {}, asyncHydrate: true, hydrateChunkRows: 7 });
  openedStores.push(quickClose);
  const stopped = Promise.resolve(quickClose.stats('24h', now));
  quickClose.close();
  await assert.rejects(stopped, /已关闭/);

  // 7) 7 天窗口边界存在非有限行被跳过时，恢复完成后 oldestAt/latestAt 仍收口到实际有效桶。
  const badRowBucket = base - FUNDING_HISTORY_STEP_MS;
  const badInsertDb = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
  try {
    badInsertDb.prepare(`
      INSERT INTO pair_funding_samples (symbol, venue, bucket_at, var_ann, ext_ann, diff_ann)
      VALUES ('AAA', 'binance', ?, 9e999, 0.1, 0.1)
    `).run(badRowBucket);
  } finally {
    badInsertDb.close();
  }
  let skipNowCalls = 0;
  const skippedBoundary = openVarFundingStore({
    dir,
    now: () => { skipNowCalls++; return now; },
    log: () => {},
    asyncHydrate: true,
    hydrateChunkRows: 7,
  });
  openedStores.push(skippedBoundary);
  await waitFor(() => skipNowCalls >= 2, '含非有限边界行库恢复完成');
  assert.equal(skippedBoundary.meta().oldestAt, base, '跳过边界非有限行后 oldestAt 应回正为首个有效桶');
  assert.equal(skippedBoundary.meta().latestAt, nextBucket2);
  assert.equal(skippedBoundary.history('AAA', 'binance', 24, now).points.length, 0, '明细与汇总一并跳过损坏的非有限值');
  skippedBoundary.close();

  // 8) 异步恢复中途（首批已写入内存前缀后）库损坏：无论由后续批次还是并发 history() 触发，须清空半截前缀并降级为干净内存模式，绝不产出截断统计。
  const midBroken = openVarFundingStore({ dir, now: () => now, log: () => {}, asyncHydrate: true, hydrateChunkRows: 5 });
  const midHistBroken = openVarFundingStore({ dir, now: () => now, log: () => {}, asyncHydrate: true, hydrateChunkRows: 5 });
  const midWrite = openVarFundingStore({ dir, now: () => now, log: () => {}, asyncHydrate: true, hydrateChunkRows: 5 });
  openedStores.push(midBroken, midHistBroken, midWrite);
  // 紧跟构造后排入同档宏任务，确保首批已落地且仍有后续批次未执行
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(
    midBroken.meta().bucketCount > 0 && midBroken.meta().bucketCount < 22,
    `预期 midBroken 已恢复部分前缀而非空或全量，实际 bucketCount=${midBroken.meta().bucketCount}`,
  );
  assert.ok(
    midHistBroken.meta().bucketCount > 0 && midHistBroken.meta().bucketCount < 22,
    `预期 midHistBroken 已恢复部分前缀而非空或全量，实际 bucketCount=${midHistBroken.meta().bucketCount}`,
  );
  const afterDropBucket = nextBucket2 + FUNDING_HISTORY_STEP_MS;
  const pendingWriteStats = midWrite.stats('24h', afterDropBucket);
  assert.equal(midWrite.record([alt], afterDropBucket), 1);
  const extDb = new DatabaseSync(join(dir, FUNDING_HISTORY_FILE));
  try { extDb.exec('DROP TABLE pair_funding_samples'); } finally { extDb.close(); }
  // 路径 A：并发 history() 先撞到损坏库，须立即清空半截内存前缀并返回空明细
  const brokenHist = midHistBroken.history('ALT1', 'binance', 24, now);
  assert.equal(brokenHist.persisted, false);
  assert.equal(brokenHist.points.length, 0);
  assert.equal(midHistBroken.meta().pairCount, 0, 'history() 中途降级须清空半截标的');
  assert.equal(midHistBroken.meta().bucketCount, 0, 'history() 中途降级须清空半截桶');
  assert.equal(midHistBroken.meta().oldestAt, null);
  assert.equal(midHistBroken.meta().latestAt, null);
  midHistBroken.close();
  // 同桶新增另一对触发写故障时，既不能带入旧历史前缀，也不能丢掉恢复期间已写入的新桶和完整字段。
  assert.equal(midWrite.record([{ ...alt, symbol: 'NEW' }], afterDropBucket), 1);
  assert.equal(midWrite.record([alt], afterDropBucket), 0);
  const degraded = await pendingWriteStats;
  assert.equal(degraded.persisted, false);
  assert.match(degraded.error ?? '', /写入失败/);
  assert.deepEqual(degraded.pairs.map(p => [p.symbol, p.samples]), [['ALT1', 1], ['NEW', 1]]);
  assert.equal(midWrite.meta().bucketCount, 1);
  assert.equal(midWrite.meta().oldestAt, afterDropBucket);
  for (const p of degraded.pairs) {
    const history = midWrite.history(p.symbol, p.venue, 24, afterDropBucket);
    assert.equal(history.points.length, p.samples);
    assert.equal(history.points[0]?.extSpreadBps, alt.extSpreadBps);
  }
  midWrite.close();
  // 路径 B：后续异步批次撞到损坏库，同样清空半截前缀
  await waitFor(() => !midBroken.meta().persisted, '后续异步批次触发降级');
  assert.equal(midBroken.meta().persisted, false);
  assert.match(midBroken.meta().error ?? '', /降级为内存/);
  assert.equal(midBroken.meta().pairCount, 0, '中途恢复失败须清空已加载的半截标的');
  assert.equal(midBroken.meta().bucketCount, 0, '中途恢复失败须清空已加载的半截桶');
  assert.equal(midBroken.meta().oldestAt, null);
  assert.equal(midBroken.meta().latestAt, null);
  assert.equal((await midBroken.stats('24h', now)).pairs.length, 0);
  assert.equal(midBroken.history('ALT1', 'binance', 24, now).points.length, 0);
  // 降级后写入新桶仍可正常记录，且不包含被截断的旧前缀
  assert.equal(midBroken.record([{
    symbol: 'ALT1', venue: 'binance', varAnn: -0.05, extAnn: 0.20,
    varSpreadBaseBps: 5, varSpread1kBps: 6, varSpread100kBps: 20, extSpreadBps: 1.5, extTakerFeeBps: 5,
  }], afterDropBucket), 1);
  assert.equal(midBroken.meta().pairCount, 1);
  assert.equal(midBroken.meta().bucketCount, 1);
  assert.equal(midBroken.meta().oldestAt, afterDropBucket);
  assert.equal(midBroken.meta().latestAt, afterDropBucket);
  midBroken.close();
});

test('Var 筛选时效与轮询回归：REST 断流 quoteStale 按 currentNow、WS 单标的 TTL 与 directory 缓存失效、外所扣耗时与 Bybit respTime（#77 §六 P1-3/4/5）', async t => {
  // 1) P1-3 & P1-4：REST 断流超 QUOTE_STALE_MS 后 snapshot.fetchedAt 冻结，quoteStale 仍按 currentNow 变 true；
  //    同时哨兵 BTC 持续保活 WS，停推或重复 timestamp 的 MCD 超过 LIVE_PRICE_STALE_MS 自动降级 pending，
  //    confirmedCount 清零，且 directory() 缓存自动在过期下一毫秒失效。
  const h = createHarness([
    makeListing('MCD-PERP', { name: "McDonald's Corporation", mark: '100', updatedAt: new Date(T0 - 5_000).toISOString() }),
    makeListing('BTC-PERP', { name: 'Bitcoin', mark: '60000', updatedAt: new Date(T0 - 5_000).toISOString() }),
    makeListing('FUT-PERP', { name: 'Future Skew', mark: '10', updatedAt: new Date(T0 + 30_000).toISOString() }),
  ]);
  t.after(() => { h.feed.close(); mock.timers.reset(); });
  await settle();

  // 未来超前 30s 的 quoteUpdatedAt 虽在 parseVarStats 60s 内但超过 +5s 偏移上限，view() 须标 quoteStale=true
  let v = h.feed.view();
  assert.equal(v.items.find(x => x.symbol === 'MCD')!.quoteStale, false);
  assert.equal(v.items.find(x => x.symbol === 'FUT')!.quoteStale, true, '超前 >5s 的 quoteUpdatedAt 须判 quoteStale');

  const priceSock = h.sockets.find(s => s.url === VAR_WS_PRICES_URL)!;
  priceSock.emit('open');
  await settle();
  h.feed.setWatch(['MCD']);
  await settle();

  const mcdTs = new Date(Date.now()).toISOString();
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: 'instrument_price:P-RWA/EQY-MCD-USDC',
      pricing: { price: '101', underlying_price: '100', timestamp: mcdTs },
    }),
  });
  // 建立 directory 缓存并确认当前为 live
  const dirFresh = h.feed.directory()!;
  assert.equal(dirFresh.rows.find(r => r.listing.symbol === 'MCD')!.livePrice.state, 'live');
  assert.equal(h.feed.view({ touch: false }).pricesWs.confirmedCount, 1);

  // 中断 REST 并仅由哨兵 BTC 每 10 秒保活 WS；第 30s 重发同 timestamp 的 MCD 帧（去重不得续命）
  h.state.status = 500;
  for (let step = 1; step <= 7; step++) {
    await advance(10_000);
    // 续期 viewer 防止 120s 空闲休眠
    h.feed.view({ touch: true });
    priceSock.emit('message', {
      data: JSON.stringify({
        channel: 'instrument_price:P-BTC-USDC-3600',
        pricing: { price: String(60000 + step), underlying_price: '60000', timestamp: new Date(Date.now()).toISOString() },
      }),
    });
    if (step === 3) {
      priceSock.emit('message', {
        data: JSON.stringify({
          channel: 'instrument_price:P-RWA/EQY-MCD-USDC',
          pricing: { price: '101', underlying_price: '100', timestamp: mcdTs },
        }),
      });
    }
  }
  // 现已过去 70s > LIVE_PRICE_STALE_MS (60s)，且没有任何 directoryRevision 变化针对 MCD 过期
  const afterStaleWs = h.feed.view({ touch: false });
  const mcdAfter = afterStaleWs.items.find(x => x.symbol === 'MCD')!;
  assert.equal(mcdAfter.livePrice.state, 'pending', '单标的超 60s 无新推送须降级 pending');
  assert.equal(mcdAfter.livePrice.markPrice, null);
  assert.equal(mcdAfter.livePrice.driftBps, null);
  assert.equal(afterStaleWs.pricesWs.confirmedCount, 0, 'confirmedCount 不计过期 WS 标的');
  const dirAfter = h.feed.directory()!;
  assert.equal(dirAfter.rows.find(r => r.listing.symbol === 'MCD')!.livePrice.state, 'pending', 'directory() 缓存须在 livePrice 到期时自动失效');
  assert.equal(dirAfter.rows.find(r => r.listing.symbol === 'MCD')!.livePrice.markPrice, null);

  // 继续推进至超过 QUOTE_STALE_MS（10 分钟），REST 仍 500（snapshot.fetchedAt 冻结在 T0）
  await advance(QUOTE_STALE_MS);
  const afterRestOutage = h.feed.view({ touch: false });
  assert.equal(afterRestOutage.rest.stale, true);
  assert.equal(afterRestOutage.items.find(x => x.symbol === 'MCD')!.quoteStale, true, 'REST 断流超 10 分钟后 quoteStale 须按 currentNow 变 true');
  h.feed.close();
  mock.timers.reset();

  // 2) P1-5：外所兜底扣耗时且周期 < 60s（慢所拖 9s 时 Bybit 仍在 45s 处刷新不断档），Bybit 保留 respTime 且 snapshot 拒超前时间
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  assert.ok(EXTERNAL_POLL_MS < EXTERNAL_BOOK_STALE_MS, '兜底轮询周期须严格短于 60s 盘口 TTL');
  let bybitPollTimes: number[] = [];
  let bybitRespOffsetMs = 0;
  let slowBinance = true;
  let customClock: number | null = null;
  const nowFn = () => customClock ?? Date.now();
  const extFeed = createVarScreenerFeed({
    now: nowFn,
    fetchImpl: async () => new Response(JSON.stringify({ listings: [makeListing('ETH-PERP', { name: 'Ethereum', updatedAt: new Date(nowFn()).toISOString() })] }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFetchImpl: async (url: string) => {
      if (url === BYBIT_LINEAR_TICKERS_URL) {
        const tReq = nowFn();
        bybitPollTimes.push(tReq);
        return new Response(JSON.stringify({
          retCode: 0,
          time: tReq - bybitRespOffsetMs,
          result: { list: [{ symbol: 'ETHUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(tReq + 3_600_000), bid1Price: '2000', ask1Price: '2000.6' }] },
        }), { status: 200 });
      }
      if (url === BINANCE_PREMIUM_INDEX_URL && slowBinance) {
        await new Promise(resolve => setTimeout(resolve, 9_000));
        return new Response('err', { status: 500 });
      }
      return new Response('err', { status: 500 });
    },
    log: () => {},
  });
  t.after(() => extFeed.close());
  await settle();
  extFeed.view({ touch: true });
  await settle();
  // 第 1 轮在 T0 发起，Binance 耗时 9s 在 T0 + 9s 结束，下轮应扣除 9s 在 T0 + EXTERNAL_POLL_MS (45s) 发起
  await advance(9_000);
  assert.equal(bybitPollTimes.length, 1);
  // 推进至 T0 + 44s：Bybit 点差仍新鲜，尚未到第 2 轮
  await advance(EXTERNAL_POLL_MS - 10_000);
  assert.equal(extFeed.view({ touch: true }).items[0]!.externalFunding.find(e => e.venue === 'bybit')?.spreadBps, 3);
  assert.equal(bybitPollTimes.length, 1);
  // 再推进 1s 到 T0 + 45s：第 2 轮准时触发（即使上轮慢所拖了 9s），点差连续不断档
  await advance(1_000);
  assert.equal(bybitPollTimes.length, 2, '下轮轮询须扣除本轮耗时在 EXTERNAL_POLL_MS 处准时触发');
  assert.equal(bybitPollTimes[1]! - bybitPollTimes[0]!, EXTERNAL_POLL_MS);
  assert.equal(extFeed.view({ touch: true }).items[0]!.externalFunding.find(e => e.venue === 'bybit')?.spreadBps, 3);

  // 验证 Bybit 保留较旧 respTime（40s 前），25s 后总年龄 65s > 60s 即剥离点差（不被 okAt 续命）
  slowBinance = false;
  await advance(10_000); // 等上轮收尾
  bybitRespOffsetMs = 40_000;
  await advance(EXTERNAL_POLL_MS);
  const bybitStatus = extFeed.view({ touch: false }).externalFunding.venues.find(v => v.id === 'bybit')!;
  assert.equal(bybitStatus.updatedAt, bybitPollTimes.at(-1)! - 40_000, 'Bybit updatedAt 须保留 respTime 而非请求完成时刻');
  // 回拨时钟使 updatedAt 超前 currentNow > 5s：snapshot 须拒收未来时间戳
  customClock = bybitStatus.updatedAt! - 6_000;
  const skewedView = extFeed.view({ touch: false });
  assert.equal(skewedView.externalFunding.venues.find(v => v.id === 'bybit')!.ok, false, '超前 >5s 的兜底缓存须被拒收');
  assert.equal(skewedView.items[0]!.externalFunding.find(e => e.venue === 'bybit'), undefined);
});

test('var-screener：下架且不再关注的标的在下次目录同步时清理 priceEntries，避免陈旧 WS 状态滞留（P3-2）', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  let listings = [
    makeListing('ETH-PERP', { name: 'Ethereum', updatedAt: new Date(Date.now()).toISOString() }),
    makeListing('DELIST-PERP', { name: 'Delist', updatedAt: new Date(Date.now()).toISOString() }),
  ];
  const sockets: FakeSocket[] = [];
  const feed = createVarScreenerFeed({
    fetchImpl: async () => new Response(JSON.stringify({ listings }), { status: 200 }),
    connect: url => { const s = new FakeSocket(url); sockets.push(s); return s; },
    externalFetchImpl: async () => new Response('err', { status: 500 }),
    log: () => {},
  });
  t.after(() => feed.close());
  await settle();
  feed.view({ touch: true });
  await settle();
  const priceSock = sockets.find(s => s.url === VAR_WS_PRICES_URL);
  assert.ok(priceSock);
  priceSock.emit('open');
  const delistItem = feed.view({ touch: true }).items.find(i => i.ticker === 'DELIST-PERP');
  assert.ok(delistItem);
  const delistSpec = instrumentCandidates(delistItem.symbol, delistItem.category, delistItem.contractType)[0]!;
  priceSock.emit('message', {
    data: JSON.stringify({
      channel: `instrument_price:${instrumentKeyOf(delistSpec)}`,
      pricing: { price: '12.34', underlying_price: '12.30', timestamp: new Date(Date.now()).toISOString() },
    }),
  });
  assert.equal(feed.view({ touch: true }).items.find(i => i.ticker === 'DELIST-PERP')?.livePrice.markPrice, 12.34);

  // 下架 DELIST-PERP，推进到下轮目录刷新，再重新上架 DELIST-PERP（无新 WS 推价时不应带回旧的 12.34）
  listings = [makeListing('ETH-PERP', { name: 'Ethereum', updatedAt: new Date(Date.now() + STATS_POLL_MS).toISOString() })];
  await advance(STATS_POLL_MS);
  assert.equal(feed.view({ touch: true }).items.some(i => i.ticker === 'DELIST-PERP'), false);

  listings = [
    makeListing('ETH-PERP', { name: 'Ethereum', updatedAt: new Date(Date.now() + STATS_POLL_MS).toISOString() }),
    makeListing('DELIST-PERP', { name: 'Delist', updatedAt: new Date(Date.now() + STATS_POLL_MS).toISOString() }),
  ];
  await advance(STATS_POLL_MS);
  const relisted = feed.view({ touch: true }).items.find(i => i.ticker === 'DELIST-PERP');
  assert.ok(relisted);
  assert.equal(relisted.livePrice.markPrice, null, '下架后清理过 priceEntries，重新上架前不得带回历史旧实时价');
});

test('var-screener 连续未变更 GET 不递增 directoryRevision、不重扫外所行情并稳定命中 204', async t => {
  let clock = T0;
  let extVer = 1;
  let extQuotesCalls = 0;
  const listings = [
    makeListing('BTC-PERP', { name: 'Bitcoin', updatedAt: new Date(clock).toISOString() }),
    makeListing('ETH-PERP', { name: 'Ethereum', updatedAt: new Date(clock).toISOString() }),
  ];
  let extRate = 0.0004;
  const feed = createVarScreenerFeed({
    now: () => clock,
    fetchImpl: async () => new Response(JSON.stringify({ listings }), { status: 200 }),
    connect: url => new FakeSocket(url),
    externalFundingFallback: false,
    externalFunding: () => ({
      running: () => true,
      version: () => extVer,
      quotes: () => {
        extQuotesCalls++;
        return [
          {
            exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
            fundingRate: extRate, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 1_000,
            bid: 60_000, ask: 60_010, bidAskAt: clock - 1_000, mark: 60_005, markAt: clock - 1_000,
          },
        ];
      },
    }),
    log: () => {},
  });
  t.after(() => feed.close());
  await settle();

  const cache = new ReadViewCache();
  const v1 = feed.view({ touch: true });
  const dir1 = feed.directory();
  const callsAfterFirst = extQuotesCalls;
  const r1 = readViewReply(cache, 'var-full', '1', v1);
  assert.equal(r1.status, 200);
  const fullVer = r1.headers[READ_VERSION]!;
  const s1 = buildVarScreenerScreenView(v1, null, DEFAULT_VAR_SCREENER_FILTERS);
  const sr1 = readViewReply(cache, 'var-screen', '1', s1);
  assert.equal(sr1.status, 200);
  const screenVer = sr1.headers[READ_VERSION]!;

  // 连续 10 次未变更 touch GET（间隔 2s）：不递增 directoryRevision、不重扫外所行情、稳定命中 204
  for (let i = 0; i < 10; i++) {
    clock += 2_000;
    const vi = feed.view({ touch: true });
    assert.equal(vi, v1, '未变更 GET 必须复用不可变 VarScreenerView');
    assert.equal(feed.directory(), dir1, '未变更 GET 不得递增 directoryRevision 重建目录');
    assert.equal(readViewReply(cache, 'var-full', fullVer, vi).status, 204);
    const si = buildVarScreenerScreenView(vi, null, DEFAULT_VAR_SCREENER_FILTERS);
    assert.equal(si, s1, '同参数 /screen 必须命中 WeakMap 不可变视图缓存');
    assert.equal(readViewReply(cache, 'var-screen', screenVer, si).status, 204);
  }
  assert.equal(extQuotesCalls, callsAfterFirst, '外所 quotesVersion 未变时不得重扫全量报价');

  // 外所行情版本推进后立即失效并反映新费率
  extRate = 0.0015;
  extVer++;
  const vNext = feed.view({ touch: true });
  assert.notEqual(vNext, v1);
  assert.equal(extQuotesCalls, callsAfterFirst + 1);
  assert.equal(readViewReply(cache, 'var-full', fullVer, vNext).status, 200);
});

test('#90 P1-8：pollStats() catch 分支网络错误与非法 JSON 均递增 viewRevision，立即可见 rest.error 不被缓存/204 遮蔽', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
  let mode: 'ok' | 'network' | 'bad_json' = 'ok';
  const feed = createVarScreenerFeed({
    fetchImpl: async () => {
      if (mode === 'network') throw new Error('ECONNRESET simulated');
      if (mode === 'bad_json') return new Response('{not-valid-json', { status: 200 });
      return new Response(JSON.stringify({ listings: [makeListing('BTC-PERP', { name: 'Bitcoin', updatedAt: new Date(Date.now()).toISOString() })] }), { status: 200 });
    },
    connect: url => new FakeSocket(url),
    externalFundingFallback: false,
    log: () => {},
  });
  t.after(() => { feed.close(); mock.timers.reset(); });
  await settle();

  const cache = new ReadViewCache();
  const v1 = feed.view({ touch: true });
  assert.equal(v1.rest.error, null);
  const r1 = readViewReply(cache, 'var-p18', '1', v1);
  assert.equal(r1.status, 200);
  const ver1 = r1.headers[READ_VERSION]!;

  // 1) pollStats() 抛出网络错误进入 catch 分支 -> viewRevision 递增，立即可见 rest.error 且不回 204
  mode = 'network';
  await advance(STATS_POLL_MS + 1);
  const v2 = feed.view({ touch: true });
  assert.notEqual(v2, v1, 'catch 分支更新 restError 后必须失效 cachedView');
  assert.equal(v2.rest.error, 'Var 公开统计接口暂不可用，稍后自动重试');
  const r2 = readViewReply(cache, 'var-p18', ver1, v2);
  assert.equal(r2.status, 200);
  const ver2 = r2.headers[READ_VERSION]!;

  // 2) pollStats() 返回非法 JSON 进入 ExchangeResponseError catch 分支 -> 再次递增 viewRevision 并反映新文案
  mode = 'bad_json';
  await advance(STATS_POLL_MS + 1);
  const v3 = feed.view({ touch: true });
  assert.notEqual(v3, v2);
  assert.equal(v3.rest.error, 'Var 统计响应不是有效的 JSON');
  assert.equal(readViewReply(cache, 'var-p18', ver2, v3).status, 200);
});
