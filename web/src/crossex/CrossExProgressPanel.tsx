import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDeskJump } from './desk-navigation.ts';
import './crossex-task.css';
import { ChevronDown, CirclePause, Info, Pause, Pencil, Play, Square } from 'lucide-react';
import type { Job, State } from '../../../src/crossex/types.ts';
import { isJobFok, isMakerMode, isMakerTif, isMarketOrder, MAKER_MODES } from '../../../src/crossex/types.ts';
import {
  baseCoinOf, canReadOpeningHistory, canUseGenericMarketHedge, formatLegShort, isLegacyExecution, isLegacyKoruPair,
  ownedSymbolMap, resolveMakerLeg, resolvePair, resolveRoleSpecs, usesAnyMarketHedge,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { clock, stamp } from '../labels.ts';
import { Callout } from '../StateViews.tsx';
import {
  allUnsettledConflicted, availableToCloseForPair, canArchiveMissing, canHandoffConflict,
  checkRemainingMargin, computeRemainingMargin, conflictResolveBarrier, formatDecimal,
  inferGateAvgPrice, modeLabel, num, residualSummary, resumeHedgeScope, resumeScope, sizeLabel, spreadTerms, summary, VENUE,
  editScope, genericResidualRule, jobRecovery, pausedDraft, type PausedDraft, type ConflictSlot,
} from './crossex-form.ts';
import { MAKER_CANCEL_LABEL, OrderRows, rejectionNote } from './CrossExOrderRows.tsx';
import { CrossExOpeningHistory } from './CrossExOpeningHistory.tsx';
import { CrossExTaskOverview } from './CrossExTaskOverview.tsx';
import { canVerifyBatchStop, reviewBatchHint, TASK_STATUS, taskMessage, taskPercent, taskQuantity } from './crossex-display.ts';
import { handoffReady, heldRows } from './portfolio-form.ts';
import type { CrossExVM } from './use-crossex.ts';

const side = { BUY: '买', SELL: '卖' };
const hasOwned = (state: State) => Object.values(ownedSymbolMap(state.owned, state.ownedBySymbol)).some(q => !new Decimal(q).isZero());

function MakerStats({ job }: { job: Job }) {
  const stats = job.makerStats;
  if (!stats?.settled) return null;
  const reasons = (Object.keys(MAKER_CANCEL_LABEL) as (keyof typeof MAKER_CANCEL_LABEL)[])
    .filter(key => stats.zeroReasons[key])
    .sort((a, b) => stats.zeroReasons[b]! - stats.zeroReasons[a]!);
  return <section aria-label="挂单成交与撤单原因">
    <strong>挂单成交与撤单原因</strong>
    <p>自 {stamp(stats.since)} 起已核清 {stats.settled} 笔首腿，{stats.withFill} 笔有成交（含部分成交），占 {(stats.withFill / stats.settled * 100).toFixed(2)}%。</p>
    <p>零成交撤单 {stats.zeroCancelled} 笔，相邻两笔同价的零成交撤单累计 {stats.samePrice} 对。</p>
    {reasons.map(key => <p key={key}>{MAKER_CANCEL_LABEL[key]} · {stats.zeroReasons[key]} 笔</p>)}
  </section>;
}

function MakerProgress({ job, state }: { job: Job; state: State }) {
  const { pending, ioc, status, makerFilled } = job;
  if (!isMakerMode(job.plan.mode) || (!pending && !ioc)) return null;
  const conflict = state.pendingConflict || state.iocConflict;
  const isLegacy = isLegacyExecution(job.plan);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const pair = resolvePair(job.plan);
  const net = isLegacy ? new Decimal(state.owned.GATE).plus(state.owned[job.plan.short]) : null;
  const unit = sizeLabel(baseCoinOf(pending?.symbol ?? resolveRoleSpecs(pair, resolveMakerLeg(job.plan)).makerSpec.symbol) ?? '标的单位');
  return <>
    {pending && <>
      <p>{pending.symbol ?? VENUE[pending.venue]} {MAKER_MODES[job.plan.mode].label} {side[pending.side]} {pending.qty} {unit}，挂单价 {pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
      <p>{state.pendingConflict ? '挂单回报冲突，实际成交量待核' : state.pendingPositive && state.pendingFill === '0'
        ? '挂单有成交迹象，数量待核' : '挂单已知成交下限 ' + state.pendingFill + ' ' + unit}{isLegacy ? `，本单已入账 ${makerFilled ?? '—'} 股` : ''}。</p>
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
      : `已入账 ${formatLegShort(pair.legA)} ${ownedMap[pair.legA.symbol] ?? '0'} / ${formatLegShort(pair.legB)} ${ownedMap[pair.legB.symbol] ?? '0'}`}，实际敞口待核。{conflict
      ? state.autoRecovering ? '正在核对挂单和同批对冲，间隔至少 3 秒复核两次实仓。持仓一致且无挂单时自动结清并按计划继续，否则转人工。点「暂停」可退出自动核对。'
        : '系统不会自动解除冲突或撤单；请先在 CrossEx 核实原委托终态、撤清余单并对照实仓，再使用下方「核实并结清冲突委托」或外部全平满 120 秒后交接。'
      : state.autoRecovering ? '系统正在按原号自动核对。' : status === 'review'
        ? '请在 CrossEx 按原号核查挂单、末笔成交和持仓，若仍有余单请撤销，再核对订单与持仓。'
        : '撤单期间仍可能成交，请勿重复发送。'}</p>
  </>;
}

export function CrossExProgressPanel({ vm, job, state, onExpired, taskHost }: {
  vm: CrossExVM; job: Job; state: State; onExpired: () => void; taskHost?: HTMLDivElement | null;
}) {
  const jump = useDeskJump();
  const { plan, status, pending } = job;
  const pair = resolvePair(plan);
  const isLegacyPair = isLegacyKoruPair(pair);
  const isLegacy = isLegacyExecution(plan);
  const spread = spreadTerms(plan);
  const makerLeg = resolveMakerLeg(plan);
  const { makerSpec } = resolveRoleSpecs(pair, makerLeg);
  const maker = isMakerMode(plan.mode), unsettled = !!pending || !!job.ioc;
  const locked = vm.unavailable || vm.busy;
  const multiHeld = heldRows(state).length > 1;
  const recovering = Boolean(state.autoRecovering);
  const recovery = jobRecovery(job, vm.now, recovering, state.bindingVersion);
  const review = status === 'review' && !recovering;
  const pendingClose = review && state.reviewBatch === 'pending-close' && !!pending && !job.ioc &&
    state.pendingConflict && !!state.pendingId;
  const batchReview = review && (!unsettled || pendingClose || !!state.reviewBlock) && Boolean(state.reviewBatch || state.reviewBlock);
  const batchStop = batchReview && canVerifyBatchStop(state);
  const paused = status === 'paused' && !recovering;
  const waitingHedge = status === 'running' && Boolean(job.pendingHedge) && !unsettled;
  const computedRemaining = useMemo(() => computeRemainingMargin(state), [state]);
  const remaining = vm.unavailable && !vm.reviewing ? null : checkRemainingMargin(computedRemaining, state, vm.now);
  const [detail, setDetail] = useState<'order' | 'plan' | 'log' | null>(null);
  const routine = vm.routine;
  const message = taskMessage(job, routine);
  const [stopCheck, priorCheck] = job.pushChecks ?? [];
  const lastRetry = paused && stopCheck?.result === '已停止自动恢复，转人工核对' &&
    stopCheck.at === job.updatedAt && priorCheck?.result === '继续自动复查' && priorCheck.at <= stopCheck.at ? priorCheck : null;
  const last = job.lastOrders[0];
  const conflict = state.pendingConflict || state.iocConflict;
  const unit = sizeLabel(baseCoinOf(pair.legA.symbol) ?? '标的单位');
  const pendingUnit = pending?.symbol ? sizeLabel(baseCoinOf(pending.symbol) ?? '标的单位') : unit;
  const base = baseCoinOf(pair.legA.symbol);
  const otherBase = baseCoinOf(pair.legB.symbol);
  const tone = (conflict && !recovering) || review ? 'error' : recovering || waitingHedge || (unsettled && !routine) || vm.stale
    ? 'warning' : status === 'completed' ? 'success' : status === 'running' ? 'running' : 'quiet';
  const residual = isLegacyPair ? new Decimal(state.owned.GATE).plus(state.owned[plan.short]) : new Decimal(0);
  const ownedRes = isLegacyPair ? residualSummary(state.owned, plan.short) : { kind: 'matched' as const, pairedQty: '0', shortVenue: null };
  const canResume = paused && !vm.mainBlocked ? resumeScope(state, vm.now) : null;
  const editable = paused && editScope(state, vm.now);
  const [editing, updateEditing] = useState<{ key: string; values: PausedDraft } | null>(() =>
    state.portfolio ? vm.pausedDrafts.get(vm.activeKey) ?? null : null);
  function setEditing(next: typeof editing) {
    if (state.portfolio) {
      if (next) vm.pausedDrafts.set(vm.activeKey, next);
      else vm.pausedDrafts.delete(vm.activeKey);
    }
    updateEditing(next);
  }
  const editKey = JSON.stringify([state.sessionScope, state.bindingVersion, job.id, state.revision]);
  const draft = paused && editing?.key === editKey ? editing.values : null;
  const left = draft && /^\d{1,12}(?:\.\d{1,8})?$/.test(draft.qty.trim()) ? new Decimal(draft.qty.trim()).minus(job.done) : null;
  function parameter(key: keyof PausedDraft, label: string, suffix: string) {
    return <label>{label}<span className="cx-control">
      <input aria-label={label} maxLength={22} inputMode={key === 'spreadBps' ? 'text' : key === 'intervalSec' ? 'numeric' : 'decimal'}
        value={draft![key]} onChange={e => setEditing({ key: editKey, values: { ...draft!, [key]: e.target.value } })} />
      <span>{suffix}</span>
    </span></label>;
  }
  const canResumeHedge = isLegacy && (paused || review) && !unsettled && !residual.isZero()
    ? resumeHedgeScope(state, vm.now) : null;
  const showResumeHedge = Boolean(
    isLegacy && (paused || review) && !unsettled && !job.stopRequested &&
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
      hedgeOrderType: plan.hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, plan.mode, makerLeg) ? 'market' : undefined,
      timed: plan.qty !== plan.slice,
      slice: plan.slice,
      intervalSec: String(plan.intervalSec),
      spreadBps: '0',
      slippageBps: plan.slippageBps,
    });
    jump('.cx-ticket');
  }
  function jumpBalance() {
    jump('.cx-balance');
  }
  const title = plan.action === 'open' ? plan.qty === plan.slice ? '开仓' : '分批开仓'
    : recovery === 'restore' || job.autoResume?.restoreClose ? '分批平仓' : '只减平仓';
  const statusText = recovering ? '自动恢复中' : waitingHedge ? '待补对冲' : TASK_STATUS[status];
  const mode = modeLabel(plan.mode, plan.short, undefined, plan.makerLeg, pair, plan.hedgeOrderType);
  const progress = taskPercent(job.done, plan.qty);
  const editPlan = () => setEditing({ key: editKey, values: pausedDraft(job) });
  const resume = paused && !plan.exit && !showResumeHedge && !draft;
  return <section className="panel cx-progress" tabIndex={-1} aria-label="任务监控">
    {taskHost && (status === 'running' || status === 'paused' || status === 'review') && createPortal(<>
      <div className="cxw-line">
        <button className="cxw-task-title" type="button" onClick={() => jump('.cx-progress')} title="查看任务详情">{plan.exit ? '条件退出' : title}</button>
        <span className={paused || tone === 'warning' || review ? 'cx-warn' : 'cx-up'}>
          {paused && <CirclePause size={17} aria-hidden="true" />} {statusText}
        </span>
      </div>
      <div className="cxw-completion">
        <span>本次进度</span>
        <div className="cxw-line"><strong>{taskQuantity(job.done)} / {taskQuantity(plan.qty)} {unit}</strong><b>{progress.label}</b></div>
        <progress aria-label="本次进度" value={progress.value} max={100} aria-valuetext={progress.label} />
      </div>
      <dl className="cxw-params">
        <div><dt>剩余数量</dt><dd>{taskQuantity(new Decimal(plan.qty).minus(job.done).toFixed())} {unit}</dd></div>
        <div><dt>每批上限</dt><dd>{taskQuantity(plan.slice)} {unit}</dd></div>
        {plan.qty !== plan.slice && <div><dt>批次间隔</dt><dd>{plan.intervalSec} 秒</dd></div>}
        <div><dt>执行方式</dt><dd>{mode}</dd></div>
        {spread && <div title={spread.hint}><dt>{spread.label}</dt><dd className="cx-up">{formatDecimal(plan.spreadBps, 2, { signed: true })} bp</dd></div>}
      </dl>
      {plan.exit && <small>{job.conditionalExit?.trigger ? '已触发 · ' + job.conditionalExit.trigger.reason
        : paused ? '授权已结束，停止任务后可重新预览。' : '等待条件退出'}</small>}
      {(conflict || review || recovering || waitingHedge || (unsettled && !routine) || showResumeHedge || (resume && !canResume)) &&
        <button className="cx-warn" type="button" onClick={() => jump('.cx-progress')}>
          {pendingClose ? '只减对冲待核，可核实补记并停止' : conflict ? '委托冲突' : recovering ? '自动恢复中' : waitingHedge || showResumeHedge ? '待补对冲'
            : batchStop ? '原单争议，可核实归属并停止' : '请核对委托与持仓'} · 查看详情
        </button>}
      <div className="cxw-events" aria-label="近期任务记录">
        <h3>任务记录</h3>
        <div><time title={stamp(job.updatedAt)}>{clock(job.updatedAt)}</time><span>{statusText}{message && ' · ' + message}</span></div>
        {job.lastOrders.slice(0, 2).map((o, i) => <div key={i}>
          <time title={stamp(o.at)}>{clock(o.at)}</time><span>{VENUE[o.venue]} {side[o.side]} · {o.status} · 已成 {o.filled}
            {o.makerCancel && ' · ' + MAKER_CANCEL_LABEL[o.makerCancel]}</span>
        </div>)}
        <div><time title={stamp(job.createdAt)}>{clock(job.createdAt)}</time><span>创建任务</span></div>
      </div>
      {resume ? <button type="button" className="cxw-link" disabled={locked || !editable}
        onClick={() => { editPlan(); jump('.cx-progress'); }}><Pencil size={15} aria-hidden="true" />修改参数</button>
        : <button type="button" className="cxw-link" onClick={() => jump('.cx-progress')}>{draft ? '继续修改参数' : '任务详情'}</button>}
      <div className="cxw-controls">
        {resume && <button type="button" className="cxw-primary" disabled={locked || !canResume}
          onClick={() => void vm.control('resume')}><Play size={15} fill="currentColor" aria-hidden="true" />继续执行</button>}
        {(status === 'running' || recovering) && <button type="button" className="cxw-primary" disabled={vm.stopBusy}
          onClick={() => void vm.control('pause')}><Pause size={15} fill="currentColor" aria-hidden="true" />暂停任务</button>}
        {(status === 'running' || status === 'paused') && <button type="button" className="cxw-outline" disabled={vm.stopBusy}
          onClick={() => void vm.control('stop')}><Square size={15} aria-hidden="true" />停止任务</button>}
      </div>
    </>, taskHost)}
    <div className="panel-heading">
      <h2><strong>{base === otherBase ? base : base + ' / ' + otherBase}</strong>
        <span>{title}</span>
        <span className="cx-state" data-tone={tone}>{statusText}</span>
        {!routine && <small>{isLegacyPair && `Gate / ${VENUE[plan.short]} · `}{mode}</small>}
      </h2>
      <div className="toolbar">
        {(status === 'running' || recovering) && <button type="button" className="button secondary" disabled={vm.stopBusy} onClick={() => void vm.control('pause')}><Pause size={14} aria-hidden="true" />暂停</button>}
        {resume && <>
          <button type="button" className="button secondary" disabled={locked || !editable}
            onClick={editPlan}>修改参数</button>
          <button type="button" className="button primary" disabled={locked || !canResume} onClick={() => void vm.control('resume')}>继续执行</button>
        </>}
        {showResumeHedge && <button type="button" className="button primary" disabled={locked || !canResumeHedge} onClick={() => void vm.control('resume-hedge')}>继续等价差补对冲</button>}
        {review && !isLegacy && (pendingClose || !unsettled) && !state.rebalance?.pending && (!batchReview || batchStop) &&
          <button type="button" className="button danger" disabled={locked} onClick={() => void vm.control('stop')}>
            {pendingClose ? '核实补记并停止' : '核实归属并停止'}</button>}
        {(status === 'running' || status === 'paused') && <button type="button" className="button danger" disabled={vm.stopBusy} onClick={() => void vm.control('stop')}><Square size={12} aria-hidden="true" />停止任务</button>}
        {isLegacyPair && status !== 'running' && !recovering && !unsettled && !residual.isZero() && <button type="button" className="button secondary" disabled={locked} onClick={jumpBalance}>去一键平衡</button>}
        {(review && !allConflicted || (!recovering && !vm.busyJob && hasOwned(state))) && <button type="button" className="button secondary" disabled={locked} onClick={() => void vm.control('reconcile')}>核对订单与持仓</button>}
        {status !== 'running' && !recovering && !unsettled && (hasOwned(state) || state.flatKoruHandoff) && <button type="button" className="button danger"
          disabled={locked || ((multiHeld || state.flatKoruHandoff) && !handoffReady(state, vm.activeKey))} onClick={() => void vm.control('handoff')}>
          {multiHeld ? '本组已在外部平仓' : '已在外部全平'}</button>}
        {vm.additionRow && <button type="button" className="button secondary" disabled={vm.additionDisabled}
          onClick={() => { vm.fillAddition(); jump('.cx-ticket'); }}>填入加仓计划</button>}
        {canClose && <button type="button" className="button primary" disabled={locked} onClick={fillClose}>填入平仓计划</button>}
      </div>
    </div>
    <div className="panel-body">
      {message && <p className={review ? 'err' : 'cx-job-message'} role="status">{message}</p>}
      {lastRetry && <p className="muted">上次自动复查（{stamp(lastRetry.at)}）{lastRetry.reason.replace(/^自动恢复时，/, '')}</p>}
      {last && (last.status === 'REJECT' || last.status === 'FAIL') && <p className="cx-last-rejection">
        上笔委托 · {VENUE[last.venue]} {last.status} · {rejectionNote(last)}
      </p>}
      {draft && <form className="cx-ticket-form" aria-label="修改暂停任务" onSubmit={e => {
        e.preventDefault();
        if (!locked && editable) void vm.savePlan(draft);
      }}>
        <div className="cx-line"><b>{plan.action === 'open' ? '开仓' : '平仓'}参数</b>
          <span>已完成 {job.done} {unit} · 修改后剩余 <b>{left?.gt(0) ? left.toFixed() : '—'}</b> {unit}</span></div>
        <fieldset disabled={locked}>
          {parameter('qty', isLegacy ? '每腿总量' : '主腿总量', unit)}
          <div className="cx-two">{parameter('slice', '每批上限', unit)}{parameter('intervalSec', '批次间隔', '秒')}</div>
          <div className="cx-two">
            {spread ? parameter('spreadBps', spread.label, 'bp') : <span>最低价差不适用</span>}
            {parameter('slippageBps', usesAnyMarketHedge(plan) ? '挂单前对冲滑点上限' : maker ? '对冲滑点上限' : '单腿滑点上限', 'bp')}
          </div>
          {spread?.hint && <small className="muted">{spread.hint}</small>}
        </fieldset>
        <div className="cx-line">
          <small>总量含已完成数量。保存后仍暂停。</small>
          <div className="toolbar">
            <button type="button" className="button secondary" disabled={vm.busy} onClick={() => setEditing(null)}>取消修改</button>
            <button type="submit" className="button primary" disabled={locked || !editable}>保存参数</button>
          </div>
        </div>
      </form>}
      {recovery === 'generic' && (job.genericRepair?.first || recovering) && <small className="cx-warn">
        {job.genericRepair?.first && '本批首腿成交已核实，后续委托及剩余差额待核对。'}{genericResidualRule(plan)}
      </small>}
      {state.portfolio && !isLegacy && recovery === 'prior' && <small className="cx-warn">
        旧授权遇单腿需人工处理。暂停并重新确认继续后，才会自动补差。
      </small>}
      {recovering && !conflict && <Callout tone="warning">
        <p>系统正在按原号核清委托和两腿持仓，通过后自动继续。{!isLegacy || unsettled || residual.isZero() ? ''
          : `当前有${residual.gt(0) ? '多' : '空'}头单腿 ${residual.abs().toFixed()} 股，${job.pendingHedge?.manual ? '核清后继续等价差补对冲。'
            : plan.action === 'open' ? '先按任务滑点上限补齐，连续 3 次补不上再只减仓平掉。'
            : recovery === 'restore' && residual.lt(0) ? '先只减 Binance 空仓，规则明确拒单且零成交后尝试在 Gate 按差额重新开多。'
            : '将只减仓平掉。'}`}</p>
        <p>点「暂停」可退出自动恢复。</p>
      </Callout>}
      {waitingHedge && job.pendingHedge && <Callout tone="warning">
        <p>正在自动等待价差补对冲。本轮目标 {job.pendingHedge.gateFilled} 股（Gate 均价 {job.pendingHedge.gateAvgPrice} USDT），本轮已补 {job.pendingHedge.hedgedQty} 股，当前待补 {residual.abs().toFixed()} 股。未配平前不会开启下一批。{job.autoResume && !job.pendingHedge.manual ? '等满 60 秒仍未补齐，将改按任务滑点上限自动处理单腿。' : ''}</p>
        <p>已尝试 {job.pendingHedge.attempts} 次{job.pendingHedge.lastReason ? ' · ' + job.pendingHedge.lastReason : ''}。可暂停后到「风险」使用「双腿一键平衡」。</p>
      </Callout>}
      {paused && !canResume && !canResumeHedge && <Callout tone="warning">请核对账户、委托和持仓，未核实前不能继续执行。</Callout>}
      {paused && canResumeHedge && <Callout tone="warning">自动补对冲已暂停，仍有未对冲残腿 {canResumeHedge.residualQty} 股。可继续等价差补对冲，或到「风险」使用「双腿一键平衡」。</Callout>}
      {batchReview && <Callout tone="error">{reviewBatchHint(state)}</Callout>}
      {review && !unsettled && !batchReview && multiHeld && <Callout tone="error">请先核清全部原单、停下任务并关闭自动保护。若已在外部平掉本组份额，请保留其他组持仓，选择「本组已在外部平仓」。整户已空仓时可在「设置 → 组合管理」交接整户。</Callout>}
      {review && !unsettled && !batchReview && !multiHeld && !isLegacyPair && <Callout tone="error">请核对两腿配比。确认无未决委托后，选择「核实归属并停止」再修复持仓。若已在 CrossEx 平掉全部归属合约，选择「已在外部全平」。</Callout>}
      {review && !unsettled && !multiHeld && !residual.isZero() && <Callout tone="error">本模块有{residual.gt(0) ? '多' : '空'}头残腿 {residual.abs().toFixed()} 股。{showResumeHedge ? '可点击「继续等价差补对冲」等待价差恢复，或' : '可'}在「风险 → 当前持仓情况」中使用「双腿一键平衡」。如已在 CrossEx 人工全平{isLegacyPair ? '三腿' : '全部归属合约'}，确认后选择「已在外部全平」。</Callout>}
      {!routine && (maker && (isMakerTif(pending?.tif) || !!job.ioc) ? <Callout tone={(conflict && !recovering) || review ? 'error' : 'warning'}>
        {pending && !conflict && !review && !recovering && (job.stopRequested || status === 'paused' || status === 'stopped') && <strong>挂单撤销结果待核实</strong>}
        <MakerProgress job={job} state={state} />
      </Callout> : pending && <Callout tone={conflict || review ? 'error' : 'warning'}>
        <p>待查 {pending.symbol ?? VENUE[pending.venue]} {pending.tif ?? (isJobFok(plan.mode, pending) ? 'FOK' : '')} {side[pending.side]} {pending.qty} {pendingUnit}，{isMarketOrder(pending) ? '市价单（无保护限价）' : '限价 ' + pending.price}，原号 {pending.text}，订单号 {state.pendingId ?? '待核实'}。</p>
        <p>{pendingClose ? '已见成交 ' + state.pendingFill + ' ' + pendingUnit + '，仍须按原号复核'
          : state.pendingConflict ? '委托或成交回报冲突，无法确认成交数量，不能结清，请到 CrossEx 核实'
          : state.pendingPositive && state.pendingFill === '0' ? '有成交迹象，数量待核'
            : '已知成交下限 ' + state.pendingFill + ' ' + pendingUnit}。此委托未计入本模块已确认持仓。净敞口待核，核对前请勿重复发送。</p>
      </Callout>)}
      {conflictSlots.length > 0 && <div className="cx-line">
        {conflictSlots.map(slot => {
          const barrier = conflictResolveBarrier(state, vm.now, slot);
          const label = conflictSlots.length === 1
            ? '核实并结清冲突委托'
            : slot === 'pending' ? `核实并结清 ${VENUE[pending!.venue]} 挂单冲突` : `核实并结清 ${VENUE[job.ioc!.venue]} 对冲冲突`;
          return <span key={slot} className="toolbar">
            <button type="button" className="button danger" disabled={locked || Boolean(barrier)}
              onClick={() => void vm.resolveConflict(slot)}>{label}</button>
            {barrier && <small className="cx-warn" role="status">{barrier}</small>}
          </span>;
        })}
      </div>}
      {!recovering && review && pending && state.unknownIocHandoffAfter != null && <div className="cx-line">
        <span>对冲成交结果未知。{stamp(state.unknownIocHandoffAfter)} 起，若已核对原号、撤清挂单并在 CrossEx 平掉本组全部仓位，可申请交接。共享合约须保留其他组份额。</span>
        <button type="button" className="button danger" disabled={locked || !canHandoffConflict(state, vm.now)}
          onClick={() => void vm.handoffConflict()}>对冲结果未知，已全平交接</button>
      </div>}
      {!recovering && allConflicted && state.conflictHandoffAfter != null && <div className="cx-line">
        <span>{stamp(state.conflictHandoffAfter)} 起，若原单无法按终态结清且{multiHeld || state.conflictUid ? '本组份额' : isLegacyPair ? '三腿' : '全部归属合约'}已外部全平至 0 股无挂单，可执行冲突交接。{(multiHeld || state.conflictUid) && '共享合约须保留其他组合份额。'}</span>
        <button type="button" className="button danger" disabled={locked || !canHandoffConflict(state, vm.now)}
          onClick={() => void vm.handoffConflict()}>冲突已在外部全平交接</button>
      </div>}
      {fokArchiveVisible && <div className="cx-line">
        <span>{stamp(state.absentAfter!)} 起可尝试归档。须在委托发出 24 小时内核实从未创建、三腿全空且无挂单。</span>
        <button type="button" className="button danger" disabled={locked || !canArchiveMissing(state, vm.now)}
          onClick={() => void vm.control('archive-missing')}>归档查无委托</button>
      </div>}
      {job.exitTriggered && <strong className="cx-warn">退出条件已触发，恢复后继续只减，不再等待门槛。</strong>}
      {canReadOpeningHistory(job) && <CrossExOpeningHistory
        key={state.sessionScope + ':' + state.bindingVersion + ':' + job.id}
        state={state} jobId={job.id} onExpired={onExpired} />}
      <CrossExTaskOverview job={job} state={state} vm={vm} routine={routine} />
      {plan.exit && <p className="cx-job-message">
        {job.conditionalExit?.trigger ? '已触发 · ' + job.conditionalExit.trigger.reason + ' · ' + stamp(job.conditionalExit.trigger.at)
          : status === 'running' ? '等待条件退出' : '条件退出未触发'}
        {paused && '。本次授权已结束，停止任务后可重新预览。'}
      </p>}
      {remaining && <p className="cx-job-message">本任务剩余 {taskQuantity(remaining.qty)} {unit}，含缓冲所需保证金 {num(remaining.margin, 2)} USDT。</p>}
      <div className="cx-task-info">
        {routine && <span className="cx-task-caution"><Info size={14} aria-hidden="true" />实际敞口待核，请勿重复下单。</span>}
        <span>{!isLegacy ? `对冲成交 ${job.batches} 笔` : maker ? `${formatLegShort(makerSpec)} 已结成交单 ${job.batches} 笔` : job.batches + ' 批'}</span>
        {!routine && recovery === 'generic' && !job.genericRepair?.first && !recovering &&
          <span>{plan.action === 'open' ? '单腿优先补差' : '平仓补差只减仓'}</span>}
        {status === 'running' && <span className="cx-task-deadline">{!unsettled && job.nextAt ? '下次检查 ' + stamp(job.nextAt) + ' · ' : ''}有效至 {stamp(job.validUntil)}</span>}
      </div>
      {!routine && detail !== 'plan' && <div className="cx-line">每批最多 {taskQuantity(plan.slice)} {unit} · 间隔 {plan.intervalSec} 秒{spread ? ` · ${spread.label} ${plan.spreadBps} bp` : ''} · {usesAnyMarketHedge(plan) ? '挂单前滑点 ' : '滑点 '}{plan.slippageBps} bp</div>}
      <div className="cx-task-footer">
        {([['order', '委托详情'], ['plan', '执行参数'], ['log', '任务记录']] as const).map(([key, label]) =>
          <button type="button" key={key} aria-expanded={detail === key} onClick={() => setDetail(detail === key ? null : key)}>
            {label}<ChevronDown size={13} aria-hidden="true" />
          </button>)}
        <small>更新于 {stamp(job.updatedAt)}</small>
      </div>
      {detail && <div className="cx-job-detail">
        {detail === 'order' && <>
          {routine && pending && <p>原号 {pending.text}，订单号 {state.pendingId}，已知成交下限 {state.pendingFill} {pendingUnit}。</p>}
          {!routine && unsettled && <p>当前未决委托和核对方式见上方提示。</p>}
          {(!unsettled || job.lastOrders.length > 0) && <OrderRows rows={job.lastOrders} />}
        </>}
        {detail === 'plan' && <p className="cx-pre">{summary(plan, job.exitTriggered, { portfolio: state.portfolio, recovery, job })}</p>}
        {detail === 'log' && <>
          <p>任务 {job.id}</p>
          <p>创建于 {stamp(job.createdAt)}</p>
          <p>{job.message}</p>
          <MakerStats job={job} />
          {!!job.pushChecks?.length && <section aria-label="委托与私有推送复查记录">
            <strong>委托与私有推送复查记录</strong>
            {job.pushChecks.map((entry, index) => <p key={entry.at + '-' + index}>
              {stamp(entry.at)} · {entry.reason}。{entry.result}{(entry.count ?? 1) > 1 && '（累计 ' + entry.count + ' 次）'}
            </p>)}
          </section>}
        </>}
      </div>}
    </div>
  </section>;
}
