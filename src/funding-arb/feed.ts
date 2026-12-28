// 跨所资金费套利监控（fundingArb）后台采集、查询视图、按需已结算核验与告警调度（docs/funding-arb.md）。
// - 每 60s 采样（扣除执行耗时，L049），每 15m 桶将跨所标的（>=2 有效场所）单腿费率写入 funding-arb.sqlite；
// - 零开销复用 monitor.perpetual.liveQuotes() 与 varDirectory.allDetails()；无监控时按需启用 4 所公开 REST 回退；
// - 后台向归档调度提供合约优先级，列表同步读近期投影，历史均值与稳定度均优先使用已结算历史。
import { untilAborted } from '../until-aborted.ts';
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import { markImmutableView } from '../read-view-server.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import type { RenderPendingAlerts } from '../service/feishu.ts';
import type { PerpetualFundingHistoryReport, PerpetualFundingLeg } from '../vendor/perpetual-funding-history.ts';
import { DOLLAR_METRIC_CURRENCIES, effectiveValuationUsd } from '../vendor/perpetual-curated.ts';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetric, type PerpetualMarketMetricsReport } from '../vendor/perpetual-market-metrics.ts';
import { fundingBackfill } from './backfill.ts';
import { projectBasis } from './basis.ts';
import type { PerpetualFundingProgress } from '../vendor/perpetual-funding-history-service.mjs';
import { createSettledHistory, SETTLED_POLL_MS } from './settled.ts';
import { createArbDepth, type DepthReader } from './depth.ts';
import { createArbLiquidity, type LiquidityReader } from './liquidity.ts';
import { legIdentity, watchMatches } from './tracking.ts';
import { createExternalFundingCollector } from '../var-screener/external-funding.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import type { VarScreenerView } from '../var-screener/model.ts';
import {
  FUNDING_ARB_ALERT_HISTORY_MAX,
  FUNDING_ARB_ALERT_TEST_COOLDOWN_MS,
  buildFundingArbTestCard,
  decodeStoredAlertConfig,
  evaluateFundingArbAlerts,
  parseSaveAlertConfigBody,
  type FundingArbAlertConfig,
  type FundingArbAlertContent,
  type FundingArbAlertsView,
} from './alerts.ts';
import {
  DEFAULT_STAKED_HYPE_APR_PCT,
  fetchHlSpotQuotes,
  type HlSpotQuoteInput,
} from './hl-spot.ts';
import { buildFundingArbSnapshot, snapshotExpiryAt, snapshotsDataEqual, type FundingArbRawPerpetualQuote } from './snapshot.ts';
import { createVenueMatrix, matrixPauseReason, matrixValidUntil } from './venue-matrix.ts';
import { projectMultiLegView, solveMultiLegCandidates } from './multi-leg-solver.ts';
import {
  normalizeMultiLegQuery,
  type FundingArbMultiLegView,
  type MultiLegAssetMetricsHint,
  type MultiLegCandidateSet,
  type MultiLegCrossExCatalogItem,
  type MultiLegQuery,
  type MultiLegSolverFn,
} from './multi-leg-types.ts';
import {
  openFundingArbStore,
  type FundingArbStore,
  type StoredAlertHistoryRow,
  type StoredAlertRuleState,
  type LegBucketSample,
  type SaveWatchlistPairInput,
} from './store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_STRATEGY_DEFAULTS,
  type BackfillQuery, type BackfillDetails, type BackfillRetry, type BackfillRetryResult,
  VENUE_META_MAP,
  buildAllCandidatePairs,
  buildDualDexAdlSplitPlan,
  buildOpportunityRow,
  compareOpportunityRows,
  evaluateBetterLegRecommendation,
  fundingArbBucketFloor,
  isCoreFundingArbVenueId,
  isSyntheticSpotVenue,
  normalizeStrategyParams,
  parseAssetKey,
  queryStateOpportunities,
  reageSnapshot,
  round2,
  round6,
  selectLegBidAsk,
  selectLegSpreadBps,
  watchRuleKeys,
  windowForHours,
  type FundingArbAdlSplitLegInput,
  type FundingArbDetailView,
  type FundingArbEconomicsParams,
  type FundingArbExecMode,
  type FundingArbFundamentalsStatus,
  type FundingArbHours,
  type FundingArbKpiSummary,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbPaybackBasis,
  type FundingArbRefreshResult,
  type FundingArbRowFundamentals,
  type FundingArbStateQuery,
  type FundingArbStateView,
  type FundingArbStrategyParams,
  type FundingArbVarTier,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbVenueMatrixRow,
  type FundingArbWindow,
  type WatchlistPairEvalView,
} from './types.ts';

export const FUNDING_ARB_SAMPLE_MS = 60_000;
export const FUNDING_ARB_REFRESH_COOLDOWN_MS = 10_000;
/** 页面读取时快照的最长寿命。落盘与全市场机会告警仍按采样周期。 */
export const FUNDING_ARB_VIEW_SNAPSHOT_MS = 5_000;
/** 多腿求解视图缓存的最长 TTL（受快照真实来源最早过期边界约束，L208）。 */
export const FUNDING_ARB_MULTI_LEG_CACHE_TTL_MS = 5_000;
const MAX_MULTI_LEG_CACHE_ENTRIES = 16;
/** 自选告警的评估周期。 */
export const FUNDING_ARB_WATCH_ALERT_MS = 5_000;
/** 告警进不了发送队列时，同一规则记一次失败历史的最短间隔。 */
export const FUNDING_ARB_ALERT_FAILURE_LOG_MS = 10 * 60_000;
/** 每次读取最多为当页前几行登记流动性指标。 */
const LIQUIDITY_PAGE_ROWS = 15;
/** CrossEx 内存合约目录快照的最大信任寿命（30 分钟，遵循 L208 真实源时间判龄）。 */
const CROSSEX_CATALOG_STALE_MS = 30 * 60_000;
/** 后台采样预热 CrossEx 合约目录的最短间隔（10 分钟，绝不在 GET 路由或只读令牌热路径触发）。 */
const CROSSEX_CATALOG_WARM_GAP_MS = 10 * 60_000;

export interface FundingArbExternalMarketMetricsSnapshot {
  readonly revision: number;
  readonly validUntil: number;
  readonly byBase: ReadonlyMap<string, MultiLegAssetMetricsHint>;
}

export interface FundingArbPerpetualReader extends DepthReader, LiquidityReader {
  running(): boolean;
  liveQuotes(): readonly FundingArbRawPerpetualQuote[];
  venueOnline?(venue: string): boolean;
  quotesVersion?(): number;
  fundingProgress?: () => PerpetualFundingProgress | null;
  fundingIssues?: (query: BackfillQuery) => BackfillDetails;
  retryFunding?: (input: BackfillRetry) => BackfillRetryResult;
  fundingArchive?: (key: string, full?: boolean) => PerpetualFundingLeg | undefined;
  fundingArchiveVersion?: () => number;
  fundingPriority?: (keys: ReadonlyMap<string, number>) => void;
  fundingHistory?: (input: unknown) => Promise<PerpetualFundingHistoryReport>;
  legFunding?: (
    exchange: string,
    symbol: string,
    range: { from: number; to: number },
    signal: AbortSignal,
    expected?: string,
    listedAt?: number | null,
  ) => Promise<{ time: number; rate: number }[]>;
  /** 可选：零网络同步读取内存中的 CoinGecko 估值缓存（市值 / FDV / 排名）。 */
  peekFundamentals?: (base: string) => { marketCapRank?: number | null; marketCapUsd: number | null; fdvUsd: number | null; updatedAt: number | null } | null;
  fundamentalsStatus?: () => FundingArbFundamentalsStatus;
  fundamentalsExpiresAt?: (base: string) => number | null;
  fundamentalsRevision?: () => number;
  /** 可选：零网络同步读取内存中的全市场流动性指标缓存（含 cache + standby）。 */
  peekAllMetrics?: () => PerpetualMarketMetricsReport;
  metricsRevision?: () => number;
}

export interface FundingArbFeedOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
  sampleIntervalMs?: number;
  asyncHydrate?: boolean;
  hydrateChunkRows?: number;
  perpetual?: () => FundingArbPerpetualReader | null | undefined;
  heldContracts?: () => ReadonlySet<string>;
  varDirectory?: () => { fetchedAt: number; rows: readonly VarListingDetail[] } | null | undefined;
  readVarScreener?: (signal?: AbortSignal) => Promise<VarScreenerView | null>;
  /** 策略 5A：同步注入或读取内存中的 HyperCore 现货盘口报价（生成 hl-spot 与 hl-staked 合成期现多头腿）。 */
  hlSpot?: () => readonly HlSpotQuoteInput[] | null | undefined;
  /** 策略 5A：可选独立 HL Spot 公开 REST 拉取器（在后台 sampleOnce 中有界采集 spotMetaAndAssetCtxs + l2Book）。 */
  hlSpotFetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  stakedHypeAprPct?: number;
  externalFetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  enableExternalFallback?: boolean;
  alertRobotName?: string | null;
  alertOutboxAvailable?: boolean;
  alertNotify?: (text: string, card?: FeishuCard, eventKeys?: readonly string[], renderPending?: RenderPendingAlerts) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  /** 可选：零网络读取 CrossEx 内存合约目录快照（供多腿求解器做同口径资金利用率对比）。 */
  crossExCatalog?: () => { readonly at: number; readonly items: readonly MultiLegCrossExCatalogItem[] } | null | undefined;
  /** 可选：后台低频预热 CrossEx 合约目录（仅在 sampleOnce 非阻塞触发，绝不在 GET 路由触发）。 */
  warmCrossExCatalog?: () => Promise<unknown>;
  /** 可选：零网络读取 TokenRegime 内存批量 OI / 24h 成交额 / CoinGecko 估值快照。 */
  tokenRegimeMetrics?: (at?: number) => FundingArbExternalMarketMetricsSnapshot | null | undefined;
  /** 可注入未筛选、未分页的候选求解函数，用于缓存与降级集成测试。 */
  multiLegSolver?: MultiLegSolverFn;
}

