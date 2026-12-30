import { disarmAdl } from './adl.ts';
import { inferPendingHedge, transition } from './execution.ts';
import { computePairPricing, estimatePairBatchUsd } from './generic-exec.ts';
import { hasAsterLeg } from './aster-rules.ts';
import { D, parsePlan, requireOwned, requirePlan } from './guards.ts';
import { confirmKoruHedge } from './koru-basis.ts';
import { conflict, makerCloseReview, type Ledger, type Book } from './ledger.ts';
import type { Market, MarketFeed } from './market.ts';
import { fxRateForCoin, isLegacyExecution, isLegacyKoruPair, ownedSymbolMap, quoteCoinOf, resolvePair, supportsMinSpread } from './pair.ts';
import { pricePlan } from './pricing.ts';
import { isFokMode, type Account, type Job } from './types.ts';
import type { GuardL205, ServiceClient } from './service-access.ts';
import type { Accept, ExecutionConfirmation } from './service-command.ts';
import type { ResumePolicy } from './service-start.ts';

interface JobControl {
  book: Book;
  now(): number;
  body: Record<string, unknown>;
  s: Ledger;
  job: Job;
  readonly working: boolean;
  confirmation: ExecutionConfirmation;
  guardL205Open: GuardL205;
  accept: Accept;
  assertNotPreempted(): void;
}

export function closeReviewGuard(book: Book, s: Ledger, body: Record<string, unknown>, jobId: string) {
  // An earlier request can arrive after a late fill has already revoked the job.
  // Only the revision seen while reviewing that conflict may discharge it.
  return () => {
    if ((makerCloseReview(s.closeReview) || makerCloseReview(book.state.closeReview)) &&
        (body.revision !== book.revision || book.state.job?.id !== jobId || s.closeReview !== book.state.closeReview)) {
      throw conflict('账户或任务状态已变化，请刷新后重新确认');
    }
  };
}

export function editPausedPlan(
  control: JobControl, { market, client, connected }: { market: MarketFeed; client: ServiceClient; connected(): void },
) {
  const { book, now, job, s, body, confirmation, assertNotPreempted, guardL205Open, accept } = control;
  const { confirmMode, confirmMakerLeg, confirmHedgeOrderType } = confirmation;
  const jobId = job.id;
  const requirePaused = () => {
    const cur = book.state;
    if (control.working || cur.inBatch || cur.job?.id !== jobId || cur.job?.status !== 'paused' ||
        cur.job.stopRequested || cur.job.pending || cur.job.ioc || cur.job.pendingHedge || cur.job.hedgeCheck ||
        cur.pendingConflict || cur.iocEvidence?.pendingConflict || cur.rebalance?.pending || cur.leverage) {
      throw conflict('仅可修改已暂停且委托、持仓均已核清的任务');
    }
    if (body.revision !== book.revision || body.bindingVersion !== cur.bindingVersion ||
        body.uid !== cur.binding?.uid || body.remaining !== new D(cur.job.plan.qty).minus(cur.job.done).toFixed()) {
      throw conflict('暂停后账户或任务已变化，请重新核对');
    }
  };
  requirePaused();
  confirmMode(job.plan.mode);
  confirmMakerLeg(job.plan);
  confirmHedgeOrderType(job.plan);
  const { qty, slice, intervalSec, spreadBps, slippageBps } = body;
  // 本金来自账户回报，可能超出表单精度。只采纳本次允许编辑的五个字段。
  const parsed = parsePlan({ ...job.plan, capital: '0', qty, slice, intervalSec, spreadBps, slippageBps });
  const plan = { ...job.plan, qty: parsed.qty, slice: parsed.slice, intervalSec: parsed.intervalSec,
    spreadBps: parsed.spreadBps, slippageBps: parsed.slippageBps };
  if (!new D(plan.qty).gt(job.done)) throw conflict('新总量须大于已完成数量，如需结束请停止任务');
  const pair = resolvePair(plan);
  if (!supportsMinSpread(pair) && !new D(plan.spreadBps).eq(job.plan.spreadBps)) {
    throw conflict('名义额或同向组合不支持修改最低价差');
  }
  function read() {
    return Promise.all([
      !isLegacyKoruPair(pair) && market.readPair ? market.readPair(pair, true) : market.read(plan.short, true),
      client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
    ]);
  }
  function save(quotes: Market, account: Account) {
    assertNotPreempted();
    requirePaused();
    connected();
    const at = now(), base = job.startOwned ?? '0';
    requirePlan(book.state, account, plan, at, job.done, base);
    const pricing = isLegacyExecution(plan)
      ? pricePlan(quotes, plan, at, account, job.done, base)
      : computePairPricing(quotes, plan, account, ownedSymbolMap(s.owned, s.ownedBySymbol), at, job.done);
    if (pricing.errors.length && !pricing.waitForSpread) throw conflict(pricing.errors.join('；'));
    if (plan.action === 'open') {
      const amount = estimatePairBatchUsd(pair, pricing.next, pricing.gateLimit ?? pricing.shortEstimate,
        pricing.shortLimit ?? pricing.shortEstimate, fxRateForCoin(quoteCoinOf(pair.legA.symbol), account.assetPrices),
        fxRateForCoin(quoteCoinOf(pair.legB.symbol), account.assetPrices));
      guardL205Open(plan.short, amount, false, pair);
    }
    const message = '任务参数已保存，仍处于暂停状态。请核对剩余数量后确认继续。';
    return accept({ message, jobId: job.id }, draft => {
      draft.job!.plan = plan;
      delete draft.job!.autoResume;
      draft.job!.updatedAt = at;
      draft.job!.message = message;
    });
  }
  return { read, save };
}

