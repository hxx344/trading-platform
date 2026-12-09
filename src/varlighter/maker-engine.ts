// 预测型 Entropy ALO 挂单模块运行时宿主（docs/dexspread.md 第 66 节，M1 R2）：
// - 管理配对发现（Lighter / RH 对 Entropy + Binance 领先流映射）、槽位阻塞判定与 T3 Maker 费率模型；
// - 驱动观察模式高保真模拟盘（maker-paper.ts），异步 100ms 定时推进 + Binance / Entropy / Lighter 行情事件驱动；
// - 维护 SQLite 持久化、有界重试队列与写库失败自动撤单暂停新挂单守卫；
// - 生成 `#/varlighter?tab=maker` 与只读 MCP 所需的聚合视图和窗口遥测诊断。
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import type { TimedTopQuote } from './binance-scalp-feed.ts';
import type { LeadRefCatalogEntry } from './views.ts';
import {
  ENTROPY_T3_REBATE_RATE,
  entropyTier3Fee,
  entropyTier3MakerFee,
} from './entropy-cost.ts';
import type { DepthSnapshot, HyperliquidStream, LiveStream, MarketTrade } from './feeds.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from './maker-paper.ts';
import { computeEntropyLagMs, effectiveFreshAt, evaluateMakerSignal, vwapByQty } from './maker-signal.ts';
import {
  DEFAULT_MAKER_PAIR,
  MAKER_ACTIVE_KEY,
  MAKER_CONFIG_KEY,
  MAKER_ORDERS_RETENTION_DAYS,
  MAKER_RUNTIME_KEY,
  MAKER_SINCE_KEY,
  MAKER_TELEMETRY_DEFAULT_HOURS,
  MAKER_TELEMETRY_DEFAULT_LIMIT,
  MAKER_TELEMETRY_MAX_HOURS,
  MAKER_TELEMETRY_MAX_LIMIT,
  MAKER_TELEMETRY_MAX_SCAN,
  MAKER_TRADES_RETENTION_DAYS,
  parseMakerConfig,
  parseMakerPairKey,
  type MakerConfig,
  type MakerFunnelStats,
  type MakerHedgeSlipDist,
  type MakerMarkoutStats,
  type MakerOrderRecord,
  type MakerPosition,
  type MakerTradeRecord,
} from './maker-types.ts';
import {
  comboPairs,
  IDENTITY_MAX_GAP_BPS,
  VENUE_NAMES,
  type LiveVenue,
  type MarketSpec,
  type PairInfo,
} from './model.ts';
import type { VarLighterStore, StoredEntropyFeeSnapshot } from './store.ts';
import type {
  MakerCandidateView,
  MakerFeeModelView,
  MakerTelemetryView,
  MakerView,
  ScalpLiveView,
} from './views.ts';

const RETRY_QUEUE_MAX = 64;
const STATE_FLUSH_INTERVAL_MS = 1_000;
const TIMER_STEP_MS = 100;
const VIEW_STATS_CACHE_MS = 5_000;
const FEE_SNAPSHOT_CACHE_MS = 1_000;

export interface MakerEngineOptions {
  store: VarLighterStore;
  now: () => number;
  monoNow: () => number;
  log: (line: string) => void;
  getVenueMarkets: (venue: LiveVenue) => readonly MarketSpec[];
  getVenueMarket: (venue: LiveVenue, symbol: string) => MarketSpec | undefined;
  getStream: (venue: LiveVenue) => LiveStream | null;
  isDepthSubscribed: (venue: LiveVenue, marketId: number) => boolean;
  isDepthSlotFull: (venue: LiveVenue) => boolean;
  streamsRunning: () => boolean;
  pairsSnapshot: () => readonly PairInfo[];
  feeSnapshot: () => StoredEntropyFeeSnapshot | null;
  fallbackEntropyFeeBps: (market: MarketSpec) => number | null;
  hedgeVenueFeeBps: (venue: 'lighter' | 'rh', market: MarketSpec) => number;
  binanceFeed: {
    top(sym: string, t: number): TimedTopQuote | null;
    isSubscribed(sym: string): boolean;
    matchMakerSymbol(entropySymbol: string): LeadRefCatalogEntry | null;
    /** O(1) 轻量连接存活时刻，热路径优先使用以避免 status() 内 lagStatus 排序阻塞事件循环。 */
    streamAliveAt?(t: number): number | null;
    status(): ScalpLiveView['leadFeed'];
  };
  onConfigOrStateChanged: () => void;
}

interface CandidateEntry {
  pairKey: string;
  symbol: string;
  hedgeVenue: 'lighter' | 'rh';
  hedgeSymbol: string;
  entropySymbol: string;
  hedgeSpec: MarketSpec;
  entropySpec: MarketSpec;
  binanceMatch: LeadRefCatalogEntry | null;
}

function summarizeMarkouts(orders: readonly MakerOrderRecord[]): MakerMarkoutStats {
  let c1 = 0, s1 = 0, c3 = 0, s3 = 0, c10 = 0, s10 = 0;
  let cl1 = 0, sl1 = 0, cl3 = 0, sl3 = 0, cl10 = 0, sl10 = 0;
  for (const o of orders) {
    if (o.status !== 'filled' && o.status !== 'filled_during_cancel') continue;
    if (typeof o.markout1sBps === 'number' && Number.isFinite(o.markout1sBps)) { c1++; s1 += o.markout1sBps; }
    if (typeof o.markout3sBps === 'number' && Number.isFinite(o.markout3sBps)) { c3++; s3 += o.markout3sBps; }
    if (typeof o.markout10sBps === 'number' && Number.isFinite(o.markout10sBps)) { c10++; s10 += o.markout10sBps; }
    if (typeof o.markoutL1sBps === 'number' && Number.isFinite(o.markoutL1sBps)) { cl1++; sl1 += o.markoutL1sBps; }
    if (typeof o.markoutL3sBps === 'number' && Number.isFinite(o.markoutL3sBps)) { cl3++; sl3 += o.markoutL3sBps; }
    if (typeof o.markoutL10sBps === 'number' && Number.isFinite(o.markoutL10sBps)) { cl10++; sl10 += o.markoutL10sBps; }
  }
  return {
    count1s: c1,
    avg1sBps: c1 > 0 ? s1 / c1 : null,
    count3s: c3,
    avg3sBps: c3 > 0 ? s3 / c3 : null,
    count10s: c10,
    avg10sBps: c10 > 0 ? s10 / c10 : null,
    avgLighter1sBps: cl1 > 0 ? sl1 / cl1 : null,
    avgLighter3sBps: cl3 > 0 ? sl3 / cl3 : null,
    avgLighter10sBps: cl10 > 0 ? sl10 / cl10 : null,
  };
}

