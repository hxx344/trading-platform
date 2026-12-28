import './var-screener.css';
import { Fragment, lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { clearListFilters, useListFilters } from '../shared/use-list-filters.ts';
import type { AssetCategory, ContractType } from '../../../src/var-screener/model.ts';
import { ApiError, api } from '../api.ts';
import { clock } from '../labels.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import {
  CATEGORY_LABELS,
  CONTRACT_LABELS,
  DEFAULT_VAR_SCREENER_FILTERS,
  EXTERNAL_VENUE_IDS,
  FUNDING_HISTORY_WINDOWS,
  VAR_SCREENER_FUNDING_STATS_PATH,
  VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
  VAR_SCREENER_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
  VAR_SCREENER_REFRESH_MS,
  VAR_SCREENER_WATCH_PATH,
  advancedFilterCount,
  estimateVarScreenerServerNow,
  externalFundingStatusText,
  filterAndRankVarScreener,
  formatBps,
  formatFunding,
  formatFundingGap,
  formatPayback,
  formatPrice,
  formatUsd,
  fundingGapDirectionText,
  fundingHistoryStatusText,
  isVarScreenerRestStale,
  loadVarScreenerFilters,
  marketStatusWsText,
  needsFundingStatsImmediately,
  parseVarFundingStats,
  parseVarScreener,
  pricesWsText,
  resolveActiveFundingStats,
  saveVarScreenerFilters,
  selectWatchSymbols,
  stabilityGradeLabel,
  summarizeScreenerHealth,
  varFundingStatsRetention,
  varScreenerRetention,
  venueLabel,
  type ExternalExecMode,
  type FundingHistoryWindow,
  type MetricBasis,
  type PaybackBasis,
  type SortMode,
  type SpreadTier,
  type StabilityFilter,
  type StatusTone,
  type VarScreenerFilters,
  type VarScreenerFundingStatsView,
  type VarScreenerRow,
  type VarScreenerView,
} from './var-screener.ts';
import { varScreenerNativeHref } from '../native-spread/native-spread-form.ts';

const VarScreenerHistoryPanel = lazy(() => import('./VarScreenerHistoryPanel.tsx').then(m => ({ default: m.VarScreenerHistoryPanel })));

// Var 标的筛选页（#/var-screener，docs/var-screener.md）：
// 展示全量 Variational 标的的 OI、三档点差与开休市状态，按「低 OI + 低点差」双低口径筛选并订阅前 20 个候选的 WS 实时标记价。

const OI_PRESETS: readonly Preset[] = [
  { label: '2万', value: 20_000 },
  { label: '5万', value: 50_000 },
  { label: '10万', value: 100_000 },
  { label: '50万', value: 500_000 },
  { label: '不限', value: null },
];

const SPREAD_PRESETS: readonly Preset[] = [
  { label: '3 bp', value: 3 },
  { label: '5 bp', value: 5 },
  { label: '10 bp', value: 10 },
  { label: '20 bp', value: 20 },
  { label: '不限', value: null },
];

const PAYBACK_PRESETS: readonly Preset[] = [
  { label: '1天', value: 1 },
  { label: '3天', value: 3 },
  { label: '7天', value: 7 },
  { label: '14天', value: 14 },
  { label: '不限', value: null },
];

const SPREAD_TIER_OPTIONS: readonly (readonly [SpreadTier, string])[] = [['base', 'Base'], ['1k', '1k'], ['100k', '100k']];
const BASIS_OPTIONS: readonly (readonly [MetricBasis, string])[] = [['current', '当前'], ['median24h', '24h 中位']];
const WINDOW_OPTIONS: readonly (readonly [FundingHistoryWindow, string])[] = FUNDING_HISTORY_WINDOWS.map(w => [w, w] as const);
const PAYBACK_BASIS_OPTIONS: readonly (readonly [PaybackBasis, string])[] = [['current', '即时费差'], ['history', '历史均值']];
const EXEC_MODE_OPTIONS: readonly (readonly [ExternalExecMode, string])[] = [['taker', '吃单 Taker'], ['maker', '挂单 0费']];

const SORT_NAMES: Record<SortMode, string> = {
  score: '双低综合分', spreadAsc: '点差', oiAsc: '总 OI', volumeDesc: '24h 成交额',
  fundingAbsDesc: '年化资金费绝对值', fundingGapDesc: '跨所资金费差', paybackAsc: '点差回本',
  stabilityDesc: '资费稳定度', histGapDesc: '历史均值费差',
};
const PAGE_LIMIT = 100;
const WATCH_RENEW_MS = 60_000;
const TABLE_COLUMNS = 10;

interface Preset { label: string; value: number | null }

function parseInputNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parsePaybackDaysInput(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(365, Math.max(0.01, parsed));
}

