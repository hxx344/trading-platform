// 跨所资金费套利监控（fundingArb）后台采集、查询视图、按需已结算核验与告警调度（docs/funding-arb.md）。
// - 每 60s 采样（扣除执行耗时，L049），每 15m 桶将跨所标的（>=2 有效场所）单腿费率写入 funding-arb.sqlite；
// - 零开销复用 monitor.perpetual.liveQuotes() 与 varDirectory.allDetails()；无监控时按需启用 4 所公开 REST 回退；
// - 后台绝不批量拉取交易所已结算历史，仅在 detailView() 中按需核验（带 5m 短期缓存与 anySignal 超时保护，L206）。
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import type { PerpetualFundingHistoryReport, PerpetualFundingLeg } from '../vendor/perpetual-funding-history.ts';
import type { PerpetualQuote } from '../vendor/perpetual-types.ts';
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
  type FundingArbAlertsView,
} from './alerts.ts';
import { buildFundingArbSnapshot, type FundingArbRawPerpetualQuote } from './snapshot.ts';
import {
  openFundingArbStore,
  type FundingArbStore,
  type LegBucketSample,
  type SaveWatchlistPairInput,
} from './store.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  VENUE_META_MAP,
  buildAllCandidatePairs,
  buildOpportunityRow,
  compareOpportunityRows,
  evaluateBetterLegRecommendation,
  filterAndPaginateOpportunities,
  parseAssetKey,
  round2,
  round6,
  windowForHours,
  type FundingArbDetailView,
  type FundingArbExecMode,
  type FundingArbHours,
  type FundingArbKpiSummary,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbPaybackBasis,
  type FundingArbRefreshResult,
  type FundingArbSettledLegView,
  type FundingArbSettledSummaryView,
  type FundingArbStateQuery,
  type FundingArbStateView,
  type FundingArbVarTier,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbVenueMatrixRow,
  type FundingArbWindow,
  type WatchlistPairEvalView,
} from './types.ts';

export const FUNDING_ARB_SAMPLE_MS = 60_000;
export const FUNDING_ARB_REFRESH_COOLDOWN_MS = 10_000;
const SETTLED_SINGLE_LEG_CACHE_MS = 5 * 60_000;
const SETTLED_FETCH_TIMEOUT_MS = 8_000;
const SETTLED_CHUNK_MS = 3.5 * 86_400_000;
const HOUR_MS = 3_600_000;

export interface FundingArbPerpetualReader {
  running(): boolean;
  liveQuotes(): readonly FundingArbRawPerpetualQuote[];
  fundingHistory?: (input: unknown) => Promise<PerpetualFundingHistoryReport>;
  legFunding?: (
    exchange: string,
    symbol: string,
    range: { from: number; to: number },
    signal: AbortSignal,
  ) => Promise<{ time: number; rate: number }[]>;
}