export interface FundingArbLoopContext {
  stopped?: () => boolean;
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export interface FundingArbDetailOptions extends Partial<FundingArbEconomicsParams>, Partial<FundingArbStrategyParams> {
  longVenue?: FundingArbVenueId | null;
  shortVenue?: FundingArbVenueId | null;
  hours?: FundingArbHours;
  execMode?: FundingArbExecMode;
  varTier?: FundingArbVarTier;
  paybackBasis?: FundingArbPaybackBasis;
  signal?: AbortSignal;
  touch?: boolean;
  /** True for read-only tokens: never trigger external settled-funding, depth, or liquidity fetches. */
  noFetch?: boolean;
}

export interface FundingArbOverviewStatus {
  storageAvailable: boolean;
  kpi: { watchlistCount: number };
}

export interface FundingArbFeed {
  fundingIssues(query: BackfillQuery): BackfillDetails;
  retryFunding(input: BackfillRetry): BackfillRetryResult;
  stateView(query?: Partial<FundingArbStateQuery>, options?: { touch?: boolean }): FundingArbStateView;
  multiLegView(query?: Partial<MultiLegQuery>, options?: { touch?: boolean }): FundingArbMultiLegView;
  historyUsage(): { hydrating: boolean; series: number };
  overviewStatus(): FundingArbOverviewStatus;
  detailView(assetKey: string, options?: FundingArbDetailOptions): Promise<FundingArbDetailView>;
  refreshNow(signal?: AbortSignal): Promise<FundingArbRefreshResult>;
  saveWatchlist(input: SaveWatchlistPairInput): FundingArbStateView;
  deleteWatchlist(id: string): FundingArbStateView;
  alertsView(): FundingArbAlertsView;
  saveAlerts(body: unknown): FundingArbAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
  sampleOnce(signal?: AbortSignal): Promise<FundingArbMarketSnapshot>;
  loop(context: FundingArbLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createFundingArbFeed(options: FundingArbFeedOptions = {}): FundingArbFeed {
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const sampleIntervalMs = Math.max(5_000, options.sampleIntervalMs ?? FUNDING_ARB_SAMPLE_MS);
  const enableFallback = options.enableExternalFallback !== false;
  const robotAvailable = Boolean(options.alertNotify) && options.alertOutboxAvailable !== false;

  const store: FundingArbStore = openFundingArbStore({
    dir: options.dir,
    now,
    log,
    asyncHydrate: options.asyncHydrate === false ? false : 'cooperative',
    hydrateChunkRows: options.hydrateChunkRows,
  });

  // 当 monitor.perpetual 未运行或暂停时，复用 4 所公开 REST 采集器兜底
  const fallbackCollector = createExternalFundingCollector({
    source: () => {
      const p = options.perpetual?.();
      if (!p) return null;
      return {
        running: () => p.running(),
        quotes: () => p.liveQuotes().map(q => ({
          ...q,
          quoteCurrency: q.quoteCurrency ?? '',
          nextFundingAt: q.nextFundingAt ?? null,
        })),
      };
    },
    fetchImpl: options.externalFetchImpl,
    now,
    log,
    enableFallback,
  });

  const stopController = new AbortController();
  let latestSnapshot: FundingArbMarketSnapshot | null = null;
  const matrix = createVenueMatrix();
  let lastQuotesVersion: number | undefined;
  let lastViewCheckAt = 0;
  let lastVarScreener: VarScreenerView | null = null;
  let lastHlSpotQuotes: readonly HlSpotQuoteInput[] | null = null;
  const defaultStakedAprPct = options.stakedHypeAprPct ?? DEFAULT_STAKED_HYPE_APR_PCT;

  function applyStakedHypeAprOverride(
    snapshot: FundingArbMarketSnapshot,
    stakedAprPct: number | undefined,
  ): FundingArbMarketSnapshot {
    if (stakedAprPct === undefined || !Number.isFinite(stakedAprPct)) return snapshot;
    const hypeLegs = snapshot.byAsset.get('crypto:HYPE');
    if (!hypeLegs) return snapshot;
    const idx = hypeLegs.findIndex(l => l.venue === 'hl-staked');
    if (idx < 0) return snapshot;
    const clampedDec = Math.max(0, Math.min(0.5, stakedAprPct / 100));
    const targetAnn = clampedDec === 0 ? 0 : -round6(clampedDec);
    const cur = hypeLegs[idx]!;
    if (Math.abs(cur.annualized - targetAnn) <= 1e-9) return snapshot;
    const nextLegs = hypeLegs.slice();
    nextLegs[idx] = {
      ...cur,
      annualized: targetAnn,
      rate: targetAnn / 8760,
    };
    const nextByAsset = new Map(snapshot.byAsset);
    nextByAsset.set('crypto:HYPE', nextLegs);
    return { ...snapshot, byAsset: nextByAsset };
  }
  let sampleSeq = 0;
  let writeEpoch = 0;
  let cachedStateView: {
    key: string;
    snapshot: FundingArbMarketSnapshot;
    evalTs: number;
    validUntil: number;
    view: FundingArbStateView;
  } | null = null;
  let lastMultiLegSnapshot: FundingArbMarketSnapshot | null = null;
  let lastMultiLegCheckAt = 0;
  const cachedMultiLegViews = new Map<string, {
    snapshot: FundingArbMarketSnapshot;
    evalTs: number;
    validUntil: number;
    candidates: MultiLegCandidateSet;
    pageKey: string;
    view: FundingArbMultiLegView;
  }>();
  const alertFailureLoggedAt = new Map<string, number>();
  let lastRefreshAt = 0;
  let inflightRefresh: Promise<FundingArbRefreshResult> | null = null;
  let lastTestAlertAt = 0;
  let lastCrossExWarmAt = 0;
  let wakeWaiter: (() => void) | null = null;
  let wakePending = false;
  const wakeLoop = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    } else {
      wakePending = true;
    }
  };

  const history = createSettledHistory(() => options.perpetual?.(), now, stopController.signal, { onWake: wakeLoop });
  const depth = createArbDepth(() => options.perpetual?.(), now, stopController.signal);
  const liquidity = createArbLiquidity(() => options.perpetual?.(), now, stopController.signal);

  function currentAlertConfig(): FundingArbAlertConfig {
    return decodeStoredAlertConfig(store.getAlertConfigRow().configJson);
  }

  function captureSyncSnapshot(varScreenerFallback: VarScreenerView | null = null): FundingArbMarketSnapshot {
    const ts = now();
    const perp = options.perpetual?.() ?? null;
    const monitorRunning = Boolean(perp?.running());
    const monitorQuotes = monitorRunning && perp ? perp.liveQuotes() : [];
    const fallbackExternal = !monitorRunning && enableFallback ? fallbackCollector.snapshot() : null;
    const varDir = options.varDirectory?.() ?? null;
    const hlSpotQuotes = options.hlSpot?.() ?? lastHlSpotQuotes;
    const snapshot = buildFundingArbSnapshot({
      now: ts,
      monitorRunning,
      monitorQuotes,
      fallbackExternal,
      varDirectory: varDir,
      varScreenerView: varDir ? null : varScreenerFallback,
      hlSpotQuotes,
      stakedHypeAprPct: defaultStakedAprPct,
    });
    lastQuotesVersion = perp?.quotesVersion?.();
    matrix.observe(latestSnapshot, snapshot, monitorQuotes);
    store.bindWatchlist(snapshot);
    history.setTracking(store.trackingTargets(snapshot.capturedAt));
    history.sync(snapshot, store.listWatchlist());
    latestSnapshot = snapshot;
    lastViewCheckAt = ts;
    lastMultiLegSnapshot = snapshot;
    lastMultiLegCheckAt = ts;
    cachedStateView = null;
    cachedMultiLegViews.clear();
    return snapshot;
  }

  /** 页面和自选告警用的快照：超过 5 秒就从内存行情重取，不等下一轮采样；若行情与时间戳均未变化则保持原快照与 capturedAt。 */
  function viewSnapshot(checkLive = false): FundingArbMarketSnapshot {
    const current = latestSnapshot;
    const ts = now();
    const perp = options.perpetual?.() ?? null;
    // 详情读取和等待历史期间可能刚收到断线撤销事件，不能被 5 秒缓存遮住。
    const changed = checkLive && (lastQuotesVersion !== perp?.quotesVersion?.()
      || Boolean(perp?.running()) !== (current?.monitorSource === 'monitor'));
    if (!changed && current && ts >= lastViewCheckAt && ts - lastViewCheckAt < FUNDING_ARB_VIEW_SNAPSHOT_MS && ts >= current.capturedAt) {
      return current;
    }
    const monitorRunning = Boolean(perp?.running());
    const monitorQuotes = monitorRunning && perp ? perp.liveQuotes() : [];
    const fallbackExternal = !monitorRunning && enableFallback ? fallbackCollector.snapshot() : null;
    const varDir = options.varDirectory?.() ?? null;
    const hlSpotQuotes = options.hlSpot?.() ?? lastHlSpotQuotes;
    const next = buildFundingArbSnapshot({
      now: ts,
      monitorRunning,
      monitorQuotes,
      fallbackExternal,
      varDirectory: varDir,
      varScreenerView: varDir ? null : lastVarScreener,
      hlSpotQuotes,
      stakedHypeAprPct: defaultStakedAprPct,
    });
    lastQuotesVersion = perp?.quotesVersion?.();
    matrix.observe(current, next, monitorQuotes);
    if (current && snapshotsDataEqual(next, current)) {
      lastViewCheckAt = ts;
      return current;
    }
    store.bindWatchlist(next);
    history.setTracking(store.trackingTargets(next.capturedAt));
    history.sync(next, store.listWatchlist());
    latestSnapshot = next;
    lastViewCheckAt = ts;
    lastMultiLegSnapshot = next;
    lastMultiLegCheckAt = ts;
    cachedStateView = null;
    cachedMultiLegViews.clear();
    return next;
  }

  /** 纯只读内存快照获取：零 SQLite 写入（不触发 bindWatchlist / trackingTargets）、零外网与历史调度唤醒。 */
  function readOnlyMultiLegSnapshot(): FundingArbMarketSnapshot {
    const ts = now();
    if (latestSnapshot && ts >= lastViewCheckAt && ts - lastViewCheckAt < FUNDING_ARB_VIEW_SNAPSHOT_MS && ts >= latestSnapshot.capturedAt) {
      return latestSnapshot;
    }
    if (lastMultiLegSnapshot && ts >= lastMultiLegCheckAt && ts - lastMultiLegCheckAt < FUNDING_ARB_VIEW_SNAPSHOT_MS && ts >= lastMultiLegSnapshot.capturedAt) {
      return lastMultiLegSnapshot;
    }
    const perp = options.perpetual?.() ?? null;
    const monitorRunning = Boolean(perp?.running());
    const monitorQuotes = monitorRunning && perp ? perp.liveQuotes() : [];
    const fallbackExternal = !monitorRunning && enableFallback ? fallbackCollector.snapshot() : null;
    const varDir = options.varDirectory?.() ?? null;
    const hlSpotQuotes = options.hlSpot?.() ?? lastHlSpotQuotes;
    const next = buildFundingArbSnapshot({
      now: ts,
      monitorRunning,
      monitorQuotes,
      fallbackExternal,
      varDirectory: varDir,
      varScreenerView: varDir ? null : lastVarScreener,
      hlSpotQuotes,
      stakedHypeAprPct: defaultStakedAprPct,
    });
    const prior = lastMultiLegSnapshot ?? latestSnapshot;
    if (prior && snapshotsDataEqual(next, prior)) {
      lastMultiLegSnapshot = prior;
      lastMultiLegCheckAt = ts;
      return prior;
    }
    lastMultiLegSnapshot = next;
    lastMultiLegCheckAt = ts;
    cachedMultiLegViews.clear();
    return next;
  }

