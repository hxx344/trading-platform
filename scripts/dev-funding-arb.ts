// 跨所资金费套利监控页（#/funding-arb）零外网离线替身预览：仅绑定 127.0.0.1。
//   pnpm build:web; node scripts/dev-funding-arb.ts [--port 4745]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import { fundingArbHttp } from '../src/funding-arb/http.ts';
import type { FundingArbRawPerpetualQuote } from '../src/funding-arb/snapshot.ts';
import { legIdentity } from '../src/funding-arb/tracking.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor } from '../src/funding-arb/types.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import type { FundingHistoryPairRequest, PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4745' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-funding-arb-'));
const execStore = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store: execStore, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
for (const binding of SIM_BINDINGS) executor.registerAccount(binding);

const now = Date.now();
const latestBucket = fundingArbBucketFloor(now);

// 预置 48 小时 15 分钟历史桶：CAP 高稳定（Binance +82% vs Variational +11% / Lighter -5% / Bybit +15%）、BTC 低费差、FLIP 方向反转
const seedStore = openFundingArbStore({ dir, now: () => now, asyncHydrate: false, log: () => {} });
for (let i = 192; i >= 1; i--) {
  const bucketAt = latestBucket - i * FUNDING_ARB_STEP_MS;
  const wave = Math.sin(i / 8) * 0.015;
  // FLIP 历史大多为正差（Binance +50% vs Bybit +5%），最近反转成负差
  const flipBn = i > 6 ? 0.50 + wave : -0.18;
  const flipBy = i > 6 ? 0.05 : 0.25;
  seedStore.recordBuckets([
    { assetKey: 'crypto:CAP', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: 0.82 + wave, rate: (0.82 + wave) / 1095, intervalH: 8, spreadBps: 3.2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    { assetKey: 'crypto:CAP', venue: 'bybit', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'bybit', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: 0.15 + wave * 0.4, rate: (0.15 + wave * 0.4) / 1095, intervalH: 8, spreadBps: 4.5, spread1kBps: null, spread100kBps: null, takerFeeBps: 5.5 },
    { assetKey: 'crypto:CAP', venue: 'lighter', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'lighter', contractSymbol: 'CAP', quoteCurrency: 'USDC', scaled: false }), annRate: -0.05 + wave * 0.3, rate: (-0.05 + wave * 0.3) / 8760, intervalH: 1, spreadBps: 5.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 2 },
    { assetKey: 'crypto:CAP', venue: 'variational', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'variational', contractSymbol: 'CAP', quoteCurrency: 'USDC', scaled: false }), annRate: 0.11 + wave * 0.3, rate: (0.11 + wave * 0.3) / 8760, intervalH: 1, spreadBps: 4.0, spread1kBps: 5.2, spread100kBps: 14.0, takerFeeBps: 0 },
    { assetKey: 'crypto:BTC', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'binance', contractSymbol: 'BTCUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: 0.1095 + wave * 0.2, rate: 0.0001, intervalH: 8, spreadBps: 0.3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    { assetKey: 'crypto:BTC', venue: 'okx', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'okx', contractSymbol: 'BTC-USDT-SWAP', quoteCurrency: 'USDT', scaled: false }), annRate: 0.085 + wave * 0.2, rate: 0.000078, intervalH: 8, spreadBps: 0.4, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    { assetKey: 'crypto:FLIP', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:FLIP', venue: 'binance', contractSymbol: 'FLIPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: flipBn, rate: flipBn / 1095, intervalH: 8, spreadBps: 4.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
    { assetKey: 'crypto:FLIP', venue: 'bybit', identity: legIdentity({ assetKey: 'crypto:FLIP', venue: 'bybit', contractSymbol: 'FLIPUSDT', quoteCurrency: 'USDT', scaled: false }), annRate: flipBy, rate: flipBy / 1095, intervalH: 8, spreadBps: 4.2, spread1kBps: null, spread100kBps: null, takerFeeBps: 5.5 },
  ], bucketAt);
}
// 预置两条自选：CAP（多 Bybit / 空 Binance，将触发 Lighter/Variational 更优腿推荐）与 FLIP（多 Bybit / 空 Binance，已方向反转）
seedStore.saveWatchlist({
  assetKey: 'crypto:CAP',
  longVenue: 'bybit',
  shortVenue: 'binance',
  note: 'CAP 稳定资金费主仓（巡检更优腿）',
  alertEnabled: true,
  minGapAnnPct: 25,
  openSpreadTargetBps: 10,
  closeSpreadTargetBps: -5,
}, now - 3_600_000);
seedStore.saveWatchlist({
  assetKey: 'crypto:FLIP',
  longVenue: 'bybit',
  shortVenue: 'binance',
  note: '费率反转观察样本',
  alertEnabled: true,
  minGapAnnPct: 15,
}, now - 7_200_000);
seedStore.close();