function ageLabel(at: number | null, now: number): string {
  if (at === null) return '—';
  const sec = Math.max(0, Math.round((now - at) / 1_000));
  if (sec < 60) return `${sec}s 前`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min}m 前` : `${Math.round(min / 60)}h 前`;
}

const toneClass = (tone: StatusTone) => (tone === 'ok' ? 'mint' : tone === 'warn' ? 'amber' : '');

function Seg<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (value: T) => void;
}) {
  return <div className="var-screener-field">
    <span className="var-screener-label">{label}</span>
    <div className="var-screener-seg" role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button key={key} type="button" className={value === key ? 'active' : ''} aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
        </button>
      ))}
    </div>
  </div>;
}

function NumberField({ id, label, value, placeholder, min, max, step, presets, inline = false, parse = parseInputNumber, onChange }: {
  id: string;
  label: string;
  value: number | null;
  placeholder: string;
  min: number;
  max?: number;
  step: number;
  presets?: readonly Preset[];
  inline?: boolean;
  parse?: (text: string) => number | null;
  onChange: (value: number | null) => void;
}) {
  const input = <input
    id={id}
    type="number"
    min={min}
    max={max}
    step={step}
    value={value ?? ''}
    placeholder={placeholder}
    onChange={event => onChange(parse(event.target.value))}
  />;
  return <div className={inline ? 'var-screener-inline' : 'var-screener-field'}>
    <label htmlFor={id}>{label}</label>
    {presets ? <div className="var-screener-input-presets">
      {input}
      <div className="var-screener-presets">
        {presets.map(p => (
          <button key={p.label} type="button" className={value === p.value ? 'active' : ''} onClick={() => onChange(p.value)}>
            {p.label}
          </button>
        ))}
      </div>
    </div> : input}
  </div>;
}

const VarScreenerTableRow = memo(function VarScreenerTableRow({
  row,
  rank,
  serverNow,
  paybackBasis,
  hasNativeSpread,
  isExpanded,
  expandedFilters,
  expandedStatsUnsupported,
  onToggleExpand,
  onExpired,
}: {
  row: VarScreenerRow;
  rank: number;
  serverNow: number;
  paybackBasis: PaybackBasis;
  hasNativeSpread: boolean;
  isExpanded: boolean;
  expandedFilters: VarScreenerFilters | null;
  expandedStatsUnsupported: boolean;
  onToggleExpand: (ticker: string) => void;
  onExpired: () => void;
}) {
  const { item, visibleExternalFunding, bestFundingGap, focusStability, focusPayback, focusVenue, directionFlipped } = row;
  const live = item.livePrice.state === 'live' && item.livePrice.markPrice !== null;
  const priceShown = live ? item.livePrice.markPrice : item.markPrice;
  const priceTitle = live
    ? `WS 实时价 · 漂移 ${item.livePrice.driftBps !== null ? `${item.livePrice.driftBps >= 0 ? '+' : ''}${item.livePrice.driftBps.toFixed(1)} bp` : '—'} · ${item.livePrice.receivedAt !== null ? clock(item.livePrice.receivedAt) : '—'}`
    : `统计标记价 · 报价 ${ageLabel(item.quoteUpdatedAt, serverNow)}${item.livePrice.state === 'unsupported' ? ' · 实时价不支持' : item.livePrice.state === 'pending' ? ' · 实时价订阅中' : ''}`;
  const nativeHref = hasNativeSpread ? varScreenerNativeHref(item) : null;
  const marketStatusText = item.marketStatus === 'open' ? '开市中' : item.marketStatus === 'closed' ? '休市中' : '状态未知';
  return <Fragment>
    <tr data-ticker={item.ticker}>
      <td>
        <div className="var-screener-sym">
          <span className="var-screener-rank">{rank}</span>
          <span className={`var-status-dot ${item.marketStatus}`} role="img" aria-label={marketStatusText} title={marketStatusText} />
          <strong title={item.name || item.ticker}>{item.symbol}</strong>
          <span className="var-badge">{CATEGORY_LABELS[item.category]}</span>
          {item.contractType === 'swap' ? <span className="var-badge swap">{CONTRACT_LABELS.swap}</span> : null}
          {item.marketStatus === 'closed' ? <span className="var-badge closed">休市</span> : null}
          {row.staleQuote ? <span className="var-badge stale">报价较旧</span> : null}
          {nativeHref ? <a className="var-native-jump" href={nativeHref} title={`跳转原生跨所详情与交易：${item.symbol}`}>跨所</a> : null}
        </div>
      </td>
      <td
        className="num"
        title={row.oiPercentile !== null && row.spreadPercentile !== null
          ? `OI 全市场分位 P${Math.round(row.oiPercentile)} · 点差分位 P${Math.round(row.spreadPercentile)}`
          : undefined}
      >
        <strong className={row.score !== null && row.score >= 80 ? 'ok' : ''}>{row.score ?? '—'}</strong>
      </td>
      <td className="num" title={`多 ${formatUsd(item.longOiUsd)} / 空 ${formatUsd(item.shortOiUsd)}`}>
        <strong>{formatUsd(row.oi)}</strong>
      </td>
      <td
        className="num"
        title={`Base ${formatBps(item.spreadBaseBps)} · 1k ${formatBps(item.spread1kBps)} · 100k ${formatBps(item.spread100kBps)}（24h 中位 ${formatBps(row.spreadMedian24h)}，${item.historySamples} 样本）`}
      >
        <strong>{formatBps(row.spread)}</strong>
        <small className="var-screener-sub">中位 {formatBps(row.spreadMedian24h)}</small>
      </td>
      <td className="num">{formatUsd(item.volume24hUsd)}</td>
      <td className="num" title={priceTitle}>
        <div className="var-screener-price">
          {live ? <span className="var-live-dot" role="img" aria-label="WS 实时价" /> : null}
          <span>{formatPrice(priceShown)}</span>
        </div>
      </td>
      <td
        className="num"
        title={item.fundingIntervalS !== null ? `结算周期 ${Math.round((item.fundingIntervalS / 3600) * 100) / 100}h` : undefined}
      >
        <span className={item.fundingAnnualized !== null ? (item.fundingAnnualized > 0 ? 'ok' : item.fundingAnnualized < 0 ? 'err' : '') : ''}>
          {formatFunding(item.fundingAnnualized)}
        </span>
      </td>
      <td className="var-ext-cell">
        {visibleExternalFunding.length === 0 ? (
          <span className="muted">—</span>
        ) : (
          <div className="var-ext-head">
            <div>
              {bestFundingGap ? <>
                <strong
                  className={`var-ext-gap${bestFundingGap.absGapAnnualized >= 0.15 ? ' high' : ''}`}
                  title={`Var ${formatFunding(bestFundingGap.varAnnualized)} 对 ${venueLabel(bestFundingGap.venue)}（${bestFundingGap.symbol}）${formatFunding(bestFundingGap.extAnnualized)}`}
                >
                  {formatFundingGap(bestFundingGap.absGapAnnualized)}
                </strong>
                <small className="var-screener-sub">{fundingGapDirectionText(bestFundingGap.direction, bestFundingGap.venue, true)}</small>
              </> : <span className="muted">共 {visibleExternalFunding.length} 所</span>}
            </div>
            <button
              type="button"
              className="var-ext-toggle"
              aria-expanded={isExpanded}
              aria-label={isExpanded ? `收起 ${item.symbol} 他所资金费明细与曲线` : `展开 ${item.symbol} 他所资金费明细与曲线`}
              title={`${visibleExternalFunding.length} 所资金费明细与历史曲线`}
              onClick={() => onToggleExpand(item.ticker)}
            >
              {isExpanded ? '收起' : '明细'}
            </button>
          </div>
        )}
      </td>
      <td className="var-stab-cell">
        {!focusStability ? (
          <span className="muted">—</span>
        ) : (
          <div
            className="var-stab-wrap"
            title={`${focusVenue ? `${venueLabel(focusVenue)} · ` : ''}${focusStability.sufficient ? `历史均值费差 ${formatFunding(focusStability.meanDiff)} · 方向翻转 ${focusStability.flips} 次 · ` : ''}${focusStability.samples} 个样本`}
          >
            <div className="var-stab-head">
              <span className={`var-stab-badge ${focusStability.grade}`}>{stabilityGradeLabel(focusStability.grade)}</span>
              {directionFlipped ? <span className="var-stab-badge flipped">已反转</span> : null}
            </div>
            <small className="var-screener-sub">
              {focusStability.sufficient
                ? `均 ${formatFunding(focusStability.meanDiff)} · 同向 ${focusStability.sameDirPct !== null ? `${focusStability.sameDirPct.toFixed(0)}%` : '—'}`
                : `${focusStability.samples}点 / ${focusStability.spanHours.toFixed(1)}h`}
            </small>
          </div>
        )}
      </td>
      <td
        className="num var-payback-cell"
        title={focusPayback ? `往返成本 ${formatBps(focusPayback.totalCostBps)}${focusVenue ? ` · ${venueLabel(focusVenue)}` : ''}` : undefined}
      >
        {!focusPayback ? (
          <span className="muted">—</span>
        ) : (
          <>
            <strong className={focusPayback.days !== null && Number.isFinite(focusPayback.days) && focusPayback.days <= 3 ? 'ok' : ''}>
              {formatPayback(focusPayback, paybackBasis)}
            </strong>
            {focusPayback.missingNote ? <small className="var-screener-sub">{focusPayback.missingNote}</small> : null}
          </>
        )}
      </td>
    </tr>
    {isExpanded && expandedFilters && visibleExternalFunding.length > 0 ? (
      <tr className="var-ext-detail-row" data-var-ext-detail={item.ticker}>
        <td colSpan={TABLE_COLUMNS}>
          <LazyBoundary key={item.ticker} what={`${item.symbol} 历史曲线`} className="var-hist-empty err">
            <Suspense fallback={<p className="var-hist-empty">正在加载历史曲线组件…</p>}>
              <VarScreenerHistoryPanel
                item={item}
                visibleExternalFunding={visibleExternalFunding}
                filters={expandedFilters}
                stabilityByVenue={row.stabilityByVenue}
                paybackByVenue={row.paybackByVenue}
                defaultVenue={focusVenue}
                hasNativeSpread={hasNativeSpread}
                statsUnsupported={expandedStatsUnsupported}
                onExpired={onExpired}
              />
            </Suspense>
          </LazyBoundary>
        </td>
      </tr>
    ) : null}
  </Fragment>;
});
export function VarScreenerPage({ hasNativeSpread = true, onExpired }: { hasNativeSpread?: boolean; onExpired: () => void }) {
  const live = useLiveResource<VarScreenerView>(VAR_SCREENER_PATH, {
    intervalMs: VAR_SCREENER_REFRESH_MS,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarScreener,
    retain: varScreenerRetention,
    onExpired,
  });

  const [filters, setFilters] = useState<VarScreenerFilters>(loadVarScreenerFilters);
  const [{ markPrice, reverse: isSortReversed, showAdvanced, showAll }, changeDisplay] = useListFilters('varScreener', {
    markPrice: false, reverse: false, showAdvanced: false, showAll: false,
  });
  const [showHealth, setShowHealth] = useState(false);
  const [expandedTickers, setExpandedTickers] = useState<Set<string>>(() => new Set());
  const deferredQuery = useDeferredValue(filters.query);

  const { data, status, error, receivedAt, cached, refresh } = live;
  const hasData = data !== null;
  const statsEnabled = hasData || needsFundingStatsImmediately(filters);

  const statsLive = useLiveResource<VarScreenerFundingStatsView>(
    `${VAR_SCREENER_FUNDING_STATS_PATH}?window=${filters.historyWindow}`,
    {
      intervalMs: VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
      timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
      parse: parseVarFundingStats,
      retain: varFundingStatsRetention,
      enabled: statsEnabled,
      onExpired,
    },
  );
  const statsUnsupported = statsLive.error instanceof ApiError && statsLive.error.status === 501;
  const fundingStatsData = resolveActiveFundingStats(statsLive.data, filters.historyWindow, statsUnsupported);

  const toggleExpand = useCallback((ticker: string) => {
    setExpandedTickers(prev => {
      const next = new Set(prev);
      if (next.has(ticker)) next.delete(ticker);
      else next.add(ticker);
      return next;
    });
  }, []);

  const updateFilters = (patch: Partial<VarScreenerFilters>) => {
    if (patch.historyWindow && patch.historyWindow !== filters.historyWindow) clearListFilters('varScreener.history');
    setFilters(prev => {
      const next = { ...prev, ...patch };
      saveVarScreenerFilters(next);
      return next;
    });
  };

  const resetFilters = () => {
    clearListFilters('varScreener.history');
    clearListFilters('varScreener.historyVenue');
    const next = { ...DEFAULT_VAR_SCREENER_FILTERS };
    saveVarScreenerFilters(next);
    setFilters(next);
    changeDisplay({ markPrice: false, reverse: false, showAll: false });
    setExpandedTickers(new Set());
  };

  const [coarseNow, setCoarseNow] = useState(() => Date.now());
  useEffect(() => {
    setCoarseNow(Date.now());
    const id = window.setInterval(() => {
      if (!document.hidden) setCoarseNow(Date.now());
    }, 5_000);
    return () => window.clearInterval(id);
  }, [receivedAt]);

  const serverNow = estimateVarScreenerServerNow(data?.rest.at, receivedAt, coarseNow);
  const effectiveFilters = useMemo(
    () => ({ ...filters, query: deferredQuery }),
    [filters, deferredQuery],
  );
  const result = useMemo(
    () => (data ? filterAndRankVarScreener(data, effectiveFilters, serverNow, fundingStatsData) : null),
    [data, effectiveFilters, serverNow, fundingStatsData],
  );

  // 将当前筛选命中的前 20 个开市候选同步给服务端 WS /prices 订阅实时标记价；不随 3 秒轮询中止在途请求。
  const watchSymbols = useMemo(
    () => (result ? selectWatchSymbols(result.rows, data?.pricesWs.limit ?? 20) : []),
    [result, data?.pricesWs.limit],
  );
  const watchKey = watchSymbols.join(',');
  const watchSymbolsRef = useRef<string[]>(watchSymbols);
  watchSymbolsRef.current = watchSymbols;

  useEffect(() => {
    if (!hasData || !watchKey) return;
    let activeController: AbortController | null = null;
    const sendWatch = () => {
      if (activeController) return;
      const controller = new AbortController();
      activeController = controller;
      void api(VAR_SCREENER_WATCH_PATH, {
        body: { symbols: watchSymbolsRef.current },
        signal: controller.signal,
        timeoutMs: 8_000,
      }).catch(() => { /* 关注列表同步失败不影响界面显示 */ }).finally(() => {
        if (activeController === controller) activeController = null;
      });
    };

    const delayTimer = setTimeout(sendWatch, 450);
    const renewTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') sendWatch();
    }, WATCH_RENEW_MS);

    return () => {
      clearTimeout(delayTimer);
      clearInterval(renewTimer);
      activeController?.abort();
      activeController = null;
    };
  }, [hasData, watchKey]);

  const statusInfo = data ? marketStatusWsText(data) : null;
  const pricesInfo = data ? pricesWsText(data) : null;
  const extFundingInfo = data ? externalFundingStatusText(data) : null;
  const histFundingInfo = data
    ? fundingHistoryStatusText(data.fundingHistory, statsUnsupported ? null : (statsLive.error?.message ?? null), statsUnsupported)
    : null;
  const failedExtVenues = data?.externalFunding.source === 'public_rest'
    ? data.externalFunding.venues.filter(v => v.error !== null)
    : [];
  const syncingCached = cached === true && status !== 'ready';
  const showCachedSyncBanner = syncingCached && (receivedAt === null || coarseNow - receivedAt > VAR_SCREENER_REFRESH_MS * 2);
  const localRestStale = isVarScreenerRestStale(data, receivedAt, coarseNow);
  const restStale = data?.rest.stale === true || localRestStale || status === 'offline' || error !== null;
  type TableSortCol = SortMode | 'markPrice';
  const naturalDirOf = (col: TableSortCol): 'descending' | 'ascending' =>
    col === 'oiAsc' || col === 'spreadAsc' || col === 'paybackAsc' ? 'ascending' : 'descending';
  const activeSortCol: TableSortCol = markPrice ? 'markPrice' : filters.sort;
  const headerSort = markPrice || isSortReversed;
  const sortLabel = (col: TableSortCol, reverse = false) => {
    const name = col === 'markPrice' ? '标记价' : SORT_NAMES[col];
    const ascending = (naturalDirOf(col) === 'ascending') !== reverse;
    const order = col === 'paybackAsc' ? (ascending ? '快→慢' : '慢→快') : (ascending ? '低→高' : '高→低');
    return `${name}（${order}）`;
  };

  const sortedRows = useMemo(() => {
    if (!result) return [];
    const base = result.rows;
    if (activeSortCol === 'markPrice') {
      const priceOf = (r: VarScreenerRow): number | null => {
        const live = r.item.livePrice.state === 'live' && r.item.livePrice.markPrice !== null;
        const p = live ? r.item.livePrice.markPrice : r.item.markPrice;
        return p !== null && Number.isFinite(p) ? p : null;
      };
      return [...base].sort((a, b) => {
        const pa = priceOf(a), pb = priceOf(b);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1;
        if (pb === null) return -1;
        return isSortReversed ? pa - pb : pb - pa;
      });
    }
    if (!isSortReversed) return base;
    const hasVal = (r: VarScreenerRow): boolean => {
      switch (activeSortCol) {
        case 'score': return r.score !== null && Number.isFinite(r.score);
        case 'oiAsc': return r.oi !== null && Number.isFinite(r.oi);
        case 'spreadAsc': return r.spread !== null && Number.isFinite(r.spread);
        case 'volumeDesc': return r.item.volume24hUsd !== null && Number.isFinite(r.item.volume24hUsd);
        case 'fundingAbsDesc': return r.item.fundingAnnualized !== null && Number.isFinite(r.item.fundingAnnualized);
        case 'fundingGapDesc': return r.bestFundingGap !== null && Number.isFinite(r.bestFundingGap.absGapAnnualized);
        case 'stabilityDesc': return r.focusStability !== null && r.focusStability.grade !== 'insufficient';
        case 'paybackAsc': return r.focusPayback !== null && r.focusPayback.hours !== null && Number.isFinite(r.focusPayback.hours);
        case 'histGapDesc': return r.focusStability !== null && r.focusStability.sufficient && r.focusStability.meanDiff !== null;
      }
    };
    const valid: VarScreenerRow[] = [];
    const tail: VarScreenerRow[] = [];
    for (const r of base) {
      if (hasVal(r)) valid.push(r);
      else tail.push(r);
    }
    valid.reverse();
    return [...valid, ...tail];
  }, [result, activeSortCol, isSortReversed]);

  const visibleRows = showAll ? sortedRows : sortedRows.slice(0, PAGE_LIMIT);

  const restInfo: { text: string; tone: StatusTone } | null = data
    ? data.rest.at
      ? { text: `统计更新 ${clock(data.rest.at)}`, tone: restStale || syncingCached || data.rest.error ? 'warn' : 'ok' }
      : { text: '统计 等待首轮', tone: restStale || data.rest.error ? 'warn' : 'muted' }
    : null;
  const healthParts = restInfo && statusInfo && pricesInfo && extFundingInfo && histFundingInfo ? [
    { key: 'rest', label: '统计', core: true, ...restInfo },
    { key: 'status-ws', label: '开休市', core: true, ...statusInfo },
    { key: 'prices-ws', label: '实时价', ...pricesInfo },
    { key: 'ext-funding', label: '他所费率', ...extFundingInfo },
    { key: 'hist-funding', label: '历史资金费', ...histFundingInfo },
  ] : null;
  const health = healthParts ? summarizeScreenerHealth(healthParts) : null;
  const advancedCount = advancedFilterCount(filters);
  const ariaSortOf = (col: TableSortCol): 'ascending' | 'descending' | 'none' => {
    if (activeSortCol !== col) return 'none';
    const nat = naturalDirOf(col);
    return isSortReversed ? (nat === 'descending' ? 'ascending' : 'descending') : nat;
  };
  const handleHeaderSort = (col: TableSortCol) => {
    changeDisplay({ markPrice: col === 'markPrice', reverse: col === activeSortCol && !isSortReversed });
    if (col !== 'markPrice' && col !== filters.sort) updateFilters({ sort: col });
  };
  const sortTh = (col: TableSortCol, label: string, num = true) => {
    const active = activeSortCol === col;
    const dir = ariaSortOf(col);
    const arrow = active ? (dir === 'descending' ? '↓' : '↑') : '↕';
    return (
      <th className={num ? 'num' : undefined} aria-sort={dir}>
        <button type="button" className={`var-screener-th-btn${active ? ' active' : ''}`} onClick={() => handleHeaderSort(col)}>
          {label} <span aria-hidden="true">{arrow}</span>
        </button>
      </th>
    );
  };

  return <section className="panel var-screener-panel" aria-label="Var 标的筛选" data-var-screener>
    <div className="section-head">
      <h1>Var 标的筛选</h1>
      <div className="var-screener-statuses">
        {health ? <button
          type="button"
          className={`connection var-screener-health ${toneClass(health.tone)}`}
          aria-expanded={showHealth}
          aria-controls={showHealth ? 'vs-health' : undefined}
          data-var-health
          onClick={() => setShowHealth(prev => !prev)}
        >
          <i />{health.text}{data?.rest.at ? ` · ${clock(data.rest.at)}` : ''}
        </button> : null}
        <button type="button" className="button secondary" data-slot="button" onClick={() => { void refresh(); void statsLive.refresh(); }}>刷新</button>
      </div>
    </div>

    {showHealth && healthParts ? <div className="var-screener-health-list" id="vs-health">
      {healthParts.map(part => (
        <span key={part.key} className={`connection ${toneClass(part.tone)}`} data-var-health-part={part.key}>
          <i />{part.text}
        </span>
      ))}
    </div> : null}

    {error && data ? <p className="panel-note err">页面拉取失败：{error.message}（停留在 {clock(receivedAt)}）</p> : null}
    {!error && data && status === 'offline' ? (
      <p className="panel-note err">网络离线（当前展示 {clock(receivedAt)} 快照）</p>
    ) : showCachedSyncBanner && !error && data ? (
      <p className="panel-note">正在后台同步最新快照（当前展示 {clock(receivedAt)} 缓存）…</p>
    ) : null}
    {data?.rest.error ? <p className="panel-note err">统计源异常：{data.rest.error}{data.rest.at ? '（保留上一轮数据）' : ''}</p> : null}
    {statsUnsupported ? <p className="panel-note">当前行情服务版本暂不支持历史资金费统计，主筛选与即时回本估算仍可正常使用。</p> : null}
    {data?.fundingHistory?.error ? <p className="panel-note err">历史资金费库提示：{data.fundingHistory.error}</p> : null}
    {failedExtVenues.length > 0
      ? <p className="panel-note">部分公开交易所资金费率受限（{failedExtVenues.map(v => `${v.name}：${v.error}`).join('；')}）；若已开启行情监控永续采集，将自动复用 11 家交易所实时流。</p>
      : null}
    {data && filters.basis === 'median24h' && data.history.totalSnapshots < 3
      ? <p className="panel-note">24h 内存滚动统计正在积累（当前统计轮询 {data.history.totalSnapshots} 次），样本较少时中位数会接近最新快照。</p>
      : null}

    {!data ? (
      status === 'error' || status === 'offline'
        ? <StatePanel kind="error" title="读取 Var 标的筛选失败" detail={error?.message ?? '网络离线'} />
        : <StatePanel kind="loading" title="正在拉取 Variational 全量统计与 WS 状态…" />
    ) : !result ? null : <>
      <div className="var-screener-kpis">
        <div className="var-screener-kpi">
          <span>命中标的</span>
          <strong>{result.rows.length}<em> / {data.items.length}</em></strong>
          <small>中位点差 {formatBps(result.medianSpreadBps)} · 中位 OI {formatUsd(result.medianOiUsd)}</small>
        </div>
        <div className="var-screener-kpi">
          <span>最快点差回本</span>
          <strong>{result.fastestPayback ? formatPayback(result.fastestPayback.payback, filters.paybackBasis) : '—'}</strong>
          <small>{result.fastestPayback ? result.fastestPayback.symbol : '暂无可估算的配对'}</small>
        </div>
        <div className="var-screener-kpi">
          <span>最大跨所费差</span>
          <strong>{result.topFundingGap ? formatFundingGap(result.topFundingGap.gap.absGapAnnualized) : '—'}</strong>
          <small>
            {result.topFundingGap
              ? `${result.topFundingGap.symbol} · ${fundingGapDirectionText(result.topFundingGap.gap.direction, result.topFundingGap.gap.venue, true)}`
              : '暂无可比的他所费率'}
          </small>
        </div>
        <div className="var-screener-kpi">
          <span>资费较稳以上</span>
          <strong>{result.stableCount}</strong>
          <small>{filters.historyWindow} 窗口 · 有他所费率 {result.matchedExternalCount}</small>
        </div>
      </div>

      <div className="var-screener-controls">
        <div className="var-screener-row">
          <div className="var-screener-field var-screener-search">
            <label htmlFor="vs-query">搜索</label>
            <input
              id="vs-query"
              type="search"
              data-slot="input"
              value={filters.query}
              onChange={event => updateFilters({ query: event.target.value })}
              placeholder="标的或名称，如 MCD 黄金"
            />
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-sort">排序</label>
            <select
              id="vs-sort"
              value={headerSort ? 'header' : filters.sort}
              onChange={event => {
                if (event.target.value === 'header') return;
                changeDisplay({ markPrice: false, reverse: false });
                updateFilters({ sort: event.target.value as SortMode });
              }}
            >
              {headerSort && <option value="header" disabled>{sortLabel(activeSortCol, isSortReversed)}</option>}
              {(Object.keys(SORT_NAMES) as SortMode[]).map(col => <option key={col} value={col}>{sortLabel(col)}</option>)}
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-category">资产类别</label>
            <select
              id="vs-category"
              value={filters.category}
              onChange={event => updateFilters({ category: event.target.value as 'all' | AssetCategory })}
            >
              <option value="all">全部类别</option>
              {(Object.keys(CATEGORY_LABELS) as AssetCategory[]).map(cat => (
                <option key={cat} value={cat}>{CATEGORY_LABELS[cat]}</option>
              ))}
            </select>
          </div>

          <div className="var-screener-field">
            <label htmlFor="vs-ext-venue">他所资金费</label>
            <select
              id="vs-ext-venue"
              value={filters.externalVenue}
              onChange={event => updateFilters({ externalVenue: event.target.value })}
            >
              <option value="all">全部标的</option>
              <option value="any">仅有他所费率</option>
              {EXTERNAL_VENUE_IDS.map(id => (
                <option key={id} value={id}>{venueLabel(id)}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="var-screener-thresholds">
          <NumberField
            id="vs-max-oi" label="总 OI ≤（USDC）" value={filters.maxOiUsd} placeholder="不限" inline
            min={0} step={1000} presets={OI_PRESETS} onChange={maxOiUsd => updateFilters({ maxOiUsd })}
          />
          <NumberField
            id="vs-max-spread" label="点差 ≤（bp）" value={filters.maxSpreadBps} placeholder="不限" inline
            min={0} step={0.5} presets={SPREAD_PRESETS} onChange={maxSpreadBps => updateFilters({ maxSpreadBps })}
          />
        </div>

        <div className="var-screener-toggles">
          <label className="var-screener-check">
            <input
              type="checkbox"
              checked={filters.onlyOpen}
              onChange={event => updateFilters({ onlyOpen: event.target.checked })}
            />
            仅看开市
          </label>
          <button
            type="button"
            className={`var-screener-more-btn${advancedCount > 0 ? ' active' : ''}`}
            aria-expanded={showAdvanced}
            aria-controls={showAdvanced ? 'vs-advanced' : undefined}
            data-var-advanced-toggle
            onClick={() => changeDisplay({ showAdvanced: !showAdvanced })}
          >
            {showAdvanced ? '收起更多筛选' : '更多筛选'}{advancedCount > 0 ? `（已设 ${advancedCount} 项）` : ''}
          </button>
          <button type="button" className="button secondary var-screener-reset" data-slot="button" onClick={resetFilters}>
            恢复默认
          </button>
        </div>

        {showAdvanced ? <div className="var-screener-advanced" id="vs-advanced">
          <div className="var-screener-row">
            <Seg label="点差档位" options={SPREAD_TIER_OPTIONS} value={filters.spreadTier} onChange={spreadTier => updateFilters({ spreadTier })} />
            <Seg label="统计口径" options={BASIS_OPTIONS} value={filters.basis} onChange={basis => updateFilters({ basis })} />
            <Seg label="历史资金费窗口" options={WINDOW_OPTIONS} value={filters.historyWindow} onChange={historyWindow => updateFilters({ historyWindow })} />
            <Seg label="回本收益口径" options={PAYBACK_BASIS_OPTIONS} value={filters.paybackBasis} onChange={paybackBasis => updateFilters({ paybackBasis })} />
            <Seg label="外所成本方式" options={EXEC_MODE_OPTIONS} value={filters.extExecMode} onChange={extExecMode => updateFilters({ extExecMode })} />
          </div>
          <div className="var-screener-row">
            <div className="var-screener-field">
              <label htmlFor="vs-contract">合约类型</label>
              <select
                id="vs-contract"
                value={filters.contractType}
                onChange={event => updateFilters({ contractType: event.target.value as 'all' | ContractType })}
              >
                <option value="all">全部类型</option>
                <option value="perpetual">永续（PERP）</option>
                <option value="swap">差价（SWAP）</option>
              </select>
            </div>
            <div className="var-screener-field">
              <label htmlFor="vs-stability">资费稳定度</label>
              <select
                id="vs-stability"
                value={filters.stabilityFilter}
                onChange={event => updateFilters({ stabilityFilter: event.target.value as StabilityFilter })}
              >
                <option value="all">全部稳定度</option>
                <option value="sufficient">仅样本充足</option>
                <option value="medium_plus">较稳及以上</option>
                <option value="high">仅高稳</option>
              </select>
            </div>
            <NumberField
              id="vs-min-oi" label="总 OI 下限（USDC）" value={filters.minOiUsd} placeholder="0"
              min={0} step={100} onChange={minOiUsd => updateFilters({ minOiUsd })}
            />
            <NumberField
              id="vs-min-vol" label="最低 24h 成交（USDC）" value={filters.minVolume24hUsd} placeholder="不限"
              min={0} step={1000} onChange={minVolume24hUsd => updateFilters({ minVolume24hUsd })}
            />
          </div>
          <div className="var-screener-toggles">
            <NumberField
              id="vs-max-payback" label="回本 ≤（天）" value={filters.maxPaybackDays} placeholder="不限" inline
              min={0.01} max={365} step={0.5} presets={PAYBACK_PRESETS} parse={parsePaybackDaysInput}
              onChange={maxPaybackDays => updateFilters({ maxPaybackDays })}
            />
            <label className="var-screener-check">
              <input
                type="checkbox"
                checked={filters.hideStale}
                onChange={event => updateFilters({ hideStale: event.target.checked })}
              />
              过滤陈旧/异常报价（&gt;10m 或负深度）
            </label>
            <label className="var-screener-check">
              <input
                type="checkbox"
                checked={filters.onlyLive}
                onChange={event => updateFilters({ onlyLive: event.target.checked })}
              />
              仅看 WS 实时价
            </label>
          </div>
        </div> : null}
      </div>

      {visibleRows.length === 0 ? (
        <TableEmpty>
          {data.items.length === 0
            ? '正在等待首批统计数据…'
            : '当前 OI 与点差门槛下没有命中标的，可适当放宽上限或切换口径。'}
        </TableEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data var-screener-table" aria-label="Var 双低筛选结果">
            <thead>
              <tr>
                <th>标的</th>
                {sortTh('score', '双低分')}
                {sortTh('oiAsc', '总 OI')}
                {sortTh('spreadAsc', `点差（${filters.spreadTier === 'base' ? 'Base' : filters.spreadTier}）`)}
                {sortTh('volumeDesc', '24h 成交')}
                {sortTh('markPrice', '标记价')}
                {sortTh('fundingAbsDesc', 'Var 费率')}
                {sortTh('fundingGapDesc', '跨所费差', false)}
                {sortTh('stabilityDesc', `稳定度（${filters.historyWindow}）`, false)}
                {sortTh('paybackAsc', '点差回本')}
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row, idx) => {
                const isExpanded = expandedTickers.has(row.item.ticker);
                return <VarScreenerTableRow
                  key={row.item.ticker}
                  row={row}
                  rank={idx + 1}
                  serverNow={serverNow}
                  paybackBasis={filters.paybackBasis}
                  hasNativeSpread={hasNativeSpread}
                  isExpanded={isExpanded}
                  expandedFilters={isExpanded ? filters : null}
                  expandedStatsUnsupported={isExpanded ? statsUnsupported : false}
                  onToggleExpand={toggleExpand}
                  onExpired={onExpired}
                />;
              })}
            </tbody>
          </table>
        </div>
      )}

      {result.rows.length > PAGE_LIMIT ? (
        <div className="var-screener-more">
          <span className="muted">当前显示前 {visibleRows.length} / {result.rows.length} 条</span>
          <button type="button" className="button secondary" data-slot="button" onClick={() => changeDisplay({ showAll: !showAll })}>
            {showAll ? `收起到前 ${PAGE_LIMIT} 条` : `显示全部 ${result.rows.length} 条`}
          </button>
        </div>
      ) : null}

      <details className="var-screener-foot">
        <summary>口径说明</summary>
        <p>
          双低分 = 100 − (OI 全市场分位 + 点差全市场分位) / 2，仅在开市且有效报价池内计算；单标的 OI 为交易者多空之和。历史资金费按 15 分钟桶持久化保留 8 天（开启行情监控永续采集时 24×7 连续采样 11 所；未开启时仅页面查看期间采 4 所公开接口）。点差回本 = 双边摩擦成本（Var 点差 + 外所点差 + 2×外所吃单费，挂单 0 费模式仅计 Var 点差）÷（年化费差 / 8760）；缺外所点差或费率时前缀「≥」并标明口径，历史均值口径仅在样本充足时计算。各单元格悬停可看分位、多空 OI、三档点差与成本拆解。
        </p>
      </details>
    </>}
  </section>;
}
