// 剥头皮读侧。订阅、下单和待写队列的更新仍由引擎负责。
import type { createBinanceScalpFeed } from './binance-scalp-feed.ts';
import { reject, type VenueRuntime } from './engine-shared.ts';
import { ENTROPY_REFERRER_REBATE_RATE, ENTROPY_T3_SELF_REBATE_RATE, accountHashOf as entropyAccountHashOf, entropyTier3Fee } from './entropy-cost.ts';
import { IDENTITY_MAX_GAP_BPS, type Leg, type MarketSpec } from './model.ts';
import { cloidOf } from './orders.ts';
import type { EpochTtlCache } from './query-worker.ts';
import { defaultScalpPairParams, parseScalpPairKey, recommendedScalpPreset } from './scalp.ts';
import { chainTiming } from './scalp-chain.ts';
import type { ScalpFeeRate, ScalpLiveCandidate, ScalpLiveOrder, ScalpTrader } from './scalp-live.ts';
import { SCALP_PROFIT_DEFAULT_HOURS, SCALP_PROFIT_DEFAULT_POINTS, SCALP_PROFIT_MAX_HOURS, SCALP_PROFIT_MAX_POINTS, SCALP_PROFIT_MAX_SCAN,
  SCALP_PROFIT_RETENTION_DAYS, buildScalpProfitSeries, mergePendingScalpTrades, type StoredScalpTrade } from './scalp-profit.ts';
import { scalpOrderTiming, scalpStats, type ScalpStatsView, type ScalpTimedOrder } from './scalp-stats.ts';
import { SCALP_LINK_METRICS, SCALP_TELEMETRY_DEFAULT_HOURS, SCALP_TELEMETRY_DEFAULT_LIMIT, SCALP_TELEMETRY_HOUR_MS, SCALP_TELEMETRY_MAX_HOURS,
  SCALP_TELEMETRY_MAX_LIMIT, SCALP_TELEMETRY_MAX_SCAN, SCALP_TELEMETRY_RETENTION_DAYS, addStoredHistRow, createHistAccumulator, histToDist,
  planLinkHistSegments, summarizeScalpOrders, type HistAccumulator, type PendingLinkHist, type ScalpLinkMetric, type StoredScalpLinkHistRow } from './scalp-telemetry.ts';
import type { StoredEntropyFeeSnapshot, VarLighterStore } from './store.ts';
import { legFeeBps, type GlobalParams } from './strategy.ts';
import type { LegRef, ScalpCandidateView, ScalpFeeModelView, ScalpLeadLegRef, ScalpProfitView, ScalpTelemetryView } from './views.ts';

type ScalpBase = ReturnType<ScalpTrader['view']>;