function makeLiveQuotes(ts: number): FundingArbRawPerpetualQuote[] {
  const next8h = ts + 2 * 3_600_000;
  const next1h = ts + 28 * 60_000;
  return [
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.82 / 1095, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 0.4125, ask: 0.4127, mark: 0.4126, bidAskAt: ts - 1_000, markAt: ts - 1_000 },
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.15 / 1095, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 0.4119, ask: 0.4121, mark: 0.4120, bidAskAt: ts - 1_000, markAt: ts - 1_000, takerFeeRate: 0.00055, takerFeeAt: ts - 2_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'lighter', symbol: 'CAP', base: 'CAP', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: -0.05 / 8760, fundingIntervalHours: 1, nextFundingAt: next1h, fundingAt: ts - 3_000, bid: 0.4118, ask: 0.4120, mark: 0.4119, bidAskAt: ts - 1_500, markAt: ts - 1_500, takerFeeRate: 0.0002, takerFeeAt: ts - 2_000, takerFeeSource: 'lighter-standard' },
    { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.32 / 1095, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 3_000, bid: 0.4122, ask: 0.4124, mark: 0.4123, bidAskAt: ts - 1_200, markAt: ts - 1_200, takerFeeRate: 0.0005, takerFeeAt: ts - 2_000, takerFeeSource: 'okx-standard' },
    { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 95_000, ask: 95_002, mark: 95_001, bidAskAt: ts - 1_000, markAt: ts - 1_000 },
    { exchange: 'okx', symbol: 'BTC-USDT-SWAP', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.000078, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 94_998, ask: 95_001, mark: 94_999.5, bidAskAt: ts - 1_000, markAt: ts - 1_000, takerFeeRate: 0.0005, takerFeeAt: ts - 2_000, takerFeeSource: 'okx-standard' },
    { exchange: 'binance', symbol: 'FLIPUSDT', base: 'FLIP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: -0.18 / 1095, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 1.240, ask: 1.241, mark: 1.2405, bidAskAt: ts - 1_000, markAt: ts - 1_000 },
    { exchange: 'bybit', symbol: 'FLIPUSDT', base: 'FLIP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.25 / 1095, fundingIntervalHours: 8, nextFundingAt: next8h, fundingAt: ts - 2_000, bid: 1.241, ask: 1.242, mark: 1.2415, bidAskAt: ts - 1_000, markAt: ts - 1_000, takerFeeRate: 0.00055, takerFeeAt: ts - 2_000, takerFeeSource: 'bybit-standard' },
    { exchange: 'rh-lighter', symbol: 'AAPL', base: 'EQUITY:AAPL', quoteCurrency: 'USDG', assetClass: 'equity', fundingRate: 0.22 / 8760, fundingIntervalHours: 1, nextFundingAt: next1h, fundingAt: ts - 2_000, bid: 229.8, ask: 230.2, mark: 230.0, bidAskAt: ts - 1_000, markAt: ts - 1_000, takerFeeRate: 0.0002, takerFeeAt: ts - 2_000, takerFeeSource: 'rh-lighter-standard' },
  ];
}

