import { isPairCleanlyMatched } from './batch-rules.ts';
import { requireExitWindow } from './conditional-exit.ts';
import { randomUUID } from 'node:crypto';
import { ReadFailure } from './client.ts';
import type { Market } from './market.ts';
import { executionReason, finishOpenCheck, waitForOpen } from './open-retry.ts';
import { koruWaitRisk, onlyMarketIssues } from './pricing.ts';
import type { Runtime } from './execution.ts';
import { D, requireJobWindow, requirePlan, requireTradingPair } from './guards.ts';
import { conflict } from './ledger.ts';
import {
  canAutoResume, closeOrderSide, formatLegShort, fxRateForCoin, koreaPair, isLegacyKoruPair, splitOpenPlan,
  openOrderSide, ownedSymbolMap, quoteCoinOf, resolveMakerLeg, resolvePair, resolveRoleSpecs,
  usesGenericMarketHedge,
} from './pair.ts';
import { computePairPricing, estimatePairBatchUsd, pairWaitRisk } from './pair-pricing.ts';
import { isMakerMode, MAKER_MODES, type Account, type Intent, type Job, type PairConfig, type Plan } from './types.ts';

export type BatchControl = ReturnType<typeof batchControl>;
export type FirstPlan = ReturnType<typeof planFirstOrder>;

export function batchControl(runtime: Runtime, job: Job) {
  const { book, now } = runtime;
  const jobId = job.id;
  const entryFence = runtime.killFence?.() ?? 0;
  const preempted = () => (runtime.killFence?.() ?? 0) !== entryFence;
  let stopSignal = false;
  let wakeWait: (() => void) | undefined;
  const wakePending = () => {
    const fn = wakeWait;
    wakeWait = undefined;
    fn?.();
  };
  const sleepInterruptible = (ms: number) => {
    if (ms <= 0 || stopSignal || preempted() || runtime.stopping()) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (wakeWait === done) wakeWait = undefined;
        resolve();
      };
      wakeWait = done;
      void runtime.pause(ms).then(done, done);
    });
  };
  const prevStopMaker = runtime.stopMaker;
  const myStopMaker = () => {
    stopSignal = true;
    wakePending();
    prevStopMaker?.();
  };
  runtime.stopMaker = myStopMaker;

  const wantStopped = () => runtime.stopping() || preempted() || Boolean(book.state.job?.stopRequested);
  const notRunning = () => wantStopped() || stopSignal || book.state.job?.id !== jobId || book.state.job?.status !== 'running';
  const pair = resolvePair(job.plan);
  const opening = job.plan.action === 'open';
  const closing = !opening;
  const legacyPair = isLegacyKoruPair(pair);
  const waitForMarket = (reason: string, settled = false) => splitOpenPlan(job.plan) && !notRunning() &&
    waitForOpen(runtime, job, entryFence, reason, settled);
  const korea = koreaPair(pair);
  const conditional = !!(job.plan.exit || job.conditionalExit);
  const checkWindow = (account?: Account) => conditional
    ? requireExitWindow(book.state, now(), account) : requireJobWindow(book.state.job!, now());
  const waitForExit = (message: string, fundingCheckAt?: number) => {
    if (notRunning()) return;
    book.update(s => {
      const current = s.job!, at = now();
      current.message = message;
      current.updatedAt = at;
      current.nextAt = Math.min(current.validUntil, at + Math.max(5000, current.plan.intervalSec * 1000));
      if (fundingCheckAt) current.conditionalExit!.fundingCheckAt = fundingCheckAt;
    });
  };
  const recoveryHint = legacyPair ? '请核对并使用一键平衡' : '请核对持仓并改用调仓对齐或手动平仓';
  return {
    jobId, pair, opening, closing, legacyPair, korea, conditional, recoveryHint,
    preempted, wantStopped, notRunning, waitForMarket, checkWindow, waitForExit, sleepInterruptible, wakePending,
    get stopSignal() { return stopSignal; },
    setWake(fn: () => void) { wakeWait = fn; },
    clearWake(fn: () => void) { if (wakeWait === fn) wakeWait = undefined; },
    detach() {
      if (runtime.stopMaker === myStopMaker) runtime.stopMaker = prevStopMaker;
      wakePending();
    },
  };
}

function pauseBeforeOrder(runtime: Runtime, control: BatchControl, error: unknown, reason: string) {
  const { book, now } = runtime;
  const { wantStopped } = control;
  book.update(s => {
    s.inBatch = false;
    s.job!.status = wantStopped() ? 'stopped' : 'paused';
    s.job!.message = executionReason(error, reason);
    finishOpenCheck(s.job!, '中止，' + s.job!.message);
    s.job!.nextAt = null;
    s.job!.updatedAt = now();
  });
}

