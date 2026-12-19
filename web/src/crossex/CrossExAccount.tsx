import { useId, useMemo, useState, type ReactNode } from 'react';
import { analyzeCrossExHistory, type FeeSummary } from '../../../src/crossex/history.ts';
import type { BalanceStrategy, Job, LegacyVenue, Order, State, Venue } from '../../../src/crossex/types.ts';
import { isJobFok, isMakerMode, isMakerTif, isMarketOrder, isRebalanceOrderText, MAKER_MODES, usesMarketHedge } from '../../../src/crossex/types.ts';
import {
  accountDetailFor, accountLevFor, accountPosFor, formatLegShort, formatPairLabel, isLegacyExecution,
  isLegacyKoruPair, isLegacyVenue, legacyKoruSymbol, ownedSymbolMap, parseSymbolInfo, resolveMakerLeg,
  resolvePair, resolveRoleSpecs,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import {
  allUnsettledConflicted, availableToClose, availableToCloseForPair, balanceBarrier, canArchiveMissing, canHandoffConflict, canSettleLeverage,
  checkRemainingMargin, computeRemainingMargin, conflictResolveBarrier, costTone, costUnavailableText, credentialsInputError,
  formatDecimal, formatFee, formatFeeSummary, historyModeLabel, inferGateAvgPrice, legFundingInfo, leverageBarrier,
  leverageDraft, modeLabel, num, positionMetrics, positionRiskThermometer, residualSummary, resumeHedgeScope,
  resumeScope, spreadTone, summarizeLegFunding, summary, toClose, VENUE,
  type ConflictSlot, type ResidualSummary, type RiskLevel, type RiskThermometerView, type RiskTrack,
} from './crossex-form.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { clock, stamp } from '../labels.ts';
import { CrossExAllTrades } from './CrossExAllTrades.tsx';
import { Metric } from './CrossExMarket.tsx';
import { CrossExRebalanceCard } from './CrossExRebalanceCard.tsx';
import type { CrossExVM } from './use-crossex.ts';

const VENUES: LegacyVenue[] = ['GATE', 'BINANCE', 'OKX'];
const STATUS = { running: '执行中', paused: '已暂停', review: '待核对', completed: '已完成', stopped: '已停止' };
const side = { BUY: '买', SELL: '卖' };
const hasOwned = (state: State) => Object.values(ownedSymbolMap(state.owned, state.ownedBySymbol)).some(q => !new Decimal(q).isZero());

function MakerProgress({ job, state }: { job: Job; state: State }) {
  const { pending, ioc, status, makerFilled } = job;
  if (!isMakerMode(job.plan.mode) || (!pending && !ioc)) return null;
  const conflict = state.pendingConflict || state.iocConflict;
  const isLegacy = isLegacyExecution(job.plan);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const pair = resolvePair(job.plan);
  const net = isLegacy ? new Decimal(state.owned.GATE).plus(state.owned[job.plan.short]) : null;
  return <Callout tone={conflict || status === 'review' ? 'error' : 'warning'}>
    {pending && <>
      <p>{pending.symbol ? pending.symbol : VENUE[pending.venue]} {MAKER_MODES[job.plan.mode].label} {side[pending.side]} {pending.qty} 股，挂单价 {pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
      <p>{state.pendingConflict ? '挂单回报冲突，实际成交量待核' : state.pendingPositive && state.pendingFill === '0'
        ? '挂单有成交迹象，数量待核' : '挂单已知成交下限 ' + state.pendingFill + ' 股'}{isLegacy ? `，本单已入账 ${makerFilled ?? '—'} 股` : ''}。</p>
    </>}
    {ioc && <>
      <p>{isMarketOrder(ioc)
        ? `${VENUE[ioc.venue]} 市价 ${side[ioc.side]} ${ioc.qty} 股，市价单（无保护限价），原号 ${ioc.text}，订单号 ${state.iocId ?? '待核实'}。`
        : `${VENUE[ioc.venue]} IOC ${side[ioc.side]} ${ioc.qty} 股，保护价 ${ioc.price}，原号 ${ioc.text}，订单号 ${state.iocId ?? '待核实'}。`}</p>
      <p>{state.iocConflict ? '对冲回报冲突，实际成交量待核' : state.iocPositive && state.iocFill === '0'
        ? '对冲有成交迹象，数量待核' : '对冲已知成交下限 ' + (state.iocFill ?? '—') + ' 股'}，终态待核。</p>
    </>}
    <p>{net !== null
      ? `已入账净敞口 ${formatDecimal(net.toFixed(), 8, { signed: true })} 股`
      : `已入账 ${formatLegShort(pair.legA)} ${ownedMap[pair.legA.symbol] ?? '0'} / ${formatLegShort(pair.legB)} ${ownedMap[pair.legB.symbol] ?? '0'} 股`}，实际敞口待核。{conflict
      ? '系统不会自动解除冲突或撤单；请先在 CrossEx 核实原委托终态、撤清余单并对照实仓，再使用下方「核实并结清冲突委托」或外部全平满 120 秒后交接。'
      : status === 'review'
        ? '请在 CrossEx 按原号核查挂单、末笔成交和持仓，若仍有余单请撤销，再核对订单与持仓。'
        : '撤单期间仍可能成交，请勿重复发送。'}</p>
  </Callout>;
}

export function Progress({ vm, job, state }: { vm: CrossExVM; job: Job; state: State }) {
  const { plan, status, pending } = job;
  const pair = resolvePair(plan);
  const isLegacyPair = isLegacyKoruPair(pair);
  const isLegacy = isLegacyExecution(plan);
  const makerLeg = resolveMakerLeg(plan);
  const { makerSpec } = resolveRoleSpecs(pair, makerLeg);
  const maker = isMakerMode(plan.mode), unsettled = !!pending || !!job.ioc;
  const locked = vm.unavailable || vm.busy;
  const review = status === 'review';
  const waitingHedge = status === 'running' && Boolean(job.pendingHedge) && !unsettled;
  const computedRemaining = useMemo(() => computeRemainingMargin(state), [state]);
  const remaining = vm.unavailable ? null : checkRemainingMargin(computedRemaining, state, vm.now);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const residual = isLegacyPair ? new Decimal(state.owned.GATE).plus(state.owned[plan.short]) : new Decimal(0);
  const ownedRes = isLegacyPair ? residualSummary(state.owned, plan.short) : { kind: 'matched' as const, pairedQty: '0', shortVenue: null };
  const canResume = status === 'paused' ? resumeScope(state, vm.now) : null;
  const canResumeHedge = isLegacy && (status === 'paused' || review) && !unsettled && !residual.isZero()
    ? resumeHedgeScope(state, vm.now) : null;
  const showResumeHedge = Boolean(
    isLegacy && (status === 'paused' || review) && !unsettled && !job.stopRequested &&
    ownedRes.kind === 'residual' && ownedRes.shortVenue === plan.short &&
    ownedRes.residualSide === (plan.action === 'open' ? 'long' : 'short') && inferGateAvgPrice(job),
  );
  const canClose = !vm.busyJob && availableToCloseForPair(state, pair);
  const allConflicted = allUnsettledConflicted(state);
  const conflictSlots: ConflictSlot[] = isLegacy && review
    ? ([
      ...(pending && state.pendingConflict ? (['pending'] as const) : []),
      ...(job.ioc && state.iocConflict ? (['ioc'] as const) : []),
    ])
    : [];
  const fokArchiveVisible = review && !!pending && !job.ioc &&
    isJobFok(plan.mode, pending) &&
    !state.pendingPositive && !state.pendingConflict && state.absentAfter != null;
  function fillClose() {
    vm.edit({
      action: 'close', unit: 'quantity', qty: availableToCloseForPair(state, pair),
      ...(isLegacyPair ? { pair: undefined, short: plan.short } : { pair, short: plan.short }),
      mode: plan.mode ?? 'fok',
      makerLeg,
      timed: plan.qty !== plan.slice,
      slice: plan.slice,
      intervalSec: String(plan.intervalSec),
      spreadBps: '0',
      slippageBps: plan.slippageBps,
    });
    document.querySelector('.cx-ticket')?.scrollIntoView({ block: 'start' });
  }
  function jumpBalance() {
    document.querySelector('.cx-balance')?.scrollIntoView({ block: 'center' });
  }
  return <section className="panel cx-progress">
    <div className="panel-heading">
      <h2>{plan.action === 'open' ? '开仓' : '只减平仓'} · {isLegacyPair ? `Gate / ${VENUE[plan.short]}` : formatPairLabel(pair)} · {modeLabel(plan.mode, plan.short, undefined, plan.makerLeg, pair)} <span className={review ? 'err' : 'cx-warn'}>{waitingHedge ? '待补对冲' : STATUS[status]}</span></h2>
      <div className="toolbar">
        {status === 'running' && <button className="button secondary" disabled={vm.stopBusy} onClick={() => void vm.control('pause')}>暂停</button>}
        {status === 'paused' && !showResumeHedge && <button className="button primary" disabled={locked || !canResume} onClick={() => void vm.control('resume')}>继续执行</button>}
        {showResumeHedge && <button className="button primary" disabled={locked || !canResumeHedge} onClick={() => void vm.control('resume-hedge')}>继续等价差补对冲</button>}
        {(status === 'running' || status === 'paused') && <button className="button danger" disabled={vm.stopBusy} onClick={() => void vm.control('stop')}>停止任务</button>}
        {isLegacyPair && status !== 'running' && !unsettled && !residual.isZero() && <button className="button secondary" disabled={locked} onClick={jumpBalance}>去一键平衡</button>}
        {(review && !allConflicted || (!vm.busyJob && hasOwned(state))) && <button className="button secondary" disabled={locked} onClick={() => void vm.control('reconcile')}>核对订单与持仓</button>}
        {status !== 'running' && !unsettled && hasOwned(state) && <button className="button danger" disabled={locked} onClick={() => void vm.control('handoff')}>已在外部全平</button>}
        {canClose && <button className="button primary" disabled={locked} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <div className="panel-body">
      <div className="cx-line"><b>已配对 {job.done} / {plan.qty} 股{plan.action === 'open' && job.startOwned && !new Decimal(job.startOwned).isZero() ? '（起仓 ' + job.startOwned + ' 股）' : ''} · {maker ? `${formatLegShort(makerSpec)} 已结成交单 ${job.batches} 笔` : job.batches + ' 批'}</b>
        <span>每批最多 {plan.slice} 股 · 间隔 {plan.intervalSec} 秒{pair.ratioMode === 'qty' ? ` · 最低价差 ${plan.spreadBps} bp` : ''} · {usesMarketHedge(plan) ? '挂单前滑点 ' : '滑点 '}{plan.slippageBps} bp</span>
        {status === 'running' && <span>{!unsettled && job.nextAt ? '下次检查 ' + stamp(job.nextAt) + ' · ' : ''}有效至 {stamp(job.validUntil)}</span>}
      </div>
      <progress aria-label="双腿成交进度" value={Number(job.done)} max={Number(plan.qty)} />
      {remaining && <p>本任务剩余 {remaining.qty} 股，含缓冲所需保证金 {num(remaining.margin, 2)} USDT。</p>}
      <p className={review ? 'err' : ''} role="status">{job.message}</p>
      {waitingHedge && job.pendingHedge && <Callout tone="warning">
        <p>正在自动等待价差补对冲。本轮目标 {job.pendingHedge.gateFilled} 股（Gate 均价 {job.pendingHedge.gateAvgPrice} USDT），本轮已补 {job.pendingHedge.hedgedQty} 股，当前待补 {residual.abs().toFixed()} 股。未配平前不会开启下一批。</p>
        <p>已尝试 {job.pendingHedge.attempts} 次{job.pendingHedge.lastReason ? ' · ' + job.pendingHedge.lastReason : ''}。可随时暂停，并在下方「当前持仓情况」使用双腿一键平衡。</p>
      </Callout>}
      {status === 'paused' && !canResume && !canResumeHedge && <Callout tone="warning">请核对最新账户、委托和持仓。未核实前不能继续执行。</Callout>}
      {status === 'paused' && canResumeHedge && <Callout tone="warning">已暂停自动补对冲，当前仍有未对冲残腿 {canResumeHedge.residualQty} 股。可点击「继续等价差补对冲」，或在下方「当前持仓情况」使用一键平衡。</Callout>}
      {review && !unsettled && !isLegacyPair && <Callout tone="error">本任务处于待核对状态（无未决委托），请核对两腿持仓是否符合目标比例；可点击「核对订单与持仓」，或在 CrossEx 人工平仓全部归属合约后选择「已在外部全平」。</Callout>}
      {review && !unsettled && !residual.isZero() && <Callout tone="error">本模块有{residual.gt(0) ? '多' : '空'}头残腿 {residual.abs().toFixed()} 股。{showResumeHedge ? '可点击「继续等价差补对冲」等待价差恢复，或' : '可'}在下方「当前持仓情况」使用「双腿一键平衡」立即拉平；如已在 CrossEx 人工全平{isLegacyPair ? '三腿' : '全部归属合约'}，确认后选择「已在外部全平」。</Callout>}
      {maker && (isMakerTif(pending?.tif) || !!job.ioc) ? <MakerProgress job={job} state={state} /> : pending && <Callout tone={state.pendingConflict ? 'error' : 'warning'}>
        <p>待查 {VENUE[pending.venue]} {side[pending.side]} {pending.qty} 股，{isMarketOrder(pending) ? '市价单（无保护限价）' : '限价 ' + pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
        <p>{state.pendingConflict ? '委托或成交回报冲突，无法确认成交数量，不能结清，请到 CrossEx 核实'
          : state.pendingPositive && state.pendingFill === '0' ? '有成交迹象，数量待核'
            : '已知成交下限 ' + state.pendingFill + ' 股'}。此委托未计入本模块已确认持仓。净敞口待核，核对前请勿重复发送。</p>
      </Callout>}
      {conflictSlots.length > 0 && <div className="cx-line">
        {conflictSlots.map(slot => {
          const barrier = conflictResolveBarrier(state, vm.now, slot);
          const label = conflictSlots.length === 1
            ? '核实并结清冲突委托'
            : slot === 'pending' ? `核实并结清 ${VENUE[pending!.venue]} 挂单冲突` : `核实并结清 ${VENUE[job.ioc!.venue]} 对冲冲突`;
          return <span key={slot} className="toolbar">
            <button className="button danger" disabled={locked || Boolean(barrier)}
              onClick={() => void vm.resolveConflict(slot)}>{label}</button>
            {barrier && <small className="cx-warn" role="status">{barrier}</small>}
          </span>;
        })}
      </div>}
      {allConflicted && state.conflictHandoffAfter != null && <div className="cx-line">
        <span>{stamp(state.conflictHandoffAfter)} 起，若原单无法按终态结清且{isLegacyPair ? '三腿' : '全部归属合约'}已外部全平至 0 股无挂单，可执行冲突交接。</span>
        <button className="button danger" disabled={locked || !canHandoffConflict(state, vm.now)}
          onClick={() => void vm.handoffConflict()}>冲突已在外部全平交接</button>
      </div>}
      {fokArchiveVisible && <div className="cx-line">
        <span>{stamp(state.absentAfter!)} 起可尝试归档。须在委托发出 24 小时内核实从未创建、三腿全空且无挂单。</span>
        <button className="button danger" disabled={locked || !canArchiveMissing(state, vm.now)}
          onClick={() => void vm.control('archive-missing')}>归档查无委托</button>
      </div>}
      <div className="cx-line">{isLegacyPair
        ? VENUES.map(v => <span key={v}>{VENUE[v]} 本模块 <b>{state.owned[v]}</b> / 实仓 <b>{state.account?.positions[v] ?? '—'}</b> 股</span>)
        : [pair.legA, pair.legB].map(leg => <span key={leg.symbol}>{formatLegShort(leg)} 本模块 <b>{ownedMap[leg.symbol] ?? '0'}</b> / 实仓 <b>{state.account ? accountPosFor(state.account, leg.symbol) : '—'}</b> 股</span>)}</div>
      <details><summary>任务 {job.id} · 更新于 {stamp(job.updatedAt)}</summary>
        <p className="cx-pre">{summary(plan)}</p>
        <OrderRows rows={job.lastOrders} />
      </details>
    </div>
  </section>;
}

function BalanceBox({ vm, state, residual }: { vm: CrossExVM; state: State; residual: ResidualSummary }) {
  const [strategy, setStrategy] = useState<BalanceStrategy>('reduce');
  const [slippageBps, setSlippageBps] = useState('10');
  const barrier = balanceBarrier(state, vm.now, strategy, vm.draft.short);
  const bp = vm.balancePreview;
  const bpRemaining = bp ? Math.min(30, Math.ceil((bp.expiresAt - vm.now) / 1000)) : 0;
  return <div className="cx-balance">
    <div className="cx-line">
      <b>双腿一键平衡</b>
      <span>
        {residual.kind === 'residual'
          ? (residual.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[residual.shortVenue] + ' 空头多余 ') + residual.residualQty + ' 股 · 支持立即单腿 FOK 拉平'
          : '检测到实仓存在残腿，请先核对订单与持仓'}
      </span>
    </div>
    <div className="cx-seg" role="group" aria-label="平衡方式">
      <button type="button" aria-pressed={strategy === 'reduce'} disabled={vm.busy}
        onClick={() => { setStrategy('reduce'); vm.clearBalancePreview(); }}>只减平掉多余腿（推荐）</button>
      <button type="button" aria-pressed={strategy === 'hedge'} disabled={vm.busy}
        onClick={() => { setStrategy('hedge'); vm.clearBalancePreview(); }}>补齐缺失腿（新开仓）</button>
    </div>
    <div className="cx-balance-form">
      <label>平衡滑点上限<span className="cx-control">
        <input maxLength={12} inputMode="decimal" disabled={vm.busy} value={slippageBps}
          onChange={e => { setSlippageBps(e.target.value); vm.clearBalancePreview(); }} />
        <span>bp</span>
      </span></label>
      <button type="button" className="button primary" disabled={vm.busy || vm.unavailable || !!barrier}
        onClick={() => void vm.getBalancePreview(strategy, slippageBps)}>预览一键平衡</button>
    </div>
    {barrier && <small className="cx-warn" role="status">{barrier}</small>}
    {bp && <div className="cx-preview">
      <b>一键平衡预览 · {bpRemaining > 0 ? '剩余 ' + bpRemaining + ' 秒' : '已失效，请重新预览'}</b>
      <p>{bp.strategy === 'reduce' ? '只减平掉多余腿' : '补齐缺失腿'}：{VENUE[bp.venue]} {side[bp.side]} {bp.qty} 股（{bp.reduceOnly ? '只减' : '开仓'} · 限价 FOK）</p>
      <p>保护限价 {bp.limitPrice} USDT · 盘口最差价 {bp.worstPrice} USDT · 预估名义 {num(bp.estimatedNotional, 2)} USDT（滑点上限 {bp.slippageBps} bp）</p>
      {bp.requiredMargin && bp.requiredMargin !== '0' && <p>预计所需保证金 {num(bp.requiredMargin, 2)} USDT（可用 {num(bp.account.available, 2)} USDT）</p>}
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={vm.busy} onClick={vm.clearBalancePreview}>返回修改</button>
        <button type="button" className="button danger" disabled={vm.busy || vm.unavailable || !!barrier || bpRemaining <= 0}
          onClick={() => void vm.executeBalance()}>确认一键平衡</button>
      </div>
    </div>}
  </div>;
}

const OVERALL_RISK_LABEL: Record<RiskLevel, string> = {
  normal: '整体安全',
  warn: '风险注意',
  danger: '风险高危',
  unknown: '待核实',
};

function RiskMeterTrack({
  kind,
  title,
  hint,
  track,
}: {
  kind: 'mmr' | 'imr';
  title: string;
  hint: string;
  track: RiskTrack;
}) {
  const uid = useId().replace(/:/g, '');
  const gradId = `cx-thermo-${kind}-${uid}`;
  const warnX = track.warnAt * 4;
  const dangerX = track.dangerAt * 4;
  const fillWidth = track.pct === null || track.pct <= 0
    ? 0
    : Math.min(400, Math.max(4, track.pct * 4));
  const cursorX = Math.min(397, Math.max(0, fillWidth - 2));
  const pctText = track.pct !== null ? track.pct.toFixed(2) + '%' : '—';
  const ariaValueText = track.pct !== null
    ? `${pctText}，${track.label}${track.exceeded ? '（已超过 100%）' : ''}`
    : '待核实';
  return <div className={`cx-thermo-item cx-thermo-${track.level}`}>
    <div className="cx-thermo-head">
      <div className="cx-thermo-title">
        <span>{title}</span>
        <small>{hint}</small>
      </div>
      <div className="cx-thermo-reading">
        <strong className={`cx-thermo-pct cx-thermo-text-${track.level}`}>{pctText}</strong>
        <span className={`cx-thermo-pill cx-thermo-pill-${track.level}`}>{track.label}</span>
      </div>
    </div>
    <div
      className="cx-thermo-track"
      role="meter"
      aria-label={title}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={track.pct !== null ? Math.min(100, track.pct) : undefined}
      aria-valuetext={ariaValueText}
    >
      <svg className="cx-thermo-svg" viewBox="0 0 400 12" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="400" y2="0">
            {kind === 'mmr' ? <>
              <stop offset="0%" className="cx-thermo-stop-low" />
              <stop offset="45%" className="cx-thermo-stop-low" />
              <stop offset="62%" className="cx-thermo-stop-mid" />
              <stop offset="82%" className="cx-thermo-stop-high" />
              <stop offset="100%" className="cx-thermo-stop-high" />
            </> : <>
              <stop offset="0%" className="cx-thermo-stop-low" />
              <stop offset="60%" className="cx-thermo-stop-low" />
              <stop offset="77%" className="cx-thermo-stop-mid" />
              <stop offset="92%" className="cx-thermo-stop-high" />
              <stop offset="100%" className="cx-thermo-stop-high" />
            </>}
          </linearGradient>
        </defs>
        <rect x={0} y={0} width={400} height={12} rx={3} className="cx-thermo-bg" />
        <rect x={warnX} y={0} width={dangerX - warnX} height={12} className="cx-thermo-zone-warn" />
        <rect x={dangerX} y={0} width={400 - dangerX} height={12} className="cx-thermo-zone-danger" />
        {fillWidth > 0 && <rect x={0} y={0} width={fillWidth} height={12} rx={3} fill={`url(#${gradId})`} />}
        {fillWidth > 0 && <rect x={cursorX} y={0} width={3} height={12} rx={1} className={`cx-thermo-cursor cx-thermo-cursor-${track.level}`} />}
        <line x1={warnX} y1={0} x2={warnX} y2={12} className="cx-thermo-tick" />
        <line x1={dangerX} y1={0} x2={dangerX} y2={12} className="cx-thermo-tick" />
        <line x1={399.5} y1={0} x2={399.5} y2={12} className="cx-thermo-tick-max" />
      </svg>
    </div>
    <div className="cx-thermo-ticks" aria-hidden="true">
      <span className="cx-tick-0">0%</span>
      {kind === 'mmr' ? <>
        <span className="cx-tick-55">55%</span>
        <span className="cx-tick-75">75%</span>
      </> : <>
        <span className="cx-tick-70">70%</span>
        <span className="cx-tick-85">85%</span>
      </>}
      <span className="cx-tick-100">100%</span>
    </div>
    {track.exceeded && <small className="cx-thermo-over">已超过 100%（按实际与倒数口径保守取大）</small>}
  </div>;
}

function RiskThermometer({
  thermo,
  imrText,
  mmrText,
  fundingSummary,
}: {
  thermo: RiskThermometerView;
  imrText: string;
  mmrText: string;
  fundingSummary: ReturnType<typeof summarizeLegFunding>;
}) {
  const { summary: fs, note } = fundingSummary;
  return <div className="cx-risk-thermo">
    <div className="cx-thermo-bar-head">
      <div className="cx-thermo-bar-title">
        <b>统一账户风险温度计</b>
        <span className={`cx-thermo-pill cx-thermo-pill-${thermo.overall}`}>{OVERALL_RISK_LABEL[thermo.overall]}</span>
      </div>
      <small className="muted">越接近 100% 风险越高（与上方原生倒数 IMR/MMR 互为倒数）</small>
    </div>
    <div className="cx-thermo-grid">
      <RiskMeterTrack
        kind="mmr"
        title="维持保证金率 · 强平风险"
        hint={'MM / 净值 · 原生 MMR ' + mmrText}
        track={thermo.mmr}
      />
      <RiskMeterTrack
        kind="imr"
        title="初始保证金占用率 · 满仓风险"
        hint={'IM / 净值 · 原生 IMR ' + imrText}
        track={thermo.imr}
      />
    </div>
    {thermo.openBlocked && <div className="cx-thermo-blocked" role="status">
      禁开仓保护：{thermo.openBlocked}{thermo.openBlocked.includes('保证金率') ? '（此处指 Gate 原生倒数口径）' : ''}
    </div>}
    <div className="cx-funding-strip">
      {fs.kind === 'same-window' && fs.netFee !== null ? <span className="cx-funding-net">
        同窗单期净预估 <b className={fs.tone && 'cx-' + fs.tone}>{formatDecimal(fs.netFee, 4, { signed: true })} USDT</b>
      </span> : <b>资费口径</b>}
      <small className="muted">{note}</small>
    </div>
  </div>;
}

export function Positions({ vm, state }: { vm: CrossExVM; state: State }) {
  const { account } = state;
  const metrics = useMemo(() => positionMetrics(state, vm.draft.short), [state, vm.draft.short]);
  const thermo = useMemo(() => account ? positionRiskThermometer(account) : null, [account]);
  const { residual, accountResidual, hasMismatch, totalUnrealizedPnl, pnlPartial, totalNotional, notionalPartial, imrText, mmrText } = metrics;
  const legFundings = account
    ? VENUES.map(v => {
      const detail = account.positionDetails?.[v];
      const quote = v === 'GATE' ? state.market.gate : v === state.market.short.venue ? state.market.short : null;
      return legFundingInfo(v, account.positions[v], detail?.markPrice, quote, vm.now);
    })
    : [];
  const fundingSummary = account
    ? summarizeLegFunding(legFundings, account.positions, hasMismatch)
    : null;
  const pair = vm.activePair;
  const ownedMap = useMemo(() => ownedSymbolMap(state.owned, state.ownedBySymbol), [state.owned, state.ownedBySymbol]);
  const extraSymbols = useMemo(() => {
    const legacy = new Set(VENUES.map(legacyKoruSymbol));
    const all = new Set<string>([
      ...Object.entries(ownedMap).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
      ...Object.entries(account?.positionsBySymbol ?? {}).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
    ]);
    if (!isLegacyKoruPair(pair)) {
      all.add(pair.legA.symbol);
      all.add(pair.legB.symbol);
    }
    return [...all].filter(s => !legacy.has(s)).sort();
  }, [ownedMap, account?.positionsBySymbol, pair]);
  const showBalance = isLegacyKoruPair(pair) && (residual.kind === 'residual' || accountResidual?.kind === 'residual');
  const pairedShort = !hasMismatch && residual.kind === 'matched' ? residual.shortVenue : null;
  const canFillClose = !state.job && !vm.busyJob && (
    pairedShort !== null ? Boolean(availableToClose(state, pairedShort)) : Boolean(availableToCloseForPair(state, pair))
  );
  function fillClose() {
    if (pairedShort) {
      vm.edit({ ...toClose(state, pairedShort), short: pairedShort });
    } else {
      vm.edit({ action: 'close', unit: 'quantity', qty: availableToCloseForPair(state, pair) });
    }
    document.querySelector('.cx-ticket')?.scrollIntoView({ block: 'start' });
  }
  const mismatchNote = !accountResidual ? '请先核对订单与持仓'
    : accountResidual.kind === 'residual'
      ? '实仓 ' + (accountResidual.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[accountResidual.shortVenue] + ' 空头多余 ') + formatDecimal(accountResidual.residualQty, 6) + ' 股'
      : accountResidual.kind === 'abnormal'
        ? '实仓异常：' + accountResidual.reason
        : new Decimal(accountResidual.pairedQty).isZero()
          ? '实仓已空仓，但与本模块记录不一致'
          : '实仓已配对 ' + formatDecimal(accountResidual.pairedQty, 6) + ' 股，但与本模块记录不一致';
  const pairTitle = hasMismatch
    ? '实仓与本模块不符'
    : residual.kind === 'matched'
      ? (new Decimal(residual.pairedQty).isZero() ? '空仓（0 股）' : '已配对 ' + formatDecimal(residual.pairedQty, 6) + ' 股')
      : residual.kind === 'residual'
        ? '残腿 ' + formatDecimal(residual.residualQty, 6) + ' 股'
        : '持仓异常';
  const pairNote = hasMismatch
    ? mismatchNote
    : residual.kind === 'matched'
      ? (residual.shortVenue ? '多 Gate / 空 ' + VENUE[residual.shortVenue] : '三腿均已空仓')
      : residual.kind === 'residual'
        ? (residual.residualSide === 'long' ? 'Gate 多头多余' : VENUE[residual.shortVenue] + ' 空头多余') + ' · 已配对 ' + formatDecimal(residual.pairedQty, 6) + ' 股'
        : residual.reason;
  const pairTone: 'up' | 'down' | 'warn' | undefined = hasMismatch
    ? 'down'
    : residual.kind === 'residual'
      ? 'warn' : residual.kind === 'abnormal' ? 'down' : residual.shortVenue ? 'up' : undefined;
  return <section className="panel cx-positions-panel">
    <div className="panel-heading">
      <h2>当前持仓情况 · 跨所全仓统一账户</h2>
      <div className="toolbar">
        <small className="muted">
          {account ? 'UID ' + account.uid + ' · 读数 ' + stamp(account.at) : '等待账户快照'}
        </small>
        {canFillClose && <button type="button" className="button primary" disabled={vm.busy || vm.unavailable} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <div className="panel-body">
      {account ? <>
        <div className="cx-metrics cx-positions-metrics">
          <HistoryMetric
            name="账户净值 / 可用保证金"
            value={num(account.equity, 2) + ' USDT'}
            note={'可用 ' + num(account.available, 2) + ' USDT'}
          />
          <HistoryMetric
            name="初始 / 维持保证金"
            value={num(account.initialMargin, 2) + ' / ' + num(account.maintenanceMargin, 2) + ' USDT'}
            tone={account.openBlocked ? 'warn' : undefined}
            note={'IMR ' + imrText + ' · MMR ' + mmrText}
          />
          <HistoryMetric
            name="双腿配对与残腿"
            value={pairTitle}
            tone={pairTone}
            note={pairNote}
          />
          <HistoryMetric
            name="未实现盈亏"
            value={totalUnrealizedPnl !== null ? formatDecimal(totalUnrealizedPnl, 4, { signed: true }) + ' USDT' : '—'}
            tone={spreadTone(totalUnrealizedPnl)}
            note={'名义 ' + (totalNotional !== null ? num(totalNotional, 2) + ' USDT' : '—') + (notionalPartial ? '（部分腿缺名义）' : '') + (pnlPartial ? '（部分腿缺浮盈）' : '') + (hasMismatch ? ' · 实仓与本模块有差异' : '')}
          />
        </div>
        {thermo && fundingSummary && <RiskThermometer thermo={thermo} imrText={imrText} mmrText={mmrText} fundingSummary={fundingSummary} />}
        <div className="cx-scroll-hint muted">左右滑动查看完整持仓与资费列</div>
        <div className="table-wrap"><table className="data cx-pos-table">
          <thead><tr><th>场所</th><th>杠杆</th><th>实仓 / 本模块（股）</th><th>开仓均价</th><th>标记价</th><th>名义价值</th><th>未实现盈亏</th><th>强平价</th><th>资金费率 / 下次结算</th><th>单期预估资费</th></tr></thead>
          <tbody>{VENUES.map((v, idx) => {
            const posQty = account.positions[v], ownedQty = state.owned[v];
            const mismatch = !new Decimal(posQty).eq(ownedQty);
            const detail = account.positionDetails?.[v];
            const mark = detail?.markPrice ?? (v === 'GATE' ? state.market.gate.mark : v === state.market.short.venue ? state.market.short.mark : null);
            const notional = detail?.notional ?? (!new Decimal(posQty).isZero() && mark ? new Decimal(posQty).abs().times(mark).toFixed() : null);
            const uTone = spreadTone(detail?.unrealizedPnl);
            const fund = legFundings[idx];
            const settleText = fund.status === 'ok' && fund.nextFunding !== null && fund.countdown !== null
              ? (fund.nextFunding - vm.now >= 86_400_000 ? stamp(fund.nextFunding) : clock(fund.nextFunding)) + ' · ' + fund.countdown
              : fund.note;
            return <tr key={v}>
              <td><b>{VENUE[v]}</b></td>
              <td>{account.leverage[v]}×</td>
              <td className={mismatch ? 'cx-warn' : undefined}>
                {posQty} / {ownedQty}
                {mismatch ? <small className="cx-cell-note">与本模块不一致</small> : null}
              </td>
              <td>{detail?.entryPrice ? formatDecimal(detail.entryPrice, 6) : '—'}</td>
              <td>{mark ? formatDecimal(mark, 6) : '—'}</td>
              <td>{notional !== null ? num(notional, 2) + ' USDT' : '—'}</td>
              <td className={uTone && 'cx-' + uTone}>{detail?.unrealizedPnl !== undefined ? formatDecimal(detail.unrealizedPnl, 4, { signed: true }) + ' USDT' : '—'}</td>
              <td>{detail?.liqPrice ? formatDecimal(detail.liqPrice, 6) : '—'}</td>
              <td>
                {fund.rateText}
                {settleText ? <small className="cx-cell-note">{settleText}</small> : null}
              </td>
              <td className={fund.tone && 'cx-' + fund.tone}>
                {fund.estimatedFee !== null ? formatDecimal(fund.estimatedFee, 4, { signed: true }) + ' USDT' : '—'}
                {fund.estimatedFee === null && fund.status === 'ok' && fund.note ? <small className="cx-cell-note">{fund.note}</small> : null}
              </td>
            </tr>;
          })}{extraSymbols.map(sym => {
            const parsed = parseSymbolInfo(sym);
            const posQty = accountPosFor(account, sym);
            const ownedQty = ownedMap[sym] ?? '0';
            const mismatch = !new Decimal(posQty).eq(ownedQty);
            const detail = accountDetailFor(account, sym);
            const lev = accountLevFor(account, sym) ?? '—';
            const mark = detail?.markPrice ?? (state.market.gate.symbol === sym ? state.market.gate.mark : state.market.short.symbol === sym ? state.market.short.mark : null);
            const notional = detail?.notional ?? (!new Decimal(posQty).isZero() && mark ? new Decimal(posQty).abs().times(mark).toFixed() : null);
            const uTone = spreadTone(detail?.unrealizedPnl);
            const qCoin = parsed?.quote ?? 'USD';
            return <tr key={sym}>
              <td><b>{parsed ? `${VENUE[parsed.venue]} ${parsed.base}` : sym}</b><small className="cx-cell-note">{sym}</small></td>
              <td>{lev}×</td>
              <td className={mismatch ? 'cx-warn' : undefined}>{posQty} / {ownedQty}{mismatch ? <small className="cx-cell-note">与本模块不一致</small> : null}</td>
              <td>{detail?.entryPrice ? formatDecimal(detail.entryPrice, 6) : '—'}</td>
              <td>{mark ? formatDecimal(mark, 6) : '—'}</td>
              <td>{notional !== null ? `${num(notional, 2)} ${qCoin}` : '—'}</td>
              <td className={uTone && 'cx-' + uTone}>{detail?.unrealizedPnl !== undefined ? `${formatDecimal(detail.unrealizedPnl, 4, { signed: true })} ${qCoin}` : '—'}</td>
              <td>{detail?.liqPrice ? formatDecimal(detail.liqPrice, 6) : '—'}</td>
              <td>—</td>
              <td>—</td>
            </tr>;
          })}</tbody>
        </table></div>
        <CrossExRebalanceCard vm={vm} state={state} pair={pair} />
      </> : <div className="cx-line">
        {VENUES.map(v => <span key={v}>{VENUE[v]} 本模块 <b>{state.owned[v]}</b> 股</span>)}
        {extraSymbols.map(sym => <span key={sym}>{sym} 本模块 <b>{ownedMap[sym] ?? '0'}</b> 股</span>)}
      </div>}
      {showBalance && <BalanceBox key={state.job?.id ?? 'none'} vm={vm} state={state} residual={residual} />}
    </div>
  </section>;
}

function OrderRows({ rows, fees }: { rows: Order[]; fees?: ReadonlyMap<string, FeeSummary> }) {
  if (!rows.length) return <TableEmpty>暂无委托记录</TableEmpty>;
  return <div className="table-wrap"><table className="data">
    <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>委托 / 已成（股）</th><th>委托价 / 均价</th><th>手续费</th><th>状态</th><th>订单号 / 原号</th></tr></thead>
    <tbody>{rows.map(o => {
      const resolved = fees?.get(o.id);
      const feeText = resolved ? formatFeeSummary(resolved) : o.filled === '0' ? '—' : formatFee(o.fee, o.feeCoin);
      const market = isMarketOrder(o);
      const note = [o.rejection, o.rejectionCode ? '代码：' + o.rejectionCode : ''].filter(Boolean).join(' · ');
      const rebTag = isRebalanceOrderText(o.text) ? ' · 调仓' : '';
      return <tr key={o.venue + o.id}>
        <td>{stamp(o.at)}</td><td>{VENUE[o.venue]}{o.symbol && <small className="cx-cell-note">{o.symbol}</small>}</td><td>{side[o.side]}{o.reduceOnly ? ' · 只减' : ''}{market ? ' · 市价' : o.tif && ' · ' + o.tif}{rebTag}</td>
        <td>{o.qty} / {o.filled}</td><td>{market ? '市价' : (o.price || '—')} / {o.average ?? '—'}</td><td>{feeText}</td><td>{o.status}{note ? <small className="cx-cell-note">{note}</small> : null}</td><td>{o.id} / {o.text}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

export function HistoryMetric({ name, value, note, tone }: { name: string; value: ReactNode; note?: ReactNode; tone?: 'up' | 'down' | 'warn' }) {
  return <div className="cx-metric">
    <span>{name}</span>
    <strong className={tone && 'cx-' + tone}>{value}</strong>
    {note ? <small>{note}</small> : null}
  </div>;
}

function CredentialsForm({ vm, version }: { vm: CrossExVM; version: string }) {
  const [inputError, setInputError] = useState<string | null>(null);
  return <>
    <form noValidate autoComplete="off" className="cx-config" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const key = String(fields.get('key') ?? '').trim();
      const secret = String(fields.get('secret') ?? '').trim();
      const error = credentialsInputError(key, secret);
      if (error) {
        setInputError(error);
        return;
      }
      setInputError(null);
      event.currentTarget.reset();
      void vm.setup({ key, secret }, version);
    }}>
      <label>Gate API Key<input name="key" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <label>Gate API Secret<input name="secret" required type="password" maxLength={256} autoComplete="new-password" onChange={() => setInputError(null)} /></label>
      <button type="submit" className="button primary" disabled={vm.busy || vm.unavailable || vm.state?.job?.status === 'running'}>{vm.state?.configured ? '验证并更换' : '验证并连接'}</button>
    </form>
    {inputError && <p className="err" role="alert">{inputError}</p>}
  </>;
}

export function PendingLeverage({ vm, state }: { vm: CrossExVM; state: State }) {
  const pending = state.pendingLeverage;
  if (!pending) return null;
  const sym = pending.symbol ?? (isLegacyVenue(pending.venue) ? legacyKoruSymbol(pending.venue) : pending.venue);
  const currentLev = state.account ? (accountLevFor(state.account, sym) ?? '—') : '—';
  return <Callout tone="warning">
    <p>{VENUE[pending.venue]}（{sym}）杠杆待核实，目标 {pending.target}×，当前 {currentLev}×。暂不能开仓、移除连接或再次调整。可只减平仓或更换同一账户的密钥。</p>
    <div className="toolbar">
      <span>{leverageBarrier(state, vm.now) ?? stamp(pending.requestedAt + 120000) + ' 起可在 CrossEx 核实后手动结清。'}</span>
      <button className="button danger" disabled={vm.busy || vm.unavailable || !canSettleLeverage(state, vm.now)}
        onClick={() => void vm.settleLeverage()}>核实未决杠杆</button>
    </div>
  </Callout>;
}

export function Account({ vm, state }: { vm: CrossExVM; state: State }) {
  const [selectedSymbol, setSelectedSymbol] = useState<string>('GATE_FUTURE_KORU_USDT');
  const [value, setValue] = useState('');
  const { account } = state;
  // The parent mounts a fresh editor on each binding revision, including same-UID key rotation.
  const [version] = useState(state.bindingVersion);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const levOptions = useMemo(() => {
    const syms = new Set<string>([
      ...VENUES.map(legacyKoruSymbol),
      vm.activePair.legA.symbol,
      vm.activePair.legB.symbol,
      ...Object.entries(ownedMap).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
      ...Object.entries(account?.positionsBySymbol ?? {}).filter(([, q]) => !new Decimal(q).isZero()).map(([s]) => s),
    ]);
    return [...syms].filter(s => parseSymbolInfo(s) !== null);
  }, [vm.activePair, ownedMap, account?.positionsBySymbol]);
  const effectiveSym = levOptions.includes(selectedSymbol) ? selectedSymbol : levOptions[0] ?? 'GATE_FUTURE_KORU_USDT';
  const venue: Venue = parseSymbolInfo(effectiveSym)?.venue ?? 'GATE';
  const removeLocked = vm.busyJob || vm.busy || vm.unavailable || hasOwned(state) || !!state.pendingLeverage;
  const exposure = account && (account.openOrders.length > 0 ||
    VENUES.some(v => !new Decimal(account.positions[v]).isZero()) ||
    Object.values(account.positionsBySymbol ?? {}).some(q => !new Decimal(q).isZero()));
  const change = leverageDraft(state, venue, value, vm.now, effectiveSym);
  const blocked = vm.unavailable ? '等待服务刷新' : vm.busy ? '正在处理操作，请稍候' : change.error;
  if (!state.configured) return <section className="panel cx-setup">
    <div className="panel-heading"><h2>连接专用 Gate CrossEx 账户</h2></div>
    <div className="panel-body">
      <p>使用跨所全仓、单向持仓的专用 Gate API Key。无需原生其他所密钥。</p>
      <CredentialsForm vm={vm} version={version} />
    </div>
  </section>;
  return <section className="panel cx-setup">
    <div className="panel-heading"><h2>Gate CrossEx · UID {account?.uid ?? '待核实'}</h2>
      <button className="button secondary" disabled={removeLocked || !!exposure} onClick={() => void vm.setup(null, version)}>移除连接</button>
    </div>
    <div className="panel-body">
      {account && <>
        <div className="cx-line">
          <span>账户净值 <b>{num(account.equity, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>初始保证金 <b>{num(account.initialMargin, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>可用保证金 <b>{num(account.available, 2)} {vm.isLegacyPair ? 'USDT' : 'USD'}</b></span>
          <span>读取于 {stamp(account.at)}</span>
        </div>
        <div className="cx-positions">
          {levOptions.slice(0, 6).map(sym => {
            const p = parseSymbolInfo(sym);
            const pos = accountPosFor(account, sym);
            const own = ownedMap[sym] ?? '0';
            const lev = accountLevFor(account, sym) ?? '—';
            const isLegSym = Boolean(p && isLegacyVenue(p.venue) && sym === legacyKoruSymbol(p.venue));
            const label = isLegSym && p ? `${VENUE[p.venue]} · ${lev}× · 实仓 / 本模块（股）` : `${p ? `${VENUE[p.venue]} ${p.base}` : sym} · ${lev}× · 实仓 / 本模块`;
            return <Metric key={sym} name={label} value={`${pos} / ${own}`} />;
          })}
        </div>
        <form className="cx-config" onSubmit={async event => {
          event.preventDefault();
          if (blocked || !change.request) return;
          const submittedValue = value;
          if (await vm.leverage(venue, submittedValue, effectiveSym)) setValue(cur => cur === submittedValue ? '' : cur);
        }}>
          <label>调整实盘杠杆<select disabled={vm.busy} value={isLegacyVenue(venue) && effectiveSym === legacyKoruSymbol(venue) ? venue : effectiveSym} onChange={e => {
            const raw = e.target.value;
            setSelectedSymbol(isLegacyVenue(raw) ? legacyKoruSymbol(raw) : raw);
            setValue('');
          }}>
            {levOptions.map(sym => {
              const p = parseSymbolInfo(sym);
              const optVal = p && isLegacyVenue(p.venue) && sym === legacyKoruSymbol(p.venue) ? p.venue : sym;
              return <option key={sym} value={optVal}>{p ? `${VENUE[p.venue]} ${p.base}/${p.quote}` : sym}</option>;
            })}
          </select></label>
          <label>目标倍数<input disabled={vm.busy} required inputMode="numeric" value={value} onChange={e => setValue(e.target.value)} maxLength={3} /></label>
          <button className="button secondary" disabled={!!blocked || !change.request}>修改杠杆</button>
        </form>
        <div className="cx-line" role="status">
          {change.detail && <span>{change.detail}</span>}
          <span className={blocked && value ? 'cx-warn' : 'muted'}>{blocked || '只调整所选合约，不改变持仓股数。'}</span>
        </div>
      </>}
      <details>
        <summary>更换密钥 · 只允许同一 UID 重新验证，原任务和归属不变</summary>
        {state.job?.status === 'running' ? <small>更换密钥前请先暂停任务。</small> : <CredentialsForm vm={vm} version={version} />}
      </details>
    </div>
  </section>;
}

export function History({ state, open, onToggle, onExpired }: { state: State; open: boolean; onToggle: (open: boolean) => void; onExpired: () => void }) {
  const [tab, setTab] = useState<'open' | 'orders' | 'trades' | 'all'>('open');
  const labels = { open: '当前挂单', orders: '近期委托', trades: '近期成交', all: '全部成交' };
  const openCount = state.account ? String(state.account.openOrders.length) : '—';
  const unloaded = state.historyLoaded === false;
  const hasCachedHistory = Boolean(state.historyError && (state.orders.length || state.trades.length));
  const canAnalyze = open && (!unloaded || hasCachedHistory);
  const analysis = useMemo(
    () => canAnalyze
      ? analyzeCrossExHistory(state.orders, state.trades, {
          ordersTruncated: state.ordersTruncated,
          tradesTruncated: state.tradesTruncated,
          openOrders: state.account?.openOrders,
          makerJob: isMakerMode(state.job?.plan.mode),
        })
      : null,
    [canAnalyze, state.orders, state.trades, state.ordersTruncated, state.tradesTruncated, state.account?.openOrders, state.job?.plan.mode],
  );
  const hasTradeView = Boolean(state.trades.length || analysis?.pairs.length || analysis?.unmatched.length);
  const rowsEmpty = tab === 'orders' ? !state.orders.length : !hasTradeView;
  const s = analysis?.summary;
  const truncatedList = s ? [s.ordersTruncated && '历史委托', s.tradesTruncated && '逐笔成交'].filter(Boolean).join('、') : '';
  const feeValue = s ? (s.pairedCount > 0 ? formatFeeSummary(s.pairedFees) : formatFeeSummary(s.allFees)) : '—';
  const feeNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '两腿实收合计')
    : s && s.unmatchedCount > 0 ? '未配对单腿合计' : null;
  const costNote = s && s.pairedCount > 0
    ? (costUnavailableText(s.costUnavailableReason) ?? '差价损失 + 配对手续费')
    : null;
  return <details className="panel cx-history" open={open} onToggle={e => onToggle(e.currentTarget.open)}>
    <summary className="panel-heading">
      <h2>账户记录 · KORU</h2>
      <small className={state.historyError ? 'err' : 'muted'}>
        {state.historyError ? `当前挂单 ${openCount} · 委托 — · 成交 — · 历史读取失败`
          : unloaded ? `当前挂单 ${openCount} · ${open ? '正在加载近期记录…' : '展开后加载最近 100 条委托与成交'}`
            : `当前挂单 ${openCount} · 委托 ${state.orders.length} · 成交 ${state.trades.length}`}
      </small>
    </summary>
    <div className="panel-body">
      <div className="cx-seg cx-seg-wrap">{(['open', 'orders', 'trades', 'all'] as const).map(key =>
        <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{labels[key]}</button>)}</div>
      {tab === 'all'
        ? (open ? <CrossExAllTrades key={`${state.sessionScope}:${state.bindingVersion}`} bindingVersion={state.bindingVersion} onExpired={onExpired} /> : null)
        : <>
      {state.historyError && <Callout tone="error">{state.historyError}</Callout>}
      {tab === 'open' ? state.account ? <OrderRows rows={state.account.openOrders} /> : <TableEmpty>挂单读取失败</TableEmpty>
        : state.historyError && rowsEmpty ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
          : !state.historyError && unloaded ? <TableEmpty>{open ? '正在加载最近 100 条委托与成交…' : '展开后加载最近 100 条委托与成交'}</TableEmpty>
            : tab === 'orders' ? <div className="cx-history-trades">
              {state.ordersTruncated && <Callout tone="warning">
                历史委托已达单页 100 条上限，更早的 KORU 委托可能被截断或已被其他合约记录挤出当前窗口。
              </Callout>}
              <OrderRows rows={state.orders} fees={analysis?.orderFees} />
            </div>
              : hasTradeView && analysis && s ? <div className="cx-history-trades">
                {truncatedList && <Callout tone="warning">
                  {truncatedList}已达单页 100 条上限，更早记录可能被截断，以下仅汇总当前窗口内的完整配对。
                  {s.truncatedBoundaryCount > 0 ? `另有 ${s.truncatedBoundaryCount} 笔位于截断尾部且无委托佐证的逐笔组已排除自动配对。` : ''}
                </Callout>}
                {s.unmatchedCount > 0 && <Callout tone="warning">
                  窗口内有 {s.unmatchedCount} 笔未配对单腿成交（含残腿、未结清或关联记录不全），不计入配对差价损失
                  {Object.keys(s.unmatchedFees.byCoin).length > 0 || s.unmatchedFees.hasUnknownCoin
                    ? `；单腿手续费 ${formatFeeSummary(s.unmatchedFees)}` : ''}。
                </Callout>}
                <div className="cx-metrics cx-history-metrics">
                  <HistoryMetric
                    name="已配对批次"
                    value={`${s.pairedCount} 批 · ${formatDecimal(s.pairedQty, 8)} 股`}
                    note={s.unmatchedCount > 0 ? `未配对 ${s.unmatchedCount} 笔` : '双腿等股配对'}
                  />
                  <HistoryMetric
                    name="差价损失"
                    value={s.totalSpreadLoss !== null ? `${formatDecimal(s.totalSpreadLoss, 4, { signed: true })} USDT` : '—'}
                    tone={costTone(s.totalSpreadLoss)}
                    note={s.weightedSpreadBps !== null ? `加权价差 ${formatDecimal(s.weightedSpreadBps, 2, { signed: true })} bp` : '暂无配对'}
                  />
                  <HistoryMetric
                    name={s.pairedCount > 0 ? '配对实收手续费' : '窗口内手续费'}
                    value={feeValue}
                    note={feeNote}
                  />
                  <HistoryMetric
                    name="合计执行成本"
                    value={s.totalCostUsdt !== null ? `${formatDecimal(s.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
                    tone={costTone(s.totalCostUsdt)}
                    note={costNote}
                  />
                </div>
                {analysis.pairs.length > 0 && <>
                  <div className="cx-line cx-subhead">
                    <b>双腿配对明细</b>
                    <span>差价损失 / 成本 / 手续费：正为支出、负为收益或返佣；实际价差正为有利</span>
                  </div>
                  <div className="table-wrap"><table className="data cx-pairs">
                    <thead><tr><th>时间</th><th>方向 / 空腿</th><th>股数</th><th>Gate / 空腿均价</th><th>实际价差</th><th>差价损失</th><th>两腿手续费</th><th>合计成本</th></tr></thead>
                    <tbody>{analysis.pairs.map(p => {
                      const sTone = spreadTone(p.spreadBps);
                      const lTone = costTone(p.spreadLoss);
                      const cTone = costTone(p.totalCostUsdt);
                      return <tr key={p.id}>
                        <td>{stamp(p.at)}</td>
                        <td>{p.action === 'open' ? '开仓' : '平仓'} · {VENUE[p.shortVenue]}{p.mode && <small className="cx-cell-note">{historyModeLabel(p)}</small>}</td>
                        <td>{p.qty}</td>
                        <td>{formatDecimal(p.gatePrice, 6)} / {formatDecimal(p.shortPrice, 6)}</td>
                        <td className={sTone && 'cx-' + sTone}>{formatDecimal(p.spreadBps, 2, { signed: true })} bp</td>
                        <td className={lTone && 'cx-' + lTone}>{formatDecimal(p.spreadLoss, 4, { signed: true })} USDT</td>
                        <td>{formatFeeSummary(p.fee)}</td>
                        <td className={cTone && 'cx-' + cTone}>
                          {p.totalCostUsdt !== null ? `${formatDecimal(p.totalCostUsdt, 4, { signed: true })} USDT` : '—'}
                          {p.costUnavailableReason ? <small className="cx-cell-note">{costUnavailableText(p.costUnavailableReason)}</small> : null}
                        </td>
                      </tr>;
                    })}</tbody>
                  </table></div>
                </>}
                <div className="cx-line cx-subhead">
                  <b>逐笔成交明细</b>
                  <span>{state.trades.length ? `共 ${state.trades.length} 笔` : '逐笔未返回，以上按委托记录统计'}</span>
                </div>
                {state.trades.length > 0 && <div className="table-wrap"><table className="data cx-trades">
                  <thead><tr><th>时间</th><th>场所</th><th>方向</th><th>成交股数</th><th>成交价格</th><th>手续费</th><th>角色</th><th>成交号 / 订单号</th></tr></thead>
                  <tbody>{state.trades.map(row => <tr key={row.venue + row.id}>
                    <td>{stamp(row.at)}</td><td>{VENUE[row.venue]}</td><td>{side[row.side]}</td>
                    <td>{row.qty}</td><td>{row.price}</td>
                    <td>{formatFee(row.fee, row.feeCoin, row.feeRate)}</td>
                    <td>{row.role === 'MAKER' ? 'Maker' : row.role === 'TAKER' ? 'Taker' : '—'}</td>
                    <td>{row.orderId ? `${row.id} / ${row.orderId}` : row.id}</td>
                  </tr>)}</tbody>
                </table></div>}
                <small className="muted">仅统计最近 100 条委托与成交。普通 Maker、RPI 挂单与关联对冲（Binance 市价 / OKX IOC）按原号汇总，终态或等股数量不全时不配对。差价损失 = 买入金额 − 卖出金额（正为损失、负为收益），实际价差 =（卖出 − 买入）÷ 买入。手续费按交易所原符号统计（正为扣费、负为返佣），缺费或非 USDT 币种不折算计入合计成本，不含资金费率与股息。如需跨页查看全部历史，请切换至「全部成交」标签。</small>
              </div> : state.historyError ? <TableEmpty>历史记录读取失败，请刷新重试</TableEmpty>
                : truncatedList ? <div className="cx-history-trades">
                  <Callout tone="warning">
                    {truncatedList}已达单页 100 条上限，当前窗口内未筛出 KORU 成交记录，更早记录可能已被截断。
                  </Callout>
                  <TableEmpty>暂无成交记录</TableEmpty>
                </div> : <TableEmpty>暂无成交记录</TableEmpty>}
        </>}
    </div>
  </details>;
}