export function createScalpTimings(store: Pick<VarLighterStore, 'entropyFirstFillTimes'>, now: () => number, log: (line: string) => void) {
  // 剥头皮订单的撮合时刻：按自编号对交易所成交明细取最早一笔，只读本地库，10 秒内复用（docs/dexspread.md 第 53 节）。
  // 查询与汇总都在交易所在的线程上同步执行，所以：查询只取两列并限行数，失败也按空结果缓存一个周期，汇总同样 10 秒内复用。
  const SCALP_MATCH_CACHE_MS = 10_000;
  const SCALP_MATCH_MAX_ORDERS = 10_000; // 成交历史 200 笔 × 每笔最多 40 条订单，再加在途持仓的余量
  // 起点是本机发单时刻，库里是交易所成交时刻：本机时钟偏快时最早几笔的成交会落在起点之前，所以往前留一分钟。
  const SCALP_MATCH_FROM_SLACK_MS = 60_000;
  let scalpMatchCache: { at: number; hash: string; from: number; byCloid: Map<string, number> } | null = null;
  let scalpStatsCache: { at: number; hash: string | null; value: ScalpStatsView } | null = null;
  const scalpCacheFresh = (at: number, time: number) => time >= at && time - at <= SCALP_MATCH_CACHE_MS;
  function scalpMatchedAt(hash: string | null, earliestSentAt: number | null): (clientId: number) => number | null {
    if (!hash || earliestSentAt === null) return () => null;
    const from = earliestSentAt - SCALP_MATCH_FROM_SLACK_MS;
    const time = now();
    let cache = scalpMatchCache;
    if (!cache || cache.hash !== hash || cache.from > from || !scalpCacheFresh(cache.at, time)) {
      const byCloid = new Map<string, number>();
      try {
        for (const row of store.entropyFirstFillTimes(hash, from, SCALP_MATCH_MAX_ORDERS)) {
          if (typeof row.cloid === 'string' && Number.isFinite(row.time)) byCloid.set(row.cloid.toLowerCase(), row.time);
        }
      } catch (error) {
        byCloid.clear();
        log(`varlighter: 读取剥头皮成交时刻失败：${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`);
      }
      cache = scalpMatchCache = { at: time, hash, from, byCloid };
    }
    const byCloid = cache.byCloid;
    return clientId => byCloid.get(cloidOf(clientId)) ?? null;
  }

  function timeOrders(trader: Pick<ScalpTrader, 'history' | 'openMisses'>, livePositions: ScalpBase['positions'], scalpAddress: string | null) {
    const fullHistory = trader.history();
    let earliest: number | null = null;
    for (const item of [...fullHistory, ...livePositions]) {
      if (!Array.isArray(item.orders)) continue;
      for (const order of item.orders) if (order && Number.isFinite(order.sentAt) && (earliest === null || order.sentAt < earliest)) earliest = order.sentAt;
    }
    let scalpFillHash: string | null = null;
    try { scalpFillHash = scalpAddress ? entropyAccountHashOf(scalpAddress) : null; } catch { scalpFillHash = null; }
    const matchedAtOf = scalpMatchedAt(scalpFillHash, earliest);
    const statsAt = now();
    if (!scalpStatsCache || scalpStatsCache.hash !== scalpFillHash || !scalpCacheFresh(scalpStatsCache.at, statsAt)) {
      scalpStatsCache = { at: statsAt, hash: scalpFillHash, value: scalpStats(fullHistory, livePositions, matchedAtOf, trader.openMisses()) };
    }
    const timed = (orders: ScalpLiveOrder[]): ScalpTimedOrder[] =>
      (Array.isArray(orders) ? orders : []).filter(order => order !== null && typeof order === 'object')
        .map(order => ({ ...order, ...scalpOrderTiming(order, Number.isFinite(order.clientId) ? matchedAtOf(order.clientId) : null) }));
    return timed;
  }
  // 日报仅读已有汇总，不能触发撮合查询或更新缓存。
  const stats = () => scalpStatsCache ? { ...scalpStatsCache.value, at: scalpStatsCache.at } : null;
  return { timeOrders, stats };
}

interface ScalpCandidateSources {
  entRuntime: Pick<VenueRuntime, 'stream' | 'bySymbol'>;
  scalpFeeSnap: StoredEntropyFeeSnapshot | null;
  base: Pick<ScalpBase, 'now' | 'config'>;
  trader: Pick<ScalpTrader, 'pairBlocker'>;
  binanceScalpFeed: Pick<ReturnType<typeof createBinanceScalpFeed>, 'targets' | 'top' | 'isSubscribed'>;
  scalpFeeOf(market: MarketSpec, snap: StoredEntropyFeeSnapshot | null): { rate: ScalpFeeRate; source: 'snapshot' | 'catalog' | null };
  global(): GlobalParams;
  legRef(leg: Leg): LegRef;
}