export function mayStartBatch(runtime: Runtime, control: BatchControl) {
  const { pair, checkWindow } = control;
  try {
    requireTradingPair(pair);
    checkWindow();
    return true;
  } catch (error) {
    pauseBeforeOrder(runtime, control, error, '本次确认已满 24 小时，已暂停');
    return false;
  }
}

export function initialReadFailed(runtime: Runtime, job: Job, control: BatchControl, error: unknown) {
  const { book } = runtime;
  const { conditional, waitForExit, waitForMarket } = control;
  if (conditional && !job.conditionalExit?.trigger && error instanceof ReadFailure && error.transient) {
    waitForExit('等待条件退出 · 账户或行情暂不可用');
    return;
  }
  if (error instanceof ReadFailure && error.transient && waitForMarket(executionReason(error, '账户或行情读取暂时失败'))) return;
  if (book.state.job?.id === control.jobId) pauseBeforeOrder(runtime, control, error, '账户或盘口读取失败，已暂停');
}

export function priceEntry(runtime: Runtime, job: Job, control: BatchControl, freshMarket: Market, account: Account) {
  const { book, now } = runtime;
  const { wantStopped, opening, closing, checkWindow } = control;
  if (book.state.job?.id !== control.jobId) return;
  if (wantStopped()) {
    book.update(s => {
      s.inBatch = false;
      s.job!.status = 'stopped';
      s.job!.message = '任务已停止或被急停抢占，未发单';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return;
  }
  if (book.state.job.status !== 'running' || control.stopSignal) {
    book.update(s => {
      s.inBatch = false;
      if (s.job!.status === 'running') s.job!.status = 'paused';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return;
  }

  try {
    checkWindow(account);
    requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
    if (job.plan.dividendMandate) {
      if (!runtime.checkDividend || (opening && !new D(job.done).isZero())) throw conflict('除息授权不可用或已执行');
      runtime.checkDividend(job.plan, freshMarket, account);
    }
  } catch (error) {
    pauseBeforeOrder(runtime, control, error, '账户或持仓条件未满足，已暂停');
    return;
  }
  if (job.openRetry?.checkAt !== undefined) book.update(s => finishOpenCheck(s.job!, '通过，账户和持仓已核实，继续试算'));
  const ownedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
  const plan = job.exitTriggered && closing ? { ...job.plan, korea: { maxNakedUsd: job.plan.korea?.maxNakedUsd } } : job.plan;
  const pricing = computePairPricing(freshMarket, plan, account, ownedMap, now(), job.done);
  return { plan, ownedMap, pricing };
}

export function checkExitBooks(freshMarket: Market, pair: PairConfig) {
  const { legA, legB } = pair;
  if ([freshMarket.gate, freshMarket.short].some((q, i) => {
    const leg = i ? legB : legA;
    return q.symbol !== leg.symbol || q.venue !== leg.venue || q.halted;
  })) throw conflict('条件退出行情与所选合约不符');
}

export function reserveFirstOrder(
  runtime: Runtime, job: Job, control: BatchControl, freshMarket: Market, account: Account,
  plan: Plan, ownedMap: ReturnType<typeof ownedSymbolMap>, pricing: ReturnType<typeof computePairPricing>,
) {
  const { book, now } = runtime;
  const { pair, wantStopped, opening, legacyPair, waitForMarket, notRunning } = control;
  const { legA, legB } = pair;
  if (pricing.waitForSpread) {
    book.update(s => {
      s.inBatch = false;
      if (wantStopped()) {
        s.job!.status = 'stopped';
        s.job!.nextAt = null;
      } else if (s.job!.status === 'paused' || control.stopSignal) {
        s.job!.status = 'paused';
        s.job!.nextAt = null;
      } else {
        s.job!.message = pricing.errors[0] ?? '当前价差未达目标，等待下一轮复查';
        s.job!.nextAt = now() + job.plan.intervalSec * 1000;
      }
      s.job!.updatedAt = now();
    });
    return { ready: false as const, retry: book.state.job?.status === 'running' ? { retryAfterMs: job.plan.intervalSec * 1000 } : {} };
  }
  const makerMode = isMakerMode(job.plan.mode);
  const makerLeg = resolveMakerLeg(job.plan);
  const marketHedge = usesGenericMarketHedge(plan);
  const readyFirstLimit = makerLeg === 'A' ? pricing.gateLimit : pricing.shortLimit;
  const readySecondQuote = marketHedge
    ? pricing.shortEstimate
    : (makerLeg === 'A' ? pricing.shortLimit : pricing.gateLimit);
  if (pricing.errors.length || !readyFirstLimit || !readySecondQuote) {
    const risk = splitOpenPlan(plan) && onlyMarketIssues(pricing)
      ? (legacyPair
        ? koruWaitRisk(freshMarket, plan, account, job.done, job.startOwned)
        : pairWaitRisk(freshMarket, plan, account, ownedMap, job.done))
      : undefined;
    if (!risk && onlyMarketIssues(pricing) && waitForMarket(pricing.errors[0])) return { ready: false as const };
    book.update(s => {
      s.inBatch = false;
      s.job!.status = wantStopped() ? 'stopped' : 'paused';
      s.job!.message = risk ?? pricing.errors[0] ?? '报价或账户条件未满足，已暂停';
      const tail = pricing.tailMinimum, current = s.job!;
      if (tail && current.status === 'paused' && current.autoResume && canAutoResume(current.plan) &&
          current.done === job.done && !current.pending && !current.ioc && !current.pendingHedge &&
          !current.genericRepair && !current.hedgeCheck && !s.rebalance?.pending && isPairCleanlyMatched(s, pair)) {
        delete current.autoResume;
        current.message = `两腿已配平，已完成 ${current.done}/${plan.qty}，${tail.leg} 腿剩余 ${tail.qty} 低于当前最小量 ${tail.minimum}，已暂停自动续跑`;
      }
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { ready: false as const };
  }

  if (notRunning()) {
    if (book.state.job?.id === control.jobId) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
    }
    return { ready: false as const };
  }

  let releaseQuota: (() => void) | void = undefined;
  // L205 配额检查与预留（仅开仓）
  if (opening && runtime.checkL205BeforeOpen) {
    try {
      runtime.priceRisk?.(pricing, freshMarket, account);
      const fxAStr = fxRateForCoin(quoteCoinOf(legA.symbol), account.assetPrices);
      const fxBStr = fxRateForCoin(quoteCoinOf(legB.symbol), account.assetPrices);
      const totalEstUsd = estimatePairBatchUsd(pair, pricing.next, freshMarket.gate.mark, freshMarket.short.mark, fxAStr, fxBStr);
      if (totalEstUsd === null) throw conflict('L205 配额预留名义金额须为正有限数');
      releaseQuota = runtime.checkL205BeforeOpen(job.plan, totalEstUsd, true);
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = error instanceof Error ? error.message : 'L205 配额或隔离检查未通过，已暂停';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return { ready: false as const };
    }
  }
  return { ready: true as const, makerMode, makerLeg, marketHedge, readyFirstLimit, releaseQuota };
}

export function planFirstOrder(
  job: Job, control: BatchControl, plan: Plan, ownedMap: ReturnType<typeof ownedSymbolMap>,
  pricing: ReturnType<typeof computePairPricing>, ready: Extract<ReturnType<typeof reserveFirstOrder>, { ready: true }>,
) {
  const { pair, opening, closing } = control;
  const { makerMode, makerLeg, marketHedge, readyFirstLimit } = ready;
  const batchId = randomUUID();
  const { makerSpec: firstLeg, hedgeSpec: secondLeg } = resolveRoleSpecs(pair, makerLeg);
  const firstQty = makerLeg === 'A' ? pricing.next : pricing.nextB!;
  const plannedFirst = new D(firstQty);
  const plannedSecond = new D(makerLeg === 'A' ? pricing.nextB! : pricing.next);
  const preOwnedMap = { ...ownedMap };
  const preOwnedFirst = new D(preOwnedMap[firstLeg.symbol] ?? '0').abs();
  const preOwnedSecond = new D(preOwnedMap[secondLeg.symbol] ?? '0').abs();
  const firstLimit = readyFirstLimit;
  const firstSide = opening ? openOrderSide(firstLeg.side) : closeOrderSide(firstLeg.side);
  const secondSide = opening ? openOrderSide(secondLeg.side) : closeOrderSide(secondLeg.side);
  const firstLabel = formatLegShort(firstLeg);
  const secondLabel = formatLegShort(secondLeg);
  const intentFirst: Intent = {
    venue: firstLeg.venue,
    symbol: firstLeg.symbol,
    side: firstSide,
    qty: firstQty,
    price: firstLimit,
    reduceOnly: closing,
    orderType: 'LIMIT',
    tif: makerMode ? MAKER_MODES[job.plan.mode as 'maker' | 'rpi'].tif : 'FOK',
    text: makerMode ? `cx-${job.plan.mode === 'rpi' ? 'r' : 'm'}-${batchId}` : `cx-f-${batchId}`,
  };
  return {
    plan, pricing, ownedMap, batchId, makerMode, makerLeg, marketHedge, firstLeg, secondLeg, firstSide, secondSide,
    plannedFirst, plannedSecond, preOwnedMap, preOwnedFirst, preOwnedSecond, firstLimit, firstLabel, secondLabel, intentFirst,
  } as const;
}
