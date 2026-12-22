// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利专属页签（#/exdiv-arb/okx-koru）。
// 严守 CSP（零内联样式与脚本），复用 StateViews、DomainTradeRecovery、useCoarseNow 与平台设计令牌。
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Clock,
  RefreshCw,
  Scale,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Wallet,
  Wrench,
} from 'lucide-react';
import { useMemo } from 'react';
import type {
  OkxKoruAccountSource,
  OkxKoruJob,
  OkxKoruLegQuote,
  OkxKoruNyCloseInfo,
  OkxKoruOrderRecord,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useCoarseNow } from '../use-live-resource.ts';
import { formatBpOptional, formatCutoffUtc8, formatSignedPct, formatUsd } from './exdiv-arb-form.ts';
import {
  ACCOUNT_SOURCE_LABELS,
  calcFeeSummary,
  formatMsDuration,
  formatNyCloseBanner,
  JOB_ACTION_LABELS,
  JOB_STATUS_LABELS,
  ORDER_ROLE_LABELS,
  ORDER_STATUS_LABELS,
  REBALANCE_ACTION_LABELS,
  REBALANCE_OUTCOME_LABELS,
} from './okx-koru-form.ts';
import {
  useOkxKoru,
  type LocalOkxClosePreview,
  type LocalOkxOpenPreview,
  type LocalOkxRebalancePreview,
  type LocalOkxRepairPreview,
} from './use-okx-koru.ts';

const SOURCES: readonly OkxKoruAccountSource[] = ['dedicated', 'native', 'oil'];

function fmtRateBp(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return formatBpOptional(rate * 10_000);
}

function fmtSignedFundingBp(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '—';
  if (Math.abs(bp) < 0.05) return '0.0 bp';
  return `${bp > 0 ? '净付' : '净收'} ${Math.abs(bp).toFixed(1)} bp`;
}

function fmtUtcTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  return formatCutoffUtc8(ts);
}

/** 进场贴水成本配色：正值代表进场贴水成本（>120 bp 大贴水标红，>40 bp 标黄，低成本或负值溢价标绿）。 */
function entryBasisTone(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '';
  if (bp > 120) return 'danger';
  if (bp > 40) return 'warn';
  return 'ok';
}

function CountdownStrip({
  cutoffUtcMs,
  nyClose,
  serverNow,
  receivedAt,
}: {
  cutoffUtcMs: number;
  nyClose: OkxKoruNyCloseInfo;
  serverNow: number;
  receivedAt: number | null;
}) {
  const localNow = useCoarseNow(1_000, serverNow);
  const estServerNow = receivedAt !== null ? serverNow + Math.max(0, localNow - receivedAt) : serverNow;
  const msToCutoff = cutoffUtcMs - estServerNow;
  const targetCloseMs = nyClose.closeUtcMs ?? nyClose.nextCloseUtcMs;
  const msToClose = targetCloseMs - estServerNow;
  return (
    <div className="exdiv-summary-strip exdiv-okx-countdown-strip">
      <span>
        <Clock size={13} aria-hidden="true" /> 除息切价（2026-12-29 09:00 UTC+8）：
        <strong className={msToCutoff < 0 ? 'exdiv-yield-neg' : 'exdiv-countdown'}>
          {msToCutoff >= 0 ? `距切价 ${formatMsDuration(msToCutoff)}` : `已过切价 ${formatMsDuration(msToCutoff)}`}
        </strong>
      </span>
      <span>
        美股收盘：{formatNyCloseBanner(nyClose)}
        {msToClose > 0 ? `（距收盘 ${formatMsDuration(msToClose)}）` : ''}
      </span>
    </div>
  );
}

function OpenPreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxOpenPreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-preview-box" data-testid="okx-open-preview">
      <h3>
        分批开仓预演（{preview.plannedSlices} 批 · {preview.uidMasked} · {preview.posMode === 'hedge' ? '双向' : '单向'} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1（75% 名义 · EWY Post-Only 买）</div>
          <strong>买入 EWY-USDT-SWAP {preview.ewyTotalQty} 股</strong>
          <div className="exdiv-mono-sub">
            目标名义 ${preview.ewyTargetNotionalUsd.toFixed(2)} · 买一挂价 {preview.ewyMakerBidPx} · 指数价 {preview.ewyIndexPx}
          </div>
          <div className="exdiv-mono-sub">
            单批上限 ${preview.sliceEwyNotionalUsd} · 追价 ≤{preview.maxChaseTicks} ticks · 重挂 ≤{preview.maxRepostsPerSlice} 次 · 间隔 {preview.sliceIntervalSec}s
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2（25% 名义 · KORU Limit IOC 卖对冲）</div>
          <strong>卖出 KORU-USDT-SWAP 估算 {preview.koruEstTotalQty} 张</strong>
          <div className="exdiv-mono-sub">
            目标名义 ${preview.koruTargetNotionalUsd.toFixed(2)} · IOC 保护限价 {preview.koruEstIocLimitPx}（滑点 {preview.slippageBp} bp）
          </div>
          <div className="exdiv-mono-sub">
            KORU 指数价 {preview.koruIndexPx} · 按每批实际成交 1/3 指数名义秒级对冲
          </div>
        </div>
      </div>
      <div className="exdiv-summary-strip">
        <span>预估往返费用：${preview.estRoundTripFeeUsd.toFixed(2)}（KORU 1× 口径 {preview.roundTripFeeKoruBp.toFixed(1)} bp）</span>
        <span>KORU 进场贴水：{formatBpOptional(preview.koruEntryBasisBp)}</span>
        <span>日化净资金费：{fmtSignedFundingBp(preview.dailyNetFundingKoruBp)}</span>
        <span>
          预估保证金：{preview.estRequiredMarginUsd !== null ? `$${preview.estRequiredMarginUsd.toFixed(2)}` : '—'}
          （可用 USDT {preview.availUsdt ?? '—'} · 杠杆 EWY {preview.ewyLeverage ?? '—'}× / KORU {preview.koruLeverage ?? '—'}×）
        </span>
      </div>
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认提交开仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

function ClosePreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxClosePreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-preview-box" data-testid="okx-close-preview">
      <h3>
        只减平仓预演（{preview.fullClose ? '一键全平' : `按 ${(preview.closeRatio * 100).toFixed(1)}% 分批退出`} · {preview.plannedSlices} 批 · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1 · EWY Maker 卖平多（reduceOnly）</div>
          <strong>卖出 EWY-USDT-SWAP {preview.ewyCloseQty} 股</strong>
          <div className="exdiv-mono-sub">
            卖一挂价 {preview.ewyMakerAskPx} · 单批上限 ${preview.sliceEwyNotionalUsd} · 追价 ≤{preview.maxChaseTicks} ticks
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2 · KORU IOC 买平空（reduceOnly）</div>
          <strong>买入 KORU-USDT-SWAP 估算 {preview.koruEstCloseQty} 张</strong>
          <div className="exdiv-mono-sub">
            IOC 保护买价 {preview.koruEstIocBuyPx}（滑点 {preview.slippageBp} bp）· 强制防反向开仓钳制
          </div>
        </div>
      </div>
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认只减平仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

function RebalancePreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxRebalancePreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const isAdd = preview.direction === 'add_long_ewy';
  return (
    <div className="exdiv-preview-box" data-testid="okx-rebalance-preview">
      <h3>
        EWY 单腿调仓预演（{preview.nyDate} · {isAdd ? '买入加多 EWY' : '卖出减多 EWY'} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">双腿新鲜指数价口径</div>
          <div className="exdiv-mono-sub">EWY 指数价 {preview.ewyIndexPx} · KORU 指数价 {preview.koruIndexPx}</div>
          <div className="exdiv-mono-sub">
            目标 EWY 名义 ${preview.targetEwyIndexNotionalUsd.toFixed(2)} / 当前 ${preview.currentEwyIndexNotionalUsd.toFixed(2)}
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">单腿执行计划（KORU 空单保持不变）</div>
          <strong>
            {isAdd ? '买入加多' : '卖出减多'} EWY-USDT-SWAP {preview.deltaEwyQty} 股（约 ${Math.abs(preview.deltaEwyUsd).toFixed(2)}）
          </strong>
          <div className="exdiv-mono-sub">
            预计 {preview.plannedSlices} 批 · 保护限价 {preview.limitPx}（滑点 {preview.slippageBp} bp）
            {preview.cappedByGuard ? ' · 已按护栏上限截断' : ''}
          </div>
        </div>
      </div>
      {preview.guardNotes.length > 0 ? (
        <Callout tone="info">{preview.guardNotes.join('；')}</Callout>
      ) : null}
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认执行调仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

function RepairPreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxRepairPreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-preview-box" data-testid="okx-repair-preview">
      <h3>
        残腿修复预演（{preview.mode === 'hedge_fill' ? '限价补齐 hedge_fill' : '只减清理 reduce_residual'} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">待执行修复单（限价 IOC）</div>
          <strong>
            {preview.side === 'buy' ? '买入' : '卖出'} {preview.instId} {preview.qty} @ 限价 {preview.limitPx}
            {preview.reduceOnly ? '（reduceOnly）' : ''}
          </strong>
          <div className="exdiv-mono-sub">滑点保护 {preview.slippageBp} bp · {preview.residualDescription}</div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">远端实仓与指数参考</div>
          <div className="exdiv-mono-sub">远端 EWY 多仓 {preview.remoteEwyLong} 股 · 远端 KORU 空仓 {preview.remoteKoruShort} 张</div>
          <div className="exdiv-mono-sub">指数参考：EWY {preview.ewyIndexPx ?? '—'} / KORU {preview.koruIndexPx ?? '—'}</div>
        </div>
      </div>
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认执行残腿修复
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

function LegQuoteCard({
  title,
  specNote,
  quote,
  fundingExtra,
}: {
  title: string;
  specNote: string;
  quote: OkxKoruLegQuote;
  fundingExtra?: string;
}) {
  const bid1 = quote.bids[0];
  const ask1 = quote.asks[0];
  return (
    <div className="exdiv-leg-card exdiv-okx-quote-card">
      <div className="exdiv-cell-title">
        <strong>{title}</strong>
        <span className="exdiv-tag">{quote.spec?.state === 'live' ? '在售' : quote.spec?.state ?? '待同步'}</span>
        {quote.spec?.groupId ? <span className="exdiv-tag">groupId={quote.spec.groupId}</span> : null}
      </div>
      <div className="exdiv-okx-quote-prices">
        <div>
          <span className="muted">买一</span>
          <strong className="exdiv-mono-strong exdiv-yield-pos">
            {quote.bestBid ?? '—'}{bid1 ? ` (${bid1.size})` : ''}
          </strong>
        </div>
        <div>
          <span className="muted">卖一</span>
          <strong className="exdiv-mono-strong exdiv-yield-neg">
            {quote.bestAsk ?? '—'}{ask1 ? ` (${ask1.size})` : ''}
          </strong>
        </div>
        <div>
          <span className="muted">新鲜指数价（{quote.uly}）</span>
          <strong className="exdiv-mono-strong">{quote.indexPrice ?? '—'}</strong>
        </div>
      </div>
      <div className="exdiv-mono-sub">
        资金费：{fmtRateBp(quote.fundingRate)} / {quote.fundingIntervalHours ?? 8}h
        {quote.nextFundingRate !== null ? `（下期预测 ${fmtRateBp(quote.nextFundingRate)}）` : ''}
        {quote.fundingTime ? ` · 下次结算 ${fmtUtcTime(quote.fundingTime)}` : ''}
      </div>
      <div className="muted">{specNote}{fundingExtra ? ` · ${fundingExtra}` : ''}</div>
      {quote.error ? <div className="exdiv-attention-note">行情异常：{quote.error}</div> : null}
    </div>
  );
}

export function ExDivOkxKoruTab({ onExpired }: { onExpired: () => void }) {
  const vm = useOkxKoru(onExpired, true);
  const { state, status, error, pollBlocked, banner, busy, busyKey, stopping } = vm;

  const jobsList = useMemo<OkxKoruJob[]>(() => {
    if (!state) return [];
    const seen = new Set<string>();
    const out: OkxKoruJob[] = [];
    if (state.activeJob) {
      seen.add(state.activeJob.id);
      out.push(state.activeJob);
    }
    for (const j of state.recentJobs) {
      if (!seen.has(j.id)) {
        seen.add(j.id);
        out.push(j);
      }
    }
    return out;
  }, [state]);

  const auditOrders = useMemo<{ job: OkxKoruJob; order: OkxKoruOrderRecord }[]>(() => {
    const rows: { job: OkxKoruJob; order: OkxKoruOrderRecord }[] = [];
    for (const job of jobsList) {
      for (const order of job.orders) {
        rows.push({ job, order });
      }
    }
    return rows;
  }, [jobsList]);

  if (status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载 OKX 原生 1:3（EWY/KORU）工作台…" />;
  }
  if (!state) {
    return (
      <StatePanel
        kind="error"
        title="无法读取 OKX 原生 1:3 状态"
        detail={error?.message ?? '请检查服务连接与登录会话'}
      >
        <button type="button" className="button primary" onClick={() => void vm.refresh()}>
          重试读取
        </button>
      </StatePanel>
    );
  }

  const { account, market, position, activeJob, rebalanceState, config } = state;
  const { metrics } = market;
  const hasPosition = Number(position.ewyQty) > 0 || Number(position.koruQty) > 0;
  const hasUncertainOrder = auditOrders.some(item => item.order.status === 'uncertain');
  const repairHighlighted = position.status === 'attention' || state.ledgerBlocked || hasUncertainOrder;
  const sourceSwitchLocked = position.status !== 'flat' || Boolean(activeJob);

  const liveMakerRaw = vm.configDraft?.makerFeeBp.trim() ?? '';
  const liveTakerRaw = vm.configDraft?.takerFeeBp.trim() ?? '';
  const liveMakerBp = liveMakerRaw !== '' ? Number(liveMakerRaw) : config.makerFeeBp;
  const liveTakerBp = liveTakerRaw !== '' ? Number(liveTakerRaw) : config.takerFeeBp;
  const feePreview = calcFeeSummary(
    Number.isFinite(liveMakerBp) ? liveMakerBp : config.makerFeeBp,
    Number.isFinite(liveTakerBp) ? liveTakerBp : config.takerFeeBp,
  );
  const configRevisionStale = Boolean(vm.configDraft && config.revision > vm.configDraft.revision);

  const openDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || position.status === 'attention' || Boolean(activeJob) || !account.ready || metrics.pastCutoff;
  const closeDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || position.status !== 'open' || Boolean(activeJob) || !account.ready || !hasPosition;
  const rebalanceDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || position.status !== 'open' || Boolean(activeJob) || !account.ready;

  return (
    <div className="exdiv-stack exdiv-okx-tab" data-testid="okx-koru-tab">
      {/* === 1. 顶部状态与风险横幅 === */}
      <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void vm.refresh()} />

      {state.degradedReason ? (
        <Callout tone="error">
          OKX 原生 1:3 子引擎处于降级状态（已禁止发单，主 CrossEx 模块不受影响）：{state.degradedReason}
        </Callout>
      ) : null}

      {state.ledgerBlocked ? (
        <Callout tone="error">
          本地资金台账写盘异常已触发保护锁（ledgerBlocked）：{state.ledgerBlockReason ?? '已停止所有新单与续批，请立即执行原号核单，禁止重复发单'}
        </Callout>
      ) : null}

      {position.status === 'attention' ? (
        <Callout tone="warning">
          持仓处于待人工核对（attention）状态：{position.attentionReason ?? '存在未决订单或残腿失配，请先在下方「残腿与未决修复控制台」核清后再新开仓'}
        </Callout>
      ) : null}

      {state.l205BusySymbols.length > 0 ? (
        <div className="exdiv-l205-bar">
          L205 同 UID 跨模块合约锁已占用：{state.l205BusySymbols.join('、')}
        </div>
      ) : null}

      {pollBlocked ? (
        <Callout tone="error">
          OKX 原生 1:3 状态轮询异常，当前快照可能已过期（已暂停写入）：{error?.message ?? '连接中断'}{' '}
          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => void vm.refresh()}>
            重试连接
          </button>
        </Callout>
      ) : null}

      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}

      {/* === 2. OKX 原生全仓账户面板 === */}
      <section className="panel" data-testid="okx-account-panel">
        <div className="panel-heading">
          <h2><Wallet size={15} aria-hidden="true" /> OKX 原生全仓账户（Cross）</h2>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill ${account.ready ? 'ok' : 'warn'}`}>
              {account.ready ? '全仓账户就绪' : '账户未就绪'}
            </span>
            <span className="exdiv-pill muted-pill">
              当前来源：{ACCOUNT_SOURCE_LABELS[account.activeSource]}
            </span>
          </div>
        </div>
        <div className="exdiv-card-body">
          <Callout tone="info">
            {account.readOnlyAssetNote || '资产总账 OKX Key 为只读用途，不参与本策略下单。本策略仅支持 OKX 原生全仓（cross）主/子账户，独立维护台账与 L205 同 UID 互斥。'}
          </Callout>

          {account.error ? <Callout tone="warning">当前账户状态提示：{account.error}</Callout> : null}

          <div className="exdiv-okx-source-grid" role="group" aria-label="OKX 账户来源切换">
            {SOURCES.map(src => {
              const info = account.sources[src];
              const active = account.activeSource === src;
              return (
                <div key={src} className={`exdiv-okx-source-card${active ? ' active' : ''}`}>
                  <div className="exdiv-cell-title">
                    <strong>{ACCOUNT_SOURCE_LABELS[src]}</strong>
                    {active ? <span className="exdiv-tag ok">当前启用</span> : null}
                    <span className={`exdiv-tag ${info.available && info.crossOnlyOk ? 'ok' : 'warn'}`}>
                      {info.configured
                        ? info.crossOnlyOk
                          ? '全仓可用'
                          : info.accountMode === 'isolated'
                            ? '逐仓不支持'
                            : '未就绪'
                        : '未配置'}
                    </span>
                  </div>
                  <div className="exdiv-mono-sub">
                    UID：{info.uidMasked ?? '—'} · Key：{info.apiKeyMasked ?? '—'}
                  </div>
                  {info.error ? <div className="exdiv-unverified-note">{info.error}</div> : null}
                  <div className="exdiv-form-actions">
                    <button
                      type="button"
                      className={`button ${active ? 'secondary' : 'primary'} exdiv-btn-sm`}
                      disabled={active || busy || pollBlocked || sourceSwitchLocked}
                      title={sourceSwitchLocked ? '存在持仓或活跃任务时禁止切换账户来源' : undefined}
                      onClick={() => void vm.onSwitchAccountSource(src)}
                    >
                      {active ? '已选定' : '切换到此来源'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="exdiv-koru-grid exdiv-okx-kpi-grid">
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">账户 UID / Key（打码）</div>
              <div className="exdiv-koru-val">{account.uidMasked ?? '未连接'}</div>
              <div className="exdiv-koru-sub">API Key：{account.apiKeyMasked ?? '—'}</div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">持仓模式与保证金模式</div>
              <div className="exdiv-koru-val">
                {account.posMode === 'hedge'
                  ? '双向持仓'
                  : account.posMode === 'one-way'
                    ? '单向持仓'
                    : '待核验'}
              </div>
              <div className="exdiv-koru-sub">
                模式：{account.accountMode === 'cross' ? '全仓 cross' : account.accountMode ?? '—'}
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">全仓可用 USDT / 总权益</div>
              <div className="exdiv-koru-val">
                {account.balance?.availUsdt ? `$${account.balance.availUsdt}` : '—'}
              </div>
              <div className="exdiv-koru-sub">
                权益：{account.balance?.equityUsd ? `$${account.balance.equityUsd}` : '—'}
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">当前全仓杠杆档位</div>
              <div className="exdiv-koru-val">
                EWY {account.balance?.ewyLeverage ?? '—'}× / KORU {account.balance?.koruLeverage ?? '—'}×
              </div>
              <div className="exdiv-koru-sub">合约上限：EWY 50× · KORU 20×（不自动修改）</div>
            </div>
          </div>

          <div className="exdiv-form-box exdiv-okx-subbox" data-testid="okx-dedicated-form">
            <h3>OKX 专户凭据录入（600 权限独立落盘，保存/切换页签/卸载后自动清零密钥）</h3>
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>OKX 专户 API Key</span>
                <input
                  type="text"
                  autoComplete="off"
                  value={vm.apiKey}
                  placeholder="仅填写实盘主网全仓主/子账户 API Key"
                  onChange={e => vm.setApiKey(e.target.value)}
                />
              </label>
              <label className="exdiv-field">
                <span>OKX 专户 API Secret</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={vm.apiSecret}
                  placeholder="仅存组件内存，不落本地缓存"
                  onChange={e => vm.setApiSecret(e.target.value)}
                />
              </label>
              <label className="exdiv-field">
                <span>OKX 专户 Passphrase</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={vm.passphrase}
                  placeholder="API Key 创建口令"
                  onChange={e => vm.setPassphrase(e.target.value)}
                />
              </label>
            </div>
            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button primary"
                disabled={busy || pollBlocked || !vm.apiKey.trim() || !vm.apiSecret.trim() || !vm.passphrase.trim()}
                onClick={() => void vm.onSaveDedicatedAccount()}
              >
                验证并保存 OKX 专户
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy || pollBlocked || !account.sources.dedicated.configured}
                onClick={() => void vm.onResetDedicatedAccount()}
              >
                重置专户凭据
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* === 3. 双腿盘口、新鲜指数与费率试算卡 === */}
      <section className="panel" data-testid="okx-market-panel">
        <div className="panel-heading">
          <h2><Activity size={15} aria-hidden="true" /> 双腿盘口、新鲜指数与费率试算</h2>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill ${market.fresh ? 'ok' : 'warn'}`}>
              {market.fresh ? '盘口新鲜' : '盘口陈旧'}
            </span>
            <span className={`exdiv-pill ${market.indexFresh ? 'ok' : 'danger'}`}>
              {market.indexFresh ? '双腿指数新鲜' : '指数缺失/过期'}
            </span>
            <button
              type="button"
              className="button secondary exdiv-btn-sm"
              disabled={busy}
              onClick={() => void vm.onRefreshMarket()}
            >
              <RefreshCw size={13} className={busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新盘口与指数
            </button>
          </div>
        </div>
        <div className="exdiv-card-body">
          {market.staleReason ? <Callout tone="warning">行情时效提示：{market.staleReason}</Callout> : null}

          <CountdownStrip
            cutoffUtcMs={metrics.cutoffUtcMs}
            nyClose={metrics.nyClose}
            serverNow={state.now}
            receivedAt={vm.receivedAt}
          />

          <div className="exdiv-leg-pair">
            <LegQuoteCard
              title="EWY-USDT-SWAP（3× Maker 多腿）"
              specNote="tick 0.01 · lotSz 0.01 · 杠杆上限 50× · 单笔市价上限 1400 张（策略仅发 Post-Only 限价）"
              quote={market.ewy}
            />
            <LegQuoteCard
              title="KORU-USDT-SWAP（1× Taker 空腿）"
              specNote="tick 0.001 · lotSz 0.01 · 杠杆上限 20× · 8h 资金费（±1%）"
              fundingExtra="豁免缩频与现金分红扣划"
              quote={market.koru}
            />
          </div>

          <div className="exdiv-koru-grid exdiv-okx-kpi-grid">
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">往返总手续费（实时试算）</div>
              <div className="exdiv-koru-val">
                {feePreview.roundTripFeeKoruBp.toFixed(1)} bp（KORU 1×）
              </div>
              <div className="exdiv-koru-sub">
                总名义口径：{feePreview.roundTripFeeTotalBp.toFixed(2)} bp · 服务端基线 {metrics.roundTripFeeKoruBp.toFixed(1)} bp
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">KORU 进场贴水 / EWY 偏移</div>
              <div className={`exdiv-koru-val ${entryBasisTone(metrics.koruEntryBasisBp)}`}>
                {formatBpOptional(metrics.koruEntryBasisBp)}
              </div>
              <div className="exdiv-koru-sub">
                EWY 买一相对指数：{formatBpOptional(metrics.ewyEntryBasisBp)}（正值为成本）
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">合成进场贴水（KORU 1× 口径）</div>
              <div className={`exdiv-koru-val ${entryBasisTone(metrics.netEntryBasisKoruBp)}`}>
                {formatBpOptional(metrics.netEntryBasisKoruBp)}
              </div>
              <div className="exdiv-koru-sub">基于双腿新鲜指数价与盘口最优档（正值为贴水成本）</div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">组合日化净资金费（KORU 1×）</div>
              <div className={`exdiv-koru-val ${metrics.dailyNetFundingKoruBp !== null && metrics.dailyNetFundingKoruBp > 35 ? 'danger' : metrics.dailyNetFundingKoruBp !== null && metrics.dailyNetFundingKoruBp <= 0 ? 'ok' : 'warn'}`}>
                {fmtSignedFundingBp(metrics.dailyNetFundingKoruBp)}
              </div>
              <div className="exdiv-koru-sub">
                单期：KORU {fmtSignedFundingBp(metrics.koruPeriodFundingBp)} / EWY {fmtSignedFundingBp(metrics.ewyPeriodFundingBp)}
              </div>
            </div>
          </div>

          {vm.configDraft ? (
            <>
              {configRevisionStale ? (
                <Callout tone="warning">
                  配置已在其他窗口更新为 v{config.revision}（当前草稿基于 v{vm.configDraft.revision}），请先同步后再保存费率。{' '}
                  <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.reloadLatestConfig}>
                    载入最新配置
                  </button>
                </Callout>
              ) : null}
              <div className="exdiv-okx-fee-bar">
                <label className="exdiv-field">
                  <span>实际 Maker 费率（bp，-5–50，groupId=4 默认 2）</span>
                  <input
                    inputMode="decimal"
                    value={vm.configDraft.makerFeeBp}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, makerFeeBp: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>实际 Taker 费率（bp，0–100，groupId=4 默认 5）</span>
                  <input
                    inputMode="decimal"
                    value={vm.configDraft.takerFeeBp}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, takerFeeBp: e.target.value }))}
                  />
                </label>
                <div className="exdiv-form-actions">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy || pollBlocked || configRevisionStale}
                    onClick={() => void vm.onSaveFeeConfig()}
                  >
                    保存费率配置
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </section>

      {/* === 4 & 5. 分批开仓 + 持仓与只减平仓（桌面双栏，手机堆叠） === */}
      <div className="exdiv-two-col">
        {/* === 4. 3× EWY Maker + 1× KORU Taker 分批开仓面板 === */}
        <section className="panel" data-testid="okx-open-panel">
          <div className="panel-heading">
            <h2><ArrowLeftRight size={15} aria-hidden="true" /> 3× EWY Maker + 1× KORU Taker 分批开仓</h2>
            <span className="exdiv-pill muted-pill">75% EWY 买 + 25% KORU 卖</span>
          </div>
          <div className="exdiv-card-body">
            {activeJob ? (
              <div className="exdiv-okx-active-job" data-testid="okx-active-job">
                <div className="exdiv-cell-title">
                  <strong>
                    运行中任务：{JOB_ACTION_LABELS[activeJob.action]}（{activeJob.id}）
                  </strong>
                  <span className={`exdiv-status-pill st-${activeJob.status === 'attention' ? 'attention' : 'closing'}`}>
                    {JOB_STATUS_LABELS[activeJob.status]}
                  </span>
                </div>
                <progress
                  className="exdiv-okx-progress"
                  value={activeJob.completedSlices}
                  max={Math.max(1, activeJob.plannedSlices)}
                  aria-label="分批执行进度"
                />
                <div className="exdiv-mono-sub">
                  进度：{activeJob.completedSlices} / {activeJob.plannedSlices} 批 · EWY {activeJob.completedEwyQty} / {activeJob.totalTargetEwyQty} 股 · KORU {activeJob.completedKoruQty} 张 · 重挂 {activeJob.repostCount} 次 · 对冲重试 {activeJob.hedgeRetryCount} 次
                </div>
                {activeJob.summary ? <div className="muted">{activeJob.summary}</div> : null}
                <div className="exdiv-form-actions">
                  <button
                    type="button"
                    className="button danger"
                    disabled={stopping || activeJob.stopRequested}
                    onClick={() => void vm.onStopJob(activeJob.id)}
                  >
                    <Square size={13} aria-hidden="true" />{' '}
                    {activeJob.stopRequested
                      ? '已请求停止续批（等待当前对冲完成）'
                      : stopping
                        ? '正在发送停止续批…'
                        : '停止续批（当前对冲完成即停）'}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>双腿总名义额（USD）</span>
                <input
                  inputMode="decimal"
                  value={vm.openForm.totalNotionalUsd}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, totalNotionalUsd: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>单批 EWY 上限（USD）</span>
                <input
                  inputMode="decimal"
                  value={vm.openForm.sliceEwyNotionalUsd}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, sliceEwyNotionalUsd: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>滑点保护（bp）</span>
                <input
                  inputMode="decimal"
                  value={vm.openForm.slippageBp}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, slippageBp: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>追价 tick 上限</span>
                <input
                  inputMode="numeric"
                  value={vm.openForm.maxChaseTicks}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, maxChaseTicks: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>单批重挂上限</span>
                <input
                  inputMode="numeric"
                  value={vm.openForm.maxRepostsPerSlice}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, maxRepostsPerSlice: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>批间间隔（秒）</span>
                <input
                  inputMode="decimal"
                  value={vm.openForm.sliceIntervalSec}
                  onChange={e => vm.updateOpenForm(f => ({ ...f, sliceIntervalSec: e.target.value }))}
                />
              </label>
            </div>

            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button primary"
                disabled={openDisabled}
                onClick={() => void vm.onPreviewOpen()}
              >
                预演开仓
              </button>
              {metrics.pastCutoff ? <span className="muted">已过切价时间，禁止新开仓</span> : null}
            </div>

            {vm.openPreview ? (
              <OpenPreviewBox
                key={vm.openPreview.previewId}
                preview={vm.openPreview}
                busy={busy}
                pollBlocked={pollBlocked}
                onSubmit={() => void vm.onSubmitOpen()}
                onCancel={vm.cancelOpenPreview}
              />
            ) : null}
          </div>
        </section>

        {/* === 5. 当前归属持仓与只减平仓（reduceOnly）面板 === */}
        <section className="panel" data-testid="okx-close-panel">
          <div className="panel-heading">
            <h2><Scale size={15} aria-hidden="true" /> 当前归属持仓与只减平仓（reduceOnly）</h2>
            <span className={`exdiv-status-pill st-${position.status === 'open' ? 'open' : position.status === 'attention' ? 'attention' : 'closed'}`}>
              {position.status === 'open' ? '持仓中' : position.status === 'attention' ? '待人工核对' : '空仓'}
            </span>
          </div>
          <div className="exdiv-card-body">
            <div className="exdiv-leg-pair">
              <div className="exdiv-leg-card">
                <div className="muted">归属 EWY 多头持仓</div>
                <strong className="exdiv-mono-strong">{position.ewyQty} 股</strong>
                <div className="exdiv-mono-sub">
                  均价：{position.ewyAvgPx ?? '—'} · 初始基准名义 ${position.initialEwyNotionalUsd.toFixed(0)}
                </div>
              </div>
              <div className="exdiv-leg-card">
                <div className="muted">归属 KORU 空头持仓</div>
                <strong className="exdiv-mono-strong">{position.koruQty} 张</strong>
                <div className="exdiv-mono-sub">均价：{position.koruAvgPx ?? '—'}</div>
              </div>
            </div>

            <div className="exdiv-summary-strip">
              <span>已实现盈亏：{formatUsd(position.realizedPnlUsd)}</span>
              <span>累计手续费：${position.feesUsd.toFixed(2)}</span>
              <span>
                当前 3:1 指数偏离：{formatSignedPct(metrics.rebalanceAdvice.driftPct)}
                {metrics.rebalanceAdvice.deltaEwyUsd !== null
                  ? `（${formatUsd(metrics.rebalanceAdvice.deltaEwyUsd)} / ${metrics.rebalanceAdvice.deltaEwyShares ?? '0'} 股）`
                  : ''}
              </span>
            </div>

            {position.status === 'attention' ? (
              <Callout tone="warning">
                当前持仓处于待人工核对（attention）状态，已禁用普通平仓；请先前往下方「残腿与未决修复控制台」完成原号核单、残腿修复或人工交接。
              </Callout>
            ) : null}

            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button danger"
                disabled={closeDisabled}
                onClick={() => void vm.onPreviewClose(true)}
              >
                一键全平（预演）
              </button>
              <span className="muted">只减平仓（L084）不受切价截止与开仓配额限制</span>
            </div>

            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>退出方式</span>
                <select
                  value={vm.closeForm.mode}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, mode: e.target.value as 'full' | 'ratio' | 'qty' }))}
                >
                  <option value="full">一键全平（100%）</option>
                  <option value="ratio">按比例分批退出</option>
                  <option value="qty">按 EWY 股数分批退出</option>
                </select>
              </label>
              {vm.closeForm.mode === 'ratio' ? (
                <label className="exdiv-field">
                  <span>平仓比例（%，0.01–100）</span>
                  <input
                    inputMode="decimal"
                    value={vm.closeForm.closeRatioPct}
                    onChange={e => vm.updateCloseForm(f => ({ ...f, closeRatioPct: e.target.value }))}
                  />
                </label>
              ) : null}
              {vm.closeForm.mode === 'qty' ? (
                <label className="exdiv-field">
                  <span>EWY 平仓股数（≤ {position.ewyQty}）</span>
                  <input
                    inputMode="decimal"
                    value={vm.closeForm.ewyCloseQty}
                    placeholder={position.ewyQty}
                    onChange={e => vm.updateCloseForm(f => ({ ...f, ewyCloseQty: e.target.value }))}
                  />
                </label>
              ) : null}
              <label className="exdiv-field">
                <span>单批 EWY 上限（USD）</span>
                <input
                  inputMode="decimal"
                  value={vm.closeForm.sliceEwyNotionalUsd}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, sliceEwyNotionalUsd: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>滑点保护（bp）</span>
                <input
                  inputMode="decimal"
                  value={vm.closeForm.slippageBp}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, slippageBp: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>追价 tick 上限</span>
                <input
                  inputMode="numeric"
                  value={vm.closeForm.maxChaseTicks}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, maxChaseTicks: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>单批重挂上限</span>
                <input
                  inputMode="numeric"
                  value={vm.closeForm.maxRepostsPerSlice}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, maxRepostsPerSlice: e.target.value }))}
                />
              </label>
              <label className="exdiv-field">
                <span>批间间隔（秒）</span>
                <input
                  inputMode="decimal"
                  value={vm.closeForm.sliceIntervalSec}
                  onChange={e => vm.updateCloseForm(f => ({ ...f, sliceIntervalSec: e.target.value }))}
                />
              </label>
            </div>

            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button primary"
                disabled={closeDisabled}
                onClick={() => void vm.onPreviewClose(false)}
              >
                预演只减平仓
              </button>
            </div>

            {vm.closePreview ? (
              <ClosePreviewBox
                key={vm.closePreview.previewId}
                preview={vm.closePreview}
                busy={busy}
                pollBlocked={pollBlocked}
                onSubmit={() => void vm.onSubmitClose()}
                onCancel={vm.cancelClosePreview}
              />
            ) : null}
          </div>
        </section>
      </div>

      {/* === 6. 美股收盘前 EWY 单腿调仓面板 === */}
      <section className="panel" data-testid="okx-rebalance-panel">
        <div className="panel-heading">
          <h2><SlidersHorizontal size={15} aria-hidden="true" /> 美股收盘前 EWY 单腿调仓</h2>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill ${config.autoRebalanceEnabled ? 'ok' : 'muted-pill'}`}>
              自动调仓：{config.autoRebalanceEnabled ? '已开启' : '默认关闭'}
            </span>
            <button
              type="button"
              className="button primary exdiv-btn-sm"
              disabled={rebalanceDisabled}
              onClick={() => void vm.onPreviewRebalance()}
            >
              预演调仓
            </button>
            <button
              type="button"
              className="button secondary exdiv-btn-sm"
              onClick={() => vm.setShowRebalanceConfig(v => !v)}
            >
              {vm.showRebalanceConfig ? '收起护栏设置' : '调仓护栏设置'}
            </button>
          </div>
        </div>
        <div className="exdiv-card-body">
          <div className="exdiv-koru-grid exdiv-okx-kpi-grid">
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">当前指数偏离方向（3×Q_KORU×P_idx − Q_EWY×P_idx）</div>
              <div className={`exdiv-koru-val ${metrics.rebalanceAdvice.action === 'add_long_ewy' || metrics.rebalanceAdvice.action === 'reduce_long_ewy' ? 'warn' : metrics.rebalanceAdvice.action === 'hold' ? 'ok' : ''}`}>
                {REBALANCE_ACTION_LABELS[metrics.rebalanceAdvice.action]}
              </div>
              <div className="exdiv-koru-sub">{metrics.rebalanceAdvice.reason}</div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">目标 vs 当前 EWY 指数名义</div>
              <div className="exdiv-koru-val">
                {metrics.rebalanceAdvice.targetEwyIndexNotionalUsd !== null
                  ? `$${metrics.rebalanceAdvice.targetEwyIndexNotionalUsd.toFixed(0)}`
                  : '—'}
                {' / '}
                {metrics.rebalanceAdvice.currentEwyIndexNotionalUsd !== null
                  ? `$${metrics.rebalanceAdvice.currentEwyIndexNotionalUsd.toFixed(0)}`
                  : '—'}
              </div>
              <div className="exdiv-koru-sub">
                偏离比例：{formatSignedPct(metrics.rebalanceAdvice.driftPct)}
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">建议调整金额与股数</div>
              <div className="exdiv-koru-val">
                {formatUsd(metrics.rebalanceAdvice.deltaEwyUsd)}
              </div>
              <div className="exdiv-koru-sub">
                股数：{metrics.rebalanceAdvice.deltaEwyShares ?? '—'} 股（仅操作 EWY，不动 KORU 空单）
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">最近一次调仓结果</div>
              <div className="exdiv-koru-val">
                {rebalanceState.lastOutcome ? REBALANCE_OUTCOME_LABELS[rebalanceState.lastOutcome] : '暂无记录'}
              </div>
              <div className="exdiv-koru-sub">
                {rebalanceState.lastAutoNyDate ? `交易日 ${rebalanceState.lastAutoNyDate}` : '未触发自动调仓'}
                {rebalanceState.lastMessage ? ` · ${rebalanceState.lastMessage}` : ''}
              </div>
            </div>
          </div>

          {vm.rebalancePreview ? (
            <RebalancePreviewBox
              key={vm.rebalancePreview.previewId}
              preview={vm.rebalancePreview}
              busy={busy}
              pollBlocked={pollBlocked}
              onSubmit={() => void vm.onSubmitRebalance()}
              onCancel={vm.cancelRebalancePreview}
            />
          ) : null}

          {vm.showRebalanceConfig && vm.configDraft ? (
            <div className="exdiv-form-box exdiv-okx-subbox">
              {configRevisionStale ? (
                <Callout tone="warning">
                  配置已在其他窗口更新为 v{config.revision}（当前草稿基于 v{vm.configDraft.revision}）。{' '}
                  <button type="button" className="button secondary exdiv-btn-sm" onClick={vm.reloadLatestConfig}>
                    载入最新配置
                  </button>
                </Callout>
              ) : null}
              <label className="exdiv-check-inline">
                <input
                  type="checkbox"
                  checked={vm.configDraft.autoRebalanceEnabled}
                  onChange={e => vm.updateConfigDraft(d => ({ ...d, autoRebalanceEnabled: e.target.checked }))}
                />
                启用美股收盘前自动 EWY 单腿调仓（每个交易日最多 1 轮；跌市减多放行，涨市加多受护栏约束）
              </label>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>收盘前窗口开始（分钟，2–180）</span>
                  <input
                    value={vm.configDraft.rebalanceWindowStartBeforeCloseMin}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceWindowStartBeforeCloseMin: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>收盘前窗口结束（分钟，0–60）</span>
                  <input
                    value={vm.configDraft.rebalanceWindowEndBeforeCloseMin}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceWindowEndBeforeCloseMin: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>最小偏离比例（%）</span>
                  <input
                    value={vm.configDraft.rebalanceMinDriftPct}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMinDriftPct: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>最小调仓金额（USD）</span>
                  <input
                    value={vm.configDraft.rebalanceMinDeltaUsd}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMinDeltaUsd: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>强制调仓金额（USD）</span>
                  <input
                    value={vm.configDraft.rebalanceForceDeltaUsd}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceForceDeltaUsd: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>单笔拆单上限（USD）</span>
                  <input
                    value={vm.configDraft.rebalanceMaxOrderNotionalUsd}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMaxOrderNotionalUsd: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>单轮最大拆单数</span>
                  <input
                    value={vm.configDraft.rebalanceMaxSlicesPerRound}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMaxSlicesPerRound: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>EWY 绝对名义上限（USD）</span>
                  <input
                    value={vm.configDraft.rebalanceMaxEwyNotionalUsd}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMaxEwyNotionalUsd: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>EWY 基准倍数上限</span>
                  <input
                    value={vm.configDraft.rebalanceMaxEwyMultiplierOfBase}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMaxEwyMultiplierOfBase: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>可用保证金底线（USD）</span>
                  <input
                    value={vm.configDraft.rebalanceMinAvailableMarginUsd}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMinAvailableMarginUsd: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>贴水兑现暂停加多（%）</span>
                  <input
                    value={vm.configDraft.rebalancePauseAddAboveDiscountRealizedPct}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalancePauseAddAboveDiscountRealizedPct: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>日化资金费暂停加多（bp）</span>
                  <input
                    value={vm.configDraft.rebalancePauseAddAboveDailyFundingBp}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalancePauseAddAboveDailyFundingBp: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>实仓核对容差（%）</span>
                  <input
                    value={vm.configDraft.rebalanceMismatchTolerancePct}
                    onChange={e => vm.updateConfigDraft(d => ({ ...d, rebalanceMismatchTolerancePct: e.target.value }))}
                  />
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={busy || pollBlocked || configRevisionStale}
                  onClick={() => void vm.onSaveRebalanceConfig()}
                >
                  保存调仓与风控配置（基于 v{vm.configDraft.revision}）
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* === 7. 残腿与未决修复控制台 === */}
      <section
        className={`panel${repairHighlighted ? ' exdiv-okx-repair-alert' : ''}`}
        data-testid="okx-repair-panel"
      >
        <div className="panel-heading">
          <h2>
            {repairHighlighted
              ? <ShieldAlert size={15} aria-hidden="true" />
              : <Wrench size={15} aria-hidden="true" />}
            {' '}残腿与未决修复控制台
          </h2>
          <div className="exdiv-header-actions">
            {repairHighlighted ? <span className="exdiv-pill danger">需要核查修复</span> : <span className="exdiv-pill ok">无未决异常</span>}
          </div>
        </div>
        <div className="exdiv-card-body">
          <p className="muted">
            遇到超时/未知（uncertain）或首腿成交但对冲未齐时，先点「原号核单」核清 OKX 远端持仓与挂单，再选择「限价补齐」「只减清理」或 L233 双读人工交接，严禁盲目重发。
          </p>

          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button secondary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !account.ready}
              onClick={() => void vm.onReconcile()}
            >
              原号核单（Reconcile）
            </button>
            <button
              type="button"
              className="button primary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked || Boolean(activeJob) || !account.ready}
              onClick={() => void vm.onPreviewRepair('hedge_fill')}
            >
              预演限价补齐（hedge_fill）
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked || Boolean(activeJob) || !account.ready}
              onClick={() => void vm.onPreviewRepair('reduce_residual')}
            >
              预演只减清理（reduce_residual）
            </button>
          </div>

          {vm.reconcileResult ? (
            <div className="exdiv-summary-strip" data-testid="okx-reconcile-result">
              <span>核单结果：{vm.reconcileResult.resolved ? '已收敛' : '存在残腿或未决'}</span>
              <span>远端 EWY 多仓：{vm.reconcileResult.remoteEwyLong} 股</span>
              <span>远端 KORU 空仓：{vm.reconcileResult.remoteKoruShort} 张</span>
              <span>活动挂单：{vm.reconcileResult.pendingOrderCount} 笔</span>
              <span>条件单：{vm.reconcileResult.pendingAlgoCount} 笔</span>
              <span>
                修复建议：{vm.reconcileResult.recommendedRepair === 'hedge_fill'
                  ? '建议限价补齐（hedge_fill）'
                  : vm.reconcileResult.recommendedRepair === 'reduce_residual'
                    ? '建议只减清理（reduce_residual）'
                    : '无需额外修复'}
              </span>
              <span>{vm.reconcileResult.message}</span>
            </div>
          ) : null}

          {vm.repairPreview ? (
            <RepairPreviewBox
              key={vm.repairPreview.previewId}
              preview={vm.repairPreview}
              busy={busy}
              pollBlocked={pollBlocked}
              onSubmit={() => void vm.onSubmitRepair()}
              onCancel={vm.cancelRepairPreview}
            />
          ) : null}

          <div className="exdiv-form-box exdiv-okx-subbox">
            <h3>L233 人工交接（须两次间隔 ≥3 秒独立读取证实 0 挂单 0 条件单）</h3>
            <label className="exdiv-field">
              <span>交接审计备注（可选）</span>
              <input
                value={vm.handoffNote}
                placeholder="例如：已在 OKX 人工撤单并核清持仓"
                onChange={e => vm.setHandoffNote(e.target.value)}
              />
            </label>
            <label className="exdiv-check-inline exdiv-danger-check">
              <input
                type="checkbox"
                checked={vm.handoffConfirmed}
                onChange={e => vm.setHandoffConfirmed(e.target.checked)}
              />
              我已在 OKX 确认 EWY-USDT-SWAP 与 KORU-USDT-SWAP 无任何活动挂单及条件单，同意执行 L233 双读人工交接
            </label>
            <div className="exdiv-form-actions">
              <button
                type="button"
                className="button danger"
                disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !account.ready || !vm.handoffConfirmed}
                onClick={() => void vm.onHandoff('flat_confirm')}
              >
                空仓交接（flat_confirm）
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !account.ready || !vm.handoffConfirmed}
                onClick={() => void vm.onHandoff('sync_remote')}
              >
                按实仓同步交接（sync_remote）
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* === 8. 最近任务与订单审计明细表 === */}
      <section className="panel" data-testid="okx-jobs-table">
        <div className="panel-heading">
          <h2><AlertTriangle size={15} aria-hidden="true" /> 最近任务与订单审计明细（{jobsList.length} 笔任务 / {auditOrders.length} 笔委托）</h2>
        </div>

        <div className="exdiv-table-wrap">
          {jobsList.length === 0 ? (
            <TableEmpty>暂无 OKX 原生 1:3 执行任务记录。</TableEmpty>
          ) : (
            <table className="data exdiv-table exdiv-okx-jobs-summary">
              <thead>
                <tr>
                  <th>任务编号 / 动作</th>
                  <th>状态</th>
                  <th>批次与成交进度</th>
                  <th>说明与异常</th>
                </tr>
              </thead>
              <tbody>
                {jobsList.map(job => (
                  <tr key={job.id}>
                    <td className="exdiv-mono-cell">
                      <strong>{job.id}</strong>
                      <div className="muted">{JOB_ACTION_LABELS[job.action]} · {fmtUtcTime(job.createdAt)}</div>
                    </td>
                    <td>
                      <span className={`exdiv-status-pill st-${job.status === 'completed' ? 'open' : job.status === 'attention' || job.status === 'failed' ? 'attention' : job.status === 'running' || job.status === 'stopping' ? 'closing' : 'closed'}`}>
                        {JOB_STATUS_LABELS[job.status]}
                      </span>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>批次 {job.completedSlices}/{job.plannedSlices} · 重挂 {job.repostCount} · 对冲重试 {job.hedgeRetryCount}</div>
                      <div className="muted">EWY {job.completedEwyQty}/{job.totalTargetEwyQty} · KORU {job.completedKoruQty}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{job.summary || '—'}</div>
                      {job.errorMessage ? <div className="exdiv-attention-note">{job.errorMessage}</div> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {auditOrders.length > 0 ? (
          <div className="exdiv-table-wrap exdiv-okx-orders-wrap">
            <table className="data exdiv-table exdiv-okx-audit-table">
              <thead>
                <tr>
                  <th>clOrdId</th>
                  <th>角色</th>
                  <th>合约与方向</th>
                  <th>类型</th>
                  <th>请求价 / 量</th>
                  <th>已成交 / 均价</th>
                  <th>状态与错误原因</th>
                </tr>
              </thead>
              <tbody>
                {auditOrders.map(({ order }) => (
                  <tr key={order.clOrdId}>
                    <td className="exdiv-mono-cell">
                      <div>{order.clOrdId}</div>
                      {order.remoteOrdId ? <div className="muted">ordId {order.remoteOrdId}</div> : null}
                    </td>
                    <td className="exdiv-mono-cell">
                      <span className="exdiv-tag">{order.role}</span>
                      <div className="muted">{ORDER_ROLE_LABELS[order.role]}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{order.instId}</div>
                      <div className="muted">
                        {order.side === 'buy' ? '买入' : '卖出'} · {order.posSide}
                        {order.reduceOnly ? ' · reduceOnly' : ''}
                      </div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <span className="exdiv-tag">{order.ordType}</span>
                    </td>
                    <td className="exdiv-mono-cell">
                      {order.requestedPx} × {order.requestedSz}
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{order.filledSz} @ {order.avgPx ?? '—'}</div>
                      <div className="muted">费 {order.fee}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <span className={`exdiv-status-pill st-${order.status === 'filled' ? 'open' : order.status === 'uncertain' || order.status === 'rejected' ? 'attention' : order.status === 'working' || order.status === 'sending' || order.status === 'partially_filled' ? 'closing' : 'closed'}`}>
                        {ORDER_STATUS_LABELS[order.status]}
                      </span>
                      {order.cancelSource ? <div className="muted">cancelSource={order.cancelSource}</div> : null}
                      {order.errorCode || order.errorMessage ? (
                        <div className="exdiv-attention-note">
                          {[order.errorCode, order.errorMessage].filter(Boolean).join(' · ')}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </div>
  );
}
