// 跨所资金费套利监控（#/funding-arb 与 #/funding-arb/<crypto|equity>/<SYMBOL>，docs/funding-arb.md）。
// - 独立懒加载模块 + 独立 funding-arb.css（零首屏增重）；
// - 零内联 style=、零 <script>、严格 CSP 兼容；
// - 公共行情与私有持仓分开读取，自动规则只传递草稿，预览和确认留在原生执行页。
import './funding-arb.css';
import {
  BellRing,
  ExternalLink,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  FundingArbCategory,
  FundingArbExecMode,
  FundingArbOpportunityRow,
  FundingArbPaybackBasis,
  FundingArbRefreshResult,
  FundingArbSortKey,
  FundingArbStabilityFilter,
  FundingArbStateQuery,
  FundingArbStateView,
  FundingArbStrategyFilter,
  FundingArbVarTier,
  FundingArbVenueId,
  FundingArbWindow,
  WatchlistPairEvalView,
} from '../../../src/funding-arb/types.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY,
  FUNDING_ARB_BASIS_LABEL as BASIS_LABEL,
  FUNDING_ARB_CURATED_EXCLUDE_VENUES,
  FUNDING_ARB_VENUES,
} from '../../../src/funding-arb/types.ts';
import { api, ApiError } from '../api.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { BackfillPanel } from './FundingArbBackfill.tsx';
import { dollars, DraftButton, estimateExpired, ReturnCell, ScenarioControls, TrackingPanel, Trend } from './FundingArbReturns.tsx';
import {
  historySourceLabel,
  isClearableReadError,
  paybackLabel,
  stabilityCountText,
  stabilityLabel,
  stabilitySourceText,
  WatchlistEditor,
  type PendingLegs,
} from './FundingArbShared.tsx';
import {
  applyFundingArbPreset,
  buildFundingArbStatePath,
  CURATED_FUNDING_ARB_QUERY,
  draftFromOpportunity,
  draftFromWatchlistRecord,
  fmtAge,
  fmtAnnPct,
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtDateTime,
  fmtDays,
  fmtFundamentalsLabel,
  fmtInterval,
  fmtPctDirect,
  fmtStdAnnPct,
  FUNDING_ARB_POLL_MS,
  FUNDING_ARB_READ_TIMEOUT_MS,
  FUNDING_ARB_REFRESH_PATH,
  FUNDING_ARB_WATCHLIST_DELETE_PATH,
  FUNDING_ARB_WATCHLIST_SAVE_PATH,
  fundingArbDetailHash,
  fundingArbNativeHref,
  isCoreFundingArbVenueId,
  isCuratedFundingArbPreset,
  loadFundingArbPrefs,
  loadFundingArbSection,
  fundingArbSearch,
  parseFundingArbNumberFilter,
  parseWatchlistDraft,
  saveFundingArbPrefs,
  saveFundingArbSection,
  scenarioValues,
  stabilityGradeTone,
  STRATEGY_FILTER_OPTIONS,
  strategyScenarioValues,
  venueLabel,
  watchlistStatusLabel,
  type FundingArbSection,
  type WatchlistFormDraft,
} from './funding-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { useListFilters } from '../shared/use-list-filters.ts';

const FundingArbAlertsPanel = lazy(() => import('./FundingArbAlertsPanel.tsx').then(m => ({ default: m.FundingArbAlertsPanel })));
const FundingArbMultiLeg = lazy(() => import('./FundingArbMultiLeg.tsx').then(m => ({ default: m.FundingArbMultiLeg })));
const FundingArbPortfolio = lazy(() => import('./FundingArbPortfolio.tsx').then(m => ({ default: m.FundingArbPortfolio })));
const FundingArbDetailViewPanel = lazy(() => import('./FundingArbDetailViewPanel.tsx').then(m => ({ default: m.FundingArbDetailViewPanel })));

const lazyFundingArb = (what: string, node: ReactNode) => (
  <LazyBoundary what={what} className="notice">
    <Suspense fallback={<StatePanel kind="loading" title={`正在加载${what}…`} />}>{node}</Suspense>
  </LazyBoundary>
);

const FILTER_DEBOUNCE_MS = 250;

interface Props {
  assetKey: string | null;
  hasNativeSpread: boolean;
  onExpired: () => void;
}

function StrategyBadges({ row }: { row: FundingArbOpportunityRow }) {
  return (
    <>
      {row.dualPositive ? <span className="funding-arb-badge ok">双边同收</span> : null}
      {row.varZeroRwa ? <span className="funding-arb-badge accent">Var 0% RWA</span> : null}
      {row.spotPerp ? (
        <span className="funding-arb-badge info">
          {row.longVenue === 'hl-staked' ? 'HL 质押期现' : 'HL 91/9 期现'}
        </span>
      ) : null}
    </>
  );
}

function StrategySummaryLine({ row }: { row: FundingArbOpportunityRow }) {
  if (row.dualPositive && row.dualPositiveMetrics) {
    const m = row.dualPositiveMetrics;
    return (
      <span className="funding-arb-cell-sub funding-arb-pos">
        双收：多 {fmtAnnPct(m.longReceiveAnn)} + 空 {fmtAnnPct(m.shortReceiveAnn)} · 扣费净年化 {fmtAnnPct(m.netAprAfterFriction)}
      </span>
    );
  }
  if (row.varZeroRwa && row.varZeroRwaMetrics) {
    const m = row.varZeroRwaMetrics;
    return (
      <span className="funding-arb-cell-sub">
        纯资费扣费 {fmtAnnPct(m.netAprAfterFriction)} · RFQ {fmtBps(m.rfqSpreadBps)} · 0 补贴
      </span>
    );
  }
  if (row.spotPerp && row.spotPerpMetrics) {
    const m = row.spotPerpMetrics;
    return (
      <span className="funding-arb-cell-sub funding-arb-pos">
        {m.perpLeverage}x 空腿 ({m.spotSharePct.toFixed(1)}% 现 + {m.spotUsdcBufferPct}% 盾) · 净资本 APR {fmtAnnPct(m.netCapitalApr)}
      </span>
    );
  }
  return null;
}

/** 两腿 24h 成交量与持仓量。只有当页前列、自选与详情会读取，其余行留空。 */
function LiquidityLine({ row }: { row: FundingArbOpportunityRow }) {
  const l = row.liquidity;
  const meta = row.liquidityMeta;
  if (!l || [l.longVolume24hUsd, l.shortVolume24hUsd, l.longOpenInterestUsd, l.shortOpenInterestUsd].every(v => v === null)) {
    return meta?.passedByVolumeFallback
      ? <span className="funding-arb-badge info">OI 未披露·按量核验</span>
      : null;
  }
  const thin = l.notionalPctOfVolume !== null && l.notionalPctOfVolume > 1;
  const fmtLegOi = (val: number | null, supported: boolean | undefined) => (
    val !== null ? fmtCompactUsd(val) : (supported === false ? '未披露' : '—')
  );
  return (
    <>
      <span className="funding-arb-cell-sub">
        24h 量 {fmtCompactUsd(l.longVolume24hUsd)} / {fmtCompactUsd(l.shortVolume24hUsd)} · OI {fmtLegOi(l.longOpenInterestUsd, meta?.longOiSupported)} / {fmtLegOi(l.shortOpenInterestUsd, meta?.shortOiSupported)}
      </span>
      {meta?.passedByVolumeFallback ? (
        <span className="funding-arb-badge info">OI 未披露·按量核验</span>
      ) : null}
      {thin ? (
        <span className="funding-arb-cell-sub funding-arb-warn">金额占较小一腿 24h 量 {l.notionalPctOfVolume!.toFixed(1)}%</span>
      ) : null}
    </>
  );
}