function summarizeHedgeSlip(orders: readonly MakerOrderRecord[]): MakerHedgeSlipDist {
  const vals: number[] = [];
  let sum = 0;
  for (const o of orders) {
    if ((o.status === 'filled' || o.status === 'filled_during_cancel')
      && typeof o.hedgeSlipBps === 'number' && Number.isFinite(o.hedgeSlipBps)) {
      vals.push(o.hedgeSlipBps);
      sum += o.hedgeSlipBps;
    }
  }
  if (!vals.length) return { n: 0, avgBps: null, p50Bps: null, p90Bps: null };
  vals.sort((a, b) => a - b);
  const pick = (p: number) => vals[Math.min(vals.length - 1, Math.floor((vals.length - 1) * p))]!;
  return {
    n: vals.length,
    avgBps: sum / vals.length,
    p50Bps: pick(0.5),
    p90Bps: pick(0.9),
  };
}

function summarizeFunnelFromOrders(orders: readonly MakerOrderRecord[]): MakerFunnelStats {
  let submitted = 0, aloRejected = 0, placed = 0, canceled = 0, filledNormal = 0, filledDuringCancel = 0, touchWithoutFill = 0;
  for (const o of orders) {
    submitted++;
    if (o.status === 'alo_rejected') { aloRejected++; continue; }
    if (o.restingAt !== null) placed++;
    if (o.status === 'canceled') {
      canceled++;
      if (o.touched) touchWithoutFill++;
    } else if (o.status === 'filled') {
      filledNormal++;
    } else if (o.status === 'filled_during_cancel') {
      filledDuringCancel++;
    }
  }
  const denom = canceled + filledDuringCancel;
  return {
    submitted,
    aloRejected,
    placed,
    canceled,
    filledNormal,
    filledDuringCancel,
    touchWithoutFill,
    cancelEscapeRate: denom > 0 ? canceled / denom : null,
  };
}

function parseIntBound(raw: string | null | undefined, min: number, max: number, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^\d{1,5}$/.test(raw)) return fallback;
  const val = Number(raw);
  return Number.isSafeInteger(val) && val >= min && val <= max ? val : fallback;
}

