// 通用双腿跨所全仓定价与执行模块（覆盖非 legacy KORU 1:1 组合，如 BN KORU 空 + HL/Gate/BN/OKX EWY 多 1:3 等已开放交易的永续）。
// 严格保留资金安全底线：发单前落盘意图、按原号核对、平仓强制 reduceOnly、FX 折算缺失 fail-closed、未知结果禁盲重发。
import { evaluateExit, negativeFunding, requireExitOwnership, requireRemainingIdentity } from './conditional-exit.ts';
import { EXIT_DAY } from './exit-conditions.ts';
import { ContractError } from '../contracts.ts';
import { OrderRejected } from './client.ts';
import { executionRead, type Market } from './market.ts';
import { executionReason, logCheck, openReadCheck, readBatchInputs } from './open-retry.ts';
import { onlyMarketIssues } from './pricing.ts';
import { disputedFirstMessage, hasPrivateRead, HEDGE_DISPUTE } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, requireOwned, requirePlan } from './guards.ts';
import { conflict, type Book } from './ledger.ts';
import { signedFactor } from './pair.ts';
import { computePairPricing } from './pair-pricing.ts';
import type { SettledOrder } from './rpi.ts';
import { isMakerMode, type Account, type CrossExClient, type Order } from './types.ts';
import {
  batchControl, mayStartBatch, initialReadFailed, priceEntry, checkExitBooks, reserveFirstOrder, planFirstOrder,
} from './batch-entry.ts';
import { bufferMakerReads, observeFirstOrder } from './batch-maker.ts';
import { firstSubmission, firstFailed, finishEmptyFirst } from './batch-first.ts';
import { POSITION_REVIEW, verifyBatchPositions, watchFirstPositions } from './batch-positions.ts';
import { submitAndWait } from './batch-orders.ts';
import { closePositions, finishHedge, hedgeSnapshot, hedgeSubmission } from './batch-hedge.ts';
import { priceHedge, reviewHedge } from './batch-hedge-pricing.ts';
import { readAccountAfterGenericSettled, hedgeCloseFence } from './batch-settlement.ts';

export { isPairCleanlyMatched, MAX_GENERIC_REPRICES, type GenericRepair } from './batch-rules.ts';
export { MAX_GENERIC_REPAIR_SLICES, MAX_ROUTER_FAILURES } from './batch-budget.ts';
export { repairGenericResidual, RepairDepthError } from './batch-repair.ts';
export {
  readAccountAfterGenericSettled, executeAcceptedGenericBalance, reconcileGenericPending, reconcileGenericAccount,
} from './batch-settlement.ts';
export {
  computeLegATargetQty, computeLegBTargetQty, computePairPricing, estimatePairBatchUsd, pickTierForNotional, qtyForPairAmount,
} from './pair-pricing.ts';

