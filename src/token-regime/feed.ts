// 币种阶段与见顶见底研判（tokenRegime）采集调度器与状态聚合（docs/token-regime.md）。
// - L049 双频轮询（页面 120s 内有查看 60s，后台空闲 120s，扣除本轮耗时）；
// - L089 写操作（观察池/标签/解锁）递增 writeEpoch，在途轮询不覆写已提交编辑，写后即时重算；
// - L206 使用 anySignal 组合停机信号与超时；L214 续录保护交由 store 层执行。
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import { untilAborted } from '../until-aborted.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import {
  createTokenRegimeAlertEngine,
  type TokenRegimeAlertsView,
} from './alerts.ts';
import {
  createTokenRegimeClients,
  type BulkMarketVenueRow,
  type TokenRegimeClients,
} from './clients.ts';
import {
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  sanitizeTokenRegimeError,
  shortHex,
  type TokenRegimeChainId,
} from './contracts.ts';
import {
  createTokenRegimeStore,
  type SaveAddressTagInput,
  type SaveUnlockEventInput,
  type SaveWatchedTokenInput,
  type TokenRegimeStore,
} from './store.ts';
import {
  applyRegimeDebounce,
  classifyRadarTags,
  classifyTransferFlow,
  compareSameVenueOi,
  evaluateTokenRegime,
  type AddressTagRecord,
  type DetailTimeRange,
  type DexSampleRecord,
  type HolderSnapshotRecord,
  type LiveVenueFundingQuote,
  type OnchainTransferRecord,
  type OverlaySeriesPoint,
  type PerpBarSample,
  type PerpHistoryInterval,
  type RadarRowView,
  type RegimeDebounceState,
  type RegimeEvaluationResult,
  type SearchCandidateResult,
  type SourceHealthItem,
  type TokenRegimeDetailView,
  type TokenRegimePhase,
  type TokenRegimeRefreshResult,
  type TokenRegimeStateView,
  type WatchedTokenRecord,
  type WatchedTokenSummaryView,
} from './types.ts';

export const TOKEN_REGIME_ACTIVE_POLL_MS = 60_000;
export const TOKEN_REGIME_IDLE_POLL_MS = 120_000;
export const TOKEN_REGIME_ACTIVE_VIEWER_TTL_MS = 120_000;
export const TOKEN_REGIME_REFRESH_COOLDOWN_MS = 10_000;
const FUNDING_FRESH_MS = 5 * 60_000;
const HOLDER_REFRESH_MS = 10 * 60_000;
const VALUATION_REFRESH_MS = 15 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const RING_MAX_POINTS = 1440;
const DEX_BUCKET_MS = 5 * 60_000;
const LARGE_TRANSFER_MIN_USD = 5_000;

export interface TokenRegimeLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface TokenRegimeFeedOptions {
  dir?: string;
  clients?: TokenRegimeClients;
  store?: TokenRegimeStore;
  perpetualQuotes?: () => readonly PerpetualQuote[];
  alertRobotName?: string | null;
  alertNotify?: (text: string, card?: FeishuCard) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  activePollMs?: number;
  idlePollMs?: number;
  activeViewerTtlMs?: number;
  refreshCooldownMs?: number;
  debounceRounds?: number;
}

