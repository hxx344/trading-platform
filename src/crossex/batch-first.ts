import { MAX_GENERIC_REPRICES } from './batch-rules.ts';
import { batchPositions, POSITION_REVIEW } from './batch-positions.ts';
import { requireExitWindow } from './conditional-exit.ts';
import { rejectPause } from './entry-rejects.ts';
import { ContractError } from '../contracts.ts';
import {
  isFatalOrderRejection, LIGHTER_ORDER_LIMIT, LIGHTER_ORDER_LIMIT_MESSAGE, NON_FATAL_REJECTION, OrderRejected,
  POST_ONLY_REJECTION,
} from './client.ts';
import { executionReason, logCheck } from './open-retry.ts';
import type { Market } from './market.ts';
import type { Runtime } from './execution.ts';
import { D, requireJobWindow, requirePlan } from './guards.ts';
import { conflict } from './ledger.ts';
import { canAutoResume, hasContinuousReprice, splitOpenPlan, ownedSymbolMap, pairKey } from './pair.ts';
import { MAKER_TTL_MS, type Account, type CrossExClient, type Job, type Order } from './types.ts';
import type { FirstPlan, BatchControl } from './batch-entry.ts';
import { type SeenTradeFact, STRICT_TRADE_ID } from './batch-push.ts';
import type { MakerReads, MakerMonitor } from './batch-maker.ts';
import type { SubmissionOptions } from './batch-orders.ts';
import { type MakerReceipts, confirmedMakerCancel } from './batch-terminal.ts';

const GENERIC_REPOST_MS = 500;

