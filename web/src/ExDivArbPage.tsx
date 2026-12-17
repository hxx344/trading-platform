// 除息套利前端工作区（#/exdiv-arb，docs/exdiv-arb.md）。
// 覆盖路径 A/B/C 机会榜与日历、双腿预览与手动/自动执行、持仓与异常核对、账户与风控设置。
// 严格零内联样式与脚本（满足 CSP），编号写请求经 submitDomainTrade / writeTradeRequest 发送。
import './exdiv-arb.css';
import {
  AlertTriangle, ArrowLeftRight, CalendarClock, CheckCircle2, Plus, RefreshCw,
  ShieldAlert, SlidersHorizontal, Trash2, Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ExDivAutoRule, ExDivBinanceSource, ExDivEvent, ExDivEventRowView, ExDivMode,
  ExDivPath, ExDivPosition, ExDivPreview, ExDivRebalancePreview, ExDivSettings, ExDivSide,
  ExDivStateView, KoruMonitorView, KoruRebalanceConfig, KoruRebalanceState,
} from '../../src/exdiv-arb/types.ts';
import { api, ApiError, writeTradeRequest } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { submitDomainTrade } from './domain-trade-requests.ts';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import {
  autoRuleToDraft, defaultEventDraft, EXDIV_TABS, filterAndSortEvents, formatBp, formatBpAsPct,
  formatBpOptional, formatCountdown, formatCutoffUtc8, formatFundingFlow, formatFundingNet,
  formatIntegerShares, formatKoruCloseStatus, formatKoruFreshness, formatKoruFundingSummary,
  formatKoruRebalanceSummary, formatSignedPct, formatUsd, formatUsd4, jobActionLabel,
  koruRebalanceConfigToDraft, koruRebalanceOutcomeLabel, type ExDivSortMode,
  PATH_LABELS, PATH_SHORT_LABELS, settingsToDraft, validateAutoRuleDraft, validateEventDraft,
  validateKoruRebalanceConfigDraft, validateSettingsDraft, WARNING_LABELS,
  type AutoRuleDraft, type EventDraft, type ExDivTab, type KoruRebalanceConfigDraft, type SettingsDraft,
} from './exdiv-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const REFRESH_MS = 5_000;

function dividendLabel(event: ExDivEvent): string {
  if (event.path === 'A' && !event.leg1.dividendUsd) return '本期分红待核';
  if (event.path !== 'C') {
    return `每股 $${event.leg1.dividendUsd}` + (event.leg2.dividendUsd ? ` / $${event.leg2.dividendUsd}` : '');
  }
  const reference = event.capitalGainHighUsd !== undefined
    ? `11/10 资本利得估算 $${event.leg1.dividendUsd}–${event.capitalGainHighUsd.toFixed(2)}，不含普通股息`
    : event.leg2.symbol === 'URNMUSDT' && event.exDate === '2026-12-17' && event.leg1.dividendUsd === 0
      ? '10/31 发行方估算 $0' : `每股参考 $${event.leg1.dividendUsd}`;
  return event.binanceDividendUsd === undefined ? reference : `币安公告已录 $${event.binanceDividendUsd}/股 · ${reference}`;
}

function DividendWindow({ row }: { row: ExDivEventRowView }) {
  const w = row.pricing.binanceWindow;
  if (!w) return null;
  const time = (ms: number) => formatCutoffUtc8(ms).slice(11, 16);
  const deadline = time(w.entryDeadline) + ':' + String(new Date(w.entryDeadline).getUTCSeconds()).padStart(2, '0');
  return (
    <span className="muted">
      {time(w.hourlyFrom)}–{time(w.settlement)} 每小时<br />
      {deadline} 停止新开<br />
      {time(w.reduceOnlyFrom)}–{time(w.settlement + 60_000)} 只减仓
    </span>
  );
}

function yieldLabel({ event, pricing }: ExDivEventRowView): string {
  if (pricing.warnings.includes('quote_missing') || pricing.warnings.includes('quote_stale')) return '—';
  if (event.path === 'A' && !event.leg1.dividendUsd) return '待公告';
  const low = formatBp(pricing.netYieldLeg1Bp);
  const high = pricing.netYieldHighBp === undefined ? '' : ` 至 ${formatBp(pricing.netYieldHighBp)}`;
  return event.path === 'C' && event.binanceDividendUsd === undefined ? `情景 ${low}${high}` : low;
}

function modeLabel(mode: ExDivMode): string {
  return mode === 'live' ? '实盘' : mode === 'shadow' ? 'Shadow 模拟盘' : '仅监控';
}

function positionStatusLabel(status: ExDivPosition['status']): string {
  if (status === 'open') return '持仓中';
  if (status === 'closing') return '平仓中';
  if (status === 'attention') return '待人工核对';
  return '已平仓';
}

function jobStatusLabel(status: string): string {
  if (status === 'completed') return '已完成';
  if (status === 'attention') return '需人工核对';
  if (status === 'failed') return '未成交/失败';
  if (status === 'running') return '执行中';
  return '排队中';
}

type LocalExDivPreview = ExDivPreview & { localExpiresAt: number };
type LocalRebalancePreview = ExDivRebalancePreview & {
  localExpiresAt: number;
  settingsRevision: number;
  configRevision: number;
  positionRevision: number;
};

interface KoruMonitorCardProps {
  monitor: KoruMonitorView;
  mode: ExDivMode;
  koruRebalance?: { config: KoruRebalanceConfig; state: KoruRebalanceState };
  configDraft: KoruRebalanceConfigDraft | null;
  configDirty: boolean;
  showConfig: boolean;
  onToggleConfig: () => void;
  onChangeConfigDraft: (updater: (prev: KoruRebalanceConfigDraft) => KoruRebalanceConfigDraft) => void;
  onReloadLatestConfig: () => void;
  onSaveConfig: () => void;
  rebalancePreview: LocalRebalancePreview | null;
  onPreviewRebalance: () => void;
  onSubmitRebalance: () => void;
  onCancelRebalancePreview: () => void;
  busyKey: string | null;
  pollBlocked: boolean;
}