export interface TokenRegimeFeed {
  stateView(options?: { touch?: boolean }): TokenRegimeStateView;
  detailView(id: string, range: DetailTimeRange, interval: PerpHistoryInterval, options?: { touch?: boolean }): TokenRegimeDetailView;
  searchCandidates(query: string, signal?: AbortSignal): Promise<SearchCandidateResult>;
  refreshNow(tokenId?: string | null, signal?: AbortSignal): Promise<TokenRegimeRefreshResult>;
  pollOnce(signal?: AbortSignal, options?: { targetTokenId?: string | null; forceSlow?: boolean }): Promise<TokenRegimeStateView>;
  saveWatchedToken(input: SaveWatchedTokenInput): TokenRegimeStateView;
  deleteWatchedToken(id: string): TokenRegimeStateView;
  saveAddressTag(input: SaveAddressTagInput): TokenRegimeStateView;
  deleteAddressTag(chainId: TokenRegimeChainId, address: string, tokenId: string | null): TokenRegimeStateView;
  saveUnlockEvent(input: SaveUnlockEventInput): TokenRegimeStateView;
  deleteUnlockEvent(id: string): TokenRegimeStateView;
  alertsView(): TokenRegimeAlertsView;
  saveAlerts(body: unknown): TokenRegimeAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
  loop(context: TokenRegimeLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

interface RingPoint {
  at: number;
  price: number | null;
  oiByVenue: Record<string, number>;
}

interface TokenRuntimeState {
  debounce: RegimeDebounceState;
  evaluation: RegimeEvaluationResult;
  lastVenueErrors: Record<string, string | null>;
  lastHolderAt: number;
  lastValuationAt: number;
  lastPerpSyncAt: number;
  lastPerp4hSyncAt: number;
  /** 记录已尝试首轮 100 根回补的交易所，防止未上线该币的交易所长期为 null 导致绕过节流反复拉 100 根。 */
  backfill1hAttemptedVenues: Set<string>;
  backfill4hAttemptedVenues: Set<string>;
}

function rangeMs(range: DetailTimeRange): number {
  if (range === '24h') return 86_400_000;
  if (range === '3d') return 3 * 86_400_000;
  if (range === '7d') return 7 * 86_400_000;
  return 30 * 86_400_000;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function findPointNear(points: readonly RingPoint[], targetAt: number, maxToleranceMs: number): RingPoint | null {
  let best: RingPoint | null = null;
  let bestDiff = Infinity;
  for (const p of points) {
    const diff = Math.abs(p.at - targetAt);
    if (diff <= maxToleranceMs && diff < bestDiff) {
      bestDiff = diff;
      best = p;
    }
  }
  return best;
}

export function createTokenRegimeFeed(options: TokenRegimeFeedOptions = {}): TokenRegimeFeed {
  const now = options.now ?? (() => Date.now());
  const log = options.log;
  const store = options.store ?? createTokenRegimeStore({ dir: options.dir, log });
  const clients = options.clients ?? createTokenRegimeClients({ now });
  const activePollMs = options.activePollMs ?? TOKEN_REGIME_ACTIVE_POLL_MS;
  const idlePollMs = options.idlePollMs ?? TOKEN_REGIME_IDLE_POLL_MS;
  const activeViewerTtlMs = options.activeViewerTtlMs ?? TOKEN_REGIME_ACTIVE_VIEWER_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? TOKEN_REGIME_REFRESH_COOLDOWN_MS;
  const debounceRounds = options.debounceRounds ?? 2;

  const alerts = createTokenRegimeAlertEngine({
    store,
    robotName: options.alertRobotName ?? null,
    notify: options.alertNotify,
    sendTest: options.alertSendTest,
    now,
    log,
  });

  const stopController = new AbortController();
  let stopped = false;
  let closed = false;
  let writeEpoch = 0;
  let lastViewerAt = 0;
  let lastManualRefreshAt = 0;
  let lastPruneAt = 0;
  let inflightPoll: Promise<TokenRegimeStateView> | null = null;

  // 24h 1 分钟内存环形缓冲（按 symbol 存储）
  const ringBySymbol = new Map<string, RingPoint[]>();
  // 最新公开批量 REST 衍生品快照（按 base 索引）
  let bulkRowsByBase = new Map<string, BulkMarketVenueRow[]>();
  let perpSourceMode: 'monitor_perpetual' | 'public_rest_fallback' = 'public_rest_fallback';
  let radarRows: RadarRowView[] = [];
  let sourceHealth: SourceHealthItem[] = [];
  const runtimeByTokenId = new Map<string, TokenRuntimeState>();

  function getOrInitRuntime(tokenId: string): TokenRuntimeState {
    let rt = runtimeByTokenId.get(tokenId);
    if (!rt) {
      const history = store.listRegimeHistory(tokenId, 1);
      const latest = history[0];
      rt = {
        debounce: {
          confirmed: latest?.toRegime ?? 'insufficient_data',
          confirmedSince: latest?.switchedAt ?? null,
          pendingCandidate: null,
          pendingCount: 0,
        },
        evaluation: {
          candidate: latest?.toRegime ?? 'insufficient_data',
          urgentDistribution: false,
          evidences: latest?.evidences ?? [],
          primaryEvidence: latest?.evidences[0]?.summary ?? '样本积累中，等待首轮四维数据采样。',
        },
        lastVenueErrors: {},
        lastHolderAt: 0,
        lastValuationAt: 0,
        lastPerpSyncAt: 0,
        lastPerp4hSyncAt: 0,
        backfill1hAttemptedVenues: new Set(),
        backfill4hAttemptedVenues: new Set(),
      };
      runtimeByTokenId.set(tokenId, rt);
    }
    return rt;
  }

  function buildTagLookup(tokenId: string): Map<string, AddressTagRecord> {
    const tags = store.listAddressTags(tokenId);
    const map = new Map<string, AddressTagRecord>();
    // 优先级：当前币种 manual > 全局 manual > builtin
    const rank = (t: AddressTagRecord) => (t.source === 'builtin' ? 1 : t.tokenId ? 3 : 2);
    for (const tag of tags) {
      const key = `${tag.chainId}:${normalizeEvmAddress(tag.address)}`;
      const existing = map.get(key);
      if (!existing || rank(tag) >= rank(existing)) {
        map.set(key, tag);
      }
    }
    return map;
  }

  function liveQuotesForSymbol(symbol: string, at: number): LiveVenueFundingQuote[] {
    const cleanSym = normalizeSymbol(symbol);
    const byVenue = new Map<string, LiveVenueFundingQuote>();

    // 1. 优先读平台 11 所实时快照（零额外 WS）
    const live = options.perpetualQuotes?.() ?? [];
    for (const q of live) {
      if (q.comparable === false || q.delisting === true) continue;
      const base = normalizeSymbol(q.base || '');
      if (base !== cleanSym) continue;
      const price = q.mark ?? (q.bid !== null && q.ask !== null ? (q.bid + q.ask) / 2 : q.last);
      const fundingFresh =
        q.fundingRate !== null
        && Number.isFinite(q.fundingRate)
        && Math.abs(q.fundingRate) < 1
        && q.fundingIntervalHours !== null
        && Number.isFinite(q.fundingIntervalHours)
        && q.fundingIntervalHours > 0
        && q.fundingIntervalHours <= 168
        && (q.fundingAt === undefined || at - q.fundingAt <= FUNDING_FRESH_MS);
      const rate8h = fundingFresh ? q.fundingRate! * (8 / q.fundingIntervalHours!) : null;
      const rateAnn = fundingFresh ? q.fundingRate! * (8760 / q.fundingIntervalHours!) * 100 : null;
      const existing = byVenue.get(q.exchange);
      if (!existing || (existing.fundingRate8h === null && rate8h !== null)) {
        byVenue.set(q.exchange, {
          exchange: q.exchange,
          symbol: q.symbol,
          price: price ?? existing?.price ?? null,
          bid: q.bid,
          ask: q.ask,
          mark: q.mark,
          fundingRateRaw: fundingFresh ? q.fundingRate : null,
          fundingIntervalHours: fundingFresh ? q.fundingIntervalHours : null,
          fundingRate8h: rate8h,
          fundingAnnualizedPct: rateAnn,
          oiCoin: existing?.oiCoin ?? null,
          oiUsd: existing?.oiUsd ?? null,
          volume24hUsd: existing?.volume24hUsd ?? null,
          updatedAt: q.receivedAt || at,
        });
      }
    }

    // 2. 叠加公开批量 REST 的按币 OI、成交额与兜底价格/费率
    for (const row of bulkRowsByBase.get(cleanSym) ?? []) {
      const existing = byVenue.get(row.exchange);
      if (existing) {
        if (existing.price === null && row.price !== null) existing.price = row.price;
        if (existing.fundingRate8h === null && row.fundingRate8h !== null) {
          existing.fundingRate8h = row.fundingRate8h;
          existing.fundingAnnualizedPct = row.fundingAnnualizedPct;
        }
        if (row.oiCoin !== null) existing.oiCoin = row.oiCoin;
        if (row.oiUsd !== null) existing.oiUsd = row.oiUsd;
        if (row.volume24hUsd !== null) existing.volume24hUsd = row.volume24hUsd;
      } else {
        byVenue.set(row.exchange, {
          exchange: row.exchange,
          symbol: row.symbol,
          price: row.price,
          bid: null,
          ask: null,
          mark: row.price,
          fundingRateRaw: row.fundingRate8h,
          fundingIntervalHours: row.fundingRate8h !== null ? 8 : null,
          fundingRate8h: row.fundingRate8h,
          fundingAnnualizedPct: row.fundingAnnualizedPct,
          oiCoin: row.oiCoin,
          oiUsd: row.oiUsd,
          volume24hUsd: row.volume24hUsd,
          updatedAt: row.updatedAt,
        });
      }
    }

    return [...byVenue.values()].sort((a, b) => (b.oiUsd ?? 0) - (a.oiUsd ?? 0) || a.exchange.localeCompare(b.exchange));
  }

  function updateRing(symbol: string, at: number, price: number | null, oiByVenue: Record<string, number>): void {
    const bucket = Math.floor(at / 60_000) * 60_000;
    const list = ringBySymbol.get(symbol) ?? [];
    const last = list[list.length - 1];
    if (last && last.at === bucket) {
      if (price !== null) last.price = price;
      Object.assign(last.oiByVenue, oiByVenue);
    } else {
      list.push({ at: bucket, price, oiByVenue: { ...oiByVenue } });
      if (list.length > RING_MAX_POINTS) {
        list.splice(0, list.length - RING_MAX_POINTS);
      }
      ringBySymbol.set(symbol, list);
    }
  }

  function buildRadarRows(at: number, binanceOiMap: Map<string, number>): RadarRowView[] {
    const watchedBySym = new Map<string, string>();
    for (const w of store.listWatchedTokens()) {
      watchedBySym.set(normalizeSymbol(w.symbol), w.id);
    }

    const live = options.perpetualQuotes?.() ?? [];
    const liveValid = live.filter(q => q.comparable !== false && q.delisting !== true);
    perpSourceMode = liveValid.length > 0 ? 'monitor_perpetual' : 'public_rest_fallback';

    interface Agg {
      symbol: string;
      assetClass: string;
      prices: number[];
      fundingRates8h: number[];
      fundingAnns: number[];
      fundingVenues: Set<string>;
      change24hs: number[];
      oiByVenue: Record<string, number>;
      oiUsdTotal: number;
      oiPrimaryVenue: string | null;
      oiPrimaryUsd: number;
      volume24hUsd: number;
      hasVol: boolean;
      venues: Set<string>;
      updatedAt: number;
    }

    const map = new Map<string, Agg>();
    const ensure = (sym: string, assetClass = 'crypto'): Agg => {
      let a = map.get(sym);
      if (!a) {
        a = {
          symbol: sym,
          assetClass,
          prices: [],
          fundingRates8h: [],
          fundingAnns: [],
          fundingVenues: new Set(),
          change24hs: [],
          oiByVenue: {},
          oiUsdTotal: 0,
          oiPrimaryVenue: null,
          oiPrimaryUsd: -1,
          volume24hUsd: 0,
          hasVol: false,
          venues: new Set(),
          updatedAt: at,
        };
        map.set(sym, a);
      } else if (a.assetClass === 'crypto' && assetClass !== 'crypto') {
        a.assetClass = assetClass;
      }
      return a;
    };

    for (const q of liveValid) {
      const sym = normalizeSymbol(q.base || '');
      if (!sym) continue;
      const ac = q.assetClass?.toLowerCase() || (q.base?.startsWith('EQUITY:') ? 'equity' : 'crypto');
      const agg = ensure(sym, ac);
      agg.venues.add(q.exchange);
      const px = q.mark ?? (q.bid !== null && q.ask !== null ? (q.bid + q.ask) / 2 : q.last);
      if (px !== null && Number.isFinite(px) && px > 0) agg.prices.push(px);
      const freshFunding =
        q.fundingRate !== null
        && Number.isFinite(q.fundingRate)
        && Math.abs(q.fundingRate) < 1
        && q.fundingIntervalHours !== null
        && Number.isFinite(q.fundingIntervalHours)
        && q.fundingIntervalHours > 0
        && q.fundingIntervalHours <= 168
        && (q.fundingAt === undefined || at - q.fundingAt <= FUNDING_FRESH_MS);
      if (freshFunding && !agg.fundingVenues.has(q.exchange)) {
        agg.fundingVenues.add(q.exchange);
        agg.fundingRates8h.push(q.fundingRate! * (8 / q.fundingIntervalHours!));
        agg.fundingAnns.push(q.fundingRate! * (8760 / q.fundingIntervalHours!) * 100);
      }
    }

    for (const [sym, rows] of bulkRowsByBase) {
      const agg = ensure(sym, 'crypto');
      for (const r of rows) {
        agg.venues.add(r.exchange);
        if (r.price !== null && r.price > 0) agg.prices.push(r.price);
        if (r.change24hPct !== null) agg.change24hs.push(r.change24hPct);
        if (r.fundingRate8h !== null && !agg.fundingVenues.has(r.exchange)) {
          agg.fundingVenues.add(r.exchange);
          agg.fundingRates8h.push(r.fundingRate8h);
          if (r.fundingAnnualizedPct !== null) agg.fundingAnns.push(r.fundingAnnualizedPct);
        }
        const oiCoin = r.exchange === 'binance' ? (binanceOiMap.get(sym) ?? r.oiCoin) : r.oiCoin;
        if (oiCoin !== null && oiCoin > 0) {
          agg.oiByVenue[r.exchange] = oiCoin;
          const usd = r.oiUsd ?? (r.price !== null ? oiCoin * r.price : 0);
          agg.oiUsdTotal += usd;
          if (usd > agg.oiPrimaryUsd) {
            agg.oiPrimaryUsd = usd;
            agg.oiPrimaryVenue = r.exchange;
          }
        }
        if (r.volume24hUsd !== null && r.volume24hUsd >= 0) {
          agg.volume24hUsd += r.volume24hUsd;
          agg.hasVol = true;
        }
      }
    }

    const out: RadarRowView[] = [];
    for (const agg of map.values()) {
      const price = median(agg.prices);
      updateRing(agg.symbol, at, price, agg.oiByVenue);
      const ring = ringBySymbol.get(agg.symbol) ?? [];
      const p5 = findPointNear(ring, at - 5 * 60_000, 3 * 60_000);
      const p15 = findPointNear(ring, at - 15 * 60_000, 5 * 60_000);
      const p1h = findPointNear(ring, at - 3_600_000, 15 * 60_000);
      const p4h = findPointNear(ring, at - 4 * 3_600_000, 30 * 60_000);

      const pctChg = (prev: number | null | undefined) =>
        price !== null && prev !== null && prev !== undefined && prev > 0 ? ((price - prev) / prev) * 100 : null;

      const oi15m = p15 ? compareSameVenueOi(p15.oiByVenue, agg.oiByVenue).changePct : null;
      const oi1h = p1h ? compareSameVenueOi(p1h.oiByVenue, agg.oiByVenue).changePct : null;
      const oi4h = p4h ? compareSameVenueOi(p4h.oiByVenue, agg.oiByVenue).changePct : null;

      const fundingRate8h = median(agg.fundingRates8h);
      const fundingAnnualizedPct = fundingRate8h !== null ? fundingRate8h * (8760 / 8) * 100 : null;
      const fundingSpreadAnnPct =
        agg.fundingAnns.length >= 2
          ? Math.max(...agg.fundingAnns) - Math.min(...agg.fundingAnns)
          : null;

      const change5mPct = pctChg(p5?.price);
      const change15mPct = pctChg(p15?.price);
      const change1hPct = pctChg(p1h?.price);
      const change4hPct = pctChg(p4h?.price);
      const change24hPct = median(agg.change24hs);

      const { tags, intensity } = classifyRadarTags({
        fundingRate8h,
        fundingSpreadAnnPct,
        fundingVenueCount: agg.fundingAnns.length,
        oiChange15mPct: oi15m,
        oiChange1hPct: oi1h,
        change15mPct,
        change1hPct,
      });

      const oiPrimaryCoin = agg.oiPrimaryVenue ? (agg.oiByVenue[agg.oiPrimaryVenue] ?? null) : null;
      const oiUsd = agg.oiUsdTotal > 0 ? agg.oiUsdTotal : null;
      const volume24hUsd = agg.hasVol ? agg.volume24hUsd : null;

      out.push({
        symbol: agg.symbol,
        assetClass: agg.assetClass,
        price,
        change5mPct,
        change15mPct,
        change1hPct,
        change4hPct,
        change24hPct,
        fundingRate8h,
        fundingAnnualizedPct,
        fundingSpreadAnnPct,
        fundingVenueCount: agg.fundingAnns.length,
        oiCoin: oiPrimaryCoin,
        oiUsd,
        oiPrimaryVenue: agg.oiPrimaryVenue,
        oiChange15mPct: oi15m,
        oiChange1hPct: oi1h,
        oiChange4hPct: oi4h,
        volume24hUsd,
        oiToVolume24h: oiUsd !== null && volume24hUsd !== null && volume24hUsd > 0 ? oiUsd / volume24hUsd : null,
        venues: [...agg.venues].sort(),
        tags,
        intensity,
        watchedTokenId: watchedBySym.get(agg.symbol) ?? null,
        updatedAt: at,
      });
    }

    out.sort((a, b) => b.intensity - a.intensity || (b.oiUsd ?? 0) - (a.oiUsd ?? 0) || a.symbol.localeCompare(b.symbol));
    return out;
  }

  function aggregateBarsByBucket(bars: readonly PerpBarSample[]): Array<{
    bucketTs: number;
    price: number | null;
    oiByVenue: Record<string, number>;
    fundingByVenue: Record<string, number>;
  }> {
    const byTs = new Map<number, { prices: number[]; oiByVenue: Record<string, number>; fundingByVenue: Record<string, number> }>();
    for (const b of bars) {
      let g = byTs.get(b.bucketTs);
      if (!g) {
        g = { prices: [], oiByVenue: {}, fundingByVenue: {} };
        byTs.set(b.bucketTs, g);
      }
      if (b.closePrice !== null && Number.isFinite(b.closePrice) && b.closePrice > 0) g.prices.push(b.closePrice);
      if (b.oiCoin !== null && Number.isFinite(b.oiCoin) && b.oiCoin >= 0) g.oiByVenue[b.exchange] = b.oiCoin;
      if (b.fundingRate8h !== null && Number.isFinite(b.fundingRate8h)) g.fundingByVenue[b.exchange] = b.fundingRate8h;
    }
    return [...byTs.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([bucketTs, g]) => ({
        bucketTs,
        price: median(g.prices),
        oiByVenue: g.oiByVenue,
        fundingByVenue: g.fundingByVenue,
      }));
  }

  function evaluateAndSyncToken(token: WatchedTokenRecord, at: number, emitAlerts: boolean): WatchedTokenSummaryView {
    const rt = getOrInitRuntime(token.id);
    const liveQuotes = liveQuotesForSymbol(token.symbol, at);
    const livePrices = liveQuotes.map(q => q.price).filter((p): p is number => p !== null && p > 0);
    const liveFundings = liveQuotes.map(q => q.fundingRate8h).filter((f): f is number => f !== null);
    const liveAnns = liveQuotes.map(q => q.fundingAnnualizedPct).filter((f): f is number => f !== null);

    const bars1h = store.queryPerpBars(token.id, '1h', at - 30 * 86_400_000, at);
    const buckets1h = aggregateBarsByBucket(bars1h);
    const bars4h = store.queryPerpBars(token.id, '4h', at - 30 * 86_400_000, at);
    const buckets4h = aggregateBarsByBucket(bars4h);
    const latestBucket = buckets1h.at(-1) ?? buckets4h.at(-1);
    const price = median(livePrices) ?? latestBucket?.price ?? null;

    // 14d 区间位置（合并 4h 长窗与 1h 近窗，避免新加币 1h 仅 100 根 ≈ 4.1 天失真）与短均线
    const window14dStart = at - 14 * 86_400_000;
    const pricePoints14d: Array<{ ts: number; price: number }> = [];
    for (const b of buckets4h) {
      if (b.bucketTs >= window14dStart && b.price !== null) pricePoints14d.push({ ts: b.bucketTs, price: b.price });
    }
    for (const b of buckets1h) {
      if (b.bucketTs >= window14dStart && b.price !== null) pricePoints14d.push({ ts: b.bucketTs, price: b.price });
    }
    if (price !== null) pricePoints14d.push({ ts: at, price });

    let pricePercentile14d: number | null = null;
    let drawdownFromHighPct: number | null = null;
    let gainFromLowPct: number | null = null;
    let priceSpanDays: number | null = null;
    if (pricePoints14d.length >= 4 && price !== null) {
      let low = Infinity;
      let high = -Infinity;
      let minTs = Infinity;
      let maxTs = -Infinity;
      for (const p of pricePoints14d) {
        if (p.price < low) low = p.price;
        if (p.price > high) high = p.price;
        if (p.ts < minTs) minTs = p.ts;
        if (p.ts > maxTs) maxTs = p.ts;
      }
      pricePercentile14d = high > low ? ((price - low) / (high - low)) * 100 : 50;
      drawdownFromHighPct = high > 0 ? Math.max(0, ((high - price) / high) * 100) : 0;
      gainFromLowPct = low > 0 ? ((price - low) / low) * 100 : 0;
      priceSpanDays = Math.min(14, Math.max(0, (maxTs - minTs) / 86_400_000));
    }

    const findBucketAt = (list: readonly (typeof buckets1h)[number][], targetMs: number, tolMs: number) => {
      let best: (typeof buckets1h)[number] | null = null;
      let diff = Infinity;
      for (const b of list) {
        const d = Math.abs(b.bucketTs - targetMs);
        if (d <= tolMs && d < diff) {
          diff = d;
          best = b;
        }
      }
      return best;
    };

    const b1h = findBucketAt(buckets1h, at - 3_600_000, 90 * 60_000);
    const b4h = findBucketAt(buckets1h, at - 4 * 3_600_000, 2 * 3_600_000) ?? findBucketAt(buckets4h, at - 4 * 3_600_000, 3 * 3_600_000);
    const b24h = findBucketAt(buckets1h, at - 24 * 3_600_000, 4 * 3_600_000) ?? findBucketAt(buckets4h, at - 24 * 3_600_000, 6 * 3_600_000);
    const b7d = findBucketAt(buckets1h, at - 7 * 86_400_000, 12 * 3_600_000) ?? findBucketAt(buckets4h, at - 7 * 86_400_000, 12 * 3_600_000);

    const pctDiff = (prev: number | null | undefined) =>
      price !== null && prev !== null && prev !== undefined && prev > 0 ? ((price - prev) / prev) * 100 : null;

    const change1hPct = pctDiff(b1h?.price);
    const change24hPct = pctDiff(b24h?.price);
    const change7dPct = pctDiff(b7d?.price);

    const last24Prices = buckets1h.slice(-24).map(b => b.price).filter((p): p is number => p !== null);
    const shortMa = last24Prices.length >= 4 ? last24Prices.reduce((s, v) => s + v, 0) / last24Prices.length : null;
    const aboveShortMa = shortMa !== null && price !== null ? price >= shortMa : null;

    // 同集合按币 OI 比较（实时 oiByVenue 与历史桶比对，缺失腿绝不计入）
    const oiNowByVenue: Record<string, number> = { ...(latestBucket?.oiByVenue ?? {}) };
    for (const q of liveQuotes) {
      if (q.oiCoin !== null && q.oiCoin >= 0) oiNowByVenue[q.exchange] = q.oiCoin;
    }
    const cmp1h = compareSameVenueOi(b1h?.oiByVenue ?? {}, oiNowByVenue);
    const cmp4h = compareSameVenueOi(b4h?.oiByVenue ?? {}, oiNowByVenue);
    const cmp24h = compareSameVenueOi(b24h?.oiByVenue ?? {}, oiNowByVenue);
    const oiSharedVenues = cmp24h.sharedVenues.length > 0
      ? cmp24h.sharedVenues
      : cmp4h.sharedVenues.length > 0
        ? cmp4h.sharedVenues
        : Object.keys(oiNowByVenue).sort();
    const oiCoinTotal = oiSharedVenues.length > 0
      ? oiSharedVenues.reduce((sum, v) => sum + (oiNowByVenue[v] ?? 0), 0)
      : null;

    const fundingRate8h = median(liveFundings) ?? median(Object.values(latestBucket?.fundingByVenue ?? {}));
    const fundingAnnualizedPct = fundingRate8h !== null ? fundingRate8h * (8760 / 8) * 100 : null;
    const fundingSpreadAnnPct = liveAnns.length >= 2 ? Math.max(...liveAnns) - Math.min(...liveAnns) : null;

    // 前 4h 资金费率均值（供费率坍塌判断）
    const prev4hBuckets = buckets1h.filter(b => b.bucketTs >= at - 5 * 3_600_000 && b.bucketTs <= at - 3_600_000);
    const prev4hRates: number[] = [];
    const prev4hByVenue = new Map<string, number[]>();
    for (const b of prev4hBuckets) {
      for (const [ex, rate] of Object.entries(b.fundingByVenue)) {
        prev4hRates.push(rate);
        const arr = prev4hByVenue.get(ex) ?? [];
        arr.push(rate);
        prev4hByVenue.set(ex, arr);
      }
    }
    const fundingPrev4hAvg8h = prev4hRates.length > 0
      ? prev4hRates.reduce((s, v) => s + v, 0) / prev4hRates.length
      : null;

    // 链上 24h & 1h 汇总（严格剔除 internal_cex_rebalance）
    const transfers24h = store.queryOnchainTransfers(token.id, at - 86_400_000, 500);
    let cexInflow24hUsd = 0;
    let cexOutflow24hUsd = 0;
    let cexInflow1hUsd = 0;
    let cexOutflow1hUsd = 0;
    let mmOrTreasuryInflow24hUsd = 0;
    let internalRebalanceCount24h = 0;
    const recent1hTransfers: OnchainTransferRecord[] = [];
    for (const tx of transfers24h) {
      if (tx.flowType === 'internal_cex_rebalance') {
        internalRebalanceCount24h++;
        continue;
      }
      const usd = tx.usdValue ?? (price !== null ? tx.amountTokens * price : 0);
      if (tx.flowType === 'cex_inflow') {
        cexInflow24hUsd += usd;
        if (tx.fromTagType === 'market_maker' || tx.fromTagType === 'treasury') {
          mmOrTreasuryInflow24hUsd += usd;
        }
        if (tx.timestamp >= at - 3_600_000) {
          cexInflow1hUsd += usd;
          recent1hTransfers.push(tx);
        }
      } else if (tx.flowType === 'cex_outflow') {
        cexOutflow24hUsd += usd;
        if (tx.timestamp >= at - 3_600_000) cexOutflow1hUsd += usd;
      }
    }
    const hasOnchain = token.chains.length > 0;
    const cexNetInflow24hUsd = hasOnchain ? cexInflow24hUsd - cexOutflow24hUsd : null;
    const cexNetInflow1hUsd = hasOnchain ? cexInflow1hUsd - cexOutflow1hUsd : null;

    const holderSnaps = store.getLatestHolderSnapshots(token.id);
    const top10HolderPct = holderSnaps.find(h => h.top10Pct !== null)?.top10Pct ?? null;

    // DEX 最新与 24h 深度变化
    const dexList = store.queryDexSamples(token.id, at - 86_400_000);
    const latestDex = dexList.at(-1) ?? null;
    const earliestDex = dexList.length >= 2 ? dexList[0]! : null;
    const dexLiqChg24h =
      latestDex && earliestDex && earliestDex.liquidityUsd > 0
        ? ((latestDex.liquidityUsd - earliestDex.liquidityUsd) / earliestDex.liquidityUsd) * 100
        : null;

    // 估值与真假解锁日历
    const latestVal = store.getLatestValuationSample(token.id);
    const unlocks = store.listUnlockEvents(token.id);
    let realUnlock7dTokens = 0;
    let realUnlock7dPct: number | null = null;
    let nominalUnlock7dTokens = 0;
    const realRecipients = new Set<string>();
    for (const u of unlocks) {
      if (u.unlockAt < at || u.unlockAt > at + 7 * 86_400_000) continue;
      if (u.pressureClass === 'external_real') {
        realUnlock7dTokens += u.amountTokens;
        if (u.pctCirculating !== null) realUnlock7dPct = (realUnlock7dPct ?? 0) + u.pctCirculating;
        if (u.recipientAddress) realRecipients.add(normalizeEvmAddress(u.recipientAddress));
      } else {
        nominalUnlock7dTokens += u.amountTokens;
      }
    }
    let realUnlockRecipientOutflowUsd = 0;
    if (realRecipients.size > 0) {
      for (const tx of transfers24h) {
        if (tx.flowType === 'cex_inflow' && realRecipients.has(normalizeEvmAddress(tx.fromAddress))) {
          realUnlockRecipientOutflowUsd += tx.usdValue ?? (price !== null ? tx.amountTokens * price : 0);
        }
      }
    }

    const evalRes = evaluateTokenRegime({
      symbol: token.symbol,
      now: at,
      price,
      pricePercentile14d,
      priceSpanDays,
      drawdownFromHighPct,
      gainFromLowPct,
      change1hPct,
      change24hPct,
      change7dPct,
      aboveShortMa,
      historyBarsCount: Math.max(buckets1h.length, buckets4h.length),
      oiSharedVenues,
      oiChange1hPct: cmp1h.changePct,
      oiChange4hPct: cmp4h.changePct,
      oiChange24hPct: cmp24h.changePct,
      fundingRate8h,
      fundingPrev4hAvg8h,
      fundingSpreadAnnPct,
      fundingVenueCount: liveAnns.length,
      hasOnchainBinding: hasOnchain,
      cexInflow24hUsd: hasOnchain ? cexInflow24hUsd : null,
      cexNetInflow24hUsd,
      cexInflow1hUsd: hasOnchain ? cexInflow1hUsd : null,
      mmOrTreasuryInflow24hUsd,
      internalCexRebalanceCount24h: internalRebalanceCount24h,
      top10HolderPct,
      dexSellShareH1: latestDex?.sellShareH1 ?? null,
      dexLiquidityChange24hPct: dexLiqChg24h,
      tvlFdvRatio: latestVal?.tvlFdvRatio ?? null,
      realUnlock7dTokens,
      realUnlock7dPct,
      nominalUnlock7dTokens,
      realUnlockRecipientOutflowUsd,
    });

    let regimeSwitchForAlert: {
      from: TokenRegimePhase;
      to: TokenRegimePhase;
      prevDurationMs: number | null;
      evidences: typeof evalRes.evidences;
    } | null = null;

    // 仅在后台采样/显式刷新轮（emitAlerts=true）推进防抖与落盘阶段迁移历史，避免读接口提前击穿防抖或吞掉飞书切换告警。
    if (emitAlerts) {
      const prevSince = rt.debounce.confirmedSince;
      const debounced = applyRegimeDebounce(rt.debounce, evalRes, at, debounceRounds);
      rt.debounce = debounced.next;
      rt.evaluation = evalRes;

      if (debounced.switched && debounced.fromRegime && debounced.toRegime) {
        store.appendRegimeHistory({
          tokenId: token.id,
          fromRegime: debounced.fromRegime,
          toRegime: debounced.toRegime,
          switchedAt: at,
          evidences: evalRes.evidences,
        });
        regimeSwitchForAlert = {
          from: debounced.fromRegime,
          to: debounced.toRegime,
          prevDurationMs: prevSince !== null ? Math.max(0, at - prevSince) : null,
          evidences: evalRes.evidences,
        };
      }

      const venueFunding = liveQuotes.map(q => {
        const hist = prev4hByVenue.get(q.exchange);
        // 严格按同交易所对比前 4h 费率基线，绝不向无历史所借用他所均值，防止跨所错配误报费率坍塌
        const avg = hist && hist.length > 0 ? hist.reduce((s, v) => s + v, 0) / hist.length : null;
        return { exchange: q.exchange, current8h: q.fundingRate8h, prev4hAvg8h: avg };
      });
      alerts.evaluateToken({
        tokenId: token.id,
        symbol: token.symbol,
        now: at,
        price,
        regimeSwitch: regimeSwitchForAlert,
        recentTransfers: recent1hTransfers,
        cexInflow1hNetUsd: cexNetInflow1hUsd,
        oiNowByVenue,
        oi1hAgoByVenue: b1h?.oiByVenue ?? {},
        oi4hAgoByVenue: b4h?.oiByVenue ?? {},
        venueFunding,
      });
    }

    const fdvUsd = latestVal?.fdvUsd
      ?? (token.totalSupply !== null && price !== null ? token.totalSupply * price : null)
      ?? latestDex?.pools.find(p => p.fdvUsd !== null)?.fdvUsd
      ?? null;
    const tvlUsd = latestVal?.tvlUsd ?? null;
    const tvlFdvRatio = tvlUsd !== null && fdvUsd !== null && fdvUsd > 0 ? tvlUsd / fdvUsd : latestVal?.tvlFdvRatio ?? null;

    return {
      id: token.id,
      symbol: token.symbol,
      displayName: token.displayName,
      llamaSlug: token.llamaSlug,
      totalSupply: token.totalSupply,
      notes: token.notes,
      enabled: token.enabled,
      chains: token.chains,
      regime: rt.debounce.confirmed,
      candidateRegime: evalRes.candidate,
      pendingCount: rt.debounce.pendingCount,
      regimeSince: rt.debounce.confirmedSince,
      primaryEvidence: evalRes.primaryEvidence,
      evidences: evalRes.evidences,
      price,
      change24hPct,
      fundingRate8h,
      fundingAnnualizedPct,
      oiCoinTotal,
      oiSharedVenues,
      oiChange24hPct: cmp24h.changePct,
      cexNetInflow24hUsd,
      cexInflow24hUsd: hasOnchain ? cexInflow24hUsd : null,
      cexOutflow24hUsd: hasOnchain ? cexOutflow24hUsd : null,
      dexSellShareH1: latestDex?.sellShareH1 ?? null,
      dexBuySellRatioH1: latestDex?.buySellRatioH1 ?? null,
      tvlUsd,
      fdvUsd,
      tvlFdvRatio,
      upcomingRealUnlock7dTokens: realUnlock7dTokens,
      upcomingRealUnlock7dPct: realUnlock7dPct,
      updatedAt: at,
    };
  }

  function buildStateView(at: number): TokenRegimeStateView {
    const watched = store.listWatchedTokens();
    const summaries = watched.map(t => evaluateAndSyncToken(t, at, false));
    const st = store.status();
    const alertSummary = alerts.summary();
    const highRiskOrSqueezeCount = summaries.filter(
      s => s.regime === 'distribution_warning' || s.regime === 'accumulation_squeeze',
    ).length;

    const sources: SourceHealthItem[] = [
      ...sourceHealth,
      {
        key: 'sqlite',
        label: '独立 SQLite',
        ok: !st.degraded,
        degraded: st.degraded,
        at,
        cooldownUntil: null,
        detail: st.degraded ? '内存只读降级（写接口 503）' : 'token-regime.sqlite WAL 正常',
        error: st.error,
      },
    ];

    return {
      generatedAt: at,
      storageAvailable: !st.degraded,
      storageError: st.error,
      perpSourceMode,
      sources,
      kpis: {
        radarCandidateCount: radarRows.filter(r => r.tags.length > 0).length,
        watchedCount: summaries.length,
        watchedLimit: 20,
        highRiskOrSqueezeCount,
        alerts24hCount: alertSummary.recent24hCount,
      },
      radar: radarRows.slice(0, 120),
      watchlist: summaries,
      alerts: alertSummary,
    };
  }

  async function runPoll(opts: { targetTokenId?: string | null; forceSlow?: boolean } = {}): Promise<TokenRegimeStateView> {
    const startEpoch = writeEpoch;
    const at = now();
    const pollSignal = anySignal([stopController.signal], 45_000);
    const health: SourceHealthItem[] = [];

    // 1. 全市场批量衍生品 + 雷达更新
    const bulkRes = await clients.fetchBulkPerpMarkets(pollSignal);
    const nextBulk = new Map<string, BulkMarketVenueRow[]>();
    for (const r of bulkRes.rows) {
      const arr = nextBulk.get(r.base) ?? [];
      arr.push(r);
      nextBulk.set(r.base, arr);
    }
    if (bulkRes.rows.length > 0) bulkRowsByBase = nextBulk;

    const liveCount = (options.perpetualQuotes?.() ?? []).length;
    health.push({
      key: 'monitor_perpetual',
      label: '11 所实时永续',
      ok: liveCount > 0 || bulkRes.rows.length > 0,
      degraded: liveCount === 0,
      at,
      cooldownUntil: null,
      detail: liveCount > 0 ? `复用平台内存快照（${liveCount} 条）` : '公开 REST 兜底模式',
      error: null,
    });

    const bulkOkCount = Object.values(bulkRes.venueStatus).filter(v => v.ok).length;
    const bulkTotal = Math.max(1, Object.keys(bulkRes.venueStatus).length);
    const bulkErrors = Object.entries(bulkRes.venueStatus)
      .filter(([, v]) => !v.ok && v.error)
      .map(([k, v]) => `${k}:${v.error}`);
    health.push({
      key: 'bulk_perp',
      label: '全市场按币 OI 批量',
      ok: bulkOkCount > 0,
      degraded: bulkOkCount < bulkTotal,
      at,
      cooldownUntil: null,
      detail: `${bulkOkCount}/${bulkTotal} 所正常`,
      error: bulkErrors.length > 0 ? bulkErrors.join('；') : null,
    });

    // 先初筛一轮，挑出 Top 20 候选币和观察池币种补查 Binance 单币 OI
    const preliminary = buildRadarRows(at, new Map());
    const watchedList = store.listWatchedTokens().filter(t => t.enabled);
    const targetTokens = opts.targetTokenId
      ? watchedList.filter(t => t.id === opts.targetTokenId)
      : watchedList;

    const binanceOiTargets = [
      ...new Set([
        ...targetTokens.map(t => t.symbol),
        ...preliminary.filter(r => r.tags.length > 0).slice(0, 20).map(r => r.symbol),
      ]),
    ].slice(0, 20);
    const bnOiMap = await clients.fetchBinanceOpenInterestBatch(binanceOiTargets, pollSignal).catch(() => new Map<string, number>());
    radarRows = buildRadarRows(at, bnOiMap);

    // 2. DexScreener 批量合包（所有观察币链合约一次合并请求）
    const allChainAddrs = targetTokens.flatMap(t => t.chains.map(c => c.tokenAddress));
    let dexBatchErr: string | null = null;
    if (allChainAddrs.length > 0) {
      const dexBatch = await clients.fetchDexScreenerBatch(allChainAddrs, pollSignal);
      dexBatchErr = dexBatch.error;
      const bucketAt = Math.floor(at / DEX_BUCKET_MS) * DEX_BUCKET_MS;
      for (const token of targetTokens) {
        let aggLiq = 0, volM5 = 0, volH1 = 0, volH6 = 0, volH24 = 0;
        let bM5 = 0, sM5 = 0, bH1 = 0, sH1 = 0, bH24 = 0, sH24 = 0;
        const pools: DexSampleRecord['pools'] = [];
        for (const ch of token.chains) {
          const hit = dexBatch.byAddress.get(normalizeEvmAddress(ch.tokenAddress));
          if (!hit) continue;
          aggLiq += hit.liquidityUsd;
          volM5 += hit.volumeM5;
          volH1 += hit.volumeH1;
          volH6 += hit.volumeH6;
          volH24 += hit.volumeH24;
          bM5 += hit.buysM5;
          sM5 += hit.sellsM5;
          bH1 += hit.buysH1;
          sH1 += hit.sellsH1;
          bH24 += hit.buysH24;
          sH24 += hit.sellsH24;
          pools.push(...hit.pools);
        }
        if (pools.length > 0 && writeEpoch === startEpoch) {
          const totalTxH1 = bH1 + sH1;
          store.upsertDexSample({
            tokenId: token.id,
            bucketAt,
            liquidityUsd: aggLiq,
            volumeM5: volM5,
            volumeH1: volH1,
            volumeH6: volH6,
            volumeH24: volH24,
            buysM5: bM5,
            sellsM5: sM5,
            buysH1: bH1,
            sellsH1: sH1,
            buysH24: bH24,
            sellsH24: sH24,
            sellShareH1: totalTxH1 > 0 ? sH1 / totalTxH1 : null,
            buySellRatioH1: sH1 > 0 ? bH1 / sH1 : bH1 > 0 ? bH1 : null,
            turnoverToLiqH1: aggLiq > 0 ? volH1 / aggLiq : null,
            pools: pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 5),
          });
        }
      }
    }
    health.push({
      key: 'dexscreener',
      label: 'DexScreener DEX',
      ok: dexBatchErr === null,
      degraded: dexBatchErr !== null,
      at,
      cooldownUntil: clients.getCooldownSnapshot().dexscreener ?? null,
      detail: allChainAddrs.length > 0 ? `批量合包 ${allChainAddrs.length} 合约` : '观察池暂无链合约',
      error: dexBatchErr,
    });

    // 3. 观察池各币四维采集（衍生品历史、链上大额转所 & 持仓快照、DefiLlama 估值）
    let onchainOk = true;
    let onchainErr: string | null = null;
    let llamaOk = true;
    let llamaErr: string | null = null;

    for (const token of targetTokens) {
      if (pollSignal.aborted || writeEpoch !== startEpoch) break;
      const rt = getOrInitRuntime(token.id);

      // a) 衍生品历史 K 线 + 按币 OI（1h 为状态机主粒度；按单所独立判断是否缺首轮回补，已确认无合约的所不再每轮强制 100 根）
      const venueNeedBackfill = new Map<string, boolean>(
        (['binance', 'okx', 'bybit'] as const).map(ex => [ex, store.getMaxPerpBucketTs(token.id, ex, '1h') === null]),
      );
      const anyUnattempted1hBackfill = (['binance', 'okx', 'bybit'] as const).some(
        ex => venueNeedBackfill.get(ex) === true && !rt.backfill1hAttemptedVenues.has(ex),
      );
      const histLimit = anyUnattempted1hBackfill ? 100 : 24;
      const histRes = await clients.fetchTokenPerpHistory(token.id, token.symbol, '1h', histLimit, pollSignal);
      if (writeEpoch !== startEpoch) break;
      const liveQ = liveQuotesForSymbol(token.symbol, at);
      const fundingByEx = new Map(liveQ.map(q => [q.exchange, q.fundingRate8h]));
      for (const vr of histRes) {
        rt.lastVenueErrors[vr.exchange] = vr.error;
        // 仅当接口明确返回数据或“无合约数据”时记为已尝试回补；冷却/临时失败下次仍允许回补
        if (vr.ok || (vr.error !== null && vr.error.includes('无'))) {
          rt.backfill1hAttemptedVenues.add(vr.exchange);
        }
        const bars1hOnly = vr.bars.filter(b => b.interval === '1h');
        if (vr.ok && bars1hOnly.length > 0 && writeEpoch === startEpoch) {
          const lastBar = bars1hOnly[bars1hOnly.length - 1]!;
          const f8 = fundingByEx.get(vr.exchange) ?? vr.latestFunding8h;
          if (f8 !== null && lastBar.fundingRate8h === null) lastBar.fundingRate8h = f8;
          store.upsertPerpBars(bars1hOnly, { allowHistoricalBackfill: venueNeedBackfill.get(vr.exchange) === true });
        }
      }
      rt.lastPerpSyncAt = at;

      // a2) 同步 4h 历史（首轮回补 100 根 ≈ 16.7 天，供真实 14d 分位、7d 涨跌与 4h 叠图使用；稳态每 4 小时增量补 12 根）
      const venueNeed4hBackfill = new Map<string, boolean>(
        (['binance', 'okx', 'bybit'] as const).map(ex => [ex, store.getMaxPerpBucketTs(token.id, ex, '4h') === null]),
      );
      const any4hInStore = [...venueNeed4hBackfill.values()].some(need => !need);
      const anyUnattempted4hBackfill = (['binance', 'okx', 'bybit'] as const).some(
        ex => venueNeed4hBackfill.get(ex) === true && !rt.backfill4hAttemptedVenues.has(ex),
      );
      const need4hRefresh =
        !any4hInStore
        || rt.lastPerp4hSyncAt === 0
        || opts.forceSlow
        || at - rt.lastPerp4hSyncAt >= 4 * 3_600_000;
      if (need4hRefresh && writeEpoch === startEpoch && !pollSignal.aborted) {
        const limit4h = !any4hInStore || anyUnattempted4hBackfill ? 100 : 12;
        const hist4hRes = await clients.fetchTokenPerpHistory(token.id, token.symbol, '4h', limit4h, pollSignal);
        if (writeEpoch !== startEpoch) break;
        let any4hSuccessOrConclusive = false;
        for (const vr of hist4hRes) {
          if (vr.ok || (vr.error !== null && vr.error.includes('无'))) {
            rt.backfill4hAttemptedVenues.add(vr.exchange);
            any4hSuccessOrConclusive = true;
          }
          const bars4hOnly = vr.bars.filter(b => b.interval === '4h');
          if (vr.ok && bars4hOnly.length > 0 && writeEpoch === startEpoch) {
            const lastBar = bars4hOnly[bars4hOnly.length - 1]!;
            const f8 = fundingByEx.get(vr.exchange) ?? vr.latestFunding8h;
            if (f8 !== null && lastBar.fundingRate8h === null) lastBar.fundingRate8h = f8;
            store.upsertPerpBars(bars4hOnly, { allowHistoricalBackfill: venueNeed4hBackfill.get(vr.exchange) === true });
          }
        }
        // 全所临时限流/网络失败时不推进 lastPerp4hSyncAt，避免被推迟整整 4 小时
        if (any4hSuccessOrConclusive) {
          rt.lastPerp4hSyncAt = at;
        }
      }

      const curPrice = median(liveQ.map(q => q.price).filter((p): p is number => p !== null && p > 0))
        ?? histRes.find(v => v.bars.length > 0)?.bars.at(-1)?.closePrice
        ?? null;

      // b) 链上大额转账扫描 & 持仓快照
      const tagMap = buildTagLookup(token.id);
      for (const ch of token.chains) {
        if (pollSignal.aborted) break;
        const cursor = store.getOnchainCursor(ch.chainId, ch.tokenAddress);
        const scan = await clients.scanErc20Transfers({
          chainId: ch.chainId,
          tokenAddress: ch.tokenAddress,
          decimals: ch.decimals,
          cursorBlock: cursor?.lastBlock ?? null,
          cursorBlockHash: cursor?.lastBlockHash ?? null,
          signal: pollSignal,
        });
        if (!scan.ok) {
          onchainOk = false;
          onchainErr = scan.error;
        }
        if (writeEpoch === startEpoch) {
          store.upsertOnchainCursor({
            chainId: ch.chainId,
            tokenAddress: ch.tokenAddress,
            lastBlock: scan.lastBlock,
            lastBlockHash: scan.lastBlockHash,
            lastScanAt: at,
            lastError: scan.error,
          });
        }

        if (scan.ok && scan.reorgDetected && cursor?.lastBlock !== null && cursor?.lastBlock !== undefined && writeEpoch === startEpoch) {
          store.deleteOnchainTransfersFromBlock(ch.chainId, ch.tokenAddress, Math.max(1, cursor.lastBlock - 12));
        }
        if (scan.ok && scan.events.length > 0 && writeEpoch === startEpoch) {
          const toInsert: OnchainTransferRecord[] = [];
          for (const ev of scan.events) {
            const fromTag = tagMap.get(`${ch.chainId}:${normalizeEvmAddress(ev.fromAddress)}`) ?? null;
            const toTag = tagMap.get(`${ch.chainId}:${normalizeEvmAddress(ev.toAddress)}`) ?? null;
            const flowType = classifyTransferFlow(fromTag?.tagType, toTag?.tagType);
            const usdValue = curPrice !== null ? ev.amountTokens * curPrice : null;
            // 只保留涉及已标记关键地址或金额达标的流水，避免粉尘塞爆表
            const relevant =
              flowType !== 'peer_transfer'
              || fromTag !== null
              || toTag !== null
              || (usdValue !== null && usdValue >= LARGE_TRANSFER_MIN_USD);
            if (!relevant) continue;
            toInsert.push({
              chainId: ch.chainId,
              tokenId: token.id,
              tokenAddress: ch.tokenAddress,
              txHash: ev.txHash,
              logIndex: ev.logIndex,
              blockNumber: ev.blockNumber,
              timestamp: ev.timestamp,
              fromAddress: ev.fromAddress,
              toAddress: ev.toAddress,
              amountTokens: ev.amountTokens,
              usdValue,
              flowType,
              fromTagType: fromTag?.tagType ?? null,
              fromLabel: fromTag?.label ?? null,
              toTagType: toTag?.tagType ?? null,
              toLabel: toTag?.label ?? null,
              exchangeName: toTag?.exchangeName ?? fromTag?.exchangeName ?? null,
            });
          }
          if (toInsert.length > 0) store.insertOnchainTransfers(toInsert);
        }

        // 持仓快照慢轮询（10 分钟或手动强制）
        if (opts.forceSlow || at - rt.lastHolderAt >= HOLDER_REFRESH_MS) {
          const recentTx = store.queryOnchainTransfers(token.id, at - 7 * 86_400_000, 100);
          const fallbackAddrs = new Set<string>();
          for (const tag of store.listAddressTags(token.id)) {
            if (tag.chainId === ch.chainId) fallbackAddrs.add(tag.address);
          }
          for (const tx of recentTx) {
            if (tx.chainId === ch.chainId) {
              fallbackAddrs.add(tx.fromAddress);
              fallbackAddrs.add(tx.toAddress);
            }
          }
          const hRes = await clients.fetchHolders({
            chainId: ch.chainId,
            tokenAddress: ch.tokenAddress,
            decimals: ch.decimals,
            customBlockscoutUrl: ch.blockscoutBaseUrl,
            fallbackAddresses: [...fallbackAddrs],
            signal: pollSignal,
          });
          if (hRes.ok && writeEpoch === startEpoch) {
            const entries = hRes.holders.map(h => {
              const t = tagMap.get(`${ch.chainId}:${normalizeEvmAddress(h.address)}`) ?? null;
              return {
                address: h.address,
                shortAddress: shortHex(h.address),
                balanceTokens: h.balanceTokens,
                sharePct: h.sharePct,
                tagType: t?.tagType ?? null,
                label: t?.label ?? null,
                exchangeName: t?.exchangeName ?? null,
                tagSource: t?.source ?? null,
              };
            });
            const sumTop = (n: number) => {
              const slice = entries.slice(0, n).filter(e => e.sharePct !== null);
              return slice.length > 0 ? slice.reduce((s, e) => s + (e.sharePct ?? 0), 0) : null;
            };
            const snap: HolderSnapshotRecord = {
              tokenId: token.id,
              chainId: ch.chainId,
              capturedAt: at,
              sourceMode: hRes.sourceMode,
              top10Pct: sumTop(10),
              top20Pct: sumTop(20),
              totalSupply: hRes.totalSupply,
              holders: entries,
            };
            store.upsertHolderSnapshot(snap);
          }
        }
      }
      if (writeEpoch !== startEpoch) break;
      if (opts.forceSlow || at - rt.lastHolderAt >= HOLDER_REFRESH_MS) {
        rt.lastHolderAt = at;
      }

      // c) DefiLlama 估值（15 分钟或手动强制）
      if (opts.forceSlow || at - rt.lastValuationAt >= VALUATION_REFRESH_MS) {
        const firstChain = token.chains[0] ?? null;
        const valRes = await clients.fetchLlamaValuation(
          token.llamaSlug,
          firstChain ? { chainId: firstChain.chainId, tokenAddress: firstChain.tokenAddress } : null,
          pollSignal,
        );
        if (writeEpoch !== startEpoch) break;
        if (!valRes.ok) {
          llamaOk = false;
          llamaErr = valRes.error;
        } else {
          const latestDex = store.getLatestDexSample(token.id);
          const fdvPrice = curPrice ?? valRes.priceUsd ?? null;
          const fdvUsd = valRes.fdvUsd
            ?? (token.totalSupply !== null && fdvPrice !== null ? token.totalSupply * fdvPrice : null)
            ?? latestDex?.pools.find(p => p.fdvUsd !== null)?.fdvUsd
            ?? null;
          const tvlFdvRatio = valRes.tvlUsd !== null && fdvUsd !== null && fdvUsd > 0 ? valRes.tvlUsd / fdvUsd : null;
          store.upsertValuationSample({
            tokenId: token.id,
            bucketAt: Math.floor(at / (15 * 60_000)) * (15 * 60_000),
            tvlUsd: valRes.tvlUsd,
            fdvUsd,
            mcapUsd: valRes.mcapUsd,
            tvlFdvRatio,
            source: valRes.fdvUsd !== null ? valRes.source : fdvUsd !== null ? `${valRes.source}+FDV推算` : valRes.source,
          });
        }
        rt.lastValuationAt = at;
      }

      // d) 阶段状态机评估 + 告警触发（L089：若期间用户删改观察池配置，立即放弃过时轮次的写入与告警）
      if (writeEpoch !== startEpoch) break;
      evaluateAndSyncToken(token, at, true);
    }

    health.push({
      key: 'onchain',
      label: '链上 Blockscout / RPC',
      ok: onchainOk,
      degraded: !onchainOk,
      at,
      cooldownUntil: null,
      detail: allChainAddrs.length > 0 ? (onchainOk ? 'ETH/BSC/Base 扫描正常' : '部分节点降级') : '暂无绑定合约',
      error: onchainErr,
    });
    health.push({
      key: 'defillama',
      label: 'DefiLlama 估值',
      ok: llamaOk,
      degraded: !llamaOk,
      at,
      cooldownUntil: clients.getCooldownSnapshot().defillama ?? null,
      detail: llamaOk ? 'TVL / FDV 正常' : '已降级保留旧快照',
      error: llamaErr,
    });

    sourceHealth = health;

    // 4. 每小时清理过期样本并执行 WAL PASSIVE checkpoint
    if (at - lastPruneAt >= PRUNE_INTERVAL_MS) {
      store.pruneAndCheckpoint(at);
      lastPruneAt = at;
    }

    return buildStateView(at);
  }

  async function pollOnce(signal?: AbortSignal, pollOpts?: { targetTokenId?: string | null; forceSlow?: boolean }): Promise<TokenRegimeStateView> {
    if (!inflightPoll) {
      const job = runPoll(pollOpts).finally(() => {
        if (inflightPoll === job) inflightPoll = null;
      });
      inflightPoll = job;
    }
    return signal ? untilAborted(inflightPoll, signal) : inflightPoll;
  }

  function reclassifyAllTokensAfterTagChange(tokenId: string | null): void {
    const targets = tokenId
      ? store.listWatchedTokens().filter(t => t.id === tokenId)
      : store.listWatchedTokens();
    for (const token of targets) {
      const tagMap = buildTagLookup(token.id);
      store.reclassifyTransfersForToken(token.id, row => {
        const fromTag = tagMap.get(`${row.chainId}:${normalizeEvmAddress(row.fromAddress)}`) ?? null;
        const toTag = tagMap.get(`${row.chainId}:${normalizeEvmAddress(row.toAddress)}`) ?? null;
        return {
          ...row,
          flowType: classifyTransferFlow(fromTag?.tagType, toTag?.tagType),
          fromTagType: fromTag?.tagType ?? null,
          fromLabel: fromTag?.label ?? null,
          toTagType: toTag?.tagType ?? null,
          toLabel: toTag?.label ?? null,
          exchangeName: toTag?.exchangeName ?? fromTag?.exchangeName ?? null,
        };
      });
    }
  }

  return {
    stateView(opts) {
      const at = now();
      if (opts?.touch) lastViewerAt = at;
      return buildStateView(at);
    },

    detailView(id, range, interval, opts) {
      const at = now();
      if (opts?.touch) lastViewerAt = at;
      const token = store.getWatchedToken(id);
      if (!token) {
        throw new ContractError(404, 'not_found', `观察池中未找到币种 ${id}`);
      }
      const summary = evaluateAndSyncToken(token, at, false);
      const fromMs = at - rangeMs(range);
      // 优先取指定粒度，若该粒度尚未落盘则回落 1h 历史以便立即可复盘，并透出实际生效粒度
      let effectiveInterval: PerpHistoryInterval = interval;
      let bars = store.queryPerpBars(token.id, interval, fromMs, at);
      if (bars.length === 0 && interval !== '1h') {
        const fallbackBars = store.queryPerpBars(token.id, '1h', fromMs, at);
        if (fallbackBars.length > 0) {
          bars = fallbackBars;
          effectiveInterval = '1h';
        }
      }
      const aggregated = aggregateBarsByBucket(bars);
      const venueSet = new Set<string>();
      for (const b of aggregated) {
        for (const v of Object.keys(b.oiByVenue)) venueSet.add(v);
      }
      const oiVenues = [...venueSet].sort();

      // 选取同集合基线（全序列中出现最多的稳定交易所组合，或首尾共同集合）
      const historyAsc = [...store.listRegimeHistory(token.id, 100)].reverse();
      const regimeAt = (ts: number): TokenRegimePhase | null => {
        let current: TokenRegimePhase | null = historyAsc[0]?.fromRegime ?? summary.regime;
        for (const h of historyAsc) {
          if (h.switchedAt <= ts) current = h.toRegime;
          else break;
        }
        return current;
      };

      const series: OverlaySeriesPoint[] = aggregated.map(b => {
        const oiByVenue: Record<string, number | null> = {};
        const fundingByVenue: Record<string, number | null> = {};
        let sameSetSum = 0;
        let sameSetCount = 0;
        const targetVenues = summary.oiSharedVenues.length > 0 ? summary.oiSharedVenues : oiVenues;
        for (const v of oiVenues) {
          oiByVenue[v] = b.oiByVenue[v] ?? null;
          fundingByVenue[v] = b.fundingByVenue[v] ?? null;
        }
        for (const v of targetVenues) {
          if (typeof b.oiByVenue[v] === 'number') {
            sameSetSum += b.oiByVenue[v]!;
            sameSetCount++;
          }
        }
        const fVals = Object.values(b.fundingByVenue);
        return {
          time: b.bucketTs,
          price: b.price,
          oiCoinSameSet: targetVenues.length > 0 && sameSetCount === targetVenues.length ? sameSetSum : null,
          oiByVenue,
          fundingRate8h: median(fVals),
          fundingByVenue,
          regime: regimeAt(b.bucketTs),
        };
      });

      const rt = getOrInitRuntime(token.id);
      const perpQuotes = liveQuotesForSymbol(token.symbol, at);
      const bars1h = store.queryPerpBars(token.id, '1h', at - 26 * 3_600_000, at);
      const perpVenueCoverage = ['binance', 'okx', 'bybit'].map(ex => {
        const exBars = bars1h.filter(b => b.exchange === ex && b.oiCoin !== null).sort((a, b) => a.bucketTs - b.bucketTs);
        const latest = exBars.at(-1);
        const liveOi = perpQuotes.find(q => q.exchange === ex)?.oiCoin ?? latest?.oiCoin ?? null;
        const findNear = (target: number, tol: number) => {
          let best: PerpBarSample | null = null;
          let diff = Infinity;
          for (const b of exBars) {
            const d = Math.abs(b.bucketTs - target);
            if (d <= tol && d < diff) { diff = d; best = b; }
          }
          return best?.oiCoin ?? null;
        };
        const pct = (prev: number | null) => (liveOi !== null && prev !== null && prev > 0 ? ((liveOi - prev) / prev) * 100 : null);
        return {
          exchange: ex,
          available: liveOi !== null && !rt.lastVenueErrors[ex],
          oiCoin: liveOi,
          oiChange1hPct: pct(findNear(at - 3_600_000, 90 * 60_000)),
          oiChange4hPct: pct(findNear(at - 4 * 3_600_000, 2 * 3_600_000)),
          oiChange24hPct: pct(findNear(at - 24 * 3_600_000, 4 * 3_600_000)),
          lastBarAt: latest?.bucketTs ?? null,
          error: rt.lastVenueErrors[ex] ?? null,
        };
      });

      const transfers = store.queryOnchainTransfers(token.id, fromMs, 150);
      const transfers24h = store.queryOnchainTransfers(token.id, at - 86_400_000, 500);
      const internalRebalanceCount24h = transfers24h.filter(t => t.flowType === 'internal_cex_rebalance').length;
      const cexInflow1hUsd = transfers24h
        .filter(t => t.flowType === 'cex_inflow' && t.timestamp >= at - 3_600_000)
        .reduce((s, t) => s + (t.usdValue ?? 0), 0);

      // 合并标签展示到持仓榜
      const tagMap = buildTagLookup(token.id);
      const holders = store.getLatestHolderSnapshots(token.id).map(snap => ({
        ...snap,
        holders: snap.holders.map(h => {
          const t = tagMap.get(`${snap.chainId}:${normalizeEvmAddress(h.address)}`) ?? null;
          return {
            ...h,
            tagType: t?.tagType ?? h.tagType,
            label: t?.label ?? h.label,
            exchangeName: t?.exchangeName ?? h.exchangeName,
            tagSource: t?.source ?? h.tagSource,
          };
        }),
      }));

      const unlocks = store.listUnlockEvents(token.id);
      let real7 = 0, real30 = 0, nom7 = 0, nom30 = 0;
      let real7Pct: number | null = null;
      let real30Pct: number | null = null;
      for (const u of unlocks) {
        if (u.unlockAt < at) continue;
        const in7 = u.unlockAt <= at + 7 * 86_400_000;
        const in30 = u.unlockAt <= at + 30 * 86_400_000;
        if (!in30) continue;
        if (u.pressureClass === 'external_real') {
          real30 += u.amountTokens;
          if (u.pctCirculating !== null) real30Pct = (real30Pct ?? 0) + u.pctCirculating;
          if (in7) {
            real7 += u.amountTokens;
            if (u.pctCirculating !== null) real7Pct = (real7Pct ?? 0) + u.pctCirculating;
          }
        } else {
          nom30 += u.amountTokens;
          if (in7) nom7 += u.amountTokens;
        }
      }

      return {
        generatedAt: at,
        token: summary,
        range,
        interval,
        effectiveInterval,
        series,
        oiVenues,
        regimeHistory: store.listRegimeHistory(token.id, 30),
        perpQuotes,
        perpVenueCoverage,
        onchain: {
          holders,
          transfers,
          internalRebalanceCount24h,
          cexInflow1hUsd,
          cexNetInflow24hUsd: summary.cexNetInflow24hUsd ?? 0,
          tags: store.listAddressTags(token.id),
          cursors: store.listOnchainCursorsForToken(token.id).map(c => ({
            chainId: c.chainId,
            tokenAddress: c.tokenAddress,
            lastBlock: c.lastBlock,
            lastScanAt: c.lastScanAt,
            lastError: c.lastError,
          })),
        },
        dex: store.getLatestDexSample(token.id),
        valuation: {
          latest: store.getLatestValuationSample(token.id),
          unlocks,
          realUnlock7dTokens: real7,
          realUnlock30dTokens: real30,
          realUnlock7dPct: real7Pct,
          realUnlock30dPct: real30Pct,
          nominalUnlock7dTokens: nom7,
          nominalUnlock30dTokens: nom30,
        },
      };
    },

    async searchCandidates(query, signal) {
      return await clients.searchCandidates(query, signal);
    },

    async refreshNow(tokenId = null, signal?: AbortSignal): Promise<TokenRegimeRefreshResult> {
      const at = now();
      lastViewerAt = at;
      const elapsed = at - lastManualRefreshAt;
      if (lastManualRefreshAt > 0 && elapsed < refreshCooldownMs) {
        return {
          refreshed: false,
          cooldownRemainingMs: refreshCooldownMs - elapsed,
          state: buildStateView(at),
        };
      }
      lastManualRefreshAt = at;
      const state = await pollOnce(signal, { targetTokenId: tokenId, forceSlow: true });
      return { refreshed: true, cooldownRemainingMs: 0, state };
    },

    pollOnce,

    saveWatchedToken(input) {
      const at = now();
      writeEpoch++;
      store.saveWatchedToken(input, at);
      return buildStateView(at);
    },

    deleteWatchedToken(id) {
      const at = now();
      writeEpoch++;
      store.deleteWatchedToken(id);
      runtimeByTokenId.delete(id);
      return buildStateView(at);
    },

    saveAddressTag(input) {
      if (!isSupportedChainId(input.chainId) || !isValidEvmAddress(input.address) || !isValidAddressTagType(input.tagType)) {
        throw new ContractError(400, 'invalid_input', '地址标签参数无效');
      }
      const at = now();
      writeEpoch++;
      store.saveAddressTag(input, at);
      reclassifyAllTokensAfterTagChange(input.tokenId);
      return buildStateView(at);
    },

    deleteAddressTag(chainId, address, tokenId) {
      const at = now();
      writeEpoch++;
      store.deleteAddressTag(chainId, address, tokenId);
      reclassifyAllTokensAfterTagChange(tokenId);
      return buildStateView(at);
    },

    saveUnlockEvent(input) {
      if (!isValidUnlockCategory(input.category)) {
        throw new ContractError(400, 'invalid_input', '解锁类别无效');
      }
      const at = now();
      writeEpoch++;
      store.saveUnlockEvent(input, at);
      return buildStateView(at);
    },

    deleteUnlockEvent(id) {
      const at = now();
      writeEpoch++;
      store.deleteUnlockEvent(id);
      return buildStateView(at);
    },

    alertsView() {
      return alerts.view();
    },

    saveAlerts(body) {
      writeEpoch++;
      return alerts.saveConfig(body);
    },

    testAlert() {
      return alerts.sendTestCard();
    },

    async loop(context) {
      while (!stopped && !context.stopped()) {
        const started = now();
        try {
          await pollOnce(stopController.signal);
        } catch (error) {
          if (!stopped && !context.stopped()) {
            log?.(`token-regime: 轮询失败：${sanitizeTokenRegimeError(error)}`);
          }
        }
        if (stopped || context.stopped()) break;
        const active = now() - lastViewerAt < activeViewerTtlMs;
        const targetInterval = active ? activePollMs : idlePollMs;
        // L049：扣除本轮请求耗时，保证稳定周期
        const elapsed = Math.max(0, now() - started);
        const waitMs = Math.max(2_000, targetInterval - elapsed);
        await context.pause(waitMs);
      }
    },

    shutdown() {
      if (stopped) return;
      stopped = true;
      stopController.abort(new Error('token-regime shutdown'));
    },

    close() {
      if (closed) return;
      closed = true;
      this.shutdown();
      store.close();
      void clients.close().catch(() => {});
    },
  };
}