export function buildScalpCandidates({ entRuntime, scalpFeeSnap, base, trader, binanceScalpFeed, scalpFeeOf, global, legRef }: ScalpCandidateSources) {
  const time = base.now;
  const candidates: ScalpCandidateView[] = [];
  for (const target of binanceScalpFeed.targets()) {
    const market = entRuntime.bySymbol.get(target.entropySymbol);
    if (!market) continue;
    const cand: ScalpLiveCandidate = {
      pairKey: target.pairKey,
      symbol: target.entropySymbol,
      binanceSymbol: target.binanceSymbol,
      quoteAsset: target.quoteAsset,
      entropy: { venue: 'entropy', symbol: market.symbol, market },
      entropyCoin: target.entropyCoin,
    };
    const leadTop = binanceScalpFeed.top(target.binanceSymbol, time);
    const entTop = entRuntime.stream?.topAt(market.id, time) ?? null;
    const leadMid = leadTop && leadTop.bid > 0 && leadTop.ask >= leadTop.bid ? (leadTop.bid + leadTop.ask) / 2 : null;
    const entMid = entTop && entTop.bid > 0 && entTop.ask >= entTop.bid ? (entTop.bid + entTop.ask) / 2 : null;
    const priceGapBps = leadMid !== null && entMid !== null ? (Math.abs(leadMid - entMid) / Math.min(leadMid, entMid)) * 10_000 : null;
    const identity = priceGapBps !== null && priceGapBps > IDENTITY_MAX_GAP_BPS ? 'mismatch' : 'verified';
    const fee = scalpFeeOf(market, scalpFeeSnap);
    const feeBps = fee.source !== null ? fee.rate.netFeeBps : legFeeBps(global(), 'entropy', market.takerFeeBps);
    const grossFeeBps = fee.source !== null ? fee.rate.grossFeeBps : null;
    const rebateBps = fee.source !== null ? fee.rate.rebateBps : null;
    const feeSource = fee.source;
    const rec = recommendedScalpPreset(target.pairKey);
    const cfg = base.config.pairs[target.pairKey] ?? defaultScalpPairParams(target.pairKey);
    const blocker = cfg.enabled || (priceGapBps !== null && priceGapBps > IDENTITY_MAX_GAP_BPS) ? trader.pairBlocker(cand) : null;
    const leadSubscribed = binanceScalpFeed.isSubscribed(target.binanceSymbol);
    const leadRef: ScalpLeadLegRef = {
      venue: 'binance',
      name: 'Binance 美股永续',
      symbol: target.binanceSymbol,
      code: target.binanceSymbol,
      price: leadMid,
      stale: leadSubscribed && !leadTop,
      subscribed: leadSubscribed,
    };
    candidates.push({
      pairKey: target.pairKey,
      symbol: target.entropySymbol,
      lead: leadRef,
      entropy: legRef({ venue: 'entropy', symbol: market.symbol }),
      entropyCoin: target.entropyCoin,
      eligible: identity !== 'mismatch',
      identity,
      growthMode: market.growthMode ?? null,
      feeBps,
      grossFeeBps,
      rebateBps,
      feeSource,
      priceGapBps,
      quoteAsset: target.quoteAsset,
      config: cfg,
      recommendedPresetId: rec.id,
      blocker,
      conflict: null,
    });
  }
  const growthCatalogFees = candidates
    .filter(item => item.growthMode === 'enabled')
    .map(item => entRuntime.bySymbol.get(item.symbol)?.takerFeeBps)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const refCatalogBps = growthCatalogFees.length
    ? [...growthCatalogFees].sort((a, b) => a - b)[Math.floor(growthCatalogFees.length / 2)]!
    : 0.9;
  const modelBreakdown = entropyTier3Fee(refCatalogBps, scalpFeeSnap)!;
  const selfRebateBps = modelBreakdown.grossFeeBps * ENTROPY_T3_SELF_REBATE_RATE;
  const referrerRebateBps = modelBreakdown.grossFeeBps * ENTROPY_REFERRER_REBATE_RATE;
  const feeModel: ScalpFeeModelView = {
    tier: 'T3',
    label: 'Entropy T3 自返 80%（160%×50%）+ 推荐人 T4 全返 50%（100%×50%）= 130%',
    rebateRate: modelBreakdown.rebateRate,
    selfRebateRate: ENTROPY_T3_SELF_REBATE_RATE,
    referrerRebateRate: ENTROPY_REFERRER_REBATE_RATE,
    source: modelBreakdown.source,
    snapshotAt: scalpFeeSnap?.at ?? null,
    userCrossRate: scalpFeeSnap?.userCrossRate ?? null,
    referralDiscount: scalpFeeSnap?.referralDiscount ?? null,
    stakingDiscount: scalpFeeSnap?.stakingDiscount ?? null,
    grossFeeBps: modelBreakdown.grossFeeBps,
    rebateBps: modelBreakdown.rebateBps,
    selfRebateBps,
    referrerRebateBps,
    netFeeBps: modelBreakdown.netFeeBps,
    roundTripNetFeeBps: modelBreakdown.netFeeBps * 2,
  };
  return { candidates, feeModel };
}

interface ScalpReportSources {
  store: Pick<VarLighterStore, 'scalpOrderSummaryRows' | 'scalpOrdersCount' | 'scalpOrdersRecent' | 'earliestScalpOrderAt' | 'scalpLinkHistRange'
    | 'earliestScalpLinkInRange' | 'earliestScalpLinkAt' | 'scalpTradesCount' | 'scalpTradesRecentDesc' | 'scalpTradesRangeAsc' | 'earliestScalpTradeAt' | 'scalpTradePairs'>;
  now(): number;
  ensureScalp(): void;
  pendingLinkHist: Pick<PendingLinkHist, 'mergeInto'>;
  pendingTradeWrites: readonly StoredScalpTrade[];
  scalpTelemetryCache: Pick<EpochTtlCache<ScalpTelemetryView>, 'get' | 'set'>;
  scalpProfitCache: Pick<EpochTtlCache<ScalpProfitView>, 'get' | 'set'>;
  telemetrySince(): number | null;
  tradesSince(): number | null;
}