function WatchlistCard({
  item,
  historyWindow,
  hasNativeSpread,
  storageAvailable,
  deletingId,
  confirmDeleteId,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onOpenDetail,
}: {
  item: WatchlistPairEvalView;
  historyWindow: FundingArbWindow;
  hasNativeSpread: boolean;
  storageAvailable: boolean;
  deletingId: string | null;
  confirmDeleteId: string | null;
  onEdit: (draft: WatchlistFormDraft) => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
  onOpenDetail: (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId) => void;
}) {
  const { record, opportunity: opp, betterLeg, status, statusNote } = item;
  const nativeHref = hasNativeSpread ? fundingArbNativeHref(opp) : null;
  const isConfirming = confirmDeleteId === record.id;
  const statusTone = status === 'ok' ? 'ok' : status === 'closed' ? 'warn' : 'err';

  return (
    <article className="funding-arb-watch-card">
      <div className="funding-arb-watch-top">
        <div className="funding-arb-pair-label">
          <a
            href={fundingArbDetailHash(record.assetKey)}
            onClick={() => onOpenDetail(record.assetKey, record.longVenue, record.shortVenue)}
          >
            <strong>{record.symbol}</strong>
          </a>
          <span className="funding-arb-badge">{record.category === 'equity' ? '股票' : '加密'}</span>
          <span className="funding-arb-leg-tag">
            多 <strong>{venueLabel(record.longVenue)}</strong> / 空 <strong>{venueLabel(record.shortVenue)}</strong>
          </span>
          <span className={`funding-arb-badge ${statusTone}`}>{watchlistStatusLabel(status)}</span>
          {opp ? <StrategyBadges row={opp} /> : null}
          {opp?.stability?.directionFlipped ? (
            <span className="funding-arb-badge err">方向已反转</span>
          ) : null}
          {!record.alertEnabled ? <span className="funding-arb-badge">告警已静音</span> : null}
        </div>
        <div className="funding-arb-row-actions">
          <a
            className="funding-arb-mini-btn accent"
            href={fundingArbDetailHash(record.assetKey)}
            onClick={() => onOpenDetail(record.assetKey, record.longVenue, record.shortVenue)}
          >
            详情与走势
          </a>
          {nativeHref ? (
            <a className="funding-arb-mini-btn" href={nativeHref}>
              <ExternalLink size={12} aria-hidden="true" />
              原生套利
            </a>
          ) : null}
          <button
            type="button"
            className="funding-arb-mini-btn"
            disabled={!storageAvailable}
            onClick={() => onEdit(draftFromWatchlistRecord(record))}
          >
            编辑
          </button>
          {isConfirming ? (
            <>
              <button
                type="button"
                className="funding-arb-mini-btn danger"
                disabled={deletingId === record.id}
                onClick={() => onConfirmDelete(record.id)}
              >
                {deletingId === record.id ? '删除中…' : '确认移除'}
              </button>
              <button type="button" className="funding-arb-mini-btn" onClick={onCancelDelete}>取消</button>
            </>
          ) : (
            <button
              type="button"
              className="funding-arb-mini-btn danger"
              disabled={!storageAvailable}
              onClick={() => onRequestDelete(record.id)}
              aria-label={`移除自选 ${record.symbol}`}
            >
              <Trash2 size={12} aria-hidden="true" />
              移除
            </button>
          )}
        </div>
      </div>

      {statusNote ? <p className="muted">{statusNote}</p> : null}

      <div className="funding-arb-watch-metrics">
        <div className="funding-arb-watch-metric">
          <span>实时净年化 / 8h</span>
          <strong className={opp && opp.netAnn < 0 ? 'funding-arb-neg' : 'funding-arb-pos'}>
            {opp ? `${fmtAnnPct(opp.netAnn)} · ${fmtPctDirect(opp.rate8hPct, true, 4)}` : '—'}
          </strong>
        </div>
        <div className="funding-arb-watch-metric">
          <span>净年化历史均值（{historyWindow}）</span>
          <strong>{opp ? `${fmtAnnPct(opp.historyMeanAnn)} · ${historySourceLabel(opp)}` : '—'}</strong>
          {opp ? <span>{opp.stability?.sufficient ? `${stabilitySourceText(opp)} · ` : ''}{stabilityLabel(opp)}</span> : null}
        </div>
        <div className="funding-arb-watch-metric">
          <span>实时开 / 平盘口价差</span>
          <strong>
            {opp
              ? `${fmtBps(opp.book.openSpreadBps, true)} / ${fmtBps(opp.book.closeSpreadBps, true)}`
              : '—'}
          </strong>
        </div>
        <div className="funding-arb-watch-metric">
          <span>往返成本 / 预计回本</span>
          <strong>
            {opp
              ? `${fmtBps(opp.cost.roundTripBps, false)} · ${fmtDays(opp.cost.paybackDays)}${opp.cost.complete ? '' : ' (未齐)'}`
              : '—'}
          </strong>
          {opp ? <span>{paybackLabel(opp)}</span> : null}
        </div>
      </div>
      {opp ? <div className="funding-arb-cell-stack"><LiquidityLine row={opp} /></div> : null}

      {betterLeg ? (
        <div className="funding-arb-better-banner">
          <span>
            <strong>发现更优腿：</strong>
            多 {venueLabel(betterLeg.targetLongVenue)} / 空 {venueLabel(betterLeg.targetShortVenue)}
            {' · '}按{BASIS_LABEL[betterLeg.liftBasis]}，年化提升 <strong className="funding-arb-pos">{fmtAnnPct(betterLeg.liftAnn, true)}</strong>
            {' '}（切换成本 {fmtBps(betterLeg.switchCostBps, false)}，预计 {fmtDays(betterLeg.switchPaybackDays)} 回本）
          </span>
          <a
            className="funding-arb-mini-btn active"
            href={fundingArbDetailHash(record.assetKey)}
            onClick={() => onOpenDetail(record.assetKey, betterLeg.targetLongVenue, betterLeg.targetShortVenue)}
          >
            切换查看详情
          </a>
        </div>
      ) : null}

      {(record.note || record.minGapAnnPct !== null || record.openSpreadTargetBps !== null || record.closeSpreadTargetBps !== null) ? (
        <div className="funding-arb-cell-sub">
          {record.note ? `备注：${record.note}` : ''}
          {record.minGapAnnPct !== null ? ` · 收窄线 ${record.minGapAnnPct}%` : ''}
          {record.openSpreadTargetBps !== null ? ` · 开仓目标 ≥ ${record.openSpreadTargetBps} bp` : ''}
          {record.closeSpreadTargetBps !== null ? ` · 平仓目标 ≥ ${record.closeSpreadTargetBps} bp` : ''}
        </div>
      ) : null}
    </article>
  );
}