export interface FundingArbFeedOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
  sampleIntervalMs?: number;
  asyncHydrate?: boolean;
  hydrateChunkRows?: number;
  perpetual?: () => FundingArbPerpetualReader | null | undefined;
  varDirectory?: () => { fetchedAt: number; rows: readonly VarListingDetail[] } | null | undefined;
  readVarScreener?: (signal?: AbortSignal) => Promise<VarScreenerView | null>;
  externalFetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  enableExternalFallback?: boolean;
  alertRobotName?: string | null;
  alertNotify?: (text: string, card?: FeishuCard) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface FundingArbLoopContext {
  stopped?: () => boolean;
  pause?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export interface FundingArbDetailOptions {
  longVenue?: FundingArbVenueId | null;
  shortVenue?: FundingArbVenueId | null;
  hours?: FundingArbHours;
  execMode?: FundingArbExecMode;
  varTier?: FundingArbVarTier;
  paybackBasis?: FundingArbPaybackBasis;
  signal?: AbortSignal;
  touch?: boolean;
}

export interface FundingArbFeed {
  stateView(query?: Partial<FundingArbStateQuery>, options?: { touch?: boolean }): FundingArbStateView;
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

function summarizeSettledRecords(
  venue: FundingArbVenueId,
  symbol: string,
  records: readonly { time: number; rate: number }[],
  now: number,
  status: FundingArbSettledLegView['status'],
  reason: string,
  fetchedAt: number | null,
  coverageFrom?: number | null,
): FundingArbSettledLegView {
  const calc = (hours: number): { count: number; sumPct: number | null; ann: number | null } => {
    const from = now - hours * HOUR_MS;
    let sum = 0;
    let count = 0;
    for (const r of records) {
      if (r.time > from && r.time <= now) {
        sum += r.rate;
        count++;
      }
    }
    if (count === 0) return { count: 0, sumPct: null, ann: null };
    const sumPct = round6(sum * 100);
    // 若已知覆盖起点晚于该统计窗口起点，仅返回已发生累计值，不按满窗口分母摊薄年化
    const windowCovered = coverageFrom === undefined || coverageFrom === null || coverageFrom <= from;
    const ann = windowCovered ? round6(sum * (8760 / hours)) : null;
    return { count, sumPct, ann };
  };

  const w24 = calc(24);
  const w72 = calc(72);
  const w168 = calc(168);
  const coverageIncomplete = coverageFrom !== undefined && coverageFrom !== null && coverageFrom > now - 168 * HOUR_MS;
  const effectiveStatus = status === 'ready' && coverageIncomplete
    ? 'partial'
    : status;
  const effectiveReason = reason || (effectiveStatus === 'partial' && coverageIncomplete
    ? '已结算历史覆盖不足 7 天，较长窗口年化暂不摊薄计算'
    : '');

  return {
    venue,
    symbol,
    status: effectiveStatus,
    reason: effectiveReason,
    count24h: w24.count,
    count3d: w72.count,
    count7d: w168.count,
    sum24hPct: w24.sumPct,
    sum3dPct: w72.sumPct,
    sum7dPct: w168.sumPct,
    ann24h: w24.ann,
    ann3d: w72.ann,
    ann7d: w168.ann,
    fetchedAt,
  };
}

function legFromPerpetualReport(
  venue: FundingArbVenueId,
  symbol: string,
  leg: PerpetualFundingLeg | undefined,
  now: number,
): FundingArbSettledLegView {
  if (!leg) {
    return {
      venue,
      symbol,
      status: 'pending',
      reason: '正在排队拉取已结算资金费历史',
      count24h: 0,
      count3d: 0,
      count7d: 0,
      sum24hPct: null,
      sum3dPct: null,
      sum7dPct: null,
      ann24h: null,
      ann3d: null,
      ann7d: null,
      fetchedAt: null,
    };
  }
  if (leg.status === 'unsupported') {
    return {
      venue,
      symbol,
      status: 'unsupported',
      reason: leg.error || '该合约暂不支持已结算资金费查询',
      count24h: 0,
      count3d: 0,
      count7d: 0,
      sum24hPct: null,
      sum3dPct: null,
      sum7dPct: null,
      ann24h: null,
      ann3d: null,
      ann7d: null,
      fetchedAt: leg.fetchedAt,
    };
  }
  if (leg.status === 'error' && leg.records.length === 0) {
    return {
      venue,
      symbol,
      status: 'error',
      reason: leg.error || '已结算历史拉取失败',
      count24h: 0,
      count3d: 0,
      count7d: 0,
      sum24hPct: null,
      sum3dPct: null,
      sum7dPct: null,
      ann24h: null,
      ann3d: null,
      ann7d: null,
      fetchedAt: leg.fetchedAt,
    };
  }
  if (leg.records.length === 0) {
    return {
      venue,
      symbol,
      status: leg.backfillComplete === false ? 'pending' : 'partial',
      reason: leg.backfillComplete === false ? '正在回补已结算资金费，请几秒后刷新' : '近 7 天暂无已结算记录',
      count24h: 0,
      count3d: 0,
      count7d: 0,
      sum24hPct: null,
      sum3dPct: null,
      sum7dPct: null,
      ann24h: null,
      ann3d: null,
      ann7d: null,
      fetchedAt: leg.fetchedAt,
    };
  }
  const st: FundingArbSettledLegView['status'] = leg.status === 'ready'
    ? (leg.backfillComplete === false ? 'partial' : 'ready')
    : leg.status === 'error'
      ? 'stale'
      : 'pending';
  return summarizeSettledRecords(
    venue,
    symbol,
    leg.records,
    now,
    st,
    leg.error || (leg.backfillComplete === false ? '已返回近期结算，较早历史回补中' : ''),
    leg.fetchedAt,
    leg.coverage?.from ?? null,
  );
}

export function createFundingArbFeed(options: FundingArbFeedOptions = {}): FundingArbFeed {
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const sampleIntervalMs = Math.max(5_000, options.sampleIntervalMs ?? FUNDING_ARB_SAMPLE_MS);
  const enableFallback = options.enableExternalFallback !== false;

  const store: FundingArbStore = openFundingArbStore({
    dir: options.dir,
    now,
    log,
    asyncHydrate: options.asyncHydrate ?? true,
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
  let writeEpoch = 0;
  let lastRefreshAt = 0;
  let inflightRefresh: Promise<FundingArbRefreshResult> | null = null;
  let lastTestAlertAt = 0;

  // 单腿 legFunding 短期内存缓存（仅在无法经 fundingHistory 缓存配对时使用，5 分钟过期，上限 60 条）
  const singleLegSettledCache = new Map<string, { fetchedAt: number; coverageFrom: number; records: { time: number; rate: number }[] }>();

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
    const snapshot = buildFundingArbSnapshot({
      now: ts,
      monitorRunning,
      monitorQuotes,
      fallbackExternal,
      varDirectory: varDir,
      varScreenerView: varDir ? null : varScreenerFallback,
    });
    latestSnapshot = snapshot;
    return snapshot;
  }

  function persistSnapshotBuckets(snapshot: FundingArbMarketSnapshot): number {
    const samples: LegBucketSample[] = [];
    for (const legs of snapshot.byAsset.values()) {
      // 仅对本轮 >= 2 家有效场所覆盖的标的记录单腿 15m 桶，避免单所孤岛币浪费磁盘与内存
      if (legs.length < 2) continue;
      for (const leg of legs) {
        samples.push({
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

  function evaluateWatchlist(
    snapshot: FundingArbMarketSnapshot,
    optionsEval: { window: FundingArbWindow; execMode: FundingArbExecMode; varTier: FundingArbVarTier; paybackBasis: FundingArbPaybackBasis },
    ts: number,
  ): WatchlistPairEvalView[] {
    const records = store.listWatchlist();
    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) =>
      store.pairStability(assetKey, longVenue, shortVenue, window, ts);

    return records.map(record => {
      const legs = snapshot.byAsset.get(record.assetKey) ?? [];
      const longLeg = legs.find(l => l.venue === record.longVenue);
      const shortLeg = legs.find(l => l.venue === record.shortVenue);
      if (!longLeg || !shortLeg) {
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

      const opportunity = buildOpportunityRow(longLeg, shortLeg, legs.length, {
        ...optionsEval,
        lookupStability,
        watchedId: record.id,
      });

      const status: WatchlistPairEvalView['status'] = opportunity.anyClosed ? 'closed' : 'ok';
      const statusNote = opportunity.anyClosed ? '存在休市腿，暂不触发新机会或异动重武装' : null;
      const betterLeg = status === 'ok'
        ? evaluateBetterLegRecommendation(longLeg, shortLeg, legs, {
            window: optionsEval.window,
            execMode: optionsEval.execMode,
            varTier: optionsEval.varTier,
            lookupStability,
            minLiftAnn: 0.05,
          })
        : null;

      return { record, status, statusNote, opportunity, betterLeg };
    });
  }

  function runAlertEvaluation(snapshot: FundingArbMarketSnapshot): void {
    const config = currentAlertConfig();
    if (!config.enabled) return;
    const ts = snapshot.capturedAt;
    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) =>
      store.pairStability(assetKey, longVenue, shortVenue, window, ts);

    const watchlistRecords = store.listWatchlist();
    const watchlistMap = new Map<string, string>();
    for (const r of watchlistRecords) {
      watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
    }

    const { allPairs } = buildAllCandidatePairs(snapshot, {
      window: config.oppWindow,
      execMode: 'taker',
      varTier: '1k',
      paybackBasis: 'hist',
      lookupStability,
      watchlistMap,
    });
    const watchlistEvals = evaluateWatchlist(
      snapshot,
      { window: config.oppWindow, execMode: 'taker', varTier: '1k', paybackBasis: 'hist' },
      ts,
    );
    const states = store.getAlertStates();
    const { actions, stateUpdates } = evaluateFundingArbAlerts({
      now: ts,
      config,
      snapshot,
      allPairs,
      watchlistEvals,
      states,
      lookupStability,
    });

    for (const update of stateUpdates) {
      store.upsertAlertState(update);
    }

    for (const action of actions) {
      let delivered: 'sent' | 'no_robot' | 'failed' = 'no_robot';
      if (options.alertNotify) {
        try {
          delivered = options.alertNotify(action.text, action.card) ? 'sent' : 'failed';
        } catch {
          delivered = 'failed';
        }
      }
      store.appendAlertHistory(
        {
          at: ts,
          kind: action.kind,
          assetKey: action.assetKey,
          symbol: action.symbol,
          longVenue: action.longVenue,
          shortVenue: action.shortVenue,
          severity: action.severity,
          message: action.message,
          delivered,
        },
        FUNDING_ARB_ALERT_HISTORY_MAX,
      );
    }
  }

  async function sampleOnce(signal?: AbortSignal): Promise<FundingArbMarketSnapshot> {
    const perp = options.perpetual?.() ?? null;
    if (!perp?.running() && enableFallback) {
      fallbackCollector.touch();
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
    const snapshot = captureSyncSnapshot(varScreenerFallback);
    persistSnapshotBuckets(snapshot);
    runAlertEvaluation(snapshot);
    return snapshot;
  }

  async function fetchSingleLegSettled(
    perp: FundingArbPerpetualReader,
    leg: FundingArbVenueLeg,
    ts: number,
    signal?: AbortSignal,
  ): Promise<FundingArbSettledLegView> {
    if (!perp.legFunding) {
      return {
        venue: leg.venue,
        symbol: leg.contractSymbol,
        status: 'error',
        reason: '当前行情源未提供单腿已结算历史接口',
        count24h: 0,
        count3d: 0,
        count7d: 0,
        sum24hPct: null,
        sum3dPct: null,
        sum7dPct: null,
        ann24h: null,
        ann3d: null,
        ann7d: null,
        fetchedAt: null,
      };
    }

    const cacheKey = `${leg.venue}:${leg.contractSymbol}`;
    const cached = singleLegSettledCache.get(cacheKey);
    if (cached && ts - cached.fetchedAt <= SETTLED_SINGLE_LEG_CACHE_MS) {
      const hasRecords = cached.records.length > 0;
      return summarizeSettledRecords(
        leg.venue,
        leg.contractSymbol,
        cached.records,
        ts,
        hasRecords ? 'ready' : 'partial',
        hasRecords ? '' : '近 7 天暂无已结算记录',
        cached.fetchedAt,
        cached.coverageFrom,
      );
    }

    try {
      const combined = anySignal([signal, stopController.signal], SETTLED_FETCH_TIMEOUT_MS);
      const mid = Math.floor(ts - SETTLED_CHUNK_MS);
      const from = Math.floor(ts - 7 * 86_400_000);
      const [older, newer] = await Promise.all([
        perp.legFunding(leg.venue, leg.contractSymbol, { from, to: mid }, combined),
        perp.legFunding(leg.venue, leg.contractSymbol, { from: mid + 1, to: ts }, combined),
      ]);
      const dedup = new Map<number, number>();
      for (const r of [...older, ...newer]) dedup.set(r.time, r.rate);
      const merged = [...dedup.entries()].sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
      singleLegSettledCache.set(cacheKey, { fetchedAt: ts, coverageFrom: from, records: merged });
      if (singleLegSettledCache.size > 60) {
        const oldestKey = singleLegSettledCache.keys().next().value;
        if (oldestKey) singleLegSettledCache.delete(oldestKey);
      }
      return summarizeSettledRecords(
        leg.venue,
        leg.contractSymbol,
        merged,
        ts,
        merged.length > 0 ? 'ready' : 'partial',
        merged.length > 0 ? '' : '近 7 天暂无已结算记录',
        ts,
        from,
      );
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      const msg = error instanceof Error ? error.message.slice(0, 120) : '查询已结算历史失败';
      return {
        venue: leg.venue,
        symbol: leg.contractSymbol,
        status: code === 'UNSUPPORTED' ? 'unsupported' : 'error',
        reason: msg,
        count24h: 0,
        count3d: 0,
        count7d: 0,
        sum24hPct: null,
        sum3dPct: null,
        sum7dPct: null,
        ann24h: null,
        ann3d: null,
        ann7d: null,
        fetchedAt: null,
      };
    }
  }

  async function resolveSettledForPair(
    longLeg: FundingArbVenueLeg,
    shortLeg: FundingArbVenueLeg,
    assetLegs: readonly FundingArbVenueLeg[],
    ts: number,
    signal?: AbortSignal,
  ): Promise<FundingArbSettledSummaryView> {
    const unsupportedView = (leg: FundingArbVenueLeg, reason: string): FundingArbSettledLegView => ({
      venue: leg.venue,
      symbol: leg.contractSymbol,
      status: 'unsupported',
      reason,
      count24h: 0,
      count3d: 0,
      count7d: 0,
      sum24hPct: null,
      sum3dPct: null,
      sum7dPct: null,
      ann24h: null,
      ann3d: null,
      ann7d: null,
      fetchedAt: null,
    });

    const isSupported = (leg: FundingArbVenueLeg) => Boolean(VENUE_META_MAP.get(leg.venue)?.settledSupported);
    const longSup = isSupported(longLeg);
    const shortSup = isSupported(shortLeg);

    const perp = options.perpetual?.() ?? null;
    if (!perp || !perp.running()) {
      const unavail = (leg: FundingArbVenueLeg): FundingArbSettledLegView =>
        !isSupported(leg)
          ? unsupportedView(
              leg,
              leg.venue === 'variational'
                ? 'Variational 未公开已结算资金费历史接口，请参考本平台 15m 录制曲线'
                : 'Kraken 公开历史含当前计提周期，暂不作已结算累计',
            )
          : {
              venue: leg.venue,
              symbol: leg.contractSymbol,
              status: 'error',
              reason: '合约行情监控未运行，开启后可按需核验已结算资金费',
              count24h: 0,
              count3d: 0,
              count7d: 0,
              sum24hPct: null,
              sum3dPct: null,
              sum7dPct: null,
              ann24h: null,
              ann3d: null,
              ann7d: null,
              fetchedAt: null,
            };
      return {
        status: 'unavailable',
        note: '行情监控永续采集未运行，暂无法按需核验交易所已结算资金费。',
        long: unavail(longLeg),
        short: unavail(shortLeg),
        net24hPct: null,
        net3dPct: null,
        net7dPct: null,
        netAnn24h: null,
        netAnn3d: null,
        netAnn7d: null,
      };
    }

    let longView: FundingArbSettledLegView | null = !longSup
      ? unsupportedView(
          longLeg,
          longLeg.venue === 'variational'
            ? 'Variational 未公开已结算资金费历史接口，请参考本平台 15m 录制曲线'
            : 'Kraken 公开历史含当前计提周期，暂不作已结算累计',
        )
      : null;
    let shortView: FundingArbSettledLegView | null = !shortSup
      ? unsupportedView(
          shortLeg,
          shortLeg.venue === 'variational'
            ? 'Variational 未公开已结算资金费历史接口，请参考本平台 15m 录制曲线'
            : 'Kraken 公开历史含当前计提周期，暂不作已结算累计',
        )
      : null;

    // 优先使用 monitor.perpetual.fundingHistory（自带 perpetual-cache.sqlite 持久化与后台回补）
    if (perp.fundingHistory && longSup && shortSup && longLeg.monitorBase && longLeg.monitorBase === shortLeg.monitorBase) {
      try {
        const longKey = `${longLeg.venue}:${longLeg.contractSymbol}`;
        const shortKey = `${shortLeg.venue}:${shortLeg.contractSymbol}`;
        const report = await perp.fundingHistory({
          pairs: [{ base: longLeg.monitorBase, longKey, shortKey }],
        });
        longView = legFromPerpetualReport(longLeg.venue, longLeg.contractSymbol, report.legs[longKey], ts);
        shortView = legFromPerpetualReport(shortLeg.venue, shortLeg.contractSymbol, report.legs[shortKey], ts);
      } catch {
        // 回落单腿按需查询
      }
    }

    // 单侧支持时，若有同 monitorBase 辅助腿则借助 fundingHistory 缓存，否则回落带 5m 缓存的 legFunding
    const resolveOne = async (target: FundingArbVenueLeg): Promise<FundingArbSettledLegView> => {
      if (perp.fundingHistory && target.monitorBase) {
        const helper = assetLegs.find(
          l => l.venue !== target.venue && isSupported(l) && l.monitorBase === target.monitorBase,
        );
        if (helper) {
          try {
            const targetKey = `${target.venue}:${target.contractSymbol}`;
            const helperKey = `${helper.venue}:${helper.contractSymbol}`;
            const report = await perp.fundingHistory({
              pairs: [{ base: target.monitorBase, longKey: targetKey, shortKey: helperKey }],
            });
            return legFromPerpetualReport(target.venue, target.contractSymbol, report.legs[targetKey], ts);
          } catch {
            // 回落 legFunding
          }
        }
      }
      return fetchSingleLegSettled(perp, target, ts, signal);
    };

    const [resolvedLong, resolvedShort] = await Promise.all([
      longView ? Promise.resolve(longView) : resolveOne(longLeg),
      shortView ? Promise.resolve(shortView) : resolveOne(shortLeg),
    ]);

    const bothReady = (resolvedLong.status === 'ready' || resolvedLong.status === 'partial')
      && (resolvedShort.status === 'ready' || resolvedShort.status === 'partial');
    const net24hPct = bothReady && resolvedLong.sum24hPct !== null && resolvedShort.sum24hPct !== null
      ? round6(resolvedShort.sum24hPct - resolvedLong.sum24hPct)
      : null;
    const net3dPct = bothReady && resolvedLong.sum3dPct !== null && resolvedShort.sum3dPct !== null
      ? round6(resolvedShort.sum3dPct - resolvedLong.sum3dPct)
      : null;
    const net7dPct = bothReady && resolvedLong.sum7dPct !== null && resolvedShort.sum7dPct !== null
      ? round6(resolvedShort.sum7dPct - resolvedLong.sum7dPct)
      : null;
    const netAnn24h = bothReady && resolvedLong.ann24h !== null && resolvedShort.ann24h !== null
      ? round6(resolvedShort.ann24h - resolvedLong.ann24h)
      : null;
    const netAnn3d = bothReady && resolvedLong.ann3d !== null && resolvedShort.ann3d !== null
      ? round6(resolvedShort.ann3d - resolvedLong.ann3d)
      : null;
    const netAnn7d = bothReady && resolvedLong.ann7d !== null && resolvedShort.ann7d !== null
      ? round6(resolvedShort.ann7d - resolvedLong.ann7d)
      : null;

    let status: FundingArbSettledSummaryView['status'] = 'ready';
    let note = '已按需获取双腿交易所历史已结算资金费累计，用于交叉核验预测年化。';
    if (resolvedLong.status === 'unsupported' && resolvedShort.status === 'unsupported') {
      status = 'unsupported';
      note = '双腿均无公开已结算资金费历史接口，请以本平台 15m 录制曲线为准。';
    } else if (resolvedLong.status === 'unsupported' || resolvedShort.status === 'unsupported') {
      status = 'partial';
      const unsupVenue = resolvedLong.status === 'unsupported' ? resolvedLong.venue : resolvedShort.venue;
      note = `${VENUE_META_MAP.get(unsupVenue)?.name ?? unsupVenue} 暂无公开已结算接口，仅展示对端场所已结算历史作交叉参考。`;
    } else if (resolvedLong.status === 'pending' || resolvedShort.status === 'pending') {
      status = 'pending';
      note = '交易所已结算历史正在后台回补，约 5–10 秒后自动刷新即可看到完整累计。';
    } else if (resolvedLong.status === 'error' || resolvedShort.status === 'error') {
      status = 'partial';
      note = '部分场所已结算历史拉取异常，已保留可用侧数据。';
    } else if (resolvedLong.status === 'partial' || resolvedShort.status === 'partial') {
      status = 'partial';
      note = '已返回近期已结算资金费，较早窗口仍在回补或该合约上市不足 7 天。';
    }

    return {
      status,
      note,
      long: resolvedLong,
      short: resolvedShort,
      net24hPct,
      net3dPct,
      net7dPct,
      netAnn24h,
      netAnn3d,
      netAnn7d,
    };
  }

  function buildStateView(partialQuery?: Partial<FundingArbStateQuery>, viewOpts?: { touch?: boolean }): FundingArbStateView {
    const query: FundingArbStateQuery = {
      ...DEFAULT_FUNDING_ARB_QUERY,
      ...(partialQuery ?? {}),
    };
    const ts = now();
    if (viewOpts?.touch && !options.perpetual?.()?.running() && enableFallback) {
      fallbackCollector.touch();
    }
    const snapshot = latestSnapshot ?? captureSyncSnapshot();

    const watchlistRecords = store.listWatchlist();
    const watchlistMap = new Map<string, string>();
    for (const r of watchlistRecords) {
      watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
    }

    const lookupStability = (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId, window: FundingArbWindow) =>
      store.pairStability(assetKey, longVenue, shortVenue, window, ts);

    const { allPairs, multiVenueAssets } = buildAllCandidatePairs(snapshot, {
      window: query.window,
      execMode: query.execMode,
      varTier: query.varTier,
      paybackBasis: query.paybackBasis,
      lookupStability,
      watchlistMap,
    });

    const { totalFiltered, totalPages, rows } = filterAndPaginateOpportunities(allPairs, query);
    const watchlist = evaluateWatchlist(
      snapshot,
      { window: query.window, execMode: query.execMode, varTier: query.varTier, paybackBasis: query.paybackBasis },
      ts,
    );

    // 计算 KPI 汇总（全市场维度，不受分页影响）
    let highStabilityPairs = 0;
    let strongGapPairs = 0;
    let bestRow: FundingArbOpportunityRow | null = null;
    for (const pair of allPairs) {
      if (pair.stability?.grade === 'high' && !pair.stability.directionFlipped) highStabilityPairs++;
      if (!pair.anyClosed && pair.netAnn >= 0.30) strongGapPairs++;
      if (!pair.anyClosed && (!bestRow || pair.netAnn > bestRow.netAnn)) bestRow = pair;
    }

    const kpi: FundingArbKpiSummary = {
      multiVenueAssets,
      totalCandidatePairs: allPairs.length,
      highStabilityPairs,
      strongGapPairs,
      bestNetAnn: bestRow ? bestRow.netAnn : null,
      bestPairLabel: bestRow
        ? `${bestRow.symbol}（多 ${VENUE_META_MAP.get(bestRow.longVenue)?.name ?? bestRow.longVenue} / 空 ${VENUE_META_MAP.get(bestRow.shortVenue)?.name ?? bestRow.shortVenue}）`
        : null,
      watchlistCount: watchlist.length,
      watchlistAlertCount: watchlist.filter(w => w.record.alertEnabled).length,
    };

    const historyMeta = store.meta();
    return {
      generatedAt: ts,
      capturedAt: snapshot.capturedAt,
      writeEpoch,
      monitorSource: snapshot.monitorSource,
      varSource: snapshot.varSource,
      venues: snapshot.venues,
      historyMeta,
      kpi,
      query: { ...query, page: Math.max(1, Math.min(totalPages, query.page)) },
      totalFiltered,
      totalPages,
      rows,
      watchlist,
      storageAvailable: store.isAvailable(),
      storageError: store.storageError(),
    };
  }

  return {
    stateView: buildStateView,

    async detailView(rawAssetKey: string, detailOpts: FundingArbDetailOptions = {}): Promise<FundingArbDetailView> {
      const parsed = parseAssetKey(rawAssetKey);
      if (!parsed) throw new ContractError(400, 'invalid_input', '无效的标的标识，应为 crypto:<SYMBOL> 或 equity:<SYMBOL>');

      const hours: FundingArbHours = detailOpts.hours ?? 72;
      const window = windowForHours(hours);
      const execMode: FundingArbExecMode = detailOpts.execMode ?? 'taker';
      const varTier: FundingArbVarTier = detailOpts.varTier ?? '1k';
      const paybackBasis: FundingArbPaybackBasis = detailOpts.paybackBasis ?? 'hist';
      const ts = now();

      if (detailOpts.touch && !options.perpetual?.()?.running() && enableFallback) {
        fallbackCollector.touch();
      }
      const snapshot = latestSnapshot ?? captureSyncSnapshot();
      const assetLegs = snapshot.byAsset.get(parsed.assetKey) ?? [];

      const legs: FundingArbVenueMatrixRow[] = assetLegs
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
          volume24hUsd: leg.volume24hUsd,
          openInterestUsd: leg.openInterestUsd,
          fundingAt: leg.fundingAt,
          bidAskAt: leg.bidAskAt,
          scaled: leg.scaled,
        }))
        .sort((a, b) => a.annualized - b.annualized);

      const watchlistAll = store.listWatchlist();
      const watchlistMatches = watchlistAll.filter(r => r.assetKey === parsed.assetKey);
      const watchlistMap = new Map<string, string>();
      for (const r of watchlistMatches) {
        watchlistMap.set(`${r.assetKey}\0${r.longVenue}\0${r.shortVenue}`, r.id);
      }

      const lookupStability = (ak: string, lv: FundingArbVenueId, sv: FundingArbVenueId, w: FundingArbWindow) =>
        store.pairStability(ak, lv, sv, w, ts);

      // 选定展示对：优先使用传入的 (longVenue, shortVenue)，否则取当前最优净费差对
      let longLeg: FundingArbVenueLeg | undefined;
      let shortLeg: FundingArbVenueLeg | undefined;
      let chosenLongVenue: FundingArbVenueId | null = detailOpts.longVenue ?? null;
      let chosenShortVenue: FundingArbVenueId | null = detailOpts.shortVenue ?? null;

      if (chosenLongVenue && chosenShortVenue && chosenLongVenue !== chosenShortVenue) {
        longLeg = assetLegs.find(l => l.venue === chosenLongVenue);
        shortLeg = assetLegs.find(l => l.venue === chosenShortVenue);
      } else if (assetLegs.length >= 2) {
        const candidates: FundingArbOpportunityRow[] = [];
        for (let i = 0; i < assetLegs.length; i++) {
          for (let j = i + 1; j < assetLegs.length; j++) {
            const a = assetLegs[i]!;
            const b = assetLegs[j]!;
            const l = a.annualized <= b.annualized ? a : b;
            const s = l === a ? b : a;
            candidates.push(buildOpportunityRow(l, s, assetLegs.length, {
              window,
              execMode,
              varTier,
              paybackBasis,
              lookupStability,
              watchedId: watchlistMap.get(`${parsed.assetKey}\0${l.venue}\0${s.venue}`) ?? null,
            }));
          }
        }
        candidates.sort((a, b) => compareOpportunityRows(a, b, 'gapDesc'));
        const top = candidates[0];
        if (top) {
          chosenLongVenue = top.longVenue;
          chosenShortVenue = top.shortVenue;
          longLeg = assetLegs.find(l => l.venue === top.longVenue);
          shortLeg = assetLegs.find(l => l.venue === top.shortVenue);
        }
      }

      const selectedPair = longLeg && shortLeg
        ? buildOpportunityRow(longLeg, shortLeg, assetLegs.length, {
            window,
            execMode,
            varTier,
            paybackBasis,
            lookupStability,
            watchedId: watchlistMap.get(`${parsed.assetKey}\0${longLeg.venue}\0${shortLeg.venue}`) ?? null,
          })
        : null;

      const betterLeg = longLeg && shortLeg
        ? evaluateBetterLegRecommendation(longLeg, shortLeg, assetLegs, {
            window,
            execMode,
            varTier,
            lookupStability,
            minLiftAnn: 0.05,
          })
        : null;

      const histData = chosenLongVenue && chosenShortVenue && chosenLongVenue !== chosenShortVenue
        ? store.pairHistory(parsed.assetKey, chosenLongVenue, chosenShortVenue, hours, ts)
        : { points: [], stability: null };

      const settled = longLeg && shortLeg
        ? await resolveSettledForPair(longLeg, shortLeg, assetLegs, ts, detailOpts.signal)
        : null;

      const meta = store.meta();
      return {
        generatedAt: ts,
        capturedAt: snapshot.capturedAt,
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        hours,
        window,
        execMode,
        varTier,
        paybackBasis,
        legs,
        selectedPair,
        betterLeg,
        history: {
          stepMinutes: meta.stepMinutes,
          persisted: meta.persisted,
          points: histData.points,
          stability: selectedPair?.stability ?? histData.stability,
        },
        settled,
        watchlistMatches,
      };
    },

    async refreshNow(signal?: AbortSignal): Promise<FundingArbRefreshResult> {
      const ts = now();
      const remaining = FUNDING_ARB_REFRESH_COOLDOWN_MS - (ts - lastRefreshAt);
      if (lastRefreshAt > 0 && remaining > 0) {
        const snap = latestSnapshot ?? captureSyncSnapshot();
        let multi = 0;
        for (const legs of snap.byAsset.values()) if (legs.length >= 2) multi++;
        return {
          ok: true,
          refreshed: false,
          cooldownRemainingMs: Math.ceil(remaining),
          capturedAt: snap.capturedAt,
          venuesOnline: snap.venues.filter(v => v.ok).length,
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
            venuesOnline: snap.venues.filter(v => v.ok).length,
            multiVenueAssets: multi,
          };
        } finally {
          inflightRefresh = null;
        }
      })();
      return inflightRefresh;
    },

    saveWatchlist(input: SaveWatchlistPairInput): FundingArbStateView {
      store.saveWatchlist(input, now());
      writeEpoch++;
      return buildStateView();
    },

    deleteWatchlist(id: string): FundingArbStateView {
      const removed = store.deleteWatchlist(id);
      if (!removed) throw new ContractError(404, 'not_found', '待删除的自选对不存在');
      writeEpoch++;
      return buildStateView();
    },

    alertsView(): FundingArbAlertsView {
      const row = store.getAlertConfigRow();
      return {
        storageAvailable: store.isAvailable(),
        storageError: store.storageError(),
        robotAvailable: Boolean(options.alertNotify),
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
        robotAvailable: Boolean(options.alertNotify),
        robotName: options.alertRobotName ?? null,
        revision: store.getAlertConfigRow().revision,
        updatedAt: store.getAlertConfigRow().updatedAt,
        config,
        history: store.listAlertHistory(FUNDING_ARB_ALERT_HISTORY_MAX),
      };
    },

    async testAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
      if (!options.alertSendTest) {
        throw new ContractError(503, 'robot_unavailable', '未配置行情监控飞书机器人，无法发送测试卡片');
      }
      const ts = now();
      if (lastTestAlertAt > 0 && ts - lastTestAlertAt < FUNDING_ARB_ALERT_TEST_COOLDOWN_MS) {
        const waitSec = Math.ceil((FUNDING_ARB_ALERT_TEST_COOLDOWN_MS - (ts - lastTestAlertAt)) / 1000);
        throw new ContractError(429, 'cooldown', `测试卡片冷却中，请 ${waitSec} 秒后再试`);
      }
      lastTestAlertAt = ts;
      const { text, card } = buildFundingArbTestCard(options.alertRobotName ?? null, ts);
      await options.alertSendTest(text, card);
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
          await Promise.race([context.pause(ms), sleepAbortable(ms, combined)]);
        } else {
          await sleepAbortable(ms, combined);
        }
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
        await wait(delay);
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
