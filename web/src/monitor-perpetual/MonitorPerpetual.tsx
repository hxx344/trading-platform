import { Activity, Bell, ChevronDown, RefreshCw } from 'lucide-react';
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
// perpetual.css first: the detail components' own styles load after it, as in the workbench (they are lazy chunks there).
import './perpetual.css';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { ApiError } from '../api.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { clearListFilters, useListFilters } from '../shared/use-list-filters.ts';
import { usePerpetualFeed } from './use-perpetual-feed.ts';
import { usePerpetualFx } from './use-perpetual-fx.ts';
import { usePerpetualMarketMetrics } from './use-perpetual-market-metrics.ts';
import { usePerpetualFundingHistory } from './use-perpetual-funding-history.ts';
import { usePerpetualScannerData } from './use-perpetual-scanner-data.ts';
import { usePerpetualQualitySync, type PerpetualQualityReportState } from './use-perpetual-quality.ts';
import { usePerpetualDepthVerifySync } from './use-perpetual-depth-verify.ts';
import type { PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import { parsePerpetualScreenMeta, type PerpetualScreenMeta } from '../../../src/vendor/perpetual-curated.ts';
import { rankingBasis, staleConversion } from './perpetual-preview.ts';
import { evaluateOpportunityQuality, pairQualityHistory, qualityPairKey } from '../../../src/vendor/perpetual-quality.ts';
import { compileScannerRanges, delistingDue, evaluateScannerRanges, parseScannerRangeInputs, type ScannerRangeId } from './perpetual-scanner-filters.ts';
import type { FundingWindowHours } from '../../../src/vendor/perpetual-funding-history.ts';
import { createScannerDataPairSelector, type ScannerDataRequirements } from '../../../src/vendor/perpetual-scanner-data.ts';
import type { PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import { estimateFundingPayback } from './perpetual-funding-payback.ts';
import { breakEvenLimitHours, filterOpportunities, opportunityFilterCount } from './perpetual-opportunity-filters.ts';
import type { OpportunityFilters } from './perpetual-scanner.ts';
import type { NativeSpreadImportOptions } from '../native-spread/native-spread-form.ts';
import { pendingScannerSortCount, nextScannerSort, scannerSortRequirements, sortScannerRows, type ScannerSort, type ScannerSortColumn } from './perpetual-scanner-sort.ts';
import { normalizeCapitalAssumptions, type CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import { readPerpetualChartSelection, type PerpetualChartSelection } from './perpetual-chart-state.ts';
import { opportunityLink, perpetualChartLink, perpetualWorkspaceLink, withoutMonitorLink, withoutOpportunityLink, type PerpetualWorkspace } from '../monitor/monitor-link.ts';
import { parseRoute } from '../route-parse.ts';
import { classifyPerpetualQuote, createPerpetualQuoteSelector, createPerpetualRankingSelector, defaultPerpetualFilters, normalizedFunding8h, perpetualSpreadKey, type PerpetualFilters, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualQuote, PerpetualSnapshot } from '../../../src/vendor/perpetual-types.ts';
import { defaultScannerPreferences, SCANNER_GROUP_PAGE_SIZE, SCANNER_ROW_BUDGET, scannerPairCategory, scannerQuoteCategory, type ScannerCategoryId, type ScannerColumnId, type ScannerRowGroup } from './perpetual-scanner.ts';
import {
  buildTruthPreset, countActiveTruthGuards, crossExPresetVenues, isCrossExPreset, defaultDisabledFundingStabilityFilter,
  defaultPerpetualTruthPreferences, evaluateCuratedLiquidity, evaluateCuratedPreFilter,
  evaluateFundingStabilityFilter, evaluateRowTruthState, hasCuratedFdvGuard, hasCuratedLiquidityGuard,
  isCuratedPresetActive, mergeTruthIntoFilters, selectDepthVerifyPairs, selectQualityPairs,
  type PerpetualTruthPreferences, type TruthPresetId,
} from './perpetual-truth.ts';
import { usePerpetualRankingOrder } from './use-perpetual-ranking-order.ts';
import { shortlistOpportunities } from './perpetual-shortlist.ts';
import {
  VARIATIONAL_EXCHANGE_ID,
  VARIATIONAL_EXCHANGE_NAME,
  isVariationalRow,
  matchesVarStabilityFilter,
  mergeEffectiveMetrics,
  partitionMetricPairsForBackend,
  synthesizeVariationalSpreads,
  type VarFundingPreferences,
  type VarPairMeta,
} from './perpetual-variational.ts';
import {
  VAR_SCREENER_FUNDING_STATS_PATH,
  VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
  VAR_SCREENER_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
  parseVarFundingStats,
  parseVarScreener,
  varFundingStatsRetention,
  varScreenerRetention,
  type VarScreenerFundingStatsView,
  type VarScreenerView,
} from '../var-screener/var-screener.ts';
import {
  emptyExchanges, emptyQuotes, emptyRanking, emptySpreads, emptyVarMeta, emptyVarMetrics,
  fundingDifference, fundingRankColumns, QuoteDetails, rankColumns, stamp, type DetailTab,
} from './PerpetualShared.tsx';
import { usePerpetualPreferences } from './use-perpetual-preferences.ts';
import { QuotePreview } from './PerpetualQuotePreview.tsx';
import { PerpetualToolbar } from './PerpetualToolbar.tsx';
import { PerpetualShortlist } from './PerpetualShortlist.tsx';
import { PerpetualStatusNotices } from './PerpetualStatusNotices.tsx';
import { PerpetualScannerTable } from './PerpetualScannerTable.tsx';
import { CachedRanking, criteriaId, useCachedRanking } from './PerpetualCachedRanking.tsx';
import { PerpetualAdvancedFilters, PerpetualMethodology } from './PerpetualAdvancedTools.tsx';

const PerpetualHealth = lazy(() => import('./PerpetualHealth.tsx'));
const PerpetualAlerts = lazy(() => import('./PerpetualAlerts.tsx'));
const QualityEvidence = lazy(() => import('./PerpetualQuality.tsx').then(m => ({ default: m.QualityEvidence })));
const PerpetualFeeSettings = lazy(() => import('./PerpetualFeeSettings.tsx'));
const PerpetualExecution = lazy(() => import('./PerpetualExecution.tsx').then(m => ({ default: m.PerpetualExecution })));
const PerpetualExit = lazy(() => import('./PerpetualExit.tsx'));
const PerpetualManualPairs = lazy(() => import('./PerpetualManualPairs.tsx'));
const PerpetualPreferencesTransfer = lazy(() => import('./PerpetualPreferencesTransfer.tsx'));
const PerpetualChart = lazy(() => import('./PerpetualChart.tsx'));
const PerpetualHolding = lazy(() => import('./PerpetualHolding.tsx'));
const PerpetualTrend = lazy(() => import('./PerpetualTrend.tsx'));
const PerpetualPaper = lazy(() => import('./PerpetualPaper.tsx'));
const FundingRanking = lazy(() => import('../monitor/FundingRanking.tsx'));
const PerpetualVarDetail = lazy(() => import('./PerpetualVarDetail.tsx'));
const PerpetualVarQuoteBanner = lazy(() => import('./PerpetualVarDetail.tsx').then(m => ({ default: m.PerpetualVarQuoteBanner })));

// 链接对应的筛选只在本次查看生效。用户修改哪一项，就只释放那一项。
type OpportunityOverrides = {
  longExchange?: string;
  shortExchange?: string;
  view?: 'rank';
  search?: string;
  favoritesOnly?: false;
  spreadMin?: '0' | '';
  spreadMax?: '';
};
function opportunityOverrides(params: URLSearchParams): OpportunityOverrides {
  const { symbol, ...pair } = opportunityLink(params);
  return symbol ? { ...pair, view: 'rank', search: symbol, favoritesOnly: false, spreadMin: '0', spreadMax: '' } : pair;
}

// Ported from modules/monitor/app/perpetual-panel.tsx at workbench 7745181.

export function PerpetualPanel({ onExpired, cacheRevision, nativeSpreadAvailable = false, crossExAvailable = false, varScreenerAvailable = false }: {
  onExpired: () => void;
  cacheRevision?: number | null;
  nativeSpreadAvailable?: boolean;
  crossExAvailable?: boolean;
  varScreenerAvailable?: boolean;
}) {
  const [workspace, setWorkspace] = useState<PerpetualWorkspace | "chart">("opportunities");
  const [chartSelection, setChartSelection] = useState<PerpetualChartSelection | null>(null);
  const [chartLinkError, setChartLinkError] = useState("");
  const [{ days: chartDays }, saveChartDays] = useListFilters('perpetual.chart', { days: [null, 3, 7, 30] });
  const opportunitiesActive = workspace === "opportunities";
  const marketActive = opportunitiesActive || workspace === "chart";
  const [inspection, setInspection] = useState<{
    key: string;
    previewOnly: boolean;
    base: string;
    snapshot: PerpetualSnapshot;
    ranking: PerpetualSpread[];
    equityReviews: string[];
    anomalyReviews: string[];
    page: number;
    varMetaByKey?: Map<string, VarPairMeta>;
    varMetrics?: Record<string, PerpetualMarketMetricsLeg>;
    varRestAt?: number | null;
    varStaleAfterMs?: number;
  } | null>(null);
  const [page, setPage] = useState(1);
  const paused = opportunitiesActive && inspection !== null;
  const { data: liveData, connection, error, now, readNow, refresh } = usePerpetualFeed(onExpired, !marketActive || paused);
  const data = paused ? inspection.snapshot : liveData;
  const resetInspection = useCallback(() => setInspection(null), []);
  const resetPage = useCallback(() => setPage(1), []);
  const {
    varPrefs, setVarPrefs,
    filters: savedFilters, setFilters,
    scanner: savedScanner, setScanner,
    scannerSort, setScannerSort,
    capitalAssumptions, setCapitalAssumptions,
    principal, setPrincipal,
    rangeInputs: savedRanges, setRangeInputs,
    qualityBudget, setQualityBudget,
    truthPrefs, setTruthPrefs,
  } = usePerpetualPreferences(resetInspection, resetPage);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [{ view: savedView, filtersOpen }, changeDisplay] = useListFilters('perpetual', { view: ['rank', 'quotes'], filtersOpen: false });
  const [overrides, setOverrides] = useState(() => opportunityOverrides(new URL(location.href).searchParams));
  const opportunity = useMemo(() => ({
    ...savedScanner.opportunity,
    longExchange: overrides.longExchange ?? savedScanner.opportunity.longExchange,
    shortExchange: overrides.shortExchange ?? savedScanner.opportunity.shortExchange,
  }), [savedScanner.opportunity, overrides.longExchange, overrides.shortExchange]);
  const scanner = useMemo(() => ({ ...savedScanner, opportunity }), [savedScanner, opportunity]);
  const opportunityCount = opportunityFilterCount(scanner.opportunity);
  const invalidDays = breakEvenLimitHours(scanner.opportunity) === undefined;
  const view = overrides.view ?? savedView;
  const filters = useMemo(() => ({
    ...savedFilters,
    search: overrides.search ?? savedFilters.search,
    favoritesOnly: overrides.favoritesOnly ?? savedFilters.favoritesOnly,
    minSpreadPercent: overrides.spreadMin !== undefined ? 0 : savedFilters.minSpreadPercent,
  }), [savedFilters, overrides]);
  const rangeInputs = useMemo(() => {
    const { spreadMin, spreadMax } = overrides;
    if (spreadMin === undefined && spreadMax === undefined) return savedRanges;
    return { ...savedRanges, spread: {
      min: spreadMin ?? savedRanges.spread.min,
      max: spreadMax ?? savedRanges.spread.max,
    } };
  }, [savedRanges, overrides]);
  const netSort = filters.sortBy === "net";
  const fundingSort = filters.sortBy === "funding";
  const varModeActive = opportunitiesActive && view === "rank" && fundingSort && varScreenerAvailable && varPrefs.includeVariational;
  const stabilityFilterActive = opportunitiesActive && view === "rank" && fundingSort && truthPrefs.fundingStability.enabled;
  const effectiveScannerSort = useMemo<ScannerSort | null>(() => {
    if (scannerSort) {
      if (scannerSort.column === "fundingStability" && !varModeActive) return null;
      return scannerSort;
    }
    return stabilityFilterActive ? { column: "fundingStability30d", direction: "desc" } : null;
  }, [scannerSort, varModeActive, stabilityFilterActive]);
  const activeSort = useMemo<ScannerSort>(() => effectiveScannerSort ?? { column: fundingSort ? "fundingSpread" : "spread", direction: "desc" }, [effectiveScannerSort, fundingSort]);
  const sortRequirements = useMemo(() => scannerSortRequirements(effectiveScannerSort), [effectiveScannerSort]);
  const ranges = useMemo(() => compileScannerRanges(rangeInputs), [rangeInputs]);
  const quoteRanges = useMemo(() => compileScannerRanges(parseScannerRangeInputs({ spread: rangeInputs.spread, fundingSpread: rangeInputs.fundingSpread, annualized: rangeInputs.annualized })), [rangeInputs.spread, rangeInputs.fundingSpread, rangeInputs.annualized]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsVisited, setToolsVisited] = useState(false);
  const visibleColumns = useMemo(() => (fundingSort ? fundingRankColumns : rankColumns).filter(column => column.id === "tradeEntry" || scanner.columns.includes(column.id)), [fundingSort, scanner.columns]);
  const categorySet = useMemo(() => new Set(scanner.categories), [scanner.categories]);
  const [healthOpen, setHealthOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [alertsVisited, setAlertsVisited] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>("execution");
  const [alertPair, setAlertPair] = useState<PerpetualSpread | null>(null);
  const expanded = paused ? inspection.key : null;
  const expandedBase = paused ? inspection.base : null;
  const varFeedActive = varModeActive && !paused;
  const varScreenerLive = useLiveResource<VarScreenerView>(VAR_SCREENER_PATH, {
    intervalMs: 20_000,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarScreener,
    retain: varScreenerRetention,
    enabled: varFeedActive,
    onExpired,
  });
  const varStatsPath = `${VAR_SCREENER_FUNDING_STATS_PATH}?window=${varPrefs.stabilityWindow}`;
  const varStatsNeeded = varFeedActive && (
    varScreenerLive.data !== null
    || varPrefs.stabilityFilter !== 'all'
    || effectiveScannerSort?.column === 'fundingStability'
  );
  const varStatsLive = useLiveResource<VarScreenerFundingStatsView>(varStatsPath, {
    intervalMs: VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarFundingStats,
    retain: varFundingStatsRetention,
    enabled: varStatsNeeded,
    onExpired,
  });
  const varStatsUnsupported = varStatsLive.error instanceof ApiError && varStatsLive.error.status === 501;
  const varStatsData = varStatsUnsupported ? null : varStatsLive.data;
  const activeVarStatsWindow = varStatsData && varStatsData.window === varPrefs.stabilityWindow ? varStatsData.window : null;
  const screenMetaLive = useLiveResource<PerpetualScreenMeta>('/api/monitor/perpetual/screen-meta', {
    intervalMs: 30_000,
    timeoutMs: 8_000,
    parse: parsePerpetualScreenMeta,
    enabled: opportunitiesActive && view === "rank" && !paused,
    onExpired,
  });
  const screenMeta = screenMetaLive.data;
  const curatedActive = isCuratedPresetActive(truthPrefs, fundingSort);
  const curatedFdvActive = hasCuratedFdvGuard(truthPrefs);
  const curatedLiquidityActive = hasCuratedLiquidityGuard(truthPrefs);
  useEffect(() => {
    if (paused && inspection.varMetaByKey?.has(inspection.key) && !varModeActive) {
      setInspection(null);
    }
  }, [paused, inspection, varModeActive]);
  const activeSearchRef = useRef(location.search);
  useEffect(() => {
    activeSearchRef.current = location.search;
    const restore = () => {
      const params = new URL(window.location.href).searchParams;
      const selection = opportunityOverrides(params);
      const view = params.get('perpView');
      if (parseRoute(location.hash).page !== 'perpetual') {
        // 站内导航只改 hash，清掉新页面继承的临时条件。后退仍能回到原链接。
        if (view === 'new-chart' || (location.search === activeSearchRef.current && (view === 'chart' || view === 'positions' || view === 'funding-ranking'))) {
          history.replaceState(history.state, '', withoutMonitorLink(location.href));
        } else if (location.search === activeSearchRef.current && (selection.search || selection.longExchange || selection.shortExchange)) {
          history.replaceState(history.state, '', withoutOpportunityLink(location.href));
        }
        return;
      }
      activeSearchRef.current = location.search;
      setOverrides(selection);
      const chart = readPerpetualChartSelection(params);
      if (view === 'chart' || view === 'new-chart') {
        setChartSelection(chart); setChartLinkError(chart || view === 'new-chart' ? '' : '图表链接中的合约或时间范围无效，请从套利组合重新选择。');
        setInspection(null); setWorkspace('chart');
        return;
      }
      setWorkspace(view === 'positions' || view === 'funding-ranking' ? view : 'opportunities');
      setChartLinkError('');
      setInspection(null);
      setPage(1);
    };
    restore();
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  const search = useDeferredValue(filters.search);
  const quotes = data?.quotes ?? emptyQuotes;
  const exchanges = data?.exchanges ?? emptyExchanges;
  const expired = Boolean(data && now - data.generatedAt > data.staleAfterMs);
  const venues = useMemo(() => new Map(exchanges.map(exchange => [exchange.id, exchange])), [exchanges]);
  const selected = useMemo(() => filters.exchanges === null ? null : new Set(filters.exchanges), [filters.exchanges]);
  const favorites = useMemo(() => new Set(filters.favorites), [filters.favorites]);
  const favoritePairs = useMemo(() => new Set(filters.favoritePairs ?? []), [filters.favoritePairs]);
  const needsTopBookFx = view === "rank" && Boolean(truthPrefs.minTopBookUsd && truthPrefs.minTopBookUsd > 0);
  const { data: fx, error: fxError } = usePerpetualFx(!!data && opportunitiesActive && (filters.crossCurrency || needsTopBookFx || (view === "rank" && curatedLiquidityActive) || (view === "rank" && ranges.valid && (ranges.needsFx || sortRequirements.needsFx))) && !paused, onExpired, data?.streamId);
  const selectRanking = useMemo(() => createPerpetualRankingSelector(), []);
  const selectQuotes = useMemo(() => createPerpetualQuoteSelector(), []);
  const selectScannerPairs = useMemo(() => createScannerDataPairSelector(), []);
  const rankingFilters = useMemo(() => mergeTruthIntoFilters({ ...filters, search, applyNumericThresholds: false }, truthPrefs), [filters, search, truthPrefs]);
  const varSynthesis = useMemo(() => {
    if (paused || !varModeActive || !data || !now) {
      return { rows: emptySpreads, metaByKey: emptyVarMeta, varMetrics: {}, stale: false, matchedSymbols: 0 };
    }
    return synthesizeVariationalSpreads(data, varScreenerLive.data, varStatsData, rankingFilters, now, qualityBudget);
  }, [paused, varModeActive, data, varScreenerLive.data, varStatsData, rankingFilters, now, qualityBudget]);
  const activeVarMetaByKey = paused ? (inspection.varMetaByKey ?? emptyVarMeta) : varSynthesis.metaByKey;
  const activeVarMetrics = paused ? (inspection.varMetrics ?? emptyVarMetrics) : varSynthesis.varMetrics;
  const activeVarRestAt = paused ? (inspection.varRestAt ?? null) : (varScreenerLive.data?.rest.at ?? null);
  const activeVarStaleAfterMs = paused ? (inspection.varStaleAfterMs ?? 120_000) : (varScreenerLive.data?.rest.staleAfterMs ?? 120_000);
  const allVenues = useMemo(() => {
    if (!varModeActive && !activeVarMetaByKey.size) return venues;
    const map = new Map(venues);
    const varLive = Boolean(varScreenerLive.data && !varSynthesis.stale);
    map.set(VARIATIONAL_EXCHANGE_ID, {
      id: VARIATIONAL_EXCHANGE_ID,
      name: VARIATIONAL_EXCHANGE_NAME,
      kind: "dex",
      status: varLive ? "live" : "stale",
      marketCount: varScreenerLive.data?.items.length ?? 0,
      quoteCount: varSynthesis.matchedSymbols,
      lastMessageAt: activeVarRestAt,
      error: varScreenerLive.error?.message ?? varScreenerLive.data?.rest.error ?? null,
    });
    return map;
  }, [venues, varModeActive, activeVarMetaByKey, varScreenerLive.data, varScreenerLive.error, varSynthesis.stale, varSynthesis.matchedSymbols, activeVarRestAt]);
  const { ranking: fullRanking, equityReviews, anomalyReviews } = useMemo(() => {
    if (paused) return inspection;
    if (!opportunitiesActive || view !== "rank" || !data || !now) return emptyRanking;
    const baseRanking = varModeActive && varPrefs.onlyVariational
      ? emptySpreads
      : selectRanking(data, rankingFilters, now, qualityBudget, fx);
    const equityReviews = varModeActive && varPrefs.onlyVariational ? [] : selectRanking.equityReviews();
    const anomalyReviews = varModeActive && varPrefs.onlyVariational ? [] : selectRanking.anomalyReviews();
    if (!varModeActive || varSynthesis.rows.length === 0) {
      return { ranking: baseRanking, equityReviews, anomalyReviews };
    }
    const merged = [...baseRanking, ...varSynthesis.rows];
    merged.sort((a, b) => {
      const av = typeof a.fundingSpread8h === "number" && Number.isFinite(a.fundingSpread8h) ? a.fundingSpread8h : -Infinity;
      const bv = typeof b.fundingSpread8h === "number" && Number.isFinite(b.fundingSpread8h) ? b.fundingSpread8h : -Infinity;
      if (av !== bv) return bv - av;
      const ak = perpetualSpreadKey(a), bk = perpetualSpreadKey(b);
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    return { ranking: merged, equityReviews, anomalyReviews };
  }, [paused, inspection, opportunitiesActive, view, data, rankingFilters, now, selectRanking, qualityBudget, fx, varModeActive, varPrefs.onlyVariational, varSynthesis.rows]);
  const categoryRanking = useMemo(() => fullRanking.filter(row => {
    if (!categorySet.has(scannerPairCategory(row))) return false;
    if (varModeActive && varPrefs.stabilityFilter !== 'all') {
      const meta = activeVarMetaByKey.get(perpetualSpreadKey(row));
      if (!matchesVarStabilityFilter(meta, varPrefs.stabilityFilter)) return false;
    }
    return true;
  }), [fullRanking, categorySet, varModeActive, varPrefs.stabilityFilter, activeVarMetaByKey]);
  const nativeImportOptions = useMemo<NativeSpreadImportOptions>(() => ({
    connected: nativeSpreadAvailable, now, staleAfterMs: data?.staleAfterMs ?? 30_000,
    priceMode: filters.priceMode, opportunityKind: fundingSort ? "funding" : "spread",
  }), [nativeSpreadAvailable, now, data?.staleAfterMs, filters.priceMode, fundingSort]);
  const opportunityRanking = useMemo(() => paused ? categoryRanking : filterOpportunities(categoryRanking, scanner.opportunity, {
    options: nativeImportOptions, crossExAvailable, capital: capitalAssumptions, budget: qualityBudget, fx,
    varMetaByKey: activeVarMetaByKey, varRestAt: activeVarRestAt, varStaleAfterMs: activeVarStaleAfterMs,
  }), [paused, categoryRanking, scanner.opportunity, nativeImportOptions, crossExAvailable, capitalAssumptions, qualityBudget, fx,
    activeVarMetaByKey, activeVarRestAt, activeVarStaleAfterMs]);
  // Stage 1: apply High-FDV / Top-N and already-known low-liquidity rejection
  // before quote ranges and scanner-data batching so tail pairs never saturate wire batches.
  const curatedPreSelection = useMemo(() => {
    if (paused || (!curatedFdvActive && !curatedLiquidityActive)) {
      return { matching: opportunityRanking, pending: 0, needsMetricsFetch: false };
    }
    const matching: PerpetualSpread[] = [];
    let pending = 0;
    let needsMetricsFetch = false;
    for (const row of opportunityRanking) {
      const res = evaluateCuratedPreFilter(row, truthPrefs, screenMeta, activeVarMetrics, now);
      if (res.state === "match") {
        matching.push(row);
        if (res.needsMetricsFetch) needsMetricsFetch = true;
      } else if (res.state === "pending") {
        pending++;
      }
    }
    return { matching, pending, needsMetricsFetch };
  }, [paused, curatedFdvActive, curatedLiquidityActive, opportunityRanking, truthPrefs, screenMeta, activeVarMetrics, now]);
  // Apply inexpensive quote conditions first; the data queue always sees all
  // remaining candidates, before metric/history filtering and pagination.
  const quoteRangeSelection = useMemo(() => {
    if (paused) return { matching: curatedPreSelection.matching, missing: 0 };
    const prefilterPositive8h = stabilityFilterActive && truthPrefs.fundingStability.requirePositiveCurrent8h;
    const matching: PerpetualSpread[] = [];
    let missing = 0;
    for (const row of curatedPreSelection.matching) {
      const state = evaluateScannerRanges(row, quoteRanges, { now });
      if (state === "missing") { missing++; continue; }
      if (state !== "match") continue;
      if (prefilterPositive8h && !isVariationalRow(row)) {
        const long8h = normalizedFunding8h(row.long, now), short8h = normalizedFunding8h(row.short, now);
        if (long8h === null || short8h === null || short8h - long8h <= 0) continue;
      }
      matching.push(row);
    }
    return { matching, missing };
  }, [paused, curatedPreSelection.matching, quoteRanges, now, stabilityFilterActive, truthPrefs.fundingStability.requirePositiveCurrent8h]);
  const candidateRanking = quoteRangeSelection.matching;
  const needsStabilityData = stabilityFilterActive || effectiveScannerSort?.column === "fundingStability30d";
  const stabilityHours = useMemo<FundingWindowHours[]>(() => {
    if (!needsStabilityData) return [];
    const hours: FundingWindowHours[] = [720];
    if (effectiveScannerSort?.column === "fundingStability30d"
      || truthPrefs.fundingStability.minPositiveRatio7d !== null
      || truthPrefs.fundingStability.requirePositiveNet7d
      || scanner.columns.includes("fundingStability30d")) {
      hours.push(168);
    }
    if (scanner.columns.includes("fundingStability30d")) hours.push(72);
    // The common stability view already reads both legs. Include the visible
    // 24h total so returning to the table needs no raw settlement records.
    if (scanner.columns.includes("history24h")) hours.push(24);
    return hours;
  }, [needsStabilityData, effectiveScannerSort?.column, truthPrefs.fundingStability.minPositiveRatio7d, truthPrefs.fundingStability.requirePositiveNet7d, scanner.columns]);
  const scannerRequirements = useMemo<ScannerDataRequirements>(() => {
    const historyHours = [...new Set([...ranges.historyHours, ...sortRequirements.historyHours, ...stabilityHours])].sort((a, b) => a - b);
    const stability = Boolean(needsStabilityData || sortRequirements.stability);
    return {
      metrics: ranges.needsMetrics || sortRequirements.metrics || curatedPreSelection.needsMetricsFetch,
      historyHours,
      ...(stability ? { stability: true } : {}),
    };
  }, [ranges, sortRequirements, stabilityHours, needsStabilityData, curatedPreSelection.needsMetricsFetch]);
  const needsScannerData = scannerRequirements.metrics || scannerRequirements.historyHours.length > 0;
  const scannerCandidates = useMemo(() => ranges.valid && needsScannerData ? candidateRanking.filter(row => !delistingDue(row.long, now) && !delistingDue(row.short, now)) : emptySpreads, [candidateRanking, ranges.valid, needsScannerData, now]);
  const quoteByKey = useMemo(() => {
    const map = new Map<string, PerpetualQuote>();
    for (const q of quotes) map.set(`${q.exchange}:${q.symbol}`, q);
    return map;
  }, [quotes]);
  const scannerPartition = useMemo(() => {
    // Ordinary ranking rows already carry the current catalog legs. Only synthetic
    // pairs and frozen inspections need to be resolved against the live directory.
    if (!paused && !varModeActive) return { backendPairs: null, unsupportedExtKeys: new Set<string>() };
    const rawPairs = scannerCandidates.map(row => ({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}` }));
    return partitionMetricPairsForBackend(scannerCandidates, rawPairs, data, { now, includeVarHelpers: scannerRequirements.metrics });
  }, [scannerCandidates, data, now, scannerRequirements.metrics, paused, varModeActive]);
  const scannerPairs = useMemo(() => {
    if (!scannerPartition.backendPairs) return selectScannerPairs(scannerCandidates);
    const hydrated: PerpetualSpread[] = [];
    for (const pair of scannerPartition.backendPairs) {
      const longQuote = quoteByKey.get(pair.longKey);
      const shortQuote = quoteByKey.get(pair.shortKey);
      if (longQuote && shortQuote) {
        hydrated.push({ base: pair.base, long: longQuote, short: shortQuote } as PerpetualSpread);
      }
    }
    return selectScannerPairs(hydrated);
  }, [selectScannerPairs, scannerPartition.backendPairs, scannerCandidates, quoteByKey]);
  const { report: scannerData, loading: scannerLoading, error: scannerError } = usePerpetualScannerData(scannerPairs, scannerRequirements, opportunitiesActive && view === "rank" && ranges.valid && needsScannerData && scannerPairs.length > 0 && !paused, onExpired, data?.streamId, readNow, truthPrefs.fundingStability);
  const effectiveScannerMetrics = useMemo(
    () => varModeActive || activeVarMetaByKey.size
      ? mergeEffectiveMetrics(scannerData?.metrics, activeVarMetrics, scannerPartition.unsupportedExtKeys)
      : scannerData?.metrics,
    [varModeActive, activeVarMetaByKey.size, scannerData?.metrics, activeVarMetrics, scannerPartition.unsupportedExtKeys],
  );
  const rangeSelection = useMemo(() => {
    const matching: PerpetualSpread[] = [];
    let pending = 0, missing = quoteRangeSelection.missing;
    for (const row of candidateRanking) {
      let state = paused ? "match" : evaluateScannerRanges(row, ranges, { metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now });
      if (state === "pending" && (delistingDue(row.long, now) || delistingDue(row.short, now))) state = "missing";
      if (state === "match") matching.push(row);
      else if (state === "pending") pending++;
      else if (state === "missing") missing++;
    }
    return { matching, pending, missing };
  }, [candidateRanking, quoteRangeSelection.missing, paused, ranges, effectiveScannerMetrics, scannerData, fx, now]);
  const curatedLiquiditySelection = useMemo(() => {
    if (paused || !curatedLiquidityActive) {
      return { matching: rangeSelection.matching, pending: 0, missing: 0, oiFallbackKeys: new Set<string>() };
    }
    const matching: PerpetualSpread[] = [];
    const oiFallbackKeys = new Set<string>();
    let pending = 0, missing = 0;
    for (const row of rangeSelection.matching) {
      if (delistingDue(row.long, now) || delistingDue(row.short, now)) { missing++; continue; }
      const res = evaluateCuratedLiquidity(row, truthPrefs, { screenMeta, metrics: effectiveScannerMetrics, fx, now });
      if (res.state === "match") {
        matching.push(row);
        if (res.oiFallback) oiFallbackKeys.add(perpetualSpreadKey(row));
      } else if (res.state === "pending") pending++;
      else if (res.state === "missing") missing++;
    }
    return { matching, pending, missing, oiFallbackKeys };
  }, [paused, curatedLiquidityActive, rangeSelection.matching, truthPrefs, screenMeta, effectiveScannerMetrics, fx, now]);
  const curatedPending = curatedPreSelection.pending + curatedLiquiditySelection.pending;
  const curatedMissing = curatedLiquiditySelection.missing;
  const stabilitySelection = useMemo(() => {
    if (paused || !stabilityFilterActive) return { matching: curatedLiquiditySelection.matching, pending: 0, missing: 0 };
    const matching: PerpetualSpread[] = [];
    let pending = 0, missing = 0;
    const varStatsLoaded = Boolean(activeVarStatsWindow) || varStatsUnsupported || Boolean(varStatsLive.error);
    for (const row of curatedLiquiditySelection.matching) {
      if (delistingDue(row.long, now) || delistingDue(row.short, now)) { missing++; continue; }
      const varMeta = activeVarMetaByKey.get(perpetualSpreadKey(row));
      const state = evaluateFundingStabilityFilter(row, truthPrefs.fundingStability, scannerData, now, { varMeta, varStatsLoaded, varStatsWindow: activeVarStatsWindow });
      if (state === "match") matching.push(row);
      else if (state === "pending") pending++;
      else if (state === "missing") missing++;
    }
    return { matching, pending, missing };
  }, [paused, stabilityFilterActive, curatedLiquiditySelection.matching, truthPrefs.fundingStability, scannerData, now, activeVarMetaByKey, activeVarStatsWindow, varStatsUnsupported, varStatsLive.error]);
  const truthPostFilterActive = (truthPrefs.minPersistenceSec !== null && truthPrefs.minPersistenceSec > 0) || truthPrefs.onlyDepthVerified;
  const sortUsesAsyncTruth = (!fundingSort && effectiveScannerSort?.column === "depth") || effectiveScannerSort?.column === "quality";
  const preliminaryRanking = useMemo(() => paused || !effectiveScannerSort || sortUsesAsyncTruth ? stabilitySelection.matching : sortScannerRows(stabilitySelection.matching, effectiveScannerSort, {
    metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now, net: netSort, fundingMode: fundingSort, budget: qualityBudget,
    priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs ?? 30_000, capital: capitalAssumptions,
    varMetaByKey: activeVarMetaByKey, varStatsWindow: activeVarStatsWindow, screenMeta,
  }), [paused, effectiveScannerSort, sortUsesAsyncTruth, stabilitySelection.matching, qualityBudget, effectiveScannerMetrics, scannerData, fx, now, netSort, fundingSort, filters.priceMode, data?.staleAfterMs, capitalAssumptions, activeVarMetaByKey, activeVarStatsWindow, screenMeta]);
  const [qualityReport, setQualityReport] = useState<PerpetualQualityReportState>(null);
  const [depthReportRaw, setDepthReportRaw] = useState<PerpetualDepthVerifyReport | null>(null);
  const depthReport = depthReportRaw && depthReportRaw.notional === Math.round(truthPrefs.targetNotional) ? depthReportRaw : null;
  const truthSelection = useMemo(() => {
    if (paused || !truthPostFilterActive) return { matching: preliminaryRanking, pending: 0 };
    const matching: PerpetualSpread[] = [];
    let pending = 0;
    for (const row of preliminaryRanking) {
      const state = evaluateRowTruthState(row, { truth: truthPrefs, fundingMode: fundingSort, qualityReport, depthReport, now });
      if (state === "match") matching.push(row);
      else if (state === "pending") pending++;
    }
    return { matching, pending };
  }, [paused, truthPostFilterActive, preliminaryRanking, truthPrefs, fundingSort, qualityReport, depthReport, now]);
  const sortQualities = useMemo(() => {
    if (paused || effectiveScannerSort?.column !== "quality") return undefined;
    return new Map(truthSelection.matching.flatMap(row => isVariationalRow(row) ? [] : [[qualityPairKey(row), evaluateOpportunityQuality(row, qualityReport, now, qualityBudget, filters.priceMode)] as const]));
  }, [paused, effectiveScannerSort?.column, truthSelection.matching, qualityReport, now, qualityBudget, filters.priceMode]);
  // Frozen rows keep their order while details are open; sorting always covers
  // the full matching set before the page is selected.
  const liveRanking = useMemo(() => {
    if (paused) return rangeSelection.matching;
    if (!effectiveScannerSort) return truthSelection.matching;
    if (!sortUsesAsyncTruth) return truthSelection.matching;
    return sortScannerRows(truthSelection.matching, effectiveScannerSort, {
      metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now, net: netSort, fundingMode: fundingSort,
      priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs ?? 30_000, capital: capitalAssumptions,
      varMetaByKey: activeVarMetaByKey, varStatsWindow: activeVarStatsWindow, depthReport, qualities: sortQualities, screenMeta,
    });
  }, [paused, rangeSelection.matching, effectiveScannerSort, sortUsesAsyncTruth, truthSelection.matching, effectiveScannerMetrics, scannerData, fx, now, netSort, fundingSort, filters.priceMode, data?.staleAfterMs, capitalAssumptions, activeVarMetaByKey, activeVarStatsWindow, depthReport, sortQualities, screenMeta]);
  const liveResults = opportunitiesActive && view === "rank" && !expired
    && !error && connection !== "error" && (data?.status === "live" || data?.status === "partial")
    && ranges.valid && !invalidDays && search === filters.search;
  // Starring a row outside the favorites view should not move it.
  const orderFilters = useMemo(() => JSON.stringify(rankingFilters.favoritesOnly ? rankingFilters
    : { ...rankingFilters, favorites: undefined, favoritePairs: undefined }), [rankingFilters]);
  const readingScope = useMemo(() => liveResults ? {} : null, [liveResults, data?.streamId, ranges, orderFilters,
    activeSort, scanner.groupByBase, scanner.categories, qualityBudget, truthPrefs, capitalAssumptions, varModeActive, varPrefs,
    scanner.opportunity, nativeSpreadAvailable, crossExAvailable]);
  const selectCards = useCallback((displayed?: ReadonlyMap<string, string>) => shortlistOpportunities(
    !paused && readingScope && filters.priceMode === "book" ? truthSelection.matching : emptySpreads,
    fundingSort, qualityBudget, now, data?.staleAfterMs ?? 30_000, {
      displayed, depthReport,
      scannerHistory: scannerRequirements.stability ? scannerData?.history : undefined,
      fundingStabilityFilter: stabilityFilterActive ? truthPrefs.fundingStability : null,
    }), [paused, readingScope, filters.priceMode, truthSelection.matching, fundingSort, qualityBudget, now, data?.staleAfterMs,
    depthReport, scannerRequirements.stability, scannerData?.history, stabilityFilterActive, truthPrefs.fundingStability]);
  const order = usePerpetualRankingOrder(liveRanking, view === "rank" && scanner.groupByBase, page, readingScope, paused, selectCards);
  const { ranking, groups, shortlist } = order;
  const sortPending = useMemo(() => paused || !effectiveScannerSort ? 0 : pendingScannerSortCount(ranking, effectiveScannerSort, {
    metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now,
  }), [paused, effectiveScannerSort, ranking, effectiveScannerMetrics, scannerData, fx, now]);
  if (paused && !ranking.some(row => perpetualSpreadKey(row) === inspection.key)) setInspection(null);
  const categoryQuotes = useMemo(() => quotes.filter(quote => categorySet.has(scannerQuoteCategory(quote))), [quotes, categorySet]);
  const quoteSelection = useMemo(() => selectQuotes(categoryQuotes, rankingFilters), [categoryQuotes, rankingFilters, selectQuotes]);
  const availableBases = quoteSelection.baseCount;
  const liveExchanges = exchanges.filter(exchange => exchange.status === "live").length;
  const quoteQuality = useMemo(() => {
    const counts = { stale: 0, unavailable: 0 };
    if (!opportunitiesActive || !now) return counts;
    for (const key of quoteSelection.keys) {
      const status = classifyPerpetualQuote(quoteSelection.byKey.get(key)!, filters.priceMode, now, data?.staleAfterMs ?? 30_000);
      if (status !== "fresh") counts[status]++;
    }
    return counts;
  }, [opportunitiesActive, quoteSelection, filters.priceMode, now, data?.staleAfterMs]);
  const itemPageSize = groups ? SCANNER_GROUP_PAGE_SIZE : 30;
  const cacheable = opportunitiesActive && view === "rank" && fundingSort && !varModeActive && !paused && ranges.valid && !invalidDays && search === filters.search;
  const criteria = useMemo(() => cacheable ? criteriaId({ cacheRevision, rankingFilters, scanner, rangeInputs, activeSort,
    truthPrefs, qualityBudget, capitalAssumptions, nativeSpreadAvailable, crossExAvailable }) : null,
  [cacheable, cacheRevision, rankingFilters, scanner, rangeInputs, activeSort, truthPrefs, qualityBudget, capitalAssumptions, nativeSpreadAvailable, crossExAvailable]);
  // A saved preview represents the actual top matches, independent of the reader's order.
  const cacheLeaders = useMemo(() => {
    if (!cacheable) return emptySpreads;
    if (!scanner.groupByBase) return liveRanking.slice(0, itemPageSize);
    const first = new Map<string, PerpetualSpread>();
    for (const row of liveRanking) {
      if (!first.has(row.base)) first.set(row.base, row);
      if (first.size === itemPageSize) break;
    }
    return [...first.values()];
  }, [cacheable, liveRanking, scanner.groupByBase, itemPageSize]);
  const cachedRanking = useCachedRanking({ criteria, data, now, interrupted: !!error || connection === 'error' || !!scannerError,
    total: categoryRanking.length, matched: ranking.length, pending: curatedPending + rangeSelection.pending + stabilitySelection.pending + truthSelection.pending,
    candidates: curatedPreSelection.pending > 0 ? opportunityRanking : candidateRanking, leaders: cacheLeaders, report: scannerData });
  const totalItems = view === "rank" ? groups ? groups.length : ranking.length : quoteSelection.keys.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / itemPageSize));
  const visiblePage = Math.max(1, Math.min(paused ? inspection.page : page, totalPages));
  const pageGroups = useMemo(() => groups ? groups.slice((visiblePage - 1) * itemPageSize, visiblePage * itemPageSize) : null, [groups, visiblePage, itemPageSize]);
  // The open group's other combinations share the per-request pair budget with the page's lead rows.
  const openPageGroup = pageGroups?.find(group => group.base === openGroup && group.others.length > 0) ?? null;
  const childLimit = openPageGroup && pageGroups ? Math.max(0, SCANNER_ROW_BUDGET - pageGroups.length) : 0;
  const rows = useMemo(() => pageGroups
    ? pageGroups.flatMap(group => group === openPageGroup ? [group.lead, ...group.others.slice(0, childLimit)] : [group.lead])
    : ranking.slice((visiblePage - 1) * 30, visiblePage * 30), [pageGroups, openPageGroup, childLimit, ranking, visiblePage]);
  const shortlistLeadRows = useMemo(() => {
    const visible = shortlist.leaders.map(item => item.row);
    if (!truthPostFilterActive || paused || view !== "rank" || filters.priceMode !== "book" || !data || !now) return visible;
    // Keep checking candidates that still need verification to qualify.
    const pending = shortlistOpportunities(stabilitySelection.matching, fundingSort, qualityBudget, now, data.staleAfterMs, {
      depthReport,
      scannerHistory: scannerRequirements.stability ? scannerData?.history : undefined,
      fundingStabilityFilter: stabilityFilterActive ? truthPrefs.fundingStability : null,
    });
    return [...visible, ...pending.leaders.map(item => item.row)];
  }, [shortlist, truthPostFilterActive, paused, view, filters.priceMode, data, now, stabilitySelection.matching, fundingSort,
    qualityBudget, depthReport, scannerRequirements.stability, scannerData?.history, stabilityFilterActive, truthPrefs.fundingStability]);
  const preliminaryPageRows = useMemo(() => truthPostFilterActive || sortUsesAsyncTruth
    ? preliminaryRanking.slice(0, SCANNER_ROW_BUDGET) : rows, [truthPostFilterActive, sortUsesAsyncTruth, preliminaryRanking, rows]);
  const qualityPairs = useMemo(() => selectQualityPairs({
    leadRows: shortlistLeadRows,
    pageRows: preliminaryPageRows,
    allRows: preliminaryRanking,
    truth: truthPrefs,
    fundingMode: fundingSort,
    qualityReport,
    depthReport,
    now,
    expanded,
    limit: SCANNER_ROW_BUDGET,
  }), [shortlistLeadRows, preliminaryPageRows, preliminaryRanking, truthPrefs, fundingSort, qualityReport, depthReport, now, expanded]);
  const depthVerifyPairs = useMemo(() => selectDepthVerifyPairs({
    leadRows: shortlistLeadRows,
    pageRows: preliminaryPageRows,
    allRows: preliminaryRanking,
    onlyDepthVerified: truthPrefs.onlyDepthVerified,
    depthReport,
    now,
    limit: 12,
  }), [shortlistLeadRows, preliminaryPageRows, preliminaryRanking, truthPrefs.onlyDepthVerified, depthReport, now]);
  const fastQualityRefresh = Boolean(truthPrefs.minPersistenceSec && truthPrefs.minPersistenceSec > 0);
  const needsQualityFeed = opportunitiesActive && view === "rank" && qualityPairs.length > 0 && (
    scanner.columns.includes("quality")
    || scanner.columns.includes("fundingStability")
    || fastQualityRefresh
    || shortlistLeadRows.length > 0
    || paused
    || toolsOpen
  );
  const { loading: qualityLoading, error: qualityError } = usePerpetualQualitySync(
    qualityPairs,
    needsQualityFeed,
    onExpired,
    setQualityReport,
    scanner.columns.includes("quality") || effectiveScannerSort?.column === "quality" || paused || toolsOpen,
    fastQualityRefresh ? 10_000 : 60_000,
  );
  const depthVerifyActive = opportunitiesActive && view === "rank" && !paused && filters.priceMode === "book" && depthVerifyPairs.length > 0 && (
    scanner.columns.includes("depth")
    || truthPrefs.onlyDepthVerified
    || effectiveScannerSort?.column === "depth"
    || shortlistLeadRows.length > 0
  );
  const { error: depthVerifyError } = usePerpetualDepthVerifySync(
    depthVerifyPairs,
    truthPrefs.targetNotional,
    qualityBudget.takerOverrides,
    depthVerifyActive,
    onExpired,
    setDepthReportRaw,
    data?.streamId,
  );
  const rowGroups = useMemo(() => {
    const lookup = new Map<string, { group: ScannerRowGroup<PerpetualSpread>; child: boolean }>();
    for (const group of pageGroups ?? []) {
      lookup.set(perpetualSpreadKey(group.lead), { group, child: false });
      for (const row of group.others) lookup.set(perpetualSpreadKey(row), { group, child: true });
    }
    return lookup;
  }, [pageGroups]);
  // Preview follows the current page without opening an inspection or subscribing to extra feeds.
  const preview = view !== "rank" ? null : expanded ? rows.find(row => perpetualSpreadKey(row) === expanded) : rows[0];
  const previewKey = preview ? perpetualSpreadKey(preview) : null;
  const previewStale = Boolean(preview && (isVariationalRow(preview)
    ? !activeVarRestAt || now - activeVarRestAt > activeVarStaleAfterMs || fundingDifference(preview, now) === null
    : expired || now - preview.updatedAt > (data?.staleAfterMs ?? 30_000) || staleConversion(preview, now, fx?.staleAfterMs)));
  const shownChildren = openPageGroup ? Math.min(openPageGroup.others.length, childLimit) : 0;
  const lastShownKey = openPageGroup ? perpetualSpreadKey(shownChildren ? openPageGroup.others[shownChildren - 1] : openPageGroup.lead) : null;
  const pageFundingHistoryPairs = useMemo(() => rows.flatMap(row => isVariationalRow(row) ? [] : [{ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`,
    longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt }]), [rows]);
  const needPageHistory = paused || scanner.columns.some(column => {
    const hours = scannerRequirements.historyHours;
    if (column === "fundingStability30d") return !scannerRequirements.stability || !hours.includes(72) || !hours.includes(168) || !hours.includes(720);
    return (column === "history24h" && !hours.includes(24)) || (column === "history7d" && !hours.includes(168))
      || (column === "history30d" && !hours.includes(720));
  });
  const { report: fundingHistoryReport, error: fundingHistoryError } = usePerpetualFundingHistory(pageFundingHistoryPairs,
    opportunitiesActive && view === "rank" && pageFundingHistoryPairs.length > 0 && needPageHistory, onExpired);
  const pageMetricPartition = useMemo(() => {
    const eligibleRows = rows.filter(row => !delistingDue(row.long, now) && !delistingDue(row.short, now));
    const rawPairs = eligibleRows.map(row => ({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}` }));
    return partitionMetricPairsForBackend(eligibleRows, rawPairs, data, { now });
  }, [rows, now, data]);
  const { report: marketMetricsReport, error: marketMetricsError } = usePerpetualMarketMetrics(pageMetricPartition.backendPairs,
    !scannerRequirements.metrics && opportunitiesActive && view === "rank" && pageMetricPartition.backendPairs.length > 0
      && (scanner.columns.includes("volume") || scanner.columns.includes("openInterest")), onExpired, quoteByKey, data?.streamId);
  const effectivePageMetrics = useMemo(
    () => varModeActive || activeVarMetaByKey.size
      ? mergeEffectiveMetrics(
          scannerRequirements.metrics ? scannerData?.metrics : marketMetricsReport?.legs,
          activeVarMetrics,
          scannerRequirements.metrics ? scannerPartition.unsupportedExtKeys : pageMetricPartition.unsupportedExtKeys,
        )
      : (scannerRequirements.metrics ? scannerData?.metrics : marketMetricsReport?.legs),
    [varModeActive, activeVarMetaByKey.size, scannerRequirements.metrics, scannerData?.metrics, marketMetricsReport?.legs, activeVarMetrics, scannerPartition.unsupportedExtKeys, pageMetricPartition.unsupportedExtKeys],
  );
  const qualities = useMemo(() => new Map(rows.flatMap(row => isVariationalRow(row) ? [] : [[qualityPairKey(row), evaluateOpportunityQuality(row, qualityReport, now, qualityBudget, filters.priceMode)] as const])), [rows, qualityReport, now, qualityBudget, filters.priceMode]);
  const fundingPaybacks = useMemo(() => fundingSort ? new Map(rows.flatMap(row => isVariationalRow(row) ? [] : [
    [perpetualSpreadKey(row), estimateFundingPayback(row, {
      budget: qualityBudget, priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs ?? 30_000, now, fx,
    })] as const,
  ])) : null, [fundingSort, rows, qualityBudget, filters.priceMode, data?.staleAfterMs, now, fx]);
  const quoteRows = view === "quotes" ? quoteSelection.keys.slice((visiblePage - 1) * 30, visiblePage * 30).map(key => quoteSelection.byKey.get(key)!) : emptyQuotes;
  // Positions follow the rows currently on screen; the joined key keeps the list stable across quote ticks.
  const contextBaseKey = [...new Set((view === "quotes" ? quoteRows : rows).map(row => row.base.toUpperCase()))].join(",");
  const contextBases = useMemo(() => contextBaseKey ? contextBaseKey.split(",") : [], [contextBaseKey]);
  const detailQuotes = useMemo(() => expandedBase ? quotes.filter(quote => quote.base === expandedBase && (!selected || selected.has(quote.exchange))) : [], [quotes, expandedBase, selected]);
  // pushState 不触发 popstate。新工作区只继承普通参数，后退仍能恢复原链接。
  function pushWorkspace(url: string) {
    setOverrides({});
    if (url !== window.location.href) {
      window.history.pushState(window.history.state, "", url);
      activeSearchRef.current = location.search;
    }
  }
  function selectChart(selection: PerpetualChartSelection) {
    // Build the URL first: a rejected selection must not leave chart state and
    // the address bar describing different contracts.
    const href = withoutOpportunityLink(window.location.href);
    let next: string;
    try { next = perpetualChartLink(href, selection); }
    catch {
      setInspection(null); setChartSelection(null); setChartLinkError("该组合的合约代码无法生成图表链接，请从套利组合重新选择。"); setWorkspace("chart");
      pushWorkspace(perpetualChartLink(href, null));
      return;
    }
    setInspection(null); setChartSelection(selection); setChartLinkError(""); setWorkspace("chart");
    pushWorkspace(next);
    requestAnimationFrame(() => { const heading = document.getElementById("perpetual-chart-heading"); heading?.focus({ preventScroll: true }); heading?.scrollIntoView({ block: "nearest" }); });
  }
  function openChart(row: PerpetualSpread, days?: 3 | 7 | 30) {
    selectChart({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`, days: days ?? chartDays ?? (fundingSort ? 30 : 7) });
  }
  function openChartWorkspace() {
    if (chartSelection) return selectChart(chartSelection);
    const url = new URL(withoutMonitorLink(location.href));
    url.searchParams.set('perpView', 'new-chart');
    setInspection(null); setChartLinkError(''); setWorkspace('chart');
    pushWorkspace(url.href);
  }
  function leaveChart(next: PerpetualWorkspace = "opportunities") {
    setInspection(null); setWorkspace(next);
    pushWorkspace(perpetualWorkspaceLink(withoutOpportunityLink(location.href), next));
  }
  function inspect(row: PerpetualSpread, toggle = false, tab: DetailTab = "execution", previewOnly = false, pin = false) {
    const key = perpetualSpreadKey(row), base = row.base;
    if (toggle && expanded === key && (previewOnly || !inspection?.previewOnly)) { setInspection(null); return; }
    setDetailTab(tab);
    const displayed = groups ? groups.flatMap(group => [group.lead, ...group.others]) : ranking;
    if (data) setInspection(previous => previous ? { ...previous, key, base, previewOnly } : {
      key,
      previewOnly,
      base,
      snapshot: data,
      // A shortlist leader can be on another page or behind the group lead.
      // Pin it only in this frozen inspection. Resume restores page and sort.
      ranking: pin ? [row, ...displayed.filter(candidate => candidate !== row)] : displayed,
      equityReviews,
      anomalyReviews,
      page: pin ? 1 : visiblePage,
      varMetaByKey: new Map(activeVarMetaByKey),
      varMetrics: { ...activeVarMetrics },
      varRestAt: activeVarRestAt,
      varStaleAfterMs: activeVarStaleAfterMs,
    });
    requestAnimationFrame(() => {
      const table = document.querySelector(".scanner-table-wrap");
      if (table) table.scrollLeft = 0;
      if (pin) {
        const detail = document.getElementById("perp-detail-" + encodeURIComponent(key));
        detail?.scrollIntoView({ block: "center" });
        detail?.querySelector<HTMLButtonElement>(".perp-inspection-bar button")?.focus({ preventScroll: true });
      }
    });
  }
  function releaseOverrides(...keys: (keyof OpportunityOverrides)[]) {
    if (!keys.some(key => overrides[key] !== undefined)) return;
    setOverrides(current => {
      const next = { ...current };
      for (const key of keys) delete next[key];
      return next;
    });
    const href = withoutOpportunityLink(location.href);
    if (href !== location.href) {
      history.replaceState(history.state, '', href);
      activeSearchRef.current = location.search;
    }
  }
  function updateFilters(update: Partial<PerpetualFilters>, preset = false) {
    if (!preset && (Object.hasOwn(update, 'exchanges') || Object.hasOwn(update, 'crossCurrency'))) {
      setTruthPrefs(previous => isCrossExPreset(previous.activePreset) ? { ...previous, activePreset: null } : previous);
    }
    if (Object.hasOwn(update, 'search')) releaseOverrides('search', 'longExchange', 'shortExchange');
    if (Object.hasOwn(update, 'favoritesOnly')) releaseOverrides('favoritesOnly');
    setInspection(null); setFilters(previous => rankingBasis({ ...previous, ...update })); setPage(1);
    if (Object.hasOwn(update, "sortBy")) setScannerSort(null);
  }
  function changeScannerSort(column: ScannerSortColumn, leg?: "long" | "short") {
    setInspection(null); setPage(1); setScannerSort(nextScannerSort(activeSort, column, leg));
  }
  function changeCapitalAssumption(update: Partial<CapitalAssumptions>) {
    setInspection(null); setPage(1);
    setCapitalAssumptions(previous => normalizeCapitalAssumptions({ ...previous, ...update }));
  }
  function updateRange(id: ScannerRangeId, bound: "min" | "max", value: string) {
    if (id === 'spread') releaseOverrides(bound === 'min' ? 'spreadMin' : 'spreadMax');
    setInspection(null); setPage(1); setRangeInputs(previous => ({
      ...previous, [id]: { ...previous[id], [bound]: value },
    }));
  }
  function updateOpportunity(patch: Partial<OpportunityFilters>) {
    if (patch.longExchange !== undefined) releaseOverrides('longExchange');
    if (patch.shortExchange !== undefined) releaseOverrides('shortExchange');
    setInspection(null); setOpenGroup(null); setPage(1);
    setScanner(previous => ({ ...previous, opportunity: { ...previous.opportunity, ...patch } }));
  }
  function clearRanges() {
    releaseOverrides('spreadMin', 'spreadMax');
    updateOpportunity(defaultScannerPreferences.opportunity);
    setRangeInputs(parseScannerRangeInputs(null));
  }
  function closeRanges() { changeDisplay({ filtersOpen: false }); document.getElementById("perpetual-filter-toggle")?.focus({ preventScroll: true }); }
  function changeView(next: "rank" | "quotes") { releaseOverrides('view'); setInspection(null); changeDisplay({ view: next }); setPage(1); }
  function clearDefaultSpreadBoundIfNeeded() {
    const { spread, fundingSpread } = rangeInputs;
    if (spread.min.trim() !== '0' || spread.max.trim() || fundingSpread.min.trim() || fundingSpread.max.trim()) return;
    if (overrides.spreadMin !== undefined) setOverrides(current => ({ ...current, spreadMin: '' }));
    else if (overrides.spreadMax === undefined) setRangeInputs(previous => ({ ...previous, spread: { min: '', max: '' } }));
  }
  function changeOpportunityMode(funding: boolean) {
    changeView("rank");
    if (funding && varScreenerAvailable && varPrefs.includeVariational) clearDefaultSpreadBoundIfNeeded();
    updateFilters({ sortBy: funding ? "funding" : fundingSort ? "gross" : filters.sortBy });
  }
  function toggleIncludeVariational() {
    setInspection(null);
    setPage(1);
    const nextEnabled = !varPrefs.includeVariational;
    if (nextEnabled) clearDefaultSpreadBoundIfNeeded();
    setVarPrefs(previous => ({
      ...previous,
      includeVariational: nextEnabled,
      onlyVariational: nextEnabled ? previous.onlyVariational : false,
    }));
  }
  function updateVarPrefs(patch: Partial<VarFundingPreferences>) {
    if (patch.stabilityWindow && patch.stabilityWindow !== varPrefs.stabilityWindow) clearListFilters('perpetual.varHistory');
    setInspection(null);
    setPage(1);
    setVarPrefs(previous => ({ ...previous, ...patch }));
  }
  function updateTruthPrefs(patch: Partial<PerpetualTruthPreferences>) {
    setInspection(null);
    setPage(1);
    setTruthPrefs(previous => ({ ...previous, ...patch }));
    if (patch.fundingStability?.allowVarSampled && !truthPrefs.fundingStability.allowVarSampled && varPrefs.stabilityWindow !== '7d') {
      updateVarPrefs({ stabilityWindow: '7d' });
    }
  }
  function applyTruthPreset(preset: TruthPresetId) {
    const built = buildTruthPreset(preset, {
      targetNotional: truthPrefs.targetNotional,
      includeHyperliquid: truthPrefs.includeHyperliquidInCrossEx,
      fundingMode: fundingSort,
    });
    changeView("rank");
    releaseOverrides('spreadMin', 'spreadMax');
    setRangeInputs(built.rangeInputs);
    setTruthPrefs(previous => ({ ...previous, ...built.truthPatch }));
    if (preset === 'curated-high-fdv-low-vol' && fundingSort && varScreenerAvailable) {
      updateVarPrefs({
        includeVariational: true,
        onlyVariational: false,
        stabilityWindow: '7d',
        stabilityFilter: 'medium_plus',
      });
    }
    updateFilters(built.filtersPatch, true);
  }
  function switchToAllMarket() {
    setInspection(null);
    setPage(1);
    clearRanges();
    setVarPrefs(previous => ({ ...previous, onlyVariational: false, stabilityFilter: 'all' }));
    setTruthPrefs(previous => ({
      ...defaultPerpetualTruthPreferences,
      targetNotional: previous.targetNotional,
      includeHyperliquidInCrossEx: previous.includeHyperliquidInCrossEx,
      fundingStability: { ...defaultDisabledFundingStabilityFilter },
    }));
    updateFilters({
      ...defaultPerpetualFilters,
      sortBy: fundingSort ? 'funding' : filters.sortBy,
      favorites: filters.favorites,
      favoritePairs: filters.favoritePairs,
      blockedPairs: filters.blockedPairs,
    });
  }
  function clearTruthGuards() {
    setInspection(null);
    setPage(1);
    setTruthPrefs(previous => ({
      ...defaultPerpetualTruthPreferences,
      targetNotional: previous.targetNotional,
      includeHyperliquidInCrossEx: previous.includeHyperliquidInCrossEx,
      fundingStability: { ...defaultDisabledFundingStabilityFilter },
    }));
  }
  function toggleFundingStability() {
    setInspection(null);
    setPage(1);
    setTruthPrefs(previous => ({
      ...previous,
      activePreset: null,
      fundingStability: { ...previous.fundingStability, enabled: !previous.fundingStability.enabled },
    }));
  }
  function disableFundingStability() {
    setInspection(null);
    setPage(1);
    setTruthPrefs(previous => ({
      ...previous,
      activePreset: null,
      fundingStability: { ...previous.fundingStability, enabled: false },
    }));
  }
  function toggleCrossExHyperliquid(checked: boolean) {
    setInspection(null);
    setPage(1);
    setTruthPrefs(previous => ({ ...previous, activePreset: truthPrefs.activePreset, includeHyperliquidInCrossEx: checked }));
    if (isCrossExPreset(truthPrefs.activePreset)) {
      updateFilters({ exchanges: crossExPresetVenues(checked), crossCurrency: checked }, true);
    }
  }
  function changePage(next: number) { setInspection(null); setOpenGroup(null); setPage(next); }
  function toggleGrouping() { setInspection(null); setPage(1); setOpenGroup(null); setScanner(previous => ({ ...previous, groupByBase: !previous.groupByBase })); }
  function toggleGroup(base: string) {
    // Collapsing or switching groups hides the open group's other combinations, so a detail among them closes too.
    if (openPageGroup?.others.some(row => perpetualSpreadKey(row) === expanded)) setInspection(null);
    setOpenGroup(previous => previous === base ? null : base);
  }
  function toggleExchange(id: string) {
    const next = new Set(filters.exchanges ?? exchanges.map(exchange => exchange.id));
    if (next.has(id)) next.delete(id); else next.add(id);
    updateFilters({ exchanges: next.size === exchanges.length ? null : [...next] });
  }
  function toggleFavorite(row: PerpetualSpread) {
    if (filters.favoritesOnly) setInspection(null);
    const key = perpetualSpreadKey(row);
    setFilters(previous => ({ ...previous, favoritePairs: (previous.favoritePairs ?? []).includes(key) ? previous.favoritePairs!.filter(item => item !== key) : [...(previous.favoritePairs ?? []), key].slice(-1000) }));
  }
  function resetFilters() {
    clearListFilters('perpetual.varHistory');
    clearRanges();
    setScanner(previous => ({ ...previous, categories: defaultScannerPreferences.categories }));
    setVarPrefs(previous => ({ ...previous, onlyVariational: false, stabilityFilter: 'all' }));
    setTruthPrefs(previous => ({
      ...defaultPerpetualTruthPreferences,
      targetNotional: previous.targetNotional,
      includeHyperliquidInCrossEx: previous.includeHyperliquidInCrossEx,
      fundingStability: { ...defaultDisabledFundingStabilityFilter },
    }));
    updateFilters({
      ...defaultPerpetualFilters,
      sortBy: fundingSort ? 'funding' : 'gross',
      favorites: filters.favorites,
      favoritePairs: filters.favoritePairs,
      blockedPairs: filters.blockedPairs,
    });
  }
  function blockPair(row: PerpetualSpread) { updateFilters({ blockedPairs: [...new Set([...(filters.blockedPairs ?? []), perpetualSpreadKey(row)])].slice(-1000) }); }
  function openTool(tool: "health" | "alerts") {
    setToolsVisited(true);
    setToolsOpen(true);
    if (tool === "health") setHealthOpen(true);
    else { setAlertsVisited(true); setAlertsOpen(true); }
    requestAnimationFrame(() => document.getElementById(tool === "health" ? "perpetual-health-region" : "perpetual-alert-region")?.scrollIntoView({ behavior: "auto", block: "nearest" }));
  }
  function configureAlert(row: PerpetualSpread) {
    setToolsVisited(true); setToolsOpen(true); setAlertPair(row); setAlertsVisited(true); setAlertsOpen(true);
    requestAnimationFrame(() => document.getElementById("perpetual-alert-region")?.scrollIntoView({ behavior: "auto", block: "nearest" }));
  }

  function toggleCategory(id: ScannerCategoryId) {
    setInspection(null); setPage(1);
    setScanner(previous => ({ ...previous, categories: previous.categories.includes(id) ? previous.categories.filter(value => value !== id) : [...previous.categories, id] }));
  }
  function toggleRwa(checked: boolean) {
    setInspection(null); setPage(1);
    const rwa: ScannerCategoryId[] = ["equity", "commodity", "forex", "index"];
    setScanner(previous => ({ ...previous, categories: checked ? [...new Set([...previous.categories, ...rwa])] : previous.categories.filter(id => !rwa.includes(id)) }));
  }
  function toggleColumn(id: ScannerColumnId) {
    setScanner(previous => ({ ...previous, columns: previous.columns.includes(id) ? previous.columns.filter(value => value !== id) : [...previous.columns, id] }));
  }
  const statusText = paused ? "查看详情 · 行情刷新已暂停" : connection === "paused" ? "已暂停更新" : !data ? error ? "行情连接异常" : "正在连接行情" : data.status === "unavailable" ? "采集服务未就绪" : expired ? "快照已过期" : connection === "error" ? "更新中断" : data.status === "snapshot" ? "保留快照" : data.status === "connecting" ? "等待首批报价" : data.status === "partial" ? "部分平台在线" : "行情自动更新";
  const transportText = paused ? "收起后恢复" : connection === "stream" ? "实时推送" : connection === "polling" || connection === "error" ? "快照 / 20 秒" : connection === "paused" ? "切回后恢复" : "正在建立连接";
  const problem = error || data?.error || (data?.status === "unavailable" ? data.note || "请启动完整监控后台，连接交易所实时行情。" : "");
  const fundamentalsNotice = curatedFdvActive
    ? (screenMetaLive.error
        ? `精选元数据读取失败（${screenMetaLive.error.message}），高 FDV 筛选暂无法匹配。`
        : !screenMeta || !screenMeta.fundamentalsStatus.ready
          ? (screenMeta?.fundamentalsStatus.error
              ? `CoinGecko 基本面拉取异常（${screenMeta.fundamentalsStatus.error}），高 FDV 筛选暂未就绪。`
              : "正在加载 CoinGecko 市值与 FDV 排名，就绪后自动筛选高 FDV 标的；也可切「全市场」查看。")
          : null)
    : null;
  const rangeEmptyMessage = invalidDays ? "请在筛选面板输入大于 0 的回本天数。"
    : !ranges.valid ? "请修正筛选框中标出的无效范围。"
    : opportunityCount && categoryRanking.length && !opportunityRanking.length
      ? "没有组合符合当前交易入口、回本时间或多空交易所条件。请检查交易所范围或放宽筛选。"
    : fundamentalsNotice && categoryRanking.length > 0 && !ranking.length
      ? fundamentalsNotice
    : curatedPending > 0 && categoryRanking.length > 0 && !ranking.length
      ? scannerError || `正在为高 FDV 候选组合补齐双腿流动性数据，仍有 ${curatedPending} 个组合待采集，完成后自动显示匹配项。`
    : ranges.active.length && categoryRanking.length > 0 && !ranking.length && rangeSelection.pending > 0
      ? scannerError || `正在为全部候选组合补齐筛选数据，仍有 ${rangeSelection.pending} 个组合待采集，完成后自动显示匹配项。`
    : stabilityFilterActive && categoryRanking.length > 0 && !ranking.length
      ? scannerError || (stabilitySelection.matching.length > 0 && truthSelection.pending > 0
        ? `已有 ${stabilitySelection.matching.length} 个组合满足 30 天稳健门槛，仍有 ${truthSelection.pending} 个正在完成秒级持续性或目标规模深度核验。`
        : stabilitySelection.matching.length > 0 && truthPostFilterActive
          ? `已有 ${stabilitySelection.matching.length} 个组合满足 30 天稳健门槛，但均未通过秒级持续性或深度核验，可在「筛选」面板放宽真实性条件。`
          : stabilitySelection.pending > 0
            ? `正在为候选组合补齐 30 天已结算资金费，仍有 ${stabilitySelection.pending} 个组合待补齐，完成后自动显示达标项。`
            : stabilitySelection.missing > 0 && curatedLiquiditySelection.matching.length === stabilitySelection.missing
              ? "所有候选组合均未满 30 天或存在结算缺口/过期，可点「暂闭30天稳健」查看全部。"
              : "当前暂无满足 30 天稳健门槛的组合，可在「筛选」面板放宽正收益日/连负/回撤/波动阈值，或切「全市场」查看。")
    : (curatedFdvActive || curatedLiquidityActive) && categoryRanking.length > 0 && !ranking.length
      ? "当前暂无同时满足高 FDV 与双腿流动性门槛的组合，可在「筛选」面板微调阈值，或切「全市场」查看。"
    : ranges.active.length && categoryRanking.length > 0 && !ranking.length
      ? scannerError || (rangeSelection.missing > 0 ? "现有有效数据未找到匹配组合；部分组合缺少所需数据或汇率，也可能已经过期。" : "没有组合满足当前范围，可以调整条件或全部清除。") : "";
  const emptyMessage = !scanner.categories.length ? "请选择至少一种资产类别。" : fullRanking.length > 0 && !ranking.length ? "当前类别或指定方向下没有可比较组合；未核验类别可在“类别”中启用“未分类”。" : !data ? "正在获取交易所与合约报价…" : data.status === "unavailable" ? "采集服务启动后，这里会显示实时合约价差。" : quotes.length === 0 ? "交易所正在连接，收到首批有效报价后自动更新。" : varModeActive && selected && selected.size < 1 ? "请至少选择一家外所交易所与 Variational 对比。" : !varModeActive && selected && selected.size < 2 ? "请至少选择两家交易所。" : filters.favoritesOnly && favorites.size + favoritePairs.size === 0 ? "点击组合旁的星标加入自选，再回来查看。" : fundingSort ? "当前筛选下没有可比较的资金费组合，可调整范围或交易所。" : netSort && filters.priceMode === "mark" ? "标记价仅供参考。切换买卖盘口可查看净价差排名。" : netSort ? "当前筛选下没有可比较的净价差组合，可调整范围或切换毛价差核对。" : "当前筛选下没有有效价差。可以调整范围、增加平台或切换报价口径。";

  return <section className={`perpetual-panel spread-desk spread-monitor${workspace !== "positions" ? " perp-scanner" : ""}${fundingSort && view === "rank" ? " is-funding-mode" : ""}`} aria-label="CEX 与 DEX 合约价差监控">
    <header className="perp-heading"><h1 className="spread-title"><SpreadMark />合约价差套利</h1>
      <div className="perp-heading-actions" hidden={workspace !== "opportunities"}><button className="perp-refresh" type="button" aria-expanded={toolsOpen && healthOpen} aria-controls="perpetual-health-region" onClick={() => openTool("health")}><Activity size={15}/>报价健康</button><button className="perp-refresh" type="button" aria-expanded={toolsOpen && alertsOpen} aria-controls="perpetual-alert-region" onClick={() => openTool("alerts")}><Bell size={15}/>机会提醒</button><button className="perp-refresh" type="button" onClick={() => { if (paused) setInspection(null); else { order.reorder(); refresh(); } }} disabled={!paused && connection === "paused"}><RefreshCw size={15}/>{paused ? "收起并恢复" : "刷新"}</button></div>
    </header>
    <nav className="perp-workspace-nav" aria-label="合约价差工作区"><button type="button" aria-current={workspace === "opportunities" ? "page" : undefined} onClick={() => leaveChart()}>发现机会</button><button type="button" aria-current={workspace === "funding-ranking" ? "page" : undefined} onClick={() => leaveChart("funding-ranking")}>资金费率排行</button>{[["#/native-spread", "原生跨所套利"], ...(crossExAvailable ? [["#/crossex", "CrossEx"]] : [])].map(([href, label]) =>
      <a key={href} className="perp-workspace-link" href={href} onClick={event => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const url = new URL(withoutMonitorLink(location.href));
        url.hash = event.currentTarget.hash;
        history.pushState(null, '', url);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      }}>{label}</a>)}<button type="button" aria-current={workspace === "chart" ? "page" : undefined} onClick={openChartWorkspace}>创建价差图表</button><button id="perp-positions-tab" type="button" aria-current={workspace === "positions" ? "page" : undefined} onClick={() => leaveChart("positions")}>持仓跟踪</button></nav>
    {workspace === "funding-ranking" ? <LazyBoundary key="funding-ranking" what="资金费率排行" className="perp-notice"><Suspense fallback={<p role="status">正在加载资金费率排行…</p>}><FundingRanking onExpired={onExpired}/></Suspense></LazyBoundary>
      : workspace === "positions" ? <LazyBoundary key="positions" what="持仓跟踪" className="perp-notice"><Suspense fallback={<p role="status">正在加载持仓跟踪…</p>}><PerpetualPaper active onExpired={onExpired}/></Suspense></LazyBoundary> : workspace === "chart" ? chartSelection ? <LazyBoundary key="chart" what="组合图表" className="perp-notice"><Suspense fallback={<p role="status">正在加载组合图表…</p>}><PerpetualChart onExpired={onExpired} key={JSON.stringify([chartSelection.base, chartSelection.longKey, chartSelection.shortKey])} selection={chartSelection} snapshot={data} active={marketActive} now={now} onSelectionChange={selectChart} onWindowChange={days => { saveChartDays({ days }); selectChart({ ...chartSelection, days }); }} onBack={() => leaveChart()} connectionError={problem}/></Suspense></LazyBoundary> : <div className="perp-empty"><h3 id="perpetual-chart-heading" tabIndex={-1}>创建价差图表</h3><p>{chartLinkError || "从套利列表点击组合，自动带入做多和做空合约，查看价差与 3、7、30 天资金费稳定度。"}</p><button type="button" onClick={() => leaveChart()}>选择套利组合</button></div> : <>
    <PerpetualToolbar
      view={view}
      fundingSort={fundingSort}
      crossExAvailable={crossExAvailable}
      truthPrefs={truthPrefs}
      varScreenerAvailable={varScreenerAvailable}
      varPrefs={varPrefs}
      varModeActive={varModeActive}
      exchanges={exchanges}
      selected={selected}
      expired={expired}
      filters={filters}
      filtersOpen={filtersOpen}
      onUpdateOpportunity={updateOpportunity}
      allVenues={allVenues}
      ranges={ranges}
      rangeInputs={rangeInputs}
      scanner={scanner}
      categorySet={categorySet}
      favoritesSize={favorites.size}
      favoritePairsSize={favoritePairs.size}
      varScreenerError={varScreenerLive.error?.message ?? null}
      varScreenerLoaded={Boolean(varScreenerLive.data)}
      varSynthesisStale={varSynthesis.stale}
      varMatchedSymbols={varSynthesis.matchedSymbols}
      varRowCount={varSynthesis.rows.length}
      activeVarRestAt={activeVarRestAt}
      varStatsUnsupported={varStatsUnsupported}
      varStatsError={Boolean(varStatsLive.error)}
      varStatsDataError={varStatsData?.error ?? null}
      onChangeOpportunityMode={changeOpportunityMode}
      onChangeView={changeView}
      onToggleIncludeVariational={toggleIncludeVariational}
      onUpdateFilters={updateFilters}
      onToggleExchange={toggleExchange}
      onToggleFiltersOpen={() => changeDisplay({ filtersOpen: !filtersOpen })}
      onResetColumns={() => setScanner(previous => ({ ...previous, columns: defaultScannerPreferences.columns }))}
      onToggleColumn={toggleColumn}
      onToggleRwa={toggleRwa}
      onToggleCategory={toggleCategory}
      onResetCategories={() => { setInspection(null); setPage(1); setScanner(previous => ({ ...previous, categories: defaultScannerPreferences.categories })); }}
      onToggleGrouping={toggleGrouping}
      onUpdateRange={updateRange}
      onClearRanges={() => { clearRanges(); clearTruthGuards(); }}
      onCloseRanges={closeRanges}
      onUpdateVarPrefs={updateVarPrefs}
      onApplyPreset={applyTruthPreset}
      onSwitchToAllMarket={switchToAllMarket}
      onClearTruthGuards={clearTruthGuards}
      onUpdateTruthPrefs={updateTruthPrefs}
      onToggleCrossExHyperliquid={toggleCrossExHyperliquid}
      onToggleFundingStability={toggleFundingStability}
    />
    {cachedRanking ? <CachedRanking preview={cachedRanking} interrupted={!!error || connection === 'error'}/> : <>
    <PerpetualStatusNotices
      paused={paused || connection === 'paused'}
      interrupted={connection === 'error'}
      expired={expired}
      error={error}
      dataStatus={data?.status}
      dataGeneratedAt={data?.generatedAt}
      dataStorageError={data?.storageError}
      statusText={statusText}
      order={!paused && readingScope ? order : null}
      transportText={transportText}
      totalItems={totalItems}
      view={view}
      groupsPresent={Boolean(groups)}
      liveExchanges={liveExchanges}
      exchangesLength={exchanges.length}
      contextBases={contextBases}
      onExpired={onExpired}
      toolsOpen={toolsOpen}
      alertsOpen={alertsOpen}
      onOpenAlerts={() => openTool("alerts")}
      ranges={ranges}
      categoryRankingLength={categoryRanking.length}
      opportunityCount={opportunityCount}
      invalidDays={invalidDays}
      rankingLength={ranking.length}
      rangePending={rangeSelection.pending}
      rangeMissing={rangeSelection.missing}
      scannerError={scannerError}
      scannerLoading={scannerLoading}
      scannerProgressDeferred={needsScannerData && !paused ? scannerData?.progress?.deferred ?? 0 : 0}
      sortPending={sortPending}
      varModeActive={varModeActive}
      hasSpreadRangeInput={Boolean(rangeInputs.spread.min.trim() || rangeInputs.spread.max.trim())}
      onClearSpreadRange={() => { releaseOverrides('spreadMin', 'spreadMax'); setInspection(null); setPage(1); setRangeInputs(previous => ({ ...previous, spread: { min: "", max: "" } })); }}
      problem={problem}
      equityReviews={equityReviews}
      anomalyReviews={anomalyReviews}
      truthGuardCount={countActiveTruthGuards(truthPrefs, fundingSort)}
      truthPending={truthSelection.pending}
      curatedPending={curatedPending}
      curatedMissing={curatedMissing}
      fundamentalsNotice={fundamentalsNotice}
      onSwitchToAllMarket={switchToAllMarket}
      stabilityFilterActive={stabilityFilterActive}
      stabilityAllowVarSampled={truthPrefs.fundingStability.allowVarSampled}
      stabilityPending={stabilitySelection.pending}
      stabilityMissing={stabilitySelection.missing}
      onDisableStabilityFilter={disableFundingStability}
      depthVerifyError={depthVerifyError}
      depthDeferred={Boolean(depthReport?.deferred)}
      depthUnavailableReason={depthReport?.unavailableReason ?? null}
      effectiveScannerSort={effectiveScannerSort}
      sortNeedsFx={sortRequirements.needsFx}
      fx={fx}
      fxError={fxError}
      filters={filters}
      fundingHistoryError={fundingHistoryError}
      marketMetricsError={marketMetricsError}
      now={now}
    >
      {!paused && readingScope && filters.priceMode === 'book'
        ? <PerpetualShortlist staleAfterMs={data?.staleAfterMs ?? 30_000} shortlist={shortlist} rowCount={truthSelection.matching.length} funding={fundingSort} budget={qualityBudget}
            venues={venues} now={now} readNow={readNow} pending={curatedPending + rangeSelection.pending + stabilitySelection.pending + truthSelection.pending}
            qualityReport={qualityReport} scannerHistory={scannerRequirements.stability ? scannerData?.history : undefined}
            scannerHistoryHours={scannerRequirements.historyHours}
            fundingStabilityFilter={stabilityFilterActive ? truthPrefs.fundingStability : null} targetNotional={truthPrefs.targetNotional}
            onInspect={row => inspect(row, false, 'execution', false, true)} onExpired={onExpired}/> : null}
    </PerpetualStatusNotices>
    <div className={preview ? "scanner-split" : undefined}>
      {preview && previewKey ? <QuotePreview
        row={preview} venues={allVenues} now={now} stale={previewStale} paused={paused}
        staleAfterMs={data?.staleAfterMs ?? 30_000} varStaleAfterMs={activeVarStaleAfterMs}
        mode={filters.priceMode} funding={fundingSort} slippage={qualityBudget.slippagePercent}
        favorite={favoritePairs.has(previewKey)}
        trend={<LazyBoundary key={previewKey} what="价差走势" className="perp-notice">
          <Suspense fallback={<p role="status">正在加载价差走势…</p>}>
            <PerpetualTrend history={pairQualityHistory(preview, qualityReport)} now={now} crossCurrency={preview.crossCurrency} error={qualityError || qualityReport?.error}/>
          </Suspense>
        </LazyBoundary>}
        onFavorite={() => toggleFavorite(preview)}
        onInspect={() => inspect(preview, true, isVariationalRow(preview) ? "execution" : "quality", !isVariationalRow(preview) && !preview.crossCurrency)}
        onChart={() => openChart(preview)} onAlert={() => configureAlert(preview)}/> : null}
      <PerpetualScannerTable
        onExpired={onExpired}
        view={view}
        fundingSort={fundingSort}
        netSort={netSort}
        filters={filters}
        totalItems={totalItems}
        quotes={quotes}
        quoteRows={quoteRows}
        rows={rows}
        venues={venues}
        allVenues={allVenues}
        fx={fx}
        now={now}
        readNow={readNow}
        staleAfterMs={data?.staleAfterMs ?? 30_000}
        dataStatus={data?.status}
        dataGeneratedAt={data?.generatedAt}
        paused={paused}
        previewOnly={Boolean(inspection?.previewOnly)}
        expanded={expanded}
        previewKey={previewKey}
        visibleColumns={visibleColumns}
        hasPairColumn={scanner.columns.includes("pair")}
        activeSort={activeSort}
        varModeActive={varModeActive}
        varPrefs={varPrefs}
        varStatsWindow={activeVarStatsWindow}
        varStatsUnsupported={varStatsUnsupported}
        activeVarMetaByKey={activeVarMetaByKey}
        activeVarRestAt={activeVarRestAt}
        activeVarStaleAfterMs={activeVarStaleAfterMs}
        nativeImportOptions={nativeImportOptions}
        crossExAvailable={crossExAvailable}
        depthReport={depthReport}
        targetNotional={truthPrefs.targetNotional}
        qualities={qualities}
        favoritePairs={favoritePairs}
        qualityReport={qualityReport}
        fundingPaybacks={fundingPaybacks}
        capitalAssumptions={capitalAssumptions}
        principal={principal}
        rowGroups={rowGroups}
        openGroup={openGroup}
        openPageGroup={openPageGroup}
        shownChildren={shownChildren}
        lastShownKey={lastShownKey}
        effectivePageMetrics={effectivePageMetrics}
        fundingHistoryReport={fundingHistoryReport}
        scannerHistoryHours={scannerRequirements.historyHours}
        scannerStabilityActive={Boolean(scannerRequirements.stability)}
        scannerData={scannerData}
        screenMeta={screenMeta}
        curatedOiFallbackKeys={curatedLiquiditySelection.oiFallbackKeys}
        groups={groups}
        rankingLength={ranking.length}
        visiblePage={visiblePage}
        totalPages={totalPages}
        itemPageSize={itemPageSize}
        rangeEmptyMessage={rangeEmptyMessage}
        emptyMessage={emptyMessage}
        detailTab={detailTab}
        renderDetailContent={({ row, isVar, varMeta, quality }) => (
          <LazyBoundary key={`${perpetualSpreadKey(row)}:${isVar ? (detailTab === "quotes" ? "quotes" : "execution") : detailTab}`} what={isVar ? "Variational 组合详情" : "组合详情"} className="perp-notice"><Suspense fallback={<p role="status">{isVar ? "正在加载 Variational 组合详情…" : "正在加载组合详情…"}</p>}>
            {isVar
              ? detailTab === "quotes"
                ? <><PerpetualVarQuoteBanner meta={varMeta!} restAt={activeVarRestAt}/><QuoteDetails quotes={detailQuotes} venues={allVenues} mode={filters.priceMode} now={now} staleAfterMs={data?.staleAfterMs ?? 30_000} fx={fx}/></>
                : <PerpetualVarDetail meta={varMeta!} pageWindow={varPrefs.stabilityWindow} restAt={activeVarRestAt} statsUnsupported={varStatsUnsupported} onExpired={onExpired}/>
              : detailTab === "execution"
                ? (() => {
                    const cachedDepth = depthReport?.items[perpetualSpreadKey(row)];
                    const initialEstimate = cachedDepth?.status === "verified" && cachedDepth.estimate && cachedDepth.notional === truthPrefs.targetNotional
                      ? cachedDepth.estimate
                      : null;
                    return <><PerpetualExecution payback={fundingPaybacks?.get(perpetualSpreadKey(row))} onExpired={onExpired} long={row.long} short={row.short} active={opportunitiesActive} now={now} defaultNotional={truthPrefs.targetNotional} takerOverrides={qualityBudget.takerOverrides} initialEstimate={initialEstimate}/><PerpetualHolding row={row} budget={qualityBudget} now={now} mode={filters.priceMode} fundingFocused={fundingSort}/></>;
                  })()
                : detailTab === "quality"
                  ? <QualityEvidence row={row} report={qualityReport} quality={quality!} venues={venues} now={now} slippagePercent={qualityBudget.slippagePercent}/>
                  : detailTab === "exit"
                    ? <PerpetualExit onExpired={onExpired} long={row.long} short={row.short} budget={qualityBudget} active={opportunitiesActive} now={now} onRegistered={() => { leaveChart("positions"); document.getElementById("perp-positions-tab")?.focus(); }}/>
                    : <QuoteDetails quotes={detailQuotes} venues={venues} mode={filters.priceMode} now={now} staleAfterMs={data?.staleAfterMs ?? 30_000} fx={fx}/>}
          </Suspense></LazyBoundary>
        )}
        onUpdateFilters={updateFilters}
        onChangeScannerSort={changeScannerSort}
        onInspect={inspect}
        onOpenChart={openChart}
        onToggleFavorite={toggleFavorite}
        onToggleGroup={toggleGroup}
        onToggleGrouping={toggleGrouping}
        onSelectDetailTab={setDetailTab}
        onCloseInspection={() => setInspection(null)}
        onConfigureAlert={configureAlert}
        onBlockPair={blockPair}
        onResetFilters={resetFilters}
        curatedActive={curatedActive}
        onSwitchToAllMarket={switchToAllMarket}
        stabilityFilterActive={stabilityFilterActive}
        onDisableStabilityFilter={disableFundingStability}
        onChangePage={changePage}
        onFocusGroupSearch={base => { updateFilters({ search: base }); setOpenGroup(base); }}
      />
    </div>
    </>}
    {view === "rank" && <div className="scanner-data-note">
      点行看 K 线，勾选行首暂停列表并查看组合。费差按 8 小时折算，年化按当前费率估算。24 小时、7 天和 30 天累计为已结算净资金费，不代表账户盈亏。
      <details><summary>排序、报价与更新时间</summary>
        <p>点表头切换全部筛选结果的排序。成交额、持仓量和报价可按多腿或空腿排序。成交额与持仓金额保留原币种，点数值看来源时间。展开组合可看双腿累计与成本。</p>
        <p>重开先显示上次匹配的快照，实时排名只用有效数据。指标目标每 30 秒更新，完整归档随结算更新，其他历史通常每 5 分钟复查。</p>
      </details>
    </div>}
    <details className="scanner-tools" open={toolsOpen} onToggle={event => { const open = event.currentTarget.open; setToolsOpen(open); if (open) setToolsVisited(true); }}><summary>监控工具与设置<ChevronDown size={14}/></summary><div className="scanner-tools-content">
      <PerpetualAdvancedFilters
        filters={filters}
        varScreenerAvailable={varScreenerAvailable}
        includeVariational={varPrefs.includeVariational}
        capitalAssumptions={capitalAssumptions}
        principal={principal}
        favoritesSize={favorites.size}
        favoritePairsSize={favoritePairs.size}
        onClearDefaultSpreadBoundIfNeeded={clearDefaultSpreadBoundIfNeeded}
        onUpdateFilters={updateFilters}
        onChangeCapitalAssumption={changeCapitalAssumption}
        onChangePrincipal={setPrincipal}
        onResetFilters={resetFilters}
        onSelectNativePreset={() => { changeView("rank"); updateFilters({ exchanges: ["binance", "bybit", "okx"], crossCurrency: false, pairMode: "cex-cex", priceMode: "book", search: "", favoritesOnly: false, sortBy: "gross", minSpreadPercent: 0 }); }}
      />
      {toolsVisited ? <LazyBoundary what="自选交易对管理" className="perp-notice"><Suspense fallback={<p role="status">正在加载自选交易对管理…</p>}><PerpetualManualPairs onExpired={onExpired} snapshot={data} mode={filters.priceMode} now={now} budget={qualityBudget} active={opportunitiesActive && toolsOpen} paused={paused}/></Suspense></LazyBoundary> : null}
      <div id="perpetual-health-region" hidden={!healthOpen}><LazyBoundary what="报价健康" className="perp-notice"><Suspense fallback={<p role="status">正在加载报价健康…</p>}>{healthOpen ? <PerpetualHealth onExpired={onExpired} active={toolsOpen && healthOpen} defaultOpen/> : null}</Suspense></LazyBoundary></div>
      <div id="perpetual-alert-region" hidden={!alertsOpen}><LazyBoundary what="机会提醒" className="perp-notice"><Suspense fallback={<p role="status">正在加载机会提醒…</p>}>{alertsVisited ? <PerpetualAlerts onExpired={onExpired} active={toolsOpen && alertsOpen} pair={alertPair} budget={qualityBudget} defaultOpen/> : null}</Suspense></LazyBoundary></div>
      {toolsVisited ? <LazyBoundary what="配置导入与导出" className="perp-notice"><Suspense fallback={<p role="status">正在加载配置导入导出…</p>}><PerpetualPreferencesTransfer /></Suspense></LazyBoundary> : null}
      {toolsVisited ? <LazyBoundary what="质量评分与成本设置" className="perp-notice"><Suspense fallback={<p role="status">正在加载质量评分设置…</p>}><PerpetualFeeSettings budget={qualityBudget} onChange={next => { setInspection(null); setQualityBudget(next); }}/></Suspense></LazyBoundary> : null}
      <p className="perp-quality-caption">{qualityLoading ? "质量资料更新中" : qualityReport ? `质量资料最近读取 ${stamp(qualityReport.generatedAt)}` : "质量资料采集中"} · {quoteQuality.stale} 条报价过期 / {quoteQuality.unavailable} 条暂缺</p>
      {qualityError || qualityReport?.error ? <p className="perp-quality-notice" role="status">{qualityError || qualityReport?.error}</p> : null}
    </div></details>
    <PerpetualMethodology staleAfterMs={data?.staleAfterMs} generatedAt={data?.generatedAt} />
    </>}
  </section>;
}
import { SpreadMark } from '../SpreadDesk.tsx';
import './spread-monitor.css';
