// DEX 价差页（docs/varlighter.md、docs/dexspread.md）的本地预览：替身 Var 公开行情、Lighter RH 与 Lighter 主网的行情流（一档与 order_book 盘口）、
// Entropy（Hyperliquid io）的目录与行情流（bbo、activeAssetCtx、l2Book），临时数据目录里预先写入 4 天的分钟样本，并按回测结果补几笔模拟成交，
// 页面上的走势、统计、模拟盘都有内容。不联网，退出时删除临时目录。
//   pnpm build:web; node scripts/dev-varlighter.ts [--port 4733]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { addressOf } from '../src/aster/eip712.ts';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { dexHttp, dexTradeRequestReader } from '../src/dex/http.ts';
import { tradeRequestStatusHttp } from '../src/trade-request-http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { startDex } from '../src/dex/main.ts';
import { createDexClient } from '../src/dex/ipc.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { DEFAULT_LEAD_WATCHER_PARAMS, LEAD_GRID_STEP_MS, type PersistLeadEvent, type PersistLeadGrid } from '../src/varlighter/lead.ts';
import { LEAD_DB_FILE, openLeadStore } from '../src/varlighter/lead-store.ts';
import { TICK_DB_FILE, TICK_SEQ, openTickStore } from '../src/varlighter/tick-store.ts';
import { ENTROPY_COST_SYNC_KEY, accountHashOf } from '../src/varlighter/entropy-cost.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { KNOWN_KINDS, REVIEW_KINDS, pairKey, regimeOf, varHourly, type Leg, type LiveVenue, type Sample } from '../src/varlighter/model.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP } from '../src/varlighter/scalp.ts';
import {
  DEFAULT_MAKER_LIMITS,
  DEFAULT_MAKER_PAIR,
  DEFAULT_MAKER_PAPER,
  MAKER_CONFIG_KEY,
  MAKER_RUNTIME_KEY,
  type MakerOrderRecord,
  type MakerTradeRecord,
} from '../src/varlighter/maker-types.ts';
import { SCALP_LIVE_CONFIG_KEY, SCALP_LIVE_HISTORY_KEY, SCALP_LIVE_SUMMARY_KEY, type ScalpClosedTrade } from '../src/varlighter/scalp-live.ts';
import { addLinkSample, createLinkBucket, floorMinute, type ScalpLinkBucket, type ScalpLinkMetric, type StoredScalpOrder } from '../src/varlighter/scalp-telemetry.ts';
import type { StoredScalpTrade } from '../src/varlighter/scalp-profit.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { SETTINGS_KEY } from '../src/varlighter/engine.ts';
import type { OrderBenchProbeView, OrderBenchRunView, Settings } from '../src/varlighter/views.ts';
import { ORDER_BENCH_HISTORY_KEY, summarizeBenchProbes } from '../src/varlighter/order-bench.ts';
import { LiveKeysError, accountHashOf as liveAccountHashOf, parseLiveKeys, type LiveKeys, type LiveKeysStore } from '../src/varlighter/livekeys.ts';
import { cloidOf, type VenueTrader } from '../src/varlighter/orders.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_KEY, LIVE_SETTINGS_KEY, LIVE_SKIP_STATS_KEY, type LiveLeg, type LiveOrderTelemetry, type LivePosition } from '../src/varlighter/live.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4733' }, 'with-positions': { type: 'boolean', default: false } } });
const port = Number(values.port);
const withPositions = Boolean(values['with-positions']);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

/** 替身标的：价格、Var 相对基准价的基差常态（基点）、波动、夜盘偏移；各行情流场所的市场编号与相对基准价的偏移（基点）。
 * OPENAI 两边规格不同，SPCX 待确认；主网只有加密货币与 NVDA；Entropy 只有美股。 */
const MARKETS = [
  { symbol: 'AAPL', name: 'Apple', price: 228, basis: 4, noise: 3, overnight: 12, venues: { rh: { id: 1, offset: 0 }, entropy: { id: 0, offset: 1.5 }, xyz: { id: 0, offset: 0.4 } } },
  { symbol: 'TSLA', name: 'Tesla', price: 345, basis: -6, noise: 6, overnight: -10, venues: { rh: { id: 2, offset: 0 }, entropy: { id: 1, offset: -2 } } },
  { symbol: 'NVDA', name: 'NVIDIA', price: 182, basis: 2, noise: 4, overnight: 8, venues: { rh: { id: 3, offset: 0 }, lighter: { id: 110, offset: -3 }, entropy: { id: 2, offset: 2 }, xyz: { id: 1, offset: -1.8 } } },
  { symbol: 'GOLD', name: 'Gold (非 growth 10×演示)', price: 2_650, basis: 4, noise: 5, overnight: 0, venues: { entropy: { id: 4, offset: 0 }, xyz: { id: 2, offset: 1 } } },
  { symbol: 'SNDK', name: 'Sandisk', price: 61, basis: 8, noise: 7, overnight: 15, venues: { rh: { id: 8, offset: 1.0 }, lighter: { id: 111, offset: 0.5 }, entropy: { id: 3, offset: 0 } } },
  { symbol: 'BTC', name: 'Bitcoin', price: 98_500, basis: 1.5, noise: 2, overnight: 0, venues: { rh: { id: 4, offset: 0 }, lighter: { id: 1, offset: 0.8 } } },
  { symbol: 'ETH', name: 'Ethereum', price: 3_650, basis: -2, noise: 3, overnight: 0, venues: { rh: { id: 5, offset: 0 }, lighter: { id: 0, offset: -1 } } },
  { symbol: 'SOL', name: 'Solana', price: 182, basis: 3, noise: 4, overnight: 0, venues: { lighter: { id: 2, offset: 0 } } },
  { symbol: 'SPCX', name: 'SPACX', price: 31, basis: 25, noise: 15, overnight: 0, venues: { rh: { id: 6, offset: 0 } } },
  { symbol: 'OPENAI', name: 'OpenAI', price: 50, basis: 0, noise: 0, overnight: 0, venues: { rh: { id: 7, offset: 0 } } },
] as const;
type Market = (typeof MARKETS)[number];
type VenueItem = { id: number; offset: number };
const venueItem = (market: Market, venue: LiveVenue) => (market.venues as Partial<Record<LiveVenue, VenueItem>>)[venue];
const onVenue = (venue: LiveVenue) => MARKETS.flatMap(market => { const item = venueItem(market, venue); return item ? [{ market, ...item }] : []; });
const bySymbol = new Map<string, Market>(MARKETS.map(market => [market.symbol, market]));
const kindOf = (symbol: string) => KNOWN_KINDS[symbol] ?? REVIEW_KINDS[symbol] ?? 'other';
/** 默认开着的四个组合（var|rh、var|lighter、var|entropy、lighter|entropy），外加一个手动配对 rh:ETH|lighter:ETH。 */
const PAIRS: [Leg, Leg][] = [];
for (const market of MARKETS) {
  const has = (venue: LiveVenue) => !!venueItem(market, venue);
  if (market.symbol !== 'OPENAI' && market.symbol !== 'GOLD') for (const venue of ['rh', 'lighter', 'entropy'] as const) if (has(venue)) PAIRS.push([{ venue: 'var', symbol: market.symbol }, { venue, symbol: market.symbol }]);
  if (has('lighter') && has('entropy')) PAIRS.push([{ venue: 'lighter', symbol: market.symbol }, { venue: 'entropy', symbol: market.symbol }]);
  if (has('xyz') && has('entropy')) PAIRS.push([{ venue: 'xyz', symbol: market.symbol }, { venue: 'entropy', symbol: market.symbol }]);
}
PAIRS.push([{ venue: 'rh', symbol: 'ETH' }, { venue: 'lighter', symbol: 'ETH' }]);

// 均值回归的基差（OU 过程，每分钟一步，半衰期约 8 分钟），夜盘与周末抬高。Var 一个价，各行情流场所在基准价上偏一点并缓慢摆动。
let seed = 7;
const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
const gauss = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
const state = new Map<string, { deviation: number; price: number; at: number; basis: number }>(MARKETS.map(market => [market.symbol, { deviation: 0, price: market.price, at: 0, basis: market.basis }]));
/** 推进到 t（同一时刻只推一次），返回基准价与 Var 基差。 */
function step(market: Market, t: number): { price: number; basis: number } {
  const value = state.get(market.symbol)!;
  if (t > value.at) {
    value.at = t;
    value.deviation = value.deviation * 0.92 + gauss() * market.noise * 0.4 + (random() < 0.004 ? (random() < 0.5 ? -1 : 1) * market.noise * 4 : 0);
    value.price *= 1 + gauss() * 0.0004;
    const regime = regimeOf(kindOf(market.symbol), t);
    value.basis = market.basis + (regime === 'overnight' || regime === 'weekend' ? market.overnight : regime === 'ext' ? market.overnight / 2 : 0) + value.deviation;
  }
  return { price: value.price, basis: value.basis };
}
const half = (price: number, bps: number) => price * bps / 20_000;
/** 领先测速预览脉冲：每 2.5 秒产生一个 ±7 bps 跃变，且按各场所预设滞后返回，方便直观验收毫秒延迟与互相关。 */
const leadPulseBps = (t: number) => {
  const bucket = Math.floor(t / 2_500);
  const sign = bucket % 2 === 0 ? 1 : -1;
  return sign * 7;
};
/** 行情流场所的中间价：基准价加偏移，再加几个基点的慢摆动（各场所相位不同）与测速周期脉冲。 */
const liveMid = (market: Market, venue: LiveVenue, price: number, t: number) => {
  const item = venueItem(market, venue)!, phase = { rh: 0, lighter: 2.1, entropy: 4.2, xyz: 4.9 }[venue];
  const lagMs = { lighter: 220, entropy: 140, xyz: 145, rh: 420 }[venue];
  const pulse = leadPulseBps(t - lagMs), mod = ((t % 7_200_000) + 7_200_000) % 7_200_000;
  const xyzWave = venue === 'xyz' && mod < 300_000 ? (Math.floor(t / 7_200_000) % 2 === 0 ? 1 : -1) * 28 : 0;
  return price * (1 + (item.offset + pulse + xyzWave + 4 * Math.sin(t / 420_000 + phase + item.id)) / 10_000);
};
const leadTopOf = (market: Market, leadShiftMs = 0) => {
  const t = Date.now();
  const base = step(market, Math.floor(t / 60_000) * 60_000).price;
  const mid = base * (1 + leadPulseBps(t + leadShiftMs) / 10_000);
  const spread = half(mid, crypto(market) ? 0.8 : 2);
  return { bid: mid - spread, ask: mid + spread, mid };
};
const binanceTopOf = (market: Market) => leadTopOf(market, 0);
const crypto = (market: Market) => kindOf(market.symbol) === 'crypto';
const VAR_FUNDING_ANNUAL = (market: Market) => crypto(market) ? 0.1095 : 0.05;

type LegFields = Record<string, number | null>;
function varFields(market: Market, t: number): LegFields {
  const { price, basis } = step(market, t), mid = price * (1 + basis / 10_000);
  const h = half(mid, crypto(market) ? 2 : 5), h1k = h + half(mid, 1), h100k = h + half(mid, 6);
  return { At: t, Mark: mid, Index: null, Funding: varHourly(VAR_FUNDING_ANNUAL(market)), Bid0: mid - h, Ask0: mid + h, Bid1k: mid - h1k, Ask1k: mid + h1k, Bid100k: mid - h100k, Ask100k: mid + h100k,
    BidRx: null, AskRx: null, RxAt: null, BidTk: null, AskTk: null, TkAt: null, TkQty: null, TkReceivedAt: null };
}
const liveFields = (market: Market, venue: LiveVenue, t: number): LegFields => {
  const mid = liveMid(market, venue, step(market, t).price, t);
  const spreadScale = 1 + 0.55 * (0.5 + 0.5 * Math.sin(t / 10_800_000 + (venue === 'xyz' ? 1.1 : 0.3)));
  const h = half(mid, (crypto(market) ? 1 : 3) * spreadScale);
  // 随时间模拟盘口冲击峰值与资金费率正负反转，使自适应阈值/倾斜/切片缩量可观
  const impactWave = 1.2 + 2.4 * Math.max(0, Math.sin(t / 7_200_000 + (market.symbol === 'NVDA' ? 0.5 : 1.7)));
  const fundingBase = crypto(market) ? 0.0000125 : 0.000018;
  const venueTilt = venue === 'xyz'
    ? Math.sin(t / 14_400_000) * 0.000045
    : venue === 'entropy'
      ? -Math.cos(t / 18_000_000) * 0.000025
      : 0;
  return {
    At: t, Mark: mid, Index: mid, Funding: fundingBase + venueTilt,
    Bid0: mid - h, Ask0: mid + h,
    Bid1k: mid - h * impactWave, Ask1k: mid + h * impactWave,
    Bid100k: mid - h * (impactWave + 2.2), Ask100k: mid + h * (impactWave + 2.2),
    BidRx: mid - h, AskRx: mid + h, RxAt: t, BidTk: null, AskTk: null, TkAt: null, TkQty: null, TkReceivedAt: null,
  };
};
const legFields = (leg: Leg, t: number) => { const market = bySymbol.get(leg.symbol)!; return leg.venue === 'var' ? varFields(market, t) : liveFields(market, leg.venue, t); };
function sampleOf([a, b]: [Leg, Leg], t: number): Sample {
  const prefixed = (side: 'a' | 'b', fields: LegFields) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [`${side}${key}`, value]));
  const receivedAt = a.venue === 'var' || b.venue === 'var' ? t + 20_000 : t;
  return { symbol: pairKey(a, b, 1), t, receivedAt, decisionAt: receivedAt, captureKind: 'decision', regime: regimeOf(kindOf(a.symbol), t), ratio: 1, ...prefixed('a', legFields(a, t)), ...prefixed('b', legFields(b, t)) } as Sample;
}

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-varlighter-'));
const now = Date.now();