  function attachLiquidity(
    row: FundingArbOpportunityRow,
    long: FundingArbVenueLeg,
    short: FundingArbVenueLeg,
    notional: number,
    lookupLeg?: (leg: FundingArbVenueLeg) => { volume24hUsd: number | null; openInterestUsd: number | null },
  ) {
    if (!lookupLeg) {
      row.liquidity = liquidity.pair(long, short, notional);
      return;
    }
    const a = lookupLeg(long), b = lookupLeg(short);
    const minVolume = a.volume24hUsd === null || b.volume24hUsd === null ? null : Math.min(a.volume24hUsd, b.volume24hUsd);
    row.liquidity = {
      longVolume24hUsd: a.volume24hUsd,
      shortVolume24hUsd: b.volume24hUsd,
      longOpenInterestUsd: a.openInterestUsd,
      shortOpenInterestUsd: b.openInterestUsd,
      notionalPctOfVolume: minVolume !== null && minVolume > 0 ? Math.round(notional / minVolume * 10_000) / 100 : null,
    };
  }

  function makeZeroNetworkLookups(
    perp: FundingArbPerpetualReader | null | undefined,
    perpRunning: boolean,
    trSnap: FundingArbExternalMarketMetricsSnapshot | null,
    ts: number,
    onFundExpiry?: (edge: number) => void,
    onMetricExpiry?: (edge: number) => void,
  ) {
    const peekedLegs = perpRunning ? (perp?.peekAllMetrics?.()?.legs ?? null) : null;
    const readPeekedDollar = (metric: PerpetualMarketMetric | undefined): number | null => {
      if (!metric || metric.value === null || !Number.isFinite(metric.value) || metric.value < 0) return null;
      if (!metric.currency || !DOLLAR_METRIC_CURRENCIES.has(metric.currency.toUpperCase())) return null;
      const at = metric.observedAt;
      if (at === null || !Number.isFinite(at)) return null;
      if (at > ts + 5_000) {
        onMetricExpiry?.(at - 5_001);
        return null;
      }
      if (ts - at > PERPETUAL_MARKET_METRICS_STALE_MS) return null;
      onMetricExpiry?.(at + PERPETUAL_MARKET_METRICS_STALE_MS);
      return metric.value;
    };

    const lookupFundamentals = (symbol: string, category: 'crypto' | 'equity'): FundingArbRowFundamentals | null => {
      if (category !== 'crypto') return null;
      const base = symbol.toUpperCase();
      const cg = perpRunning ? (perp?.peekFundamentals?.(base) ?? null) : null;
      if (cg) {
        const exp = perp?.fundamentalsExpiresAt?.(base) ?? null;
        if (exp !== null && Number.isFinite(exp) && exp - 1 >= ts) onFundExpiry?.(exp - 1);
      }
      const tr = trSnap?.byBase.get(base) ?? null;
      const marketCapRank = typeof cg?.marketCapRank === 'number' && Number.isSafeInteger(cg.marketCapRank) && cg.marketCapRank > 0
        ? cg.marketCapRank : null;
      const fdvUsd = cg?.fdvUsd ?? tr?.fdvUsd ?? null;
      const marketCapUsd = cg?.marketCapUsd ?? tr?.marketCapUsd ?? null;
      const updatedAt = cg?.updatedAt ?? null;
      if (marketCapRank === null && fdvUsd === null && marketCapUsd === null) return null;
      return { marketCapRank, fdvUsd, marketCapUsd, updatedAt };
    };

    const lookupLegLiquidity = (leg: FundingArbVenueLeg): { volume24hUsd: number | null; openInterestUsd: number | null } => {
      const cached = liquidity.leg(leg);
      let volume24hUsd = cached.volume24hUsd;
      let openInterestUsd = cached.openInterestUsd;
      if ((volume24hUsd === null || openInterestUsd === null)
        && peekedLegs && leg.venue !== 'variational' && !isSyntheticSpotVenue(leg.venue)) {
        const row = peekedLegs[`${leg.venue}:${leg.contractSymbol}`];
        if (row && row.exchange === leg.venue && row.symbol === leg.contractSymbol) {
          if (volume24hUsd === null) volume24hUsd = readPeekedDollar(row.volume24h);
          if (openInterestUsd === null) openInterestUsd = readPeekedDollar(row.openInterest);
        }
      }
      if ((volume24hUsd === null || openInterestUsd === null)
        && trSnap && leg.category === 'crypto' && DOLLAR_METRIC_CURRENCIES.has(leg.quoteCurrency.toUpperCase())) {
        const base = (leg.monitorBase || leg.symbol || '').toUpperCase();
        const tr = base ? (trSnap.byBase.get(base) ?? null) : null;
        if (tr) {
          if (openInterestUsd === null && tr.venueOiUsd && Number.isFinite(tr.venueOiUsd[leg.venue])) {
            openInterestUsd = tr.venueOiUsd[leg.venue]!;
          }
          if (volume24hUsd === null && tr.venueVolume24hUsd && Number.isFinite(tr.venueVolume24hUsd[leg.venue])) {
            volume24hUsd = tr.venueVolume24hUsd[leg.venue]!;
          }
        }
      }
      return { volume24hUsd, openInterestUsd };
    };

    return { lookupFundamentals, lookupLegLiquidity };
  }

  function persistSnapshotBuckets(snapshot: FundingArbMarketSnapshot): number {
    const samples: LegBucketSample[] = [];
    for (const legs of snapshot.byAsset.values()) {
      // 仅对本轮 >= 2 家有效场所覆盖的标的记录单腿 15m 桶，避免单所孤岛币浪费磁盘与内存
      if (legs.length < 2) continue;
      for (const leg of legs) {
        samples.push({
          identity: legIdentity(leg), bid: leg.bid, ask: leg.ask, bidAskAt: leg.bidAskAt, closed: leg.marketStatus !== 'open',
          assetKey: leg.assetKey,
          venue: leg.venue,
          annRate: leg.annualized,
          rate: leg.rate,
          intervalH: leg.intervalHours,
          spreadBps: leg.spreadBps,
          spread1kBps: leg.spread1kBps,
          spread100kBps: leg.spread100kBps,
          takerFeeBps: leg.takerFeeBps,
        });
      }
    }
    if (samples.length === 0) return 0;
    return store.recordBuckets(samples, snapshot.capturedAt);
  }

  function matchingWatches(snapshot: FundingArbMarketSnapshot) {
    return store.listWatchlist().filter(record => {
      const legs = snapshot.byAsset.get(record.assetKey);
      return watchMatches(record, legs?.find(l => l.venue === record.longVenue), legs?.find(l => l.venue === record.shortVenue));
    });
  }

  function evaluateWatchlist(
    snapshot: FundingArbMarketSnapshot,
    optionsEval: Partial<FundingArbEconomicsParams> & { window: FundingArbWindow; execMode: FundingArbExecMode; varTier: FundingArbVarTier; paybackBasis: FundingArbPaybackBasis },
    ts: number,
    rawSnapshot: FundingArbMarketSnapshot = snapshot,
    onSampled?: (latestAt: number) => void,
  ): WatchlistPairEvalView[] {
    const records = store.listWatchlist();
    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) => {
      const stability = store.pairStability(assetKey, longVenue, shortVenue, window, ts);
      if (stability && onSampled) onSampled(stability.latestAt);
      return stability;
    };

    const lookupSettled = history.lookup(ts);
    const lookupSettledStatus = history.status(ts);
    return records.map(record => {
      const legs = snapshot.byAsset.get(record.assetKey) ?? [];
      const longLeg = legs.find(l => l.venue === record.longVenue);
      const shortLeg = legs.find(l => l.venue === record.shortVenue);
      if (!longLeg || !shortLeg) {
        const rawLegs = rawSnapshot.byAsset.get(record.assetKey) ?? [];
        const rawLong = rawLegs.find(l => l.venue === record.longVenue);
        const rawShort = rawLegs.find(l => l.venue === record.shortVenue);
        const expiredNames: string[] = [];
        if (!longLeg && rawLong) expiredNames.push(VENUE_META_MAP.get(record.longVenue)?.name ?? record.longVenue);
        if (!shortLeg && rawShort) expiredNames.push(VENUE_META_MAP.get(record.shortVenue)?.name ?? record.shortVenue);
        if (expiredNames.length > 0) {
          return {
            record,
            status: 'stale',
            statusNote: `资金费数据已过期，暂停跟踪：${expiredNames.join('、')}`,
            opportunity: null,
            betterLeg: null,
          };
        }
        const missingNames: string[] = [];
        if (!longLeg) missingNames.push(VENUE_META_MAP.get(record.longVenue)?.name ?? record.longVenue);
        if (!shortLeg) missingNames.push(VENUE_META_MAP.get(record.shortVenue)?.name ?? record.shortVenue);
        return {
          record,
          status: 'missing_leg',
          statusNote: `缺少实时行情：${missingNames.join('、')}`,
          opportunity: null,
          betterLeg: null,
        };
      }

      if (!watchMatches(record, longLeg, shortLeg)) {
        return { record, status: 'stale', statusNote: '合约身份已变更或未核实，暂停跟踪。请核对原合约后移除并重新添加。', opportunity: null, betterLeg: null };
      }
      const opportunity = buildOpportunityRow(longLeg, shortLeg, legs.length, {
        ...optionsEval,
        now: ts, lookupDepth: depth.lookup,
        lookupStability,
        lookupSettled,
        lookupSettledStatus,
        watchedId: record.id,
      });
      attachLiquidity(opportunity, longLeg, shortLeg, optionsEval.notional ?? DEFAULT_FUNDING_ARB_QUERY.notional);

      const status: WatchlistPairEvalView['status'] = opportunity.anyClosed ? 'closed' : 'ok';
      const statusNote = opportunity.anyClosed ? '存在休市腿，暂不触发新机会或异动重武装' : null;
      const available = legs.filter(leg => !matrixPauseReason(leg, optionsEval.varTier));
      const betterLeg = status === 'ok' && available.includes(longLeg) && available.includes(shortLeg)
        ? evaluateBetterLegRecommendation(longLeg, shortLeg, available, {
            now: ts,
            window: optionsEval.window,
            execMode: optionsEval.execMode,
            varTier: optionsEval.varTier,
            paybackBasis: optionsEval.paybackBasis,
            lookupStability,
            lookupSettled,
            minLiftAnn: 0.05,
          })
        : null;

      return { record, status, statusNote, opportunity, betterLeg };
    });
  }

  function watchAlertsActive(): boolean {
    const config = currentAlertConfig();
    return config.enabled && store.listWatchlist().some(record => record.alertEnabled);
  }

  /**
   * scope 为 watch 时只评估自选规则（5 秒一轮），all 时另含全市场机会（随 60 秒采样）。
   * 没能进入发送队列的告警不提交其触发状态，规则保持武装，下轮重试；失败历史按规则限频。
   */
  function runAlertEvaluation(rawSnapshot: FundingArbMarketSnapshot, scope: 'all' | 'watch' = 'all'): void {
    const config = currentAlertConfig();
    if (!config.enabled) return;
    const ts = now();
    const snapshot = reageSnapshot(rawSnapshot, ts);
    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) =>
      store.pairStability(assetKey, longVenue, shortVenue, window, ts);