export function resumeHedge(
  { book, now, job, s, body, working, confirmation, assertNotPreempted, guardL205Open, accept }: JobControl,
  allowAutoResume: ResumePolicy, resetHedge: () => void,
) {
  const { confirmMode, confirmHedgeOrderType } = confirmation;
  if (working || job.pending || job.ioc || job.stopRequested || !['paused', 'review'].includes(job.status)) {
    throw conflict('当前状态不能继续等价差补对冲');
  }
  if (!isLegacyExecution(job.plan)) {
    throw conflict('当前执行模式不支持自动等价差补对冲，请使用一键平衡或核对后处理');
  }
  confirmMode(job.plan.mode);
  confirmHedgeOrderType(job.plan);
  return (account: Account) => {
    assertNotPreempted();
    requireOwned(s, account, now());
    const inferred = inferPendingHedge(s, now());
    if (!inferred) throw conflict('未找到可续补对冲的残腿或首腿均价记录，请使用一键平衡处理');
    const unhedged = new D(inferred.gateFilled).minus(inferred.hedgedQty).toFixed();
    if (body.uid !== account.uid || body.residualQty !== unhedged) {
      throw conflict('账户或未对冲残腿股数已变化，请重新核对');
    }
    if (body.revision !== book.revision) throw conflict('任务状态已变化，请重新确认继续补对冲');
    if (job.plan.action === 'open') {
      if (s.leverage) throw conflict('杠杆变更结果待核对');
      if (account.openBlocked) throw conflict(account.openBlocked);
      if (!new D(job.plan.shortLeverage).eq(account.leverage[job.plan.short])) {
        throw conflict('空腿实际杠杆已变化，请先核对杠杆或改用一键平衡');
      }
      if (isFokMode(job.plan.mode) && new D(job.done).plus(unhedged).lt(job.plan.qty) &&
          !new D(job.plan.gateLeverage).eq(account.leverage.GATE)) {
        throw conflict('Gate 实际杠杆已变化，请先核对杠杆或改用一键平衡');
      }
      guardL205Open(job.plan.short, null, false, undefined, undefined, 'hedge');
    }
    const at = now();
    const msg = '已恢复自动等待价差补对冲（待补 ' + unhedged + ' 股，Gate 均价 ' + inferred.gateAvgPrice + '）';
    resetHedge();
    return accept({ message: msg, jobId: job.id }, draft => {
      draft.inBatch = true;
      draft.job!.pendingHedge = { ...inferred, consecutiveRejects: 0, manual: true };
      draft.job!.status = 'running';
      draft.job!.message = msg;
      draft.job!.nextAt = at;
      draft.job!.validUntil = at + 86_400_000;
      draft.job!.updatedAt = at;
      confirmKoruHedge(draft, account);
      allowAutoResume(draft);
    });
  };
}

export function pauseRecovery({ job, accept, now }: JobControl) {
  const message = '已停止自动恢复，请核对委托和两腿后继续';
  return accept({ message, jobId: job.id }, draft => {
    disarmAdl(draft, '任务已暂停或停止，请人工核查 ADL');
    delete draft.job!.autoResume;
    draft.job!.message = message;
    draft.job!.updatedAt = now();
  });
}

