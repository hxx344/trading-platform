// 原生跨所 4/6/8 腿资金费率套利求解器主面板（#/funding-arb「多腿求解」页签，docs/funding-arb.md）。
// - 零内联 style=、零 <style>/<script>、严格 CSP 兼容；进度条统一使用原生 <progress value max>；
// - 仅在页签激活时通过 useLiveResource 轮询 GET /api/funding-arb/multi-leg，切走即停，失败/离线保留旧快照并标陈旧。
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { multiLegWatchReason } from '../../../src/funding-arb/multi-leg-types.ts';
import type {
  FundingArbMultiLegView,
  MultiLegCandidateRow,
  MultiLegCountFilter,
  MultiLegQuery,
  MultiLegSortKey,
  MultiLegTopologyFilter,
} from '../../../src/funding-arb/multi-leg-types.ts';
import type {
  FundingArbCategory,
  FundingArbVenueId,
} from '../../../src/funding-arb/types.ts';
import { ApiError } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { dollars } from './FundingArbReturns.tsx';
import {
  fmtAge,
  fmtAnnPct,
  fmtBps,
  fmtDays,
  fmtPctDirect,
  fundingArbDetailHash,
  stabilityGradeLabel,
  stabilityGradeTone,
} from './funding-arb-form.ts';
import {
  adlRiskLabel,
  adlRiskTone,
  applyMultiLegPreset,
  buildFundingArbMultiLegPath,
  buildMultiLegScorePillars,
  clampMeterValue,
  CURATED_MULTI_LEG_QUERY,
  draftFromMultiLegQuery,
  fmtCompactUsd,
  fmtCorr,
  fmtLeverage,
  fmtScore,
  fmtSigma,
  fmtUsd,
  formatCompactSubScores,
  formatCrossExComparison,
  formatMultiLegScoreBreakdown,
  formatQualitySummary,
  formatWearStatusNote,
  FUNDING_ARB_MULTI_LEG_POLL_MS,
  FUNDING_ARB_MULTI_LEG_TIMEOUT_MS,
  isCuratedMultiLegPreset,
  isMultiLegAutoRefreshPaused,
  isMultiLegViewStale,
  loadMultiLegPrefs,
  MULTI_LEG_ADVANCED_PARAM_FIELDS,
  MULTI_LEG_CATEGORY_OPTIONS,
  MULTI_LEG_COUNT_OPTIONS,
  MULTI_LEG_NATIVE_VENUES,
  MULTI_LEG_PRIMARY_PARAM_FIELDS,
  MULTI_LEG_SORT_OPTIONS,
  MULTI_LEG_TOPOLOGY_OPTIONS,
  multiLegBasisLabel,
  multiLegPairNativeHref,
  multiLegStabilitySourceLabel,
  multiLegTopologyBadge,
  pairRoleLabel,
  pairRoleTone,
  reconcileMultiLegIncomingSnapshot,
  requestMultiLegManualRefresh,
  resolveMultiLegCategoryChange,
  resolveMultiLegDisplayView,
  saveMultiLegPrefs,
  scoreTone,
  toggleMultiLegExpandedRow,
  validateMultiLegAnchorInput,
  validateMultiLegParamsDraft,
  type MultiLegParamsDraft,
  type MultiLegPinnedState,
} from './funding-arb-multi-leg-form.ts';
import { FUNDING_ARB_CURATED_EXCLUDE_VENUES } from '../../../src/funding-arb/types.ts';

const ANCHOR_DEBOUNCE_MS = 250;
const AUTH_OR_DISABLED_STATUSES = new Set([401, 403, 404, 423]);
const isClearableReadError = (error: Error | null): boolean =>
  error instanceof ApiError && AUTH_OR_DISABLED_STATUSES.has(error.status);

interface FundingArbMultiLegProps {
  active?: boolean;
  hasNativeSpread: boolean;
  onExpired: () => void;
  onOpenDetail: (assetKey: string, longVenue: FundingArbVenueId, shortVenue: FundingArbVenueId) => void;
}

