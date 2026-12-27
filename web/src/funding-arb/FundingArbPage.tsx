// 跨所资金费套利监控（#/funding-arb 与 #/funding-arb/<crypto|equity>/<SYMBOL>，docs/funding-arb.md）。
// - 独立懒加载模块 + 独立 funding-arb.css（零首屏增重）；
// - 零内联 style=、零 <script>、严格 CSP 兼容；
// - 公共行情与私有持仓分开读取，自动规则只传递草稿，预览和确认留在原生执行页。
import './funding-arb.css';
import {
  ArrowLeft,
  ArrowLeftRight,
  BellRing,
  ExternalLink,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FundingArbCategory,
  FundingArbDetailView,
  FundingArbExecMode,
  FundingArbHours,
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
  FUNDING_ARB_VENUES,
  FUNDING_ARB_WINDOW_RULES,
} from '../../../src/funding-arb/types.ts';
import { api, ApiError } from '../api.ts';
import { FundingArbAlertsPanel } from './FundingArbAlertsPanel.tsx';
import { BackfillPanel } from './FundingArbBackfill.tsx';
import { FundingArbMultiLeg } from './FundingArbMultiLeg.tsx';
import { FundingArbPortfolio } from './FundingArbPortfolio.tsx';
import { dollars, DraftButton, estimateExpired, Projection, ReplayCharts, ReturnCell, ScenarioControls, TrackingPanel, Trend } from './FundingArbReturns.tsx';
import {
  buildFundingArbDetailPath,
  buildFundingArbPlotData,
  buildFundingArbStatePath,
  detailMatrixRows,
  draftFromOpportunity,
  draftFromWatchlistRecord,
  fmtAge,
  fmtAnnPct,
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtDateTime,
  fmtDays,
  fmtInterval,
  fmtPctDirect,
  fmtPrice,
  FUNDING_ARB_DETAIL_POLL_MS,
  FUNDING_ARB_POLL_MS,
  FUNDING_ARB_READ_TIMEOUT_MS,
  FUNDING_ARB_REFRESH_PATH,
  FUNDING_ARB_WATCHLIST_DELETE_PATH,
  FUNDING_ARB_WATCHLIST_SAVE_PATH,
  fundingArbDetailHash,
  fundingArbNativeHref,
  fundingArbXTick,
  isCoreFundingArbVenueId,
  isSyntheticSpotVenue,
  loadFundingArbPrefs,
  loadFundingArbSection,
  parseFundingArbNumberFilter,
  parseWatchlistDraft,
  resolveDetailLegPick,
  saveFundingArbPrefs,
  saveFundingArbSection,
  scenarioValues,
  stabilityGradeLabel,
  stabilityGradeTone,
  STRATEGY_FILTER_OPTIONS,
  strategyScenarioValues,
  venueLabel,
  watchlistStatusLabel,
  type FundingArbAdlSplitPlan,
  type FundingArbPlotRow,
  type FundingArbSection,
  type WatchlistFormDraft,
} from './funding-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { SvgPlot, createHoverStore, type PlotLayer } from '../svg-plot.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';

const FILTER_DEBOUNCE_MS = 250;
const AUTH_OR_DISABLED_STATUSES = new Set([401, 403, 404, 423]);
const isClearableReadError = (error: Error | null): boolean =>
  error instanceof ApiError && AUTH_OR_DISABLED_STATUSES.has(error.status);

interface Props {
  assetKey: string | null;
  hasNativeSpread: boolean;
  onExpired: () => void;
}

interface PendingLegs {
  assetKey: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  query: FundingArbStateQuery;
}

function historySourceLabel(row: FundingArbOpportunityRow): string {
  if (row.historySource === 'settled') return '已结算';
  if (row.historySource === 'sampled') {
    return row.settledStatus === 'pending' ? '改用本地采样（结算回补中）' : '改用本地采样';
  }
  switch (row.settledStatus) {
    case 'pending': return '回补中';
    case 'unsupported': return '暂不支持结算';
    case 'error': return '读取失败';
    case 'stale': return '历史已过期';
    case 'unavailable': return '暂不可用';
    default: return '历史不足';
  }
}

function stabilitySourceText(row: FundingArbOpportunityRow): string {
  if (!row.stability?.sufficient) return '';
  if (row.stability.source === 'settled') {
    const step = row.stability.stepHours;
    return step != null ? `已结算 ${step}h` : '已结算';
  }
  return '本地 15 分钟采样';
}

function stabilityCountText(row: FundingArbOpportunityRow): string {
  if (!row.stability) return '';
  if (row.stability.source === 'settled') {
    const step = row.stability.stepHours;
    return step != null ? `已结算 ${step}h · ${row.stability.samples} 期` : `已结算 · ${row.stability.samples} 期`;
  }
  return `本地 ${row.stability.samples} 桶`;
}

const SETTLED_STATUS_LABEL = {
  ready: '已获取', partial: '部分可用', pending: '回补中', unsupported: '暂不支持',
  unavailable: '暂不可用', error: '读取失败', stale: '已过期',
};

function paybackLabel({ cost }: FundingArbOpportunityRow): string {
  if (cost.paybackBasisUsed === null) return '回本依据不足';
  if (cost.paybackBasis === 'hist' && cost.paybackBasisUsed === 'current') return '回退实时费差';
  return `按${BASIS_LABEL[cost.paybackBasisUsed]}`;
}