const FundingArbOpportunityTableRow = memo(function FundingArbOpportunityTableRow({
  row, historyWindow, hasNativeSpread, storageAvailable, now, stale, onOpenDetail, onWatchRow,
}: {
  row: FundingArbOpportunityRow;
  historyWindow: FundingArbWindow;
  hasNativeSpread: boolean;
  storageAvailable: boolean;
  now: number;
  stale: boolean;
  onOpenDetail: (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId) => void;
  onWatchRow: (row: FundingArbOpportunityRow) => void;
}) {
  const nativeHref = hasNativeSpread ? fundingArbNativeHref(row) : null;
  const fundLabel = fmtFundamentalsLabel(row.fundamentals);
  const stdLabel = fmtStdAnnPct(row.stability?.stdDiff);
  const showSampled7dBadge = historyWindow === '30d' && row.stability?.source === 'sampled';
  return (
    <tr>
      <td>
        <div className="funding-arb-cell-stack">
          <div className="funding-arb-pair-label">
            <a
              href={fundingArbDetailHash(row.assetKey)}
              onClick={() => onOpenDetail(row.assetKey, row.longVenue, row.shortVenue)}
            >
              <strong>{row.symbol}</strong>
            </a>
            <span className="funding-arb-badge">
              {row.category === 'equity' ? '股票' : '加密'}
            </span>
            <StrategyBadges row={row} />
            {row.anyClosed ? <span className="funding-arb-badge warn">休市</span> : null}
            {(row.longScaled || row.shortScaled) ? <span className="funding-arb-badge warn">倍率</span> : null}
          </div>
          <span className="funding-arb-cell-sub">
            {fundLabel ? `${fundLabel} · ` : ''}{row.venueCount} 家在线
          </span>
        </div>
      </td>
      <td>
        <div className="funding-arb-cell-stack">
          <span>
            多 <strong>{venueLabel(row.longVenue)}</strong> ({fmtAnnPct(row.longAnn)})
          </span>
          <span>
            空 <strong>{venueLabel(row.shortVenue)}</strong> ({fmtAnnPct(row.shortAnn)})
          </span>
          <span className="funding-arb-cell-sub">
            周期 {fmtInterval(row.longIntervalHours)} / {fmtInterval(row.shortIntervalHours)}
          </span>
          <span className="funding-arb-cell-sub">
            多 {fmtCountdown(row.longNextFundingAt, now)} · 空 {fmtCountdown(row.shortNextFundingAt, now)}
          </span>
          <StrategySummaryLine row={row} />
          <LiquidityLine row={row} />
        </div>
      </td>
      <td className="funding-arb-net"><ReturnCell row={row} now={now} stale={stale}/></td>
      <td className="num">
        <div className="funding-arb-cell-stack">
          <strong className={row.netAnn >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}>
            {fmtAnnPct(row.netAnn)}
          </strong>
          <span className="funding-arb-cell-sub">
            8h {fmtPctDirect(row.rate8hPct, true, 4)} · 日 {fmtBps(row.dailyBps, true)}
          </span>
        </div>
      </td>
      <td>
        <div className="funding-arb-cell-stack">
          <div className="funding-arb-pair-label">
            <span className="mono">{fmtAnnPct(row.historyMeanAnn)}</span>
            {row.historySource === null && row.settledStatus === 'pending' ? (
              <span className="funding-arb-badge info">{historySourceLabel(row)}</span>
            ) : (
              <span className="funding-arb-cell-sub">{historySourceLabel(row)}</span>
            )}
            {row.historyAsOf != null ? (
              <span className="funding-arb-cell-sub">截至 {fmtDateTime(row.historyAsOf)}</span>
            ) : null}
          </div>
          <div className="funding-arb-pair-label">
            <span className={`funding-arb-badge ${stabilityGradeTone(row.stability?.grade)}`}>
              {stabilityLabel(row)}
            </span>
            {showSampled7dBadge ? <span className="funding-arb-badge info">7d采样</span> : null}
            {row.stability ? (
              <span className="funding-arb-cell-sub">
                {stdLabel ? `${stdLabel} · ` : ''}
                同向 {row.stability.sameDirPct !== null ? `${row.stability.sameDirPct.toFixed(0)}%` : '—'}
                {' · '}翻转 {row.stability.flips} · {stabilityCountText(row)}
              </span>
            ) : null}
            {row.stability?.directionFlipped ? (
              <span className="funding-arb-badge err">已反转</span>
            ) : null}
            {row.stability?.shortSample && <span className="funding-arb-badge warn">短样本</span>}
          </div>
          <Trend row={row} />
        </div>
      </td>
      <td className="num">
        <div className="funding-arb-cell-stack">
          <span>开 {fmtBps(row.book.openSpreadBps, true)}</span>
          <span>平 {fmtBps(row.book.closeSpreadBps, true)}</span>
          {row.book.crossCurrency ? (
            <span className="funding-arb-cell-sub funding-arb-warn">跨计价币</span>
          ) : row.book.ratioGuarded ? (
            <span className="funding-arb-cell-sub funding-arb-neg">比价异常</span>
          ) : null}
        </div>
      </td>
      <td className="num">
        <div className="funding-arb-cell-stack">
          <span>{fmtBps(row.cost.roundTripBps, false)}</span>
          <span className="funding-arb-cell-sub">
            回本 {fmtDays(row.cost.paybackDays)}
            {row.cost.complete ? '' : ' (未齐)'}
          </span>
          <span className="funding-arb-cell-sub">{paybackLabel(row)}</span>
        </div>
      </td>
      <td>
        <div className="funding-arb-row-actions">
          <a
            className="funding-arb-mini-btn accent"
            href={fundingArbDetailHash(row.assetKey)}
            onClick={() => onOpenDetail(row.assetKey, row.longVenue, row.shortVenue)}
          >
            详情
          </a>
          <button
            type="button"
            className={`funding-arb-mini-btn${row.watchedId ? ' active' : ''}`}
            disabled={!storageAvailable}
            onClick={() => onWatchRow(row)}
          >
            {row.watchedId ? '已自选' : '+ 自选'}
          </button>
          {nativeHref ? (
            <a className="funding-arb-mini-btn" href={nativeHref}>原生套利</a>
          ) : null}
          {hasNativeSpread && <DraftButton row={row} stale={stale || estimateExpired(row, now)} />}
        </div>
      </td>
    </tr>
  );
});