// 预先写入 4 天样本；启用 Var↔RH 的 AAPL、BTC，Var↔主网的 ETH，主网↔Entropy 的 NVDA，按回测补上成交记录（同一条腿在几个配对里的成交会重叠，预览不管）。
{
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  const start = Math.floor((now - 4 * 86_400_000) / 60_000) * 60_000;
  const history = new Map<string, Sample[]>();
  for (let t = start; t < now - 60_000; t += 60_000) for (const pair of PAIRS) {
    const sample = sampleOf(pair, t), list = history.get(sample.symbol) ?? [];
    list.push(sample); history.set(sample.symbol, list);
  }
  for (const list of history.values()) store.addSamples(list);
  const global = { ...DEFAULT_GLOBAL, minSamples: 60 };
  const symbols = {
    'var:AAPL|rh:AAPL': { ...DEFAULT_SYMBOL, enabled: true, entryBps: 9, exitBps: 1 }, 'var:BTC|rh:BTC': { ...DEFAULT_SYMBOL, enabled: true, entryBps: 5, exitBps: 0.5 },
    'var:ETH|lighter:ETH': { ...DEFAULT_SYMBOL, enabled: true, entryBps: 7, exitBps: 1 },
    'lighter:NVDA|entropy:NVDA': { ...DEFAULT_SYMBOL, enabled: true, entryBps: 6, ...(withPositions ? { exitBps: -200, stopBps: 500, maxHoldMinutes: 9999 } : { exitBps: 1 }) },
  };
  // 一个已下架的配对（不在目录里）：已启用，演示总览的「失联的标的」。不预置实盘持仓（v0.112.0 起没有模拟持仓），预览里不会发任何订单。
  const gone = { ...history.get('var:AAPL|rh:AAPL')!.at(-120)!, symbol: 'var:DELISTED|rh:DELISTED' };
  store.addSamples([gone]);
  const settings: Settings = {
    revision: 1, global, symbols: { ...symbols, [gone.symbol]: { ...DEFAULT_SYMBOL, enabled: true } }, confirmed: ['xyz:NVDA|entropy:NVDA'],
    combos: ['var|rh', 'var|lighter', 'var|entropy', 'rh|lighter', 'rh|entropy', 'lighter|entropy', 'xyz|entropy', 'lighter|xyz', 'rh|xyz'], pairs: [{ a: { venue: 'rh', symbol: 'ETH' }, b: { venue: 'lighter', symbol: 'ETH' }, ratio: 1, kind: 'crypto', note: '预览：两条行情流' }],
    auto: withPositions ? [] : ['lighter:NVDA|entropy:NVDA'],
  };
  store.setState(SETTINGS_KEY, settings, now);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: !withPositions,
    pairs: ['xyz:NVDA|entropy:NVDA'],
    profile: 'l2_band',
    inventoryMode: 'rolling',
    openMode: 'parallel_ioc',
    l2HedgeMode: 'wide_ioc',
    clipUsd: 300,
    maxPairNotionalUsd: 2000,
    maxClipsPerPair: 8,
    clipCooldownSec: 1,
    clipStepBps: 0,
    minIocSlippageBps: 10,
    maxIocSlippageBps: 25,
    minEntryBps: 5.5,
  }, now);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: false, pairs: ['lighter:NVDA|entropy:NVDA', 'xyz:NVDA|entropy:NVDA'] }, now);
  // 详情页的实盘成交（第 18 节）：没有 Var 腿的配对按回测结果写成已结束的实盘持仓，带策略读数。
  for (const [key, params] of Object.entries(symbols)) {
    if (key.includes('var:')) continue;
    const list = history.get(key)!;
    const result = runBacktest(key, kindOf(key.split('|')[0]!.split(':')[1]!), list, now - 3 * 86_400_000, now, params, global, { aFeeBps: 0, bFeeBps: 0 });
    const [aKey, bKey] = key.split('|') as [string, string];
    const legOf = (leg: string, side: LiveLeg['side'], qty: number, entry: number, exit: number, fees: number): LiveLeg => {
      const [venue, symbol] = leg.split(':') as [LiveLeg['venue'], string];
      return { venue, symbol: venue === 'entropy' ? `io:${symbol}` : symbol, side, qty, entryQuote: qty * entry, exitQty: qty, exitQuote: qty * exit, feesUsd: fees, estimated: false };
    };
    for (const trade of result.trades) {
      const aSide = trade.direction === 'a_rich' ? 'sell' : 'buy', bSide = aSide === 'sell' ? 'buy' : 'sell';
      store.saveLive({
        id: `preview-${key}-${trade.id}`, symbol: key, direction: trade.direction, ratio: 1, state: 'closed', step: 'settle', openedAt: trade.openedAt, updatedAt: trade.closedAt, closedAt: trade.closedAt,
        a: legOf(aKey, aSide, trade.qty, trade.aEntry, trade.aExit, trade.costUsd / 2), b: legOf(bKey, bSide, trade.qty, trade.bEntry, trade.bExit, trade.costUsd / 2),
        plan: { qty: trade.qty, limit: trade.aEntry }, pending: null, tries: 1, retryAt: 0, closeReason: trade.reason, singleLeg: false, netUsd: trade.netUsd, note: '（预览）',
        strategy: { notionalUsd: trade.notionalUsd, entrySpread: trade.entrySpread, entryBaseline: trade.entryBaseline, entryRegime: trade.entryRegime, aFeeBps: 0, bFeeBps: 0, estimated: trade.estimated },
      });
    }
  }
  if (withPositions) {
    const previewAccounts = { lighter: { accountIndex: 1001 }, rh: { accountIndex: 2002 }, entropy: { address: '0x' + 'ab'.repeat(20) }, entropy_scalp: { address: '0x' + 'cd'.repeat(20) } };
    const xyzHash = liveAccountHashOf('xyz', previewAccounts)!;
    const entropyHash = liveAccountHashOf('entropy', previewAccounts)!;
    const lighterHash = liveAccountHashOf('lighter', previewAccounts)!;
    const nvdaMktXyz = { venue: 'xyz' as const, symbol: 'NVDA', name: 'NVIDIA', id: 1, coin: 'xyz:NVDA', mark: 182, index: 182, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.9, growthMode: 'enabled' as const };
    const nvdaMktIo = { venue: 'entropy' as const, symbol: 'NVDA', name: 'NVIDIA', id: 2, coin: 'io:NVDA', mark: 182, index: 182, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2, growthMode: 'enabled' as const };
    const aaplMktXyz = { venue: 'xyz' as const, symbol: 'AAPL', name: 'Apple', id: 0, coin: 'xyz:AAPL', mark: 228, index: 228, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.9, growthMode: 'enabled' as const };
    const aaplMktIo = { venue: 'entropy' as const, symbol: 'AAPL', name: 'Apple', id: 0, coin: 'io:AAPL', mark: 228, index: 228, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0.2, growthMode: 'enabled' as const };
    const nvdaMktLighter = { venue: 'lighter' as const, symbol: 'NVDA', name: 'NVIDIA', id: 110, mark: 182, index: 182, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: 0 };
    const dualStrategy = (notionalUsd: number) => ({
      notionalUsd, entrySpread: 8.5, entryBaseline: 0.5, entryRegime: 'rth' as const, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true,
      clipPolicy: { isArb: true, profile: 'l2_band' as const, inventoryMode: 'rolling' as const, maxPairNotionalUsd: 2000, maxClipsPerPair: 8, clipCooldownMs: 1_000 },
    });
    // 1) 多切片 l2_band 合并组：xyz:NVDA|entropy:NVDA 同向 3 片（含 1 片部分减仓）
    store.saveLive({
      id: 'preview-open-nvda-1', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: now - 3_600_000, updatedAt: now - 3_600_000, closedAt: null,
      a: { venue: 'xyz', accountHash: xyzHash, symbol: 'xyz:NVDA', code: 'NVDA', side: 'buy', qty: 1.5, entryQuote: 1.5 * 181.8, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: nvdaMktXyz },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:NVDA', code: 'NVDA', side: 'sell', qty: 1.5, entryQuote: 1.5 * 182.1, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: nvdaMktIo },
      plan: { qty: 1.5, limit: 181.8, bQty: 1.5, bLimit: 182.1, expected: 181.8, bExpected: 182.1 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: dualStrategy(273),
    });
    store.saveLive({
      id: 'preview-open-nvda-2', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: now - 1_800_000, updatedAt: now - 1_800_000, closedAt: null,
      a: { venue: 'xyz', accountHash: xyzHash, symbol: 'xyz:NVDA', code: 'NVDA', side: 'buy', qty: 2.0, entryQuote: 2.0 * 182.0, exitQty: 0.5, exitQuote: 0.5 * 182.2, feesUsd: 0.03, estimated: false, market: nvdaMktXyz },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:NVDA', code: 'NVDA', side: 'sell', qty: 2.0, entryQuote: 2.0 * 182.3, exitQty: 0.5, exitQuote: 0.5 * 182.2, feesUsd: 0.01, estimated: false, market: nvdaMktIo },
      plan: { qty: 2.0, limit: 182.0, bQty: 2.0, bLimit: 182.3, expected: 182.0, bExpected: 182.3 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: dualStrategy(273),
    });
    store.saveLive({
      id: 'preview-open-nvda-3', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: now - 600_000, updatedAt: now - 600_000, closedAt: null,
      a: { venue: 'xyz', accountHash: xyzHash, symbol: 'xyz:NVDA', code: 'NVDA', side: 'buy', qty: 1.0, entryQuote: 1.0 * 182.2, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: nvdaMktXyz },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:NVDA', code: 'NVDA', side: 'sell', qty: 1.0, entryQuote: 1.0 * 182.5, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: nvdaMktIo },
      plan: { qty: 1.0, limit: 182.2, bQty: 1.0, bLimit: 182.5, expected: 182.2, bExpected: 182.5 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: dualStrategy(182),
    });
    // 2) 单切片平铺组：lighter:NVDA|entropy:NVDA
    store.saveLive({
      id: 'preview-open-single-1', symbol: 'lighter:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
      openedAt: now - 900_000, updatedAt: now - 900_000, closedAt: null,
      a: { venue: 'lighter', accountHash: lighterHash, symbol: 'NVDA', code: 'NVDA', side: 'sell', qty: 1.0, entryQuote: 182.4, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false, market: nvdaMktLighter },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:NVDA', code: 'NVDA', side: 'buy', qty: 1.0, entryQuote: 182.0, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: nvdaMktIo },
      plan: { qty: 1.0, limit: 182.4, bQty: 1.0, bLimit: 182.0 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { notionalUsd: 182, entrySpread: 22, entryBaseline: 2, entryRegime: 'rth', aFeeBps: 0, bFeeBps: 0.2, estimated: false },
    });
    // 3) 混合异常组（1 片 open + 1 片 stuck，应默认自动展开并暴露「已人工处理」）
    store.saveLive({
      id: 'preview-open-aapl-1', symbol: 'xyz:AAPL|entropy:AAPL', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle', openMode: 'parallel_ioc',
      openedAt: now - 2_400_000, updatedAt: now - 2_400_000, closedAt: null,
      a: { venue: 'xyz', accountHash: xyzHash, symbol: 'xyz:AAPL', code: 'AAPL', side: 'sell', qty: 1.0, entryQuote: 228.5, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: aaplMktXyz },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:AAPL', code: 'AAPL', side: 'buy', qty: 1.0, entryQuote: 228.0, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: aaplMktIo },
      plan: { qty: 1.0, limit: 228.5, bQty: 1.0, bLimit: 228.0 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: dualStrategy(228),
    });
    store.saveLive({
      id: 'preview-stuck-aapl-2', symbol: 'xyz:AAPL|entropy:AAPL', direction: 'a_rich', ratio: 1, state: 'stuck', step: 'settle', openMode: 'parallel_ioc',
      openedAt: now - 3_000_000, updatedAt: now - 1_200_000, closedAt: null,
      a: { venue: 'xyz', accountHash: xyzHash, symbol: 'xyz:AAPL', code: 'AAPL', side: 'sell', qty: 1.0, entryQuote: 228.6, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: aaplMktXyz },
      b: { venue: 'entropy', accountHash: entropyHash, symbol: 'io:AAPL', code: 'AAPL', side: 'buy', qty: 1.0, entryQuote: 228.1, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: aaplMktIo },
      plan: { qty: 1.0, limit: 228.6, bQty: 1.0, bLimit: 228.1 }, pending: null, tries: 10, retryAt: 0, closeReason: 'manual', singleLeg: false, netUsd: null, note: '演示卡住切片（需人工核对）',
      strategy: dualStrategy(228),
    });
  }
  // 实盘页的预览（docs/dexspread.md 第 13、19 节）：两笔带全链路遥测的已结束实盘成交，其中一笔是单腿。不预置凭据、不预置在途持仓，预览里不会发任何订单。
  const liveLeg = (venue: LiveLeg['venue'], symbol: string, side: LiveLeg['side'], qty: number, entry: number, exit: number): LiveLeg => ({ venue, symbol, side, qty, entryQuote: qty * entry, exitQty: qty, exitQuote: qty * exit, feesUsd: 0.02, estimated: false });
  const liveTrade = (id: string, ago: number, a: LiveLeg, b: LiveLeg, netUsd: number, singleLeg: boolean, closeReason: string, note: string, orders: LiveOrderTelemetry[]): LivePosition => ({
    id, symbol: 'lighter:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle', openedAt: now - ago, updatedAt: now - ago + 900_000, closedAt: now - ago + 900_000,
    a, b, plan: { qty: a.qty, limit: 181.8 }, pending: null, tries: 1, retryAt: 0, closeReason, singleLeg, netUsd, note, orders });
  store.saveLive(liveTrade('preview-live-1', 7_200_000, liveLeg('lighter', 'NVDA', 'sell', 0.5, 182.31, 182.02), liveLeg('entropy', 'io:NVDA', 'buy', 0.5, 182.05, 182.0), 0.08, false, 'revert', '', [
    { role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 10001, qty: 0.5, filledQty: 0.5, expectedPrice: 182.33, limitPrice: 182.29, avgPrice: 182.31, slippageBps: 1.1, signalAt: now - 7_200_000, sentAt: now - 7_199_990, ackAt: now - 7_199_940, confirmAt: now - 7_199_845, confirmSource: 'ws', status: '已成交' },
    { role: 'openB', leg: 'b', venue: 'entropy', side: 'buy', clientId: 10002, qty: 0.5, filledQty: 0.5, expectedPrice: 182.04, limitPrice: 182.58, avgPrice: 182.05, slippageBps: 0.55, signalAt: now - 7_199_845, sentAt: now - 7_199_840, ackAt: now - 7_199_775, confirmAt: now - 7_199_775, confirmSource: 'sync', status: '已成交' },
    { role: 'closeA', leg: 'a', venue: 'lighter', side: 'buy', clientId: 10003, qty: 0.5, filledQty: 0.5, expectedPrice: 182.01, limitPrice: 182.92, avgPrice: 182.02, slippageBps: 0.55, signalAt: now - 6_300_010, sentAt: now - 6_300_000, ackAt: now - 6_299_940, confirmAt: now - 6_299_870, confirmSource: 'ws', status: '已成交' },
    { role: 'closeB', leg: 'b', venue: 'entropy', side: 'sell', clientId: 10004, qty: 0.5, filledQty: 0.5, expectedPrice: 182.0, limitPrice: 181.09, avgPrice: 182.0, slippageBps: 0, signalAt: now - 6_300_010, sentAt: now - 6_300_000, ackAt: now - 6_299_935, confirmAt: now - 6_299_935, confirmSource: 'sync', status: '已成交' },
  ]));
  store.saveLive(liveTrade('preview-live-2', 3_600_000, liveLeg('lighter', 'NVDA', 'sell', 0.5, 182.4, 182.46), { ...liveLeg('entropy', 'io:NVDA', 'buy', 0, 0, 0), exitQty: 0, feesUsd: 0 }, -0.05, true, 'single_leg', 'Entropy 没有成交，Lighter 已反向平掉', [
    { role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 10005, qty: 0.5, filledQty: 0.5, expectedPrice: 182.42, limitPrice: 182.38, avgPrice: 182.4, slippageBps: 1.1, signalAt: now - 3_600_000, sentAt: now - 3_599_990, ackAt: now - 3_599_930, confirmAt: now - 3_599_350, confirmSource: 'rest', status: '已成交' },
    { role: 'openB', leg: 'b', venue: 'entropy', side: 'buy', clientId: 10006, qty: 0.5, filledQty: 0, expectedPrice: 182.1, limitPrice: 182.65, avgPrice: null, slippageBps: null, signalAt: now - 3_599_350, sentAt: now - 3_599_345, ackAt: now - 3_599_285, confirmAt: now - 3_599_285, confirmSource: 'sync', status: '未成交：Order could not immediately match' },
    { role: 'flatten', leg: 'a', venue: 'lighter', side: 'buy', clientId: 10007, qty: 0.5, filledQty: 0.5, expectedPrice: 182.4, limitPrice: 184.2, avgPrice: 182.46, slippageBps: 3.3, signalAt: now - 3_599_285, sentAt: now - 3_599_280, ackAt: now - 3_599_220, confirmAt: now - 3_599_090, confirmSource: 'ws', status: '已成交' },
  ]));
  // 成交表与结果计数的预览：两笔成交之后有 6 笔第一腿没成交的（不该挤掉成交表），另有两笔不同配对、不同平仓原因的成交（含一笔止损亏损），让执行质量与盈亏分组有内容。
  const emptyLeg = (venue: LiveLeg['venue'], symbol: string, side: LiveLeg['side']): LiveLeg => ({ ...liveLeg(venue, symbol, side, 0, 0, 0), feesUsd: 0 });
  [2_400_000, 2_100_000, 1_800_000, 1_500_000, 1_200_000, 900_000].forEach((ago, index) => {
    const sentAt = now - ago + 10;
    store.saveLive({ ...liveTrade(`preview-live-nf-${index + 1}`, ago, emptyLeg('lighter', 'NVDA', 'sell'), emptyLeg('entropy', 'io:NVDA', 'buy'), 0, false, 'not_filled', '第一腿没有成交（预览）', [
      { role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 10100 + index, qty: 0.5, filledQty: 0, expectedPrice: 182.3, limitPrice: 182.26, avgPrice: null, slippageBps: null, signalAt: now - ago, sentAt, ackAt: sentAt + 55, confirmAt: sentAt + 180, confirmSource: 'ws', status: '未成交：价格已离开限价' },
    ]), updatedAt: now - ago + 2_000, closedAt: now - ago + 2_000 });
  });
  store.saveLive({ ...liveTrade('preview-live-3', 18_000_000, liveLeg('rh', 'ETH', 'buy', 0.03, 3201.5, 3190.0), liveLeg('lighter', 'ETH', 'sell', 0.03, 3202.1, 3197.9), -0.26, false, 'stop', '', [
    { role: 'openA', leg: 'a', venue: 'rh', side: 'buy', clientId: 10011, qty: 0.03, filledQty: 0.03, expectedPrice: 3201.2, limitPrice: 3201.8, avgPrice: 3201.5, slippageBps: 0.94, signalAt: now - 18_000_000, sentAt: now - 17_999_985, ackAt: now - 17_999_920, confirmAt: now - 17_999_790, confirmSource: 'ws', status: '已成交' },
    { role: 'openB', leg: 'b', venue: 'lighter', side: 'sell', clientId: 10012, qty: 0.03, filledQty: 0.03, expectedPrice: 3202.4, limitPrice: 3192.8, avgPrice: 3202.1, slippageBps: 0.94, signalAt: now - 17_999_790, sentAt: now - 17_999_785, ackAt: now - 17_999_720, confirmAt: now - 17_999_610, confirmSource: 'ws', status: '已成交' },
    { role: 'closeA', leg: 'a', venue: 'rh', side: 'sell', clientId: 10013, qty: 0.03, filledQty: 0.03, expectedPrice: 3190.6, limitPrice: 3181.0, avgPrice: 3190.0, slippageBps: 1.88, signalAt: now - 17_100_010, sentAt: now - 17_100_000, ackAt: now - 17_099_930, confirmAt: now - 17_099_200, confirmSource: 'rest', status: '已成交' },
    { role: 'closeB', leg: 'b', venue: 'lighter', side: 'buy', clientId: 10014, qty: 0.03, filledQty: 0.03, expectedPrice: 3197.6, limitPrice: 3207.2, avgPrice: 3197.9, slippageBps: 0.94, signalAt: now - 17_100_010, sentAt: now - 17_100_000, ackAt: now - 17_099_940, confirmAt: now - 17_099_850, confirmSource: 'ws', status: '已成交' },
  ]), symbol: 'rh:ETH|lighter:ETH', direction: 'a_cheap' });
  store.saveLive(liveTrade('preview-live-4', 93_600_000, liveLeg('lighter', 'NVDA', 'sell', 0.5, 181.9, 181.78), liveLeg('entropy', 'io:NVDA', 'buy', 0.5, 181.7, 181.69), 0.03, false, 'timeout', '', [
    { role: 'openA', leg: 'a', venue: 'lighter', side: 'sell', clientId: 10021, qty: 0.5, filledQty: 0.5, expectedPrice: 181.92, limitPrice: 181.88, avgPrice: 181.9, slippageBps: 1.1, signalAt: null, sentAt: now - 93_599_990, ackAt: now - 93_599_930, confirmAt: now - 93_599_700, confirmSource: 'rest', status: '已成交' },
    { role: 'openB', leg: 'b', venue: 'entropy', side: 'buy', clientId: 10022, qty: 0.5, filledQty: 0.5, expectedPrice: 181.7, limitPrice: 182.25, avgPrice: 181.7, slippageBps: 0, signalAt: now - 93_599_700, sentAt: now - 93_599_695, ackAt: now - 93_599_640, confirmAt: now - 93_599_640, confirmSource: 'sync', status: '已成交' },
    { role: 'closeA', leg: 'a', venue: 'lighter', side: 'buy', clientId: 10023, qty: 0.5, filledQty: 0.5, expectedPrice: 181.77, limitPrice: 182.32, avgPrice: 181.78, slippageBps: 0.55, signalAt: now - 92_700_010, sentAt: now - 92_700_000, ackAt: now - 92_699_950, confirmAt: now - 92_698_800, confirmSource: 'account', status: '已成交' },
    { role: 'closeB', leg: 'b', venue: 'entropy', side: 'sell', clientId: 10024, qty: 0.5, filledQty: 0.5, expectedPrice: 181.7, limitPrice: 181.15, avgPrice: 181.69, slippageBps: 0.55, signalAt: now - 92_700_010, sentAt: now - 92_700_000, ackAt: now - 92_699_945, confirmAt: now - 92_699_945, confirmSource: 'sync', status: '已成交' },
  ]));
  store.saveLive({
    ...liveTrade('preview-live-arb-1', 1_800_000, liveLeg('xyz', 'xyz:NVDA', 'sell', 1.5, 182.24, 181.98), liveLeg('entropy', 'io:NVDA', 'buy', 1.5, 182.06, 182.01), 0.34, false, 'revert', '', [
      { role: 'openA', leg: 'a', venue: 'xyz', side: 'sell', clientId: 10031, qty: 1.5, filledQty: 1.5, expectedPrice: 182.25, limitPrice: 181.89, avgPrice: 182.24, slippageBps: 0.55, signalAt: now - 1_800_000, sentAt: now - 1_799_995, ackAt: now - 1_799_860, confirmAt: now - 1_799_860, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
      { role: 'openB', leg: 'b', venue: 'entropy', side: 'buy', clientId: 10032, qty: 1.5, filledQty: 1.5, expectedPrice: 182.05, limitPrice: 182.41, avgPrice: 182.06, slippageBps: 0.55, signalAt: now - 1_800_000, sentAt: now - 1_799_995, ackAt: now - 1_799_855, confirmAt: now - 1_799_855, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
      { role: 'closeA', leg: 'a', venue: 'xyz', side: 'buy', clientId: 10033, qty: 1.5, filledQty: 1.5, expectedPrice: 181.98, limitPrice: 182.34, avgPrice: 181.98, slippageBps: 0, signalAt: now - 1_200_010, sentAt: now - 1_200_000, ackAt: now - 1_199_880, confirmAt: now - 1_199_880, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
      { role: 'closeB', leg: 'b', venue: 'entropy', side: 'sell', clientId: 10034, qty: 1.5, filledQty: 1.5, expectedPrice: 182.01, limitPrice: 181.65, avgPrice: 182.01, slippageBps: 0, signalAt: now - 1_200_010, sentAt: now - 1_200_000, ackAt: now - 1_199_875, confirmAt: now - 1_199_875, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
    ]),
    symbol: 'xyz:NVDA|entropy:NVDA', openMode: 'parallel_ioc',
    strategy: { notionalUsd: 273.15, entrySpread: 9.8, entryBaseline: 0.2, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true },
  });
  store.saveLive({
    ...liveTrade('preview-live-arb-2', 28_800_000, liveLeg('xyz', 'xyz:NVDA', 'buy', 1.4, 181.62, 181.92), liveLeg('entropy', 'io:NVDA', 'sell', 1.4, 181.88, 181.9), -0.18, false, 'stop', '', [
      { role: 'openA', leg: 'a', venue: 'xyz', side: 'buy', clientId: 10035, qty: 1.4, filledQty: 1.4, expectedPrice: 181.55, limitPrice: 181.9, avgPrice: 181.62, slippageBps: 3.85, signalAt: now - 28_800_000, sentAt: now - 28_799_990, ackAt: now - 28_799_860, confirmAt: now - 28_799_860, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
      { role: 'openB', leg: 'b', venue: 'entropy', side: 'sell', clientId: 10036, qty: 1.4, filledQty: 1.4, expectedPrice: 181.94, limitPrice: 181.5, avgPrice: 181.88, slippageBps: 3.3, signalAt: now - 28_800_000, sentAt: now - 28_799_990, ackAt: now - 28_799_850, confirmAt: now - 28_799_850, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
    ]),
    symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', openMode: 'parallel_ioc',
    strategy: { notionalUsd: 254.27, entrySpread: 11.4, entryBaseline: 0.1, entryRegime: 'ext', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true },
  });
  store.saveLive({
    ...liveTrade('preview-live-arb-3', 14_400_000, liveLeg('xyz', 'xyz:AAPL', 'sell', 1.2, 228.4, 228.35), liveLeg('entropy', 'io:AAPL', 'buy', 0, 0, 0), -0.11, true, 'single_leg', '', [
      { role: 'openA', leg: 'a', venue: 'xyz', side: 'sell', clientId: 10037, qty: 1.2, filledQty: 1.2, expectedPrice: 228.42, limitPrice: 228.1, avgPrice: 228.4, slippageBps: 0.88, signalAt: now - 14_400_000, sentAt: now - 14_399_990, ackAt: now - 14_399_870, confirmAt: now - 14_399_870, confirmSource: 'sync', status: '已成交', submitTransport: 'ws' },
      { role: 'openB', leg: 'b', venue: 'entropy', side: 'buy', clientId: 10038, qty: 1.2, filledQty: 0, expectedPrice: 228.12, limitPrice: 228.32, avgPrice: null, slippageBps: null, signalAt: now - 14_400_000, sentAt: now - 14_399_990, ackAt: now - 14_399_860, confirmAt: now - 14_399_860, confirmSource: 'sync', status: '未成交：价格已离开限价', submitTransport: 'ws' },
    ]),
    symbol: 'xyz:AAPL|entropy:AAPL', openMode: 'parallel_ioc',
    strategy: { notionalUsd: 274.08, entrySpread: 10.6, entryBaseline: 0.3, entryRegime: 'ext', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true },
  });
  store.setState(LIVE_EXEC_KEY, DEFAULT_LIVE_EXEC, now);
  store.setState(LIVE_SKIP_STATS_KEY, { day: Math.floor(now / 86_400_000) * 86_400_000, total: 14, byReason: { '实时价差已缩窄': 9, '价格已越过限价': 5 } }, now);
  store.event(now - 3_600_000, 'live', 'lighter:NVDA|entropy:NVDA', '（预览）第二腿没有成交，第一腿已反向平掉，记一次单腿');
  const sndkBalanced = SCALP_PRESET_MAP.get('sndk_balanced')!;
  const nvdaRev = SCALP_PRESET_MAP.get('nvda_conservative_rev')!;
  store.setState(SCALP_LIVE_CONFIG_KEY, {
    on: false,
    limits: DEFAULT_SCALP_LIVE_LIMITS,
    pairs: {
      'binance:SNDKUSDT|entropy:SNDK': { enabled: true, presetId: sndkBalanced.id, ...sndkBalanced.params },
      'binance:NVDAUSDT|entropy:NVDA': { enabled: false, presetId: nvdaRev.id, ...nvdaRev.params },
    },
  }, now);
  const scalpTrades: ScalpClosedTrade[] = [
    {
      id: 'preview-scalp-1',
      pairKey: 'binance:SNDKUSDT|entropy:SNDK',
      symbol: 'SNDK',
      leadVenue: 'binance',
      entropySymbol: 'io:SNDK',
      side: 'buy',
      openedAt: now - 1_800_000,
      closedAt: now - 1_785_000,
      qty: 8.2,
      entryPrice: 61.02,
      exitPrice: 61.14,
      notionalUsd: 500.36,
      grossUsd: 0.984,
      feesUsd: -0.02595,
      grossFeesUsd: 0.0865,
      rebateUsd: 0.11245,
      netBeforeRebateUsd: 0.8975,
      netBeforeRebateBps: 17.94,
      netUsd: 1.00995,
      netBps: 20.18,
      reason: 'flip',
      estimated: false,
      orders: [
        { role: 'open', side: 'buy', clientId: 2 ** 45 + 1, qty: 8.2, filledQty: 8.2, expectedPrice: 61.01, limitPrice: 61.03, avgPrice: 61.02, slippageBps: 1.64, leadMoveBps: 9.4, signalAt: now - 1_800_720, sentAt: now - 1_800_700, ackAt: now - 1_800_020, confirmAt: now - 1_800_000, confirmSource: 'sync', status: '已成交', prepMs: 3, httpMs: 680, totalMs: 700, submitTransport: 'ws' },
        { role: 'flip', side: 'sell', clientId: 2 ** 45 + 2, qty: 8.2, filledQty: 8.2, expectedPrice: 61.15, limitPrice: 61.13, avgPrice: 61.14, slippageBps: 1.64, leadMoveBps: -8.6, signalAt: now - 1_785_730, sentAt: now - 1_785_710, ackAt: now - 1_785_010, confirmAt: now - 1_785_000, confirmSource: 'sync', status: '已成交', prepMs: 2, httpMs: 700, totalMs: 710, submitTransport: 'ws' },
      ],
    },
    {
      id: 'preview-scalp-2',
      pairKey: 'binance:SNDKUSDT|entropy:SNDK',
      symbol: 'SNDK',
      leadVenue: 'binance',
      entropySymbol: 'io:SNDK',
      side: 'sell',
      openedAt: now - 1_785_000,
      closedAt: now - 1_760_000,
      qty: 8.1,
      entryPrice: 61.14,
      exitPrice: 61.19,
      notionalUsd: 495.23,
      grossUsd: -0.405,
      feesUsd: 0.02,
      netUsd: -0.425,
      netBps: -8.58,
      reason: 'reverse',
      estimated: false,
      orders: [
        { role: 'flip', side: 'sell', clientId: 2 ** 45 + 2, qty: 8.1, filledQty: 8.1, expectedPrice: 61.15, limitPrice: 61.13, avgPrice: 61.14, slippageBps: 1.64, leadMoveBps: -8.6, signalAt: now - 1_785_730, sentAt: now - 1_785_710, ackAt: now - 1_785_010, confirmAt: now - 1_785_000, confirmSource: 'sync', status: '已成交', prepMs: 2, httpMs: 700, totalMs: 710, submitTransport: 'ws' },
        { role: 'close', side: 'buy', clientId: 2 ** 45 + 3, qty: 8.1, filledQty: 8.1, expectedPrice: 61.18, limitPrice: 61.36, avgPrice: 61.19, slippageBps: 1.63, leadMoveBps: 0, signalAt: now - 1_760_720, sentAt: now - 1_760_705, ackAt: now - 1_760_010, confirmAt: now - 1_760_000, confirmSource: 'sync', status: '已成交', prepMs: 2, httpMs: 695, totalMs: 705, submitTransport: 'ws' },
      ],
    },
  ];
  store.setState(SCALP_LIVE_HISTORY_KEY, scalpTrades, now);
  // 预写入跨 18 天、含双标的、新旧返佣口径（0% / 80% / 130% 负净费）、阶段回撤与同毫秒合并的剥头皮平仓流水，便于验收盈利曲线与覆盖提示。
  store.setState('scalpTradesSince', now - 10 * 86_400_000, now);
  const makeSeedTrade = (
    id: string,
    pairKey: string,
    ageHours: number,
    holdSec: number,
    side: 'buy' | 'sell',
    grossUsd: number,
    grossFeesUsd: number,
    rebateRate: number,
    reason: string,
    notionalUsd = 500,
  ): StoredScalpTrade => {
    const closedAt = Math.round(now - ageHours * 3_600_000);
    const rebateUsd = grossFeesUsd * rebateRate;
    const feesUsd = grossFeesUsd - rebateUsd;
    const netBeforeRebateUsd = grossUsd - grossFeesUsd;
    const netUsd = grossUsd - feesUsd;
    const isNvda = pairKey.includes('NVDA');
    const entryPrice = isNvda ? 144.2 : 61.1;
    const qty = Number((notionalUsd / entryPrice).toFixed(2));
    const exitPrice = Number((entryPrice + (side === 'buy' ? 1 : -1) * (grossUsd / Math.max(qty, 0.01))).toFixed(4));
    return {
      id,
      pairKey,
      symbol: isNvda ? 'NVDA' : 'SNDK',
      entropySymbol: isNvda ? 'io:NVDA' : 'io:SNDK',
      side,
      openedAt: closedAt - holdSec * 1_000,
      closedAt,
      qty,
      entryPrice,
      exitPrice,
      notionalUsd,
      grossUsd,
      feesUsd,
      grossFeesUsd,
      rebateUsd,
      netBeforeRebateUsd,
      netBeforeRebateBps: notionalUsd > 0 ? (netBeforeRebateUsd / notionalUsd) * 10_000 : 0,
      netUsd,
      netBps: notionalUsd > 0 ? (netUsd / notionalUsd) * 10_000 : 0,
      reason,
      estimated: false,
    };
  };
  const sameMsAgeHours = 36;
  const seedProfitTrades: StoredScalpTrade[] = [
    makeSeedTrade('preview-p-01', 'binance:SNDKUSDT|entropy:SNDK', 420, 18, 'buy', 0.92, 0.086, 0, 'flip'),
    makeSeedTrade('preview-p-02', 'binance:NVDAUSDT|entropy:NVDA', 360, 24, 'sell', -0.45, 0.052, 0, 'reverse', 300),
    makeSeedTrade('preview-p-03', 'binance:SNDKUSDT|entropy:SNDK', 290, 15, 'buy', 1.15, 0.086, 0.8, 'flip'),
    makeSeedTrade('preview-p-04', 'binance:NVDAUSDT|entropy:NVDA', 210, 22, 'buy', 0.64, 0.052, 0.8, 'trail', 300),
    makeSeedTrade('preview-p-05', 'binance:SNDKUSDT|entropy:SNDK', 152, 16, 'sell', 1.38, 0.086, 1.3, 'flip'),
    makeSeedTrade('preview-p-06', 'binance:NVDAUSDT|entropy:NVDA', 136, 19, 'buy', 0.72, 0.052, 1.3, 'trail', 300),
    makeSeedTrade('preview-p-07', 'binance:SNDKUSDT|entropy:SNDK', 118, 35, 'buy', -1.24, 0.086, 1.3, 'reverse'),
    makeSeedTrade('preview-p-08', 'binance:SNDKUSDT|entropy:SNDK', 102, 28, 'sell', -0.88, 0.086, 1.3, 'timeout'),
    makeSeedTrade('preview-p-09', 'binance:NVDAUSDT|entropy:NVDA', 88, 14, 'sell', 0.96, 0.052, 1.3, 'trail', 300),
    makeSeedTrade('preview-p-10', 'binance:SNDKUSDT|entropy:SNDK', 66, 12, 'buy', 1.55, 0.086, 1.3, 'flip'),
    makeSeedTrade('preview-p-11', 'binance:NVDAUSDT|entropy:NVDA', 54, 21, 'buy', 0.58, 0.052, 1.3, 'reverse', 300),
    makeSeedTrade('preview-p-12', 'binance:SNDKUSDT|entropy:SNDK', sameMsAgeHours, 11, 'sell', 0.74, 0.086, 1.3, 'flip'),
    makeSeedTrade('preview-p-13', 'binance:NVDAUSDT|entropy:NVDA', sameMsAgeHours, 9, 'buy', 0.42, 0.052, 1.3, 'trail', 300),
    makeSeedTrade('preview-p-14', 'binance:SNDKUSDT|entropy:SNDK', 20, 17, 'buy', -0.52, 0.086, 1.3, 'reverse'),
    makeSeedTrade('preview-p-15', 'binance:NVDAUSDT|entropy:NVDA', 12, 13, 'sell', 0.89, 0.052, 1.3, 'trail', 300),
    makeSeedTrade('preview-p-16', 'binance:SNDKUSDT|entropy:SNDK', 5, 10, 'buy', 1.26, 0.086, 1.3, 'flip'),
  ];
  store.backfillScalpTrades(seedProfitTrades);
  // 预写入跨 10 天的剥头皮下单与链路延时遥测，便于在 1 小时 / 6 小时 / 1 天 / 3 天 / 7 天 / 14 天间切换验收（14 天触发覆盖起点提示）。
  store.setState('scalpTelemetrySince', now - 10 * 86_400_000, now);
  const seedTelemetryOrders: StoredScalpOrder[] = [
    { clientId: 2 ** 45 + 10, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy', qty: 2.0, filledQty: 0, expectedPrice: 144.52, limitPrice: 144.55, avgPrice: null, slippageBps: null, leadMoveBps: 7.4, signalAt: now - 15 * 60_000 - 690, sentAt: now - 15 * 60_000 - 680, ackAt: now - 15 * 60_000 - 10, confirmAt: now - 15 * 60_000, confirmSource: 'sync', status: 'Order could not immediately match', prepMs: 4, httpMs: 670, totalMs: 680, submitTransport: 'ws', iocMiss: true },
    { clientId: 2 ** 45 + 11, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy', qty: 2.0, filledQty: 2.0, expectedPrice: 144.60, limitPrice: 144.63, avgPrice: 144.61, slippageBps: 0.69, leadMoveBps: 8.1, signalAt: now - 3 * 3_600_000 - 750, sentAt: now - 3 * 3_600_000 - 740, ackAt: now - 3 * 3_600_000 - 15, confirmAt: now - 3 * 3_600_000, confirmSource: 'sync', status: '已成交', prepMs: 5, httpMs: 725, totalMs: 740, submitTransport: 'ws', iocMiss: false },
    { clientId: 2 ** 45 + 12, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'close', side: 'sell', qty: 2.0, filledQty: 2.0, expectedPrice: 144.78, limitPrice: 144.35, avgPrice: 144.76, slippageBps: 1.38, leadMoveBps: -6.8, signalAt: now - 12 * 3_600_000 - 820, sentAt: now - 12 * 3_600_000 - 810, ackAt: now - 12 * 3_600_000 - 20, confirmAt: now - 12 * 3_600_000, confirmSource: 'sync', status: '已成交', prepMs: 6, httpMs: 790, totalMs: 810, submitTransport: 'ws', iocMiss: false },
    { clientId: 2 ** 45 + 13, pairKey: 'binance:SNDKUSDT|entropy:SNDK', role: 'open', side: 'sell', qty: 8.0, filledQty: 8.0, expectedPrice: 61.30, limitPrice: 61.28, avgPrice: 61.29, slippageBps: 1.63, leadMoveBps: -9.2, signalAt: now - 48 * 3_600_000 - 900, sentAt: now - 48 * 3_600_000 - 890, ackAt: now - 48 * 3_600_000 - 15, confirmAt: now - 48 * 3_600_000, confirmSource: 'sync', status: '已成交', prepMs: 5, httpMs: 875, totalMs: 890, submitTransport: 'ws', iocMiss: false },
    { clientId: 2 ** 45 + 14, pairKey: 'binance:SNDKUSDT|entropy:SNDK', role: 'close', side: 'buy', qty: 8.0, filledQty: 8.0, expectedPrice: 61.12, limitPrice: 61.30, avgPrice: 61.14, slippageBps: 3.27, leadMoveBps: 0, signalAt: now - 120 * 3_600_000 - 960, sentAt: now - 120 * 3_600_000 - 950, ackAt: now - 120 * 3_600_000 - 20, confirmAt: now - 120 * 3_600_000, confirmSource: 'sync', status: '已成交', prepMs: 7, httpMs: 930, totalMs: 950, submitTransport: 'ws', iocMiss: false },
    { clientId: 2 ** 45 + 15, pairKey: 'binance:NVDAUSDT|entropy:NVDA', role: 'open', side: 'buy', qty: 1.5, filledQty: 1.5, expectedPrice: 141.20, limitPrice: 141.24, avgPrice: 141.23, slippageBps: 2.12, leadMoveBps: 10.5, signalAt: now - 216 * 3_600_000 - 1020, sentAt: now - 216 * 3_600_000 - 1010, ackAt: now - 216 * 3_600_000 - 20, confirmAt: now - 216 * 3_600_000, confirmSource: 'sync', status: '已成交', prepMs: 8, httpMs: 990, totalMs: 1010, submitTransport: 'http', iocMiss: false },
  ];
  store.backfillScalpOrders(seedTelemetryOrders);
  // 预写入预测型 Entropy ALO 挂单观察模式配置、运行统计与订单/平仓流水（#tab=maker 本地预览即见真实诊断数据）。
  store.setState(MAKER_CONFIG_KEY, {
    on: true,
    mode: 'observe',
    limits: DEFAULT_MAKER_LIMITS,
    paper: DEFAULT_MAKER_PAPER,
    pairs: {
      'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, notionalUsd: 300, minEdgeBps: 1.0 },
      'rh:AAPL|entropy:AAPL': { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: false, notionalUsd: 250, minEdgeBps: 1.2 },
    },
  }, now);
  store.setState(MAKER_RUNTIME_KEY, {
    sessionId: 'mk-preview01',
    halt: null,
    day: Math.floor(now / 86_400_000) * 86_400_000,
    dayNetUsd: 0.614,
    dayGrossFeesUsd: 0.048,
    dayRebateUsd: 0.0624,
    dayNetBeforeRebateUsd: 0.5516,
    totalTrades: 2,
    totalWins: 2,
    totalGrossUsd: 0.6,
    totalFeesUsd: -0.0144,
    totalGrossFeesUsd: 0.048,
    totalRebateUsd: 0.0624,
    totalNetBeforeRebateUsd: 0.5516,
    totalNetUsd: 0.614,
    funnel: {
      submitted: 8,
      aloRejected: 1,
      placed: 7,
      canceled: 4,
      filledNormal: 2,
      filledDuringCancel: 1,
      touchWithoutFill: 1,
      cancelEscapeRate: 0.8,
    },
    cooldownUntil: {},
    events: [
      { id: 2, at: now - 120_000, kind: 'maker', symbol: 'lighter:NVDA|entropy:NVDA', message: 'ALO 挂单成交 开仓 买 1.6 @ 181.94（排 570ms Lighter 对冲）' },
      { id: 1, at: now - 300_000, kind: 'maker', symbol: null, message: '预测挂单观察盘已开启（会话 mk-preview01，严格度 strict）' },
    ],
  }, now);
  const seedMakerOrders: MakerOrderRecord[] = [
    {
      id: 'mo-prev-1', sessionId: 'mk-preview01', mode: 'observe', pairKey: 'lighter:NVDA|entropy:NVDA', symbol: 'NVDA',
      side: 'buy', role: 'open', strictness: 'strict', qty: 1.6, quotePrice: 181.94, predFairE: 182.06, refMicroB: 182.05,
      refLighterMid: 182.18, queueAheadSz: 2.5, status: 'filled', cancelReason: null, touched: true,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320,
      createdAt: now - 180_000, restingAt: now - 179_450, cancelReqAt: null, doneAt: now - 175_000,
      fillPrice: 181.94, hedgeExpectedPx: 182.16, hedgePrice: 182.15, hedgeAt: now - 174_430, hedgeSlipBps: -0.55,
      cancelTotalMs: null, markout1sBps: 0.42, markout3sBps: 0.85, markout10sBps: 1.15,
      markoutL1sBps: 0.31, markoutL3sBps: 0.72, markoutL10sBps: 0.94, note: '预期净边际 2.85 bps',
    },
    {
      id: 'mo-prev-2', sessionId: 'mk-preview01', mode: 'observe', pairKey: 'lighter:NVDA|entropy:NVDA', symbol: 'NVDA',
      side: 'sell', role: 'close', strictness: 'strict', qty: 1.6, quotePrice: 182.34, predFairE: 182.22, refMicroB: 182.2,
      refLighterMid: 182.12, queueAheadSz: 1.8, status: 'filled_during_cancel', cancelReason: 'Binance 买压 OFI +0.72 触发毒流撤卖', touched: true,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320,
      createdAt: now - 160_000, restingAt: now - 159_450, cancelReqAt: now - 140_200, doneAt: now - 140_000,
      fillPrice: 182.34, hedgeExpectedPx: 182.14, hedgePrice: 182.17, hedgeAt: now - 139_430, hedgeSlipBps: 1.65,
      cancelTotalMs: 200, markout1sBps: -0.35, markout3sBps: -0.62, markout10sBps: -0.88,
      markoutL1sBps: -0.25, markoutL3sBps: -0.5, markoutL10sBps: -0.75, note: '预期净边际 1.45 bps',
    },
    {
      id: 'mo-prev-3', sessionId: 'mk-preview01', mode: 'observe', pairKey: 'rh:AAPL|entropy:AAPL', symbol: 'AAPL',
      side: 'buy', role: 'open', strictness: 'strict', qty: 1.1, quotePrice: 227.95, predFairE: 228.08, refMicroB: 228.06,
      refLighterMid: 228.18, queueAheadSz: 4.0, status: 'canceled', cancelReason: 'Binance 急跌 -3.4 bps 触发毒流撤买', touched: true,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320,
      createdAt: now - 95_000, restingAt: now - 94_450, cancelReqAt: now - 90_500, doneAt: now - 90_000,
      fillPrice: null, hedgeExpectedPx: 228.17, hedgePrice: null, hedgeAt: null, hedgeSlipBps: null,
      cancelTotalMs: 500, markout1sBps: null, markout3sBps: null, markout10sBps: null,
      markoutL1sBps: null, markoutL3sBps: null, markoutL10sBps: null, note: '预期净边际 2.20 bps',
    },
    {
      id: 'mo-prev-4', sessionId: 'mk-preview01', mode: 'observe', pairKey: 'rh:AAPL|entropy:AAPL', symbol: 'AAPL',
      side: 'buy', role: 'open', strictness: 'strict', qty: 1.1, quotePrice: 228.02, predFairE: 228.12, refMicroB: 228.1,
      refLighterMid: 228.22, queueAheadSz: 0, status: 'alo_rejected', cancelReason: null, touched: false,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320,
      createdAt: now - 45_000, restingAt: null, cancelReqAt: null, doneAt: now - 44_450,
      fillPrice: null, hedgeExpectedPx: 228.21, hedgePrice: null, hedgeAt: null, hedgeSlipBps: null,
      cancelTotalMs: null, markout1sBps: null, markout3sBps: null, markout10sBps: null,
      markoutL1sBps: null, markoutL3sBps: null, markoutL10sBps: null, note: '预期净边际 2.65 bps',
    },
  ];
  for (const o of seedMakerOrders) store.upsertMakerOrder(o);
  const seedMakerTrades: MakerTradeRecord[] = [
    {
      id: 'mp-prev-1', sessionId: 'mk-preview01', mode: 'observe', pairKey: 'lighter:NVDA|entropy:NVDA', symbol: 'NVDA',
      side: 'buy', strictness: 'strict', qty: 1.6, notionalUsd: 291.1, openedAt: now - 175_000, closedAt: now - 139_430,
      entryPriceE: 181.94, entryPriceL: 182.15, exitPriceE: 182.34, exitPriceL: 182.17,
      grossUsd: 0.608, feesUsd: -0.0052, grossFeesUsd: 0.0175, rebateUsd: 0.0227,
      netBeforeRebateUsd: 0.5905, netUsd: 0.6132, reason: 'reduce_alo',
      markout1sBps: 0.42, markout3sBps: 0.85, markout10sBps: 1.15,
    },
  ];
  for (const tr of seedMakerTrades) store.upsertMakerTrade(tr);
  const seedLinkItems: { minuteAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }[] = [];
  const pushSeedMinute = (offsetMin: number, baseAdj: number, baseQueue: number, basePing: number, samples: number) => {
    const minuteAt = floorMinute(now - offsetMin * 60_000);
    const bAdj = createLinkBucket(), bRaw = createLinkBucket(), bQ = createLinkBucket(), bWAdj = createLinkBucket(), bWRaw = createLinkBucket(), bPing = createLinkBucket();
    for (let k = 0; k < samples; k++) {
      const jitter = (k % 5) * 1.5;
      const adj = baseAdj + jitter;
      const q = baseQueue + (k % 3) * 0.8;
      const w = Math.max(1, adj - q);
      addLinkSample(bAdj, adj);
      addLinkSample(bRaw, adj - 12);
      addLinkSample(bQ, q);
      addLinkSample(bWAdj, w);
      addLinkSample(bWRaw, w - 12);
    }
    for (let k = 0; k < 4; k++) addLinkSample(bPing, basePing + k * 0.5);
    seedLinkItems.push(
      { minuteAt, metric: 'feed_adj', bucket: bAdj },
      { minuteAt, metric: 'feed_raw', bucket: bRaw },
      { minuteAt, metric: 'feed_queue', bucket: bQ },
      { minuteAt, metric: 'feed_wire_adj', bucket: bWAdj },
      { minuteAt, metric: 'feed_wire_raw', bucket: bWRaw },
      { minuteAt, metric: 'hl_ping', bucket: bPing },
    );
  };
  pushSeedMinute(15, 14, 3.2, 5.5, 40);
  pushSeedMinute(180, 18, 4.0, 6.2, 50);
  pushSeedMinute(720, 22, 4.5, 7.1, 60);
  pushSeedMinute(2_880, 28, 6.0, 8.4, 70);
  pushSeedMinute(7_200, 35, 8.0, 9.8, 80);
  pushSeedMinute(13_000, 42, 9.5, 11.2, 90);
  store.mergeScalpLinkHist(seedLinkItems);
  const allPreviewTrades = [
    ...seedProfitTrades,
    ...scalpTrades.map(t => ({
      pairKey: t.pairKey,
      closedAt: t.closedAt,
      grossUsd: t.grossUsd,
      feesUsd: t.feesUsd,
      grossFeesUsd: t.grossFeesUsd ?? t.feesUsd,
      rebateUsd: t.rebateUsd ?? 0,
      netBeforeRebateUsd: t.netBeforeRebateUsd ?? (t.netUsd - (t.rebateUsd ?? 0)),
      netUsd: t.netUsd,
    })),
  ];
  const todayUtc = Math.floor(now / 86_400_000) * 86_400_000;
  const sumPreview = (list: typeof allPreviewTrades) => list.reduce((acc, item) => {
    acc.trades++;
    if (item.netUsd > 0) acc.wins++;
    acc.netUsd += item.netUsd;
    acc.grossUsd += item.grossUsd;
    acc.feesUsd += item.feesUsd;
    acc.grossFeesUsd += item.grossFeesUsd;
    acc.rebateUsd += item.rebateUsd;
    acc.netBeforeRebateUsd += item.netBeforeRebateUsd;
    return acc;
  }, { trades: 0, wins: 0, netUsd: 0, grossUsd: 0, feesUsd: 0, grossFeesUsd: 0, rebateUsd: 0, netBeforeRebateUsd: 0 });
  const todaySum = sumPreview(allPreviewTrades.filter(item => item.closedAt >= todayUtc));
  const totalSum = sumPreview(allPreviewTrades);
  const byPairPreview = Object.fromEntries(
    [...new Set(allPreviewTrades.map(item => item.pairKey))].map(pairKey => [
      pairKey,
      { pairKey, ...sumPreview(allPreviewTrades.filter(item => item.pairKey === pairKey)) },
    ]),
  );
  store.setState(SCALP_LIVE_SUMMARY_KEY, {
    day: todayUtc,
    dayNetUsd: todaySum.netUsd,
    dayGrossFeesUsd: todaySum.grossFeesUsd,
    dayRebateUsd: todaySum.rebateUsd,
    dayNetBeforeRebateUsd: todaySum.netBeforeRebateUsd,
    totals: totalSum,
    byPair: byPairPreview,
  }, now);
  store.event(now - 1_760_000, 'scalp', 'binance:SNDKUSDT|entropy:SNDK', '（预览）剥头皮配置与 18 笔跨 18 天示例成交已加载');
  // 预写入近两天的账户权益快照（按 sha256("场所:标识").slice(0,16) 隔离），让账户资产页的权益走势图立即可见。
  const hashOf = (venue: string, id: string) => createHash('sha256').update(`${venue}:${id}`).digest('hex').slice(0, 16);
  const previewHashes = { lighter: hashOf('lighter', '1001'), rh: hashOf('rh', '2002'), entropy: hashOf('entropy', '0x' + 'ab'.repeat(20)), entropy_scalp: hashOf('entropy_scalp', '0x' + 'cd'.repeat(20)), xyz: hashOf('xyz', '0x' + 'ab'.repeat(20)) };
  for (let i = 48; i >= 1; i--) {
    const t = now - i * 3_600_000;
    const wave = Math.sin(i / 6) * 2.5;
    store.addAccountSnapshot({ venue: 'lighter', accountHash: previewHashes.lighter, at: t, equity: 302 + (48 - i) * 0.08 + wave, collateral: 300.25, available: 250.5, unrealizedPnl: 1.75 + wave, positions: 1 });
    store.addAccountSnapshot({ venue: 'rh', accountHash: previewHashes.rh, at: t, equity: 60 + wave * 0.2, collateral: 60, available: 60, unrealizedPnl: 0, positions: 0 });
    store.addAccountSnapshot({ venue: 'entropy', accountHash: previewHashes.entropy, at: t, equity: 510 + (48 - i) * 0.05 - wave * 0.6, collateral: 512.4, available: 480.1, unrealizedPnl: 0.3, positions: 1 });
    store.addAccountSnapshot({ venue: 'entropy_scalp', accountHash: previewHashes.entropy_scalp, at: t, equity: 320.5 + (48 - i) * 0.04 + wave * 0.4, collateral: 320.5, available: 296.1, unrealizedPnl: 0.15, positions: 1 });
    store.addAccountSnapshot({ venue: 'xyz', accountHash: previewHashes.xyz, at: t, equity: 510 + (48 - i) * 0.05 - wave * 0.6, collateral: 512.4, available: 480.1, unrealizedPnl: 0.25, positions: 1 });
  }
  const previewHash = accountHashOf('0x' + 'ab'.repeat(20));
  store.addEntropyFeeSnapshot({ accountHash: previewHash, at: now - 300_000, userCrossRate: 0.00045, userAddRate: 0.00015, referralDiscount: 0.04, stakingDiscount: 0, hypePriceUsd: 66.12, assumedFeeBps: 0.2 });
  store.upsertEntropyFills([
    { accountHash: previewHash, tid: 90001, oid: 80001, cloid: '0x00000000000000000000000000000001', time: now - 7_200_000, coin: 'io:NVDA', side: 'B', dir: 'Open Long', crossed: true, px: 182.05, sz: 0.5, notionalUsd: 91.025, feeUsd: 0.007865, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: 0, livePositionId: 'preview-live-1', livePurpose: 'open', assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', hlCrossRate: 0.00045, hlReferralDiscount: 0.04, hlStakingDiscount: 0, hypePriceUsd: 65.8, recordedAt: now - 7_190_000 },
    { accountHash: previewHash, tid: 90002, oid: 80002, cloid: '0x00000000000000000000000000000002', time: now - 6_300_000, coin: 'io:NVDA', side: 'A', dir: 'Close Long', crossed: true, px: 182.0, sz: 0.5, notionalUsd: 91.0, feeUsd: 0.007862, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: -0.025, livePositionId: 'preview-live-1', livePurpose: 'close', assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', hlCrossRate: 0.00045, hlReferralDiscount: 0.04, hlStakingDiscount: 0, hypePriceUsd: 65.9, recordedAt: now - 6_290_000 },
    { accountHash: previewHash, tid: 90003, oid: 80003, cloid: null, time: now - 1_800_000, coin: 'io:SNDK', side: 'B', dir: 'Open Long', crossed: true, px: 61.0, sz: 2, notionalUsd: 122.0, feeUsd: 0.010541, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: 0, livePositionId: null, livePurpose: null, assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', hlCrossRate: 0.00045, hlReferralDiscount: 0.04, hlStakingDiscount: 0, hypePriceUsd: 66.1, recordedAt: now - 1_790_000 },
  ]);
  const scalpPreviewHash = accountHashOf('0x' + 'cd'.repeat(20));
  store.addEntropyFeeSnapshot({ accountHash: scalpPreviewHash, at: now - 300_000, userCrossRate: 0.00045, userAddRate: 0.00015, referralDiscount: 0.04, stakingDiscount: 0, hypePriceUsd: 66.12, assumedFeeBps: 0.2 });
  store.upsertEntropyFills([{
    accountHash: scalpPreviewHash, tid: 91001, oid: 81001, cloid: '0x00000000000000000000000000000011',
    time: now - 1_785_000, coin: 'io:SNDK', side: 'A', dir: 'Close Long', crossed: true, px: 61.14, sz: 8.2,
    notionalUsd: 501.348, feeUsd: 0.043316, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: 0.984,
    livePositionId: 'preview-scalp-1', livePurpose: 'flip', assumedFeeBps: -0.2592, catalogFeeBps: 0.9,
    deployerFeeScale: 1, growthMode: 'enabled', hlCrossRate: 0.00045, hlReferralDiscount: 0.04,
    hlStakingDiscount: 0, hypePriceUsd: 66.12, recordedAt: now - 1_780_000,
  }]);
  // 返佣对账凭证预览（docs/varlighter.md 第 14 节）：两天前的两笔成交落在「now−3 天 → now−1 小时」这类已结束的结算期里；
  // 覆盖起点设在 4 天前、游标推到 1 分钟前，所以该期显示「成交已采全」，期初早于 4 天前的期显示「期初覆盖未知」。
  const previewFill = { accountHash: previewHash, cloid: null, coin: 'io:NVDA', side: 'B' as const, dir: 'Open Long', crossed: true, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: 0, livePositionId: null, livePurpose: null, assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', hlCrossRate: 0.00045, hlReferralDiscount: 0.04, hlStakingDiscount: 0 };
  store.upsertEntropyFills([
    { ...previewFill, tid: 90011, oid: 80011, time: now - 2 * 86_400_000, px: 180, sz: 3, notionalUsd: 540, feeUsd: 0.05, hypePriceUsd: 64.5, recordedAt: now - 2 * 86_400_000 + 10_000 },
    { ...previewFill, tid: 90012, oid: 80012, time: now - 2 * 86_400_000 + 900_000, side: 'A', dir: 'Close Long', px: 180.5, sz: 3, notionalUsd: 541.5, feeUsd: 0.0375, closedPnl: 1.5, hypePriceUsd: 64.5, recordedAt: now - 2 * 86_400_000 + 910_000 },
  ]);
  store.setState(ENTROPY_COST_SYNC_KEY, {
    [previewHash]: { cursorMs: now - 60_000, lastSyncAt: now - 60_000, lastOkAt: now - 60_000, incomplete: false, error: null, coveredFromMs: now - 4 * 86_400_000 },
    [scalpPreviewHash]: { cursorMs: now - 60_000, lastSyncAt: now - 60_000, lastOkAt: now - 60_000, incomplete: false, error: null, coveredFromMs: now - 4 * 86_400_000 },
  }, now);
  // 下单测速历史预览：模拟 Entropy 统一账户（高延时）vs 手动分账（低延时）vs Lighter 主网。
  const buildPreviewBenchRun = (
    id: string,
    venue: 'entropy' | 'lighter' | 'rh',
    venueName: string,
    agoMs: number,
    infoRttMs: number,
    accountMode: string | null,
    accountModeLabel: string | null,
    privateWsSubscribed: boolean | null,
    note: string,
    samples: readonly { httpMs: number; totalMs: number; source: 'sync' | 'ws' | 'rest' }[],
  ): OrderBenchRunView => {
    const startedAt = now - agoMs;
    const baseClientId = 2 ** 46 + Math.floor(agoMs / 1000);
    const probes: OrderBenchProbeView[] = samples.map((s, idx) => {
      const clientId = baseClientId + idx + 1;
      return {
        seq: idx + 1,
        sentAt: startedAt + idx * 1_500,
        clientId,
        cloid: venue === 'entropy' ? cloidOf(clientId) : null,
        bid: 182.1,
        ask: 182.2,
        limit: 176.64,
        qty: 0.07,
        notionalUsd: 12.36,
        prepMs: 6,
        httpMs: s.httpMs,
        totalMs: s.totalMs + 3,
        confirmSource: s.source,
        classification: 'ok',
        status: venue === 'entropy' ? '未成交：Order could not immediately match' : '交易所撤销：canceled-too-much-slippage',
      };
    });
    return {
      id,
      venue,
      venueName,
      symbol: 'NVDA',
      method: 'far_ioc',
      count: samples.length,
      intervalMs: 1_500,
      offsetBps: 300,
      note,
      status: 'completed',
      startedAt,
      finishedAt: startedAt + samples.length * 1_500 + 400,
      infoRttMs,
      setupMs: infoRttMs + 4,
      accountMode,
      accountModeLabel,
      privateWsSubscribed,
      unexpectedFill: false,
      unknownOutcome: false,
      error: null,
      summary: summarizeBenchProbes(probes),
      probes,
    };
  };
  const previewAloProbes: OrderBenchProbeView[] = [
    { placeAckMs: 632, cancelAckMs: 575, placeSendToChainMs: 418, placeChainToAckMs: 214, cancelSendToChainMs: 366, cancelChainToAckMs: 209 },
    { placeAckMs: 604, cancelAckMs: 552, placeSendToChainMs: 396, placeChainToAckMs: 208, cancelSendToChainMs: 350, cancelChainToAckMs: 202 },
    { placeAckMs: 618, cancelAckMs: 564, placeSendToChainMs: 407, placeChainToAckMs: 211, cancelSendToChainMs: 358, cancelChainToAckMs: 206 },
  ].map((s, idx) => {
    const startedAt = now - 240_000;
    const sentAt = startedAt + idx * 1_500;
    const clientId = 2 ** 46 + 100 + idx + 1;
    const cancelSendAt = sentAt + s.placeAckMs + 300;
    return {
      seq: idx + 1,
      sentAt,
      clientId,
      cloid: cloidOf(clientId),
      bid: 182.1,
      ask: 182.2,
      limit: 176.64,
      qty: 0.07,
      notionalUsd: 12.36,
      prepMs: 6,
      httpMs: s.placeAckMs,
      totalMs: s.placeAckMs + 6,
      confirmSource: 'sync',
      submitTransport: 'ws',
      classification: 'ok',
      status: '已挂入簿并撤单',
      oid: 901000 + idx + 1,
      placeSendAt: sentAt,
      placeAckAt: sentAt + s.placeAckMs,
      placePrepMs: 6,
      placeAckMs: s.placeAckMs,
      cancelSendAt,
      cancelAckAt: cancelSendAt + s.cancelAckMs,
      cancelPrepMs: 5,
      cancelAckMs: s.cancelAckMs,
      cancelAttempts: 1,
      placeChainAt: sentAt + s.placeSendToChainMs,
      cancelChainAt: cancelSendAt + s.cancelSendToChainMs,
      placeSendToChainMs: s.placeSendToChainMs,
      placeChainToAckMs: s.placeChainToAckMs,
      cancelSendToChainMs: s.cancelSendToChainMs,
      cancelChainToAckMs: s.cancelChainToAckMs,
      chainStatus: 'canceled',
    };
  });
  const previewBenchHistory: OrderBenchRunView[] = [
    {
      id: 'preview-ob-alo-1',
      venue: 'entropy',
      venueName: 'Entropy',
      symbol: 'NVDA',
      method: 'far_alo_cancel',
      cancelDelayMs: 300,
      count: previewAloProbes.length,
      intervalMs: 1_500,
      offsetBps: 300,
      note: 'Entropy 远价 ALO 挂撤实测（预览）',
      status: 'completed',
      startedAt: now - 240_000,
      finishedAt: now - 234_000,
      infoRttMs: 21,
      setupMs: 26,
      accountMode: 'default',
      accountModeLabel: '手动分账（default）',
      privateWsSubscribed: null,
      entropyWsReady: true,
      unexpectedFill: false,
      unknownOutcome: false,
      error: null,
      summary: summarizeBenchProbes(previewAloProbes, 'far_alo_cancel'),
      probes: previewAloProbes,
    },
    buildPreviewBenchRun('preview-ob-1', 'entropy', 'Entropy', 600_000, 21, 'unifiedAccount', '统一账户（unifiedAccount）', null, '统一账户切换前（预览对照）', [
      { httpMs: 846, totalMs: 851, source: 'sync' },
      { httpMs: 744, totalMs: 748, source: 'sync' },
      { httpMs: 755, totalMs: 759, source: 'sync' },
      { httpMs: 728, totalMs: 732, source: 'sync' },
      { httpMs: 763, totalMs: 768, source: 'sync' },
    ]),
    buildPreviewBenchRun('preview-ob-2', 'entropy', 'Entropy', 1_800_000, 20, 'default', '手动分账（default）', null, '切换手动模式后（预览对照）', [
      { httpMs: 311, totalMs: 315, source: 'sync' },
      { httpMs: 244, totalMs: 248, source: 'sync' },
      { httpMs: 252, totalMs: 256, source: 'sync' },
      { httpMs: 237, totalMs: 241, source: 'sync' },
      { httpMs: 258, totalMs: 262, source: 'sync' },
    ]),
    buildPreviewBenchRun('preview-ob-3', 'lighter', 'Lighter', 2_700_000, 19, null, null, true, 'Lighter 主网参照（预览）', [
      { httpMs: 42, totalMs: 185, source: 'ws' },
      { httpMs: 41, totalMs: 162, source: 'ws' },
      { httpMs: 43, totalMs: 169, source: 'ws' },
      { httpMs: 44, totalMs: 171, source: 'ws' },
      { httpMs: 42, totalMs: 158, source: 'ws' },
    ]),
  ];
  store.setState(ORDER_BENCH_HISTORY_KEY, previewBenchHistory, now);
  store.close();
}

// 预写入领先测速独立数据库（lead.sqlite）：启用常驻标的 NVDA（BN 美股 / HL xyz / BN 合约 -> 三 DEX 场所），并预置 12 小时历史事件与近端 100ms 网格变化点，便于页面立即检验排行与三图。
{
  const leadStore = openLeadStore(join(dir, LEAD_DB_FILE));
  const nvdaConfig = {
    symbol: 'NVDA',
    leads: { binance_equity: 'NVDA', hl_xyz: 'xyz:NVDA', binance_perp: 'NVDAUSDT' },
    targets: { lighter: 'NVDA', rh: 'NVDA', entropy: 'NVDA' },
    ...DEFAULT_LEAD_WATCHER_PARAMS,
  };
  const runStart = now - 12 * 3_600_000;
  leadStore.upsertWatcher(nvdaConfig, true, runStart);
  const runId = leadStore.startRun('NVDA', runStart, nvdaConfig);
  const seedEvents: PersistLeadEvent[] = [];
  const leadOffsets = [
    { source: 'binance_equity' as const, shiftMs: 110 },
    { source: 'hl_xyz' as const, shiftMs: 40 },
    { source: 'binance_perp' as const, shiftMs: 0 },
  ];
  for (let i = 0; i < 12; i++) {
    const slotBase = now - (12 - i) * 3_300_000;
    for (let j = 0; j < leadOffsets.length; j++) {
      const { source, shiftMs } = leadOffsets[j]!;
      const at = slotBase + j * 45_000;
      const dir = ((i + j) % 2 === 0 ? 1 : -1) as 1 | -1;
      const baseMid = 182.1 + i * 0.05;
      const moveBps = 5.2 + (j % 2) * 0.8;
      seedEvents.push({
        symbol: 'NVDA',
        runId,
        leadSource: source,
        at,
        direction: dir,
        baseMid,
        triggerMid: baseMid * (1 + dir * moveBps / 10_000),
        moveBps,
        thresholdBps: nvdaConfig.thresholdBps,
        followBps: nvdaConfig.thresholdBps * nvdaConfig.followRatio,
        venues: {
          entropy: { status: 'followed', lagMs: 140 + shiftMs, maxMoveBps: moveBps * 0.9 },
          lighter: { status: 'followed', lagMs: 220 + shiftMs, maxMoveBps: moveBps * 0.85 },
          rh: { status: 'followed', lagMs: 420 + shiftMs, maxMoveBps: moveBps * 0.78 },
        },
      });
    }
  }
  const seedGrid: PersistLeadGrid[] = [];
  const gridStart = Math.floor((now - 180_000) / LEAD_GRID_STEP_MS) * LEAD_GRID_STEP_MS;
  const gridEnd = Math.floor((now - 65_000) / LEAD_GRID_STEP_MS) * LEAD_GRID_STEP_MS;
  const allSeedSources: Array<{ source: PersistLeadGrid['source']; lagMs: number }> = [
    { source: 'binance_equity', lagMs: -110 },
    { source: 'hl_xyz', lagMs: -40 },
    { source: 'binance_perp', lagMs: 0 },
    { source: 'entropy', lagMs: 140 },
    { source: 'lighter', lagMs: 220 },
    { source: 'rh', lagMs: 420 },
  ];
  const lastGridVal = new Map<PersistLeadGrid['source'], string>();
  for (let t = gridStart; t <= gridEnd; t += LEAD_GRID_STEP_MS) {
    const gridIdx = Math.floor((t - gridStart) / LEAD_GRID_STEP_MS);
    for (const { source, lagMs } of allSeedSources) {
      const pulse = leadPulseBps(t - lagMs);
      const mid = Number((182.25 * (1 + (pulse + 1.5 * Math.sin(t / 40_000)) / 10_000)).toFixed(4));
      const key = `${mid}`;
      if (lastGridVal.get(source) !== key || gridIdx % 300 === 0) {
        lastGridVal.set(source, key);
        seedGrid.push({ symbol: 'NVDA', at: t, source, runId, gridIdx, segId: 1, mid });
      }
    }
  }
  leadStore.flushBatch(seedEvents, seedGrid);
  leadStore.endRun(runId, gridEnd + LEAD_GRID_STEP_MS);
  leadStore.close();
}

// 预写入逐笔录制库（ticks.sqlite，第 30 节）：主网与 Entropy 的 NVDA 最近 6 小时，Entropy 比主网晚约 600 毫秒跟上，供剥头皮回测预览（第 35 节）。
{
  const ticks = openTickStore(join(dir, TICK_DB_FILE));
  let seed = 7, mid = 182.25;
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
  const lead: [number, number][] = [];
  for (let t = now - 6 * 3_600_000; t < now - 1_000; t += 200) {
    const jump = random() < 0.01 ? (random() < 0.5 ? -1 : 1) * (8 + random() * 15) : (random() - 0.5) * 1.2;
    mid = Number((mid * (1 + jump / 10_000)).toFixed(3));
    lead.push([t, mid]);
  }
  const rows: [string, number, number, number, (number | null)?, (number | null)?, number?][] = [];
  const quote = (value: number, lagged: number): [number, number] => [Number((value - 0.01).toFixed(3)), Number((lagged + 0.01).toFixed(3))];
  for (const [t, value] of lead) rows.push(['lighter:NVDA', t * TICK_SEQ, ...quote(value, value)]);
  for (const [t, value] of lead) rows.push(['binance:NVDAUSDT', t * TICK_SEQ, ...quote(value, value), 12.5, 8.2]);
  for (const [t, value] of lead) { const late = value * (1 + (random() - 0.5) * 0.6 / 10_000); rows.push(['entropy:NVDA', (t + 600) * TICK_SEQ, ...quote(late, late), null, null, t + 330]); } // 区块时间比本机接收早 270 毫秒（第 64 节）
  ticks.appendTicks(rows);
  ticks.close();
}

/** 替身 WebSocket 的公共部分。 */
abstract class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  private timer: ReturnType<typeof setInterval>;
  constructor(tickMs = 1_000) {
    setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 30);
    this.timer = setInterval(() => { if (this.readyState === 1) this.tick(); }, tickMs);
  }
  protected push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  protected abstract tick(): void;
  abstract send(data: string): void;
  close() { this.readyState = 3; clearInterval(this.timer); this.onclose?.({}); }
}
// 替身 Binance 行情流（perp bookTicker / spot 无 e 字段 bookTicker / equity @quote）：按领先偏移推送变化。
const sharedPerpState = new Map<string, { bid: string; u: number }>();
let sharedPerpSeq = 1;
class FakeBinance extends FakeSocket {
  private readonly subs = new Set<string>();
  private readonly mode: 'perp' | 'spot' | 'equity';
  private updateId = 1;
  private lastBid = new Map<string, string>();
  constructor(mode: 'perp' | 'spot' | 'equity' = 'perp') { super(50); this.mode = mode; }
  private resolveMarket(streamSym: string): Market | null {
    const base = streamSym.replace(/(USDT|USDC)$/i, '').toUpperCase();
    return bySymbol.get(base) ?? (base === 'ANT' ? bySymbol.get('AAPL') ?? null : null);
  }
  protected tick() {
    const shiftMs = this.mode === 'equity' ? 110 : this.mode === 'spot' ? -20 : 0;
    for (const stream of this.subs) {
      const sym = stream.replace(/@(bookTicker|quote)$/i, '').toUpperCase();
      const market = this.resolveMarket(sym);
      if (!market) continue;
      const top = leadTopOf(market, shiftMs);
      const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
      if (this.lastBid.get(sym) === b) continue;
      this.lastBid.set(sym, b);
      const now = Date.now();
      if (this.mode === 'equity') {
        this.push({ e: 'quote', u: ++this.updateId, s: sym, bp: b, bs: '5.0', ap: a, as: '5.0', T: now - 3, E: now });
      } else if (this.mode === 'spot') {
        this.push({ u: ++this.updateId, s: sym, b, B: '5.0', a, A: '5.0' });
      } else {
        let shared = sharedPerpState.get(sym);
        if (!shared || shared.bid !== b) {
          shared = { bid: b, u: ++sharedPerpSeq };
          sharedPerpState.set(sym, shared);
        }
        this.push({ e: 'bookTicker', u: shared.u, s: sym, b, B: '5.0', a, A: '5.0', T: now - 12, E: now - 4 });
      }
    }
  }
  send(data: string) {
    const msg = JSON.parse(data) as { method?: string; params?: string[]; id?: number };
    if (msg.method === 'SUBSCRIBE' && Array.isArray(msg.params)) {
      for (const p of msg.params) this.subs.add(p);
      this.push({ result: null, id: msg.id });
    } else if (msg.method === 'UNSUBSCRIBE' && Array.isArray(msg.params)) {
      for (const p of msg.params) this.subs.delete(p);
      this.push({ result: null, id: msg.id });
    } else if (msg.method === 'LIST_SUBSCRIPTIONS') {
      this.push({ result: [...this.subs], id: msg.id });
    }
  }
}
// 替身 Arcus 永续参考腿（bbo 频道）。
class FakeArcus extends FakeSocket {
  private readonly subs = new Set<string>();
  private readonly lastBid = new Map<string, string>();
  constructor() { super(80); }
  private topFor(marketId: string) {
    const base = marketId.replace(/-USD$/i, '').toUpperCase();
    const market = bySymbol.get(base);
    return market ? leadTopOf(market, -5) : null;
  }
  protected tick() {
    for (const marketId of this.subs) {
      const top = this.topFor(marketId);
      if (!top) continue;
      const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
      if (this.lastBid.get(marketId) === b) continue;
      this.lastBid.set(marketId, b);
      this.push({
        type: 'channel_data', channel: 'bbo', id: marketId,
        contents: { bestBid: { price: b, size: '5.0' }, bestAsk: { price: a, size: '5.0' }, timestamp: Date.now() * 1000 },
      });
    }
  }
  send(data: string) {
    const msg = JSON.parse(data) as { type?: string; channel?: string; id?: string };
    if (msg.type === 'ping') { this.push({ type: 'pong' }); return; }
    if (msg.type === 'subscribe' && msg.channel === 'bbo' && typeof msg.id === 'string') {
      const id = msg.id.toUpperCase();
      this.subs.add(id);
      const top = this.topFor(id);
      if (top) {
        const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
        this.lastBid.set(id, b);
        this.push({
          type: 'subscribed', channel: 'bbo', id,
          contents: { bestBid: { price: b, size: '5.0' }, bestAsk: { price: a, size: '5.0' }, timestamp: Date.now() * 1000 },
        });
      }
      return;
    }
    if (msg.type === 'unsubscribe' && msg.channel === 'bbo' && typeof msg.id === 'string') {
      const id = msg.id.toUpperCase();
      this.subs.delete(id);
      this.lastBid.delete(id);
      this.push({ type: 'unsubscribed', channel: 'bbo', id });
    }
  }
}
class FakeCoinbase extends FakeSocket {
  private readonly subs = new Set<string>();
  private readonly lastBid = new Map<string, string>();
  constructor() { super(50); }
  protected tick() {
    const ts = new Date().toISOString();
    for (const pid of this.subs) {
      const base = pid.split('-')[0] ?? '';
      const market = bySymbol.get(base);
      if (!market) continue;
      const top = leadTopOf(market, 25);
      const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
      if (this.lastBid.get(pid) === b) continue;
      this.lastBid.set(pid, b);
      this.push({ channel: 'ticker', timestamp: ts, events: [{ tickers: [{ product_id: pid, best_bid: b, best_ask: a }] }] });
    }
  }
  send(data: string) {
    const msg = JSON.parse(data) as { channel?: string; product_ids?: string[] };
    if (msg.channel === 'ticker' && Array.isArray(msg.product_ids)) for (const pid of msg.product_ids) this.subs.add(pid);
  }
}
class FakeOkx extends FakeSocket {
  private readonly subs = new Set<string>();
  private readonly lastBid = new Map<string, string>();
  constructor() { super(50); }
  protected tick() {
    for (const instId of this.subs) {
      const base = instId.split('-')[0] ?? '';
      const market = bySymbol.get(base);
      if (!market) continue;
      const top = leadTopOf(market, -10);
      const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
      if (this.lastBid.get(instId) === b) continue;
      this.lastBid.set(instId, b);
      this.push({ arg: { channel: 'bbo-tbt', instId }, data: [{ bids: [[b, '10']], asks: [[a, '10']], ts: String(Date.now()) }] });
    }
  }
  send(data: string) {
    if (data === 'ping') { this.onmessage?.({ data: 'pong' }); return; }
    const msg = JSON.parse(data) as { op?: string; args?: { channel?: string; instId?: string }[] };
    if (msg.op === 'subscribe' && Array.isArray(msg.args)) {
      for (const a of msg.args) if (a.instId) this.subs.add(a.instId);
    }
  }
}
class FakeBybit extends FakeSocket {
  private readonly subs = new Map<string, number>();
  private readonly lastBid = new Map<string, string>();
  constructor() { super(50); }
  private marketOf(topic: string) {
    const sym = topic.replace(/^orderbook\.1\./, '');
    return { sym, market: bySymbol.get(sym.replace(/(USDT|USDC)$/i, '')) ?? null };
  }
  protected tick() {
    for (const [topic, u] of this.subs) {
      const { sym, market } = this.marketOf(topic);
      if (!market) continue;
      const top = leadTopOf(market, -15);
      const b = top.bid.toFixed(4), a = top.ask.toFixed(4);
      if (this.lastBid.get(topic) === b) continue;
      this.lastBid.set(topic, b);
      this.subs.set(topic, u + 1);
      this.push({ topic, type: 'delta', ts: Date.now(), data: { s: sym, b: [[b, '10']], a: [[a, '10']], u: u + 1 } });
    }
  }
  send(data: string) {
    const msg = JSON.parse(data) as { op?: string; args?: string[] };
    if (msg.op === 'ping') { this.push({ op: 'pong' }); return; }
    if (msg.op === 'subscribe' && Array.isArray(msg.args)) {
      for (const topic of msg.args) {
        const { sym, market } = this.marketOf(topic);
        this.subs.set(topic, 1);
        if (!market) continue;
        const top = leadTopOf(market, -15);
        this.push({ topic, type: 'snapshot', ts: Date.now(), data: { s: sym, b: [[top.bid.toFixed(4), '10']], a: [[top.ask.toFixed(4), '10']], u: 1 } });
      }
    }
  }
}
function topOf(market: Market, venue: LiveVenue) {
  const t = Date.now(), price = liveMid(market, venue, step(market, Math.floor(t / 60_000) * 60_000).price, t), spread = half(price, crypto(market) ? 1 : 3);
  return { bid: price - spread, ask: price + spread, price };
}
/** Lighter 一个市场的五档盘口（价、量）。 */
function lighterLevels(market: Market, venue: LiveVenue): { bids: { price: string; size: string }[]; asks: { price: string; size: string }[] } {
  const top = topOf(market, venue), size = (40_000 / top.price).toFixed(4);
  const levels = (side: 1 | -1, from: number) => [0, 1, 2, 3, 4].map(level => ({ price: (from + side * half(top.price, level * 1.5)).toFixed(4), size }));
  return { bids: levels(-1, top.bid), asks: levels(1, top.ask) };
}
// 替身 Lighter 行情流：每秒推一次本场所全市场一档；订阅了盘口的市场先给快照，之后每秒推增量（删旧档、加新档，nonce 相连）。
class FakeLighter extends FakeSocket {
  private readonly venue: LiveVenue;
  private readonly books = new Map<number, { levels: ReturnType<typeof lighterLevels>; nonce: number }>();
  private readonly tickers = new Set<number>();
  private lastStatsAt = 0;
  constructor(venue: LiveVenue) { super(100); this.venue = venue; }
  private stats() {
    return Object.fromEntries(onVenue(this.venue).map(({ market, id }) => { const top = topOf(market, this.venue); return [id, { market_id: id, symbol: market.symbol, best_bid_price: top.bid.toFixed(4), best_ask_price: top.ask.toFixed(4), mark_price: top.price.toFixed(4), index_price: top.price.toFixed(4), current_funding_rate: '0.0005' }]; }));
  }
  protected tick() {
    const now = Date.now();
    if (now - this.lastStatsAt >= 1_000) {
      this.lastStatsAt = now;
      this.push({ type: 'update/market_stats', channel: 'market_stats:all', market_stats: this.stats() });
    }
    for (const id of this.tickers) {
      const found = onVenue(this.venue).find(item => item.id === id);
      if (!found) continue;
      const top = topOf(found.market, this.venue);
      this.push({ type: 'update/ticker', channel: `ticker:${id}`, ticker: { best_bid: { price: top.bid.toFixed(4), size: '25.0' }, best_ask: { price: top.ask.toFixed(4), size: '25.0' } }, timestamp: now * 1000 });
    }
    for (const [id, book] of this.books) {
      const found = onVenue(this.venue).find(item => item.id === id);
      if (!found) continue;
      const next = lighterLevels(found.market, this.venue);
      if (next.bids[0]?.price === book.levels.bids[0]?.price && next.asks[0]?.price === book.levels.asks[0]?.price) continue;
      const diff = (old: { price: string }[], fresh: { price: string; size: string }[]) => [...old.filter(level => !fresh.some(item => item.price === level.price)).map(level => ({ price: level.price, size: '0.0000' })), ...fresh];
      this.push({ type: 'update/order_book', channel: `order_book:${id}`, order_book: { code: 0, bids: diff(book.levels.bids, next.bids), asks: diff(book.levels.asks, next.asks), begin_nonce: book.nonce, nonce: book.nonce + 1, last_updated_at: now * 1000 } });
      this.books.set(id, { levels: next, nonce: book.nonce + 1 });
    }
  }
  send(data: string) {
    const message = JSON.parse(data) as { type: string; channel?: string };
    if (message.type === 'ping') { this.push({ type: 'pong' }); return; }
    if (message.type === 'subscribe' && message.channel === 'market_stats/all') this.push({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: this.stats() });
    if (message.type === 'subscribe' && message.channel?.startsWith('account_all_orders/')) {
      this.push({ type: 'subscribed/account_all_orders', channel: message.channel.replace('/', ':'), orders: {} });
      return;
    }
    const tickerMatch = /^ticker\/(\d+)$/.exec(message.channel ?? '');
    if (tickerMatch) {
      const id = Number(tickerMatch[1]);
      if (message.type === 'unsubscribe') { this.tickers.delete(id); return; }
      const found = onVenue(this.venue).find(item => item.id === id);
      if (message.type === 'subscribe' && found) {
        this.tickers.add(id);
        const top = topOf(found.market, this.venue);
        this.push({ type: 'subscribed/ticker', channel: `ticker:${id}`, ticker: { best_bid: { price: top.bid.toFixed(4), size: '25.0' }, best_ask: { price: top.ask.toFixed(4), size: '25.0' } }, timestamp: Date.now() * 1000 });
      }
      return;
    }
    const book = /^order_book\/(\d+)$/.exec(message.channel ?? '');
    if (!book) return;
    const id = Number(book[1]);
    if (message.type === 'unsubscribe') { this.books.delete(id); return; }
    const found = onVenue(this.venue).find(item => item.id === id);
    if (message.type !== 'subscribe' || !found) return;
    const levels = lighterLevels(found.market, this.venue);
    this.books.set(id, { levels, nonce: 1 });
    this.push({ type: 'subscribed/order_book', channel: `order_book:${id}`, order_book: { code: 0, ...levels, nonce: 1, last_updated_at: Date.now() * 1000 } });
  }
}
// 替身 Entropy（Hyperliquid）行情流：按订阅每秒推 bbo、activeAssetCtx 与 l2Book，l2Book 的 post 立即回应，ping 回 pong。
class FakeEntropy extends FakeSocket {
  private readonly subscriptions = new Set<string>();
  private lastSlowAt = 0;
  private readonly lastBbo = new Map<string, string>();
  constructor() { super(50); }
  protected tick() {
    const now = Date.now();
    const sendSlow = now - this.lastSlowAt >= 1_000;
    if (sendSlow) this.lastSlowAt = now;
    for (const key of this.subscriptions) {
      const [type, coin] = key.split('|') as [string, string], found = entropyMarket(coin);
      if (!found) continue;
      const top = coin.startsWith('xyz:') ? leadTopOf(found, 40) : topOf(found, 'entropy');
      const midPx = 'price' in top ? top.price : top.mid;
      if (type === 'bbo') {
        const px = top.bid.toFixed(3);
        if (this.lastBbo.get(coin) === px) continue;
        this.lastBbo.set(coin, px);
        this.push({ channel: 'bbo', data: { coin, time: now, bbo: [{ px, sz: '50', n: 3 }, { px: top.ask.toFixed(3), sz: '50', n: 2 }] } });
      }
      if (sendSlow && type === 'activeAssetCtx') this.push({ channel: 'activeAssetCtx', data: { coin, ctx: { markPx: midPx.toFixed(3), oraclePx: (midPx * 0.9998).toFixed(3), funding: '0.0000125', openInterest: '1000' } } });
      if (sendSlow && type === 'l2Book') this.push({ channel: 'l2Book', data: l2Book(coin) });
    }
  }
  send(data: string) {
    const message = JSON.parse(data) as { method: string; id?: number; subscription?: { type: string; coin: string }; request?: { payload: { coin: string } } };
    if (message.method === 'subscribe' && message.subscription) { this.subscriptions.add(`${message.subscription.type}|${message.subscription.coin}`); this.push({ channel: 'subscriptionResponse', data: message }); }
    if (message.method === 'unsubscribe' && message.subscription) this.subscriptions.delete(`${message.subscription.type}|${message.subscription.coin}`);
    if (message.method === 'ping') this.push({ channel: 'pong' });
    if (message.method === 'post' && message.request) this.push({ channel: 'post', data: { id: message.id, response: { type: 'info', payload: { type: 'l2Book', data: l2Book(message.request.payload.coin) } } } });
  }
}
const entropyMarket = (coin: string) => {
  const isXyz = coin.startsWith('xyz:');
  const sym = isXyz || coin.startsWith('io:') ? coin.split(':').slice(1).join(':') : '';
  const market = sym ? bySymbol.get(sym) : undefined;
  return market && venueItem(market, isXyz ? 'xyz' : 'entropy') ? market : null;
};
function l2Book(coin: string) {
  const found = entropyMarket(coin);
  if (!found) return null;
  const top = coin.startsWith('xyz:') ? leadTopOf(found, 40) : topOf(found, 'entropy');
  const mid = 'price' in top ? top.price : top.mid;
  const size = (40_000 / mid).toFixed(2);
  const levels = (side: 1 | -1, from: number) => [0, 1, 2, 3, 4].map(level => ({ px: (from + side * half(mid, level * 1.5)).toFixed(3), sz: size, n: 2 }));
  return { coin, time: Date.now(), levels: [levels(-1, top.bid), levels(1, top.ask)] };
}

// 替身 Var 公开行情与各场所的目录（盘口走上面的替身行情流）。Var 报价时刻比收到时早 20 秒，与真实接口的缓存相近。
const venueOfUrl = (url: string): LiveVenue => url.includes('hyperliquid') ? 'entropy' : url.includes('api.rh.lighter.xyz') ? 'rh' : 'lighter';
// 替身场所账户（docs/dexspread.md 12.13）：主网资金够、RH 不足 100、Entropy 有一笔持仓，准备页的两项各有内容可看。
const PREVIEW_ACCOUNTS = {
  lighter: { accountIndex: 1001 },
  rh: { accountIndex: 2002 },
  entropy: { address: '0x' + 'ab'.repeat(20) },
  entropy_scalp: { address: '0x' + 'cd'.repeat(20) },
};
const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  const tNow = Date.now();
  if (url.includes('api.arcus.xyz/v1/markets')) {
    return Response.json({
      markets: MARKETS.filter(m => m.symbol !== 'SPCX' && m.symbol !== 'OPENAI').map((m, idx) => ({
        marketId: idx + 1,
        marketDisplayName: `${m.symbol}-USD`,
        baseAsset: m.symbol,
        quoteAsset: 'USD',
        type: 'PERPETUAL',
        status: 'ONLINE',
        markPrice: String(leadTopOf(m, -5).mid),
      })),
    });
  }
  if (url.includes('fapi.binance.com/fapi/v1/exchangeInfo')) {
    return Response.json({
      symbols: MARKETS.filter(m => m.symbol !== 'SPCX' && m.symbol !== 'OPENAI').map(m => ({
        symbol: `${m.symbol}USDT`,
        baseAsset: m.symbol,
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        contractType: crypto(m) ? 'PERPETUAL' : 'TRADIFI_PERPETUAL',
        underlyingType: crypto(m) ? 'COIN' : 'EQUITY',
        status: 'TRADING',
      })),
    });
  }
  if (url.includes('fapi.binance.com/fapi/v1/time')) return Response.json({ serverTime: tNow + 12 });
  if (url.includes('data-api.binance.vision/api/v3/ticker/bookTicker')) {
    return Response.json(MARKETS.filter(m => crypto(m)).map(m => {
      const top = leadTopOf(m, -20);
      return { symbol: `${m.symbol}USDT`, bidPrice: top.bid.toFixed(4), bidQty: '5', askPrice: top.ask.toFixed(4), askQty: '5' };
    }));
  }
  if (url.includes('okx.com/api/v5/public/instruments')) {
    return Response.json({
      code: '0',
      data: MARKETS.filter(m => m.symbol !== 'SPCX' && m.symbol !== 'OPENAI').map(m => ({
        instType: 'SWAP',
        state: 'live',
        settleCcy: 'USDT',
        instId: `${m.symbol}-USDT-SWAP`,
      })),
    });
  }
  if (url.includes('bybit.com/v5/market/instruments-info')) {
    return Response.json({
      retCode: 0,
      result: {
        list: MARKETS.filter(m => crypto(m)).map(m => ({
          symbol: `${m.symbol}USDT`,
          baseCoin: m.symbol,
          quoteCoin: 'USDT',
          contractType: 'LinearPerpetual',
          status: 'Trading',
        })),
      },
    });
  }
  if (url.includes('exchange.coinbase.com/products')) {
    return Response.json(MARKETS.filter(m => crypto(m)).map(m => ({
      id: `${m.symbol}-USD`,
      base_currency: m.symbol,
      quote_currency: 'USD',
      status: 'online',
      trading_disabled: false,
      cancel_only: false,
    })));
  }
  if (url.includes('/api/v1/account')) {
    const rh = venueOfUrl(url) === 'rh';
    return Response.json({ code: 200, accounts: [{ account_index: rh ? 2002 : 1001, collateral: rh ? '60.00' : '300.25', available_balance: rh ? '60.00' : '250.50',
      total_asset_value: rh ? '60.00' : '302.15',
      assets: rh ? [{ symbol: 'USDG', balance: '60.00', locked_balance: '0' }] : [{ symbol: 'USDC', balance: '300.25', locked_balance: '12.50' }],
      positions: rh ? [] : [{ market_id: 0, symbol: 'ETH', sign: 1, position: '0.0100', avg_entry_price: '3460.00', position_value: '36.50', unrealized_pnl: '1.90', realized_pnl: '4.25', initial_margin_fraction: '10.00', liquidation_price: '2150.00', margin_mode: 0, allocated_margin: '3.65' }] }] });
  }
  if (url.includes('/api/v1/trades')) {
    return Response.json({ code: 200, trades: [
      { trade_id: 901, market_id: 0, market_symbol: 'ETH', size: '0.0100', price: '3460.00', usd_amount: '34.60', bid_account_id: 1001, ask_account_id: 55, is_maker_ask: true, taker_fee: '0', maker_fee: '0', timestamp: tNow - 7_200_000 },
      { trade_id: 902, market_id: 110, market_symbol: 'NVDA', size: '0.50', price: '182.31', usd_amount: '91.155', bid_account_id: 88, ask_account_id: 1001, is_maker_ask: false, taker_fee: '0', maker_fee: '0', timestamp: tNow - 3_600_000 },
    ] });
  }
  if (url.includes('/api/v1/positionFunding')) {
    return Response.json({ code: 200, position_fundings: [
      { funding_id: 501, market_id: 0, timestamp: Math.floor((tNow - 3_600_000) / 1000), position_side: 'long', position_size: '0.01', rate: '0.0001', change: '-0.0036' },
    ] });
  }
  if (url.includes('/api/v1/pnl')) {
    return Response.json({ code: 200, pnl: Array.from({ length: 7 }, (_, i) => ({ timestamp: Math.floor((tNow - (6 - i) * 86_400_000) / 1000), trade_pnl: (i === 0 ? 1.2 : (i - 2) * 0.85).toFixed(2) })) });
  }
  if (url.includes('hyperliquid.xyz/info') && typeof init?.body === 'string') {
    const req = JSON.parse(init.body) as { type?: string; dex?: string; user?: string };
    const isScalpUser = req.user?.toLowerCase() === PREVIEW_ACCOUNTS.entropy_scalp.address.toLowerCase();
    if (req.type === 'metaAndAssetCtxs' && req.dex === 'xyz') {
      const listed = onVenue('xyz');
      return Response.json([
        { universe: listed.map(({ market }) => ({ name: `xyz:${market.symbol}`, szDecimals: market.price > 100 ? 2 : 1, maxLeverage: 10, deployerFeeScale: '1.0', growthMode: market.symbol === 'GOLD' ? 'disabled' : 'enabled' })), collateralToken: 0 },
        listed.map(({ market }) => { const mid = leadTopOf(market, 40).mid; return { markPx: mid.toFixed(3), oraclePx: (mid * 0.9998).toFixed(3), funding: '0.000018', openInterest: '1000' }; }),
      ]);
    }
    if (req.type === 'userRole') {
      const mainAgent = addressOf(previewKeysState.entropy!.privateKey).toLowerCase();
      const scalpAgent = addressOf(previewKeysState.entropy_scalp!.privateKey).toLowerCase();
      const who = req.user?.toLowerCase();
      if (who === scalpAgent) return Response.json({ role: 'agent', data: { user: PREVIEW_ACCOUNTS.entropy_scalp.address } });
      if (who === mainAgent) return Response.json({ role: 'agent', data: { user: PREVIEW_ACCOUNTS.entropy.address } });
      return Response.json({ role: 'user', data: {} });
    }
    if (req.type === 'extraAgents') {
      const isScalp = req.user?.toLowerCase() === PREVIEW_ACCOUNTS.entropy_scalp.address.toLowerCase();
      const agent = addressOf((isScalp ? previewKeysState.entropy_scalp : previewKeysState.entropy)!.privateKey);
      return Response.json([{ address: agent, name: 'preview', validUntil: 4_102_444_800_000 }]);
    }
    if (req.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
    if (req.type === 'userAbstraction') return Response.json(isScalpUser ? 'disabled' : 'unifiedAccount');
    if (req.type === 'spotClearinghouseState') {
      if (isScalpUser) return Response.json({ balances: [] });
      return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '512.40', hold: '32.30' }, { coin: 'HYPE', token: 150, total: '0.02', hold: '0' }] });
    }
    if (req.type === 'clearinghouseState') {
      if (isScalpUser) {
        if (req.dex === 'xyz') {
          return Response.json({ marginSummary: { accountValue: '0.0', totalMarginUsed: '0.0' }, withdrawable: '0.0', assetPositions: [] });
        }
        return Response.json({
          marginSummary: { accountValue: '320.50', totalMarginUsed: '24.40' }, withdrawable: '296.10',
          assetPositions: [{ type: 'oneWay', position: { coin: 'io:SNDK', szi: '2.0', positionValue: '122.00', entryPx: '61.00', unrealizedPnl: '0.15', liquidationPx: '40.00', leverage: { type: 'isolated', value: 5 } } }],
        });
      }
      if (req.dex === 'xyz') {
        return Response.json({
          marginSummary: { accountValue: '0.0', totalMarginUsed: '9.10' }, withdrawable: '0.0',
          assetPositions: [{ type: 'oneWay', position: { coin: 'xyz:NVDA', szi: '0.2', positionValue: '36.40', entryPx: '182.10', unrealizedPnl: '0.25', liquidationPx: '120.00', leverage: { type: 'isolated', value: 5 } } }],
        });
      }
      return Response.json({
        marginSummary: { accountValue: '0.0', totalMarginUsed: '18.20' }, withdrawable: '0.0',
        assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '-0.2', positionValue: '36.40', entryPx: '183.50', unrealizedPnl: '0.30', liquidationPx: '240.00', leverage: { type: 'isolated', value: 5 } } }],
      });
    }
    if (req.type === 'userFillsByTime') {
      if (isScalpUser) {
        return Response.json([
          { tid: 201, oid: 800201, coin: 'io:SNDK', px: '61.02', sz: '8.2', side: 'B', dir: 'Open Long', crossed: true, fee: '0.01', feeToken: 'USDC', builderFee: '0', closedPnl: '0.0', time: tNow - 1_800_000 },
          { tid: 202, oid: 800202, coin: 'io:SNDK', px: '61.14', sz: '8.2', side: 'A', dir: 'Close Long', crossed: true, fee: '0.01', feeToken: 'USDC', builderFee: '0', closedPnl: '0.984', time: tNow - 1_785_000 },
        ]);
      }
      return Response.json([
        { tid: 101, oid: 700101, coin: 'io:NVDA', px: '183.50', sz: '0.2', side: 'A', dir: 'Open Short', crossed: true, fee: '0.016', feeToken: 'USDC', builderFee: '0', closedPnl: '0.0', time: tNow - 7_200_000 },
        { tid: 102, oid: 700102, coin: 'io:AAPL', px: '228.40', sz: '0.5', side: 'B', dir: 'Close Short', crossed: true, fee: '0.05', feeToken: 'USDC', builderFee: '0', closedPnl: '1.45', time: tNow - 14_400_000 },
        { tid: 103, oid: 700103, coin: 'xyz:NVDA', px: '182.10', sz: '0.2', side: 'B', dir: 'Open Long', crossed: true, fee: '0.014', feeToken: 'USDC', builderFee: '0', closedPnl: '0.0', time: tNow - 7_200_000 },
        { tid: 999, oid: 700999, coin: 'BTC', px: '98500', sz: '0.1', side: 'B', dir: 'Open Long', crossed: true, fee: '2.5', feeToken: 'USDC', builderFee: '0', closedPnl: '0.0', time: tNow - 10_000_000 },
      ]);
    }
    if (req.type === 'userFunding') {
      if (isScalpUser) {
        return Response.json([
          { time: tNow - 3_600_000, hash: '0x11', delta: { type: 'funding', coin: 'io:SNDK', usdc: '0.005', szi: '2.0', fundingRate: '0.00012' } },
        ]);
      }
      return Response.json([
        { time: tNow - 3_600_000, hash: '0x01', delta: { type: 'funding', coin: 'io:NVDA', usdc: '0.012', szi: '-0.2', fundingRate: '0.00015' } },
        { time: tNow - 3_600_000, hash: '0x03', delta: { type: 'funding', coin: 'xyz:NVDA', usdc: '-0.008', szi: '0.2', fundingRate: '0.00018' } },
        { time: tNow - 7_200_000, hash: '0x02', delta: { type: 'funding', coin: 'BTC', usdc: '-0.95', szi: '0.1', fundingRate: '0.0001' } },
      ]);
    }
    if (req.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0' } });
    if (req.type === 'allMids') return Response.json({ HYPE: '66.12' });
    if (req.type === 'candleSnapshot') return Response.json([]);
  }
  if (url.includes('hyperliquid.xyz/info')) {
    const listed = onVenue('entropy');
    return Response.json([
      { universe: listed.map(({ market }) => ({ name: `io:${market.symbol}`, szDecimals: market.price > 100 ? 2 : 1, maxLeverage: 10, deployerFeeScale: '1.0', growthMode: market.symbol === 'GOLD' ? 'disabled' : 'enabled' })), collateralToken: 0 },
      listed.map(({ market }) => { const mid = liveMid(market, 'entropy', state.get(market.symbol)!.price, Date.now()); return { markPx: mid.toFixed(3), oraclePx: (mid * 0.9998).toFixed(3), funding: '0.0000125', openInterest: '1000' }; }),
    ]);
  }
  if (url.includes('orderBookDetails')) {
    const venue = venueOfUrl(url);
    return Response.json({ code: 200, order_book_details: onVenue(venue).map(({ market, id }) => ({
      symbol: market.symbol, market_id: id, market_type: 'perp', status: 'active', size_decimals: market.price > 1000 ? 5 : 2, price_decimals: market.price > 1000 ? 1 : 3,
      min_base_amount: market.price > 1000 ? '0.0002' : '0.5', min_quote_amount: '10', taker_fee: '0.0000', maker_fee: '0.0000', mark_price: String(topOf(market, venue).price),
    })) });
  }
  const at = Date.now() - 20_000;
  return Response.json({ listings: MARKETS.map(market => {
    const quote = (bid: number, ask: number) => ({ bid: String(bid), ask: String(ask) });
    if (market.symbol === 'OPENAI') {
      const mark = market.price * 7.3;
      return { ticker: market.symbol, name: market.name, mark_price: String(mark), funding_rate: '0.1', funding_interval_s: 28_800, quotes: { updated_at: new Date(at).toISOString(), base: quote(mark * 0.999, mark * 1.001), size_1k: quote(mark * 0.998, mark * 1.002) } };
    }
    const leg = varFields(market, Math.floor(at / 60_000) * 60_000) as Record<string, number>;
    return { ticker: market.symbol, name: market.name, mark_price: String(leg.Mark), funding_rate: String(VAR_FUNDING_ANNUAL(market)), funding_interval_s: 28_800,
      quotes: { updated_at: new Date(at).toISOString(), base: quote(leg.Bid0!, leg.Ask0!), size_1k: quote(leg.Bid1k!, leg.Ask1k!), size_100k: quote(leg.Bid100k!, leg.Ask100k!) } };
  }) });
};

// 与安装后的拓扑一样：DEX 价差服务在本机套接字上（Windows 用命名管道），执行服务只转发（docs/dexspread.md 11.10）。
const socket = process.platform === 'win32' ? `\\\\.\\pipe\\tp-dex-preview-${process.pid}` : join(dir, 'dex.sock');
const connectMockSocket = (url: string): SocketLike => {
  if (url.includes('arcus.xyz')) return new FakeArcus();
  if (url.includes('nbstream.binance.com')) return new FakeBinance('equity');
  // fstream 也含 stream.binance.com 这段文字，要先判断，否则永续流会被当成现货格式（没有 T、E 时刻）。
  if (url.includes('fstream.binance.com')) return new FakeBinance('perp');
  if (url.includes('stream.binance.com')) return new FakeBinance('spot');
  if (url.includes('binance.com')) return new FakeBinance('perp');
  if (url.includes('coinbase.com')) return new FakeCoinbase();
  if (url.includes('okx.com')) return new FakeOkx();
  if (url.includes('bybit.com')) return new FakeBybit();
  return venueOfUrl(url) === 'entropy' ? new FakeEntropy() : new FakeLighter(venueOfUrl(url));
};
// 内存级预览凭据与替身连接器：不写入磁盘也不联网，用于本地走查下单测速与实盘页 UI。
const previewKeysState: LiveKeys = {
  lighter: { accountIndex: PREVIEW_ACCOUNTS.lighter.accountIndex, apiKeyIndex: 4, privateKey: '11'.repeat(40) },
  rh: { accountIndex: PREVIEW_ACCOUNTS.rh.accountIndex, apiKeyIndex: 4, privateKey: '22'.repeat(40) },
  entropy: { address: PREVIEW_ACCOUNTS.entropy.address, privateKey: '0x' + '33'.repeat(32) },
  entropy_scalp: { address: PREVIEW_ACCOUNTS.entropy_scalp.address, privateKey: '0x' + '44'.repeat(32) },
};
const previewLiveKeys: LiveKeysStore = {
  read: () => ({ keys: previewKeysState, problem: null }),
  view: () => ({
    lighter: Boolean(previewKeysState.lighter),
    rh: Boolean(previewKeysState.rh),
    entropy: Boolean(previewKeysState.entropy),
    xyz: Boolean(previewKeysState.xyz),
    entropy_scalp: Boolean(previewKeysState.entropy_scalp),
  }),
  accounts: () => ({
    ...(previewKeysState.lighter ? { lighter: { accountIndex: previewKeysState.lighter.accountIndex } } : {}),
    ...(previewKeysState.rh ? { rh: { accountIndex: previewKeysState.rh.accountIndex } } : {}),
    ...(previewKeysState.entropy ? { entropy: { address: previewKeysState.entropy.address } } : {}),
    ...(previewKeysState.xyz ? { xyz: { address: previewKeysState.xyz.address } } : {}),
    ...(previewKeysState.entropy_scalp ? { entropy_scalp: { address: previewKeysState.entropy_scalp.address } } : {}),
  }),
  set: (venue, value) => {
    if (!value || typeof value !== 'object') throw new LiveKeysError('预览凭据无效');
    const parsed = parseLiveKeys({ version: 1, [venue]: value });
    if (venue === 'entropy' || venue === 'xyz' || venue === 'entropy_scalp') {
      if (parsed[venue]) previewKeysState[venue] = parsed[venue];
    } else if (parsed[venue]) {
      previewKeysState[venue] = parsed[venue];
    }
  },
  remove: venue => { delete previewKeysState[venue]; },
};
const createPreviewTraders = (): ((venue: LiveVenue) => VenueTrader) => {
  let seq = 0;
  const aloTrack = new Map<number, { oid: number; placeSendAt: number; cancelSendAt: number | null }>();
  return venue => ({
    async place(_order, signalFor) {
      const sig = signalFor();
      if (sig.aborted) return { kind: 'unknown', reason: '测速已停止' };
      const prepMs = 6;
      const isHl = venue === 'entropy' || venue === 'xyz';
      const baseHttp = isHl ? 235 + (++seq % 3) * 12 : 41 + (++seq % 3) * 2;
      const waitMs = isHl ? baseHttp : 155 + (seq % 3) * 8;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, waitMs);
        sig.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (sig.aborted) return { kind: 'unknown', reason: '测速已停止' };
      const ackAt = Date.now();
      if (withPositions && _order.reduceOnly) {
        return {
          kind: 'done',
          filledQty: _order.qty,
          avgPrice: _order.limit,
          note: '预览只减仓模拟成交',
          ackAt,
          confirmAt: ackAt,
          confirmSource: isHl ? 'sync' : 'ws',
          prepMs,
          httpMs: baseHttp,
          totalMs: prepMs + waitMs,
        };
      }
      return {
        kind: 'done',
        filledQty: 0,
        avgPrice: null,
        note: isHl ? '未成交：Order could not immediately match' : '交易所撤销：canceled-too-much-slippage',
        ackAt,
        confirmAt: ackAt,
        confirmSource: isHl ? 'sync' : 'ws',
        prepMs,
        httpMs: baseHttp,
        totalMs: prepMs + waitMs,
      };
    },
    ...(venue === 'entropy' ? {
      async placeAlo(order, signalFor) {
        const sig = signalFor();
        if (sig.aborted) return { kind: 'unknown', reason: '测速已停止' };
        const sendAt = Date.now();
        const prepMs = 6;
        const httpMs = 210 + (++seq % 3) * 15;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, httpMs);
          sig.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (sig.aborted) return { kind: 'unknown', reason: '测速已停止', sendAt };
        const ackAt = Date.now();
        const oid = 800000 + seq;
        aloTrack.set(order.clientId, { oid, placeSendAt: sendAt, cancelSendAt: null });
        return { kind: 'resting', oid, note: '已挂入簿', sendAt, ackAt, prepMs, httpMs, totalMs: prepMs + httpMs, submitTransport: 'ws' };
      },
      async cancelByCloid(order, signalFor) {
        const sig = signalFor();
        if (sig.aborted) return { kind: 'unknown', reason: '测速已停止' };
        const sendAt = Date.now();
        const prepMs = 5;
        const httpMs = 190 + (seq % 3) * 12;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, httpMs);
          sig.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (sig.aborted) return { kind: 'unknown', reason: '测速已停止', sendAt };
        const ackAt = Date.now();
        const tracked = aloTrack.get(order.clientId);
        if (tracked) tracked.cancelSendAt = sendAt;
        return { kind: 'canceled', note: '已撤单', sendAt, ackAt, prepMs, httpMs, totalMs: prepMs + httpMs, submitTransport: 'ws' };
      },
      async queryOrderStatus(ord) {
        const nowMs = Date.now();
        const tracked = aloTrack.get(ord.clientId);
        const placeChainAt = tracked ? tracked.placeSendAt + 135 : nowMs - 560;
        const statusChainAt = tracked?.cancelSendAt ? tracked.cancelSendAt + 115 : nowMs - 90;
        return {
          kind: 'order',
          status: 'canceled',
          working: false,
          terminalCanceled: true,
          filledQty: 0,
          origQty: ord.qty,
          oid: tracked?.oid ?? (800000 + seq),
          placeChainAt,
          statusChainAt,
          note: '查单结果：canceled',
        };
      },
    } : {}),
    async resolve() {
      return { kind: 'absent', reason: '预览模式无未决订单' };
    },
  });
};

const dex = startDex({
  socket,
  stateDir: dir,
  build: 'development',
  options: {
    fetchImpl: fetchImpl as typeof fetch,
    accounts: () => ({ accounts: PREVIEW_ACCOUNTS, problem: null }),
    liveKeys: previewLiveKeys,
    signerProblem: () => null,
    traders: createPreviewTraders(),
    lighterAuth: async venue => venue === 'lighter' ? 'preview-lighter-token' : null,
    connect: connectMockSocket,
    tickStoreFile: join(dir, TICK_DB_FILE),
    tickBinance: true,
    tickArcus: true,
  },
});
await dex.ready;
const client = createDexClient(socket);
const forward = { page: client.page };
await client.pushToken({ seq: Date.now(), token: '', problem: '' });
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
const run = runExecutor({
  executor, store, dir, port, app, passes: [],
  ...demoHttp(executor, { modules: [dexHttp(forward), tradeRequestStatusHttp({ dex: dexTradeRequestReader(forward) })], flags: { varlighter: true } }),
  startedMessage: `DEX 价差预览（替身行情）已启动，数据目录 ${dir}`,
  background: () => [],
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/varlighter\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
client.close();
await dex.stop();
rmSync(dir, { recursive: true, force: true });
