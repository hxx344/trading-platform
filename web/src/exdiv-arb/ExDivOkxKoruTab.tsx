// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利专属页签（#/exdiv-arb/okx-koru）。
// 严守 CSP（零内联样式与脚本），复用 StateViews、DomainTradeRecovery、useCoarseNow 与平台设计令牌；
// 区块 2 委托 OkxKoruPoolPanel，4 类预演卡片委托 OkxKoruPreviews，严格保留一期全部 7 个区块与 data-testid。
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Clock,
  RefreshCw,
  Scale,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Wrench,
} from 'lucide-react';
import { useMemo } from 'react';
import type {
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
  calcAccountRebalanceAdvice,
  calcFeeSummary,
  formatMsDuration,
  formatNyCloseBanner,
  JOB_ACTION_LABELS,
  JOB_STATUS_LABELS,
  ORDER_ROLE_LABELS,
  ORDER_STATUS_LABELS,
  POOL_ACCOUNT_STATUS_LABELS,
  REBALANCE_ACTION_LABELS,
  REBALANCE_OUTCOME_LABELS,
  resolveCloseScopeQty,
} from './okx-koru-form.ts';
import { OkxKoruPoolPanel } from './OkxKoruPoolPanel.tsx';
import {
  ClosePreviewBox,
  OpenPreviewBox,
  RebalancePreviewBox,
  RepairPreviewBox,
} from './OkxKoruPreviews.tsx';
import { useOkxKoru } from './use-okx-koru.ts';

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

  const filteredJobs = useMemo<OkxKoruJob[]>(() => {
    const filterId = vm.auditFilterAccountId;
    if (!filterId) return jobsList;
    return jobsList.filter(job =>
      job.targetAccountId === filterId
      || job.currentAccountId === filterId
      || job.orders.some(o => o.accountId === filterId),
    );
  }, [jobsList, vm.auditFilterAccountId]);

  const filteredOrders = useMemo<{ job: OkxKoruJob; order: OkxKoruOrderRecord }[]>(() => {
    const filterId = vm.auditFilterAccountId;
    if (!filterId) return auditOrders;
    return auditOrders.filter(({ job, order }) => {
      if (order.accountId) return order.accountId === filterId;
      return job.targetAccountId === filterId || job.currentAccountId === filterId;
    });
  }, [auditOrders, vm.auditFilterAccountId]);

  const accountMaxEwyMap = useMemo(
    () => new Map((state?.pool?.accounts ?? []).map(a => [a.accountId, a.effectiveMaxEwyShares])),
    [state?.pool?.accounts],
  );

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

  const { account, pool, market, position, activeJob, rebalanceState, config } = state;
  const { metrics } = market;
  const poolAccounts = pool?.accounts ?? [];
  const multiPool = poolAccounts.length > 1;
  const poolAttentionCount = pool?.summary.attentionAccountCount ?? 0;
  const poolPausedByFault = Boolean(pool?.token.pausedByFault);
  const pauseAllBlocked = Boolean(
    pool && (pool.token.pausedByFault || (pool.faultPolicy === 'pause_all' && pool.summary.attentionAccountCount > 0)),
  );

  const closeTargetAccount = vm.closeTargetAccountId
    ? poolAccounts.find(a => a.accountId === vm.closeTargetAccountId) ?? null
    : null;
  const rebalanceTargetAccount = vm.rebalanceTargetAccountId
    ? poolAccounts.find(a => a.accountId === vm.rebalanceTargetAccountId) ?? null
    : null;
  const repairTargetAccount = vm.repairTargetAccountId
    ? poolAccounts.find(a => a.accountId === vm.repairTargetAccountId) ?? null
    : null;

  const poolCloseScope = resolveCloseScopeQty(pool, undefined, position);
  const closeScope = resolveCloseScopeQty(pool, closeTargetAccount?.accountId, position);
  const closeScopeEwyQty = closeScope.ewyQty;
  const closeScopeKoruQty = closeScope.koruQty;
  const closeScopeEwyAvgPx = closeTargetAccount ? closeTargetAccount.ewyAvgPx : position.ewyAvgPx;
  const closeScopeKoruAvgPx = closeTargetAccount ? closeTargetAccount.koruAvgPx : position.koruAvgPx;
  const closeScopeStatus = closeTargetAccount
    ? closeTargetAccount.positionStatus
    : pool
      ? (poolAccounts.some(a => a.positionStatus === 'open')
          ? 'open'
          : poolAttentionCount > 0
            ? 'attention'
            : 'flat')
      : position.status;
  const hasClosePosition = Number(closeScopeEwyQty) > 0 || Number(closeScopeKoruQty) > 0;

  const activeRebalanceAdvice = rebalanceTargetAccount
    ? calcAccountRebalanceAdvice(rebalanceTargetAccount, market, config)
    : metrics.rebalanceAdvice;

  const hasRebalanceOpenPosition = rebalanceTargetAccount
    ? rebalanceTargetAccount.positionStatus === 'open'
    : pool
      ? poolAccounts.some(a => a.positionStatus === 'open')
      : position.status === 'open';

  const hasUncertainOrder = auditOrders.some(item => item.order.status === 'uncertain');
  const repairHighlighted = position.status === 'attention'
    || poolAttentionCount > 0
    || state.ledgerBlocked
    || hasUncertainOrder;

  const liveMakerRaw = vm.configDraft?.makerFeeBp.trim() ?? '';
  const liveTakerRaw = vm.configDraft?.takerFeeBp.trim() ?? '';
  const liveMakerBp = liveMakerRaw !== '' ? Number(liveMakerRaw) : config.makerFeeBp;
  const liveTakerBp = liveTakerRaw !== '' ? Number(liveTakerRaw) : config.takerFeeBp;
  const feePreview = calcFeeSummary(
    Number.isFinite(liveMakerBp) ? liveMakerBp : config.makerFeeBp,
    Number.isFinite(liveTakerBp) ? liveTakerBp : config.takerFeeBp,
  );
  const configRevisionStale = Boolean(vm.configDraft && config.revision > vm.configDraft.revision);

  // readyAccountCount 仅统计 healthy/active_token（不含 capped）；全池满帽时账户仍已就绪，保持预演按钮可点以呈现明确 pool_all_capped 反馈，同时展示满帽提示条。
  const openAccountReady = pool
    ? pool.summary.enabledAccountCount > 0 && (pool.summary.readyAccountCount > 0 || pool.summary.cappedAccountCount > 0)
    : account.ready;
  const closeAccountReady = pool ? poolAccounts.length > 0 : account.ready;
  const repairAccountReady = pool ? poolAccounts.length > 0 : account.ready;

  const openDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || Boolean(activeJob) || !openAccountReady || metrics.pastCutoff
    || (pool ? pauseAllBlocked : position.status === 'attention');
  const closeDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || closeScopeStatus !== 'open' || Boolean(activeJob) || !closeAccountReady || !hasClosePosition;
  const rebalanceDisabled = busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked
    || !hasRebalanceOpenPosition || Boolean(activeJob) || !closeAccountReady;

  const activeJobHolderLabel = activeJob?.currentAccountLabel ?? pool?.token.holderLabel ?? null;
  const activeJobScopeText = activeJob?.scope === 'pool'
    ? `全池轮转${activeJob.participatingAccountCount ? `（${activeJob.participatingAccountCount} 户参与）` : ''}`
    : activeJob?.scope === 'account'
      ? `单号定向（${activeJob.targetAccountLabel ?? activeJob.targetAccountId ?? '—'}）`
      : null;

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

      {poolPausedByFault ? (
        <Callout tone="error">
          多账户池已触发故障暂停（共 {poolAttentionCount} 个待人工核对账户）：{pool?.token.pauseReason ?? '当前策略为「任一号异常暂停全池」，已冻结新开仓与续批；请核清故障账户后再恢复。'}
        </Callout>
      ) : poolAttentionCount > 0 ? (
        <Callout tone="warning">
          账户池存在 {poolAttentionCount} 个待人工核对（attention）账户（隔离策略：{pool?.faultPolicy === 'isolate_faulty' ? '隔离故障号，余号可续跑' : '暂停全池'}），请在下方「残腿与未决修复控制台」选择受影响账户逐一核清。
        </Callout>
      ) : position.status === 'attention' ? (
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

      {/* === 2. OKX 多账户甜点档池 / 一期回退账户面板 === */}
      <OkxKoruPoolPanel state={state} vm={vm} />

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
                  {activeJobHolderLabel ? (
                    <span className="exdiv-okx-token-badge">持令牌：{activeJobHolderLabel}</span>
                  ) : null}
                  {activeJobScopeText ? <span className="exdiv-tag">{activeJobScopeText}</span> : null}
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
              {pool && pauseAllBlocked ? <span className="muted">全池故障暂停中，请先核清待核账户</span> : null}
              {pool && !pauseAllBlocked && pool.summary.readyAccountCount === 0 && pool.summary.cappedAccountCount > 0 ? (
                <span className="muted">当前已启用账户均已达 40× 甜点硬帽</span>
              ) : null}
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
        <section ref={vm.closePanelRef} className="panel" data-testid="okx-close-panel">
          <div className="panel-heading">
            <h2><Scale size={15} aria-hidden="true" /> 当前归属持仓与只减平仓（reduceOnly）</h2>
            <span className={`exdiv-status-pill st-${closeScopeStatus === 'open' ? 'open' : closeScopeStatus === 'attention' ? 'attention' : 'closed'}`}>
              {closeScopeStatus === 'open' ? '持仓中' : closeScopeStatus === 'attention' ? '待人工核对' : '空仓'}
            </span>
          </div>
          <div className="exdiv-card-body">
            {pool && poolAccounts.length > 0 ? (
              <div className="exdiv-okx-scope-bar">
                {multiPool ? (
                  <label className="exdiv-field">
                    <span>平仓作用范围（全池串行 / 单号定向）</span>
                    <select
                      data-testid="okx-close-scope-select"
                      value={vm.closeTargetAccountId}
                      onChange={e => vm.setCloseTargetAccountId(e.target.value)}
                    >
                      <option value="">
                        全池串行退出（可平 EWY {poolCloseScope.ewyQty} 股 / KORU {poolCloseScope.koruQty} 张
                        {poolCloseScope.skippedAttentionCount > 0 ? ` · 跳过 ${poolCloseScope.skippedAttentionCount} 户待核` : ''}）
                      </option>
                      {poolAccounts.map(acc => (
                        <option key={acc.accountId} value={acc.accountId}>
                          单号 · {acc.label}（{acc.uidMasked ?? '—'} · EWY {acc.ewyQty} / KORU {acc.koruQty} · {POOL_ACCOUNT_STATUS_LABELS[acc.status]}）
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <span className="exdiv-mono-sub">
                    当前目标账户：<strong>{poolAccounts[0]!.label}</strong>（{poolAccounts[0]!.uidMasked ?? '—'}）
                  </span>
                )}
              </div>
            ) : null}

            <div className="exdiv-leg-pair">
              <div className="exdiv-leg-card">
                <div className="muted">
                  {closeTargetAccount
                    ? `单号 EWY 多头（${closeTargetAccount.label}）`
                    : closeScope.skippedAttentionCount > 0
                      ? '全池可平 EWY 多头（已排除待核）'
                      : '归属 EWY 多头持仓'}
                </div>
                <strong className="exdiv-mono-strong">{closeScopeEwyQty} 股</strong>
                <div className="exdiv-mono-sub">
                  均价：{closeScopeEwyAvgPx ?? '—'}
                  {!closeTargetAccount ? ` · 初始基准名义 $${position.initialEwyNotionalUsd.toFixed(0)}` : ''}
                </div>
              </div>
              <div className="exdiv-leg-card">
                <div className="muted">
                  {closeTargetAccount
                    ? `单号 KORU 空头（${closeTargetAccount.label}）`
                    : closeScope.skippedAttentionCount > 0
                      ? '全池可平 KORU 空头（已排除待核）'
                      : '归属 KORU 空头持仓'}
                </div>
                <strong className="exdiv-mono-strong">{closeScopeKoruQty} 张</strong>
                <div className="exdiv-mono-sub">均价：{closeScopeKoruAvgPx ?? '—'}</div>
              </div>
            </div>

            <div className="exdiv-summary-strip">
              <span>{closeTargetAccount ? '全池已实现盈亏' : '已实现盈亏'}：{formatUsd(pool?.summary.realizedPnlUsd ?? position.realizedPnlUsd)}</span>
              <span>{closeTargetAccount ? '全池累计手续费' : '累计手续费'}：${(pool?.summary.feesUsd ?? position.feesUsd).toFixed(2)}</span>
              <span>
                当前 3:1 指数偏离：{formatSignedPct(closeTargetAccount ? closeTargetAccount.driftPct : metrics.rebalanceAdvice.driftPct)}
                {!closeTargetAccount && metrics.rebalanceAdvice.deltaEwyUsd !== null
                  ? `（${formatUsd(metrics.rebalanceAdvice.deltaEwyUsd)} / ${metrics.rebalanceAdvice.deltaEwyShares ?? '0'} 股）`
                  : closeTargetAccount?.deltaEwyShares
                    ? `（差额 ${closeTargetAccount.deltaEwyShares} 股）`
                    : ''}
              </span>
            </div>

            {closeScopeStatus === 'attention' ? (
              <Callout tone="warning">
                当前作用范围内的持仓处于待人工核对（attention）状态，已禁用普通平仓；请先前往下方「残腿与未决修复控制台」完成原号核单、残腿修复或人工交接。
              </Callout>
            ) : !closeTargetAccount && closeScope.skippedAttentionCount > 0 ? (
              <Callout tone="warning">
                存在 {closeScope.skippedAttentionCount} 个待核（attention）账户，全池平仓将自动跳过，请逐号核单/修复。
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
              <span className="muted">只减平仓（L084）不受切价截止、账户停用与开仓配额限制</span>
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
                  <span>EWY 平仓股数（≤ {closeScopeEwyQty}）</span>
                  <input
                    inputMode="decimal"
                    value={vm.closeForm.ewyCloseQty}
                    placeholder={closeScopeEwyQty}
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
                accountMaxEwyMap={accountMaxEwyMap}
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
          {pool && poolAccounts.length > 0 ? (
            <div className="exdiv-okx-scope-bar">
              {multiPool ? (
                <label className="exdiv-field">
                  <span>调仓作用范围（全池串行先减后加防 SMP / 单号定向）</span>
                  <select
                    data-testid="okx-rebalance-scope-select"
                    value={vm.rebalanceTargetAccountId}
                    onChange={e => vm.setRebalanceTargetAccountId(e.target.value)}
                  >
                    <option value="">全池串行调仓（先减多并 L234 归零，再加多）</option>
                    {poolAccounts.map(acc => (
                      <option key={acc.accountId} value={acc.accountId}>
                        单号 · {acc.label}（{acc.uidMasked ?? '—'} · EWY {acc.ewyQty} 股 · 偏离 {formatSignedPct(acc.driftPct)}）
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="exdiv-mono-sub">
                  调仓账户：<strong>{poolAccounts[0]!.label}</strong>（{poolAccounts[0]!.uidMasked ?? '—'}）
                </span>
              )}
              {rebalanceTargetAccount ? (
                <span className="exdiv-mono-sub">
                  该号偏离：{formatSignedPct(rebalanceTargetAccount.driftPct)}
                  {rebalanceTargetAccount.deltaEwyShares ? ` · 差额 ${rebalanceTargetAccount.deltaEwyShares} 股` : ''}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="exdiv-koru-grid exdiv-okx-kpi-grid" data-testid="okx-rebalance-kpis">
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">
                {rebalanceTargetAccount
                  ? `单号指数偏离方向（${rebalanceTargetAccount.label} · 3×Q_KORU×P_idx − Q_EWY×P_idx）`
                  : '当前指数偏离方向（3×Q_KORU×P_idx − Q_EWY×P_idx）'}
              </div>
              <div className={`exdiv-koru-val ${activeRebalanceAdvice.action === 'add_long_ewy' || activeRebalanceAdvice.action === 'reduce_long_ewy' ? 'warn' : activeRebalanceAdvice.action === 'hold' ? 'ok' : ''}`}>
                {REBALANCE_ACTION_LABELS[activeRebalanceAdvice.action]}
              </div>
              <div className="exdiv-koru-sub">{activeRebalanceAdvice.reason}</div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">
                {rebalanceTargetAccount
                  ? `单号目标 vs 当前 EWY 指数名义（${rebalanceTargetAccount.label}）`
                  : '目标 vs 当前 EWY 指数名义'}
              </div>
              <div className="exdiv-koru-val">
                {activeRebalanceAdvice.targetEwyIndexNotionalUsd !== null
                  ? `$${activeRebalanceAdvice.targetEwyIndexNotionalUsd.toFixed(0)}`
                  : '—'}
                {' / '}
                {activeRebalanceAdvice.currentEwyIndexNotionalUsd !== null
                  ? `$${activeRebalanceAdvice.currentEwyIndexNotionalUsd.toFixed(0)}`
                  : '—'}
              </div>
              <div className="exdiv-koru-sub">
                {rebalanceTargetAccount ? `单号偏离比例：` : '偏离比例：'}{formatSignedPct(activeRebalanceAdvice.driftPct)}
              </div>
            </div>
            <div className="exdiv-koru-card">
              <div className="exdiv-koru-label">
                {rebalanceTargetAccount
                  ? `单号建议调整金额与股数（${rebalanceTargetAccount.label}）`
                  : '建议调整金额与股数'}
              </div>
              <div className="exdiv-koru-val">
                {formatUsd(activeRebalanceAdvice.deltaEwyUsd)}
              </div>
              <div className="exdiv-koru-sub">
                股数：{activeRebalanceAdvice.deltaEwyShares ?? '—'} 股（仅操作{rebalanceTargetAccount ? ` ${rebalanceTargetAccount.label} ` : ' '}EWY，不动 KORU 空单）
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
              confirmCrossTier={vm.rebalanceConfirmCrossTier}
              onConfirmCrossTierChange={vm.setRebalanceConfirmCrossTier}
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
        ref={vm.repairPanelRef}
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
            {repairHighlighted ? (
              <span className="exdiv-pill danger">
                {poolAttentionCount > 0 ? `需要核查修复（${poolAttentionCount} 户待核）` : '需要核查修复'}
              </span>
            ) : (
              <span className="exdiv-pill ok">无未决异常</span>
            )}
          </div>
        </div>
        <div className="exdiv-card-body">
          {pool && poolAccounts.length > 0 ? (
            <div className="exdiv-okx-scope-bar">
              {multiPool ? (
                <label className="exdiv-field">
                  <span>目标修复 / 交接账户（按真实 UID 独立核单，严禁跨号混账）</span>
                  <select
                    data-testid="okx-repair-scope-select"
                    value={vm.repairTargetAccountId}
                    onChange={e => vm.setRepairTargetAccountId(e.target.value)}
                  >
                    {poolAccounts.map(acc => {
                      const attn = acc.status === 'attention' || acc.positionStatus === 'attention' || acc.hasUncertainOrder;
                      return (
                        <option key={acc.accountId} value={acc.accountId}>
                          {attn ? '[待核] ' : ''}{acc.label}（{acc.uidMasked ?? '—'} · EWY {acc.ewyQty} / KORU {acc.koruQty} · {POOL_ACCOUNT_STATUS_LABELS[acc.status]}）
                        </option>
                      );
                    })}
                  </select>
                </label>
              ) : (
                <span className="exdiv-mono-sub">
                  修复目标账户：<strong>{poolAccounts[0]!.label}</strong>（{poolAccounts[0]!.uidMasked ?? '—'}）
                </span>
              )}
              {repairTargetAccount?.attentionReason ? (
                <div className="exdiv-attention-note">待核原因：{repairTargetAccount.attentionReason}</div>
              ) : null}
            </div>
          ) : null}

          <p className="muted">
            遇到超时/未知（uncertain）或首腿成交但对冲未齐时，先点「原号核单」核清 OKX 远端持仓与挂单，再选择「限价补齐」「只减清理」或 L233 双读人工交接，严禁盲目重发。
          </p>

          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button secondary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !repairAccountReady}
              onClick={() => void vm.onReconcile()}
            >
              原号核单（Reconcile）
            </button>
            <button
              type="button"
              className="button primary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked || Boolean(activeJob) || !repairAccountReady}
              onClick={() => void vm.onPreviewRepair('hedge_fill')}
            >
              预演限价补齐（hedge_fill）
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || pollBlocked || Boolean(state.degradedReason) || state.ledgerBlocked || Boolean(activeJob) || !repairAccountReady}
              onClick={() => void vm.onPreviewRepair('reduce_residual')}
            >
              预演只减清理（reduce_residual）
            </button>
          </div>

          {vm.reconcileResult ? (
            <div className="exdiv-summary-strip" data-testid="okx-reconcile-result">
              {vm.reconcileResult.accountLabel || vm.reconcileResult.uidMasked ? (
                <span>
                  核单账户：{vm.reconcileResult.accountLabel ?? vm.reconcileResult.accountId ?? '—'}
                  {vm.reconcileResult.uidMasked ? `（${vm.reconcileResult.uidMasked}）` : ''}
                </span>
              ) : null}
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
                disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !repairAccountReady || !vm.handoffConfirmed}
                onClick={() => void vm.onHandoff('flat_confirm')}
              >
                空仓交接（flat_confirm）
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy || pollBlocked || Boolean(state.degradedReason) || Boolean(activeJob) || !repairAccountReady || !vm.handoffConfirmed}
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
          <h2><AlertTriangle size={15} aria-hidden="true" /> 最近任务与订单审计明细（{filteredJobs.length} 笔任务 / {filteredOrders.length} 笔委托）</h2>
        </div>

        {pool && poolAccounts.length > 0 ? (
          <div className="exdiv-okx-account-chips" role="group" aria-label="按账户筛选任务与审计记录">
            <span className="muted">按账户筛选：</span>
            <button
              type="button"
              data-testid="okx-audit-filter-all"
              className={`exdiv-chip${vm.auditFilterAccountId === '' ? ' active' : ''}`}
              onClick={() => vm.setAuditFilterAccountId('')}
            >
              全部账户
            </button>
            {poolAccounts.map(acc => (
              <button
                key={acc.accountId}
                type="button"
                data-testid={`okx-audit-filter-${acc.accountId}`}
                className={`exdiv-chip${vm.auditFilterAccountId === acc.accountId ? ' active' : ''}`}
                onClick={() => vm.setAuditFilterAccountId(acc.accountId)}
              >
                {acc.label}
              </button>
            ))}
          </div>
        ) : null}

        <div className="exdiv-table-wrap">
          {filteredJobs.length === 0 ? (
            <TableEmpty>暂无匹配的 OKX 原生 1:3 执行任务记录。</TableEmpty>
          ) : (
            <table className="data exdiv-table exdiv-okx-jobs-summary">
              <thead>
                <tr>
                  <th>任务编号 / 动作</th>
                  <th>归属账户</th>
                  <th>状态</th>
                  <th>批次与成交进度</th>
                  <th>说明与异常</th>
                </tr>
              </thead>
              <tbody>
                {filteredJobs.map(job => (
                  <tr key={job.id}>
                    <td className="exdiv-mono-cell">
                      <strong>{job.id}</strong>
                      <div className="muted">{JOB_ACTION_LABELS[job.action]} · {fmtUtcTime(job.createdAt)}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      {job.scope === 'pool' ? (
                        <>
                          <div>全池轮转（{job.participatingAccountCount ?? '—'} 户）</div>
                          {job.currentAccountLabel ? <div className="muted">当前 {job.currentAccountLabel}</div> : null}
                        </>
                      ) : (
                        <>
                          <div>{job.targetAccountLabel ?? job.currentAccountLabel ?? '单账户'}</div>
                          <div className="muted">{job.bindingUid || '—'}</div>
                        </>
                      )}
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

        {filteredOrders.length > 0 ? (
          <div className="exdiv-table-wrap exdiv-okx-orders-wrap">
            <table className="data exdiv-table exdiv-okx-audit-table">
              <thead>
                <tr>
                  <th>clOrdId</th>
                  <th>归属账户</th>
                  <th>角色</th>
                  <th>合约与方向</th>
                  <th>类型</th>
                  <th>请求价 / 量</th>
                  <th>已成交 / 均价</th>
                  <th>状态与错误原因</th>
                </tr>
              </thead>
              <tbody>
                {filteredOrders.map(({ job, order }) => (
                  <tr key={order.clOrdId}>
                    <td className="exdiv-mono-cell">
                      <div>{order.clOrdId}</div>
                      {order.remoteOrdId ? <div className="muted">ordId {order.remoteOrdId}</div> : null}
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{order.accountLabel ?? job.targetAccountLabel ?? job.currentAccountLabel ?? '—'}</div>
                      <div className="muted">{order.uidMasked ?? job.bindingUid ?? '—'}</div>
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