export function prepareJobTransition(
  control: JobControl, action: unknown, requireCloseReview: () => void, allowAutoResume: ResumePolicy,
) {
  const { book, now, job, s, body, working, confirmation, assertNotPreempted, guardL205Open, accept } = control;
  const resume = action === 'resume';
  const genericReviewStop = action === 'stop' && job.status === 'review' && !isLegacyExecution(job.plan);
  if (resume ? (working || s.inBatch || job.status !== 'paused' || job.stopRequested)
    : action === 'pause' ? job.status !== 'running'
      : action !== 'stop' || (!['running', 'paused'].includes(job.status) && !genericReviewStop)) throw conflict('当前状态不能执行此操作');
  function checkStopRead() {
    requireCloseReview();
    if (control.working || s.inBatch || job.pending || job.ioc || s.rebalance?.pending) {
      throw conflict('请先核清在途批次、未决委托和残腿');
    }
  }
  function verifyStop(account: Account) {
    assertNotPreempted();
    requireCloseReview();
    const cur = book.state;
    if (cur.job?.id !== job.id || cur.job.status !== 'review' || cur.inBatch || cur.job.pending || cur.job.ioc || cur.rebalance?.pending) {
      throw conflict('任务已变化，请刷新');
    }
    requireOwned(cur, account, now());
  }
  function prepareResume() {
    const { confirmMode, confirmMakerLeg, confirmHedgeOrderType } = confirmation;
    confirmMode(job.plan.mode);
    confirmMakerLeg(job.plan);
    confirmHedgeOrderType(job.plan);
    const pair = resolvePair(job.plan);
    const aster = hasAsterLeg(pair);
    return { pair, aster };
  }
  function verifyResume(account: Account, checkRules: () => void) {
    assertNotPreempted();
    if (body.uid !== account.uid || body.remaining !== new D(job.plan.qty).minus(job.done).toFixed()) {
      throw conflict('账户或剩余股数已变化，请重新核对');
    }
    if (body.revision !== book.revision) throw conflict('暂停后任务已变化，请重新确认继续执行');
    checkRules();
    requirePlan(s, account, job.plan, now(), job.done, job.startOwned ?? '0');
    if (job.plan.action === 'open') guardL205Open(job.plan.short, null, false, resolvePair(job.plan));
  }
  function apply() {
    const waitingHedge = Boolean(job.pendingHedge);
    const stopWhilePendingHedge = action === 'stop' && waitingHedge;
    const status = resume ? 'running' : action === 'pause' ? 'paused' : stopWhilePendingHedge ? 'review' : 'stopped';
    const message = resume
      ? '已恢复，将重新检查两腿'
      : action === 'pause'
        ? (waitingHedge && !job.pending && !job.ioc ? '已暂停自动补对冲，仍有残腿，可继续等价差补对冲或使用一键平衡' : '已暂停，在途批次仍须核对')
        : (stopWhilePendingHedge
          ? '已停止自动补对冲，仍有残腿，请使用一键平衡或核对后处理'
          : genericReviewStop
            ? '已核实持仓并停止待核任务，保留已核准归属持仓，可继续调仓、平仓或外部全平交接'
            : '已停止，在途批次仍须核对');
    return accept({ message, jobId: job.id }, draft => {
      if (!resume) disarmAdl(draft, '任务已暂停或停止，请人工核查 ADL');
      if (action === 'stop') {
        if (genericReviewStop && status === 'stopped') delete draft.closeReview;
        draft.job!.stopRequested = true;
        if (draft.rebalance?.config.enabled) draft.rebalance.config.enabled = false;
      }
      transition(draft, status, message, now());
      // 撤销续跑不撤销本批已落盘的原仓依据。已发首腿仍须按原号核实，并核对保护价内的即时对冲。
      if (!resume && draft.inBatch && draft.job!.autoResume?.koruBasis) {
        draft.job!.koruPlanBasis = draft.job!.autoResume.koruBasis;
      }
      delete draft.job!.autoResume;
      if (resume) {
        delete draft.job!.openRetry;
        draft.job!.nextAt = now();
        draft.job!.validUntil = now() + 86_400_000;
        allowAutoResume(draft, body);
      }
    });
  }
  return { genericReviewStop, resume, checkStopRead, verifyStop, prepareResume, verifyResume, apply };
}