function ExDivRebalancePreviewBox({
  preview, busyKey, pollBlocked, onSubmitRebalance, onCancelRebalancePreview,
}: {
  preview: LocalRebalancePreview;
  busyKey: string | null;
  pollBlocked: boolean;
  onSubmitRebalance: () => void;
  onCancelRebalancePreview: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-koru-preview">
      <div className="exdiv-preview-box">
        <h3>
          EWY 单腿实盘调仓预览（{preview.side === 'long' ? '加多' : '减多'} EWYUSDT · {expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`}）
        </h3>
        <div className="exdiv-leg-pair">
          <div className="exdiv-leg-card">
            <div className="muted">双腿指数价与实仓交叉核对（{preview.nyDate}）</div>
            <div className="exdiv-mono-sub">
              KORU 指数价 ${preview.koruIndexPrice.toFixed(4)} · EWY 指数价 ${preview.ewyIndexPrice.toFixed(4)}
            </div>
            <div className="exdiv-mono-sub">
              KORU 空单：本地 {preview.localKoruShortQty} / 币安 {preview.remoteKoruShortQty}
            </div>
            <div className="exdiv-mono-sub">
              EWY 多单：本地 {preview.localEwyLongQty} / 币安 {preview.remoteEwyLongQty}
            </div>
            <div className="exdiv-mono-sub">
              可用保证金：{preview.availableMarginUsd !== null ? `$${preview.availableMarginUsd.toFixed(2)}` : '未读取（减多放行）'}
            </div>
          </div>
          <div className="exdiv-leg-card">
            <div className="muted">单腿拆单计划（仅操作 EWYUSDT）</div>
            <strong>
              {preview.side === 'long' ? '买入加多' : '卖出减多'} EWYUSDT {preview.plannedQty} 股
              （约 ${Math.abs(preview.plannedDeltaUsd).toFixed(2)}{preview.reduceOnly ? ' · reduceOnly' : ''}）
            </strong>
            <div className="exdiv-mono-sub">
              预计 {preview.estimatedSlices} 笔 IOC · 单笔上限 ${preview.maxOrderNotionalUsd} · 保护限价 {preview.limitPrice}
            </div>
            <div className="exdiv-mono-sub">
              目标 EWY ${preview.targetEwyNotionalUsd.toFixed(2)} / 当前 ${preview.currentEwyNotionalUsd.toFixed(2)}（偏离 {formatSignedPct(preview.driftPct)}）
            </div>
            {preview.cappedAtUsd !== null ? (
              <div className="exdiv-unverified-note">
                已按名义上限截断：封顶 ${preview.cappedAtUsd.toFixed(2)}（原偏离 ${Math.abs(preview.rawDeltaUsd).toFixed(2)}）
              </div>
            ) : null}
          </div>
        </div>
        {preview.warnings.length > 0 ? (
          <Callout tone="warning">
            {preview.warnings.join('；')}
          </Callout>
        ) : null}
        <div className="exdiv-form-actions">
          <button
            type="button"
            className="button danger"
            disabled={busyKey !== null || pollBlocked || expired}
            onClick={onSubmitRebalance}
          >
            <CheckCircle2 size={14} aria-hidden="true" /> 确认提交 EWY 实盘调仓
          </button>
          <button type="button" className="button secondary" onClick={onCancelRebalancePreview}>
            放弃预览
          </button>
        </div>
      </div>
    </div>
  );
}

function KoruMonitorCard({
  monitor, mode, koruRebalance, configDraft, configDirty, showConfig, onToggleConfig,
  onChangeConfigDraft, onReloadLatestConfig, onSaveConfig, rebalancePreview,
  onPreviewRebalance, onSubmitRebalance, onCancelRebalancePreview, busyKey, pollBlocked,
}: KoruMonitorCardProps) {
  const { holdings, valuation, market, rebalance } = monitor;
  const freshness = formatKoruFreshness(monitor);
  const funding = formatKoruFundingSummary(market);
  const rebalanceSummary = formatKoruRebalanceSummary(rebalance);
  const closeStatus = formatKoruCloseStatus(rebalance);
  const basisTone = market.discountRealizedPct !== null && market.discountRealizedPct >= 85
    ? 'ok'
    : funding.tone === 'danger'
      ? 'danger'
      : '';
  const dilutionTone = valuation && valuation.dilutionPct >= 30
    ? 'danger'
    : valuation && valuation.dilutionPct >= 10
      ? 'warn'
      : '';
  const canPreviewLiveRebalance = mode === 'live'
    && rebalance.positionMode === 'live'
    && rebalance.positionCount === 1;
  const rebConfig = koruRebalance?.config;
  const rebState = koruRebalance?.state;
  const lastCheck = rebState?.lastPositionCheck ?? null;

  return (
    <section className="panel exdiv-koru-panel" aria-label="KORU 实物穿透监控">
      <div className="panel-heading">
        <div>
          <h2>KORU 实物穿透监控（{monitor.exDate}）</h2>
          <p className="exdiv-koru-note">穿透估值仅作观察（12/28 官宣后人工录入分红）；下方仅实盘单腿调仓 EWYUSDT</p>
        </div>
        <div className="exdiv-koru-head-meta">
          <span className="exdiv-pill muted-pill">
            {holdings ? `KORU.csv ${holdings.tradeDate}` : 'KORU.csv 待拉取'}
          </span>
          <span className={`exdiv-pill ${freshness.tone}`}>{freshness.label}</span>
        </div>
      </div>
      {monitor.lastError ? (
        <div className="exdiv-koru-err">最近 KORU.csv 拉取异常（已保留上次有效快照）：{monitor.lastError}</div>
      ) : null}
      <div className="exdiv-koru-grid">
        <div className="exdiv-koru-card">
          <div className="exdiv-koru-label">当前份额与较 12/14 稀释</div>
          <div className={`exdiv-koru-val ${dilutionTone}`}>
            {holdings ? `${formatIntegerShares(holdings.sharesOutstanding)} 股` : '等待拉取'}
            {valuation ? `（${formatSignedPct(valuation.dilutionPct)}）` : ''}
          </div>
          <div className="exdiv-koru-sub">
            {holdings
              ? `实物 EWY ${formatIntegerShares(holdings.physicalEwyShares)} 股 · 占比 ${holdings.physicalEwyWeightPct.toFixed(2)}%`
              : '仅统计实物 EWY 持仓，排除 SWAP 腿'}
          </div>
        </div>
        <div className="exdiv-koru-card">
          <div className="exdiv-koru-label">穿透每股估值（保守 vs 毛穿透）</div>
          <div className="exdiv-koru-val ok">
            {valuation
              ? `${formatUsd4(valuation.conservativeLowPerShareUsd)}–${formatUsd4(valuation.conservativePerShareUsd)}`
              : '—'}
          </div>
          <div className="exdiv-koru-sub">
            {valuation
              ? `保守 ${formatBpAsPct(valuation.conservativeLowYieldBp)}–${formatBpAsPct(valuation.conservativeYieldBp)}（扣 ${valuation.expenseDeficitBp}–${valuation.pessimisticDeficitBp} bp）· 毛 ${formatUsd4(valuation.grossPerShareUsd)}（${formatBpAsPct(valuation.grossYieldBp)}，锚 ${valuation.priceSource === 'binance_index' ? '币安指数' : 'CSV净值'} $${valuation.referencePriceUsd.toFixed(2)}）`
              : '12/14 锁定 EWY 股息池 ≈ $4,555 万，等待 CSV 快照'}
          </div>
        </div>
        <div className="exdiv-koru-card">
          <div className="exdiv-koru-label">币安贴水兑现与合成资金费</div>
          <div className={`exdiv-koru-val ${basisTone}`}>
            {market.koruBasisBp !== null
              ? `${formatBpOptional(market.koruBasisBp)}（兑现 ${market.discountRealizedPct !== null ? `${market.discountRealizedPct.toFixed(1)}%` : '—'}）`
              : '—'}
          </div>
          <div className="exdiv-koru-sub">
            空1x KORU + 多3x EWY：{funding.periodText} · {funding.dailyText}
            {!market.quoteFresh ? ' · 行情缺失/过期' : ''}
          </div>
        </div>
        <div className="exdiv-koru-card">
          <div className="exdiv-koru-label">美股收盘 EWY 指数价调仓建议</div>
          <div className={`exdiv-koru-val ${rebalanceSummary.tone === 'muted' ? '' : rebalanceSummary.tone}`}>
            {rebalanceSummary.headline}
          </div>
          <div className="exdiv-koru-sub">{rebalanceSummary.detail}</div>
          <div className="exdiv-koru-sub">{closeStatus}</div>
        </div>
      </div>

      {rebConfig && rebState ? (
        <div className="exdiv-koru-bar">
          <div className="exdiv-koru-status">
            <span className={`exdiv-pill ${rebConfig.enabled ? 'ok' : 'muted-pill'}`}>
              自动调仓：{rebConfig.enabled ? '已开启' : '未开启'}
            </span>
            <span>
              最近结果：{koruRebalanceOutcomeLabel(rebState.lastAutoOutcome)}
              {rebState.lastAutoNyDate ? `（${rebState.lastAutoNyDate}）` : ''}
            </span>
            {rebState.lastAutoMessage ? <span>· {rebState.lastAutoMessage}</span> : null}
            {lastCheck ? (
              <span className="exdiv-mono-sub">
                · 实仓核对：{lastCheck.ok ? '一致' : '异常'}（KORU {lastCheck.localKoruShortQty}/{lastCheck.remoteKoruShortQty}，EWY {lastCheck.localEwyLongQty}/{lastCheck.remoteEwyLongQty}
                {lastCheck.availableMarginUsd !== null ? `，可用保证金 $${lastCheck.availableMarginUsd.toFixed(0)}` : ''}）
              </span>
            ) : null}
          </div>
          <div className="exdiv-koru-actions">
            <button
              type="button"
              className="button primary exdiv-btn-sm"
              disabled={busyKey !== null || pollBlocked || !canPreviewLiveRebalance}
              title={canPreviewLiveRebalance ? '生成仅 EWY 单腿实盘调仓预览' : '仅实盘模式且存在单笔 KORU/EWY 实盘持仓时可用'}
              onClick={onPreviewRebalance}
            >
              预览 EWY 调仓
            </button>
            <button
              type="button"
              className="button secondary exdiv-btn-sm"
              onClick={onToggleConfig}
            >
              <SlidersHorizontal size={13} aria-hidden="true" /> {showConfig ? '收起调仓设置' : '自动调仓设置'}
            </button>
          </div>
        </div>
      ) : null}

      {showConfig && configDraft && rebConfig ? (
        <div className="exdiv-koru-config">
          {configDirty && rebConfig.revision > configDraft.revision ? (
            <Callout tone="warning">
              自动调仓配置已在其他窗口更新为 v{rebConfig.revision}（当前草稿基于 v{configDraft.revision}）。保存将被拒绝以避免覆盖他处修改。{' '}
              <button type="button" className="button secondary exdiv-btn-sm" onClick={onReloadLatestConfig}>
                载入最新配置
              </button>
            </Callout>
          ) : null}
          <label className="exdiv-check-inline">
            <input
              type="checkbox"
              checked={configDraft.enabled}
              onChange={e => onChangeConfigDraft(d => ({ ...d, enabled: e.target.checked }))}
            />
            启用美股收盘前 EWY 单腿实盘自动调仓（不自动减平 KORU 空腿，不做 Shadow 调仓）
          </label>
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>收盘前窗口开始（分钟，5–60）</span>
              <input value={configDraft.windowStartBeforeCloseMin} onChange={e => onChangeConfigDraft(d => ({ ...d, windowStartBeforeCloseMin: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>收盘前窗口结束（分钟，1–30）</span>
              <input value={configDraft.windowEndBeforeCloseMin} onChange={e => onChangeConfigDraft(d => ({ ...d, windowEndBeforeCloseMin: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>最小偏离比例（%，0.5–20）</span>
              <input value={configDraft.minDriftPct} onChange={e => onChangeConfigDraft(d => ({ ...d, minDriftPct: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>最小调仓金额（USD）</span>
              <input value={configDraft.minDeltaUsd} onChange={e => onChangeConfigDraft(d => ({ ...d, minDeltaUsd: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>强制调仓金额（USD）</span>
              <input value={configDraft.forceDeltaUsd} onChange={e => onChangeConfigDraft(d => ({ ...d, forceDeltaUsd: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>单笔拆单上限（USD）</span>
              <input value={configDraft.maxOrderNotionalUsd} onChange={e => onChangeConfigDraft(d => ({ ...d, maxOrderNotionalUsd: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>单轮最大拆单数（1–20）</span>
              <input value={configDraft.maxSlicesPerRound} onChange={e => onChangeConfigDraft(d => ({ ...d, maxSlicesPerRound: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>EWY 绝对名义上限（USD，0=仅按倍数）</span>
              <input value={configDraft.maxEwyNotionalUsd} onChange={e => onChangeConfigDraft(d => ({ ...d, maxEwyNotionalUsd: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>EWY 初始基准倍数上限（1.0–3.0）</span>
              <input value={configDraft.maxEwyMultiplierOfBase} onChange={e => onChangeConfigDraft(d => ({ ...d, maxEwyMultiplierOfBase: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>可用保证金底线（USD）</span>
              <input value={configDraft.minAvailableMarginUsd} onChange={e => onChangeConfigDraft(d => ({ ...d, minAvailableMarginUsd: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>贴水兑现暂停加多（%，0=关闭）</span>
              <input value={configDraft.pauseAddAboveDiscountRealizedPct} onChange={e => onChangeConfigDraft(d => ({ ...d, pauseAddAboveDiscountRealizedPct: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>日化合成资金费暂停加多（bp，0=关闭）</span>
              <input value={configDraft.pauseAddAboveDailyFundingBp} onChange={e => onChangeConfigDraft(d => ({ ...d, pauseAddAboveDailyFundingBp: e.target.value }))} />
            </label>
            <label className="exdiv-field">
              <span>实仓核对容差（%，0.1–10）</span>
              <input value={configDraft.positionMismatchTolerancePct} onChange={e => onChangeConfigDraft(d => ({ ...d, positionMismatchTolerancePct: e.target.value }))} />
            </label>
          </div>
          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button primary exdiv-btn-sm"
              disabled={busyKey !== null || pollBlocked || (configDirty && rebConfig.revision > configDraft.revision)}
              onClick={onSaveConfig}
            >
              保存自动调仓设置（基于 v{configDraft.revision}）
            </button>
            <button type="button" className="button secondary exdiv-btn-sm" onClick={onToggleConfig}>
              收起
            </button>
          </div>
        </div>
      ) : null}

      {rebalancePreview ? (
        <ExDivRebalancePreviewBox
          key={rebalancePreview.previewId}
          preview={rebalancePreview}
          busyKey={busyKey}
          pollBlocked={pollBlocked}
          onSubmitRebalance={onSubmitRebalance}
          onCancelRebalancePreview={onCancelRebalancePreview}
        />
      ) : null}
    </section>
  );
}

function ExDivOpenPreviewBox({
  preview, busy, pollBlocked, openBlocked, confirmUnverified,
  onConfirmUnverifiedChange, onSubmit, onCancel,
}: {
  preview: LocalExDivPreview; busy: boolean; pollBlocked: boolean; openBlocked: boolean; confirmUnverified: boolean;
  onConfirmUnverifiedChange: (checked: boolean) => void; onSubmit: () => void; onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-preview-box">
      <h3>
        预览结果（{expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`} · {preview.mode === 'live' ? '实盘' : 'Shadow'}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1（先执行）· {preview.leg1.venue}</div>
          <strong>{preview.leg1.side === 'short' ? '做空' : '做多'} {preview.leg1.symbol}</strong>
          <div className="exdiv-mono-sub">数量 {preview.leg1.quantity} · 保护限价 {preview.leg1.limitPrice} · 名义 ${preview.leg1.notionalUsd}</div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2（按 Leg1 实际成交比例对冲）· {preview.leg2.venue}</div>
          <strong>{preview.leg2.side === 'short' ? '做空' : '做多'} {preview.leg2.symbol}</strong>
          <div className="exdiv-mono-sub">数量 {preview.leg2.quantity} · 保护限价 {preview.leg2.limitPrice} · 名义 ${preview.leg2.notionalUsd}</div>
        </div>
      </div>
      <div className="exdiv-mono-sub">
        预计净收益：{formatBp(preview.pricing.netYieldLeg1Bp)}（约 {formatUsd(preview.pricing.expectedPnlUsd)} · 立刻开仓{formatFundingNet(preview.pricing.fundingCostLeg1Bp)} bp / {preview.leg1.venue === 'hyperliquid-xyz' ? `HL ${preview.pricing.hlFundingSettlements}期/BN ${preview.pricing.binanceFundingSettlements}期` : `${preview.pricing.binanceFundingSettlements}期`}）
      </div>
      {preview.exemptionWarning ? <Callout tone="warning">{preview.exemptionWarning}</Callout> : null}
      {preview.crossSettlementWarning ? <Callout tone="info">{preview.crossSettlementWarning}</Callout> : null}
      {preview.requiresUnverifiedConfirm ? (
        <label className="exdiv-check-inline exdiv-danger-check">
          <input type="checkbox" checked={confirmUnverified} onChange={e => onConfirmUnverifiedChange(e.target.checked)} />
          我已人工核实 Binance 对该合约的分红豁免规则，自愿承担非豁免扣款风险
        </label>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className={preview.mode === 'live' ? 'button danger' : 'button primary'}
          disabled={busy || pollBlocked || expired || openBlocked}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认提交{preview.mode === 'live' ? '实盘' : '模拟盘'}双腿委托
        </button>
        <button type="button" className="button secondary" onClick={onCancel}>放弃预览</button>
      </div>
    </div>
  );
}

function ExDivClosePreviewBox({
  preview, eventName, busy, pollBlocked, onSubmit, onCancel,
}: {
  preview: LocalExDivPreview; eventName: string; busy: boolean; pollBlocked: boolean;
  onSubmit: () => void; onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1000));
  const expired = remainSec <= 0;
  return (
    <section className="panel exdiv-preview-panel">
      <div className="panel-heading">
        <h2>
          双腿平仓预览 · {eventName}（{preview.positionId ?? ''} · {preview.mode === 'live' ? '实盘' : 'Shadow'} · {expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`}）
        </h2>
      </div>
      <div className="exdiv-card-body">
        <div className="exdiv-leg-pair">
          <div className="exdiv-leg-card">
            <div className="muted">平仓 Leg 1 · {preview.leg1.venue}</div>
            <strong>{preview.leg1.side === 'short' ? '卖出' : '买入'} {preview.leg1.symbol} {preview.leg1.quantity}</strong>
            <div className="exdiv-mono-sub">保护限价 {preview.leg1.limitPrice}（reduceOnly）</div>
          </div>
          <div className="exdiv-leg-card">
            <div className="muted">平仓 Leg 2 · {preview.leg2.venue}</div>
            <strong>{preview.leg2.side === 'short' ? '卖出' : '买入'} {preview.leg2.symbol} {preview.leg2.quantity}</strong>
            <div className="exdiv-mono-sub">保护限价 {preview.leg2.limitPrice}（reduceOnly）</div>
          </div>
        </div>
        <div className="exdiv-form-actions">
          <button type="button" className={preview.mode === 'live' ? 'button danger' : 'button primary'} disabled={busy || pollBlocked || expired} onClick={onSubmit}>
            确认双腿平仓
          </button>
          <button type="button" className="button secondary" onClick={onCancel}>取消</button>
        </div>
      </div>
    </section>
  );
}

export function ExDivArbPage({ tab, onExpired }: { tab: ExDivTab; onExpired: () => void }) {
  const { confirm, isAlive } = useDialogGuard();
  const resource = useLiveResource<ExDivStateView>('/api/exdiv-arb/state', {
    intervalMs: REFRESH_MS,
    timeoutMs: 10_000,
    onExpired,
  });
  const { data: state, status, error, refresh, commit } = resource;
  const stateRef = useRef<ExDivStateView | null>(null);
  stateRef.current = state;
  const pollBlocked = status === 'error' || status === 'offline' || Boolean(error);

  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'warning' | 'error'; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const openDeadlineNow = useCoarseNow(5_000, resource.receivedAt);

  // Tab 1: Opportunities & Calendar state
  const [pathFilter, setPathFilter] = useState<'ALL' | ExDivPath>('ALL');
  const [onlyUpcoming, setOnlyUpcoming] = useState(true);
  const [sortMode, setSortMode] = useState<ExDivSortMode>('yield');
  const [showEventForm, setShowEventForm] = useState(false);
  const [eventDraft, setEventDraft] = useState<EventDraft>(() => defaultEventDraft('B'));

  // KORU/EWY EWY-only live rebalance state
  const [showRebalanceConfig, setShowRebalanceConfig] = useState(false);
  const [rebalanceConfigDraft, setRebalanceConfigDraft] = useState<KoruRebalanceConfigDraft | null>(null);
  const [rebalanceConfigDirty, setRebalanceConfigDirty] = useState(false);
  const rebalanceDraftSeqRef = useRef(0);
  const [rebalancePreview, setRebalancePreview] = useState<LocalRebalancePreview | null>(null);
  const rebalancePreviewSeqRef = useRef(0);
  const submitRebalanceLockRef = useRef(false);
  const saveRebalanceCfgLockRef = useRef(false);
  const syncRemoteLockRef = useRef(false);

  // Tab 2: Desk (Preview + Manual Open + Auto Rule) state
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [openNotional, setOpenNotional] = useState<string>('500');
  const [openMode, setOpenMode] = useState<'shadow' | 'live'>('shadow');
  const [openPreview, setOpenPreview] = useState<LocalExDivPreview | null>(null);
  const [confirmUnverified, setConfirmUnverified] = useState(false);
  const openPreviewSeqRef = useRef(0);

  const [ruleDraft, setRuleDraft] = useState<AutoRuleDraft>(() => autoRuleToDraft(null, '', undefined));
  const [ruleDirty, setRuleDirty] = useState(false);
  const lastRuleEventIdRef = useRef<string>('');

  // Tab 3: Close Preview state
  const [closePreview, setClosePreview] = useState<LocalExDivPreview | null>(null);
  const closePreviewSeqRef = useRef(0);

  // Tab 4: Settings & Accounts forms
  const [settingsDraft, setSettingsDraft] = useState<SettingsDraft | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsDraftSeqRef = useRef(0);
  const updateSettingsDraft = (updater: (prev: SettingsDraft) => SettingsDraft) => {
    settingsDraftSeqRef.current += 1;
    setSettingsDirty(true);
    setSettingsDraft(prev => (prev ? updater(prev) : prev));
  };
  const [bnApiKey, setBnApiKey] = useState('');
  const [bnApiSecret, setBnApiSecret] = useState('');
  const [bnAccountMode, setBnAccountMode] = useState<'standard' | 'portfolio-margin'>('standard');
  const [hlAddress, setHlAddress] = useState('');
  const [hlMaster, setHlMaster] = useState('');
  const [hlPrivateKey, setHlPrivateKey] = useState('');

  const filteredEvents = useMemo(
    () => (state ? filterAndSortEvents(state.events, pathFilter, onlyUpcoming, sortMode) : []),
    [state, pathFilter, onlyUpcoming, sortMode],
  );

  // 离开设置页签时清理内存中的明文凭据输入（FP2-1）
  useEffect(() => {
    if (tab !== 'settings') {
      setBnApiSecret('');
      setHlPrivateKey('');
    }
  }, [tab]);

  // Sync selected event (including reset when deleted) & settings draft (L089 单调修订防旧轮询倒灌)
  useEffect(() => {
    if (!state) return;
    const stillExists = selectedEventId && state.events.some(r => r.event.id === selectedEventId);
    if (!stillExists) {
      if (state.events.length > 0) {
        const first = filterAndSortEvents(state.events, 'ALL', true)[0] ?? state.events[0]!;
        setSelectedEventId(first.event.id);
        if (!selectedEventId) {
          setOpenNotional(String(state.settings.defaultNotionalUsd));
          setOpenMode(state.settings.mode === 'live' ? 'live' : 'shadow');
        }
      } else if (selectedEventId) {
        setSelectedEventId('');
      }
    }
    if (!settingsDraft) {
      setSettingsDraft(settingsToDraft(state.settings));
      setSettingsDirty(false);
    } else if (!settingsDirty && state.settings.revision > settingsDraft.revision) {
      setSettingsDraft(settingsToDraft(state.settings));
    }
    const remoteRebCfg = state.koruRebalance?.config;
    if (remoteRebCfg) {
      if (!rebalanceConfigDraft) {
        setRebalanceConfigDraft(koruRebalanceConfigToDraft(remoteRebCfg));
        setRebalanceConfigDirty(false);
      } else if (!rebalanceConfigDirty && remoteRebCfg.revision > rebalanceConfigDraft.revision) {
        setRebalanceConfigDraft(koruRebalanceConfigToDraft(remoteRebCfg));
      }
    }
  }, [state, selectedEventId, settingsDraft, settingsDirty, rebalanceConfigDraft, rebalanceConfigDirty]);

  const selectedRow: ExDivEventRowView | null = useMemo(
    () => state?.events.find(r => r.event.id === selectedEventId) ?? null,
    [state, selectedEventId],
  );

  const openBlocked = !!selectedRow && (!!selectedRow.pricing.entryBlock
    || openDeadlineNow >= (selectedRow.pricing.binanceWindow?.entryDeadline ?? selectedRow.event.cutoffUtcMs));

  // 开仓预览随事件/金额/模式变更立即失效，避免旧预览串单（FP1-2）
  useEffect(() => {
    openPreviewSeqRef.current += 1;
    setOpenPreview(null);
    setConfirmUnverified(false);
  }, [selectedEventId, selectedRow?.event.updatedAt, openNotional, openMode]);

  // 自动规则表单仅在切换事件或未编辑状态下随服务端同步，不覆盖用户正在编辑的输入（FP2-2）
  useEffect(() => {
    if (!selectedRow) return;
    const eventChanged = lastRuleEventIdRef.current !== selectedRow.event.id;
    if (eventChanged || !ruleDirty) {
      lastRuleEventIdRef.current = selectedRow.event.id;
      setRuleDraft(autoRuleToDraft(selectedRow.autoRule, selectedRow.event.id, state?.settings, selectedRow.entryTerms));
      setRuleDirty(false);
    }
  }, [selectedRow?.event.id, selectedRow?.entryTerms, selectedRow?.autoRule?.updatedAt, ruleDirty, state?.settings]);

  const ruleTermsChanged = !!selectedRow && ruleDraft.expectedEntryTerms !== selectedRow.entryTerms;

  // 平仓预览对应持仓不再为 open 时自动清空（FP1-2）
  useEffect(() => {
    if (!closePreview?.positionId || !state) return;
    const target = state.positions.find(p => p.id === closePreview.positionId);
    if (!target || target.status !== 'open') {
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
    }
  }, [closePreview, state]);

  // EWY 调仓预览在持仓状态、实盘模式或任一设置/配置/持仓修订变化时立即作废
  useEffect(() => {
    if (!rebalancePreview || !state) return;
    const target = state.positions.find(p => p.id === rebalancePreview.positionId);
    const cfgRev = state.koruRebalance?.config.revision;
    const posRev = target?.revision ?? 0;
    if (!target || target.status !== 'open' || state.settings.mode !== 'live'
      || state.settings.revision !== rebalancePreview.settingsRevision
      || (cfgRev !== undefined && cfgRev !== rebalancePreview.configRevision)
      || posRev !== rebalancePreview.positionRevision) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
    }
  }, [rebalancePreview, state]);

  const handleError = useCallback((err: unknown, fallback: string) => {
    const msg = err instanceof ApiError || err instanceof Error ? err.message : fallback;
    setBanner({ tone: 'error', text: msg });
  }, []);

  const onRefreshQuotes = async () => {
    setBusyKey('refresh');
    setBanner(null);
    try {
      await api<ExDivStateView>('/api/exdiv-arb/refresh', { body: {} });
      await refresh();
      setBanner({ tone: 'success', text: '已刷新 Binance 与 Hyperliquid xyz: 最新盘口及资金费率' });
    } catch (err) {
      handleError(err, '刷新行情失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveEvent = async () => {
    const checked = validateEventDraft(eventDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusyKey('save-event');
    setBanner(null);
    try {
      const saved = await api<ExDivEvent>('/api/exdiv-arb/events', { body: checked.payload });
      setShowEventForm(false);
      setSelectedEventId(saved.id);
      await refresh();
      setBanner({ tone: 'success', text: `已保存除息事件「${saved.name}」` });
    } catch (err) {
      handleError(err, '保存除息事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onEditEvent = (evt: ExDivEvent) => {
    setEventDraft({
      id: evt.id,
      path: evt.path,
      name: evt.name,
      issuer: evt.issuer,
      exDate: evt.exDate,
      leg1Symbol: evt.leg1.symbol,
      leg1DividendUsd: String(evt.leg1.dividendUsd),
      binanceDividendUsd: evt.binanceDividendUsd === undefined ? '' : String(evt.binanceDividendUsd),
      leg2Symbol: evt.leg2.symbol,
      leg2OpenSide: evt.leg2.openSide,
      leg2DividendUsd: String(evt.leg2.dividendUsd),
      hedgeRatio: String(evt.leg2.notionalRatio),
      notes: evt.notes,
      enabled: evt.enabled,
    });
    setShowEventForm(true);
  };

  const onDeleteEvent = async (evt: ExDivEvent) => {
    const ok = await confirm(`确认删除「${evt.name}」及其关联自动规则？已历史平仓记录会保留。`, {
      title: '删除除息事件',
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey(`del-${evt.id}`);
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/events/${evt.id}/delete`, { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: `已删除事件「${evt.name}」` });
    } catch (err) {
      handleError(err, '删除事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewOpen = async () => {
    if (!selectedEventId) return;
    if (selectedRow) {
      const deadline = selectedRow.pricing.binanceWindow?.entryDeadline ?? selectedRow.event.cutoffUtcMs;
      if (selectedRow.pricing.entryBlock || Date.now() >= deadline) {
        setBanner({ tone: 'warning', text: '当前已过建仓截止时间或暂不可建仓，请刷新状态后再试' });
        return;
      }
    }
    const notional = Number(openNotional.trim());
    if (!openNotional.trim() || !Number.isFinite(notional) || notional < 10) {
      setBanner({ tone: 'warning', text: '请输入有效的 Leg 1 名义金额（至少 10 USD）' });
      return;
    }
    const seq = ++openPreviewSeqRef.current;
    setBusyKey('preview-open');
    setBanner(null);
    setOpenPreview(null);
    setConfirmUnverified(false);
    try {
      const preview = await api<ExDivPreview>('/api/exdiv-arb/preview/open', {
        body: { eventId: selectedEventId, notionalLeg1Usd: notional, mode: openMode },
      });
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      setOpenPreview({ ...preview, localExpiresAt: localNow + Math.max(0, preview.expiresAt - preview.createdAt) });
    } catch (err) {
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成双腿开仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === 'preview-open' ? null : curr));
    }
  };

  const onSubmitOpen = async () => {
    const activePreview = openPreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该开仓预览已过期，请重新生成预览后再提交' });
      return;
    }
    if (activePreview.requiresUnverifiedConfirm && !confirmUnverified) {
      setBanner({ tone: 'warning', text: '该标的不在当前 Binance 豁免名单中，请先勾选下方风险确认框' });
      return;
    }
    const seqAtStart = openPreviewSeqRef.current;
    if (activePreview.mode === 'live') {
      const ok = await confirm(
        `即将发送真实资金 IOC 双腿委托：${activePreview.leg1.symbol}（${activePreview.leg1.side === 'short' ? '做空' : '做多'} ${activePreview.leg1.quantity}）+ ${activePreview.leg2.symbol}（${activePreview.leg2.side === 'short' ? '做空' : '做多'} ${activePreview.leg2.quantity}）。`,
        {
          title: '确认提交实盘双腿委托',
          confirmLabel: '确认实盘下单',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== openPreviewSeqRef.current) return;
      if (activePreview.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间预览已过期，请重新生成预览' });
        return;
      }
    }
    setBusyKey('submit-open');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'open',
        requestId => writeTradeRequest('/api/exdiv-arb/open', {
          requestId,
          previewId: activePreview.previewId,
          confirmUnverifiedExemption: confirmUnverified,
        }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setOpenPreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实受理，请在持仓与任务页签查看结果` });
      }
    } catch (err) {
      handleError(err, '提交双腿开仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveAutoRule = async () => {
    if (!selectedRow || !state || ruleDraft.eventId !== selectedEventId) return;
    const checked = validateAutoRuleDraft(
      ruleDraft,
      {
        maxSingleNotionalUsd: state.settings.maxSingleNotionalUsd,
        unverifiedExemption: selectedRow?.event.exemptionStatus === 'unverified',
        minLeadMs: selectedRow.pricing.binanceWindow && !selectedRow.activeModes.includes(ruleDraft.mode)
          ? selectedRow.event.cutoffUtcMs - selectedRow.pricing.binanceWindow.entryDeadline : undefined,
      },
    );
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusyKey('save-rule');
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivAutoRule>(
        'exdiv-arb',
        'auto-rule',
        requestId => writeTradeRequest('/api/exdiv-arb/auto-rules', {
          requestId,
          rule: checked.payload,
        }),
        { accepts: r => Boolean(r?.id) },
      );
      if (res.state === 'submitted') {
        setRuleDraft(autoRuleToDraft(res.value, selectedEventId, state.settings, ruleDraft.expectedEntryTerms));
      }
      setRuleDirty(false);
      await refresh();
      if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实自动规则保存` });
      } else {
        setBanner({ tone: 'success', text: checked.payload.enabled ? '已保存并启用该事件的自动规则' : '已保存自动规则（当前未启用）' });
      }
    } catch (err) {
      handleError(err, '保存自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDeleteAutoRule = async () => {
    if (!selectedEventId) return;
    setBusyKey('del-rule');
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/auto-rules/${selectedEventId}/delete`, { body: {} });
      setRuleDirty(false);
      await refresh();
      setBanner({ tone: 'info', text: '已移除该事件的自动规则' });
    } catch (err) {
      handleError(err, '移除自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewClose = async (pos: ExDivPosition) => {
    const seq = ++closePreviewSeqRef.current;
    const closeBusyKey = `prv-close-${pos.id}`;
    setBusyKey(closeBusyKey);
    setBanner(null);
    try {
      const prv = await api<ExDivPreview>('/api/exdiv-arb/preview/close', { body: { positionId: pos.id } });
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      setClosePreview({ ...prv, localExpiresAt: localNow + Math.max(0, prv.expiresAt - prv.createdAt) });
    } catch (err) {
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成平仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === closeBusyKey ? null : curr));
    }
  };

  const onSubmitClose = async () => {
    const activePreview = closePreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该平仓预览已过期，请重新生成平仓预览' });
      return;
    }
    const seqAtStart = closePreviewSeqRef.current;
    if (activePreview.mode === 'live') {
      const targetPos = state?.positions.find(p => p.id === activePreview.positionId);
      const ok = await confirm(
        `即将发送真实资金 reduceOnly IOC 双腿平仓委托（${targetPos?.eventName ?? activePreview.eventId} · ${activePreview.positionId ?? ''}）：${activePreview.leg1.symbol} ${activePreview.leg1.quantity} + ${activePreview.leg2.symbol} ${activePreview.leg2.quantity}。`,
        {
          title: '确认提交实盘双腿平仓',
          confirmLabel: '确认实盘平仓',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== closePreviewSeqRef.current) return;
      if (activePreview.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间平仓预览已过期，请重新生成预览' });
        return;
      }
    }
    setBusyKey('submit-close');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'close',
        requestId => writeTradeRequest('/api/exdiv-arb/close', { requestId, previewId: activePreview.previewId }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setClosePreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : 'warning',
          text: j.message ?? `平仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实平仓受理，请查看最新持仓与任务状态` });
      }
    } catch (err) {
      handleError(err, '提交双腿平仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onReconcile = async (pos: ExDivPosition) => {
    setBusyKey(`rec-${pos.id}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'reconcile',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/reconcile`, { requestId }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: 'info',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实查单结果，请查看最新状态`
          : `已完成 ${pos.eventName} 交易所查单核对，请查看最新状态`,
      });
    } catch (err) {
      handleError(err, '查单核对失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDismiss = async (pos: ExDivPosition) => {
    const ok = await confirm(
      `请确认你已在交易所核对并处理完毕「${pos.eventName}」的所有残余仓位。解除后将关闭异常状态并释放 L205 合约锁。`,
      {
        title: '人工确认并解除合约锁定',
        confirmLabel: '确认已手工处理',
        tone: 'danger',
      },
    );
    if (!ok || !isAlive()) return;
    setBusyKey(`dis-${pos.id}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'dismiss',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/dismiss`, {
          requestId,
          note: '页面人工核对后解除异常锁定',
        }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实异常解除`
          : `已解除「${pos.eventName}」异常状态并释放 L205 锁定`,
      });
    } catch (err) {
      handleError(err, '解除异常失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSyncRemote = async (pos: ExDivPosition) => {
    if (syncRemoteLockRef.current) return;
    syncRemoteLockRef.current = true;
    const syncBusyKey = `sync-${pos.id}`;
    setBusyKey(syncBusyKey);
    try {
      const ok = await confirm(
        `确认按币安当前实仓数量同步本地「${pos.eventName}」持仓并恢复为持仓中？仅在无活动挂单、无反向仓且无未决任务时放行。`,
        {
          title: '按币安实仓同步并恢复持仓',
          confirmLabel: '确认同步恢复',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive()) return;
      setBanner(null);
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'sync-remote',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/sync-remote`, { requestId }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实实仓同步恢复`
          : `已按币安实仓同步「${pos.eventName}」数量并恢复为持仓中`,
      });
    } catch (err) {
      void refresh();
      handleError(err, '按币安实仓同步失败');
    } finally {
      syncRemoteLockRef.current = false;
      if (isAlive()) setBusyKey(curr => (curr === syncBusyKey ? null : curr));
    }
  };

  const onSaveKoruRebalanceConfig = async () => {
    if (saveRebalanceCfgLockRef.current) return;
    if (!state?.koruRebalance || !rebalanceConfigDraft) return;
    const checked = validateKoruRebalanceConfigDraft(rebalanceConfigDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const expectedRevision = rebalanceConfigDraft.revision;
    const seqAtSave = rebalanceDraftSeqRef.current;
    saveRebalanceCfgLockRef.current = true;
    setBusyKey('save-koru-rebalance-cfg');
    try {
      if (checked.payload.enabled && !state.koruRebalance.config.enabled) {
        const ok = await confirm(
          '启用后，美股交易日收盘前窗口内将按双腿币安指数价自动向 Binance 发送真实资金 EWYUSDT 单腿 IOC 调仓委托（跌市减多放行、涨市加多受上限/保证金/贴水/资金费护栏约束）。确认开启？',
          {
            title: '启用 EWY 实盘自动调仓',
            confirmLabel: '确认开启自动调仓',
            tone: 'danger',
          },
        );
        if (!ok || !isAlive()) return;
      }
      setBanner(null);
      const res = await submitDomainTrade<KoruRebalanceConfig>(
        'exdiv-arb',
        'koru-rebalance-config',
        requestId => writeTradeRequest('/api/exdiv-arb/koru-rebalance/config', {
          requestId,
          expectedRevision,
          config: checked.payload,
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') {
        const curState = stateRef.current ?? state;
        if (curState.koruRebalance) {
          commit({ ...curState, koruRebalance: { ...curState.koruRebalance, config: res.value } });
        }
        if (rebalanceDraftSeqRef.current === seqAtSave) {
          setRebalanceConfigDraft(koruRebalanceConfigToDraft(res.value));
          setRebalanceConfigDirty(false);
        } else {
          setRebalanceConfigDraft(prev => (prev ? { ...prev, revision: res.value.revision } : koruRebalanceConfigToDraft(res.value)));
        }
        void refresh();
        setBanner({ tone: 'success', text: `已保存 KORU/EWY 自动调仓设置（v${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        if (rebalanceDraftSeqRef.current === seqAtSave) {
          setRebalanceConfigDirty(false);
        }
        void refresh();
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实调仓配置保存` });
      }
    } catch (err) {
      void refresh();
      handleError(err, '保存自动调仓设置失败');
    } finally {
      saveRebalanceCfgLockRef.current = false;
      if (isAlive()) setBusyKey(curr => (curr === 'save-koru-rebalance-cfg' ? null : curr));
    }
  };

  const onPreviewRebalance = async () => {
    const seq = ++rebalancePreviewSeqRef.current;
    setBusyKey('preview-rebalance');
    setBanner(null);
    setRebalancePreview(null);
    try {
      const prv = await api<ExDivRebalancePreview>('/api/exdiv-arb/preview/rebalance', { body: {}, timeoutMs: 30_000 });
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      const curState = stateRef.current;
      const targetPos = curState?.positions.find(p => p.id === prv.positionId);
      setRebalancePreview({
        ...prv,
        localExpiresAt: localNow + Math.max(0, prv.expiresAt - prv.createdAt),
        settingsRevision: curState?.settings.revision ?? 0,
        configRevision: curState?.koruRebalance?.config.revision ?? 0,
        positionRevision: targetPos?.revision ?? 0,
      });
    } catch (err) {
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成 EWY 单腿调仓预览失败');
    } finally {
      if (isAlive()) setBusyKey(curr => (curr === 'preview-rebalance' ? null : curr));
    }
  };

  const onSubmitRebalance = async () => {
    if (submitRebalanceLockRef.current) return;
    const activePreview = rebalancePreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该 EWY 调仓预览已过期，请重新生成后再提交' });
      return;
    }
    const seqAtStart = rebalancePreviewSeqRef.current;
    submitRebalanceLockRef.current = true;
    setBusyKey('submit-rebalance');
    try {
      const dirLabel = activePreview.side === 'long' ? '买入加多' : '卖出减多';
      const ok = await confirm(
        `即将发送真实资金单腿 IOC 委托：${dirLabel} EWYUSDT ${activePreview.plannedQty} 股（约 $${Math.abs(activePreview.plannedDeltaUsd).toFixed(2)}，预计 ${activePreview.estimatedSlices} 笔${activePreview.reduceOnly ? '，reduceOnly' : ''}）。KORU 空单保持不变。`,
        {
          title: '确认提交 EWY 实盘单腿调仓',
          confirmLabel: '确认实盘调仓',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== rebalancePreviewSeqRef.current) return;
      if (activePreview.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间调仓预览已过期，请重新生成' });
        return;
      }
      rebalancePreviewSeqRef.current += 1;
      setBanner(null);
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'rebalance',
        requestId => writeTradeRequest('/api/exdiv-arb/rebalance', {
          requestId,
          previewId: activePreview.previewId,
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setRebalancePreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `EWY 调仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实 EWY 调仓受理，请在持仓与任务页签查看结果` });
      }
    } catch (err) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
      void refresh();
      handleError(err, '提交 EWY 实盘调仓失败');
    } finally {
      submitRebalanceLockRef.current = false;
      if (isAlive()) setBusyKey(curr => (curr === 'submit-rebalance' ? null : curr));
    }
  };

  const onSaveSettings = async () => {
    if (!state || !settingsDraft) return;
    const checked = validateSettingsDraft(settingsDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const expectedRevision = settingsDraft.revision;
    const seqAtSave = settingsDraftSeqRef.current;
    if (checked.payload.mode === 'live' && state.settings.mode !== 'live') {
      const ok = await confirm(
        '切换为「实盘」后，页面手动实盘确认与已启用的实盘自动规则将向交易所发送真实资金委托。确认开启？',
        {
          title: '切换到实盘模式',
          confirmLabel: '确认切换实盘',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive()) return;
    }
    setBusyKey('save-settings');
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivSettings>(
        'exdiv-arb',
        'settings',
        requestId => writeTradeRequest('/api/exdiv-arb/settings', {
          requestId,
          expectedRevision,
          settings: checked.payload,
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') {
        const curState = stateRef.current ?? state;
        commit({ ...curState, settings: res.value });
        if (settingsDraftSeqRef.current === seqAtSave) {
          setSettingsDraft(settingsToDraft(res.value));
          setSettingsDirty(false);
        } else {
          setSettingsDraft(prev => (prev ? { ...prev, revision: res.value.revision } : settingsToDraft(res.value)));
        }
        void refresh();
        setBanner({ tone: 'success', text: `已保存除息套利运行与风控设置（v${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        if (settingsDraftSeqRef.current === seqAtSave) {
          setSettingsDirty(false);
        }
        void refresh();
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实设置保存，已同步最新配置` });
      }
    } catch (err) {
      void refresh();
      handleError(err, '保存设置失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveDedicatedBinance = async () => {
    setBusyKey('save-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance', {
        body: { apiKey: bnApiKey, apiSecret: bnApiSecret, accountMode: bnAccountMode },
      });
      setBnApiKey('');
      setBnApiSecret('');
      await refresh();
      setBanner({ tone: 'success', text: '已验证并保存独立 Binance 子账号凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetDedicatedBinance = async () => {
    const ok = await confirm('确认移除已保存的独立 Binance 子账号凭据文件？移除后若仍选择独立子账号来源将无法实盘下单。', {
      title: '移除独立 Binance 凭据',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey('reset-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除独立 Binance 子账号凭据' });
    } catch (err) {
      handleError(err, '移除独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveHl = async () => {
    setBusyKey('save-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl', {
        body: { address: hlAddress, master: hlMaster || undefined, privateKey: hlPrivateKey },
      });
      setHlPrivateKey('');
      await refresh();
      setBanner({ tone: 'success', text: '已向 Hyperliquid 核验并保存 xyz: API 钱包凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetHl = async () => {
    const ok = await confirm('确认移除 Hyperliquid xyz: API 钱包凭据？移除后路径 C 实盘下单与查单将不可用。', {
      title: '移除 Hyperliquid xyz 凭据',
      confirmLabel: '确认移除',
      tone: 'danger',
    });
    if (!ok || !isAlive()) return;
    setBusyKey('reset-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除 Hyperliquid xyz: API 钱包凭据' });
    } catch (err) {
      handleError(err, '移除 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  if (status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载除息套利模块…" />;
  }
  if (!state) {
    return <StatePanel kind="error" title="无法读取除息套利状态" detail={error?.message ?? '请检查服务连接'}>
      <button type="button" className="button primary" onClick={() => void refresh()}>重试</button>
    </StatePanel>;
  }

  return (
    <div className="exdiv-page">
      <header className="exdiv-header panel">
        <div className="exdiv-header-main">
          <div>
            <h1 className="exdiv-title"><CalendarClock size={18} aria-hidden="true" /> 除息套利（路径 A / B / C）</h1>
            <p className="muted">
              覆盖 Binance 豁免杠杆 ETF + 正股对冲（A）、站内多空反向双空零 Delta（B）、Hyperliquid xyz: 做空 + Binance 做多 1:1（C）。
            </p>
          </div>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill mode-${state.settings.mode}`}>{modeLabel(state.settings.mode)}</span>
            <span className={`exdiv-pill ${state.accounts.activeBinanceReady ? 'ok' : 'warn'}`}>
              Binance：{state.settings.binanceSource === 'oil' ? '复用 oil' : '独立子账号'}
              {state.accounts.activeBinanceReady ? ' 就绪' : ' 未配置'}
            </span>
            <span className={`exdiv-pill ${state.accounts.activeHlReady ? 'ok' : 'muted-pill'}`}>
              HL xyz：{state.accounts.activeHlReady ? '就绪' : '未配置'}
            </span>
            {state.attentionCount > 0 ? (
              <a href="#/exdiv-arb/positions" className="exdiv-pill danger">
                <ShieldAlert size={13} aria-hidden="true" /> {state.attentionCount} 笔待核对
              </a>
            ) : null}
            <button
              type="button"
              className="button secondary"
              disabled={busyKey !== null}
              onClick={() => void onRefreshQuotes()}
            >
              <RefreshCw size={14} className={busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新行情
            </button>
          </div>
        </div>
        {state.busySymbols.length > 0 ? (
          <div className="exdiv-l205-bar">
            L205 共享账户隔离已锁定合约：{state.busySymbols.join('、')}
          </div>
        ) : null}
        <nav className="exdiv-tabs" aria-label="除息套利子页签">
          {EXDIV_TABS.map(item => (
            <a
              key={item.id}
              href={item.href}
              className={`exdiv-tab${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'positions' && state.attentionCount > 0 ? <span className="exdiv-badge">{state.attentionCount}</span> : null}
            </a>
          ))}
        </nav>
      </header>

      <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void refresh()} />
      {pollBlocked ? (
        <Callout tone="error">
          状态轮询异常，当前页面数据可能已过期（已暂停写入操作）：{error?.message ?? '服务连接中断'}{' '}
          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => void refresh()}>重试连接</button>
        </Callout>
      ) : null}
      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}
      {state.lastRefreshError ? <Callout tone="warning">最近行情抓取部分异常：{state.lastRefreshError}</Callout> : null}

      {/* === Tab 1: 机会榜与日历 === */}
      {tab === 'opportunities' ? (
        <div className="exdiv-stack">
          {state.koruMonitor ? (
            <KoruMonitorCard
              monitor={state.koruMonitor}
              mode={state.settings.mode}
              koruRebalance={state.koruRebalance}
              configDraft={rebalanceConfigDraft}
              configDirty={rebalanceConfigDirty}
              showConfig={showRebalanceConfig}
              onToggleConfig={() => setShowRebalanceConfig(v => !v)}
              onChangeConfigDraft={updater => {
                rebalanceDraftSeqRef.current += 1;
                setRebalanceConfigDirty(true);
                setRebalanceConfigDraft(prev => (prev ? updater(prev) : prev));
              }}
              onReloadLatestConfig={() => {
                if (state.koruRebalance?.config) {
                  rebalanceDraftSeqRef.current += 1;
                  setRebalanceConfigDraft(koruRebalanceConfigToDraft(state.koruRebalance.config));
                  setRebalanceConfigDirty(false);
                }
              }}
              onSaveConfig={() => void onSaveKoruRebalanceConfig()}
              rebalancePreview={rebalancePreview}
              onPreviewRebalance={() => void onPreviewRebalance()}
              onSubmitRebalance={() => void onSubmitRebalance()}
              onCancelRebalancePreview={() => {
                rebalancePreviewSeqRef.current += 1;
                setRebalancePreview(null);
              }}
              busyKey={busyKey}
              pollBlocked={pollBlocked}
            />
          ) : null}
          <section className="panel">
          <div className="panel-heading">
            <h2><ArrowLeftRight size={15} aria-hidden="true" /> 除息套利机会榜（参考 Leg 1 ${state.settings.defaultNotionalUsd}）</h2>
            <div className="exdiv-toolbar">
              <div className="exdiv-filter-group" role="group" aria-label="按路径筛选">
                {(['ALL', 'B', 'C', 'A'] as const).map(p => (
                  <button
                    key={p}
                    type="button"
                    className={`exdiv-chip${pathFilter === p ? ' active' : ''}`}
                    onClick={() => setPathFilter(p)}
                  >
                    {p === 'ALL' ? '全部路径' : PATH_SHORT_LABELS[p]}
                  </button>
                ))}
              </div>
              <div className="exdiv-filter-group" role="group" aria-label="排序方式">
                {([['yield', '按净收益'], ['time', '按时间临近']] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className={`exdiv-chip${sortMode === mode ? ' active' : ''}`}
                    aria-pressed={sortMode === mode}
                    onClick={() => setSortMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="exdiv-check-inline">
                <input type="checkbox" checked={onlyUpcoming} onChange={e => setOnlyUpcoming(e.target.checked)} />
                仅看未来 / 近期
              </label>
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  setEventDraft(defaultEventDraft(pathFilter === 'ALL' ? 'B' : pathFilter));
                  setShowEventForm(v => !v);
                }}
              >
                <Plus size={14} aria-hidden="true" /> {showEventForm ? '收起表单' : '新增除息事件'}
              </button>
            </div>
          </div>

          {showEventForm ? (
            <div className="exdiv-form-box">
              <h3>{eventDraft.id ? '编辑除息事件' : '录入新的除息事件'}</h3>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>套利路径</span>
                  <select
                    value={eventDraft.path}
                    onChange={e => {
                      const nextPath = e.target.value as ExDivPath;
                      setEventDraft(d => ({
                        ...d,
                        path: nextPath,
                        binanceDividendUsd: '',
                        leg1DividendUsd: '',
                        leg2DividendUsd: '0',
                        hedgeRatio: nextPath === 'A' ? '2' : '1',
                        leg2OpenSide: nextPath === 'B' ? 'short' : 'long',
                        leg1Symbol: nextPath === 'C' && !d.leg1Symbol.startsWith('xyz:') ? 'xyz:' : d.leg1Symbol,
                      }));
                    }}
                  >
                    <option value="B">{PATH_LABELS.B}</option>
                    <option value="C">{PATH_LABELS.C}</option>
                    <option value="A">{PATH_LABELS.A}</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>事件名称</span>
                  <input value={eventDraft.name} onChange={e => setEventDraft(d => ({ ...d, name: e.target.value }))} placeholder="如 SOXS + SOXL 季度分红" />
                </label>
                <label className="exdiv-field">
                  <span>除息日（美东 YYYY-MM-DD）</span>
                  <input value={eventDraft.exDate} onChange={e => setEventDraft(d => ({ ...d, exDate: e.target.value, binanceDividendUsd: '' }))} placeholder="2026-12-29" />
                </label>
                <label className="exdiv-field">
                  <span>发行方 / 公告来源</span>
                  <input value={eventDraft.issuer} onChange={e => setEventDraft(d => ({ ...d, issuer: e.target.value }))} placeholder="Direxion / Sprott / iShares" />
                </label>
                <label className="exdiv-field">
                  <span>Leg 1 做空合约（{eventDraft.path === 'C' ? 'HL xyz:SYM' : 'Binance SYMUSDT'}）</span>
                  <input value={eventDraft.leg1Symbol} onChange={e => setEventDraft(d => ({ ...d, leg1Symbol: e.target.value, binanceDividendUsd: '' }))} placeholder={eventDraft.path === 'C' ? 'xyz:URNM' : 'SOXSUSDT'} />
                </label>
                <label className="exdiv-field">
                  <span>{eventDraft.path === 'C' ? '参考金额或估算下限（USD/股）' : 'Leg 1 预计每股分红（USD）'}</span>
                  <input value={eventDraft.leg1DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg1DividendUsd: e.target.value }))} placeholder="0.085" />
                </label>
                {eventDraft.path === 'C' ? (
                  <label className="exdiv-field">
                    <span>币安公告金额（USD/股）</span>
                    <input value={eventDraft.binanceDividendUsd} inputMode="decimal" onChange={e => setEventDraft(d => ({ ...d, binanceDividendUsd: e.target.value }))} placeholder="待核留空，公告为零填 0" />
                    <span className="muted">仅录入币安该期公告，留空或为零时只观察。</span>
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>Leg 2 {eventDraft.path === 'B' ? '做空' : eventDraft.path === 'C' ? '做多' : (eventDraft.leg2OpenSide === 'short' ? '做空' : '做多')}合约（Binance）</span>
                  <input value={eventDraft.leg2Symbol} onChange={e => setEventDraft(d => ({ ...d, leg2Symbol: e.target.value, binanceDividendUsd: '' }))} placeholder={eventDraft.path === 'C' ? 'URNMUSDT' : 'SOXLUSDT'} />
                </label>
                {eventDraft.path === 'A' ? (
                  <label className="exdiv-field">
                    <span>路径 A 底层对冲方向</span>
                    <select
                      value={eventDraft.leg2OpenSide}
                      onChange={e => setEventDraft(d => ({ ...d, leg2OpenSide: e.target.value as ExDivSide }))}
                    >
                      <option value="long">做多底层（正向杠杆 ETF 对冲）</option>
                      <option value="short">做空底层（反向杠杆 ETF 如 TZA/SOXS 对冲）</option>
                    </select>
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>Leg 2 名义比例（k / r）</span>
                  <input value={eventDraft.hedgeRatio} onChange={e => setEventDraft(d => ({ ...d, hedgeRatio: e.target.value }))} placeholder="1" />
                </label>
                {eventDraft.path === 'B' ? (
                  <label className="exdiv-field">
                    <span>Leg 2 预计每股分红（USD，可选）</span>
                    <input value={eventDraft.leg2DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg2DividendUsd: e.target.value }))} placeholder="0" />
                  </label>
                ) : null}
                <label className="exdiv-field exdiv-span-2">
                  <span>公告备注</span>
                  <input value={eventDraft.notes} onChange={e => setEventDraft(d => ({ ...d, notes: e.target.value }))} placeholder="记录发行方公告日期、流动性及风控注意点" />
                </label>
                <label className="exdiv-check-inline">
                  <input type="checkbox" checked={eventDraft.enabled} onChange={e => setEventDraft(d => ({ ...d, enabled: e.target.checked }))} />
                  启用行情监控
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked} onClick={() => void onSaveEvent()}>
                  保存事件
                </button>
                <button type="button" className="button secondary" onClick={() => setShowEventForm(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {filteredEvents.some(row => row.pricing.binanceWindow) ? (
            <p className="exdiv-dividend-note muted">路径 C 待核时仅展示估算情景。币安通常提前 4–12 小时公告，核对后在「编辑」中录入。普通资金费按当前每期费率推算，切价时另结特殊分红。</p>
          ) : null}
          <div className="exdiv-table-wrap">
            {filteredEvents.length === 0 ? (
              <TableEmpty>当前筛选条件下没有除息事件。</TableEmpty>
            ) : (
              <table className="data exdiv-table exdiv-opportunities">
                <thead>
                  <tr>
                    <th>路径与标的</th>
                    <th>除息日 / 夜盘切价</th>
                    <th>实时盘口与资金费</th>
                    <th>毛除息 / 成本拆解</th>
                    <th>预计净收益</th>
                    <th>状态与操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEvents.map(row => {
                    const { event, quote, pricing, autoRule } = row;
                    const positive = pricing.netYieldLeg1Bp > 0;
                    const fresh = !pricing.warnings.includes('quote_missing') && !pricing.warnings.includes('quote_stale');
                    const unverified = event.exemptionStatus === 'unverified';
                    const settleHint = event.path === 'C'
                      ? `HL ${pricing.hlFundingSettlements}期/BN ${pricing.binanceFundingSettlements}期`
                      : `${pricing.binanceFundingSettlements}期`;
                    return (
                      <tr key={event.id} className={!event.enabled ? 'exdiv-row-muted' : undefined}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${event.path.toLowerCase()}`}>路径 {event.path}</span>
                            {event.path === 'C' && event.binanceDividendUsd === undefined ? <span className="exdiv-tag warn">币安待核</span> : null}
                            <strong>{event.name}</strong>
                          </div>
                          <div className="exdiv-mono-sub">
                            空 {event.leg1.symbol} / {event.leg2.openSide === 'short' ? '空' : '多'} {event.leg2.symbol}（1:{event.leg2.notionalRatio}）
                          </div>
                          <div className="exdiv-mono-sub">{dividendLabel(event)}</div>
                          <div className="exdiv-tags">
                            {event.path === 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag warn">币安不付特殊分红</span> : null}
                            {event.path !== 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag ok">豁免已核实</span> : null}
                            {unverified ? <span className="exdiv-tag warn">豁免未核实</span> : null}
                            {pricing.warnings.filter(w => w !== 'exemption_unverified').map(w => (
                              <span key={w} className="exdiv-tag warn">{WARNING_LABELS[w]}</span>
                            ))}
                          </div>
                        </td>
                        <td>
                          <div className="exdiv-mono-strong">{event.exDate}</div>
                          <div className="muted">{formatCutoffUtc8(event.cutoffUtcMs)}</div>
                          <DividendWindow row={row} />
                          <div className={pricing.msToCutoff < 0 ? 'muted' : 'exdiv-countdown'}>{formatCountdown(pricing.msToCutoff)}</div>
                        </td>
                        <td className="exdiv-mono-cell">
                          {fresh && quote?.leg1 && quote?.leg2 ? (
                            <>
                              <div>L1: {quote.leg1.mid.toFixed(4)} · {formatFundingFlow(event.leg1.openSide, quote.leg1.fundingRate, quote.leg1.fundingIntervalHours)}</div>
                              <div>L2: {quote.leg2.mid.toFixed(4)} · {formatFundingFlow(event.leg2.openSide, quote.leg2.fundingRate, quote.leg2.fundingIntervalHours)}</div>
                            </>
                          ) : (
                            <span className="muted">{quote?.error ?? (pricing.warnings.includes('quote_stale') ? '行情过期' : '等待刷新')}</span>
                          )}
                        </td>
                        <td className="exdiv-mono-cell">
                          {fresh ? <>
                            <div>毛除息 {formatBp(pricing.grossDividendLeg1Bp)}</div>
                            <div className="muted">
                              基差 {pricing.entryBasisBp.toFixed(1)} · 费 {pricing.feeCostLeg1Bp.toFixed(1)} · 滑 {pricing.slippageCostLeg1Bp.toFixed(1)} · {formatFundingNet(pricing.fundingCostLeg1Bp)} bp（计划窗口 {settleHint}）
                            </div>
                            {pricing.breakEvenDividendUsd !== undefined ? <div>保本需 ${pricing.breakEvenDividendUsd.toFixed(4)}/股</div> : null}
                          </> : '—'}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div className={!pricing.executable ? 'muted' : positive ? (unverified ? 'exdiv-yield-warn' : 'exdiv-yield-pos') : 'exdiv-yield-neg'}>
                            {yieldLabel(row)}
                          </div>
                          {pricing.executable ? (
                            <div className="muted">合计名义 {formatBp(pricing.netYieldTotalBp)} · {formatUsd(pricing.expectedPnlUsd)}</div>
                          ) : (
                            <div className="exdiv-unverified-note">{pricing.blockReasons.join(' · ')}</div>
                          )}
                          {unverified ? (
                            <div className="exdiv-unverified-note">假设豁免理论值（未核实，若扣分红则无除息收益）</div>
                          ) : null}
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            <a
                              href="#/exdiv-arb/desk"
                              className="button primary exdiv-btn-sm"
                              onClick={() => setSelectedEventId(event.id)}
                            >
                              去预览/规则
                            </a>
                            <button type="button" className="button secondary exdiv-btn-sm" onClick={() => onEditEvent(event)}>编辑</button>
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              disabled={busyKey !== null || pollBlocked}
                              aria-label={`删除 ${event.name}`}
                              onClick={() => void onDeleteEvent(event)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                          {autoRule ? (
                            <div className="muted">自动规则：{row.autoEntryNeedsReview ? '待复核，仅退出' : autoRule.enabled ? `已启用（${autoRule.mode}）` : '已保存未启用'}</div>
                          ) : null}
                          {row.openPositionCount > 0 ? (
                            <div className="exdiv-open-note">在持 {row.openPositionCount} 笔（${row.openNotionalLeg1Usd}）</div>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
        </div>
      ) : null}

      {/* === Tab 2: 双腿预览与自动规则 === */}
      {tab === 'desk' ? (
        <div className="exdiv-two-col">
          <section className="panel">
            <div className="panel-heading">
              <h2><ArrowLeftRight size={15} aria-hidden="true" /> 手动双腿预览与提交</h2>
            </div>
            <div className="exdiv-card-body">
              <label className="exdiv-field">
                <span>选择除息事件</span>
                <select value={selectedEventId} onChange={e => setSelectedEventId(e.target.value)}>
                  {state.events.map(r => (
                    <option key={r.event.id} value={r.event.id}>
                      [路径 {r.event.path}] {r.event.name}（{r.event.exDate}）
                    </option>
                  ))}
                </select>
              </label>

              {selectedRow ? (
                <div className="exdiv-summary-strip">
                  <span>{PATH_LABELS[selectedRow.event.path]}</span>
                  <span>切价：{formatCutoffUtc8(selectedRow.event.cutoffUtcMs)}</span>
                  <span>{dividendLabel(selectedRow.event)}</span>
                  <span>净收益 {yieldLabel(selectedRow)}</span>
                  {selectedRow.pricing.binanceWindow ? (
                    <>
                      <DividendWindow row={selectedRow} />
                      <span>只减仓前预留 20 秒，普通资金费按当前每期费率估算</span>
                    </>
                  ) : null}
                  {!selectedRow.pricing.executable ? <strong>{selectedRow.pricing.blockReasons.join(' · ')}</strong> : null}
                </div>
              ) : null}

              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>Leg 1 名义金额（USD）</span>
                  <input value={openNotional} onChange={e => setOpenNotional(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>执行模式</span>
                  <select value={openMode} onChange={e => setOpenMode(e.target.value as 'shadow' | 'live')}>
                    <option value="shadow">Shadow 模拟盘（零真实下单）</option>
                    <option value="live">实盘（真实双腿 IOC）</option>
                  </select>
                </label>
              </div>

              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !selectedEventId || openBlocked} onClick={() => void onPreviewOpen()}>
                  生成双腿预览
                </button>
              </div>

              {openPreview ? (
                <ExDivOpenPreviewBox
                  key={openPreview.previewId}
                  preview={openPreview}
                  busy={busyKey !== null}
                  pollBlocked={pollBlocked}
                  openBlocked={openBlocked}
                  confirmUnverified={confirmUnverified}
                  onConfirmUnverifiedChange={setConfirmUnverified}
                  onSubmit={() => void onSubmitOpen()}
                  onCancel={() => setOpenPreview(null)}
                />
              ) : null}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 事件定时 / 条件自动规则</h2>
            </div>
            <div className="exdiv-card-body">
              <p className="muted">
                在美股夜盘切价前的建仓窗口内，若实时净收益达到门槛且负资金费不超限，自动按单批名义金额分批双腿建仓；除息切价后按延迟时间自动双腿平仓。
              </p>
              {selectedRow ? (
                <div className="exdiv-summary-strip">
                  <span>{selectedRow.event.leg1.symbol} / {selectedRow.event.leg2.symbol} · {selectedRow.event.exDate}</span>
                  <span>{dividendLabel(selectedRow.event)}</span>
                </div>
              ) : null}
              {ruleDirty && ruleTermsChanged && selectedRow ? (
                <Callout tone="warning">
                  编辑期间事件已变化，请核对上方最新标的、时间与金额。
                  <button type="button" className="button secondary exdiv-btn-sm"
                    onClick={() => setRuleDraft(d => ({ ...d, expectedEntryTerms: selectedRow.entryTerms, confirmUnverifiedExemption: false }))}>
                    已核对新条件
                  </button>
                </Callout>
              ) : null}
              {selectedRow?.autoEntryNeedsReview ? <Callout tone="warning">事件条件已变，原规则仅保留退出。核对金额和时间后重新保存可恢复新开。</Callout> : null}
              <div className="exdiv-grid">
                <label className="exdiv-check-inline">
                  <input
                    type="checkbox"
                    checked={ruleDraft.enabled}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, enabled: e.target.checked })); }}
                  />
                  启用该事件自动规则
                </label>
                <label className="exdiv-field">
                  <span>自动规则模式</span>
                  <select
                    value={ruleDraft.mode}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, mode: e.target.value as 'shadow' | 'live' })); }}
                  >
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟开启建仓</span>
                  <input value={ruleDraft.entryLeadMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, entryLeadMinutes: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟停止新开</span>
                  <input value={ruleDraft.entryStopBeforeMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, entryStopBeforeMinutes: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>最低净收益门槛（bp）</span>
                  <input value={ruleDraft.minNetYieldBp} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, minNetYieldBp: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>最大负资金费容忍（单期 bp）</span>
                  <input value={ruleDraft.maxNegFundingBp} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, maxNegFundingBp: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>单批名义金额（Leg 1 USD）</span>
                  <input value={ruleDraft.sliceNotionalUsd} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, sliceNotionalUsd: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>事件总目标名义（Leg 1 USD）</span>
                  <input value={ruleDraft.maxTotalNotionalUsd} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, maxTotalNotionalUsd: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>分批冷却（秒，0=关闭）</span>
                  <input value={ruleDraft.sliceCooldownSeconds} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, sliceCooldownSeconds: e.target.value })); }} />
                </label>
                <label className="exdiv-field">
                  <span>除息后延迟平仓（分钟）</span>
                  <input value={ruleDraft.exitAfterCutoffMinutes} onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, exitAfterCutoffMinutes: e.target.value })); }} />
                </label>
              </div>
              {selectedRow?.event.exemptionStatus === 'unverified' ? (
                <label className="exdiv-check-inline exdiv-danger-check">
                  <input
                    type="checkbox"
                    checked={ruleDraft.confirmUnverifiedExemption}
                    onChange={e => { setRuleDirty(true); setRuleDraft(d => ({ ...d, confirmUnverifiedExemption: e.target.checked })); }}
                  />
                  我已人工核实该标的豁免规则，允许实盘自动规则触发
                </label>
              ) : null}
              {selectedRow?.autoRule?.lastAction ? (
                <Callout tone="info">最近触发：{selectedRow.autoRule.lastAction}</Callout>
              ) : null}
              {selectedRow?.autoRule?.lastError ? (
                <Callout tone="warning">最近异常：{selectedRow.autoRule.lastError}</Callout>
              ) : null}
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !selectedEventId || (ruleDraft.enabled && ruleTermsChanged)} onClick={() => void onSaveAutoRule()}>
                  保存自动规则
                </button>
                {selectedRow?.autoRule ? (
                  <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onDeleteAutoRule()}>
                    移除规则
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 3: 持仓、任务与异常核对 === */}
      {tab === 'positions' ? (
        <div className="exdiv-stack">
          {closePreview ? (
            <ExDivClosePreviewBox
              key={closePreview.previewId}
              preview={closePreview}
              eventName={state.positions.find(p => p.id === closePreview.positionId)?.eventName ?? closePreview.eventId}
              busy={busyKey !== null}
              pollBlocked={pollBlocked}
              onSubmit={() => void onSubmitClose()}
              onCancel={() => setClosePreview(null)}
            />
          ) : null}

          <section className="panel">
            <div className="panel-heading">
              <h2><AlertTriangle size={15} aria-hidden="true" /> 持仓与异常核对（{state.positions.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.positions.length === 0 ? (
                <TableEmpty>暂无除息套利持仓记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>事件与模式</th>
                      <th>双腿实际持仓</th>
                      <th>状态</th>
                      <th>预估 / 已实现盈亏</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.positions.map(pos => {
                      const hasUnsettledJob = state.recentJobs.some(
                        j => j.positionId === pos.id && (j.status === 'pending' || j.status === 'running' || j.status === 'attention'),
                      );
                      const canSyncRemote = pos.status === 'attention'
                        && pos.mode === 'live'
                        && pos.leg1Venue === 'binance'
                        && pos.leg2Venue === 'binance'
                        && !hasUnsettledJob;
                      return (
                      <tr key={pos.id}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${pos.path.toLowerCase()}`}>路径 {pos.path}</span>
                            <span className={`exdiv-tag ${pos.mode === 'live' ? 'warn' : 'ok'}`}>{pos.mode === 'live' ? '实盘' : 'Shadow'}</span>
                            <strong>{pos.eventName}</strong>
                          </div>
                          {pos.attentionReason ? <div className="exdiv-attention-note">{pos.attentionReason}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>L1: {pos.leg1Side === 'short' ? '空' : '多'} {pos.leg1Symbol} {pos.leg1Qty} @ {pos.leg1EntryPrice.toFixed(4)}</div>
                          <div>L2: {pos.leg2Side === 'short' ? '空' : '多'} {pos.leg2Symbol} {pos.leg2Qty} @ {pos.leg2EntryPrice.toFixed(4)}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${pos.status}`}>{positionStatusLabel(pos.status)}</span>
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>{pos.status === 'closed' ? `实现 ${formatUsd(pos.realizedPnlUsd)}` : `预计 ${formatUsd(pos.estimatedPnlUsd)}`}</div>
                          <div className="muted">
                            Leg1 名义 ${pos.notionalLeg1Usd}
                            {(pos.mergedSlices ?? 1) > 1 ? ` · 合仓 ${pos.mergedSlices} 批` : ''}
                          </div>
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            {pos.status === 'open' ? (
                              <button type="button" className="button primary exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onPreviewClose(pos)}>
                                预览平仓
                              </button>
                            ) : null}
                            {pos.status === 'attention' ? (
                              <>
                                <button type="button" className="button secondary exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onReconcile(pos)}>
                                  查单核对
                                </button>
                                {canSyncRemote ? (
                                  <button type="button" className="button primary exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onSyncRemote(pos)}>
                                    按币安实仓同步并恢复
                                  </button>
                                ) : null}
                                <button type="button" className="button danger exdiv-btn-sm" disabled={busyKey !== null || pollBlocked} onClick={() => void onDismiss(pos)}>
                                  人工解除锁定
                                </button>
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2>最近执行流水（{state.recentJobs.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.recentJobs.length === 0 ? (
                <TableEmpty>暂无执行记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态与说明</th>
                      <th>委托明细（clientOrderId / 成交）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.recentJobs.map(job => (
                      <tr key={job.id}>
                        <td className="exdiv-mono-cell">
                          <div><strong>{job.id}</strong></div>
                          <div className="muted">{jobActionLabel(job.action)} · {job.mode} · {job.source === 'auto' ? '自动' : '手动'}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${job.status === 'completed' ? 'open' : job.status === 'attention' ? 'attention' : 'closed'}`}>
                            {jobStatusLabel(job.status)}
                          </span>
                          {job.message ? <div className="muted">{job.message}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          {job.legs.map(leg => (
                            <div key={leg.id}>
                              L{leg.legIndex} {leg.symbol} {leg.side} {leg.filledQty}/{leg.requestedQty} ({leg.status}) · {leg.clientOrderId}
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 4: 账户与风控设置 === */}
      {tab === 'settings' && settingsDraft ? (
        <div className="exdiv-stack">
          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 运行模式、Binance 来源与风控参数</h2>
            </div>
            <div className="exdiv-card-body">
              {settingsDirty && state.settings.revision > settingsDraft.revision ? (
                <Callout tone="warning">
                  配置已在其他窗口更新为 v{state.settings.revision}（当前草稿基于 v{settingsDraft.revision}）。保存将被拒绝以避免覆盖他处修改。{' '}
                  <button
                    type="button"
                    className="button secondary exdiv-btn-sm"
                    onClick={() => {
                      settingsDraftSeqRef.current += 1;
                      setSettingsDraft(settingsToDraft(state.settings));
                      setSettingsDirty(false);
                    }}
                  >
                    载入最新设置
                  </button>
                </Callout>
              ) : null}
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>模块运行模式</span>
                  <select
                    value={settingsDraft.mode}
                    onChange={e => updateSettingsDraft(s => ({ ...s, mode: e.target.value as ExDivMode }))}
                  >
                    <option value="monitor">仅监控与测算</option>
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘（真实双腿下单）</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>Binance 账户来源</span>
                  <select
                    value={settingsDraft.binanceSource}
                    onChange={e => updateSettingsDraft(s => ({ ...s, binanceSource: e.target.value as ExDivBinanceSource }))}
                  >
                    <option value="oil">复用主服务 oil Binance（带 L205 隔离）</option>
                    <option value="dedicated">使用本模块独立 Binance 子账号</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>榜单默认 Leg 1 名义（USD）</span>
                  <input value={settingsDraft.defaultNotionalUsd} onChange={e => updateSettingsDraft(s => ({ ...s, defaultNotionalUsd: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>单次最大 Leg 1 名义（USD）</span>
                  <input value={settingsDraft.maxSingleNotionalUsd} onChange={e => updateSettingsDraft(s => ({ ...s, maxSingleNotionalUsd: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>实盘最大滑点保护（bp）</span>
                  <input value={settingsDraft.maxSlippageBp} onChange={e => updateSettingsDraft(s => ({ ...s, maxSlippageBp: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>盘口新鲜度上限（ms）</span>
                  <input value={settingsDraft.maxQuoteAgeMs} onChange={e => updateSettingsDraft(s => ({ ...s, maxQuoteAgeMs: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>Binance Taker 费率（bp）</span>
                  <input value={settingsDraft.binanceTakerFeeBp} onChange={e => updateSettingsDraft(s => ({ ...s, binanceTakerFeeBp: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>Hyperliquid Taker 费率（bp）</span>
                  <input value={settingsDraft.hlTakerFeeBp} onChange={e => updateSettingsDraft(s => ({ ...s, hlTakerFeeBp: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>飞书机会告警阈值（bp）</span>
                  <input value={settingsDraft.alertMinNetYieldBp} onChange={e => updateSettingsDraft(s => ({ ...s, alertMinNetYieldBp: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>除息后默认持有（分钟）</span>
                  <input value={settingsDraft.defaultExitHoldMinutes} onChange={e => updateSettingsDraft(s => ({ ...s, defaultExitHoldMinutes: e.target.value }))} />
                </label>
                <label className="exdiv-check-inline">
                  <input
                    type="checkbox"
                    checked={settingsDraft.alertOpportunityEnabled}
                    onChange={e => updateSettingsDraft(s => ({ ...s, alertOpportunityEnabled: e.target.checked }))}
                  />
                  启用飞书高净收益机会提醒（4h 去重）
                </label>
                <label className="exdiv-field">
                  <span>Binance 分红豁免名单（逗号或空格分隔，可省略 USDT）</span>
                  <input
                    value={settingsDraft.exemptSymbols}
                    placeholder="SOXSUSDT, SOXLUSDT, …"
                    onChange={e => updateSettingsDraft(s => ({ ...s, exemptSymbols: e.target.value }))}
                  />
                  <span className="muted">路径 A/B 按此名单判定豁免，路径 C 的币安腿在名单内时禁止新开。只加入币安确认豁免的合约。</span>
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked} onClick={() => void onSaveSettings()}>
                  保存设置（基于 v{settingsDraft.revision}）
                </button>
              </div>
            </div>
          </section>

          <div className="exdiv-two-col">
            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Binance 账户（{state.accounts.oilBinanceAvailable ? 'oil 已可用' : 'oil 未配置'}）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  主服务状态：{state.accounts.oilBinanceLabel ?? '当前服务未配置 oil Binance 账户'}。
                  独立子账号状态：{state.accounts.dedicatedBinance.configured ? `${state.accounts.dedicatedBinance.maskedId}（${state.accounts.dedicatedBinance.extraMasked}）` : '未录入'}。
                </p>
                {state.accounts.dedicatedBinance.error ? <Callout tone="warning">{state.accounts.dedicatedBinance.error}</Callout> : null}
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>独立子账号 API Key</span>
                    <input value={bnApiKey} onChange={e => setBnApiKey(e.target.value)} autoComplete="off" placeholder="仅在切换为独立子账号时需要" />
                  </label>
                  <label className="exdiv-field">
                    <span>独立子账号 API Secret</span>
                    <input type="password" value={bnApiSecret} onChange={e => setBnApiSecret(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>账户模式</span>
                    <select value={bnAccountMode} onChange={e => setBnAccountMode(e.target.value as 'standard' | 'portfolio-margin')}>
                      <option value="standard">标准 USDT 合约</option>
                      <option value="portfolio-margin">统一账户（Portfolio Margin）</option>
                    </select>
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !bnApiKey || !bnApiSecret} onClick={() => void onSaveDedicatedBinance()}>
                    验证并保存独立 Binance
                  </button>
                  {state.accounts.dedicatedBinance.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onResetDedicatedBinance()}>
                      移除独立凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Hyperliquid xyz: 专用 API 钱包（路径 C）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  当前状态：{state.accounts.hyperliquidXyz.configured
                    ? `${state.accounts.hyperliquidXyz.maskedId} · ${state.accounts.hyperliquidXyz.extraMasked}（到期 ${state.accounts.hyperliquidXyz.validUntil?.slice(0, 10) ?? '—'}）`
                    : '未录入'}。请使用独立于原生跨所的 API 钱包私钥，确保 xyz 盘已有充足 USDC 保证金。
                </p>
                {state.accounts.hyperliquidXyz.error ? <Callout tone="warning">{state.accounts.hyperliquidXyz.error}</Callout> : null}
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>交易账户地址（0x...）</span>
                    <input value={hlAddress} onChange={e => setHlAddress(e.target.value)} autoComplete="off" placeholder="主账户或子账户地址" />
                  </label>
                  <label className="exdiv-field">
                    <span>所属主账户地址（子账户时填写）</span>
                    <input value={hlMaster} onChange={e => setHlMaster(e.target.value)} autoComplete="off" placeholder="主账户直接下单时留空" />
                  </label>
                  <label className="exdiv-field exdiv-span-2">
                    <span>主账户授权的 API 钱包私钥</span>
                    <input type="password" value={hlPrivateKey} onChange={e => setHlPrivateKey(e.target.value)} autoComplete="off" placeholder="仅填写 API 钱包私钥，不要填主账户私钥" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || pollBlocked || !hlAddress || !hlPrivateKey} onClick={() => void onSaveHl()}>
                    核验并保存 HL xyz 凭据
                  </button>
                  {state.accounts.hyperliquidXyz.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null || pollBlocked} onClick={() => void onResetHl()}>
                      移除 HL 凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