/** 通用双腿批次执行（支持双 FOK 及普通 Maker/RPI + IOC）。 */
export async function executePairBatch(runtime: Runtime): Promise<{ retryAfterMs?: number }> {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  if (job.pending || job.ioc) {
    book.update(s => {
      s.inBatch = true;
      s.job!.status = 'review';
      s.job!.message = '存在未决委托，请先核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  }
  const control = batchControl(runtime, job);
  const { pair, opening, closing, conditional, korea, notRunning, wantStopped, checkWindow, waitForExit, recoveryHint } = control;
  const reads = bufferMakerReads();
  let releaseQuota: (() => void) | void = undefined;
  let firstLegFilled = false;
  try {
    if (!mayStartBatch(runtime, control)) return {};
    const positionsChanged = watchFirstPositions(runtime, job);
    let api: CrossExClient, freshMarket: Market, account: Account;
    // Both initial orders use reduceOnly: closing. Keep full data for conditional and special plans.
    const execution = conditional ? undefined : executionRead(job.plan, closing);
    const readPairMarket = () => market.readPair ? market.readPair(pair, true,
      !!job.plan.exit?.negativePeriods && !job.conditionalExit?.trigger && !firstLegFilled, execution) : market.read(job.plan.short, true);
    try {
      if (!job.plan.dividendMandate && isMakerMode(job.plan.mode)) {
        await runtime.prepareMaker?.();
        reads.capture(runtime);
      }
      api = client();
      [freshMarket, account] = await readBatchInputs(job, readPairMarket(), api.account(undefined, openReadCheck(runtime)), book.state);
    } catch (error) {
      if (!notRunning() && positionsChanged()) return {};
      initialReadFailed(runtime, job, control, error);
      return {};
    }
    if (!notRunning() && positionsChanged(account)) return {};
    const entry = priceEntry(runtime, job, control, freshMarket, account);
    if (!entry) return {};
    const { plan, ownedMap } = entry;
    let { pricing } = entry;

    // 条件退出须在分页后重新绑定现场。以下等待点与普通批次共用当前调用栈。
    try {
      checkWindow(account);
      if (conditional) checkExitBooks(freshMarket, pair);
      if (conditional && !job.conditionalExit?.trigger) {
        if (onlyMarketIssues(pricing) && !pricing.waitForSpread) {
          waitForExit('等待条件退出 · ' + pricing.errors[0]);
          return {};
        }
        if (!pricing.errors.length || pricing.waitForSpread) {
          if (!runtime.portfolioScope || !job.plan.exit || !job.conditionalExit) throw conflict('条件退出授权缺失');
          const revision = book.revision;
          const check = () => {
            if (book.revision !== revision || notRunning() || book.blocked || now() >= pricing.expiresAt ||
                market.isBookCurrent?.(freshMarket.gate) === false || market.isBookCurrent?.(freshMarket.short) === false) {
              throw conflict('条件退出核对期间账户或盘口已变化');
            }
          };
          const decision = await evaluateExit(book, runtime.portfolioScope, account, freshMarket, pricing, api, now, check);
          if (notRunning() || book.revision !== revision) return {};
          checkWindow(account);
          if (!decision.reason || now() >= pricing.expiresAt) {
            waitForExit(decision.message ?? '条件退出核对时盘口已过期，等待新报价', decision.fundingCheckAt);
            return {};
          }
          if (decision.history) {
            // Funding pagination may outlive the private position snapshot. Rebind the
            // trigger and the first order to the same post-read positions and books.
            try {
              [freshMarket, account] = await readBatchInputs(job, readPairMarket(), api.account(undefined, openReadCheck(runtime)), book.state);
            } catch (err) {
              if (notRunning() || book.revision !== revision) return {};
              throw err;
            }
            if (notRunning() || book.revision !== revision) return {};
            checkWindow(account);
            requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
            requireExitOwnership(book, runtime.portfolioScope, pair, account);
            checkExitBooks(freshMarket, pair);
            pricing = computePairPricing(freshMarket, plan, account, ownedMap, now(), job.done);
            if ((pricing.errors.length && !pricing.waitForSpread) || now() >= pricing.expiresAt ||
                !negativeFunding(decision.history, freshMarket, account, pair, job.plan.exit.negativePeriods!, now())) {
              waitForExit('查账后的资金费、账户或盘口待核', decision.fundingCheckAt);
              return {};
            }
          }
          check();
          const at = now(), reason = decision.reason;
          book.update(s => {
            const current = s.job!, grant = current.conditionalExit!;
            grant.trigger = { at, reason };
            current.validUntil = Math.min(grant.until, at + EXIT_DAY);
            current.updatedAt = at;
            current.message = '条件退出已触发 · ' + reason;
          });
        }
      }
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = wantStopped() ? 'stopped' : 'paused';
        s.job!.message = error instanceof Error ? error.message : '本次确认已满 24 小时，已暂停';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    const ready = reserveFirstOrder(runtime, job, control, freshMarket, account, plan, ownedMap, pricing);
    if (!ready.ready) return ready.retry ?? {};
    releaseQuota = ready.releaseQuota;
    const first = planFirstOrder(job, control, plan, ownedMap, pricing, ready);
    first.intentFirst.fillTick = (first.makerLeg === 'A' ? freshMarket.gate : freshMarket.short).rule?.tick;
    const monitor = observeFirstOrder(runtime, job, control, reads, first, api, account, freshMarket);
    const submission = firstSubmission(runtime, job, control, first, reads, monitor, account, freshMarket, positionsChanged);
    let orderFirst: Order;
    try {
      orderFirst = await submitAndWait(runtime, first.intentFirst, submission.guard, submission.options());
    } catch (error) {
      firstFailed(runtime, job, control, first.firstLabel, submission.quoteExpired, error);
      return {};
    }
    const filledFirst = new D(orderFirst.filled);
    if (filledFirst.isZero()) {
      finishEmptyFirst(runtime, job, control, first.firstLabel, api, monitor, orderFirst, submission.receipts);
      return {};
    }

    firstLegFilled = true;
    const settledFirst: SettledOrder = { order: orderFirst, settledAt: now() };
    const hedgeGuardCtx = submission.beginHedge(orderFirst);
    const { observing, positionHint, state, events } = monitor;

    // 无可靠私流时最后一次取价后再核仓。有私流才允许并读，中途的账户变化须补核。
    const marketReadAt = now();
    const parallel = observing();
    const quotes = readPairMarket();
    if (!parallel) await quotes.catch(() => {}); // 取价失败仍核实刚成交的新仓，随后统一处理两路结果。
    const beforeReads = state.accountChanges;
    const beforeForeign = state.foreignAccountChanges;
    const [prices, owner] = await Promise.allSettled([
      quotes, readAccountAfterGenericSettled(runtime, api, [settledFirst], first.preOwnedMap, undefined, undefined, positionHint),
    ]);
    if (owner.status === 'rejected') throw owner.reason;
    const proof = verifyBatchPositions(runtime, owner.value, 'initial', orderFirst);
    if (proof) book.update(s => { s.job!.genericRepair!.positions = proof; });
    if (prices.status === 'rejected') throw prices.reason;
    const snapshot = hedgeSnapshot(runtime, api, control, first, monitor, hedgeGuardCtx, prices.value, owner.value);
    const { observed, verifiedChanges, recheckAccount } = snapshot;
    const refreshFirst = !observed && now() - marketReadAt > 2000;
    if (!refreshFirst && (beforeReads !== verifiedChanges || (opening && beforeForeign !== snapshot.verifiedForeign) || (parallel && !observed))) {
      await recheckAccount();
    }
    if (refreshFirst || now() - marketReadAt > 2000) {
      snapshot.replaceMarket(await readPairMarket());
      if (!observed) {
        await recheckAccount();
      }
    }

    const hedge = priceHedge(runtime, job, control, first, orderFirst, filledFirst, account, snapshot.account, snapshot.market, hedgeGuardCtx);
    if (!hedge) return {};
    const { intentSecond, qSecondAfter, qtySecond } = hedge;
    intentSecond.fillTick = qSecondAfter.rule?.tick;
    const dispatch = hedgeSubmission(runtime, control, first, monitor, account, orderFirst, snapshot, hedge);
    if (opening && dispatch.needsRecheck()) {
      for (let retry = 0; retry < 2 && dispatch.needsRecheck(); retry++) {
        if (dispatch.expired()) break;
        try {
          await recheckAccount();
        } catch (error) {
          const detail = error instanceof ContractError ? error.message : '对冲前账户复核失败';
          return reviewHedge(runtime, `${first.firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`, qtySecond);
        }
        const refreshedIssue = dispatch.repriceRisk();
        if (refreshedIssue) return reviewHedge(runtime, refreshedIssue, qtySecond);
      }
    }
    const orderSecond = await submitAndWait(runtime, intentSecond, dispatch.guard, {
      secondTarget: qtySecond.toFixed(), events, hedgeQuote: qSecondAfter,
    });

    // 关账前等待同户读取，核仓后再次检查批次、授权和首腿争议。
    const settledSecond: SettledOrder = { order: orderSecond, settledAt: now() };
    const fence = hedgeCloseFence(book, job.autoResume?.generic);
    if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.beforePositions);
    const afterAcc = await readAccountAfterGenericSettled(runtime, api, [settledFirst, settledSecond], dispatch.beforeSecondOwned);
    fence?.beforePositions();
    const afterProof = verifyBatchPositions(runtime, afterAcc, 'initial', orderSecond);
    requireOwned(book.state, afterAcc, now());
    if (conditional) requireRemainingIdentity(book.state, pair, account, afterAcc);
    const positions = closePositions(book, control);
    const afterMarket = korea && opening ? await readPairMarket() : snapshot.market;
    return finishHedge(runtime, job, control, first, monitor, orderFirst, filledFirst, orderSecond, hedge,
      positions, afterMarket, fence, dispatch.requireUndisputedFirst, afterProof);
  } catch (error) {
    const firstDispute = disputedFirstMessage(book);
    book.update(s => {
      // P2-21: 首腿已成交后对冲腿遇 OrderRejected 不得误清 inBatch，须经对账核清残腿
      if (error instanceof OrderRejected && !s.job?.pending && !firstLegFilled) s.inBatch = false;
      s.job!.status = 'review';
      // 客户端会把临发否决统一包装成未发送，保留已落盘的具体持仓问题。
      const review = [POSITION_REVIEW, HEDGE_DISPUTE].includes(s.job!.message) ? s.job!.message : undefined;
      s.job!.message = firstDispute ?? review ?? executionReason(error, '执行出现异常，请核对订单与持仓');
      logCheck(s.job!, now(), s.job!.message, '本批待核，核清前不重发');
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  } finally {
    reads.detach();
    control.detach();
    if (releaseQuota && !book.state.job?.pending && !book.state.job?.ioc) {
      releaseQuota();
    }
  }
}

export function describeLegSign(side: 'LONG' | 'SHORT'): 1 | -1 {
  return signedFactor(side);
}
export type { Book };