function stabilityLabel(row: FundingArbOpportunityRow): string {
  return row.stability ? stabilityGradeLabel(row.stability.grade) : '样本不足';
}

const PLOT_MARGIN = { top: 14, right: 56, bottom: 30 };
const ZERO_REFS = [{ y: 0, color: 'var(--text-tertiary)', dash: '4 4' }] as const;
const HISTORY_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'diffPct', lower: 0, fill: 'var(--emerald)', opacity: 0.1 },
  { kind: 'line', key: 'longPct', color: 'var(--warning)', width: 1.6, dash: '4 3', active: true },
  { kind: 'line', key: 'shortPct', color: 'var(--accent)', width: 1.6, dash: '4 3', active: true },
  { kind: 'line', key: 'diffPct', color: 'var(--emerald)', width: 2.3, active: true },
];

function WatchlistEditor({
  draft,
  saving,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  draft: WatchlistFormDraft;
  saving: boolean;
  error: string | null;
  onChange: (next: WatchlistFormDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="funding-arb-form-panel" aria-label="编辑自选套利对">
      <div className="funding-arb-watch-top">
        <strong>
          {draft.id ? `编辑自选：${draft.symbol}` : `添加自选：${draft.symbol || draft.assetKey}`}
        </strong>
        <button type="button" className="funding-arb-mini-btn" onClick={onCancel}>关闭</button>
      </div>
      {error ? <Callout tone="error">{error}</Callout> : null}
      <div className="funding-arb-form-grid">
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-asset">标的键</label>
          <input
            id="fa-wl-asset"
            type="text"
            className="funding-arb-input mono"
            value={draft.assetKey}
            disabled={Boolean(draft.id)}
            placeholder="crypto:CAP 或 equity:AAPL"
            onChange={e => onChange({ ...draft, assetKey: e.target.value, symbol: e.target.value.split(':')[1] ?? draft.symbol })}
          />
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-long">做多场所（付/收低费率）</label>
          <select
            id="fa-wl-long"
            className="funding-arb-select"
            value={draft.longVenue}
            onChange={e => onChange({ ...draft, longVenue: e.target.value as FundingArbVenueId })}
          >
            {FUNDING_ARB_VENUES.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-short">做空场所（收高费率）</label>
          <select
            id="fa-wl-short"
            className="funding-arb-select"
            value={draft.shortVenue}
            onChange={e => onChange({ ...draft, shortVenue: e.target.value as FundingArbVenueId })}
          >
            {FUNDING_ARB_VENUES.filter(v => !isSyntheticSpotVenue(v.id)).map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-mingap">自定义费差收窄阈值 (%)</label>
          <input
            id="fa-wl-mingap"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.minGapAnnPct}
            placeholder="留空沿用全局"
            onChange={e => onChange({ ...draft, minGapAnnPct: e.target.value })}
          />
          <small>净年化低于此值触发收窄告警</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-open">开仓盘口价差目标 (bp)</label>
          <input
            id="fa-wl-open"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.openSpreadTargetBps}
            placeholder="例如 15"
            onChange={e => onChange({ ...draft, openSpreadTargetBps: e.target.value })}
          />
          <small>盘口开仓价差 ≥ 此值时提醒</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-close">平仓盘口价差目标 (bp)</label>
          <input
            id="fa-wl-close"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.closeSpreadTargetBps}
            placeholder="例如 -5"
            onChange={e => onChange({ ...draft, closeSpreadTargetBps: e.target.value })}
          />
          <small>盘口平仓价差 ≥ 此值时提醒</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-note">备注（最多 160 字）</label>
          <input
            id="fa-wl-note"
            type="text"
            className="funding-arb-input"
            value={draft.note}
            maxLength={160}
            placeholder="例如 CAP 核心套利仓位"
            onChange={e => onChange({ ...draft, note: e.target.value })}
          />
        </div>
        <div className="funding-arb-form-item">
          <label>飞书告警开关</label>
          <label className="funding-arb-check-label">
            <input
              type="checkbox"
              checked={draft.alertEnabled}
              onChange={e => onChange({ ...draft, alertEnabled: e.target.checked })}
            />
            启用本条自选的收窄 / 反转 / 更优腿 / 盘口告警
          </label>
        </div>
      </div>
      <div className="funding-arb-actions">
        <button type="button" className="button primary" disabled={saving} onClick={onSave}>
          {saving ? '保存中…' : '保存自选'}
        </button>
        <button type="button" className="button secondary" disabled={saving} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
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

function AdlSplitBanner({ plan }: { plan: FundingArbAdlSplitPlan }) {
  return (
    <div className="funding-arb-adl-banner" role="region" aria-label="双所空单抗 ADL 分仓方案">
      <div className="funding-arb-watch-top">
        <strong>
          策略 5A · HL + Lighter 50/50 双所空单抗 ADL 分仓方案（名义 ${plan.totalNotionalUsd.toLocaleString('en-US')} ≥ ${plan.thresholdUsd.toLocaleString('en-US')}）
        </strong>
        <span>
          加权毛净年化 <strong className="funding-arb-pos">{fmtAnnPct(plan.weightedNetAnn)}</strong>
          {' · '}扣费加权净年化 <strong className="funding-arb-pos">{fmtAnnPct(plan.weightedNetCapitalApr ?? plan.weightedNetAprAfterCost)}</strong>
          {plan.weightedNetCapitalApr !== null ? ' (91/9 净资本口径)' : ''}
        </span>
      </div>
      <div className="funding-arb-subtitle">
        多 <strong>{plan.longVenueName}</strong> 100% (${plan.totalNotionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.longAnn)})
        {' ↔ '}空 <strong>{plan.hlLeg.venueName}</strong> {plan.hlLeg.weightPct}% (${plan.hlLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.hlLeg.shortAnn)})
        {' + '}空 <strong>{plan.lighterLeg.venueName}</strong> {plan.lighterLeg.weightPct}% (${plan.lighterLeg.notionalUsd.toLocaleString('en-US')}, {fmtAnnPct(plan.lighterLeg.shortAnn)})
        {plan.weightedRoundTripBps !== null ? ` · 综合往返摩擦 ${fmtBps(plan.weightedRoundTripBps)}` : ''}
        {plan.weightedNetUsd !== null ? ` · 预计持有期净额 ${dollars(plan.weightedNetUsd)}` : ''}
      </div>
    </div>
  );
}