export function FundingArbPage({ assetKey, hasNativeSpread, onExpired }: Props) {
  const [query, setQuery] = useState<FundingArbStateQuery>(() => loadFundingArbPrefs());
  const [expandedByDefault] = useState(() => !window.matchMedia('(max-width: 720px)').matches);
  const [{ showFilters, scenarioMore }, changeDisplay] = useListFilters('funding.market', {
    showFilters: expandedByDefault, scenarioMore: false,
  });
  const [section, setSection] = useState<FundingArbSection>(() => loadFundingArbSection());
  const [minGapInput, setMinGapInput] = useState(() => query.minGapAnnPct === null ? '' : String(query.minGapAnnPct));
  const [maxPaybackInput, setMaxPaybackInput] = useState(() => query.maxPaybackDays === null ? '' : String(query.maxPaybackDays));
  const [minGapError, setMinGapError] = useState<string | null>(null);
  const [maxPaybackError, setMaxPaybackError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState(() => query.search);
  // 请求仍防抖，离开页面前已经输入的条件立即记住。
  useEffect(() => {
    saveFundingArbPrefs({
      ...query, search: searchInput,
      minGapAnnPct: parseFundingArbNumberFilter(minGapInput, -500, 1000, '最低净年化').value,
      maxPaybackDays: parseFundingArbNumberFilter(maxPaybackInput, 0, 365, '最大回本天数').value,
    });
  }, [query, searchInput, minGapInput, maxPaybackInput]);
  useEffect(() => { saveFundingArbSection(section); }, [section]);

  const [showHealth, setShowHealth] = useState(false);
  const [showAlerts, setShowAlerts] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshingRef = useRef(false);

  const [wlDraft, setWlDraft] = useState<WatchlistFormDraft | null>(null);
  const [wlSaving, setWlSaving] = useState(false);
  const [wlError, setWlError] = useState<string | null>(null);
  const [wlDeletingId, setWlDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const wlSavingRef = useRef(false);
  const wlDeletingRef = useRef(false);
  const mountedRef = useRef(true);
  const filterTimersRef = useRef<{
    search?: ReturnType<typeof setTimeout>;
    minGap?: ReturnType<typeof setTimeout>;
    maxPayback?: ReturnType<typeof setTimeout>;
  }>({});

  const clearFilterTimers = useCallback(() => {
    const timers = filterTimersRef.current;
    if (timers.search !== undefined) clearTimeout(timers.search);
    if (timers.minGap !== undefined) clearTimeout(timers.minGap);
    if (timers.maxPayback !== undefined) clearTimeout(timers.maxPayback);
    filterTimersRef.current = {};
  }, []);

  const watchRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (wlDraft) watchRef.current?.scrollIntoView({ block: 'start' });
  }, [wlDraft !== null]);

  // 进入详情时沿用所选组合、历史窗口与成本参数，不写进 URL hash。
  const [pendingLegs, setPendingLegs] = useState<PendingLegs | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearFilterTimers();
      refreshAbortRef.current?.abort();
    };
  }, [clearFilterTimers]);

  const statePath = useMemo(() => buildFundingArbStatePath(query), [query]);
  const stateRes = useLiveResource<FundingArbStateView>(statePath, {
    intervalMs: FUNDING_ARB_POLL_MS,
    timeoutMs: FUNDING_ARB_READ_TIMEOUT_MS,
    enabled: assetKey === null,
    onExpired,
  });
  const [lastData, setLastData] = useState<FundingArbStateView | null>(null);
  useEffect(() => {
    if (stateRes.data) {
      setLastData(stateRes.data);
    } else if (isClearableReadError(stateRes.error)) {
      setLastData(null);
    }
  }, [stateRes.data, stateRes.error]);

  const now = useCoarseNow(2000, stateRes.receivedAt);

  const updateQuery = useCallback((patch: Partial<FundingArbStateQuery>) => {
    setQuery(prev => ({ ...prev, ...patch, page: patch.page ?? 1 }));
  }, []);

  const handleMinGapChange = useCallback((raw: string) => {
    setMinGapInput(raw);
    if (filterTimersRef.current.minGap !== undefined) clearTimeout(filterTimersRef.current.minGap);
    filterTimersRef.current.minGap = setTimeout(() => {
      filterTimersRef.current.minGap = undefined;
      const parsed = parseFundingArbNumberFilter(raw, -500, 1000, '最低净年化');
      setMinGapError(parsed.error);
      updateQuery({ minGapAnnPct: parsed.value });
    }, FILTER_DEBOUNCE_MS);
  }, [updateQuery]);

  const handleMaxPaybackChange = useCallback((raw: string) => {
    setMaxPaybackInput(raw);
    if (filterTimersRef.current.maxPayback !== undefined) clearTimeout(filterTimersRef.current.maxPayback);
    filterTimersRef.current.maxPayback = setTimeout(() => {
      filterTimersRef.current.maxPayback = undefined;
      const parsed = parseFundingArbNumberFilter(raw, 0, 365, '最大回本天数');
      setMaxPaybackError(parsed.error);
      updateQuery({ maxPaybackDays: parsed.value });
    }, FILTER_DEBOUNCE_MS);
  }, [updateQuery]);

  const handleSearchChange = useCallback((raw: string) => {
    setSearchInput(raw);
    if (filterTimersRef.current.search !== undefined) clearTimeout(filterTimersRef.current.search);
    filterTimersRef.current.search = setTimeout(() => {
      filterTimersRef.current.search = undefined;
      updateQuery({ search: fundingArbSearch(raw) });
    }, FILTER_DEBOUNCE_MS);
  }, [updateQuery]);

  const resetFilters = useCallback(() => {
    clearFilterTimers();
    setMinGapInput('');
    setMaxPaybackInput('');
    setMinGapError(null);
    setMaxPaybackError(null);
    setSearchInput('');
    setQuery(prev => (
      isCuratedFundingArbPreset(prev)
        ? { ...CURATED_FUNDING_ARB_QUERY, excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES] }
        : { ...DEFAULT_FUNDING_ARB_QUERY }
    ));
  }, [clearFilterTimers]);

  const handlePresetMode = useCallback((mode: 'curated' | 'all') => {
    clearFilterTimers();
    setMinGapInput('');
    setMaxPaybackInput('');
    setMinGapError(null);
    setMaxPaybackError(null);
    setQuery(prev => applyFundingArbPreset({ ...prev, search: fundingArbSearch(searchInput) }, mode));
  }, [clearFilterTimers, searchInput]);

  const handleStrategySelect = useCallback((strategy: FundingArbStrategyFilter) => {
    setQuery(prev => {
      const next: FundingArbStateQuery = { ...prev, strategy, page: 1 };
      if (strategy === 'varZeroRwa') {
        next.category = 'all';
        next.minFdvUsd = undefined;
        next.maxRank = undefined;
      } else if (strategy === 'spotPerp') {
        next.venues = undefined;
      }
      return next;
    });
  }, []);

  const handleRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshNote(null);
    try {
      const res = await api<FundingArbRefreshResult>(FUNDING_ARB_REFRESH_PATH, {
        body: {},
        timeoutMs: 15_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || !mountedRef.current) return;
      if (res.refreshed) {
        setRefreshNote(`已刷新：${res.venuesOnline}/12 所在线，覆盖 ${res.multiVenueAssets} 个多所标的`);
      } else {
        setRefreshNote(`刷新冷却中，请 ${Math.max(1, Math.ceil(res.cooldownRemainingMs / 1000))} 秒后再试`);
      }
      await stateRes.refresh();
    } catch (error) {
      if (!ctrl.signal.aborted && mountedRef.current) {
        if (error instanceof ApiError && error.status === 401) {
          onExpired();
          return;
        }
        setRefreshNote(error instanceof Error ? error.message : '手动刷新失败');
      }
    } finally {
      refreshingRef.current = false;
      if (!ctrl.signal.aborted && mountedRef.current) setRefreshing(false);
    }
  }, [stateRes, onExpired]);

  const handleSaveWatchlist = useCallback(async () => {
    if (!wlDraft || wlSavingRef.current) return;
    const parsed = parseWatchlistDraft(wlDraft);
    if (!parsed.ok) {
      setWlError(parsed.error);
      return;
    }
    wlSavingRef.current = true;
    setWlSaving(true);
    setWlError(null);
    try {
      await api<FundingArbStateView>(FUNDING_ARB_WATCHLIST_SAVE_PATH, {
        body: parsed.body,
        timeoutMs: 12_000,
      });
      if (!mountedRef.current) return;
      setWlDraft(null);
      await stateRes.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setWlError(error instanceof Error ? error.message : '保存自选失败');
    } finally {
      wlSavingRef.current = false;
      if (mountedRef.current) setWlSaving(false);
    }
  }, [wlDraft, stateRes, onExpired]);

  const handleDeleteWatchlist = useCallback(async (id: string) => {
    if (wlDeletingRef.current) return;
    wlDeletingRef.current = true;
    setWlDeletingId(id);
    setWlError(null);
    try {
      await api<FundingArbStateView>(FUNDING_ARB_WATCHLIST_DELETE_PATH, {
        body: { id },
        timeoutMs: 12_000,
      });
      if (!mountedRef.current) return;
      setConfirmDeleteId(null);
      await stateRes.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setWlError(error instanceof Error ? error.message : '移除自选失败');
    } finally {
      wlDeletingRef.current = false;
      if (mountedRef.current) setWlDeletingId(null);
    }
  }, [stateRes, onExpired]);

  const openDetailWithLegs = useCallback((targetAssetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId) => {
    setPendingLegs({ assetKey: targetAssetKey, longVenue, shortVenue, query });
  }, [query]);

  const data = stateRes.data ?? lastData;
  const queryLoading = stateRes.data === null && stateRes.status === 'loading' && lastData !== null;
  const watchlistRef = useRef<FundingArbStateView['watchlist']>([]);
  watchlistRef.current = data?.watchlist ?? [];
  const handleWatchRow = useCallback((row: FundingArbOpportunityRow) => {
    setWlError(null);
    const existing = row.watchedId
      ? watchlistRef.current.find(w => w.record.id === row.watchedId)?.record
      : null;
    setSection('watch');
    setWlDraft(existing ? draftFromWatchlistRecord(existing) : draftFromOpportunity(row));
  }, []);
  const onlineVenues = useMemo(
    () => (data ? data.venues.filter(v => v.ok && isCoreFundingArbVenueId(v.id)).length : 0),
    [data],
  );
  const extraOnlineVenues = useMemo(
    () => (data ? data.venues.filter(v => v.ok && !isCoreFundingArbVenueId(v.id)).length : 0),
    [data],
  );
  const stale = !data || stateRes.status === 'offline' || !!stateRes.error || !data.capturedAt || now - data.capturedAt > 90_000 || data.capturedAt > now + 5_000;
  const best = useMemo(() => {
    if (!data) return undefined;
    return data.rows
      .filter(r => !stale && !estimateExpired(r, now) && r.economics.status !== 'observe' && r.economics.netUsd !== null)
      .sort((a, b) => b.economics.netUsd! - a.economics.netUsd!)[0];
  }, [data, stale, now]);

  if (assetKey !== null) {
    return lazyFundingArb('单币多所资金费详情',
      <FundingArbDetailViewPanel
        key={assetKey}
        assetKey={assetKey}
        hasNativeSpread={hasNativeSpread}
        initialLegs={pendingLegs}
        onExpired={onExpired}
      />,
    );
  }

  if (!data && stateRes.status === 'loading') {
    return <StatePanel kind="loading" title="正在加载跨所资金费套利监控…" />;
  }
  if (!data) {
    return (
      <StatePanel kind="error" title="无法加载跨所资金费套利数据" detail={stateRes.error?.message ?? '请稍后重试'}>
        <button type="button" className="button primary" onClick={() => void stateRes.refresh()}>重试</button>
      </StatePanel>
    );
  }
  const healthTone = onlineVenues >= 8 ? 'ok' : onlineVenues >= 2 ? 'warn' : 'err';
  const curatedActive = isCuratedFundingArbPreset(query);
  const fdvFilterActive = (query.minFdvUsd != null && query.minFdvUsd > 0) || (query.maxRank != null && query.maxRank > 0);
  const krakenExcluded = Boolean(query.excludeVenues?.includes('kraken'));
  const fdvPresetValue = query.maxRank === 100 && query.minFdvUsd === 1e9
    ? 'top100_1b'
    : query.maxRank === 100 && query.minFdvUsd === 5e8
      ? 'top100_500m'
      : query.maxRank == null && query.minFdvUsd === 5e9
        ? '5b'
        : fdvFilterActive
          ? 'custom'
          : 'none';
  const liqPresetValue = query.minVolume24hUsd === 5e6 && query.minOiUsd === 5e6
    ? '5m'
    : query.minVolume24hUsd === 2e6 && query.minOiUsd === 2e6
      ? '2m'
      : query.minVolume24hUsd === 1e6 && query.minOiUsd === 1e6
        ? '1m'
        : query.minVolume24hUsd === 10e6 && query.minOiUsd === 10e6
          ? '10m'
          : (query.minVolume24hUsd != null || query.minOiUsd != null)
            ? 'custom'
            : 'none';
  const stdPresetValue = query.maxStdAnnPct === 10
    ? '10'
    : query.maxStdAnnPct === 15
      ? '15'
      : query.maxStdAnnPct === 20
        ? '20'
        : query.maxStdAnnPct === 30
          ? '30'
          : query.maxStdAnnPct != null
            ? 'custom'
            : 'none';

  return (
    <div className="funding-arb-page">
      <header className="funding-arb-header">
        <div className="funding-arb-title-group">
          <div className="funding-arb-title-row">
            <h1>跨所资金费套利监控</h1>
            <button
              type="button"
              className={`funding-arb-health-pill ${healthTone}`}
              aria-expanded={showHealth}
              onClick={() => setShowHealth(prev => !prev)}
            >
              <span className="funding-arb-dot" aria-hidden="true" />
              12 所健康：{onlineVenues}/12 在线{extraOnlineVenues > 0 ? ` · +${extraOnlineVenues} 扩展/期现` : ''}
            </button>
          </div>
          <p className="funding-arb-subtitle">
            历史均值与稳定度优先用交易所已结算费率，缺失时回退本地 15 分钟采样。最近采集 {fmtAge(data.capturedAt, now)}
          </p>
        </div>

        <div className="funding-arb-actions">
          <button
            type="button"
            className={`button ${showAlerts ? 'primary' : 'secondary'}`}
            aria-expanded={showAlerts}
            onClick={() => setShowAlerts(prev => !prev)}
          >
            <BellRing size={14} aria-hidden="true" />
            飞书告警设置
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={14} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
            {refreshing ? '刷新中…' : '立即刷新'}
          </button>
        </div>
      </header>

      {refreshNote ? <Callout tone="info">{refreshNote}</Callout> : null}
      {stateRes.error ? (
        <Callout tone="warning">最新一次自动刷新失败（{stateRes.error.message}），当前显示上次快照。</Callout>
      ) : null}
      {!data.storageAvailable ? (
        <Callout tone="error">
          历史与自选存储降级为只读内存模式（{data.storageError ?? 'funding-arb.sqlite 不可用'}），暂不可保存自选与告警配置。
        </Callout>
      ) : null}
      {data.historyMeta.hydrating ? (
        <Callout tone="info">正在后台分页加载近 7 天本地资金费采样，加载完成前未覆盖已结算历史的组合将暂示样本不足。</Callout>
      ) : null}

      {showHealth ? (
        <section className="panel" aria-label="12 所数据源健康状态">
          <div className="panel-heading">
            <h2>12 所数据源健康状态</h2>
            <span className="muted">
              主通道：{data.monitorSource} · Variational：{data.varSource}
            </span>
          </div>
          <div className="funding-arb-health-grid">
            {data.venues.map(v => (
              <div key={v.id} className="funding-arb-health-item">
                <div className="funding-arb-health-item-head">
                  <strong>{v.name}</strong>
                  <span className={`funding-arb-badge ${v.ok ? 'ok' : 'err'}`}>
                    {v.ok ? `${v.count} 标的` : '离线'}
                  </span>
                </div>
                <span className="muted">
                  来源 {v.source} · {v.updatedAt ? fmtAge(v.updatedAt, now) : '无快照'}
                </span>
                {v.error ? <span className="err">{v.error}</span> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <nav className="funding-arb-nav" aria-label="资金费套利工作区">
        {([['market', '机会榜'], ['multileg', '多腿求解'], ['watch', `自选 ${data.watchlist.length}`], ['portfolio', '持仓与分配'], ['report', '机会复盘']] as const).map(([id, title]) =>
          <button type="button" key={id} aria-pressed={section === id} onClick={() => setSection(id)}>{title}</button>)}
      </nav>
      {stale && section !== 'multileg' && <Callout tone="warning">当前为旧快照，暂停生成自动规则草稿。</Callout>}
      {showAlerts && lazyFundingArb('飞书告警设置', <FundingArbAlertsPanel onExpired={onExpired} onClose={() => setShowAlerts(false)} />)}
      {section === 'multileg' && lazyFundingArb('多腿求解工作台',
        <FundingArbMultiLeg
          hasNativeSpread={hasNativeSpread}
          onExpired={onExpired}
          onOpenDetail={openDetailWithLegs}
        />,
      )}
      {section === 'report' && <TrackingPanel report={data.tracking} />}
      {section === 'portfolio' && lazyFundingArb('持仓与分配工作台',
        <FundingArbPortfolio data={data} hasNativeSpread={hasNativeSpread} onExpired={onExpired} stale={stale} onOpenDetail={openDetailWithLegs} />,
      )}
      <div className="funding-arb-kpi-grid funding-arb-overview" hidden={section !== 'market'}>
        <div className="funding-arb-kpi-card">
          <span className="funding-arb-kpi-label">多所覆盖标的 / 候选组合</span>
          <span className="funding-arb-kpi-value">
            {data.kpi.multiVenueAssets} / {data.kpi.totalCandidatePairs}
          </span>
          <span className="funding-arb-kpi-sub">
            本地采样 {data.historyMeta.legSeriesCount} 条序列 · 保留 {data.historyMeta.retentionDays} 天
          </span>
        </div>
        <div className="funding-arb-kpi-card">
          <span className="funding-arb-kpi-label">高稳定机会 / 强费差（≥30%）</span>
          <span className="funding-arb-kpi-value">
            {data.kpi.highStabilityPairs} / {data.kpi.strongGapPairs}
          </span>
          <span className="funding-arb-kpi-sub">
            当前窗口 {data.query.window} · 筛选后 {data.totalFiltered} 条
          </span>
        </div>
        <div className="funding-arb-kpi-card">
          <span className="funding-arb-kpi-label">本页最高净额 · 基差不变 · {data.query.holdingHours}h</span>
          <span className={`funding-arb-kpi-value ${(best?.economics.netUsd ?? 0) > 0 ? 'funding-arb-pos' : ''}`}>
            {dollars(best?.economics.netUsd)}
          </span>
          <span className="funding-arb-kpi-sub">
            {best ? `${best.symbol} · 多 ${venueLabel(best.longVenue)} / 空 ${venueLabel(best.shortVenue)}` : '本页暂无已核实组合（观察行不计入）'}
          </span>
        </div>
        <div className="funding-arb-kpi-card">
          <span className="funding-arb-kpi-label">自选套利对 / 已开告警</span>
          <span className="funding-arb-kpi-value">
            {data.kpi.watchlistCount} / {data.kpi.watchlistAlertCount}
          </span>
          <span className="funding-arb-kpi-sub">最多监控 50 组（含更优腿自动巡检）</span>
        </div>
      </div>

      {section === 'market' && data.backfill && <BackfillPanel report={data.backfill} at={data.generatedAt} stale={stale} onExpired={onExpired} />}

      <section ref={watchRef} className="panel funding-arb-watch" hidden={section !== 'watch'} aria-label="自选套利对监控">
        <div className="panel-heading">
          <h2>
            <Star size={15} aria-hidden="true" />
            自选套利对（{data.watchlist.length} / 50）
          </h2>
          <button
            type="button"
            className="button secondary"
            disabled={!data.storageAvailable}
            onClick={() => {
              setWlError(null);
              const first = data.rows[0];
              setWlDraft(first ? draftFromOpportunity(first) : {
                id: null,
                assetKey: 'crypto:CAP',
                symbol: 'CAP',
                longVenue: 'variational',
                shortVenue: 'binance',
                note: '',
                alertEnabled: true,
                minGapAnnPct: '',
                openSpreadTargetBps: '',
                closeSpreadTargetBps: '',
              });
            }}
          >
            <Plus size={14} aria-hidden="true" />
            手动添加自选
          </button>
        </div>

        {wlDraft ? (
          <WatchlistEditor
            draft={wlDraft}
            saving={wlSaving}
            error={wlError}
            onChange={setWlDraft}
            onSave={() => void handleSaveWatchlist()}
            onCancel={() => { setWlDraft(null); setWlError(null); }}
          />
        ) : null}

        {wlError && !wlDraft ? <div className="panel-body"><Callout tone="error">{wlError}</Callout></div> : null}

        {data.watchlist.length === 0 ? (
          <TableEmpty>暂无自选组合，可点击下方机会榜的「加入自选」或上方「手动添加自选」开始跟踪。</TableEmpty>
        ) : (
          <div className="funding-arb-watch-list">
            {data.watchlist.map(item => (
              <WatchlistCard
                key={item.record.id}
                item={item}
                historyWindow={data.query.window}
                hasNativeSpread={hasNativeSpread}
                storageAvailable={data.storageAvailable}
                deletingId={wlDeletingId}
                confirmDeleteId={confirmDeleteId}
                onEdit={draft => { setWlError(null); setWlDraft(draft); }}
                onRequestDelete={id => setConfirmDeleteId(id)}
                onConfirmDelete={id => void handleDeleteWatchlist(id)}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onOpenDetail={openDetailWithLegs}
              />
            ))}
          </div>
        )}
      </section>

      <section className="panel funding-arb-market" hidden={section !== 'market'} aria-label="全市场跨所资金费机会榜" aria-busy={queryLoading || undefined}>
        <div className="panel-heading">
          <h2>全市场机会榜（{data.totalFiltered} 条匹配{queryLoading ? ' · 加载中…' : ''}）</h2>
          <span className="muted">
            {data.query.execMode.toUpperCase()} · Var {data.query.varTier} · {data.query.paybackBasis === 'hist' ? '历史不足时按实时费差回本' : '按实时费差回本'}
          </span>
        </div>

        <div className="funding-arb-preset-bar" role="region" aria-label="筛选模式预设">
          <div className="funding-arb-seg" role="group" aria-label="精选与全市场切换">
            <button
              type="button"
              aria-pressed={curatedActive}
              onClick={() => handlePresetMode('curated')}
            >
              精选：高FDV低波强流动
            </button>
            <button
              type="button"
              aria-pressed={!curatedActive}
              onClick={() => handlePresetMode('all')}
            >
              全市场
            </button>
          </div>
          <span className="funding-arb-preset-summary">
            {curatedActive
              ? 'Top100 / FDV≥$1B · 弱腿量/OI≥$5M · σ≤10% · 30d · 排除 Kraken（Variational 透明回退 7d 采样）'
              : '展示全市场所有跨所组合，可随时切回「精选：高FDV低波强流动」'}
          </span>
        </div>

        {fdvFilterActive && data.fundamentalsStatus && (!data.fundamentalsStatus.ready || Boolean(data.fundamentalsStatus.error)) ? (
          <div className="panel-body">
            <Callout tone={data.fundamentalsStatus.error ? 'warning' : 'info'}>
              {data.fundamentalsStatus.error
                ? `Top100 / FDV 基本面同步暂时受限（${data.fundamentalsStatus.error}），高FDV 精选结果可能偏少，可先切至「全市场」查看。`
                : 'Top100 / FDV 基本面正在后台预热，完成后将自动刷新高FDV 精选列表。'}
            </Callout>
          </div>
        ) : null}

        <ScenarioControls
          key={JSON.stringify([scenarioValues(query), strategyScenarioValues(query)])}
          value={query}
          strategyValue={query}
          showSpotControls={(query.strategy ?? 'all') === 'spotPerp'}
          more={scenarioMore}
          onMoreChange={scenarioMore => changeDisplay({ scenarioMore })}
          apply={updateQuery}
        />
        <div className="funding-arb-strategy-bar">
          <span className="funding-arb-field">策略专筛</span>
          <div className="funding-arb-seg" role="group" aria-label="策略专筛">
            {STRATEGY_FILTER_OPTIONS.map(opt => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={(query.strategy ?? 'all') === opt.id}
                onClick={() => handleStrategySelect(opt.id as FundingArbStrategyFilter)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="funding-arb-filter-toggle" aria-expanded={showFilters} onClick={() => changeDisplay({ showFilters: !showFilters })}>
          {showFilters ? '收起筛选' : '筛选与排序'} · {query.window} · {query.viewMode === 'bestPerAsset' ? '每币最优' : '所有组合'} · {data.totalFiltered} 条
        </button>
        <div className="funding-arb-filters" hidden={!showFilters}>
          <div className="funding-arb-filter-row">
            <div className="funding-arb-seg" role="group" aria-label="列表视图模式">
              <button
                type="button"
                aria-pressed={query.viewMode === 'bestPerAsset'}
                onClick={() => updateQuery({ viewMode: 'bestPerAsset' })}
              >
                每币最优
              </button>
              <button
                type="button"
                aria-pressed={query.viewMode === 'allPairs'}
                onClick={() => updateQuery({ viewMode: 'allPairs' })}
              >
                全部组合
              </button>
            </div>

            <div className="funding-arb-seg" role="group" aria-label="历史均值与稳定度统计窗口">
              {(['24h', '3d', '7d', '30d'] as const).map(w => (
                <button
                  key={w}
                  type="button"
                  aria-pressed={query.window === w}
                  onClick={() => updateQuery({ window: w })}
                >
                  {w}
                </button>
              ))}
            </div>

            <div className="funding-arb-seg" role="group" aria-label="手续费执行模式">
              <button type="button" aria-pressed={query.execMode === 'taker'} onClick={() => updateQuery({ execMode: 'taker' })}>Taker</button>
              <button type="button" aria-pressed={query.execMode === 'maker'} onClick={() => updateQuery({ execMode: 'maker' })}>Maker</button>
            </div>

            <div className="funding-arb-seg" role="group" aria-label="Variational 报价档位">
              {(['base', '1k', '100k'] as const).map(tier => (
                <button
                  key={tier}
                  type="button"
                  aria-pressed={query.varTier === tier}
                  onClick={() => updateQuery({ varTier: tier })}
                >
                  Var {tier === 'base' ? '基础' : tier}
                </button>
              ))}
            </div>

            <div className="funding-arb-seg" role="group" aria-label="回本计算基准">
              <button type="button" aria-pressed={query.paybackBasis === 'hist'} onClick={() => updateQuery({ paybackBasis: 'hist' })}>历史均值回本</button>
              <button type="button" aria-pressed={query.paybackBasis === 'current'} onClick={() => updateQuery({ paybackBasis: 'current' })}>实时费差回本</button>
            </div>
          </div>

          <div className="funding-arb-filter-row">
            <label className="funding-arb-field">
              分类
              <select
                aria-label="资产分类筛选"
                className="funding-arb-select"
                value={query.category}
                onChange={e => updateQuery({ category: e.target.value as 'all' | FundingArbCategory })}
              >
                <option value="all">全部</option>
                <option value="crypto">加密</option>
                <option value="equity">股票 / ETF</option>
              </select>
            </label>

            <label className="funding-arb-field">
              场所
              <select
                aria-label="交易所筛选"
                className="funding-arb-select"
                value={query.venue}
                onChange={e => updateQuery({ venue: e.target.value as 'all' | FundingArbVenueId })}
              >
                <option value="all">全部 12 所</option>
                {FUNDING_ARB_VENUES.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            </label>

            <label className="funding-arb-field">
              稳定度
              <select
                aria-label="稳定度筛选"
                className="funding-arb-select"
                value={query.stability}
                onChange={e => updateQuery({ stability: e.target.value as FundingArbStabilityFilter })}
              >
                <option value="all">全部</option>
                <option value="high">仅高稳定</option>
                <option value="medium_plus">中 + 高稳定</option>
                <option value="sufficient">仅样本充足</option>
              </select>
            </label>

            <label className="funding-arb-field">
              排序
              <select
                aria-label="机会榜排序"
                className="funding-arb-select"
                value={query.sort}
                onChange={e => updateQuery({ sort: e.target.value as FundingArbSortKey })}
              >
                <option value="qualityDesc">综合稳健（高FDV低波优先）</option>
                <option value="netDesc">基差不变 · 净收益优先</option>
                <option value="gapDesc">实时净年化高→低</option>
                <option value="histGapDesc">历史均值高→低</option>
                <option value="paybackAsc">回本天数短→长</option>
                <option value="stabilityDesc">稳定度高→低</option>
                <option value="openSpreadDesc">开仓盘口价差优→差</option>
              </select>
            </label>

            <label className="funding-arb-field">
              净年化≥(%)
              <input
                aria-label="最低净年化百分比"
                type="number"
                className="funding-arb-input num-sm"
                value={minGapInput}
                placeholder="不限"
                onChange={e => handleMinGapChange(e.target.value)}
              />
            </label>

            <label className="funding-arb-field">
              回本≤(天)
              <input
                aria-label="最大回本天数"
                type="number"
                step="0.5"
                className="funding-arb-input num-sm"
                value={maxPaybackInput}
                placeholder="不限"
                onChange={e => handleMaxPaybackChange(e.target.value)}
              />
            </label>

            <input
              aria-label="搜索标的代码"
              type="search"
              maxLength={40}
              className="funding-arb-input search"
              value={searchInput}
              placeholder="搜币种，如 CAP / BTC"
              onChange={e => handleSearchChange(e.target.value)}
            />

            <button type="button" className="funding-arb-mini-btn" onClick={resetFilters}>重置筛选</button>
          </div>

          <div className="funding-arb-filter-row funding-arb-curated-row">
            <label className="funding-arb-field">
              估值/排名
              <select
                aria-label="估值与市值排名筛选"
                className="funding-arb-select"
                value={fdvPresetValue}
                onChange={e => {
                  const v = e.target.value;
                  if (v === 'top100_1b') updateQuery({ minFdvUsd: 1e9, maxRank: 100 });
                  else if (v === 'top100_500m') updateQuery({ minFdvUsd: 5e8, maxRank: 100 });
                  else if (v === '5b') updateQuery({ minFdvUsd: 5e9, maxRank: undefined });
                  else if (v === 'none') updateQuery({ minFdvUsd: undefined, maxRank: undefined });
                }}
              >
                <option value="top100_1b">Top100 或 FDV≥$1B</option>
                <option value="top100_500m">Top100 或 FDV≥$500M</option>
                <option value="5b">FDV ≥ $5B</option>
                <option value="none">不限估值</option>
                {fdvPresetValue === 'custom' ? <option value="custom">自定义估值</option> : null}
              </select>
            </label>

            <label className="funding-arb-field">
              弱腿流动性
              <select
                aria-label="弱腿24h成交额与OI门槛"
                className="funding-arb-select"
                value={liqPresetValue}
                onChange={e => {
                  const v = e.target.value;
                  if (v === '5m') updateQuery({ minVolume24hUsd: 5e6, minOiUsd: 5e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '2m') updateQuery({ minVolume24hUsd: 2e6, minOiUsd: 2e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '1m') updateQuery({ minVolume24hUsd: 1e6, minOiUsd: 1e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '10m') updateQuery({ minVolume24hUsd: 10e6, minOiUsd: 10e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === 'none') updateQuery({ minVolume24hUsd: undefined, minOiUsd: undefined, allowUnsupportedOiByVolume: undefined });
                }}
              >
                <option value="5m">量 & OI ≥ $5M</option>
                <option value="2m">量 & OI ≥ $2M</option>
                <option value="1m">量 & OI ≥ $1M</option>
                <option value="10m">量 & OI ≥ $10M</option>
                <option value="none">不限流动性</option>
                {liqPresetValue === 'custom' ? <option value="custom">自定义流动性</option> : null}
              </select>
            </label>

            <label className="funding-arb-field">
              费差波动 σ
              <select
                aria-label="最大费差年化标准差"
                className="funding-arb-select"
                value={stdPresetValue}
                onChange={e => {
                  const v = e.target.value;
                  if (v === 'none') updateQuery({ maxStdAnnPct: undefined });
                  else if (v !== 'custom') updateQuery({ maxStdAnnPct: Number(v) });
                }}
              >
                <option value="10">σ ≤ 10%</option>
                <option value="15">σ ≤ 15%</option>
                <option value="20">σ ≤ 20%</option>
                <option value="30">σ ≤ 30%</option>
                <option value="none">不限波动</option>
                {stdPresetValue === 'custom' ? <option value="custom">σ ≤ {query.maxStdAnnPct}%</option> : null}
              </select>
            </label>

            <label className="funding-arb-check-label" title="针对无合约 OI 的现货合成腿（如 HyperCore hl-spot / hl-staked）按 24h 成交额核验；全部永续场所均已接入单边 OI">
              <input
                type="checkbox"
                checked={query.allowUnsupportedOiByVolume !== false}
                disabled={query.minOiUsd == null}
                onChange={e => updateQuery({ allowUnsupportedOiByVolume: e.target.checked })}
              />
              无合约OI场所按24h量核验
            </label>

            <label className="funding-arb-check-label">
              <input
                type="checkbox"
                checked={Boolean(query.excludeFlipped)}
                onChange={e => updateQuery({ excludeFlipped: e.target.checked || undefined })}
              />
              剔除已反转
            </label>

            <label className="funding-arb-check-label">
              <input
                type="checkbox"
                checked={krakenExcluded}
                onChange={e => {
                  const prevList = query.excludeVenues ?? [];
                  const nextList = e.target.checked
                    ? (prevList.includes('kraken') ? [...prevList] : [...prevList, 'kraken' as const])
                    : prevList.filter(v => v !== 'kraken');
                  updateQuery({ excludeVenues: nextList.length > 0 ? nextList : undefined });
                }}
              />
              排除 Kraken
            </label>
          </div>
          {minGapError || maxPaybackError ? (
            <p className="err" role="alert">{[minGapError, maxPaybackError].filter(Boolean).join('；')}</p>
          ) : null}
        </div>

        <p className="funding-arb-returns-guide">
          合计净收益 = 资金费 + 价差收益 − 模拟往返成本。净收益排序先看可行性，再按基差不变时的净额比较。基础成本与回本未加滑点。
        </p>
        {data.rows.length === 0 ? (
          <TableEmpty>当前筛选条件下暂无符合的跨所套利机会。</TableEmpty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>标的</th>
                  <th>做多 / 做空组合</th>
                  <th>预计净额 · {data.query.holdingHours}h</th>
                  <th>实时净年化</th>
                  <th>净年化历史均值 / 稳定度（{data.query.window}）</th>
                  <th>实时开 / 平盘口</th>
                  <th>基础成本 & 回本</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row: FundingArbOpportunityRow) => (
                  <FundingArbOpportunityTableRow
                    key={`${row.assetKey}:${row.longVenue}:${row.shortVenue}`}
                    row={row}
                    historyWindow={data.query.window}
                    hasNativeSpread={hasNativeSpread}
                    storageAvailable={data.storageAvailable}
                    now={now}
                    stale={stale}
                    onOpenDetail={openDetailWithLegs}
                    onWatchRow={handleWatchRow}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="funding-arb-pager">
          <span>
            第 {data.query.page} / {Math.max(1, data.totalPages)} 页 · 共 {data.totalFiltered} 条
          </span>
          <div className="funding-arb-actions">
            <button
              type="button"
              className="funding-arb-mini-btn"
              disabled={data.query.page <= 1}
              onClick={() => updateQuery({ page: Math.max(1, data.query.page - 1) })}
            >
              上一页
            </button>
            <button
              type="button"
              className="funding-arb-mini-btn"
              disabled={data.query.page >= data.totalPages}
              onClick={() => updateQuery({ page: Math.min(data.totalPages, data.query.page + 1) })}
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