export function createScalpReports({ store, now, ensureScalp, pendingLinkHist, pendingTradeWrites, scalpTelemetryCache, scalpProfitCache,
  telemetrySince, tradesSince }: ScalpReportSources) {
  function parseTelemetryInt(raw: string | null | undefined, min: number, max: number, fallback: number, name: string): number {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (!/^\d{1,4}$/.test(raw)) return reject('invalid_params', `${name} 须为 ${min} 到 ${max} 的整数`, 400);
    const val = Number(raw);
    if (!Number.isSafeInteger(val) || val < min || val > max) return reject('invalid_params', `${name} 须为 ${min} 到 ${max} 的整数`, 400);
    return val;
  }
  function parseOptionalScalpSymbol(symbolRaw?: string | null): string | null {
    if (symbolRaw === null || symbolRaw === undefined || symbolRaw === '') return null;
    if (parseScalpPairKey(symbolRaw) === null) return reject('invalid_params', 'symbol 须为剥头皮配对键（如 binance:NVDAUSDT|entropy:NVDA）', 400);
    return symbolRaw;
  }
  // 既有页面继续使用滚动小时。仅分析进程指定截止点时与资产日净值同取北京时间日界。
  function scalpWindow(time: number, hours: number, max: number, align: boolean) {
    const midnight = time - (time + 28_800_000) % 86_400_000;
    return Math.max(0, time - max * 3_600_000, (align ? midnight : time) - hours * 3_600_000);
  }
  function scalpTelemetryView(hoursRaw?: string | null, limitRaw?: string | null, symbolRaw?: string | null, reportAt?: number): ScalpTelemetryView {
    ensureScalp();
    const hours = parseTelemetryInt(hoursRaw, 1, SCALP_TELEMETRY_MAX_HOURS, SCALP_TELEMETRY_DEFAULT_HOURS, 'hours');
    const limit = parseTelemetryInt(limitRaw, 0, SCALP_TELEMETRY_MAX_LIMIT, SCALP_TELEMETRY_DEFAULT_LIMIT, 'limit');
    const symbol = parseOptionalScalpSymbol(symbolRaw);
    const time = reportAt ?? now();
    const cacheKey = `${hours}:${limit}:${symbol ?? ''}:${reportAt ?? ''}`;
    const hit = scalpTelemetryCache.get(cacheKey, time);
    if (hit) return hit;
    const from = scalpWindow(time, hours, SCALP_TELEMETRY_MAX_HOURS, reportAt !== undefined);
    const rawSummaryRows = store.scalpOrderSummaryRows(from, time, symbol, SCALP_TELEMETRY_MAX_SCAN + 1);
    const truncated = rawSummaryRows.length > SCALP_TELEMETRY_MAX_SCAN;
    const summaryRows = truncated ? rawSummaryRows.slice(0, SCALP_TELEMETRY_MAX_SCAN) : rawSummaryRows;
    const ordersTotal = truncated ? store.scalpOrdersCount(from, time, symbol) : summaryRows.length;
    const summary = summarizeScalpOrders(summaryRows, truncated);
    const orders = (limit > 0 ? store.scalpOrdersRecent(from, time, symbol, limit) : []).map(order => ({ ...order, ...chainTiming(order) }));
    const earliestOrderAt = store.earliestScalpOrderAt(symbol);

    const segs = planLinkHistSegments(from, time);
    const accs = Object.fromEntries(SCALP_LINK_METRICS.map(m => [m, createHistAccumulator()])) as Record<ScalpLinkMetric, HistAccumulator>;
    const ingestHistRows = (rows: readonly StoredScalpLinkHistRow[]) => {
      for (const row of rows) {
        const acc = accs[row.metric];
        if (acc) addStoredHistRow(acc, row);
      }
    };
    for (const [start, endIncl] of segs.minuteRanges) ingestHistRows(store.scalpLinkHistRange(60, start, endIncl));
    if (segs.hourRange) ingestHistRows(store.scalpLinkHistRange(3600, segs.hourRange[0], segs.hourRange[1] - SCALP_TELEMETRY_HOUR_MS));
    const pendingMeta = pendingLinkHist.mergeInto(segs.fromMin, segs.toMin, accs);
    const minNullable = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.min(a, b);
    // 窗口内最早样本时刻统一走 res=60 分钟索引，避免命中 res=3600 整点行时被向下截断到整点导致早于 earliestFeedAt/telemetrySince。
    const dbInWindow = store.earliestScalpLinkInRange(segs.fromMin, segs.toMin);
    const firstFeedInWindowAt = minNullable(dbInWindow.feed, pendingMeta.firstFeedAt);
    const firstExecInWindowAt = minNullable(dbInWindow.exec, pendingMeta.firstExecAt);
    const dbEarliest = store.earliestScalpLinkAt();
    const earliestFeedAt = minNullable(dbEarliest.feed, pendingMeta.earliestFeedAt);
    const earliestExecAt = minNullable(dbEarliest.exec, pendingMeta.earliestExecAt);

    const view: ScalpTelemetryView = {
      now: time,
      hours,
      from,
      to: time,
      retentionDays: SCALP_TELEMETRY_RETENTION_DAYS,
      symbol,
      telemetrySince: telemetrySince(),
      earliestOrderAt,
      ordersShown: orders.length,
      ordersTotal,
      summary,
      link: {
        feedAdjustedMs: histToDist(accs.feed_adj),
        feedRawMs: histToDist(accs.feed_raw),
        exchangeQueueMs: histToDist(accs.feed_queue),
        wireAdjustedMs: histToDist(accs.feed_wire_adj),
        wireRawMs: histToDist(accs.feed_wire_raw),
        execPingRttMs: histToDist(accs.hl_ping),
        earliestFeedAt,
        earliestExecAt,
        firstFeedInWindowAt,
        firstExecInWindowAt,
      },
      orders,
    };
    return scalpTelemetryCache.set(cacheKey, time, view);
  }
  function scalpProfitView(hoursRaw?: string | null, pointsRaw?: string | null, symbolRaw?: string | null, reportAt?: number): ScalpProfitView {
    ensureScalp();
    const hours = parseTelemetryInt(hoursRaw, 0, SCALP_PROFIT_MAX_HOURS, SCALP_PROFIT_DEFAULT_HOURS, 'hours');
    const points = parseTelemetryInt(pointsRaw, 0, SCALP_PROFIT_MAX_POINTS, SCALP_PROFIT_DEFAULT_POINTS, 'points');
    const symbol = parseOptionalScalpSymbol(symbolRaw);
    const time = reportAt ?? now();
    const cacheKey = `${hours}:${points}:${symbol ?? ''}:${reportAt ?? ''}`;
    const hit = scalpProfitCache.get(cacheKey, time);
    if (hit) return hit;
    const queryFrom = hours === 0 ? 0 : scalpWindow(time, hours, SCALP_PROFIT_MAX_HOURS, reportAt !== undefined);
    const dbTotal = store.scalpTradesCount(queryFrom, time, symbol);
    const dbTruncated = dbTotal > SCALP_PROFIT_MAX_SCAN;
    const dbRows = dbTotal === 0
      ? []
      : dbTruncated
        ? store.scalpTradesRecentDesc(queryFrom, time, symbol, SCALP_PROFIT_MAX_SCAN).reverse()
        : store.scalpTradesRangeAsc(queryFrom, time, symbol, SCALP_PROFIT_MAX_SCAN);
    const merged = mergePendingScalpTrades(dbRows, dbTotal, pendingTradeWrites, queryFrom, time, symbol, dbTruncated, SCALP_PROFIT_MAX_SCAN);
    const { summary, points: curvePoints, downsampled } = buildScalpProfitSeries(merged.rows, points, merged.truncated);

    let earliestTradeAt = store.earliestScalpTradeAt(symbol);
    for (const item of pendingTradeWrites) {
      if (symbol && item.pairKey !== symbol) continue;
      earliestTradeAt = earliestTradeAt === null ? item.closedAt : Math.min(earliestTradeAt, item.closedAt);
    }
    const availablePairs = store.scalpTradePairs().filter(key => parseScalpPairKey(key) !== null);
    if (pendingTradeWrites.length) {
      const seen = new Set(availablePairs);
      const extras: string[] = [];
      for (const item of pendingTradeWrites) {
        if (parseScalpPairKey(item.pairKey) !== null && !seen.has(item.pairKey)) {
          seen.add(item.pairKey);
          extras.push(item.pairKey);
        }
      }
      extras.sort();
      availablePairs.push(...extras);
    }

    const from = hours === 0
      ? (earliestTradeAt !== null ? Math.min(earliestTradeAt, time) : Math.max(0, time - SCALP_PROFIT_RETENTION_DAYS * 86_400_000))
      : queryFrom;

    const view: ScalpProfitView = {
      now: time,
      hours,
      from,
      to: time,
      retentionDays: SCALP_PROFIT_RETENTION_DAYS,
      symbol,
      tradesSince: tradesSince(),
      earliestTradeAt,
      tradesTotal: merged.total,
      pointsShown: curvePoints.length,
      downsampled,
      availablePairs,
      summary,
      points: curvePoints,
    };
    return scalpProfitCache.set(cacheKey, time, view);
  }
  return { scalpTelemetryView, scalpProfitView };
}