/** 两腿 24h 成交量与持仓量。只有当页前列、自选与详情会读取，其余行留空。 */
function LiquidityLine({ row }: { row: FundingArbOpportunityRow }) {
  const l = row.liquidity;
  if (!l || [l.longVolume24hUsd, l.shortVolume24hUsd, l.longOpenInterestUsd, l.shortOpenInterestUsd].every(v => v === null)) return null;
  const thin = l.notionalPctOfVolume !== null && l.notionalPctOfVolume > 1;
  return (
    <>
      <span className="funding-arb-cell-sub">
        24h 量 {fmtCompactUsd(l.longVolume24hUsd)} / {fmtCompactUsd(l.shortVolume24hUsd)} · OI {fmtCompactUsd(l.longOpenInterestUsd)} / {fmtCompactUsd(l.shortOpenInterestUsd)}
      </span>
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

function FundingArbDetailViewPanel({
  assetKey,
  hasNativeSpread,
  initialLegs,
  onExpired,
}: {
  assetKey: string;
  hasNativeSpread: boolean;
  initialLegs: PendingLegs | null;
  onExpired: () => void;
}) {
  const [longVenue, setLongVenue] = useState<FundingArbVenueId | null>(
    initialLegs && initialLegs.assetKey === assetKey ? initialLegs.longVenue : null,
  );
  const [shortVenue, setShortVenue] = useState<FundingArbVenueId | null>(
    initialLegs && initialLegs.assetKey === assetKey ? initialLegs.shortVenue : null,
  );
  const initialQuery = initialLegs?.assetKey === assetKey ? initialLegs.query : null;
  const [scenario, setScenario] = useState(() => scenarioValues(initialQuery ?? DEFAULT_FUNDING_ARB_QUERY));
  const [strategyScenario, setStrategyScenario] = useState(() => strategyScenarioValues(initialQuery ?? DEFAULT_FUNDING_ARB_QUERY));
  const [detailScenarioMore, setDetailScenarioMore] = useState(false);
  const hover = useMemo(createHoverStore, []);
  const [hours, setHours] = useState<FundingArbHours>(initialQuery ? FUNDING_ARB_WINDOW_RULES[initialQuery.window].hours : 72);
  const [execMode, setExecMode] = useState<FundingArbExecMode>(initialQuery?.execMode ?? 'taker');
  const [varTier, setVarTier] = useState<FundingArbVarTier>(initialQuery?.varTier ?? '1k');
  const [paybackBasis, setPaybackBasis] = useState<FundingArbPaybackBasis>(initialQuery?.paybackBasis ?? 'hist');

  const [wlDraft, setWlDraft] = useState<WatchlistFormDraft | null>(null);
  const [wlSaving, setWlSaving] = useState(false);
  const [wlError, setWlError] = useState<string | null>(null);
  const [wlNotice, setWlNotice] = useState<string | null>(null);
  const [lastDetail, setLastDetail] = useState<FundingArbDetailView | null>(null);
  const mountedRef = useRef(true);
  const wlSavingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const detailPath = useMemo(() => buildFundingArbDetailPath({
    ...scenario,
    ...strategyScenario,
    assetKey,
    longVenue,
    shortVenue,
    hours,
    execMode,
    varTier,
    paybackBasis,
  }), [assetKey, longVenue, shortVenue, hours, execMode, varTier, paybackBasis, scenario, strategyScenario]);

  const detailRes = useLiveResource<FundingArbDetailView>(detailPath, {
    intervalMs: FUNDING_ARB_DETAIL_POLL_MS,
    timeoutMs: FUNDING_ARB_READ_TIMEOUT_MS,
    onExpired,
  });

  useEffect(() => {
    if (detailRes.data && detailRes.data.assetKey === assetKey) {
      setLastDetail(detailRes.data);
    } else if (isClearableReadError(detailRes.error)) {
      setLastDetail(null);
    }
  }, [assetKey, detailRes.data, detailRes.error]);

  const now = useCoarseNow(1000, detailRes.receivedAt);
  const detail = isClearableReadError(detailRes.error) ? null
    : detailRes.data ?? (lastDetail?.assetKey === assetKey ? lastDetail : null);
  const readFailure = detailRes.status === 'offline' ? '网络离线'
    : detailRes.error ? '行情读取失败'
    : detailRes.status !== 'ready' || detailRes.resuming || !detailRes.data ? '正在核对行情' : undefined;
  const matrix = useMemo(() => detail ? detailMatrixRows(detail, now, readFailure) : [], [detail, now, readFailure]);
  const availableVenues = useMemo(() => matrix.filter(item => item.leg).map(item => item.venue), [matrix]);
  const selected = detail?.selectedPair;
  const pair = selected && availableVenues.includes(selected.longVenue) && availableVenues.includes(selected.shortVenue) ? selected : null;
  const activeLong = longVenue ?? selected?.longVenue ?? null;
  const activeShort = shortVenue ?? selected?.shortVenue ?? null;
  const canSwap = !!activeLong && !!activeShort && availableVenues.includes(activeLong)
    && availableVenues.includes(activeShort) && !isSyntheticSpotVenue(activeLong);

  const plotData = useMemo(
    () => (detail ? buildFundingArbPlotData(detail.history.points, detail.hours) : null),
    [detail],
  );
  const xTick = useMemo(() => fundingArbXTick(hours), [hours]);
  const nativeHref = hasNativeSpread ? fundingArbNativeHref(pair) : null;

  const swapLegs = useCallback(() => {
    if (!canSwap) return;
    setLongVenue(activeShort);
    setShortVenue(activeLong);
  }, [activeLong, activeShort, canSwap]);

  const pickLeg = useCallback((side: 'long' | 'short', venue: FundingArbVenueId) => {
    const next = resolveDetailLegPick({ side, venue, activeLong, activeShort, availableVenues });
    if (!next) return;
    setLongVenue(next.longVenue);
    setShortVenue(next.shortVenue);
  }, [activeLong, activeShort, availableVenues]);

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
      setWlNotice(`已保存自选：${parsed.body.assetKey}（多 ${venueLabel(parsed.body.longVenue)} / 空 ${venueLabel(parsed.body.shortVenue)}）`);
      void detailRes.refresh();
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
  }, [wlDraft, detailRes, onExpired]);

  if (!detail && detailRes.status === 'loading') {
    return <StatePanel kind="loading" title={`正在加载 ${assetKey} 多所资金费详情…`} />;
  }
  if (!detail) {
    return (
      <StatePanel kind="error" title="无法读取单币详情" detail={detailRes.error?.message ?? '请返回总览重试'}>
        <div className="funding-arb-actions">
          <a className="button secondary" href="#/funding-arb">返回总览</a>
          <button type="button" className="button primary" onClick={() => void detailRes.refresh()}>重试</button>
        </div>
      </StatePanel>
    );
  }

  return (
    <div className="funding-arb-page">
      <header className="funding-arb-header">
        <div className="funding-arb-title-group">
          <div className="funding-arb-title-row">
            <a className="button secondary" href="#/funding-arb">
              <ArrowLeft size={14} aria-hidden="true" />
              返回总览
            </a>
            <h1>{detail.symbol} 跨所资金费详情</h1>
            <span className="funding-arb-badge">{detail.category === 'equity' ? '股票 / ETF' : '加密永续'}</span>
            <span className="funding-arb-badge info">{availableVenues.length} 家在线报价</span>
            {matrix.length > availableVenues.length && <span className="funding-arb-badge">{matrix.length - availableVenues.length} 家暂停</span>}
          </div>
          <p className="funding-arb-subtitle">
            标的键 <span className="mono">{detail.assetKey}</span>
            {' · '}快照更新于 {fmtAge(detail.capturedAt, now)}（{fmtDateTime(detail.capturedAt)}）
          </p>
        </div>
        <div className="funding-arb-actions">
          {pair ? (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setWlNotice(null);
                setWlError(null);
                setWlDraft(draftFromOpportunity(pair));
              }}
            >
              <Star size={14} aria-hidden="true" />
              {pair.watchedId ? '已在自选 · 另存/编辑' : '加入自选监控'}
            </button>
          ) : null}
          {nativeHref ? (
            <a className="button secondary" href={nativeHref}>
              <ExternalLink size={14} aria-hidden="true" />
              去原生跨所套利
            </a>
          ) : null}
          <button type="button" className="button secondary" onClick={() => void detailRes.refresh()}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新详情
          </button>
        </div>
      </header>

      {wlNotice ? <Callout tone="success">{wlNotice}</Callout> : null}
      {detailRes.error ? (
        <Callout tone="warning">最新一次读取失败（{detailRes.error.message}），当前显示上次快照。</Callout>
      ) : null}

      {wlDraft ? (
        <section className="panel">
          <WatchlistEditor
            draft={wlDraft}
            saving={wlSaving}
            error={wlError}
            onChange={setWlDraft}
            onSave={() => void handleSaveWatchlist()}
            onCancel={() => { setWlDraft(null); setWlError(null); }}
          />
        </section>
      ) : null}

      <section className="panel">
        <div className="funding-arb-detail-bar">
          <label className="funding-arb-field">
            做多腿
            <select
              aria-label="详情做多场所"
              className="funding-arb-select"
              value={activeLong ?? ''}
              onChange={e => pickLeg('long', e.target.value as FundingArbVenueId)}
            >
              {activeLong === null ? <option value="" disabled>请选择做多场所</option> : null}
              {activeLong && !matrix.some(item => item.venue === activeLong) && <option disabled value={activeLong}>{venueLabel(activeLong)}（暂无报价）</option>}
              {matrix.map(({ venue, leg, reason }) => (
                <option key={venue} value={venue} disabled={!leg}>
                  {venueLabel(venue)} ({leg ? fmtAnnPct(leg.annualized) : reason})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="funding-arb-mini-btn"
            disabled={!canSwap}
            onClick={swapLegs}
            title="互换做多与做空方向"
          >
            <ArrowLeftRight size={13} aria-hidden="true" />
            互换方向
          </button>
          <label className="funding-arb-field">
            做空腿
            <select
              aria-label="详情做空场所"
              className="funding-arb-select"
              value={activeShort ?? ''}
              onChange={e => pickLeg('short', e.target.value as FundingArbVenueId)}
            >
              {activeShort === null ? <option value="" disabled>请选择做空场所</option> : null}
              {activeShort && !matrix.some(item => item.venue === activeShort) && <option disabled value={activeShort}>{venueLabel(activeShort)}（暂无报价）</option>}
              {matrix.filter(item => !isSyntheticSpotVenue(item.venue)).map(({ venue, leg, reason }) => (
                <option key={venue} value={venue} disabled={!leg}>
                  {venueLabel(venue)} ({leg ? fmtAnnPct(leg.annualized) : reason})
                </option>
              ))}
            </select>
          </label>

          <div className="funding-arb-seg" role="group" aria-label="历史曲线时间窗">
            {([24, 72, 168] as const).map(h => (
              <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)}>
                {h === 24 ? '24h' : h === 72 ? '3d' : '7d'}
              </button>
            ))}
          </div>

          <div className="funding-arb-seg" role="group" aria-label="执行模式">
            <button type="button" aria-pressed={execMode === 'taker'} onClick={() => setExecMode('taker')}>Taker</button>
            <button type="button" aria-pressed={execMode === 'maker'} onClick={() => setExecMode('maker')}>Maker</button>
          </div>

          <div className="funding-arb-seg" role="group" aria-label="Variational 深度档">
            {(['base', '1k', '100k'] as const).map(tier => (
              <button key={tier} type="button" aria-pressed={varTier === tier} onClick={() => setVarTier(tier)}>
                Var {tier === 'base' ? '基础' : tier}
              </button>
            ))}
          </div>

          <div className="funding-arb-seg" role="group" aria-label="回本口径">
            <button type="button" aria-pressed={paybackBasis === 'hist'} onClick={() => setPaybackBasis('hist')}>历史均值回本</button>
            <button type="button" aria-pressed={paybackBasis === 'current'} onClick={() => setPaybackBasis('current')}>实时费差回本</button>
          </div>
        </div>

        <ScenarioControls
          value={scenario}
          strategyValue={strategyScenario}
          showSpotControls={Boolean(pair?.spotPerp)}
          more={detailScenarioMore}
          onMoreChange={setDetailScenarioMore}
          apply={next => {
            setScenario(scenarioValues(next));
            setStrategyScenario(strategyScenarioValues(next));
          }}
        />
        {pair ? (
          <div className="panel-body">
            <div className="funding-arb-kpi-grid">
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">实时净年化（空 − 多）</span>
                <span className={`funding-arb-kpi-value ${pair.netAnn >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}`}>
                  {fmtAnnPct(pair.netAnn)}
                </span>
                <span className="funding-arb-kpi-sub">
                  折算 8h {fmtPctDirect(pair.rate8hPct, true, 4)} · 日收 {fmtBps(pair.dailyBps, true)}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">净年化历史均值（{detail.window}）· {historySourceLabel(pair)}</span>
                <span className="funding-arb-kpi-value">
                  {fmtAnnPct(pair.historyMeanAnn)}
                </span>
                {pair.historyAsOf != null ? (
                  <span className="funding-arb-kpi-sub">截至 {fmtDateTime(pair.historyAsOf)}</span>
                ) : null}
                <span className="funding-arb-kpi-sub">
                  {pair.stability?.sufficient ? `${stabilitySourceText(pair)} ` : null}
                  <span className={`funding-arb-badge ${stabilityGradeTone(pair.stability?.grade)}`}>
                    {stabilityLabel(pair)}
                  </span>
                  {pair.stability
                    ? ` · 同向 ${pair.stability.sameDirPct !== null ? `${pair.stability.sameDirPct.toFixed(0)}%` : '—'} · 翻转 ${pair.stability.flips} 次`
                    : null}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">双腿基础成本 · 未加滑点</span>
                <span className="funding-arb-kpi-value">
                  {fmtBps(pair.cost.roundTripBps, false)}
                </span>
                <span className="funding-arb-kpi-sub">
                  回本 {fmtDays(pair.cost.paybackDays)} · {paybackLabel(pair)}
                  {pair.cost.complete ? '' : ` · ${pair.cost.missingNote ?? '部分成本项缺失'}`}
                </span>
              </div>
              <div className="funding-arb-kpi-card">
                <span className="funding-arb-kpi-label">实时开 / 平盘口价差</span>
                <span className="funding-arb-kpi-value">
                  {fmtBps(pair.book.openSpreadBps, true)} / {fmtBps(pair.book.closeSpreadBps, true)}
                </span>
                <span className="funding-arb-kpi-sub">
                  {pair.book.note
                    ?? `多中间价 ${fmtPrice(pair.book.longMid)} · 空中间价 ${fmtPrice(pair.book.shortMid)}`}
                </span>
              </div>
            </div>

            {detail.adlSplitPlan && [detail.adlSplitPlan.longVenue, detail.adlSplitPlan.hlLeg.venue, detail.adlSplitPlan.lighterLeg.venue]
              .every(id => availableVenues.some(venue => venue === id))
              ? <AdlSplitBanner plan={detail.adlSplitPlan} /> : null}

            {detail.betterLeg && availableVenues.includes(detail.betterLeg.targetLongVenue) && availableVenues.includes(detail.betterLeg.targetShortVenue) ? (
              <div className="funding-arb-better-banner">
                <span>
                  <strong>同币种更优腿建议：</strong>
                  多 {venueLabel(detail.betterLeg.targetLongVenue)} / 空 {venueLabel(detail.betterLeg.targetShortVenue)}
                  {' · '}按{BASIS_LABEL[detail.betterLeg.liftBasis]}，年化提升 <strong className="funding-arb-pos">{fmtAnnPct(detail.betterLeg.liftAnn, true)}</strong>
                  {' '}（切换成本 {fmtBps(detail.betterLeg.switchCostBps, false)}，预计 {fmtDays(detail.betterLeg.switchPaybackDays)} 回本）
                </span>
                <button
                  type="button"
                  className="funding-arb-mini-btn active"
                  onClick={() => {
                    setLongVenue(detail.betterLeg!.targetLongVenue);
                    setShortVenue(detail.betterLeg!.targetShortVenue);
                  }}
                >
                  一键切换到推荐组合
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <TableEmpty>{readFailure || activeLong && !availableVenues.includes(activeLong) || activeShort && !availableVenues.includes(activeShort)
            ? '所选场所行情暂不可用，已暂停套利测算。行情恢复后将自动更新。'
            : '当前标的少于 2 家有效报价场所，无法构成跨所组合。'}</TableEmpty>
        )}
      </section>

      {pair && <Projection detail={detail} row={pair} now={now} native={hasNativeSpread}
        stale={detailRes.status === 'offline' || !!detailRes.error || !detail.capturedAt || now - detail.capturedAt > 90_000 || detail.capturedAt > now + 5_000} />}
      <section className="panel" aria-label="双腿年化与净费差历史走势">
        <div className="panel-heading">
          <h2>
            双腿年化与净费差历史走势（{detail.window} · 本地 {detail.history.stepMinutes} 分钟采样）
          </h2>
          <span className="muted">
            采样点 {detail.history.points.length} 个 · 间隔超 15 分钟自动断线
          </span>
        </div>
        {plotData ? (
          <>
            <div className="funding-arb-legend">
              <span><i className="funding-arb-swatch diff" />净年化费差（空 − 多）</span>
              <span><i className="funding-arb-swatch short" />做空腿 {activeShort ? venueLabel(activeShort) : ''}</span>
              <span><i className="funding-arb-swatch long" />做多腿 {activeLong ? venueLabel(activeLong) : ''}</span>
            </div>
            <div className="funding-arb-plot-box">
              <SvgPlot
                hover={hover}
                rows={plotData.rows}
                hoverRows={plotData.hoverRows}
                xDomain={plotData.xDomain}
                yDomain={plotData.yDomain}
                yTicks={plotData.yTicks}
                yTick={v => `${v.toFixed(0)}%`}
                xTick={xTick}
                layers={HISTORY_LAYERS}
                references={ZERO_REFS}
                margin={PLOT_MARGIN}
                height={268}
                label={`${detail.symbol} 跨所年化资金费率历史走势`}
                tooltip={raw => {
                  const r = raw as FundingArbPlotRow;
                  return (
                    <div className="chart-tip">
                      <strong>{fmtDateTime(r.time)}</strong>
                      <span>净费差：{r.diffPct !== null ? `${r.diffPct > 0 ? '+' : ''}${r.diffPct.toFixed(1)}%` : '—'}</span>
                      <span>做空腿：{r.shortPct !== null ? `${r.shortPct > 0 ? '+' : ''}${r.shortPct.toFixed(1)}%` : '—'}</span>
                      <span>做多腿：{r.longPct !== null ? `${r.longPct > 0 ? '+' : ''}${r.longPct.toFixed(1)}%` : '—'}</span>
                    </div>
                  );
                }}
              />
            </div>
            {detail.tracking && <ReplayCharts tracking={detail.tracking} domain={plotData.xDomain} hover={hover} hours={detail.hours} />}
          </>
        ) : (
          <TableEmpty>
            暂无该组合的本地采样曲线。正在积累同一合约的双腿盘口与费率，未核实的历史不会接入新合约。
          </TableEmpty>
        )}
      </section>

      <section className="panel" aria-label="交易所已结算资金费率核验">
        <div className="panel-heading">
          <h2>交易所已结算资金费率核验（24h / 3d / 7d）</h2>
          {detail.settled ? (
            <span className={`funding-arb-badge ${detail.settled.status === 'ready' ? 'ok' : detail.settled.status === 'partial' ? 'warn' : ''}`}>
              {SETTLED_STATUS_LABEL[detail.settled.status]}
            </span>
          ) : null}
        </div>
        {detail.settled ? (
          <>
            <p className="panel-note">{detail.settled.note}</p>
            <div className="funding-arb-settled-grid">
              <div className="funding-arb-settled-card">
                <h3>
                  <span>净已结算收益（空 − 多）</span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.net24hPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn24h)}）</div>
                  <div>3d：{fmtPctDirect(detail.settled.net3dPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn3d)}）</div>
                  <div>7d：{fmtPctDirect(detail.settled.net7dPct, true, 4)}（年化 {fmtAnnPct(detail.settled.netAnn7d)}）</div>
                </div>
              </div>
              <div className="funding-arb-settled-card">
                <h3>
                  <span>做多腿：{venueLabel(detail.settled.long.venue)}</span>
                  <span className={`funding-arb-badge ${detail.settled.long.status === 'ready' ? 'ok' : 'warn'}`}>
                    {SETTLED_STATUS_LABEL[detail.settled.long.status]}
                  </span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.long.sum24hPct, true, 4)}（{detail.settled.long.count24h} 次）</div>
                  <div>3d：{fmtPctDirect(detail.settled.long.sum3dPct, true, 4)}（{detail.settled.long.count3d} 次）</div>
                  <div>7d：{fmtPctDirect(detail.settled.long.sum7dPct, true, 4)}（{detail.settled.long.count7d} 次）</div>
                </div>
                {detail.settled.long.reason ? <small className="muted">{detail.settled.long.reason}</small> : null}
                {detail.settled.long.asOf != null ? <small className="muted">截至 {fmtDateTime(detail.settled.long.asOf)}</small> : null}
              </div>
              <div className="funding-arb-settled-card">
                <h3>
                  <span>做空腿：{venueLabel(detail.settled.short.venue)}</span>
                  <span className={`funding-arb-badge ${detail.settled.short.status === 'ready' ? 'ok' : 'warn'}`}>
                    {SETTLED_STATUS_LABEL[detail.settled.short.status]}
                  </span>
                </h3>
                <div className="funding-arb-settled-rows">
                  <div>24h：{fmtPctDirect(detail.settled.short.sum24hPct, true, 4)}（{detail.settled.short.count24h} 次）</div>
                  <div>3d：{fmtPctDirect(detail.settled.short.sum3dPct, true, 4)}（{detail.settled.short.count3d} 次）</div>
                  <div>7d：{fmtPctDirect(detail.settled.short.sum7dPct, true, 4)}（{detail.settled.short.count7d} 次）</div>
                </div>
                {detail.settled.short.reason ? <small className="muted">{detail.settled.short.reason}</small> : null}
                {detail.settled.short.asOf != null ? <small className="muted">截至 {fmtDateTime(detail.settled.short.asOf)}</small> : null}
              </div>
            </div>
          </>
        ) : (
          <TableEmpty>当前组合暂无可核验的已结算记录。</TableEmpty>
        )}
      </section>

      <section className="panel" aria-label="12 所横向对比矩阵">
        <div className="panel-heading">
          <h2>全场所横向对比矩阵（点击快速切换做多 / 做空腿）</h2>
          <span className="muted">按年化资金费率从低到高排列{matrix.length > availableVenues.length ? ' · 灰色场所暂停参与套利测算' : ''}</span>
        </div>
        {matrix.length === 0 ? (
          <TableEmpty>当前没有可用报价。</TableEmpty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约 / 计价</th>
                  <th>年化费率</th>
                  <th>单期 / 周期</th>
                  <th>下次结算</th>
                  <th>Bid / Ask</th>
                  <th>盘口点差</th>
                  <th>Taker 费率</th>
                  <th>24h 量 / OI</th>
                  <th>选择腿</th>
                </tr>
              </thead>
              <tbody>
                {matrix.map(({ leg, venue, contractSymbol, quoteCurrency, reason }) => {
                  if (!leg) return (
                    <tr key={venue} className="funding-arb-matrix-paused" aria-disabled="true">
                      <td><div className="funding-arb-cell-stack">
                        <strong>{venueLabel(venue)}</strong>
                        <span className="funding-arb-cell-sub">{reason}</span>
                      </div></td>
                      <td className="mono"><div className="funding-arb-cell-stack">
                        <span>{contractSymbol}</span><span className="funding-arb-cell-sub">{quoteCurrency}</span>
                      </div></td>
                      {Array.from({ length: 7 }, (_, i) => <td key={i} className="num">—</td>)}
                      <td><div className="funding-arb-row-actions">
                        <button type="button" className="funding-arb-mini-btn" disabled>{venue === activeLong ? '当前做多' : '设为做多'}</button>
                        {!isSyntheticSpotVenue(venue) && <button type="button" className="funding-arb-mini-btn" disabled>{venue === activeShort ? '当前做空' : '设为做空'}</button>}
                      </div></td>
                    </tr>
                  );
                  const isLong = leg.venue === activeLong;
                  const isShort = leg.venue === activeShort;
                  const rowCls = isLong ? 'funding-arb-matrix-row-long' : isShort ? 'funding-arb-matrix-row-short' : '';
                  return (
                    <tr key={leg.venue} className={rowCls}>
                      <td>
                        <div className="funding-arb-cell-stack">
                          <strong>{leg.venueName}</strong>
                          <span className="funding-arb-cell-sub">
                            {leg.kind.toUpperCase()}
                            {leg.marketStatus === 'closed' ? ' · 休市' : ''}
                            {leg.scaled ? ' · 倍率' : ''}
                          </span>
                        </div>
                      </td>
                      <td className="mono">
                        <div className="funding-arb-cell-stack">
                          <span>{leg.contractSymbol}</span>
                          <span className="funding-arb-cell-sub">{leg.quoteCurrency}</span>
                        </div>
                      </td>
                      <td className={`num ${leg.annualized >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}`}>
                        <strong>{fmtAnnPct(leg.annualized)}</strong>
                      </td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{leg.rate !== null ? fmtPctDirect(leg.rate * 100, true, 4) : '—'}</span>
                          <span className="funding-arb-cell-sub">{fmtInterval(leg.intervalHours)}</span>
                        </div>
                      </td>
                      <td className="num">{fmtCountdown(leg.nextFundingAt, now)}</td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtPrice(leg.bid)} / {fmtPrice(leg.ask)}</span>
                          <span className="funding-arb-cell-sub">Mark {fmtPrice(leg.mark)}</span>
                        </div>
                      </td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtBps(leg.spreadBps, false)}</span>
                          {(leg.spread1kBps !== null || leg.spread100kBps !== null) ? (
                            <span className="funding-arb-cell-sub">
                              1k {fmtBps(leg.spread1kBps, false)} · 100k {fmtBps(leg.spread100kBps, false)}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="num">{fmtBps(leg.takerFeeBps, false)}</td>
                      <td className="num">
                        <div className="funding-arb-cell-stack">
                          <span>{fmtCompactUsd(leg.volume24hUsd)}</span>
                          <span className="funding-arb-cell-sub">OI {fmtCompactUsd(leg.openInterestUsd)}</span>
                        </div>
                      </td>
                      <td>
                        <div className="funding-arb-row-actions">
                          <button
                            type="button"
                            className={`funding-arb-mini-btn${isLong ? ' active' : ''}`}
                            onClick={() => pickLeg('long', leg.venue)}
                          >
                            {isLong ? '当前做多' : '设为做多'}
                          </button>
                          {!isSyntheticSpotVenue(leg.venue) ? (
                            <button
                              type="button"
                              className={`funding-arb-mini-btn${isShort ? ' accent' : ''}`}
                              onClick={() => pickLeg('short', leg.venue)}
                            >
                              {isShort ? '当前做空' : '设为做空'}
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

const FundingArbOpportunityTableRow = memo(function FundingArbOpportunityTableRow({
  row, hasNativeSpread, storageAvailable, now, stale, onOpenDetail, onWatchRow,
}: {
  row: FundingArbOpportunityRow;
  hasNativeSpread: boolean;
  storageAvailable: boolean;
  now: number;
  stale: boolean;
  onOpenDetail: (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId) => void;
  onWatchRow: (row: FundingArbOpportunityRow) => void;
}) {
  const nativeHref = hasNativeSpread ? fundingArbNativeHref(row) : null;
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
          <span className="funding-arb-cell-sub">{row.venueCount} 家在线</span>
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
            {row.stability ? (
              <span className="funding-arb-cell-sub">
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
  const [showFilters, setShowFilters] = useState(() => !window.matchMedia('(max-width: 720px)').matches);
  const [section, setSection] = useState<FundingArbSection>(() => loadFundingArbSection());
  const [scenarioMore, setScenarioMore] = useState(false);
  const [minGapInput, setMinGapInput] = useState(() => query.minGapAnnPct === null ? '' : String(query.minGapAnnPct));
  const [maxPaybackInput, setMaxPaybackInput] = useState(() => query.maxPaybackDays === null ? '' : String(query.maxPaybackDays));
  const [minGapError, setMinGapError] = useState<string | null>(null);
  const [maxPaybackError, setMaxPaybackError] = useState<string | null>(null);
  useEffect(() => { saveFundingArbPrefs(query); }, [query]);
  useEffect(() => { saveFundingArbSection(section); }, [section]);
  const [searchInput, setSearchInput] = useState('');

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
      updateQuery({ search: raw.trim().slice(0, 40) });
    }, FILTER_DEBOUNCE_MS);
  }, [updateQuery]);

  const resetFilters = useCallback(() => {
    clearFilterTimers();
    setMinGapInput('');
    setMaxPaybackInput('');
    setMinGapError(null);
    setMaxPaybackError(null);
    setSearchInput('');
    setQuery(DEFAULT_FUNDING_ARB_QUERY);
  }, [clearFilterTimers]);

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
    return (
      <FundingArbDetailViewPanel
        key={assetKey}
        assetKey={assetKey}
        hasNativeSpread={hasNativeSpread}
        initialLegs={pendingLegs}
        onExpired={onExpired}
      />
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
      {showAlerts && <FundingArbAlertsPanel onExpired={onExpired} onClose={() => setShowAlerts(false)} />}
      {section === 'multileg' && (
        <FundingArbMultiLeg
          hasNativeSpread={hasNativeSpread}
          onExpired={onExpired}
          onOpenDetail={openDetailWithLegs}
        />
      )}
      {section === 'report' && <TrackingPanel report={data.tracking} />}
      {section === 'portfolio' && <FundingArbPortfolio data={data} hasNativeSpread={hasNativeSpread} onExpired={onExpired} stale={stale} onOpenDetail={openDetailWithLegs} />}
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

        <ScenarioControls
          key={JSON.stringify([scenarioValues(query), strategyScenarioValues(query)])}
          value={query}
          strategyValue={query}
          showSpotControls={(query.strategy ?? 'all') === 'spotPerp'}
          more={scenarioMore}
          onMoreChange={setScenarioMore}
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
                onClick={() => updateQuery({ strategy: opt.id as FundingArbStrategyFilter })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="funding-arb-filter-toggle" aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}>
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
              {(['24h', '3d', '7d'] as const).map(w => (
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
              className="funding-arb-input search"
              value={searchInput}
              placeholder="搜币种，如 CAP / BTC"
              onChange={e => handleSearchChange(e.target.value)}
            />

            <button type="button" className="funding-arb-mini-btn" onClick={resetFilters}>重置筛选</button>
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