// 入账后仅用本批已见的逐笔对迟到推送去重。缺失和冲突不补猜。
export function firstSubmission(
  runtime: Runtime, job: Job, control: BatchControl, first: FirstPlan, reads: MakerReads,
  monitor: MakerMonitor, account: Account, freshMarket: Market, positionsChanged: (account: Account) => boolean,
) {
  const { book, now, market } = runtime;
  const { korea, conditional, opening, closing, pair, notRunning, sleepInterruptible } = control;
  const { legA, legB } = pair;
  const { plan, makerMode, batchId, pricing, ownedMap } = first;
  const { initialLink, initialVersion } = reads;
  const { state, link, live, events, refreshCancelBy, checkAsset, ruleRevoked } = monitor;
  if (korea && closing && (plan.korea?.exitDiscountBps != null || plan.korea?.takeProfitUsd != null)) {
    book.update(s => { s.job!.exitTriggered = true; });
  }
  let quoteExpired = false;
  const seenFirstTrades = new Map<string, SeenTradeFact>();
  let incompleteFirstTrades = false;
  const receipts: MakerReceipts | undefined = makerMode && (splitOpenPlan(job.plan) || hasContinuousReprice(job))
    ? { live } : undefined;
  function guard() {
    if (notRunning() || state.streamLost || state.reprice || (link && (link !== initialLink || runtime.link !== link ||
        link.version !== initialVersion || !link.ws.alive || link.binding !== book.state.bindingVersion ||
        link.ws.uid !== book.state.binding?.uid)) || (initialLink && !link)) {
      throw conflict('任务已暂停、停止或被急停抢占，取消发单');
    }
    if (positionsChanged(account)) throw conflict(POSITION_REVIEW);
    if (conditional) requireExitWindow(book.state, now(), account, true);
    requireJobWindow(book.state.job!, now());
    requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
    if (job.plan.dividendMandate) runtime.checkDividend!(job.plan, freshMarket, account);
    quoteExpired = now() >= pricing.expiresAt;
    if (quoteExpired || market.isBookCurrent?.(freshMarket.gate) === false
      || market.isBookCurrent?.(freshMarket.short) === false) throw conflict('首腿发送条件失效');
  }
  function options(): SubmissionOptions {
    return {
      receipts, events,
      onBeforeSettle(pendingTrades, terminal) {
        for (const fact of Object.values(pendingTrades)) {
          if (!fact.tradeId || !STRICT_TRADE_ID.test(fact.tradeId) || !fact.filled || !fact.tradePrice ||
              fact.at == null || (fact.orderId && fact.orderId !== terminal.id)) {
            incompleteFirstTrades = true;
            continue;
          }
          const prev = seenFirstTrades.get(fact.tradeId);
          if (prev) {
            if (!new D(prev.filled).eq(fact.filled) || !new D(prev.price).eq(fact.tradePrice) || prev.at !== fact.at) {
              incompleteFirstTrades = true;
            }
          } else {
            seenFirstTrades.set(fact.tradeId, { filled: fact.filled, price: fact.tradePrice, at: fact.at });
          }
        }
      },
      start: job.autoResume?.generic === true && job.autoResume.until === job.validUntil && canAutoResume(plan) ? {
        batch: batchId, binding: book.state.bindingVersion, until: job.validUntil, pair: pairKey(pair),
        positions: batchPositions(account, job, batchId, book.state.bindingVersion, runtime),
        beforeA: ownedMap[legA.symbol] ?? '0', beforeB: ownedMap[legB.symbol] ?? '0', beforeDone: job.done,
        maxA: pricing.next, maxB: pricing.nextB!, hedged: '0', reduced: '0', reductions: 0,
        priorReductions: job.autoResume.done === job.done ? job.autoResume.reduces ?? 0 : 0,
      } : undefined,
      ...(makerMode ? { waitMs: Math.min(MAKER_TTL_MS, (job.plan.korea?.maxNakedSec ?? 45) * 1000) } : {}),
      cancelBy: conditional ? book.state.job!.validUntil : opening && (korea ? plan.korea : link) ? pricing.expiresAt : undefined,
      refreshCancelBy, checkAsset: refreshCancelBy && plan.mode === 'maker' && splitOpenPlan(plan) ? checkAsset : undefined,
      assetPending: () => state.asset !== undefined, assetChecks: state.assetChecks,
      cancelReason: () => {
        if (notRunning() || now() >= job.validUntil) return 'stop';
        if (state.streamLost) return 'disconnect';
        if (book.evidence.pendingConflict || book.evidence.pendingIdentityConflict) return 'evidence';
        if (book.evidence.pendingPositive) return 'fill';
        if (ruleRevoked()) return 'market';
        if (state.reprice) return state.reprice;
        if (now() >= state.liveCancelBy) return 'expired';
        return book.state.pendingAt !== null && now() >= book.state.pendingAt + MAKER_TTL_MS ? 'ttl' : 'unknown';
      },
      repricing: () => {
        if (opening && (korea ? plan.korea : link) && !notRunning() && now() >= state.liveCancelBy) state.reprice ??= 'expired';
        return !!state.reprice;
      },
      firstCheck: korea ? { beforeA: ownedMap[legA.symbol] ?? '0', beforeB: ownedMap[legB.symbol] ?? '0',
        maxA: pricing.next, targetB: pricing.nextB! } : undefined,
      shouldStop: () => notRunning() || !!state.reprice || state.streamLost || ruleRevoked(),
      sleep: sleepInterruptible,
    };
  }
  function beginHedge(orderFirst: Order) {
    const postFirstOwnedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    state.hedgeGuardCtx = {
      account: null,
      ownedMap: postFirstOwnedMap,
      firstOrder: orderFirst,
      requiredMargin: state.currentPricing.requiredMargin,
      seenTrades: seenFirstTrades,
      incompleteTrades: incompleteFirstTrades,
    };
    return state.hedgeGuardCtx;
  }
  return { guard, options, beginHedge, receipts, get quoteExpired() { return quoteExpired; } };
}

