import { CheckCircle2, SlidersHorizontal } from 'lucide-react';
import type { ExDivMode, KoruMonitorView, KoruRebalanceConfig, KoruRebalanceState } from '../../../src/exdiv-arb/types.ts';
import {
  formatBpAsPct, formatBpOptional, formatIntegerShares, formatKoruCloseStatus,
  formatKoruFreshness, formatKoruFundingSummary, formatKoruRebalanceSummary,
  formatSignedPct, formatUsd4, koruRebalanceOutcomeLabel, type KoruRebalanceConfigDraft,
} from './exdiv-arb-form.ts';
import { Callout } from '../StateViews.tsx';
import { type LocalRebalancePreview, useActiveCoarseNow } from './shared.tsx';

export interface KoruMonitorCardProps {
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
  active?: boolean;
}

function ExDivRebalancePreviewBox({
  preview, active, busyKey, pollBlocked, onSubmitRebalance, onCancelRebalancePreview,
}: {
  preview: LocalRebalancePreview;
  active: boolean;
  busyKey: string | null;
  pollBlocked: boolean;
  onSubmitRebalance: () => void;
  onCancelRebalancePreview: () => void;
}) {
  const nowMs = useActiveCoarseNow(1_000, active);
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
          <button type="button" className="button secondary" disabled={busyKey !== null} onClick={onCancelRebalancePreview}>
            放弃预览
          </button>
        </div>
      </div>
    </div>
  );
}

export function KoruMonitorCard({
  monitor, mode, koruRebalance, configDraft, configDirty, showConfig, onToggleConfig,
  onChangeConfigDraft, onReloadLatestConfig, onSaveConfig, rebalancePreview,
  onPreviewRebalance, onSubmitRebalance, onCancelRebalancePreview, busyKey, pollBlocked, active = true,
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
          active={active}
          busyKey={busyKey}
          pollBlocked={pollBlocked}
          onSubmitRebalance={onSubmitRebalance}
          onCancelRebalancePreview={onCancelRebalancePreview}
        />
      ) : null}
    </section>
  );
}