function makeVarDirectory(ts: number): { fetchedAt: number; rows: VarListingDetail[] } {
  return {
    fetchedAt: ts - 2_000,
    rows: [
      {
        listing: {
          ticker: 'CAP',
          symbol: 'CAP',
          name: 'Cap Protocol',
          category: 'crypto',
          contractType: 'perpetual',
          markPrice: 0.4120,
          volume24hUsd: 18_500_000,
          longOiUsd: 2_400_000,
          shortOiUsd: 2_100_000,
          totalOiUsd: 4_500_000,
          fundingAnnualized: 0.11,
          fundingIntervalS: 3600,
          spreadBaseBps: 4.0,
          spread1kBps: 5.2,
          spread100kBps: 14.0,
          quoteUpdatedAt: ts - 2_000,
        },
        marketStatus: 'open',
        fetchedAt: ts - 2_000,
        livePrice: { state: 'live', markPrice: 0.4120, indexPrice: 0.4121, at: ts - 2_000, receivedAt: ts - 1_500, driftBps: 2.4 },
        quotes: {
          updatedAt: ts - 2_000,
          base: { bid: '0.4119', ask: '0.4121', spreadBps: 4.0 },
          size1k: { bid: '0.41185', ask: '0.41206', spreadBps: 5.2 },
          size100k: { bid: '0.41165', ask: '0.41223', spreadBps: 14.0 },
        },
      },
      {
        listing: {
          ticker: 'AAPL',
          symbol: 'AAPL',
          name: 'Apple Inc.',
          category: 'equity',
          contractType: 'perpetual',
          markPrice: 230.0,
          volume24hUsd: 8_200_000,
          longOiUsd: 1_200_000,
          shortOiUsd: 1_100_000,
          totalOiUsd: 2_300_000,
          fundingAnnualized: -0.06,
          fundingIntervalS: 3600,
          spreadBaseBps: 8.0,
          spread1kBps: 9.5,
          spread100kBps: 22.0,
          quoteUpdatedAt: ts - 2_000,
        },
        marketStatus: 'closed',
        fetchedAt: ts - 2_000,
        livePrice: { state: 'idle', markPrice: 230.0, indexPrice: 230.0, at: ts - 2_000, receivedAt: ts - 2_000, driftBps: 0 },
        quotes: {
          updatedAt: ts - 2_000,
          base: { bid: '229.9', ask: '230.1', spreadBps: 8.0 },
          size1k: { bid: '229.88', ask: '230.10', spreadBps: 9.5 },
          size100k: { bid: '229.75', ask: '230.25', spreadBps: 22.0 },
        },
      },
    ],
  };
}

function settledRecords(exchange: string, symbol: string, range: { from: number; to: number }) {
  const hours = exchange === 'lighter' || exchange === 'rh-lighter' ? 1 : 8;
  const step = hours * 3_600_000;
  // CAP 的结算均值与实时费差分开，FLIP 最近一轮结算才出现反转。
  const ann = symbol.startsWith('BTC') ? (exchange === 'binance' ? 0.10 : 0.08)
    : exchange === 'binance' ? 0.60 : exchange === 'bybit' ? 0.20 : exchange === 'lighter' ? -0.10 : 0.30;
  const records: { time: number; rate: number }[] = [];
  for (let time = Math.ceil(range.from / step) * step; time <= range.to; time += step) {
    const flipped = symbol.startsWith('FLIP') && time > now - step;
    const value = flipped ? (exchange === 'binance' ? -0.18 : 0.25) : ann;
    records.push({ time, rate: value * hours / 8760 });
  }
  return records;
}