export function createMakerEngine(options: MakerEngineOptions) {
  const { store, now, monoNow, log } = options;

  let savedConfig: unknown = null;
  let savedRuntime: unknown = null;
  let savedPositions: unknown = null;
  try {
    savedConfig = store.state(MAKER_CONFIG_KEY);
    savedRuntime = store.state(MAKER_RUNTIME_KEY);
    savedPositions = store.state(MAKER_ACTIVE_KEY);
    const bootAt = now();
    store.reconcileStaleMakerOrders(bootAt);
    const storedSince = store.state<number>(MAKER_SINCE_KEY);
    if (typeof storedSince !== 'number' || !Number.isFinite(storedSince) || storedSince <= 0) {
      store.setState(MAKER_SINCE_KEY, bootAt, bootAt);
    }
  } catch (error) {
    log(`varlighter: 读取预测挂单初始状态失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
  }

  const pendingOrderWrites = new Map<string, MakerOrderRecord>();
  const pendingTradeWrites = new Map<string, MakerTradeRecord>();
  const pendingMarkoutPatches = new Map<string, { markout1sBps: number | null; markout3sBps: number | null; markout10sBps: number | null }>();
  const pendingOrderHedgePatches = new Map<string, { hedgePrice: number; hedgeAt: number; hedgeSlipBps: number }>();
  let lastDbErrorMono = -Infinity;
  let lastFlushMs = 0;
  let browsed = false;
  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let cachedViewStats: { at: number; epoch: number; markout: MakerMarkoutStats; slip: MakerHedgeSlipDist } | null = null;
  let cachedFeeSnap: { mono: number; value: StoredEntropyFeeSnapshot | null } | null = null;
  let dataEpoch = 1;
  let lastDepthTargetSig = '';

  function feeSnapshot(fresh = false): StoredEntropyFeeSnapshot | null {
    const mono = monoNow();
    if (!fresh && cachedFeeSnap && mono >= cachedFeeSnap.mono && mono - cachedFeeSnap.mono < FEE_SNAPSHOT_CACHE_MS) {
      return cachedFeeSnap.value;
    }
    const value = options.feeSnapshot();
    cachedFeeSnap = { mono, value };
    return value;
  }

  // 索引缓存：pairKey -> CandidateEntry，binanceSymbol -> CandidateEntry[]，venue:marketId -> CandidateEntry[]
  let candidateList: CandidateEntry[] = [];
  let candidateByPair = new Map<string, CandidateEntry>();
  let candidatesByBinance = new Map<string, CandidateEntry[]>();
  let candidatesByVenueMarket = new Map<string, CandidateEntry[]>();

  const logDbError = (tag: string, error: unknown) => {
    const msg = error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180);
    const mono = monoNow();
    if (mono < lastDbErrorMono || mono - lastDbErrorMono >= 30_000) {
      lastDbErrorMono = mono;
      log(`varlighter: ${tag}：${msg}`);
    }
    sim.setDbProblem(msg);
  };

  const enqueueOrderRetry = (order: MakerOrderRecord) => {
    pendingOrderWrites.delete(order.id);
    pendingOrderWrites.set(order.id, order);
    while (pendingOrderWrites.size > RETRY_QUEUE_MAX) {
      pendingOrderWrites.delete(pendingOrderWrites.keys().next().value!);
    }
  };

  const enqueueTradeRetry = (trade: MakerTradeRecord) => {
    pendingTradeWrites.delete(trade.id);
    pendingTradeWrites.set(trade.id, trade);
    while (pendingTradeWrites.size > RETRY_QUEUE_MAX) {
      pendingTradeWrites.delete(pendingTradeWrites.keys().next().value!);
    }
  };

  const enqueueMarkoutRetry = (tradeId: string, patch: { markout1sBps: number | null; markout3sBps: number | null; markout10sBps: number | null }) => {
    pendingMarkoutPatches.delete(tradeId);
    pendingMarkoutPatches.set(tradeId, patch);
    while (pendingMarkoutPatches.size > RETRY_QUEUE_MAX) {
      pendingMarkoutPatches.delete(pendingMarkoutPatches.keys().next().value!);
    }
  };

  const enqueueOrderHedgeRetry = (orderId: string, patch: { hedgePrice: number; hedgeAt: number; hedgeSlipBps: number }) => {
    pendingOrderHedgePatches.delete(orderId);
    pendingOrderHedgePatches.set(orderId, patch);
    while (pendingOrderHedgePatches.size > RETRY_QUEUE_MAX) {
      pendingOrderHedgePatches.delete(pendingOrderHedgePatches.keys().next().value!);
    }
  };

  const sim = createMakerPaperSimulator(
    {
      now,
      onOrderUpdate: order => {
        dataEpoch++;
        try {
          store.upsertMakerOrder(order);
        } catch (error) {
          enqueueOrderRetry(order);
          logDbError('预测挂单订单写库失败，已暂停新挂单等待恢复', error);
        }
      },
      onOrderHedgeBackfill: (orderId, patch) => {
        dataEpoch++;
        try {
          store.backfillMakerOrderHedge(orderId, patch.hedgePrice, patch.hedgeAt, patch.hedgeSlipBps);
        } catch (error) {
          enqueueOrderHedgeRetry(orderId, patch);
          logDbError('预测挂单对冲价补写失败', error);
        }
      },
      onTradeClosed: trade => {
        dataEpoch++;
        try {
          store.upsertMakerTrade(trade);
          persistRuntimeAndPositions(trade.closedAt);
        } catch (error) {
          enqueueTradeRetry(trade);
          logDbError('预测挂单成交写库失败，已暂停新挂单等待恢复', error);
        }
      },
      onStateChanged: () => {
        dataEpoch++;
      },
      onEvent: (at, symbol, message) => {
        try {
          store.event(at, 'maker', symbol, message);
        } catch {
          // 审计事件非核心状态，不阻断模拟盘主循环
        }
      },
    },
    { config: savedConfig, runtime: savedRuntime, positions: savedPositions },
  );

  function persistRuntimeAndPositions(at: number): void {
    store.setState(MAKER_RUNTIME_KEY, sim.runtime(), at);
    store.setState(MAKER_ACTIVE_KEY, sim.activePositions(), at);
    sim.consumeDirty();
  }

  function flush(force = false): void {
    const t = now();
    let drainedOk = true;
    while (pendingOrderWrites.size) {
      const [id, order] = pendingOrderWrites.entries().next().value!;
      try {
        store.upsertMakerOrder(order);
        pendingOrderWrites.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单订单补写失败', error);
        break;
      }
    }
    while (pendingTradeWrites.size && drainedOk) {
      const [id, trade] = pendingTradeWrites.entries().next().value!;
      try {
        store.upsertMakerTrade(trade);
        pendingTradeWrites.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单成交补写失败', error);
        break;
      }
    }
    while (pendingMarkoutPatches.size && drainedOk) {
      const [id, p] = pendingMarkoutPatches.entries().next().value!;
      try {
        store.backfillMakerTradeMarkout(id, p.markout1sBps, p.markout3sBps, p.markout10sBps);
        pendingMarkoutPatches.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单 Markout 补写失败', error);
        break;
      }
    }
    while (pendingOrderHedgePatches.size && drainedOk) {
      const [id, p] = pendingOrderHedgePatches.entries().next().value!;
      try {
        store.backfillMakerOrderHedge(id, p.hedgePrice, p.hedgeAt, p.hedgeSlipBps);
        pendingOrderHedgePatches.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单对冲价补写失败', error);
        break;
      }
    }

    if (drainedOk && (force || sim.consumeDirty() || t - lastFlushMs >= STATE_FLUSH_INTERVAL_MS)) {
      try {
        persistRuntimeAndPositions(t);
        lastFlushMs = t;
        if (sim.dbStatus().paused && pendingOrderWrites.size === 0 && pendingTradeWrites.size === 0 && pendingMarkoutPatches.size === 0 && pendingOrderHedgePatches.size === 0) {
          sim.setDbProblem(null);
        }
      } catch (error) {
        logDbError('预测挂单状态写库失败，暂停新挂单等待恢复', error);
      }
    }
  }

  function rebuildCandidates(): void {
    const byPair = new Map<string, CandidateEntry>();
    const cfg = sim.config();

    const addCandidate = (
      pairKey: string,
      hedgeVenue: 'lighter' | 'rh',
      hedgeSpec: MarketSpec,
      entropySpec: MarketSpec,
    ) => {
      if (byPair.has(pairKey)) return;
      const parsed = parseMakerPairKey(pairKey);
      if (!parsed) return;
      const binanceMatch = options.binanceFeed.matchMakerSymbol(entropySpec.symbol);
      byPair.set(pairKey, {
        pairKey,
        symbol: hedgeSpec.symbol,
        hedgeVenue,
        hedgeSymbol: hedgeSpec.symbol,
        entropySymbol: entropySpec.symbol,
        hedgeSpec,
        entropySpec,
        binanceMatch,
      });
    };

    const entMarkets = options.getVenueMarkets('entropy');
    for (const hedgeVenue of ['lighter', 'rh'] as const) {
      const hedgeMarkets = options.getVenueMarkets(hedgeVenue);
      if (!hedgeMarkets.length || !entMarkets.length) continue;
      for (const pair of comboPairs(`${hedgeVenue}|entropy`, hedgeMarkets, entMarkets)) {
        addCandidate(pair.key, hedgeVenue, pair.a.market, pair.b.market);
      }
    }

    for (const pair of options.pairsSnapshot()) {
      const parsed = parseMakerPairKey(pair.key);
      if (!parsed) continue;
      addCandidate(pair.key, parsed.hedgeVenue, pair.a.market, pair.b.market);
    }

    for (const pairKey of Object.keys(cfg.pairs)) {
      const parsed = parseMakerPairKey(pairKey);
      if (!parsed) continue;
      const hedgeSpec = options.getVenueMarket(parsed.hedgeVenue, parsed.hedgeSymbol);
      const entropySpec = options.getVenueMarket('entropy', parsed.entropySymbol);
      if (hedgeSpec && entropySpec) {
        addCandidate(pairKey, parsed.hedgeVenue, hedgeSpec, entropySpec);
      }
    }

    const list = [...byPair.values()].sort((a, b) => {
      const ea = Number(Boolean(cfg.pairs[a.pairKey]?.enabled));
      const eb = Number(Boolean(cfg.pairs[b.pairKey]?.enabled));
      if (ea !== eb) return eb - ea;
      const ma = Number(Boolean(a.binanceMatch));
      const mb = Number(Boolean(b.binanceMatch));
      if (ma !== mb) return mb - ma;
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
      return a.hedgeVenue < b.hedgeVenue ? -1 : a.hedgeVenue > b.hedgeVenue ? 1 : 0;
    });

    candidateList = list;
    candidateByPair = byPair;
    candidatesByBinance = new Map();
    candidatesByVenueMarket = new Map();
    for (const item of list) {
      if (item.binanceMatch) {
        const bList = candidatesByBinance.get(item.binanceMatch.symbol) ?? [];
        bList.push(item);
        candidatesByBinance.set(item.binanceMatch.symbol, bList);
      }
      for (const [venue, id] of [[item.hedgeVenue, item.hedgeSpec.id], ['entropy', item.entropySpec.id]] as const) {
        const vmKey = `${venue}:${id}`;
        const vList = candidatesByVenueMarket.get(vmKey) ?? [];
        vList.push(item);
        candidatesByVenueMarket.set(vmKey, vList);
      }
    }
  }

  function contextOf(entry: CandidateEntry, nowMs: number, snap: StoredEntropyFeeSnapshot | null): MakerPairMarketContext {
    const cfg = sim.config();
    const pCfg = cfg.pairs[entry.pairKey];
    const shortMs = pCfg?.shortWindowMs ?? 300;
    const longMs = pCfg?.longWindowMs ?? 1_000;

    const entStream = options.getStream('entropy') as HyperliquidStream | null;
    const hedgeStream = options.getStream(entry.hedgeVenue);

    const entropyDepth = entStream?.depth(entry.entropySpec.id) ?? null;
    const lighterDepth = hedgeStream?.depth(entry.hedgeSpec.id, 0) ?? null;
    const entropyStreamAliveAt = entropyDepth ? (entStream?.segmentAliveAt?.(nowMs) ?? null) : null;
    const lighterStreamAliveAt = lighterDepth ? (hedgeStream?.segmentAliveAt?.(nowMs) ?? null) : null;
    const entropyMedianLagMs = entStream && 'medianLagMs' in entStream && typeof entStream.medianLagMs === 'function'
      ? entStream.medianLagMs()
      : null;
    const entropySrcMs = entropyDepth?.src ?? null;

    let binanceFeature = null;
    let binanceStreamAliveAt: number | null = null;
    const bSym = entry.binanceMatch?.symbol ?? null;
    if (bSym) {
      const liveTop = options.binanceFeed.top(bSym, nowMs);
      if (liveTop && liveTop.bid > 0 && liveTop.ask >= liveTop.bid) {
        binanceFeature = sim.binanceSnapshot(bSym, nowMs, shortMs, longMs);
        if (!binanceFeature || binanceFeature.at < liveTop.at) {
          binanceFeature = sim.onBinanceQuote(bSym, liveTop);
        }
        const feedAlive = options.binanceFeed.streamAliveAt
          ? options.binanceFeed.streamAliveAt(nowMs)
          : (() => {
              const feedStatus = options.binanceFeed.status();
              return feedStatus.connected && feedStatus.lastMessageAt !== null ? feedStatus.lastMessageAt : null;
            })();
        if (feedAlive !== null) {
          binanceStreamAliveAt = Math.min(nowMs, Math.max(liveTop.at, feedAlive));
        }
      }
    }

    const makerFee = entropyTier3MakerFee(entry.entropySpec.takerFeeBps, snap);
    const takerFee = entropyTier3Fee(entry.entropySpec.takerFeeBps, snap);
    const fallbackFee = options.fallbackEntropyFeeBps(entry.entropySpec) ?? 0;

    return {
      pairKey: entry.pairKey,
      hedgeVenue: entry.hedgeVenue,
      hedgeSymbol: entry.hedgeSymbol,
      entropySymbol: entry.entropySymbol,
      binanceSymbol: bSym,
      entropySpec: entry.entropySpec,
      lighterSpec: entry.hedgeSpec,
      entropyMakerFee: makerFee
        ? { grossFeeBps: makerFee.grossFeeBps, rebateRate: makerFee.rebateRate, netFeeBps: makerFee.netFeeBps }
        : { grossFeeBps: fallbackFee, rebateRate: 0, netFeeBps: fallbackFee },
      entropyTakerFee: takerFee
        ? { grossFeeBps: takerFee.grossFeeBps, rebateRate: takerFee.rebateRate, netFeeBps: takerFee.netFeeBps }
        : { grossFeeBps: fallbackFee, rebateRate: 0, netFeeBps: fallbackFee },
      lighterTakerFeeBps: options.hedgeVenueFeeBps(entry.hedgeVenue, entry.hedgeSpec),
      binanceFeature,
      binanceStreamAliveAt,
      entropyDepth,
      entropySrcMs,
      entropyMedianLagMs,
      entropyStreamAliveAt,
      lighterDepth,
      lighterStreamAliveAt,
    };
  }

  function stepTimersNow(nowMs: number): void {
    const snap = feeSnapshot();
    sim.tickTimers(
      nowMs,
      pairKey => {
        const entry = candidateByPair.get(pairKey);
        return entry ? contextOf(entry, nowMs, snap) : undefined;
      },
      (tradeId, patch) => {
        dataEpoch++;
        try {
          store.backfillMakerTradeMarkout(tradeId, patch.markout1sBps, patch.markout3sBps, patch.markout10sBps);
        } catch (error) {
          enqueueMarkoutRetry(tradeId, patch);
          logDbError('预测挂单 Markout 回填失败', error);
        }
      },
    );
  }

  function isPairActiveForTick(pairKey: string): boolean {
    const cfg = sim.config();
    if (sim.activePositions().some(p => p.pairKey === pairKey)) return true;
    return cfg.on && Boolean(cfg.pairs[pairKey]?.enabled);
  }

  function ensureTimer(): void {
    if (closed || timerHandle !== null) return;
    timerHandle = setInterval(() => {
      if (closed || !options.streamsRunning()) return;
      const cfg = sim.config();
      const hasWork = cfg.on || sim.activeOrders().length > 0 || sim.activePositions().length > 0 || sim.pendingHedgeCount() > 0;
      if (!hasWork) return;
      tick(now());
    }, TIMER_STEP_MS);
    timerHandle.unref?.();
  }

  function stepActiveEntries(entries: readonly CandidateEntry[], nowMs: number, snap: StoredEntropyFeeSnapshot | null): void {
    const ctxs: MakerPairMarketContext[] = [];
    for (const entry of entries) {
      if (!isPairActiveForTick(entry.pairKey)) continue;
      if (!options.isDepthSubscribed(entry.hedgeVenue, entry.hedgeSpec.id) || !options.isDepthSubscribed('entropy', entry.entropySpec.id)) {
        continue;
      }
      ctxs.push(contextOf(entry, nowMs, snap));
    }
    if (ctxs.length > 0) sim.stepPairs(ctxs, nowMs);
  }

  function activeDepthTargetsList(): { hedgeVenue: 'lighter' | 'rh'; hedgeSymbol: string; entropySymbol: string; pairKey: string }[] {
    const cfg = sim.config();
    const wanted = new Map<string, { hedgeVenue: 'lighter' | 'rh'; hedgeSymbol: string; entropySymbol: string; pairKey: string }>();
    for (const pos of sim.activePositions()) {
      const parsed = parseMakerPairKey(pos.pairKey);
      if (parsed) wanted.set(pos.pairKey, { ...parsed, pairKey: pos.pairKey });
    }
    for (const ord of sim.activeOrders()) {
      if (wanted.has(ord.pairKey)) continue;
      const parsed = parseMakerPairKey(ord.pairKey);
      if (parsed) wanted.set(ord.pairKey, { ...parsed, pairKey: ord.pairKey });
    }
    if (cfg.on) {
      for (const [key, pairCfg] of Object.entries(cfg.pairs)) {
        if (!pairCfg.enabled || wanted.has(key)) continue;
        const parsed = parseMakerPairKey(key);
        if (parsed) wanted.set(key, { ...parsed, pairKey: key });
      }
    }
    return [...wanted.values()];
  }

  function depthTargetSignature(): string {
    return activeDepthTargetsList().map(t => t.pairKey).sort().join(',');
  }

  function syncDepthTargetsIfChanged(): void {
    const sig = depthTargetSignature();
    if (sig === lastDepthTargetSig) return;
    lastDepthTargetSig = sig;
    options.onConfigOrStateChanged();
  }

  function tick(nowMs = now()): void {
    if (closed) return;
    stepTimersNow(nowMs);
    stepActiveEntries(candidateList, nowMs, feeSnapshot());
    flush(false);
    syncDepthTargetsIfChanged();
  }

  function view(opts?: { touch?: boolean }): MakerView {
    if (opts?.touch !== false && !browsed) {
      browsed = true;
      options.onConfigOrStateChanged();
    }
    if (!candidateList.length) rebuildCandidates();
    const t = now();
    const cfg = sim.config();
    const rt = sim.runtime();
    const snap = feeSnapshot(true);

    // 构建候选列表：包含完整费率拆项、双边基差、预测信号与槽位阻塞说明
    const activePositions = sim.activePositions();
    const posByPair = new Map(activePositions.map(p => [p.pairKey, p]));
    const candidates: MakerCandidateView[] = [];
    for (const entry of candidateList) {
      const pCfg = cfg.pairs[entry.pairKey] ?? { ...DEFAULT_MAKER_PAIR };
      const heldPos = posByPair.get(entry.pairKey) ?? null;
      const ctx = contextOf(entry, t, snap);
      const entTop = options.getStream('entropy')?.topAt(entry.entropySpec.id, t) ?? null;
      const hedgeTop = options.getStream(entry.hedgeVenue)?.topAt(entry.hedgeSpec.id, t) ?? null;
      const entropyBid = ctx.entropyDepth?.bid ?? entTop?.bid ?? null;
      const entropyAsk = ctx.entropyDepth?.ask ?? entTop?.ask ?? null;
      const lighterBid = ctx.lighterDepth?.bid ?? hedgeTop?.bid ?? null;
      const lighterAsk = ctx.lighterDepth?.ask ?? hedgeTop?.ask ?? null;
      const entMid = entropyBid && entropyAsk ? (entropyBid + entropyAsk) / 2 : null;
      const hedgeMid = lighterBid && lighterAsk ? (lighterBid + lighterAsk) / 2 : null;
      const binanceMicro = ctx.binanceFeature?.microB ?? null;

      const maxAgeMs = cfg.limits.maxQuoteAgeSec * 1_000;
      const bFresh = Boolean(ctx.binanceFeature && t - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, t) <= maxAgeMs);
      const entFreshMid = ctx.entropyDepth && t - effectiveFreshAt(ctx.entropyDepth.at, ctx.entropyStreamAliveAt, t) <= maxAgeMs
        ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
        : null;
      const hedgeFreshMid = ctx.lighterDepth && t - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, t) <= maxAgeMs
        ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2
        : null;
      if (bFresh && ctx.binanceFeature) {
        sim.updateBasis(entry.pairKey, t, entFreshMid, hedgeFreshMid, ctx.binanceFeature.microB);
      }
      const basis = sim.basisOf(entry.pairKey);
      const adaptive = sim.adaptiveOf(entry.pairKey, t, ctx);
      const effectiveCfg = adaptive.effective;

      let identityMismatch = false;
      if (entMid !== null && binanceMicro !== null && Math.abs(binanceMicro - entMid) / Math.min(binanceMicro, entMid) * 10_000 > IDENTITY_MAX_GAP_BPS) {
        identityMismatch = true;
      }
      if (entMid !== null && hedgeMid !== null && Math.abs(hedgeMid - entMid) / Math.min(hedgeMid, entMid) * 10_000 > IDENTITY_MAX_GAP_BPS) {
        identityMismatch = true;
      }

      const depthSubE = options.isDepthSubscribed('entropy', entry.entropySpec.id);
      const depthSubH = options.isDepthSubscribed(entry.hedgeVenue, entry.hedgeSpec.id);
      const slotBlocked = (!depthSubE && options.isDepthSlotFull('entropy')) || (!depthSubH && options.isDepthSlotFull(entry.hedgeVenue));

      const makerFee = entropyTier3MakerFee(entry.entropySpec.takerFeeBps, snap);
      const growthBlocked = cfg.limits.requireGrowthMode && entry.entropySpec.growthMode === 'disabled';

      const evalRes = ctx.entropyDepth && ctx.lighterDepth && ctx.binanceFeature
        ? evaluateMakerSignal({
            now: t,
            params: effectiveCfg,
            maxQuoteAgeMs: cfg.limits.maxQuoteAgeSec * 1_000,
            maxEntropyLagMs: cfg.limits.maxEntropyLagMs,
            binance: ctx.binanceFeature,
            binanceStreamAliveAt: ctx.binanceStreamAliveAt,
            entropyDepth: ctx.entropyDepth,
            entropySrcMs: ctx.entropySrcMs,
            entropyMedianLagMs: ctx.entropyMedianLagMs,
            entropyStreamAliveAt: ctx.entropyStreamAliveAt,
            lighterDepth: ctx.lighterDepth,
            lighterStreamAliveAt: ctx.lighterStreamAliveAt,
            basisEbBps: basis.basisEbBps,
            basisElBps: basis.basisElBps,
            basisElVolBps: adaptive.inputs?.basisElVolBps ?? 0,
            entropySpec: ctx.entropySpec,
            lighterSpec: ctx.lighterSpec,
            entropyMakerNetFeeBps: ctx.entropyMakerFee.netFeeBps,
            lighterTakerFeeBps: ctx.lighterTakerFeeBps,
            openPosition: heldPos
              ? {
                  side: heldPos.side,
                  qty: heldPos.qty,
                  entryPriceE: heldPos.entryPriceE,
                  entryPriceL: heldPos.entryPriceL,
                  openedAt: heldPos.openedAt,
                  hedgePending: heldPos.hedgePending,
                }
              : null,
          })
        : null;

      const symbolOwner = !heldPos && pCfg.enabled ? sim.openOwnerForSymbol(entry.entropySymbol) : null;
      let blocker: string | null = null;
      if (growthBlocked) blocker = 'Growth Mode 未开启';
      else if (!entry.binanceMatch) blocker = 'Binance 无对应参考合约';
      else if (identityMismatch) blocker = '行情价格偏差过大';
      else if (options.streamsRunning() && slotBlocked) blocker = '深度订阅槽位已满';
      else if (evalRes?.globalCancelReason) blocker = evalRes.globalCancelReason;
      else if ((pCfg.enabled || Boolean(heldPos)) && options.streamsRunning() && (!ctx.binanceFeature || !ctx.entropyDepth || !ctx.lighterDepth)) {
        blocker = !ctx.binanceFeature ? 'Binance 领先流未就绪或过期' : !ctx.entropyDepth ? 'Entropy 深度未就绪' : 'Lighter 深度未就绪';
      } else if (symbolOwner && symbolOwner.pairKey !== entry.pairKey) {
        blocker = `同标的开仓已由 ${symbolOwner.pairKey} 占用`;
      }

      const hedgeQtyL = hedgeMid && hedgeMid > 0 ? pCfg.notionalUsd / hedgeMid : 0;
      const lighterImpactOk = ctx.lighterDepth && hedgeQtyL > 0
        ? (heldPos
            ? (heldPos.side === 'buy'
                ? vwapByQty(ctx.lighterDepth.asks, heldPos.qty) !== null
                : vwapByQty(ctx.lighterDepth.bids, heldPos.qty) !== null)
            : (vwapByQty(ctx.lighterDepth.bids, hedgeQtyL) !== null || vwapByQty(ctx.lighterDepth.asks, hedgeQtyL) !== null))
        : true;
      if (!blocker && !lighterImpactOk) blocker = 'Lighter 深度不足';

      const rawEntLagMs = ctx.entropyDepth
        ? computeEntropyLagMs(t, ctx.entropyDepth.at, ctx.entropySrcMs, ctx.entropyMedianLagMs, cfg.limits.maxQuoteAgeSec * 1_000)
        : ctx.entropyMedianLagMs;
      const entLagMs = rawEntLagMs !== null ? Math.max(0, rawEntLagMs) : null;
      const oneWayNet = (makerFee?.netFeeBps ?? ctx.entropyMakerFee.netFeeBps) + ctx.lighterTakerFeeBps;

      candidates.push({
        pairKey: entry.pairKey,
        symbol: entry.symbol,
        hedgeVenue: entry.hedgeVenue,
        hedgeSymbol: entry.hedgeSymbol,
        entropySymbol: entry.entropySymbol,
        binanceSymbol: entry.binanceMatch?.symbol ?? null,
        eligible: !growthBlocked && Boolean(entry.binanceMatch) && !identityMismatch,
        growthMode: entry.entropySpec.growthMode ?? null,
        makerGrossFeeBps: makerFee?.grossFeeBps ?? null,
        makerRebateBps: makerFee?.rebateBps ?? null,
        makerNetFeeBps: makerFee?.netFeeBps ?? null,
        lighterTakerFeeBps: ctx.lighterTakerFeeBps,
        roundTripNetFeeBps: oneWayNet * 2,
        feeSource: makerFee?.source ?? null,
        entropyBid,
        entropyAsk,
        lighterBid,
        lighterAsk,
        binanceBid: ctx.binanceFeature?.bid ?? null,
        binanceAsk: ctx.binanceFeature?.ask ?? null,
        binanceMicro,
        entropyLagMs: entLagMs,
        basisEbBps: basis.basisEbBps,
        basisLbBps: basis.basisLbBps,
        basisElBps: basis.basisElBps,
        ofi: ctx.binanceFeature?.ofiScore ?? null,
        predFairE: evalRes?.predFairE ?? null,
        quoteBuyPx: evalRes?.buyQuote?.quotePrice ?? null,
        quoteSellPx: evalRes?.sellQuote?.quotePrice ?? null,
        buyEdgeBps: evalRes?.buyQuote?.expectedEdgeBps ?? null,
        sellEdgeBps: evalRes?.sellQuote?.expectedEdgeBps ?? null,
        config: pCfg,
        adaptive,
        blocker,
      });
    }

    const growthFees = candidates
      .filter(c => c.growthMode === 'enabled')
      .map(c => options.getVenueMarket('entropy', c.entropySymbol)?.takerFeeBps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const refCatalogBps = growthFees.length ? [...growthFees].sort((a, b) => a - b)[Math.floor(growthFees.length / 2)]! : 0.9;
    const refBreakdown = entropyTier3MakerFee(refCatalogBps, snap)!;
    const hedgeFeeSample = candidates.find(c => c.lighterTakerFeeBps !== null)?.lighterTakerFeeBps ?? 0;

    const feeModel: MakerFeeModelView = {
      tier: 'T3',
      label: `Entropy Maker 挂单（T3 返佣 ${(ENTROPY_T3_REBATE_RATE * 100).toFixed(0)}%，Growth Mode 零挂单实扣优先，以 HL userAddRate 为准）`,
      rebateRate: refBreakdown.rebateRate,
      source: refBreakdown.source,
      snapshotAt: snap?.at ?? null,
      userAddRate: snap?.userAddRate ?? null,
      grossFeeBps: refBreakdown.grossFeeBps,
      rebateBps: refBreakdown.rebateBps,
      netFeeBps: refBreakdown.netFeeBps,
      lighterTakerFeeBps: hedgeFeeSample,
    };

    if (!cachedViewStats || cachedViewStats.epoch !== dataEpoch || t - cachedViewStats.at >= VIEW_STATS_CACHE_MS) {
      const sampleOrders = store.makerOrdersRecent(t - MAKER_ORDERS_RETENTION_DAYS * 86_400_000, t, null, 2_000);
      cachedViewStats = {
        at: t,
        epoch: dataEpoch,
        markout: summarizeMarkouts(sampleOrders),
        slip: summarizeHedgeSlip(sampleOrders),
      };
    }

    const recentOrders = store.makerOrdersRecent(0, t, null, 80);
    const trades = store.makerTradesRecent(0, t, null, 100);
    const entStream = options.getStream('entropy') as HyperliquidStream | null;
    const dbState = sim.dbStatus();

    return {
      now: t,
      sessionId: rt.sessionId,
      mode: cfg.mode,
      config: cfg,
      halt: rt.halt,
      dbPaused: dbState.paused,
      dbError: dbState.error,
      retentionDays: { orders: MAKER_ORDERS_RETENTION_DAYS, trades: MAKER_TRADES_RETENTION_DAYS },
      todayNetUsd: rt.dayNetUsd,
      todayGrossFeesUsd: rt.dayGrossFeesUsd,
      todayRebateUsd: rt.dayRebateUsd,
      todayNetBeforeRebateUsd: rt.dayNetBeforeRebateUsd,
      totals: {
        trades: rt.totalTrades,
        wins: rt.totalWins,
        winRate: rt.totalTrades > 0 ? rt.totalWins / rt.totalTrades : null,
        grossUsd: rt.totalGrossUsd,
        feesUsd: rt.totalFeesUsd,
        grossFeesUsd: rt.totalGrossFeesUsd,
        rebateUsd: rt.totalRebateUsd,
        netBeforeRebateUsd: rt.totalNetBeforeRebateUsd,
        netUsd: rt.totalNetUsd,
      },
      funnel: { ...rt.funnel },
      markoutSummary: cachedViewStats.markout,
      hedgeSlipDist: cachedViewStats.slip,
      feeModel,
      leadFeed: options.binanceFeed.status(),
      entropyMedianLagMs: entStream && 'medianLagMs' in entStream && typeof entStream.medianLagMs === 'function' ? entStream.medianLagMs() : null,
      positions: sim.activePositions(),
      activeOrders: sim.activeOrders().map(({
        hedgeVenue: _hv, entropySymbol: _es, hedgeSide: _hs, placeEffectiveAt: _pe, cancelEffectiveAt: _ce,
        restingExchangeMs: _re, accumulatedFillableSz: _af, filledDuringCancelQty: _fc, fillSeq: _fs,
        hedgedQty: _hq, hedgedPxSum: _hp, hedgedSlipSum: _hsl, sharedSizeDecimals: _sd, minExecQty: _mq,
        seenSameSideAtPx: _ss, priceDecimalsE: _pd,
        entropyGrossFeeBps: _eg, entropyRebateRate: _er, entropyNetFeeBps: _en, lighterTakerFeeBps: _lt,
        ...rec
      }) => rec),
      recentOrders,
      trades,
      candidates,
      cooldownUntil: { ...rt.cooldownUntil },
      events: rt.events,
      venueNames: { ...VENUE_NAMES, binance: 'Binance 领先参考' },
    };
  }

  function telemetryView(query?: { hours?: string | null; limit?: string | null; symbol?: string | null }): MakerTelemetryView {
    const t = now();
    const hours = parseIntBound(query?.hours, 0, MAKER_TELEMETRY_MAX_HOURS, MAKER_TELEMETRY_DEFAULT_HOURS);
    const limit = parseIntBound(query?.limit, 0, MAKER_TELEMETRY_MAX_LIMIT, MAKER_TELEMETRY_DEFAULT_LIMIT);
    const rawSym = query?.symbol?.trim() || null;
    const symbol = rawSym && parseMakerPairKey(rawSym) ? rawSym : null;
    const from = hours === 0
      ? Math.max(0, t - MAKER_TRADES_RETENTION_DAYS * 86_400_000)
      : Math.max(0, t - hours * 3_600_000);

    const windowOrders = store.makerOrdersRecent(from, t, symbol, MAKER_TELEMETRY_MAX_SCAN);
    const ordersTotal = store.makerOrdersCount(from, t, symbol);
    const trades = store.makerTradesRecent(from, t, symbol, Math.min(limit, MAKER_TELEMETRY_MAX_LIMIT));
    const pairSet = new Set<string>(store.makerTradePairs());
    for (const o of windowOrders) pairSet.add(o.pairKey);

    return {
      now: t,
      hours,
      from,
      to: t,
      retentionDays: MAKER_ORDERS_RETENTION_DAYS,
      symbol,
      earliestOrderAt: store.earliestMakerOrderAt(symbol),
      ordersShown: Math.min(limit, windowOrders.length),
      ordersTotal,
      availablePairs: [...pairSet].sort(),
      funnel: summarizeFunnelFromOrders(windowOrders),
      markoutSummary: summarizeMarkouts(windowOrders),
      hedgeSlipDist: summarizeHedgeSlip(windowOrders),
      orders: windowOrders.slice(0, limit),
      trades,
    };
  }

  function withDbAtomicity<T>(fn: () => T): T {
    const snap = sim.snapshot();
    const prevOrders = new Map(pendingOrderWrites);
    const prevTrades = new Map(pendingTradeWrites);
    const prevMarkouts = new Map(pendingMarkoutPatches);
    const prevHedgePatches = new Map(pendingOrderHedgePatches);
    try {
      const out = fn();
      if (
        sim.dbStatus().paused
        && pendingOrderWrites.size === 0
        && pendingTradeWrites.size === 0
        && pendingMarkoutPatches.size === 0
        && pendingOrderHedgePatches.size === 0
      ) {
        sim.setDbProblem(null);
      }
      return out;
    } catch (error) {
      sim.restore(snap);
      pendingOrderWrites.clear();
      for (const [k, v] of prevOrders) pendingOrderWrites.set(k, v);
      pendingTradeWrites.clear();
      for (const [k, v] of prevTrades) pendingTradeWrites.set(k, v);
      pendingMarkoutPatches.clear();
      for (const [k, v] of prevMarkouts) pendingMarkoutPatches.set(k, v);
      pendingOrderHedgePatches.clear();
      for (const [k, v] of prevHedgePatches) pendingOrderHedgePatches.set(k, v);
      cachedViewStats = null;
      dataEpoch++;
      logDbError('预测挂单写库事务失败，已回滚内存状态并暂停新挂单', error);
      throw error;
    }
  }

  function updateConfig(body: unknown, command?: DexCommandWrite): MakerConfig {
    const t = now();
    let nextCfg = parseMakerConfig(body, sim.config());
    withDbAtomicity(() => writeDexChange(
      command,
      String(t),
      () => store.writeLiveTransaction(() => {
        nextCfg = sim.updateConfig(body);
        store.setState(MAKER_CONFIG_KEY, nextCfg, t);
        persistRuntimeAndPositions(t);
      }),
    ));
    cachedViewStats = null;
    rebuildCandidates();
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    return nextCfg;
  }

  function stop(body: unknown, command?: DexCommandWrite): MakerConfig {
    // 必须在 writeDexChange（设置 commitAttempted=true）之前校验 sessionId + mode，
    // 否则 409 会落入 command-store 的 unknownRequest 分支而非 rejected。
    sim.assertStopSession(body);
    const t = now();
    const prevSessionId = sim.sessionId();
    let nextCfg = sim.config();
    withDbAtomicity(() => writeDexChange(
      command,
      prevSessionId,
      () => store.writeLiveTransaction(() => {
        nextCfg = sim.stopWithSession(body);
        store.setState(MAKER_CONFIG_KEY, nextCfg, t);
        persistRuntimeAndPositions(t);
      }),
    ));
    cachedViewStats = null;
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    return nextCfg;
  }

  function resetPaper(command?: DexCommandWrite): { ok: true; sessionId: string } {
    const t = now();
    let result = { sessionId: sim.sessionId() };
    withDbAtomicity(() => writeDexChange(
      command,
      'reset',
      () => store.writeLiveTransaction(() => {
        result = sim.resetPaper();
        store.resetMakerPaper(t, sim.runtime());
        store.setState(MAKER_SINCE_KEY, t, t);
      }),
    ));
    cachedViewStats = null;
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    return { ok: true, sessionId: result.sessionId };
  }

  return {
    config: (): MakerConfig => sim.config(),
    positions: (): MakerPosition[] => sim.activePositions(),
    runtime: () => sim.runtime(),
    usedVenues(): Set<LiveVenue> {
      const used = new Set<LiveVenue>();
      const cfg = sim.config();
      for (const pos of sim.activePositions()) {
        used.add('entropy');
        used.add(pos.hedgeVenue);
      }
      if (cfg.on) {
        for (const [key, pairCfg] of Object.entries(cfg.pairs)) {
          if (!pairCfg.enabled) continue;
          const parsed = parseMakerPairKey(key);
          if (!parsed) continue;
          used.add('entropy');
          used.add(parsed.hedgeVenue);
        }
      }
      if (browsed) {
        used.add('entropy');
        used.add('rh');
        used.add('lighter');
      }
      return used;
    },
    activeDepthTargets: activeDepthTargetsList,
    activeBinanceSymbols(): string[] {
      if (!candidateList.length) rebuildCandidates();
      const cfg = sim.config();
      const syms = new Set<string>();
      const addForPair = (pairKey: string) => {
        const entry = candidateByPair.get(pairKey);
        if (entry?.binanceMatch) syms.add(entry.binanceMatch.symbol);
      };
      for (const pos of sim.activePositions()) addForPair(pos.pairKey);
      if (cfg.on) {
        for (const [key, pCfg] of Object.entries(cfg.pairs)) {
          if (pCfg.enabled) addForPair(key);
        }
      }
      if (browsed) {
        for (const entry of candidateList) addForPair(entry.pairKey);
      }
      return [...syms];
    },
    activeEntropySymbols(): string[] {
      if (!candidateList.length) rebuildCandidates();
      const cfg = sim.config();
      const syms = new Set<string>();
      for (const pos of sim.activePositions()) {
        syms.add(pos.entropySymbol);
      }
      if (cfg.on) {
        for (const [key, pCfg] of Object.entries(cfg.pairs)) {
          if (!pCfg.enabled) continue;
          const parsed = parseMakerPairKey(key);
          if (parsed) syms.add(parsed.entropySymbol);
        }
      }
      if (browsed) {
        for (const entry of candidateList) syms.add(entry.entropySymbol);
      }
      return [...syms];
    },
    feedWanted(): boolean {
      const cfg = sim.config();
      if (browsed) return true;
      if (sim.activePositions().length > 0) return true;
      return cfg.on && Object.values(cfg.pairs).some(p => p.enabled);
    },
    hasVenueMarket(venue: LiveVenue, marketId: number): boolean {
      if (closed || !options.streamsRunning()) return false;
      if (venue === 'entropy') return true;
      return Boolean(candidatesByVenueMarket.get(`${venue}:${marketId}`)?.length);
    },
    rebuildCandidates,
    start(): void {
      ensureTimer();
    },
    onBinanceTick(binanceSymbol: string, top: TimedTopQuote, nowMs: number): void {
      if (closed || !options.streamsRunning()) return;
      sim.onBinanceQuote(binanceSymbol, top);
      const entries = candidatesByBinance.get(binanceSymbol);
      if (!entries?.length) return;
      stepActiveEntries(entries, nowMs, feeSnapshot());
      syncDepthTargetsIfChanged();
    },
    onVenueDepth(venue: LiveVenue, marketId: number, depth: DepthSnapshot, medianLagMs: number | null): void {
      if (closed || !options.streamsRunning()) return;
      if (venue === 'entropy') {
        const spec = options.getVenueMarkets('entropy').find(m => m.id === marketId);
        if (spec) sim.onEntropyDepth(spec.symbol, depth, medianLagMs);
      }
      const entries = candidatesByVenueMarket.get(`${venue}:${marketId}`);
      if (!entries?.length) return;
      stepActiveEntries(entries, now(), feeSnapshot());
      syncDepthTargetsIfChanged();
    },
    onEntropyTrades(marketId: number, trades: readonly MarketTrade[]): void {
      if (closed || !options.streamsRunning() || !trades.length) return;
      const spec = options.getVenueMarkets('entropy').find(m => m.id === marketId);
      if (!spec) return;
      const t = now();
      const snap = feeSnapshot();
      sim.onEntropyTrades(
        spec.symbol,
        trades,
        pairKey => {
          const entry = candidateByPair.get(pairKey);
          return entry ? contextOf(entry, t, snap) : undefined;
        },
        t,
      );
      flush(false);
      syncDepthTargetsIfChanged();
    },
    tick,
    flush,
    view,
    telemetryView,
    updateConfig,
    stop,
    resetPaper,
    close(): void {
      closed = true;
      if (timerHandle !== null) {
        clearInterval(timerHandle);
        timerHandle = null;
      }
      flush(true);
    },
  };
}