    const lookupSettled = history.lookup(ts);
    const lookupSettledStatus = history.status(ts);
    let allPairs: FundingArbOpportunityRow[] = [];
    if (scope === 'all' && config.oppEnabled) {
      const watchlistMap = new Map<string, string>();
      for (const r of matchingWatches(snapshot)) {
        watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
      }
      allPairs = buildAllCandidatePairs(snapshot, {
        ...DEFAULT_FUNDING_ARB_QUERY,
        window: config.oppWindow,
        execMode: 'taker',
        varTier: '1k',
        paybackBasis: 'hist',
        now: ts,
        alreadyAged: true,
        hasLocalAsset: ak => store.hasAsset(ak),
        onlyAssetsWithHistory: !history.hasAnyData(),
        lookupStability,
        lookupSettled,
        lookupSettledStatus,
        watchlistMap,
      }).allPairs;
      // 只给接近门槛的少数组合补流动性：卡片展示已有读数，并登记下一轮读取。
      const minGap = config.oppMinGapAnnPct / 100;
      const near: FundingArbVenueLeg[] = [];
      for (const row of allPairs) {
        if (row.netAnn < minGap || row.historyMeanAnn === null || row.historyMeanAnn < minGap) continue;
        const legs = snapshot.byAsset.get(row.assetKey);
        const a = legs?.find(l => l.venue === row.longVenue), b = legs?.find(l => l.venue === row.shortVenue);
        if (!a || !b) continue;
        attachLiquidity(row, a, b, DEFAULT_FUNDING_ARB_QUERY.notional);
        if (near.length < 20) near.push(a, b);
      }
      liquidity.request(near);
    }
    const watchlistEvals = evaluateWatchlist(
      snapshot,
      { window: config.oppWindow, execMode: 'taker', varTier: '1k', paybackBasis: 'hist' },
      ts,
      rawSnapshot,
    );
    const states = store.getAlertStates();
    const { actions, stateUpdates } = evaluateFundingArbAlerts({
      now: ts,
      config,
      scope,
      snapshot,
      allPairs,
      watchlistEvals,
      states,
      lookupStability,
      lookupSettled,
    });