const perpReader: FundingArbPerpetualReader = {
  running: () => true,
  liveQuotes: () => makeLiveQuotes(Date.now()),
  async fundingHistory(input) {
    const { pairs } = input as { pairs: FundingHistoryPairRequest[] };
    const fetchedAt = Date.now();
    const coverage = { from: fetchedAt - 8 * 86_400_000, to: fetchedAt };
    const legs: Record<string, PerpetualFundingLeg> = {};
    for (const key of new Set(pairs.flatMap(pair => [pair.longKey, pair.shortKey]))) {
      const [exchange, symbol] = key.split(':');
      legs[key] = {
        key, exchange, symbol, identity: key, status: 'ready', fetchedAt, coverage,
        records: settledRecords(exchange, symbol, coverage), error: '',
      };
    }
    return { schemaVersion: 1, generatedAt: fetchedAt, legs };
  },
  async legFunding(exchange, symbol, range) {
    return settledRecords(exchange, symbol, range);
  },
  // 两腿 24h 量与持仓量的离线替身：按合约名给出确定的读数，FLIP 成交量很小，用来展示金额占比提示。
  async marketMetrics(input) {
    const { pairs } = input as { pairs: { longKey: string; shortKey: string }[] };
    const at = Date.now();
    const legs: Record<string, unknown> = {};
    for (const key of new Set(pairs.flatMap(pair => [pair.longKey, pair.shortKey]))) {
      const [exchange, symbol] = key.split(':') as [string, string];
      const seed = [...key].reduce((n, c) => n * 31 + c.charCodeAt(0) >>> 0, 7) % 900 + 100;
      const volume = symbol.startsWith('FLIP') ? 40_000 : seed * 100_000;
      const metric = (value: number) => ({ value, currency: 'USDT', observedAt: at, source: 'offline', error: '' });
      legs[key] = {
        key, exchange, symbol, identity: key, status: 'ready', fetchedAt: at,
        volume24h: metric(volume), openInterest: metric(volume / 3),
      };
    }
    return { schemaVersion: 1, generatedAt: at, legs } as never;
  },
};

const feed = createFundingArbFeed({
  dir,
  asyncHydrate: false,
  perpetual: () => perpReader,
  varDirectory: () => makeVarDirectory(Date.now()),
  enableExternalFallback: false,
  alertRobotName: '离线预览飞书机器人',
  alertNotify: () => true,
  alertSendTest: async () => {},
  log: line => process.stderr.write(`[funding-arb] ${line}\n`),
});

await feed.sampleOnce();

const running = await runExecutor({
  executor,
  store: execStore,
  dir,
  port,
  app,
  startedMessage: `跨所资金费套利离线预览已启动（127.0.0.1:${port}）`,
  ...demoHttp(executor, {
    modules: [fundingArbHttp({
      fundingIssues: feed.fundingIssues,
      retryFunding: feed.retryFunding,
      state: (q, opts) => feed.stateView(q, opts),
      detail: (key, opts) => feed.detailView(key, opts),
      refresh: signal => feed.refreshNow(signal),
      saveWatchlist: input => feed.saveWatchlist(input),
      deleteWatchlist: id => feed.deleteWatchlist(id),
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
    })],
    flags: { fundingArb: true, nativeSpread: true },
  }),
  log: line => process.stderr.write(`${line}\n`),
});

// 登录链接文件在服务就绪后才写入，稍等片刻再读。
let accessUrl = '';
for (let i = 0; i < 100 && !accessUrl; i++) {
  try { accessUrl = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(accessUrl ? `离线预览已启动：\n${accessUrl}#/funding-arb\n` : '未能读到登录链接\n');

const stop = async () => {
  feed.close();
  await running.shutdown('signal', 'preview stop');
  execStore.close();
  rmSync(dir, { recursive: true, force: true });
};
process.once('SIGINT', () => { void stop().then(() => process.exit(0)); });
process.once('SIGTERM', () => { void stop().then(() => process.exit(0)); });