export function firstFailed(
  runtime: Runtime, job: Job, control: BatchControl, firstLabel: string, quoteExpired: boolean, error: unknown,
) {
  const { book, now } = runtime;
  const { wantStopped, waitForMarket } = control;
  if (quoteExpired && (error instanceof OrderRejected || error instanceof ContractError) &&
      waitForMarket('临发盘口已过期', error instanceof OrderRejected)) return;
  if (error instanceof OrderRejected && error.marketMiss && waitForMarket(error.message, true)) return;
  if (!book.state.job?.pending && !book.state.inBatch) {
    // 发单前守卫或客户端构造失败（未落盘 pending）-> 按当前控制态暂停/停止，绝不误入 review 或翻回 running
    book.update(s => {
      s.inBatch = false;
      s.job!.status = wantStopped() ? 'stopped' : 'paused';
      s.job!.message = executionReason(error, '发送前校验未通过，已暂停');
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return;
  }
  if (error instanceof OrderRejected && !book.state.job?.pending) {
    book.update(s => {
      const stopped = wantStopped();
      const paused = s.job!.status === 'paused' || control.stopSignal || splitOpenPlan(job.plan) || isFatalOrderRejection(error.message);
      const nextStatus = stopped ? 'stopped' : paused ? 'paused' : 'running';
      s.inBatch = false;
      s.job!.status = nextStatus;
      if (s.job!.message !== POSITION_REVIEW) s.job!.message = error.message;
      s.job!.nextAt = nextStatus === 'running' ? now() + job.plan.intervalSec * 1000 : null;
      s.job!.updatedAt = now();
    });
    return;
  }
  book.update(s => {
    s.job!.status = 'review';
    s.job!.message = executionReason(error, `${firstLabel} 结果待核对，已停止追加`);
    logCheck(s.job!, now(), s.job!.message, '首腿待核，按原号复查');
    s.job!.nextAt = null;
    s.job!.updatedAt = now();
  });
  return;
}

export function finishEmptyFirst(
  runtime: Runtime, job: Job, control: BatchControl, firstLabel: string, api: CrossExClient,
  monitor: MakerMonitor, orderFirst: Order, receipts?: MakerReceipts,
) {
  const { book, now } = runtime;
  const { waitForMarket, wantStopped, korea } = control;
  const { state, link } = monitor;
  // 到期先撤后查可能直接读到终态。仅在零成交核清后允许重新定价。
  const confirmed = receipts && !receipts.uncertain && receipts.accepted === orderFirst.id;
  if (confirmed && orderFirst.status === 'REJECT' && orderFirst.makerZero === 'touch' &&
      waitForMarket(POST_ONLY_REJECTION, true)) return;
  const normalCancel = confirmedMakerCancel(orderFirst, receipts);
  const rejectedFirst = (orderFirst.status === 'REJECT' || orderFirst.status === 'FAIL') &&
    orderFirst.rejection !== NON_FATAL_REJECTION;
  book.update(s => {
    const stopped = wantStopped();
    const paused = s.job!.status === 'paused' || control.stopSignal || state.streamLost ||
      rejectedFirst || isFatalOrderRejection(orderFirst.rejection) || (!!receipts && !normalCancel);
    if (korea) delete s.job!.hedgeCheck;
    if ((korea || link) && !state.reprice) s.job!.chaseCount = 0;
    const nextStatus = stopped ? 'stopped' : paused ? 'paused' : 'running';
    const detail = orderFirst.rejection && nextStatus !== 'running' ? orderFirst.rejection : orderFirst.status;
    s.inBatch = false;
    s.job!.status = nextStatus;
    s.job!.message = nextStatus === 'running'
      ? `${firstLabel} 未成交（${orderFirst.status}），等待下一批`
      : `${firstLabel} 未成交（${detail}），任务已${nextStatus === 'stopped' ? '停止' : '暂停'}`;
    if (orderFirst.rejectionCode === LIGHTER_ORDER_LIMIT) s.job!.message = LIGHTER_ORDER_LIMIT_MESSAGE;
    else if (state.streamLost) s.job!.message = 'WS 中断，已核清撤单，请重新确认';
    else if (state.reprice && nextStatus === 'running') s.job!.message = '盘口变化，已核清撤单，等待重挂';
    else if (state.reprice && nextStatus === 'paused' && (s.job!.chaseCount ?? 0) > MAX_GENERIC_REPRICES) {
      s.job!.message = '连续追价已达上限，请复核';
    }
    if (nextStatus === 'paused') s.job!.message = rejectPause(s.job!) ?? s.job!.message;
    const at = now();
    let delay = state.reprice ? GENERIC_REPOST_MS : job.plan.intervalSec * 1000;
    if (state.reprice && normalCancel && receipts?.acceptedAt !== undefined && receipts.live() && hasContinuousReprice(s.job!)) {
      // Count time already spent resting and confirming cancellation. Keep
      // the full gap between orders even on an instantaneous round trip.
      delay = Math.max(0, GENERIC_REPOST_MS - Math.max(0, at - receipts.acceptedAt), api.readBackoff?.() ?? 0);
    }
    s.job!.nextAt = nextStatus === 'running' ? at + delay : null;
    s.job!.updatedAt = now();
  });
}