const MultiLegExpandedDetail = memo(function MultiLegExpandedDetail({
  row,
  hasNativeSpread,
  onOpenDetail,
}: {
  row: MultiLegCandidateRow;
  hasNativeSpread: boolean;
  onOpenDetail: FundingArbMultiLegProps['onOpenDetail'];
}) {
  const pillars = useMemo(() => buildMultiLegScorePillars(row.score), [row.score]);
  const wearNote = formatWearStatusNote(row.wear);

  return (
    <div className="funding-arb-ml-detail-box" role="region" aria-label={`${row.id} 单所保证金护盾与逐腿拆解`}>
      <div className="funding-arb-ml-score-strip">
        <div className="funding-arb-ml-score-head">
          <strong>五维综合评分拆解（{fmtScore(row.score.total)} / 100）</strong>
          <span className="muted">
            {formatMultiLegScoreBreakdown(row.score, row.costComplete, row.utilization.belowCrossEx)}
          </span>
        </div>
        <div className="funding-arb-ml-score-grid">
          {pillars.map(p => (
            <div key={p.key} className="funding-arb-ml-score-card">
              <div className="funding-arb-ml-score-card-top">
                <span>{p.label}（权重 {p.weightPct}%）</span>
                <strong className="mono">{fmtScore(p.subScore)} · +{p.weightedPoints.toFixed(1)}</strong>
              </div>
              <progress
                className={`funding-arb-ml-meter ${p.tone}`}
                value={p.meterValue}
                max={100}
                aria-label={`${p.label}子分 ${fmtScore(p.subScore)}`}
              />
            </div>
          ))}
        </div>
        {wearNote ? (
          <p className={!row.wear.costComplete ? 'funding-arb-warn' : 'muted'}>{wearNote}</p>
        ) : null}
        {row.notes.length > 0 ? (
          <p className="muted">{row.notes.join(' · ')}</p>
        ) : null}
      </div>

      <div className="funding-arb-ml-subpanel">
        <div className="funding-arb-ml-subhead">
          <h3>(a) 单所保证金压力与配资建议表（每所内部多空相关对冲减震）</h3>
          <span className="muted">
            总建议保证金 {fmtUsd(row.utilization.requiredMarginUsd)} · 未对冲双腿基线 {fmtUsd(row.utilization.baselineMarginUsd)} · 节约 {fmtPctDirect(row.utilization.marginSavedPct, false, 1)}（{fmtUsd(row.utilization.marginSavedUsd)}）
            {row.utilization.crossExEffectiveLeverage !== null
              ? ` · CrossEx 同口径基准 ${fmtLeverage(row.utilization.crossExEffectiveLeverage)}`
              : ' · CrossEx 未覆盖双腿'}
          </span>
        </div>
        <div className="table-wrap">
          <table className="data funding-arb-ml-subtable" aria-label="单所保证金压力与配资建议表">
            <thead>
              <tr>
                <th>交易所</th>
                <th>所持多腿（名义 / 权重 / 费率）</th>
                <th>所持空腿（名义 / 权重 / 费率）</th>
                <th>建议分配保证金</th>
                <th>1d 波动对冲减震</th>
                <th>维持保证金 MM / IM</th>
                <th>安全距离 & 3σ 极端占比</th>
              </tr>
            </thead>
            <tbody>
              {row.venueBreakdown.map(vb => (
                <tr key={vb.venue}>
                  <td>
                    <div className="funding-arb-cell-stack">
                      <strong>{vb.venueName}</strong>
                      <span className="funding-arb-cell-sub">
                        双边有效杠杆 {fmtLeverage(vb.venueEffectiveLeverage)} · 净敞口 {fmtUsd(vb.netExposureUsd, true)}
                      </span>
                    </div>
                  </td>
                  <td>
                    <div className="funding-arb-cell-stack">
                      {vb.longLegs.map(leg => (
                        <span key={leg.assetKey} className="funding-arb-ml-leg-line">
                          <span className="funding-arb-badge ok">多</span>
                          <strong>{leg.symbol}</strong>
                          <span className="mono">{fmtUsd(leg.notionalUsd)} ({leg.pairWeightPct.toFixed(0)}%)</span>
                          <span className="funding-arb-cell-sub">费率 {fmtAnnPct(leg.annualized)} · ≤{leg.effectiveMaxLeverage}×</span>
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <div className="funding-arb-cell-stack">
                      {vb.shortLegs.map(leg => (
                        <span key={leg.assetKey} className="funding-arb-ml-leg-line">
                          <span className="funding-arb-badge accent">空</span>
                          <strong>{leg.symbol}</strong>
                          <span className="mono">{fmtUsd(leg.notionalUsd)} ({leg.pairWeightPct.toFixed(0)}%)</span>
                          <span className="funding-arb-cell-sub">费率 {fmtAnnPct(leg.annualized)} · ≤{leg.effectiveMaxLeverage}×</span>
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="num">
                    <div className="funding-arb-cell-stack">
                      <strong>{fmtUsd(vb.recommendedMarginUsd)}（{vb.marginSharePct.toFixed(1)}%）</strong>
                      <progress
                        className="funding-arb-ml-meter accent"
                        value={clampMeterValue(vb.marginSharePct)}
                        max={100}
                        aria-label={`${vb.venueName} 建议保证金占比 ${vb.marginSharePct.toFixed(1)}%`}
                      />
                      <span className="funding-arb-cell-sub">未对冲基线 {fmtUsd(vb.baselineMarginUsd)}</span>
                    </div>
                  </td>
                  <td className="num">
                    <div className="funding-arb-cell-stack">
                      <span>{fmtUsd(vb.rawDailyVolUsd)} → <strong>{fmtUsd(vb.hedgedDailyVolUsd)}</strong></span>
                      <span className="funding-arb-cell-sub funding-arb-pos">
                        减震 {vb.volReductionPct.toFixed(1)}% · 所内 ρ≥{fmtCorr(vb.minIntraVenueCorr)}
                      </span>
                    </div>
                  </td>
                  <td className="num">
                    <div className="funding-arb-cell-stack">
                      <span>MM {fmtUsd(vb.maintenanceMarginUsd)}</span>
                      <span className="funding-arb-cell-sub">IM {fmtUsd(vb.initialMarginUsd)}</span>
                    </div>
                  </td>
                  <td className="num">
                    <div className="funding-arb-cell-stack">
                      <strong className={vb.safetySigmaMultiple >= 3 ? 'funding-arb-pos' : 'funding-arb-warn'}>
                        {fmtSigma(vb.safetySigmaMultiple)}
                      </strong>
                      <span className="funding-arb-cell-sub">
                        3σ 波动 {fmtUsd(vb.stress3SigmaUsd)}（占保证金 {vb.stress3SigmaPctOfMargin.toFixed(1)}%）
                      </span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="funding-arb-ml-subpanel">
        <div className="funding-arb-ml-subhead">
          <h3>(b) 逐标的跨所对拆解与原生执行入口（全局每个标的多空名义 1:1 严格配平）</h3>
          <span className="muted">
            总单边名义 {fmtUsd(row.utilization.singleSideNotionalUsd)}（双边总持仓 {fmtUsd(row.utilization.grossNotionalUsd)}）
          </span>
        </div>
        <div className="table-wrap">
          <table className="data funding-arb-ml-subtable" aria-label="逐标的跨所对拆解表">
            <thead>
              <tr>
                <th>标的 & 角色</th>
                <th>做多场所 ↔ 做空场所</th>
                <th>配比名义金额</th>
                <th>单对费差年化</th>
                <th>开平基差 & 往返磨损</th>
                <th>执行与详情入口</th>
              </tr>
            </thead>
            <tbody>
              {row.pairs.map(pair => {
                const nativeHref = multiLegPairNativeHref(pair, hasNativeSpread);
                const detailHref = fundingArbDetailHash(pair.assetKey);
                return (
                  <tr key={`${pair.assetKey}:${pair.longVenue}:${pair.shortVenue}`}>
                    <td>
                      <div className="funding-arb-cell-stack">
                        <div className="funding-arb-pair-label">
                          <a
                            href={detailHref}
                            onClick={() => onOpenDetail(pair.assetKey, pair.longVenue, pair.shortVenue)}
                          >
                            <strong>{pair.symbol}</strong>
                          </a>
                          <span className={`funding-arb-badge ${pairRoleTone(pair.role)}`}>
                            {pairRoleLabel(pair)}
                          </span>
                          {pair.isAnchor ? <span className="funding-arb-badge warn">锚定标的</span> : null}
                        </div>
                        <span className="funding-arb-cell-sub">
                          {pair.category === 'equity' ? '股票 / ETF' : '加密永续'} · 1d 波动 {(pair.dailyVol * 100).toFixed(2)}%
                          {pair.marketCapRank != null ? ` · #${pair.marketCapRank}` : ''}
                          {pair.fdvUsd !== null ? ` · FDV ${fmtCompactUsd(pair.fdvUsd)}` : ''}
                          {pair.minLegOiUsd !== null
                            ? ` · 腿OI ${fmtCompactUsd(pair.minLegOiUsd)}`
                            : pair.totalOiUsd !== null
                              ? ` · 全网OI ${fmtCompactUsd(pair.totalOiUsd)}`
                              : ''}
                          {pair.crossExAvailable && pair.crossExEffectiveLeverage !== null
                            ? ` · CrossEx ${fmtLeverage(pair.crossExEffectiveLeverage)}`
                            : ' · CrossEx未覆盖'}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div className="funding-arb-cell-stack">
                        <span>
                          多 <strong>{pair.longVenueName}</strong>（{fmtAnnPct(pair.longAnn)}）
                        </span>
                        <span>
                          空 <strong>{pair.shortVenueName}</strong>（{fmtAnnPct(pair.shortAnn)}）
                        </span>
                        <span className="funding-arb-cell-sub mono">
                          {pair.longSymbol} ({pair.longQuoteCurrency}) ↔ {pair.shortSymbol} ({pair.shortQuoteCurrency})
                        </span>
                      </div>
                    </td>
                    <td className="num">
                      <div className="funding-arb-cell-stack">
                        <strong>{fmtUsd(pair.notionalUsd)}</strong>
                        <span className="funding-arb-cell-sub">权重 {pair.weightSharePct.toFixed(1)}%</span>
                      </div>
                    </td>
                    <td className="num">
                      <div className="funding-arb-cell-stack">
                        <strong className={pair.effectiveAnn >= 0 ? 'funding-arb-pos' : 'funding-arb-neg'}>
                          {fmtAnnPct(pair.effectiveAnn)}
                        </strong>
                        <span className="funding-arb-cell-sub">
                          实时 {fmtAnnPct(pair.netAnn)}
                          {pair.historyMeanAnn !== null ? ` · 历史 ${fmtAnnPct(pair.historyMeanAnn)}` : ''}
                          {pair.pairStdAnn !== null ? ` · σ ${(pair.pairStdAnn * 100).toFixed(1)}%` : ''}
                        </span>
                      </div>
                    </td>
                    <td className="num">
                      <div className="funding-arb-cell-stack">
                        <span>
                          开 {fmtBps(pair.openSpreadBps, true)} / 平 {fmtBps(pair.closeSpreadBps, true)}
                        </span>
                        {pair.costComplete ? (
                          <span className="funding-arb-cell-sub">
                            磨损 {fmtBps(pair.wearBps, false)}（{dollars(pair.wearUsd, false)}）
                          </span>
                        ) : (
                          <span className="funding-arb-cell-sub funding-arb-warn">
                            {pair.missingCostNote ?? '缺实时点差或费率'}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="funding-arb-row-actions">
                        <a
                          className="funding-arb-mini-btn"
                          href={detailHref}
                          onClick={() => onOpenDetail(pair.assetKey, pair.longVenue, pair.shortVenue)}
                        >
                          费率详情
                        </a>
                        {nativeHref ? (
                          <a className="funding-arb-mini-btn accent" href={nativeHref}>
                            <ExternalLink size={12} aria-hidden="true" />
                            原生跨所
                          </a>
                        ) : (
                          <span className="funding-arb-cell-sub">暂不支持直跳</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
});

const MultiLegCandidateTableRow = memo(function MultiLegCandidateTableRow({
  row,
  historyWindow,
  expanded,
  hasNativeSpread,
  onToggle,
  onOpenDetail,
}: {
  row: MultiLegCandidateRow;
  historyWindow: MultiLegQuery['window'];
  expanded: boolean;
  hasNativeSpread: boolean;
  onToggle: (id: string) => void;
  onOpenDetail: FundingArbMultiLegProps['onOpenDetail'];
}) {
  const badge = multiLegTopologyBadge(row);
  const wearNote = formatWearStatusNote(row.wear);
  const tone = scoreTone(row.score.total);
  const cxCmp = formatCrossExComparison(row.utilization);
  const qualitySummary = formatQualitySummary(row.quality);
  const reason = multiLegWatchReason(row);
  const { expectedNetUsd, conservativeNetUsd, holdingHours, netRoeAnn } = row.yield;

  return (
    <Fragment>
      <tr className={expanded ? 'funding-arb-ml-row-expanded' : undefined}>
        <td>
          <div className="funding-arb-cell-stack">
            <div className="funding-arb-pair-label">
              <span className="funding-arb-badge accent">{badge}</span>
              <span className="funding-arb-badge">{row.category === 'equity' ? '股票ETF' : '加密'}</span>
              {row.quality ? (
                <span className={`funding-arb-badge ${adlRiskTone(row.quality.adlRiskLevel)}`}>
                  {adlRiskLabel(row.quality.adlRiskLevel)}
                </span>
              ) : null}
              {row.quality?.oiFallbackUsed ? (
                <span className="funding-arb-badge info">OI 未披露·按量核验</span>
              ) : null}
              {row.hasAnchor ? <span className="funding-arb-badge warn">含锚定</span> : null}
            </div>
            <strong>{row.symbols.join(' + ')}</strong>
            {reason
              ? <span className="funding-arb-cell-sub funding-arb-warn">观察 · {reason}</span>
              : <span className="funding-arb-cell-sub funding-arb-pos">达标 · {stabilityGradeLabel(row.stability.grade)}</span>}
            {qualitySummary ? (
              <span className="funding-arb-cell-sub">{qualitySummary}</span>
            ) : null}
            <button
              type="button"
              className={`funding-arb-mini-btn ${expanded ? 'active' : 'accent'}`}
              aria-expanded={expanded}
              onClick={() => onToggle(row.id)}
            >
              {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
              {expanded ? '收起详情' : '保证金与拆解'}
            </button>
          </div>
        </td>
        <td className="num">
          <div className="funding-arb-cell-stack">
            <strong className={expectedNetUsd === null ? 'muted' : expectedNetUsd > 0 ? 'funding-arb-pos' : 'funding-arb-neg'}>
              {holdingHours}h 净额 {dollars(expectedNetUsd)}
            </strong>
            <span className={`funding-arb-cell-sub ${conservativeNetUsd != null && conservativeNetUsd <= 0 ? 'funding-arb-neg' : ''}`}>
              保守净额 {dollars(conservativeNetUsd)}
            </span>
            <span className="funding-arb-cell-sub">
              {multiLegBasisLabel(row.yield.basisUsed)} · <span className="funding-arb-ml-nowrap">净 ROE {fmtAnnPct(netRoeAnn)}</span>
            </span>
            <span className="funding-arb-cell-sub">
              实时 {fmtAnnPct(row.yield.grossCurrentAnn)} · <span className="funding-arb-ml-nowrap">历史 {fmtAnnPct(row.yield.grossHistoryAnn)}</span>
            </span>
          </div>
        </td>
        <td>
          <div className="funding-arb-cell-stack funding-arb-ml-venue-list">
            {row.venueBreakdown.map(vb => (
              <div key={vb.venue} className="funding-arb-ml-venue-chip">
                <strong>{vb.venueName}</strong>
                <span className="funding-arb-pos">
                  多 {vb.longLegs.map(l => `${l.symbol}(${l.pairWeightPct.toFixed(0)}%)`).join('+')}
                </span>
                <span className="funding-arb-ml-sep">/</span>
                <span className="funding-arb-ml-short-tag">
                  空 {vb.shortLegs.map(l => `${l.symbol}(${l.pairWeightPct.toFixed(0)}%)`).join('+')}
                </span>
                <span className="funding-arb-cell-sub">减震 {vb.volReductionPct.toFixed(0)}%</span>
              </div>
            ))}
          </div>
        </td>
        <td className="num">
          <div className="funding-arb-cell-stack">
            <div className="funding-arb-pair-label">
              <strong>综合 {fmtScore(row.score.total)}</strong>
              {!row.costComplete ? (
                <span className="funding-arb-badge warn">限幅</span>
              ) : row.utilization.belowCrossEx ? (
                <span className="funding-arb-badge warn">低于CrossEx</span>
              ) : null}
            </div>
            <progress
              className={`funding-arb-ml-meter ${tone}`}
              value={clampMeterValue(row.score.total)}
              max={100}
              aria-label={`综合评分 ${fmtScore(row.score.total)}`}
            />
            <span className="funding-arb-cell-sub">{formatCompactSubScores(row.score)}</span>
          </div>
        </td>
        <td className="num">
          <div className="funding-arb-cell-stack">
            <strong>
              单边 {fmtLeverage(row.utilization.effectiveSingleSideLeverage)}
            </strong>
            <span
              className={`funding-arb-cell-sub ${
                cxCmp.tone === 'ok' ? 'funding-arb-pos' : cxCmp.tone === 'warn' ? 'funding-arb-warn' : ''
              }`}
            >
              {cxCmp.text}
            </span>
            <span className="funding-arb-cell-sub">
              最差减震 {fmtPctDirect(row.utilization.worstVenueVolReductionPct, false, 1)} · 需保 {fmtUsd(row.utilization.requiredMarginUsd)} · 安全 ≥{fmtSigma(row.utilization.minVenueSafetySigma)}
            </span>
          </div>
        </td>
        <td className="num">
          <div className="funding-arb-cell-stack">
            {row.wear.costComplete ? (
              <>
                <span>磨损 {fmtBps(row.wear.totalWearBps, false)}（{dollars(row.wear.totalWearUsd, false)}）</span>
                <span className="funding-arb-cell-sub">回本 {fmtDays(row.wear.paybackDays)}</span>
                {wearNote ? <span className="funding-arb-cell-sub">{wearNote}</span> : null}
              </>
            ) : (
              <>
                <span className="funding-arb-badge warn">磨损数据未齐</span>
                <span className="funding-arb-cell-sub funding-arb-warn">{wearNote}</span>
              </>
            )}
          </div>
        </td>
        <td>
          <div className="funding-arb-cell-stack">
            <div className="funding-arb-pair-label">
              <span className={`funding-arb-badge ${stabilityGradeTone(row.stability.grade)}`}>
                {stabilityGradeLabel(row.stability.grade)}
              </span>
              {historyWindow === '30d' && row.stability.source === 'sampled' ? (
                <span className="funding-arb-badge info">7d采样</span>
              ) : null}
              <span className="funding-arb-cell-sub">{multiLegStabilitySourceLabel(row.stability)}</span>
              {row.stability.directionFlipped ? <span className="funding-arb-badge err">已反转</span> : null}
            </div>
            <span className="funding-arb-cell-sub mono">
              所内 ρ≥{fmtCorr(row.stability.minIntraVenueCorr)}（均 {fmtCorr(row.stability.avgIntraVenueCorr)}）
            </span>
            <span className="funding-arb-cell-sub">
              {row.stability.stdNetAnn !== null ? `费差σ ${(row.stability.stdNetAnn * 100).toFixed(1)}% · ` : ''}
              同向 {row.stability.sameDirPct !== null ? `${row.stability.sameDirPct.toFixed(0)}%` : '—'}
              {' · '}翻转 {row.stability.flips}
            </span>
          </div>
        </td>
      </tr>
      {expanded ? (
        <tr className="funding-arb-ml-detail-row">
          <td colSpan={7}>
            <MultiLegExpandedDetail
              row={row}
              hasNativeSpread={hasNativeSpread}
              onOpenDetail={onOpenDetail}
            />
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
});

export function FundingArbMultiLeg({
  active = true,
  hasNativeSpread,
  onExpired,
  onOpenDetail,
}: FundingArbMultiLegProps) {
  const [query, setQuery] = useState<MultiLegQuery>(() => loadMultiLegPrefs());
  const [paramsDraft, setParamsDraft] = useState<MultiLegParamsDraft>(() => draftFromMultiLegQuery(query));
  const [paramsError, setParamsError] = useState<string | null>(null);
  const [{ showAdvanced }, changeDisplay] = useListFilters('funding.multiLeg', { showAdvanced: false });
  const [anchorInput, setAnchorInput] = useState(() => query.anchorSymbol);
  const [anchorError, setAnchorError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pinned, setPinned] = useState<MultiLegPinnedState | null>(null);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const anchor = validateMultiLegAnchorInput(anchorInput, query.category);
    saveMultiLegPrefs(anchor.ok ? { ...query, anchorSymbol: anchor.anchorSymbol } : query);
  }, [query, anchorInput]);

  useEffect(() => () => {
    if (anchorTimerRef.current !== undefined) clearTimeout(anchorTimerRef.current);
  }, []);

  const multiLegPath = useMemo(() => buildFundingArbMultiLegPath(query), [query]);
  const autoRefreshPaused = isMultiLegAutoRefreshPaused(pinned, multiLegPath);
  const multiLegRes = useLiveResource<FundingArbMultiLegView>(multiLegPath, {
    intervalMs: autoRefreshPaused ? null : FUNDING_ARB_MULTI_LEG_POLL_MS,
    timeoutMs: FUNDING_ARB_MULTI_LEG_TIMEOUT_MS,
    enabled: active,
    onExpired,
  });

  const clearableError = isClearableReadError(multiLegRes.error);
  const [lastView, setLastView] = useState<FundingArbMultiLegView | null>(null);
  useEffect(() => {
    if (multiLegRes.data) {
      setLastView(multiLegRes.data);
    } else if (clearableError) {
      setLastView(null);
    }
  }, [multiLegRes.data, clearableError]);

  useEffect(() => {
    const reconciled = reconcileMultiLegIncomingSnapshot({
      expandedIds,
      pinned,
      currentPath: multiLegPath,
      liveData: multiLegRes.data,
      liveReceivedAt: multiLegRes.receivedAt,
      liveStatus: multiLegRes.status,
      liveError: multiLegRes.error,
      clearableError,
    });
    if (reconciled.expandedIds !== expandedIds) {
      setExpandedIds(reconciled.expandedIds);
    }
    if (reconciled.pinned !== pinned) {
      setPinned(reconciled.pinned);
    }
  }, [
    expandedIds,
    pinned,
    multiLegPath,
    multiLegRes.data,
    multiLegRes.receivedAt,
    multiLegRes.status,
    multiLegRes.error,
    clearableError,
  ]);

  const now = useCoarseNow(2_000, multiLegRes.receivedAt);
  const view = resolveMultiLegDisplayView({
    pinned,
    currentPath: multiLegPath,
    liveData: multiLegRes.data,
    liveReceivedAt: multiLegRes.receivedAt,
    lastView,
    clearableError,
  });
  const queryLoading = (multiLegRes.data === null && multiLegRes.status === 'loading' && (pinned !== null || lastView !== null))
    || Boolean(pinned?.path === multiLegPath && pinned.awaitingManualRefresh && multiLegRes.status === 'loading');
  const stale = isMultiLegViewStale(view, now, {
    status: multiLegRes.status,
    hasError: Boolean(multiLegRes.error),
    resuming: multiLegRes.resuming,
  });

  const handleManualRefresh = useCallback(() => {
    setPinned(prev => requestMultiLegManualRefresh(
      prev,
      multiLegPath,
      multiLegRes.data,
      multiLegRes.receivedAt,
      multiLegRes.error,
    ));
    void multiLegRes.refresh();
  }, [multiLegPath, multiLegRes]);

  const updateQuery = useCallback((patch: Partial<MultiLegQuery>) => {
    setQuery(prev => ({
      ...prev,
      ...patch,
      page: patch.page ?? 1,
    }));
  }, []);

  const handleCategoryChange = useCallback((nextCategory: 'all' | FundingArbCategory) => {
    if (anchorTimerRef.current !== undefined) {
      clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = undefined;
    }
    const resolved = resolveMultiLegCategoryChange(anchorInput, nextCategory);
    setAnchorError(resolved.anchorError);
    setQuery(prev => ({
      ...prev,
      category: nextCategory,
      anchorSymbol: resolved.anchorSymbol,
      page: 1,
    }));
  }, [anchorInput]);

  const handleAnchorChange = useCallback((raw: string) => {
    setAnchorInput(raw);
    if (anchorTimerRef.current !== undefined) clearTimeout(anchorTimerRef.current);
    anchorTimerRef.current = setTimeout(() => {
      anchorTimerRef.current = undefined;
      const res = validateMultiLegAnchorInput(raw, query.category);
      if (!res.ok) {
        setAnchorError(res.error);
        return;
      }
      setAnchorError(null);
      updateQuery({ anchorSymbol: res.anchorSymbol });
    }, ANCHOR_DEBOUNCE_MS);
  }, [query.category, updateQuery]);

  const handleParamsSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const res = validateMultiLegParamsDraft(paramsDraft);
    if (!res.ok) {
      if (res.advancedError) changeDisplay({ showAdvanced: true });
      setParamsError(res.error);
      return;
    }
    const anchorRes = validateMultiLegAnchorInput(anchorInput, query.category);
    if (!anchorRes.ok) {
      setAnchorError(anchorRes.error);
      return;
    }
    if (anchorTimerRef.current !== undefined) {
      clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = undefined;
    }
    setParamsError(null);
    setAnchorError(null);
    const nextQuery: MultiLegQuery = {
      ...query,
      ...res.value,
      anchorSymbol: anchorRes.anchorSymbol,
      page: 1,
    };
    const nextPath = buildFundingArbMultiLegPath(nextQuery);
    setQuery(nextQuery);
    if (nextPath === multiLegPath) {
      handleManualRefresh();
    }
  }, [anchorInput, changeDisplay, handleManualRefresh, multiLegPath, paramsDraft, query]);

  const resetAll = useCallback(() => {
    if (anchorTimerRef.current !== undefined) {
      clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = undefined;
    }
    setAnchorInput('');
    setAnchorError(null);
    setParamsError(null);
    setExpandedIds(new Set());
    setPinned(null);
    const nextCurated: MultiLegQuery = {
      ...CURATED_MULTI_LEG_QUERY,
      excludeVenues: [...FUNDING_ARB_CURATED_EXCLUDE_VENUES],
    };
    setParamsDraft(draftFromMultiLegQuery(nextCurated));
    setQuery(nextCurated);
  }, []);

  const handlePresetMode = useCallback((mode: 'curated' | 'all') => {
    if (anchorTimerRef.current !== undefined) {
      clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = undefined;
    }
    if (mode === 'curated') {
      setAnchorInput('');
      setAnchorError(null);
    }
    setExpandedIds(new Set());
    setPinned(null);
    const next = applyMultiLegPreset(query, mode);
    if (mode === 'all') {
      const resolved = resolveMultiLegCategoryChange(anchorInput, next.category);
      setAnchorError(resolved.anchorError);
      next.anchorSymbol = resolved.anchorSymbol;
    }
    setQuery(next);
  }, [anchorInput, query]);

  const handlePageChange = useCallback((nextPage: number) => {
    setExpandedIds(new Set());
    setPinned(null);
    updateQuery({ page: nextPage });
  }, [updateQuery]);

  const toggleExpanded = useCallback((id: string) => {
    const next = toggleMultiLegExpandedRow({
      id,
      expandedIds,
      pinned,
      currentPath: multiLegPath,
      displayView: view,
      liveData: multiLegRes.data,
      liveReceivedAt: multiLegRes.receivedAt,
      liveError: multiLegRes.error,
    });
    setExpandedIds(next.expandedIds);
    setPinned(next.pinned);
  }, [expandedIds, pinned, multiLegPath, view, multiLegRes.data, multiLegRes.receivedAt, multiLegRes.error]);

  if (!view && multiLegRes.status === 'loading') {
    return <StatePanel kind="loading" title="正在求解原生跨所 4/6/8 腿资金费率套利组合…" />;
  }
  if (!view) {
    return (
      <StatePanel
        kind="error"
        title="无法加载多腿资金费套利求解结果"
        detail={multiLegRes.error?.message ?? '请稍后重试'}
      >
        <button type="button" className="button primary" onClick={() => void multiLegRes.refresh()}>
          重试求解
        </button>
      </StatePanel>
    );
  }

  const curatedActive = isCuratedMultiLegPreset(query);
  const krakenExcluded = Boolean(query.excludeVenues?.includes('kraken'));
  const fdvPresetValue = query.maxRank === 100 && query.minFdvUsd === 1e9
    ? 'top100_1b'
    : query.maxRank === 100 && query.minFdvUsd === 5e8
      ? 'top100_500m'
      : query.maxRank == null && query.minFdvUsd === 5e9
        ? '5b'
        : (query.minFdvUsd != null || query.maxRank != null)
          ? 'custom'
          : 'none';
  const liqPresetValue = query.minLegVolume24hUsd === 5e6 && query.minLegOiUsd === 5e6
    ? '5m'
    : query.minLegVolume24hUsd === 2e6 && query.minLegOiUsd === 2e6
      ? '2m'
      : query.minLegVolume24hUsd === 1e6 && query.minLegOiUsd === 1e6
        ? '1m'
        : query.minLegVolume24hUsd === 10e6 && query.minLegOiUsd === 10e6
          ? '10m'
          : (query.minLegVolume24hUsd != null || query.minLegOiUsd != null)
            ? 'custom'
            : 'none';
  const stdPresetValue = query.maxPairStdAnnPct === 10
    ? '10'
    : query.maxPairStdAnnPct === 15
      ? '15'
      : query.maxPairStdAnnPct === 20
        ? '20'
        : query.maxPairStdAnnPct === 30
          ? '30'
          : query.maxPairStdAnnPct != null
            ? 'custom'
            : 'none';

  return (
    <div className="funding-arb-multileg" role="region" aria-label="原生跨所 4/6/8 腿资金费率套利求解器">
      {multiLegRes.status === 'offline' ? (
        <Callout tone="warning">
          网络离线：当前保留上次多腿求解快照（数据已陈旧，恢复连线后自动重新求解）。
        </Callout>
      ) : multiLegRes.error ? (
        <Callout tone="warning">
          最新一次多腿求解刷新失败（{multiLegRes.error.message}），当前显示上次保留快照。
        </Callout>
      ) : stale ? (
        <Callout tone="warning">
          当前多腿求解所依赖的行情快照已超过时效窗口，结果仅供陈旧核对。
        </Callout>
      ) : null}

      {view.diagnostics.degradedReason ? (
        <Callout tone="info">{view.diagnostics.degradedReason}</Callout>
      ) : null}

      <div className="funding-arb-kpi-grid" aria-label="多腿求解 KPI 摘要">
        <div className="funding-arb-kpi-card">
          <span className="funding-arb-kpi-label">达标 / 全部候选</span>
          <span className="funding-arb-kpi-value">{view.kpi.qualifiedCount} / {view.kpi.totalCandidates}</span>
          <span className="funding-arb-kpi-sub">
            4腿 {view.kpi.count4Leg} · 6腿 {view.kpi.count6Leg} · 8腿 {view.kpi.count8Leg}
          </span>
        </div>
        {view.kpi.qualifiedCount === 0 ? (
          <div className="funding-arb-kpi-card funding-arb-ml-no-match">
            <strong>{view.kpi.totalCandidates ? '本轮没有达标组合' : '本轮没有候选组合'}</strong>
            <span className="funding-arb-kpi-sub">
              {view.kpi.totalCandidates
                ? `按所选口径，${view.kpi.positiveCount} 组持有期净额为正。观察组合的主要原因标在标的下方。`
                : '可更换统计窗口、标的或交易所后重新求解。'}
            </span>
          </div>
        ) : (
          <>
            <div className="funding-arb-kpi-card">
              <span className="funding-arb-kpi-label">达标 · {view.query.holdingHours}h 最高保守净额</span>
              <span className="funding-arb-kpi-value funding-arb-pos">{dollars(view.kpi.bestConservativeNetUsd)}</span>
              <span className="funding-arb-kpi-sub">{view.kpi.bestConservativeLabel}</span>
            </div>
            <div className="funding-arb-kpi-card">
              <span className="funding-arb-kpi-label">达标 · 最高杠杆组减震 / 杠杆</span>
              <span className="funding-arb-kpi-value">
                {view.kpi.bestVolReductionPct !== null ? fmtPctDirect(view.kpi.bestVolReductionPct, false, 1) : '—'}
                {' · '}
                {fmtLeverage(view.kpi.bestEffectiveLeverage)}
              </span>
              <span className="funding-arb-kpi-sub">
                {view.kpi.bestUtilizationLabel ?? '所内多空对冲降低单所保证金波动'}
              </span>
            </div>
            <div className="funding-arb-kpi-card">
              <span className="funding-arb-kpi-label">达标 · 最快回本</span>
              <span className="funding-arb-kpi-value">{fmtDays(view.kpi.fastestPaybackDays)}</span>
              <span className="funding-arb-kpi-sub">
                {view.kpi.fastestPaybackLabel ?? (view.query.execMode === 'maker' ? 'Maker 零摩擦参考' : '暂无完整回本组合')}
              </span>
            </div>
          </>
        )}
      </div>

      <section className="panel funding-arb-ml-panel" aria-label="多腿组合求解控制与排行榜" aria-busy={queryLoading || undefined}>
        <div className="panel-heading">
          <h2>
            <ShieldCheck size={15} aria-hidden="true" />
            跨所多腿组合（{view.totalFiltered} 组{queryLoading ? ' · 求解中…' : ''}）
          </h2>
          <div className="funding-arb-actions">
            <span className="muted">
              耗时 {view.solveElapsedMs.toFixed(1)} ms · 评估 {view.diagnostics.evaluatedTopologies} 拓扑 · 序列就绪 {view.diagnostics.returnReadyAssets}/{view.diagnostics.eligibleAssets} 标的 · 快照 {fmtAge(view.capturedAt, now)}
            </span>
            {view.diagnostics.budgetLimited ? <span className="funding-arb-badge warn">已限时截断</span> : null}
            {autoRefreshPaused ? (
              <span className="funding-arb-badge info" role="status">
                自动刷新已暂停 · 收起恢复
              </span>
            ) : null}
            <button type="button" className="funding-arb-mini-btn" onClick={handleManualRefresh}>
              <RefreshCw size={12} aria-hidden="true" />
              刷新求解
            </button>
          </div>
        </div>

        <div className="funding-arb-preset-bar" role="region" aria-label="多腿筛选模式预设">
          <div className="funding-arb-seg" role="group" aria-label="多腿精选与全市场切换">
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
              ? 'Top100 / FDV≥$1B · 单腿量/OI≥$5M · 单对σ≤10% · 30d · 排除 Kraken'
              : '全市场原生永续求解，可随时切回「精选：高FDV低波强流动」'}
          </span>
        </div>

        {(Boolean(query.minFdvUsd) || Boolean(query.maxRank)) && view.fundamentalsStatus && (!view.fundamentalsStatus.ready || Boolean(view.fundamentalsStatus.error)) ? (
          <div className="panel-body">
            <Callout tone={view.fundamentalsStatus.error ? 'warning' : 'info'}>
              {view.fundamentalsStatus.error
                ? `Top100 / FDV 基本面同步暂时受限（${view.fundamentalsStatus.error}），高FDV 精选结果可能偏少。`
                : 'Top100 / FDV 基本面正在后台预热，完成后将自动刷新高FDV 多腿精选组合。'}
              {' '}
              <button type="button" className="funding-arb-mini-btn" onClick={() => handlePresetMode('all')}>切至全市场</button>
            </Callout>
          </div>
        ) : null}

        <div className="funding-arb-filters funding-arb-ml-controls">
          <div className="funding-arb-filter-row">
            <div className="funding-arb-field">
              腿数
              <div className="funding-arb-seg" role="group" aria-label="多腿组合腿数">
                {MULTI_LEG_COUNT_OPTIONS.map(opt => (
                  <button
                    key={String(opt.id)}
                    type="button"
                    aria-pressed={query.legCount === opt.id}
                    onClick={() => updateQuery({ legCount: opt.id as MultiLegCountFilter })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="funding-arb-field">
              拓扑
              <div className="funding-arb-seg" role="group" aria-label="多腿拓扑结构">
                {MULTI_LEG_TOPOLOGY_OPTIONS.map(opt => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={query.topology === opt.id}
                    onClick={() => updateQuery({ topology: opt.id as MultiLegTopologyFilter })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="funding-arb-field">
              类别
              <div className="funding-arb-seg" role="group" aria-label="多腿资产类别">
                {MULTI_LEG_CATEGORY_OPTIONS.map(opt => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={query.category === opt.id}
                    onClick={() => handleCategoryChange(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="funding-arb-seg" role="group" aria-label="多腿执行方式">
              <button type="button" aria-pressed={query.execMode === 'taker'} onClick={() => updateQuery({ execMode: 'taker' })}>Taker</button>
              <button type="button" aria-pressed={query.execMode === 'maker'} onClick={() => updateQuery({ execMode: 'maker' })}>Maker</button>
            </div>

            <div className="funding-arb-seg" role="group" aria-label="多腿费差口径">
              <button type="button" aria-pressed={query.paybackBasis === 'hist'} onClick={() => updateQuery({ paybackBasis: 'hist' })}>历史优先</button>
              <button type="button" aria-pressed={query.paybackBasis === 'current'} onClick={() => updateQuery({ paybackBasis: 'current' })}>实时费差</button>
            </div>

            <div className="funding-arb-seg" role="group" aria-label="多腿统计窗口">
              {(['24h', '3d', '7d', '30d'] as const).map(w => (
                <button key={w} type="button" aria-pressed={query.window === w} onClick={() => updateQuery({ window: w })}>
                  {w}
                </button>
              ))}
            </div>
          </div>

          <div className="funding-arb-filter-row">
            <label className="funding-arb-field funding-arb-ml-anchor-field">
              锚定标的
              <input
                aria-label="锚定标的代码"
                type="search"
                className="funding-arb-input funding-arb-ml-anchor-input"
                value={anchorInput}
                placeholder="如 BTC / SOL / KORU（留空扫全市场）"
                onChange={e => handleAnchorChange(e.target.value)}
              />
            </label>

            <label className="funding-arb-field">
              必含场所
              <select
                aria-label="多腿交易所筛选"
                className="funding-arb-select"
                value={query.venue}
                onChange={e => updateQuery({ venue: e.target.value as 'all' | FundingArbVenueId })}
              >
                <option value="all">全部原生所</option>
                {MULTI_LEG_NATIVE_VENUES.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            </label>

            <div className="funding-arb-seg" role="group" aria-label="多腿 Variational 报价档">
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

            <label className="funding-arb-field">
              排序
              <select
                aria-label="多腿排序方式"
                className="funding-arb-select"
                value={query.sort}
                onChange={e => updateQuery({ sort: e.target.value as MultiLegSortKey })}
              >
                {MULTI_LEG_SORT_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </label>

            <button type="button" className="funding-arb-mini-btn" onClick={resetAll}>
              恢复精选参数
            </button>
          </div>

          <div className="funding-arb-filter-row funding-arb-curated-row">
            <label className="funding-arb-field">
              估值/排名
              <select
                aria-label="多腿估值与排名门槛"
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
              单腿流动性
              <select
                aria-label="多腿单腿成交额与OI门槛"
                className="funding-arb-select"
                value={liqPresetValue}
                onChange={e => {
                  const v = e.target.value;
                  if (v === '5m') updateQuery({ minLegVolume24hUsd: 5e6, minLegOiUsd: 5e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '2m') updateQuery({ minLegVolume24hUsd: 2e6, minLegOiUsd: 2e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '1m') updateQuery({ minLegVolume24hUsd: 1e6, minLegOiUsd: 1e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === '10m') updateQuery({ minLegVolume24hUsd: 10e6, minLegOiUsd: 10e6, allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume ?? true });
                  else if (v === 'none') updateQuery({ minLegVolume24hUsd: undefined, minLegOiUsd: undefined, allowUnsupportedOiByVolume: undefined });
                }}
              >
                <option value="5m">单腿量 & OI ≥ $5M</option>
                <option value="2m">单腿量 & OI ≥ $2M</option>
                <option value="1m">单腿量 & OI ≥ $1M</option>
                <option value="10m">单腿量 & OI ≥ $10M</option>
                <option value="none">不限流动性</option>
                {liqPresetValue === 'custom' ? <option value="custom">自定义流动性</option> : null}
              </select>
            </label>

            <label className="funding-arb-field">
              单对波动 σ
              <select
                aria-label="多腿单对最大费差年化标准差"
                className="funding-arb-select"
                value={stdPresetValue}
                onChange={e => {
                  const v = e.target.value;
                  if (v === 'none') updateQuery({ maxPairStdAnnPct: undefined });
                  else if (v !== 'custom') updateQuery({ maxPairStdAnnPct: Number(v) });
                }}
              >
                <option value="10">σ ≤ 10%</option>
                <option value="15">σ ≤ 15%</option>
                <option value="20">σ ≤ 20%</option>
                <option value="30">σ ≤ 30%</option>
                <option value="none">不限波动</option>
                {stdPresetValue === 'custom' ? <option value="custom">σ ≤ {query.maxPairStdAnnPct}%</option> : null}
              </select>
            </label>

            <label className="funding-arb-check-label" title="针对无合约 OI 的现货合成腿（如 HyperCore hl-spot / hl-staked）按 24h 成交额核验；全部永续场所均已接入单边 OI">
              <input
                type="checkbox"
                checked={query.allowUnsupportedOiByVolume !== false}
                disabled={query.minLegOiUsd == null}
                onChange={e => updateQuery({ allowUnsupportedOiByVolume: e.target.checked })}
              />
              无合约OI场所按24h量核验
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
          {anchorError ? <p className="err" role="alert">{anchorError}</p> : null}
        </div>

        <form className="funding-arb-scenario funding-arb-ml-param-form" aria-label="多腿保证金与风控参数" onSubmit={handleParamsSubmit}>
          {MULTI_LEG_PRIMARY_PARAM_FIELDS.map(([key, label, min, max, step]) => (
            <label key={key} className="funding-arb-field">
              {label}
              <input
                className="funding-arb-input"
                type="number"
                name={key}
                min={min}
                max={max}
                step={step}
                value={paramsDraft[key]}
                onChange={e => setParamsDraft(prev => ({ ...prev, [key]: e.target.value }))}
              />
            </label>
          ))}
          {MULTI_LEG_ADVANCED_PARAM_FIELDS.map(([key, label, min, max, step]) => (
            <label key={key} className="funding-arb-field" hidden={!showAdvanced}>
              {label}
              <input
                className="funding-arb-input"
                type="number"
                name={key}
                min={min}
                max={max}
                step={step}
                value={paramsDraft[key]}
                onChange={e => setParamsDraft(prev => ({ ...prev, [key]: e.target.value }))}
              />
            </label>
          ))}
          <button
            type="button"
            className="funding-arb-mini-btn"
            aria-expanded={showAdvanced}
            onClick={() => changeDisplay({ showAdvanced: !showAdvanced })}
          >
            {showAdvanced ? '收起进阶参数' : '缓冲与滑点'}
          </button>
          <button type="submit" className="funding-arb-mini-btn accent">
            重新求解
          </button>
          <span className="funding-arb-scenario-note">
            本金 ${query.capitalUsd.toLocaleString('en-US')} · 杠杆上限 {query.maxLeverage}× · 安全 {query.safetySigma}σ · 最低减震 {query.minVolReductionPct}% · 持有 {query.holdingHours}h
            {query.anchorSymbol ? ` · 锚定 ${query.anchorSymbol}` : ''}
          </span>
          {paramsError ? <p className="err funding-arb-scenario-note" role="alert">{paramsError}</p> : null}
        </form>

        <div className="funding-arb-filter-row funding-arb-returns-guide">
          <div className="funding-arb-seg" role="group" aria-label="多腿方案筛选">
            <button type="button" aria-pressed={query.screen === 'all'} onClick={() => updateQuery({ screen: 'all' })}>全部 {view.kpi.totalCandidates}</button>
            <button type="button" aria-pressed={query.screen === 'positive'} onClick={() => updateQuery({ screen: 'positive' })}>净额为正 {view.kpi.positiveCount}</button>
            <button type="button" aria-pressed={query.screen === 'qualified'} onClick={() => updateQuery({ screen: 'qualified' })}>仅达标 {view.kpi.qualifiedCount}</button>
          </div>
          <span>保守净额取实时与 {view.query.window} 历史费差中的较低值，再扣往返成本。{view.query.execMode === 'maker' ? 'Maker 按零摩擦假设测算。' : ''}</span>
          <span>达标要求保守净额为正、稳定度中等以上，排除反转、高 ADL 和利用率低于 CrossEx 的组合。</span>
        </div>

        {view.rows.length === 0 ? (
          <TableEmpty>
            {view.kpi.totalCandidates > 0
              ? '当前筛选下没有匹配组合，切换到「全部」可查看未达标原因。'
              : '当前筛选与减震约束下暂无多腿组合。'}
          </TableEmpty>
        ) : (
          <div className="table-wrap">
            <table className="data funding-arb-ml-table" aria-label="多腿资金费套利组合排行榜">
              <thead>
                <tr>
                  <th>标的与筛选结果</th>
                  <th className="num">持有期净额与年化费差</th>
                  <th>各所多空配比</th>
                  <th className="num">综合评分</th>
                  <th className="num">资金利用率</th>
                  <th className="num">开平磨损与回本</th>
                  <th>稳定性与费率波动</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map(row => (
                  <MultiLegCandidateTableRow
                    key={row.id}
                    row={row}
                    historyWindow={view.query.window}
                    expanded={expandedIds.has(row.id)}
                    hasNativeSpread={hasNativeSpread}
                    onToggle={toggleExpanded}
                    onOpenDetail={onOpenDetail}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="funding-arb-pager">
          <span>
            第 {view.query.page} / {Math.max(1, view.totalPages)} 页 · 共 {view.totalFiltered} 组候选
          </span>
          <div className="funding-arb-actions">
            <button
              type="button"
              className="funding-arb-mini-btn"
              disabled={view.query.page <= 1}
              onClick={() => handlePageChange(Math.max(1, view.query.page - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="funding-arb-mini-btn"
              disabled={view.query.page >= view.totalPages}
              onClick={() => handlePageChange(Math.min(view.totalPages, view.query.page + 1))}
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