    const undelivered = new Set<string>();
    const retryStates: StoredAlertRuleState[] = [];
    const historyEntries: Omit<StoredAlertHistoryRow, 'id'>[] = [];
    for (const [logKey, loggedAt] of alertFailureLoggedAt) {
      if (ts < loggedAt || ts - loggedAt >= FUNDING_ARB_ALERT_FAILURE_LOG_MS) {
        alertFailureLoggedAt.delete(logKey);
      }
    }
    for (const action of actions) {
      let delivered: 'sent' | 'no_robot' | 'failed' = 'no_robot';
      let content: FundingArbAlertContent = action;
      if (options.alertNotify) {
        try {
          // 通知库在事务内同步重建混合卡。历史展示沿用实际入队内容，规则确认仍包含所有已交接的事件。
          const render = action.renderPending;
          delivered = options.alertNotify(action.text, action.card, action.eventKeys, render ? keys => {
            content = render(keys);
            return content;
          } : undefined) ? 'sent' : 'failed';
        } catch {
          delivered = 'failed';
        }
      }
      if (delivered === 'failed') {
        for (const key of action.ruleKeys) undelivered.add(key);
        retryStates.push(...(action.retryStates ?? []));
        const logKey = action.ruleKeys[0] ?? action.kind;
        const loggedAt = alertFailureLoggedAt.get(logKey);
        if (loggedAt !== undefined && ts - loggedAt < FUNDING_ARB_ALERT_FAILURE_LOG_MS) continue;
        alertFailureLoggedAt.set(logKey, ts);
      } else {
        for (const key of action.ruleKeys) alertFailureLoggedAt.delete(key);
      }
      historyEntries.push({
        at: ts,
        kind: action.kind,
        assetKey: content.assetKey,
        symbol: content.symbol,
        longVenue: content.longVenue,
        shortVenue: content.shortVenue,
        severity: action.severity,
        message: content.message,
        delivered,
      });
    }
    const statesToPersist = [
      ...stateUpdates.filter(update => !undelivered.has(update.ruleKey)),
      ...retryStates,
    ];
    if (statesToPersist.length > 0 || historyEntries.length > 0) {
      store.commitAlertEvaluation(statesToPersist, historyEntries, FUNDING_ARB_ALERT_HISTORY_MAX);
    }
  }

  async function sampleOnce(signal?: AbortSignal): Promise<FundingArbMarketSnapshot> {
    // 启动后首采可能早于历史恢复完成。等索引完整后再抓快照，不能用等待前的旧行情。
    if (store.meta().hydrating) {
      const combined = anySignal([signal, stopController.signal]);
      await untilAborted(store.whenHydrated(), combined);
      combined.throwIfAborted();
    }
    const perp = options.perpetual?.() ?? null;
    if (!perp?.running() && enableFallback) {
      fallbackCollector.touch();
    }
    if (enableFallback && options.warmCrossExCatalog) {
      const tsWarm = now();
      const curCx = options.crossExCatalog?.() ?? null;
      const cxFresh = curCx !== null && curCx.at <= tsWarm + 5_000 && tsWarm - curCx.at < CROSSEX_CATALOG_WARM_GAP_MS;
      if (!cxFresh && tsWarm - lastCrossExWarmAt >= CROSSEX_CATALOG_WARM_GAP_MS) {
        lastCrossExWarmAt = tsWarm;
        void options.warmCrossExCatalog().catch(() => {});
      }
    }
    const varDir = options.varDirectory?.() ?? null;
    let varScreenerFallback: VarScreenerView | null = null;
    if (!varDir && options.readVarScreener) {
      try {
        const combined = anySignal([signal, stopController.signal], 5_000);
        varScreenerFallback = await options.readVarScreener(combined);
      } catch {
        varScreenerFallback = null;
      }
    }
    lastVarScreener = varScreenerFallback;
    if (!options.hlSpot && options.hlSpotFetchImpl) {
      try {
        const combined = anySignal([signal, stopController.signal], 8_000);
        lastHlSpotQuotes = await fetchHlSpotQuotes({
          fetchImpl: options.hlSpotFetchImpl,
          now,
          signal: combined,
        });
      } catch {
        // 现货采集超时不阻断主采样，保留上次有效缓存或空集
      }
    }
    const seq = ++sampleSeq;
    // 仅在采样时查看账本已有的持仓提示。账本不可用仍按自选、复盘及机会推进。
    if (perp?.fundingPriority && perp.running() && !stopController.signal.aborted) {
      let held: ReadonlySet<string> | undefined;
      try { held = options.heldContracts?.(); } catch { /* 本轮撤下失效提示 */ }
      history.setPositions(held);
    }
    const snapshot = captureSyncSnapshot(varScreenerFallback);
    // 分段让出事件循环，避免采样、落盘、告警评估与复盘连续阻塞交易主循环
    const yieldTick = () => new Promise<void>(resolve => setImmediate(resolve));
    await yieldTick();
    if (stopController.signal.aborted || signal?.aborted) return snapshot;
    persistSnapshotBuckets(snapshot);
    await history.poll();
    // 页面读取会在等待期间换新快照，只有更新的一轮采样才让本轮让位。
    if (seq === sampleSeq && !stopController.signal.aborted && !signal?.aborted) {
      await yieldTick();
      if (seq !== sampleSeq || stopController.signal.aborted || signal?.aborted) return snapshot;
      runAlertEvaluation(snapshot);
      const ts = snapshot.capturedAt;
      void store.track(snapshot, () => buildAllCandidatePairs(snapshot, {
        ...DEFAULT_FUNDING_ARB_QUERY, now: ts,
        alreadyAged: true,
        hasLocalAsset: ak => store.hasAsset(ak),
        lookupStability: (key, a, b, w) => store.pairStability(key, a, b, w, ts),
        lookupSettled: history.lookup(ts),
      }).allPairs, history.records, options.perpetual?.()?.exit ? depth.tracking : undefined, stopController.signal)
        .catch(() => { if (!stopController.signal.aborted) log('跨所资金费复盘采集失败'); });
    }
    return snapshot;
  }

  function attachReturns(
    row: FundingArbOpportunityRow, long: FundingArbVenueLeg, short: FundingArbVenueLeg,
    window: FundingArbWindow, tier: FundingArbVarTier, ts: number,
    onSampled?: (latestAt: number) => void,
  ) {
    row.trend = history.trend(long, short, ts);
    // Var 的单腿历史买卖价只记录 1k 档，其他档位的点差无法还原中价。
    const otherTier = tier !== '1k' && (long.venue === 'variational' || short.venue === 'variational');
    const samples = otherTier
      ? { window, samples: 0, latestAt: null, meanBps: null, note: 'Var 仅有 1k 档历史盘口' }
      : store.pairBasis(long, short, window, ts);
    if (samples.latestAt !== null && onSampled) onSampled(samples.latestAt);
    row.basis = projectBasis(row, samples, ts, long.historyIdentity !== null && short.historyIdentity !== null);
  }

  function triggerDepthProbes(
    rows: readonly FundingArbOpportunityRow[],
    snap: FundingArbMarketSnapshot,
    query: FundingArbStateQuery,
  ): void {
    if (query.execMode !== 'taker') return;
    // 每次读取最多复核 4 组：前两行，加上排在前面的待核行（含到龄退回待核的行）。
    let topProbes = 0, pendingProbes = 0;
    for (const row of rows) {
      const legs = snap.byAsset.get(row.assetKey);
      const a = legs?.find(leg => leg.venue === row.longVenue), b = legs?.find(leg => leg.venue === row.shortVenue);
      if (!a || !b) continue;
      if (row.anyClosed || !row.cost.complete || row.book.crossCurrency
        || row.stability?.directionFlipped
        || a.venue === 'variational' || b.venue === 'variational'
        || isSyntheticSpotVenue(a.venue) || isSyntheticSpotVenue(b.venue)) continue;
      const top = topProbes < 2;
      if (!top && (pendingProbes >= 2 || row.economics.depthStatus !== 'pending')) continue;
      if (top) topProbes++;
      else pendingProbes++;
      void depth.inspect(a, b, query.notional);
    }
  }

  function resolveFundamentalsStatus(
    perpFundStatus: FundingArbFundamentalsStatus | undefined,
    trSnap: FundingArbExternalMarketMetricsSnapshot | null,
  ): FundingArbFundamentalsStatus {
    let trValCount = 0;
    if (trSnap) {
      for (const item of trSnap.byBase.values()) {
        if (effectiveValuationUsd(item) !== null) trValCount++;
      }
    }
    if (perpFundStatus) {
      return perpFundStatus.ready
        ? perpFundStatus
        : {
            ready: trValCount > 0,
            count: Math.max(perpFundStatus.count, trValCount),
            error: perpFundStatus.error,
          };
    }
    return { ready: trValCount > 0, count: trValCount, error: null };
  }

  function buildStateView(partialQuery?: Partial<FundingArbStateQuery>, viewOpts?: { touch?: boolean }): FundingArbStateView {
    store.requireHydrated();
    const query: FundingArbStateQuery = {
      ...DEFAULT_FUNDING_ARB_QUERY,
      ...(partialQuery ?? {}),
    };
    const ts = now();
    const perp = options.perpetual?.();
    const perpRunning = Boolean(perp?.running());
    if (viewOpts?.touch && !perpRunning && enableFallback) {
      fallbackCollector.touch();
    }
    const rawSnapshot = viewSnapshot();
    const progress = rawSnapshot.monitorSource === 'monitor' && perpRunning ? perp?.fundingProgress?.() ?? null : null;
    const canCache = !progress
      && (!perp?.fundingArchive || typeof perp.fundingArchiveVersion === 'function')
      && (!perp?.peekFundamentals || typeof perp.fundamentalsRevision === 'function')
      && (!perp?.peekAllMetrics || typeof perp.metricsRevision === 'function');
    const archiveVer = perp?.fundingArchiveVersion?.() ?? 0;
    const fundRev = perpRunning ? (perp?.fundamentalsRevision?.() ?? 0) : 0;
    const perpFundStatus = perpRunning ? perp?.fundamentalsStatus?.() : undefined;
    const fundStatusKey = `${perpFundStatus?.ready ? 1 : 0}|${perpFundStatus?.count ?? 0}|${perpFundStatus?.error ?? ''}`;
    const metricsRev = perpRunning ? (perp?.metricsRevision?.() ?? 0) : 0;
    const trSnap = options.tokenRegimeMetrics?.(ts) ?? null;
    const trRev = trSnap ? trSnap.revision : 0;
    const venuesKey = query.venues?.join(',') ?? '';
    const excludeVenuesKey = query.excludeVenues?.join(',') ?? '';
    const queryKey = `${query.viewMode}|${query.category}|${query.venue}|${venuesKey}|${excludeVenuesKey}|${query.minFdvUsd ?? ''}|${query.maxRank ?? ''}|${query.minVolume24hUsd ?? ''}|${query.minOiUsd ?? ''}|${query.allowUnsupportedOiByVolume ? 1 : 0}|${query.maxStdAnnPct ?? ''}|${query.excludeFlipped ? 1 : 0}|${query.strategy ?? 'all'}|${query.perpLeverage ?? FUNDING_ARB_STRATEGY_DEFAULTS.perpLeverage}|${query.spotUsdcBufferPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.spotUsdcBufferPct}|${query.stakedHypeAprPct ?? FUNDING_ARB_STRATEGY_DEFAULTS.stakedHypeAprPct}|${query.adlSplitMinUsd ?? FUNDING_ARB_STRATEGY_DEFAULTS.adlSplitMinUsd}|${query.window}|${query.execMode}|${query.varTier}|${query.paybackBasis}|${query.stability}|${query.sort}|${query.search}|${query.minGapAnnPct ?? ''}|${query.maxPaybackDays ?? ''}|${query.page}|${query.pageSize}|${query.notional}|${query.holdingHours}|${query.leverage}|${query.bufferPct}|${query.slippageBps}`;
    const cacheKey = `${writeEpoch}|${store.revision()}|${history.revision()}|${archiveVer}|${depth.revision()}|${liquidity.revision()}|${fundRev}|${fundStatusKey}|${metricsRev}|${trRev}|${perpRunning ? 1 : 0}|${store.isAvailable() ? 1 : 0}|${store.storageError() ?? ''}|${queryKey}`;
    // 未开归档进度（无实时进度变化）且在精确有效窗口内命中不可变缓存视图，使重复 GET 跳过全市场计算与 JSON 序列化。
    if (
      canCache
      && cachedStateView
      && cachedStateView.snapshot === rawSnapshot
      && cachedStateView.key === cacheKey
      && ts >= cachedStateView.evalTs
      && ts <= cachedStateView.validUntil
    ) {
      if (viewOpts?.touch) {
        const snap = reageSnapshot(rawSnapshot, ts);
        history.prioritize(cachedStateView.view.rows, query.window);
        triggerDepthProbes(cachedStateView.view.rows, snap, query);
        const liquidityLegs: FundingArbVenueLeg[] = [];
        for (let idx = 0; idx < cachedStateView.view.rows.length && idx < LIQUIDITY_PAGE_ROWS; idx++) {
          const r = cachedStateView.view.rows[idx]!;
          const legs = snap.byAsset.get(r.assetKey);
          const a = legs?.find(leg => leg.venue === r.longVenue), b = legs?.find(leg => leg.venue === r.shortVenue);
          if (a && b) liquidityLegs.push(a, b);
        }
        for (const item of cachedStateView.view.watchlist) {
          if (!item.opportunity) continue;
          const legs = snap.byAsset.get(item.record.assetKey);
          const a = legs?.find(l => l.venue === item.record.longVenue), b = legs?.find(l => l.venue === item.record.shortVenue);
          if (a && b) liquidityLegs.push(a, b);
        }
        liquidity.request(liquidityLegs);
      }
      return cachedStateView.view;
    }

    const snapshot = applyStakedHypeAprOverride(reageSnapshot(rawSnapshot, ts), query.stakedHypeAprPct);

    const watchlistRecords = matchingWatches(snapshot);
    const watchlistMap = new Map<string, string>();
    for (const r of watchlistRecords) {
      watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
    }

    const SAMPLED_STALE_MS = 30 * 60_000;
    let sampledValidUntil = Infinity;
    let fundamentalsValidUntil = Infinity;
    let metricsValidUntil = Infinity;
    const boundSampled = (latestAt: number) => {
      if (!Number.isFinite(latestAt) || latestAt <= 0) return;
      let edge: number | null = null;
      if (latestAt <= ts + 5_000 && ts - latestAt <= SAMPLED_STALE_MS) edge = latestAt + SAMPLED_STALE_MS;
      else if (latestAt > ts + 5_000) edge = latestAt - 5_001;
      if (edge !== null && edge >= ts && edge < sampledValidUntil) sampledValidUntil = edge;
    };
    const { lookupFundamentals, lookupLegLiquidity } = makeZeroNetworkLookups(
      perp,
      perpRunning,
      trSnap,
      ts,
      edge => { if (edge >= ts && edge < fundamentalsValidUntil) fundamentalsValidUntil = edge; },
      edge => { if (edge >= ts && edge < metricsValidUntil) metricsValidUntil = edge; },
    );
    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) => {
      const stability = store.pairStability(assetKey, longVenue, shortVenue, window, ts);
      if (stability) boundSampled(stability.latestAt);
      return stability;
    };

    const lookupSettled = history.lookup(ts);
    const lookupSettledStatus = history.status(ts);
    const evaluated = queryStateOpportunities(snapshot, query, {
      ...query,
      now: ts,
      alreadyAged: true,
      hasLocalAsset: ak => store.hasAsset(ak),
      hasSettledEntries: history.hasAnyData(),
      hasDepthEntries: depth.hasEntries(),
      lookupDepth: depth.lookup,
      lookupStability,
      lookupSettled,
      lookupSettledStatus,
      lookupFundamentals,
      lookupLegLiquidity,
      watchlistMap,
    });
    const { totalFiltered, totalPages, rows, multiVenueAssets, totalCandidatePairs, highStabilityPairs, strongGapPairs, bestPair } = evaluated;

    if (viewOpts?.touch) history.prioritize(rows, query.window);
    const liquidityLegs: FundingArbVenueLeg[] = [];
    for (const [index, row] of rows.entries()) {
      const legs = snapshot.byAsset.get(row.assetKey);
      const a = legs?.find(leg => leg.venue === row.longVenue), b = legs?.find(leg => leg.venue === row.shortVenue);
      if (!a || !b) continue;
      attachReturns(row, a, b, query.window, query.varTier, ts, boundSampled);
      attachLiquidity(row, a, b, query.notional, lookupLegLiquidity);
      if (index < LIQUIDITY_PAGE_ROWS) liquidityLegs.push(a, b);
    }
    if (viewOpts?.touch) triggerDepthProbes(rows, snapshot, query);
    const watchlist = evaluateWatchlist(
      snapshot,
      query,
      ts,
      rawSnapshot,
      boundSampled,
    );
    if (viewOpts?.touch) {
      for (const item of watchlist) {
        if (!item.opportunity) continue;
        const legs = snapshot.byAsset.get(item.record.assetKey);
        const a = legs?.find(l => l.venue === item.record.longVenue), b = legs?.find(l => l.venue === item.record.shortVenue);
        if (a && b) liquidityLegs.push(a, b);
      }
      liquidity.request(liquidityLegs);
    }

    const kpi: FundingArbKpiSummary = {
      multiVenueAssets,
      totalCandidatePairs,
      highStabilityPairs,
      strongGapPairs,
      bestNetAnn: bestPair ? bestPair.netAnn : null,
      bestPairLabel: bestPair
        ? `${bestPair.symbol}（多 ${VENUE_META_MAP.get(bestPair.longVenue)?.name ?? bestPair.longVenue} / 空 ${VENUE_META_MAP.get(bestPair.shortVenue)?.name ?? bestPair.shortVenue}）`
        : null,
      watchlistCount: watchlist.length,
      watchlistAlertCount: watchlist.filter(w => w.record.alertEnabled).length,
    };

    const historyMeta = store.meta();
    const fundamentalsStatus = resolveFundamentalsStatus(perpFundStatus, trSnap);
    const built = markImmutableView<FundingArbStateView>({
      generatedAt: ts,
      capturedAt: snapshot.capturedAt,
      writeEpoch,
      monitorSource: snapshot.monitorSource,
      varSource: snapshot.varSource,
      venues: snapshot.venues,
      historyMeta,
      fundamentalsStatus,
      kpi,
      query: { ...query, page: Math.max(1, Math.min(totalPages, query.page)) },
      tracking: store.trackingReport(),
      backfill: fundingBackfill(snapshot, progress, ts, lastViewCheckAt || snapshot.capturedAt),
      totalFiltered,
      totalPages,
      rows,
      watchlist,
      storageAvailable: store.isAvailable(),
      storageError: store.storageError(),
    });
    if (canCache) {
      const nextBucket = fundingArbBucketFloor(ts) + FUNDING_ARB_STEP_MS - 1;
      const trValidUntil = trSnap && Number.isFinite(trSnap.validUntil) && trSnap.validUntil >= ts
        ? trSnap.validUntil : Infinity;
      const validUntil = Math.min(
        snapshotExpiryAt(rawSnapshot, ts, query.holdingHours),
        sampledValidUntil,
        history.earliestExpiryAt(ts),
        depth.earliestExpiryAt(ts),
        liquidity.earliestExpiryAt(ts),
        fundamentalsValidUntil,
        metricsValidUntil,
        trValidUntil,
        nextBucket,
      );
      cachedStateView = { key: cacheKey, snapshot: rawSnapshot, evalTs: ts, validUntil, view: built };
    } else {
      cachedStateView = null;
    }
    return built;
  }

  function buildMultiLegView(
    partialQuery?: Partial<MultiLegQuery>,
    _viewOpts?: { touch?: boolean },
  ): FundingArbMultiLegView {
    store.requireHydrated();
    const query = normalizeMultiLegQuery(partialQuery);
    const ts = now();
    const perp = options.perpetual?.();
    const perpRunning = Boolean(perp?.running());
    const rawSnapshot = readOnlyMultiLegSnapshot();
    const canCache = (!perp?.fundingArchive || typeof perp.fundingArchiveVersion === 'function')
      && (!perp?.peekFundamentals || typeof perp.fundamentalsRevision === 'function')
      && (!perp?.peekAllMetrics || typeof perp.metricsRevision === 'function');
    const archiveVer = perp?.fundingArchiveVersion?.() ?? 0;
    const fundRev = perpRunning ? (perp?.fundamentalsRevision?.() ?? 0) : 0;
    const perpFundStatus = perpRunning ? perp?.fundamentalsStatus?.() : undefined;
    const fundStatusKey = `${perpFundStatus?.ready ? 1 : 0}|${perpFundStatus?.count ?? 0}|${perpFundStatus?.error ?? ''}`;
    const metricsRev = perpRunning ? (perp?.metricsRevision?.() ?? 0) : 0;
    const liqRev = liquidity.revision();
    const rawCx = options.crossExCatalog?.() ?? null;
    const freshCx = rawCx && rawCx.at <= ts + 5_000 && ts - rawCx.at <= CROSSEX_CATALOG_STALE_MS ? rawCx : null;
    const cxAtKey = freshCx ? freshCx.at : 0;
    const trSnap = options.tokenRegimeMetrics?.(ts) ?? null;
    const trRev = trSnap ? trSnap.revision : 0;
    // 限时搜索每次可能截断在不同位置。候选按求解参数缓存，每组只保留最近一页的序列化视图。
    const { screen, sort, page, pageSize, ...solveQuery } = query;
    const queryKey = JSON.stringify(solveQuery);
    const pageKey = `${screen}|${sort}|${page}|${pageSize}`;
    const cacheKey = `${writeEpoch}|${store.revision()}|${history.revision()}|${archiveVer}|${fundRev}|${fundStatusKey}|${metricsRev}|${liqRev}|${cxAtKey}|${trRev}|${perpRunning ? 1 : 0}|${store.isAvailable() ? 1 : 0}|${store.storageError() ?? ''}|${queryKey}`;
    if (canCache) {
      const hit = cachedMultiLegViews.get(cacheKey);
      if (hit && hit.snapshot === rawSnapshot && ts >= hit.evalTs && ts <= hit.validUntil) {
        cachedMultiLegViews.delete(cacheKey);
        cachedMultiLegViews.set(cacheKey, hit);
        if (hit.pageKey !== pageKey) {
          hit.view = markImmutableView(projectMultiLegView(hit.candidates, query));
          hit.pageKey = pageKey;
        }
        return hit.view;
      }
    }

    const snapshot = reageSnapshot(rawSnapshot, ts);
    const SAMPLED_STALE_MS = 30 * 60_000;
    let sampledValidUntil = Infinity;
    let fundamentalsValidUntil = Infinity;
    let metricsValidUntil = Infinity;
    const boundSampled = (latestAt: number) => {
      if (!Number.isFinite(latestAt) || latestAt <= 0) return;
      let edge: number | null = null;
      if (latestAt <= ts + 5_000 && ts - latestAt <= SAMPLED_STALE_MS) edge = latestAt + SAMPLED_STALE_MS;
      else if (latestAt > ts + 5_000) edge = latestAt - 5_001;
      if (edge !== null && edge >= ts && edge < sampledValidUntil) sampledValidUntil = edge;
    };
    const { lookupFundamentals, lookupLegLiquidity } = makeZeroNetworkLookups(
      perp,
      perpRunning,
      trSnap,
      ts,
      edge => { if (edge >= ts && edge < fundamentalsValidUntil) fundamentalsValidUntil = edge; },
      edge => { if (edge >= ts && edge < metricsValidUntil) metricsValidUntil = edge; },
    );

    const getLegSeries = (assetKey: string, venue: FundingArbVenueId) => {
      const leg = snapshot.byAsset.get(assetKey)?.find(item => item.venue === venue);
      if (!leg || leg.historyIdentity === null) return null;
      const series = store.legSeries(assetKey, venue, legIdentity(leg));
      if (series && series.length > 0) boundSampled(series.lastAt());
      return series;
    };

    const lookupStability = (
      assetKey: string,
      longVenue: FundingArbVenueId,
      shortVenue: FundingArbVenueId,
      window: FundingArbWindow,
    ) => {
      const legs = snapshot.byAsset.get(assetKey);
      const longLeg = legs?.find(item => item.venue === longVenue);
      const shortLeg = legs?.find(item => item.venue === shortVenue);
      if (!longLeg || !shortLeg || longLeg.historyIdentity === null || shortLeg.historyIdentity === null) return null;
      if (!store.legSeries(assetKey, longVenue, legIdentity(longLeg)) || !store.legSeries(assetKey, shortVenue, legIdentity(shortLeg))) {
        return null;
      }
      const stability = store.pairStability(assetKey, longVenue, shortVenue, window, ts);
      if (stability) boundSampled(stability.latestAt);
      return stability;
    };

    const lookupAssetMetrics = (
      _assetKey: string,
      symbol: string,
      category: 'crypto' | 'equity',
    ): MultiLegAssetMetricsHint | null => {
      if (category !== 'crypto') return null;
      const base = symbol.toUpperCase();
      const fund = lookupFundamentals(base, category);
      const tr = trSnap?.byBase.get(base) ?? null;
      const marketCapRank = fund?.marketCapRank ?? null;
      const fdvUsd = fund?.fdvUsd ?? null;
      const marketCapUsd = fund?.marketCapUsd ?? null;
      const totalOiUsd = tr?.totalOiUsd ?? null;
      const totalVolume24hUsd = tr?.totalVolume24hUsd ?? null;
      const venueOiUsd = tr?.venueOiUsd ?? null;
      const venueVolume24hUsd = tr?.venueVolume24hUsd ?? null;
      if (
        marketCapRank === null
        && fdvUsd === null
        && marketCapUsd === null
        && totalOiUsd === null
        && totalVolume24hUsd === null
        && !venueOiUsd
        && !venueVolume24hUsd
      ) {
        return null;
      }
      return { marketCapRank, fdvUsd, marketCapUsd, totalOiUsd, totalVolume24hUsd, venueOiUsd, venueVolume24hUsd };
    };

    const solver = options.multiLegSolver ?? solveMultiLegCandidates;
    const rawCandidates = solver(snapshot, solveQuery, {
      now: ts,
      alreadyAged: true,
      getLegSeries,
      lookupSettled: history.lookup(ts),
      lookupStability,
      lookupAssetMetrics,
      lookupLegLiquidity,
      crossExCatalog: freshCx,
      historyMeta: store.meta(),
      storageAvailable: store.isAvailable(),
      storageError: store.storageError(),
    });
    const candidates = {
      ...rawCandidates,
      fundamentalsStatus: resolveFundamentalsStatus(perpFundStatus, trSnap),
    };
    const built = markImmutableView(projectMultiLegView(candidates, query));
    if (canCache) {
      const nextBucket = fundingArbBucketFloor(ts) + FUNDING_ARB_STEP_MS - 1;
      let cxValidUntil = Infinity;
      if (freshCx) {
        cxValidUntil = Math.max(ts, freshCx.at + CROSSEX_CATALOG_STALE_MS);
      } else if (rawCx && rawCx.at > ts + 5_000) {
        cxValidUntil = Math.max(ts, rawCx.at - 5_001);
      }
      const trValidUntil = trSnap && Number.isFinite(trSnap.validUntil) && trSnap.validUntil >= ts
        ? trSnap.validUntil
        : Infinity;
      const validUntil = Math.min(
        ts + FUNDING_ARB_MULTI_LEG_CACHE_TTL_MS,
        snapshotExpiryAt(rawSnapshot, ts, query.holdingHours),
        sampledValidUntil,
        history.earliestExpiryAt(ts),
        liquidity.earliestExpiryAt(ts),
        fundamentalsValidUntil,
        metricsValidUntil,
        cxValidUntil,
        trValidUntil,
        nextBucket,
      );
      if (cachedMultiLegViews.size >= MAX_MULTI_LEG_CACHE_ENTRIES) {
        const oldestKey = cachedMultiLegViews.keys().next().value;
        if (oldestKey !== undefined) cachedMultiLegViews.delete(oldestKey);
      }
      cachedMultiLegViews.set(cacheKey, { snapshot: rawSnapshot, evalTs: ts, validUntil, candidates, pageKey, view: built });
    } else {
      cachedMultiLegViews.clear();
    }
    return built;
  }

  return {
    stateView: buildStateView,
    multiLegView: buildMultiLegView,
    historyUsage() {
      const { hydrating, legSeriesCount } = store.meta();
      return { hydrating, series: legSeriesCount };
    },
    overviewStatus(): FundingArbOverviewStatus {
      return {
        storageAvailable: store.isAvailable(),
        kpi: { watchlistCount: store.listWatchlist().length },
      };
    },
    fundingIssues(query) {
      const perp = options.perpetual?.();
      if (stopController.signal.aborted || !perp?.running() || !perp.fundingIssues) {
        throw new ContractError(503, 'unavailable', '归档采集未运行');
      }
      return perp.fundingIssues(query);
    },
    retryFunding(input) {
      const perp = options.perpetual?.();
      if (stopController.signal.aborted || !perp?.running() || !perp.retryFunding) {
        throw new ContractError(503, 'unavailable', '归档采集未运行');
      }
      return perp.retryFunding(input);
    },

    async detailView(rawAssetKey: string, detailOpts: FundingArbDetailOptions = {}): Promise<FundingArbDetailView> {
      const parsed = parseAssetKey(rawAssetKey);
      if (!parsed) throw new ContractError(400, 'invalid_input', '无效的标的标识，应为 crypto:<SYMBOL> 或 equity:<SYMBOL>');

      store.requireHydrated();
      const hours: FundingArbHours = detailOpts.hours ?? 72;
      const window = windowForHours(hours);
      const execMode: FundingArbExecMode = detailOpts.execMode ?? 'taker';
      const varTier: FundingArbVarTier = detailOpts.varTier ?? '1k';
      const paybackBasis: FundingArbPaybackBasis = detailOpts.paybackBasis ?? 'hist';
      const ts = now();

      if (detailOpts.touch && !detailOpts.noFetch && !options.perpetual?.()?.running() && enableFallback) {
        fallbackCollector.touch();
      }
      const rawSnapshot = viewSnapshot(true);
      const strategyParams = normalizeStrategyParams(detailOpts);
      const snapshot = applyStakedHypeAprOverride(reageSnapshot(rawSnapshot, ts), strategyParams.stakedHypeAprPct);
      const available = (leg: FundingArbVenueLeg) => !matrixPauseReason(leg, varTier);
      const assetLegs = (snapshot.byAsset.get(parsed.assetKey) ?? []).filter(available);
      if (detailOpts.touch && !detailOpts.noFetch) liquidity.request(assetLegs);

      const watchlistAll = matchingWatches(snapshot);
      const watchlistMatches = watchlistAll.filter(r => r.assetKey === parsed.assetKey);
      const watchlistMap = new Map<string, string>();
      for (const r of watchlistMatches) {
        watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
      }

      const lookupStability = (ak: string, lv: FundingArbVenueId, sv: FundingArbVenueId, w: FundingArbWindow) =>
        store.pairStability(ak, lv, sv, w, ts);

      // 选定展示对：优先使用传入的 (longVenue, shortVenue)，单边指定时按该指定腿在合法对手腿中择优，否则取全市场最优对
      let longLeg: FundingArbVenueLeg | undefined;
      let shortLeg: FundingArbVenueLeg | undefined;
      let chosenLongVenue: FundingArbVenueId | null = detailOpts.longVenue ?? null;
      let chosenShortVenue: FundingArbVenueId | null = detailOpts.shortVenue && !isSyntheticSpotVenue(detailOpts.shortVenue)
        ? detailOpts.shortVenue
        : null;

      const buildCandidate = (l: FundingArbVenueLeg, s: FundingArbVenueLeg) => buildOpportunityRow(l, s, assetLegs.length, {
        ...detailOpts, ...strategyParams, now: ts, lookupSettled: history.lookup(ts), lookupDepth: depth.lookup,
        window,
        execMode,
        varTier,
        paybackBasis,
        lookupStability,
        watchedId: watchlistMap.get(`${parsed.assetKey}\0${l.venue}\0${s.venue}`) ?? null,
      });

      if (chosenLongVenue && chosenShortVenue && chosenLongVenue !== chosenShortVenue) {
        // 盘口失效时，指定合约仍可核对已结算历史。实时计算只用复核后的可用腿。
        const contracts = snapshot.byAsset.get(parsed.assetKey) ?? [];
        longLeg = contracts.find(l => l.venue === chosenLongVenue);
        shortLeg = contracts.find(l => l.venue === chosenShortVenue);
      } else if (chosenLongVenue && !chosenShortVenue) {
        const fixedLong = assetLegs.find(l => l.venue === chosenLongVenue);
        if (fixedLong) {
          const candidates = assetLegs
            .filter(s => s.venue !== chosenLongVenue && !isSyntheticSpotVenue(s.venue))
            .map(s => buildCandidate(fixedLong, s))
            .sort((a, b) => compareOpportunityRows(a, b, 'netDesc'));
          const top = candidates[0];
          if (top) {
            chosenShortVenue = top.shortVenue;
            longLeg = fixedLong;
            shortLeg = assetLegs.find(l => l.venue === top.shortVenue);
          }
        }
      } else if (!chosenLongVenue && chosenShortVenue) {
        const fixedShort = assetLegs.find(l => l.venue === chosenShortVenue);
        if (fixedShort) {
          const candidates = assetLegs
            .filter(l => l.venue !== chosenShortVenue)
            .map(l => buildCandidate(l, fixedShort))
            .sort((a, b) => compareOpportunityRows(a, b, 'netDesc'));
          const top = candidates[0];
          if (top) {
            chosenLongVenue = top.longVenue;
            longLeg = assetLegs.find(l => l.venue === top.longVenue);
            shortLeg = fixedShort;
          }
        }
      } else if (assetLegs.length >= 2) {
        const candidates: FundingArbOpportunityRow[] = [];
        for (let i = 0; i < assetLegs.length; i++) {
          for (let j = i + 1; j < assetLegs.length; j++) {
            const a = assetLegs[i]!;
            const b = assetLegs[j]!;
            const spotA = isSyntheticSpotVenue(a.venue);
            const spotB = isSyntheticSpotVenue(b.venue);
            if (spotA && spotB) continue;
            const l = spotA ? a : spotB ? b : (a.annualized <= b.annualized ? a : b);
            const s = l === a ? b : a;
            candidates.push(buildCandidate(l, s));
          }
        }
        candidates.sort((a, b) => compareOpportunityRows(a, b, 'netDesc'));
        const top = candidates[0];
        if (top) {
          chosenLongVenue = top.longVenue;
          chosenShortVenue = top.shortVenue;
          longLeg = assetLegs.find(l => l.venue === top.longVenue);
          shortLeg = assetLegs.find(l => l.venue === top.shortVenue);
        }
      }

      const notional = detailOpts.notional ?? DEFAULT_FUNDING_ARB_QUERY.notional;
      const [settled] = await Promise.all([
        longLeg && shortLeg ? history.detail(longLeg, shortLeg, detailOpts.signal, detailOpts.noFetch ? { noFetch: true } : undefined) : null,
        detailOpts.touch && !detailOpts.noFetch && longLeg && shortLeg && available(longLeg) && available(shortLeg)
          ? depth.inspect(longLeg, shortLeg, notional) : undefined,
      ]);
      const postRawSnapshot = viewSnapshot(true);
      if (postRawSnapshot !== rawSnapshot && [longLeg, shortLeg].some(leg => leg
        && postRawSnapshot.byAsset.get(leg.assetKey)?.some(next => next.venue === leg.venue && legIdentity(leg) !== legIdentity(next)))) {
        throw new ContractError(409, 'stale_pair', '查询期间合约变更，请刷新');
      }
      const settledTs = now();
      const postSnapshot = applyStakedHypeAprOverride(reageSnapshot(postRawSnapshot, settledTs), strategyParams.stakedHypeAprPct);
      const matrixLegs = postSnapshot.byAsset.get(parsed.assetKey) ?? [];
      const postAssetLegs = matrixLegs.filter(available);
      const agedLong = longLeg
        ? postAssetLegs.find(l => l.venue === longLeg!.venue && legIdentity(l) === legIdentity(longLeg!))
        : undefined;
      const agedShort = shortLeg
        ? postAssetLegs.find(l => l.venue === shortLeg!.venue && legIdentity(l) === legIdentity(shortLeg!))
        : undefined;

      const legs: FundingArbVenueMatrixRow[] = matrixLegs
        .map(leg => ({
          venue: leg.venue,
          venueName: VENUE_META_MAP.get(leg.venue)?.name ?? leg.venue,
          kind: VENUE_META_MAP.get(leg.venue)?.kind ?? 'cex',
          contractSymbol: leg.contractSymbol,
          quoteCurrency: leg.quoteCurrency,
          annualized: leg.annualized,
          rate: leg.rate,
          intervalHours: leg.intervalHours,
          nextFundingAt: leg.nextFundingAt,
          bid: leg.bid,
          ask: leg.ask,
          mark: leg.mark,
          spreadBps: leg.spreadBps,
          spread1kBps: leg.spread1kBps,
          spread100kBps: leg.spread100kBps,
          takerFeeBps: leg.takerFeeBps,
          marketStatus: leg.marketStatus,
          ...liquidity.leg(leg),
          fundingAt: leg.fundingAt,
          bidAskAt: leg.bidAskAt,
          pauseReason: matrixPauseReason(leg, varTier),
          validUntil: matrixValidUntil(leg),
          scaled: leg.scaled,
        }))
        .sort((a, b) => a.annualized - b.annualized);

      const postWatchlistMatches = matchingWatches(postSnapshot).filter(r => r.assetKey === parsed.assetKey);
      const postWatchlistMap = new Map<string, string>();
      for (const r of postWatchlistMatches) {
        postWatchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
      }
      const lookupStabilitySettled = (ak: string, lv: FundingArbVenueId, sv: FundingArbVenueId, w: FundingArbWindow) =>
        store.pairStability(ak, lv, sv, w, settledTs);
      const lookupSettled = history.lookup(settledTs);
      const lookupSettledStatus = history.status(settledTs);
      const detailPerp = options.perpetual?.();
      const detailPerpRunning = Boolean(detailPerp?.running());
      const detailTrSnap = options.tokenRegimeMetrics?.(settledTs) ?? null;
      const detailLookups = makeZeroNetworkLookups(detailPerp, detailPerpRunning, detailTrSnap, settledTs);
      const selectedPair = agedLong && agedShort
        ? buildOpportunityRow(agedLong, agedShort, postAssetLegs.length, {
            ...detailOpts, ...strategyParams, now: settledTs, lookupDepth: depth.lookup,
            window,
            execMode,
            varTier,
            paybackBasis,
            lookupStability: lookupStabilitySettled,
            lookupSettled,
            lookupSettledStatus,
            lookupFundamentals: detailLookups.lookupFundamentals,
            lookupLegLiquidity: detailLookups.lookupLegLiquidity,
            watchedId: postWatchlistMap.get(`${parsed.assetKey}\0${agedLong.venue}\0${agedShort.venue}`) ?? null,
          })
        : null;

      if (selectedPair && agedLong && agedShort) {
        attachReturns(selectedPair, agedLong, agedShort, window, varTier, settledTs);
        attachLiquidity(selectedPair, agedLong, agedShort, notional, detailLookups.lookupLegLiquidity);
      }

      // 策略 5A：大额空头（默认名义 >= $50,000）且 HL 与 Lighter 均有可用流动性时，输出 50/50 双所空单抗 ADL 分仓方案
      const toSplitLegInput = (leg: FundingArbVenueLeg, partner?: FundingArbVenueLeg): FundingArbAdlSplitLegInput => {
        const ba = selectLegBidAsk(leg, varTier);
        const liq = liquidity.leg(leg);
        const halfNotional = round2(notional * 0.5);
        const halfDepth = partner ? depth.lookup(partner, leg, halfNotional) : null;
        return {
          venue: leg.venue,
          venueName: VENUE_META_MAP.get(leg.venue)?.name ?? leg.venue,
          contractSymbol: leg.contractSymbol,
          annualized: leg.annualized,
          marketStatus: leg.marketStatus,
          scaled: leg.scaled,
          bid: ba.bid,
          ask: ba.ask,
          spreadBps: selectLegSpreadBps(leg, varTier),
          takerFeeBps: leg.takerFeeBps,
          volume24hUsd: liq.volume24hUsd,
          openInterestUsd: liq.openInterestUsd,
          depthInsufficient: Boolean(halfDepth && !halfDepth.complete),
        };
      };
      const hlCandidateLeg = postAssetLegs.find(l => l.venue === 'hyperliquid' && l.marketStatus === 'open')
        ?? postAssetLegs.find(l => l.venue === 'hl-xyz' && l.marketStatus === 'open')
        ?? null;
      const lighterCandidateLeg = postAssetLegs.find(l => l.venue === 'lighter' && l.marketStatus === 'open') ?? null;
      const splitLongCandidate = agedLong && agedLong.venue !== hlCandidateLeg?.venue && agedLong.venue !== 'lighter'
        ? agedLong
        : [...postAssetLegs]
            .filter(l => l.marketStatus === 'open' && l.venue !== hlCandidateLeg?.venue && l.venue !== 'lighter')
            .sort((a, b) => a.annualized - b.annualized)[0];
      const adlSplitPlan = splitLongCandidate && hlCandidateLeg && lighterCandidateLeg
        ? buildDualDexAdlSplitPlan({
            assetKey: parsed.assetKey,
            symbol: parsed.symbol,
            notional,
            holdingHours: hours,
            execMode,
            slippageBps: detailOpts.slippageBps ?? DEFAULT_FUNDING_ARB_QUERY.slippageBps,
            perpLeverage: strategyParams.perpLeverage,
            spotUsdcBufferPct: strategyParams.spotUsdcBufferPct,
            adlSplitMinUsd: strategyParams.adlSplitMinUsd,
            longLeg: toSplitLegInput(splitLongCandidate),
            hlShortLeg: toSplitLegInput(hlCandidateLeg, splitLongCandidate),
            lighterShortLeg: toSplitLegInput(lighterCandidateLeg, splitLongCandidate),
          })
        : null;
      const betterLeg = agedLong && agedShort
        ? evaluateBetterLegRecommendation(agedLong, agedShort, postAssetLegs, {
            now: settledTs,
            window,
            execMode,
            varTier,
            paybackBasis,
            lookupStability: lookupStabilitySettled,
            lookupSettled,
            minLiftAnn: 0.05,
          })
        : null;

      const histData = chosenLongVenue && chosenShortVenue && chosenLongVenue !== chosenShortVenue
        ? store.pairHistory(parsed.assetKey, chosenLongVenue, chosenShortVenue, hours, settledTs)
        : { points: [], stability: null };

      const meta = store.meta();
      return {
        generatedAt: settledTs,
        capturedAt: postRawSnapshot.capturedAt,
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        hours,
        window,
        execMode,
        varTier,
        paybackBasis,
        ...matrix.arrange(parsed.assetKey, postRawSnapshot, legs, settledTs, options.perpetual?.()),
        selectedPair,
        depth: agedLong && agedShort ? depth.lookup(agedLong, agedShort, notional) : null,
        tracking: agedLong && agedShort ? store.trackingDetail(agedLong, agedShort, hours, settledTs, history.records, notional) : null,
        betterLeg,
        history: {
          stepMinutes: meta.stepMinutes,
          persisted: meta.persisted,
          points: histData.points,
          stability: selectedPair?.stability ?? histData.stability,
        },
        settled: postRawSnapshot === rawSnapshot || [longLeg, shortLeg].every(leg => leg && matrixLegs.some(l => l.venue === leg.venue))
          ? settled : null,
        watchlistMatches: postWatchlistMatches,
        strategyParams,
        adlSplitPlan,
      };
    },

    async refreshNow(signal?: AbortSignal): Promise<FundingArbRefreshResult> {
      store.requireHydrated();
      const ts = now();
      const remaining = FUNDING_ARB_REFRESH_COOLDOWN_MS - (ts - lastRefreshAt);
      if (lastRefreshAt > 0 && remaining > 0) {
        const snap = reageSnapshot(viewSnapshot(), ts);
        let multi = 0;
        for (const legs of snap.byAsset.values()) if (legs.length >= 2) multi++;
        return {
          ok: true,
          refreshed: false,
          cooldownRemainingMs: Math.ceil(remaining),
          capturedAt: snap.capturedAt,
          venuesOnline: snap.venues.filter(v => v.ok && isCoreFundingArbVenueId(v.id)).length,
          multiVenueAssets: multi,
        };
      }
      if (inflightRefresh) return inflightRefresh;
      inflightRefresh = (async (): Promise<FundingArbRefreshResult> => {
        try {
          lastRefreshAt = now();
          const snap = await sampleOnce(signal);
          let multi = 0;
          for (const legs of snap.byAsset.values()) if (legs.length >= 2) multi++;
          return {
            ok: true,
            refreshed: true,
            cooldownRemainingMs: 0,
            capturedAt: snap.capturedAt,
            venuesOnline: snap.venues.filter(v => v.ok && isCoreFundingArbVenueId(v.id)).length,
            multiVenueAssets: multi,
          };
        } finally {
          inflightRefresh = null;
        }
      })();
      return inflightRefresh;
    },

    saveWatchlist(input: SaveWatchlistPairInput): FundingArbStateView {
      store.requireHydrated();
      const ts = now();
      const prev = input.id ? store.listWatchlist().find(r => r.id === input.id) : undefined;
      const saved = store.saveWatchlist(input, ts, reageSnapshot(viewSnapshot(), ts));
      if (prev) {
        if ((prev.alertEpoch ?? 1) !== (saved.alertEpoch ?? 1)) {
          for (const key of watchRuleKeys(saved.id)) alertFailureLoggedAt.delete(key);
        } else {
          if (prev.minGapAnnPct !== saved.minGapAnnPct) alertFailureLoggedAt.delete(`watch:narrow:${saved.id}`);
          if (prev.openSpreadTargetBps !== saved.openSpreadTargetBps) alertFailureLoggedAt.delete(`watch:open:${saved.id}`);
          if (prev.closeSpreadTargetBps !== saved.closeSpreadTargetBps) alertFailureLoggedAt.delete(`watch:close:${saved.id}`);
        }
      }
      writeEpoch++;
      history.setWatchlist(store.listWatchlist());
      return buildStateView();
    },

    deleteWatchlist(id: string): FundingArbStateView {
      store.requireHydrated();
      const removed = store.deleteWatchlist(id);
      if (!removed) throw new ContractError(404, 'not_found', '待删除的自选对不存在');
      for (const key of watchRuleKeys(id)) alertFailureLoggedAt.delete(key);
      writeEpoch++;
      history.setWatchlist(store.listWatchlist());
      return buildStateView();
    },

    alertsView(): FundingArbAlertsView {
      const row = store.getAlertConfigRow();
      return {
        storageAvailable: store.isAvailable(),
        storageError: store.storageError(),
        robotAvailable,
        robotName: options.alertRobotName ?? null,
        revision: row.revision,
        updatedAt: row.updatedAt,
        config: decodeStoredAlertConfig(row.configJson),
        history: store.listAlertHistory(FUNDING_ARB_ALERT_HISTORY_MAX),
      };
    },

    saveAlerts(body: unknown): FundingArbAlertsView {
      const { expectedRevision, config } = parseSaveAlertConfigBody(body);
      store.saveAlertConfigRow(JSON.stringify(config), expectedRevision, now());
      writeEpoch++;
      return {
        storageAvailable: store.isAvailable(),
        storageError: store.storageError(),
        robotAvailable,
        robotName: options.alertRobotName ?? null,
        revision: store.getAlertConfigRow().revision,
        updatedAt: store.getAlertConfigRow().updatedAt,
        config,
        history: store.listAlertHistory(FUNDING_ARB_ALERT_HISTORY_MAX),
      };
    },

    async testAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
      if (options.alertOutboxAvailable === false) {
        throw new ContractError(503, 'outbox_unavailable', '行情告警队列不可用，无法发送测试卡片');
      }
      if (!options.alertSendTest) {
        throw new ContractError(503, 'robot_unavailable', '未配置行情监控飞书机器人，无法发送测试卡片');
      }
      const ts = now();
      if (lastTestAlertAt > 0 && ts - lastTestAlertAt < FUNDING_ARB_ALERT_TEST_COOLDOWN_MS) {
        const waitSec = Math.ceil((FUNDING_ARB_ALERT_TEST_COOLDOWN_MS - (ts - lastTestAlertAt)) / 1000);
        throw new ContractError(429, 'cooldown', `测试卡片冷却中，请 ${waitSec} 秒后再试`);
      }
      const prevTestAlertAt = lastTestAlertAt;
      lastTestAlertAt = ts;
      const { text, card } = buildFundingArbTestCard(options.alertRobotName ?? null, ts);
      try {
        await options.alertSendTest(text, card);
      } catch (error) {
        if (lastTestAlertAt === ts) lastTestAlertAt = prevTestAlertAt;
        throw error;
      }
      return { ok: true, robot: options.alertRobotName ?? 'monitor', sentAt: ts };
    },

    sampleOnce,

    async loop(context: FundingArbLoopContext): Promise<void> {
      const combined = context.signal
        ? anySignal([context.signal, stopController.signal])
        : stopController.signal;
      const isStopped = () => combined.aborted || Boolean(context.stopped?.());
      const wait = async (ms: number) => {
        if (isStopped() || ms <= 0) return;
        if (context.pause) {
          await Promise.race([context.pause(ms, combined), sleepAbortable(ms, combined)]);
        } else {
          await sleepAbortable(ms, combined);
        }
      };
      const waitWakeable = async (ms: number): Promise<boolean> => {
        if (isStopped() || ms <= 0) return false;
        if (wakePending) {
          wakePending = false;
          return true;
        }
        let woken = false;
        let resolveWake: (() => void) | null = null;
        const wakePromise = new Promise<void>(resolve => {
          resolveWake = () => {
            woken = true;
            resolve();
          };
          wakeWaiter = resolveWake;
        });
        const timerCtrl = new AbortController();
        const sleepSig = anySignal([combined, timerCtrl.signal]);
        try {
          const baseWait = context.pause
            ? Promise.race([context.pause(ms, sleepSig), sleepAbortable(ms, sleepSig)])
            : sleepAbortable(ms, sleepSig);
          await Promise.race([baseWait, wakePromise]);
        } finally {
          timerCtrl.abort();
          if (wakeWaiter === resolveWake) wakeWaiter = null;
        }
        return woken;
      };
      // 启动 3 秒后做首次采样，留给 monitor / varDirectory 初始目录帧就绪
      await wait(Math.min(3_000, sampleIntervalMs));
      while (!isStopped()) {
        const startedAt = now();
        try {
          await sampleOnce(combined);
        } catch (error) {
          if (!isStopped()) {
            log(`跨所资金费套利采样异常：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        // L049：扣除本轮执行耗时，避免采样漂移
        const elapsed = Math.max(0, now() - startedAt);
        const delay = Math.max(1_000, sampleIntervalMs - elapsed);
        // 两轮采样之间查看合约历史服务的本地缓存，并按 5 秒评估自选告警，不重复落盘或扫描全市场机会。
        const deadline = now() + delay;
        let remaining = delay;
        let nextWatchAt = now() + FUNDING_ARB_WATCH_ALERT_MS;
        while (!isStopped() && remaining > 0) {
          const before = now();
          const pollGap = history.nextPollDelay(before);
          const watchGap = Math.max(1, nextWatchAt - before);
          const step = Math.min(remaining, Math.max(1, Math.min(pollGap, watchGap)));
          const woken = await waitWakeable(step);
          if (isStopped()) break;
          const after = now();
          if (after >= deadline) break;
          if (!woken && step === remaining) break;
          if (after >= nextWatchAt) {
            nextWatchAt = after + FUNDING_ARB_WATCH_ALERT_MS;
            try {
              if (watchAlertsActive()) runAlertEvaluation(viewSnapshot(), 'watch');
            } catch (error) {
              log(`跨所资金费自选告警评估异常：${error instanceof Error ? error.message : String(error)}`);
            }
          }
          await history.poll();
          const elapsedWait = Math.max(0, after - before);
          remaining = woken
            ? Math.max(0, deadline - after)
            : Math.min(Math.max(0, remaining - Math.max(step, elapsedWait)), Math.max(0, deadline - after));
        }
      }
    },

    shutdown(): void {
      stopController.abort();
      fallbackCollector.sleep();
    },

    close(): void {
      stopController.abort();
      fallbackCollector.close();
      store.close();
    },
  };
}

export { round2 };
