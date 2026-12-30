import type Decimal from '../vendor/decimal.mjs';
import { isPairCleanlyMatched, type GenericRepair } from './batch-rules.ts';
import { verifyBatchPositions } from './batch-positions.ts';
import { requireRemainingIdentity } from './conditional-exit.ts';
import { makerBase } from './client.ts';
import { firstOrderDisputed } from './evidence.ts';
import { projectPortfolioEvidence } from './portfolio-account.ts';
import type { Market, Tier } from './market.ts';
import { openReadCheck } from './open-retry.ts';
import { currentMarks, driftLimitPct } from './korea.ts';
import type { Runtime } from './execution.ts';
import { D, matchedPairPositions, requireOwned } from './guards.ts';
import { conflict, type Book } from './ledger.ts';
import {
  accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor, fxRateForCoin, ownedQtyFor, ownedSymbolMap,
  quoteCoinOf,
} from './pair.ts';
import type { Account, CrossExClient, Job, Order, PairConfig } from './types.ts';
import type { BatchControl, FirstPlan } from './batch-entry.ts';
import type { MakerMonitor } from './batch-maker.ts';
import type { HedgeGuardContext } from './batch-push.ts';
import type { HedgePlan } from './batch-hedge-pricing.ts';
import type { hedgeCloseFence } from './batch-settlement.ts';

function sameTiers(a?: readonly Tier[], b?: readonly Tier[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.min !== y.min || x.max !== y.max || x.leverage !== y.leverage ||
        x.maintenance !== y.maintenance || x.deduction !== y.deduction) return false;
  }
  return true;
}

function samePairPositionIdentity(
  nextMeta: ReturnType<typeof makerBase>,
  prevMeta: ReturnType<typeof makerBase>,
  next: Account,
  prev: Account,
  pair: PairConfig,
): boolean {
  if (!nextMeta || !prevMeta) {
    const anyHeld = [pair.legA, pair.legB].some(leg =>
      !new D(accountPosFor(prev, leg.symbol)).isZero() || !new D(accountPosFor(next, leg.symbol)).isZero());
    if (anyHeld && (!prev.positionVersion || !next.positionVersion)) return false;
    return next.positionVersion === prev.positionVersion;
  }
  for (const leg of [pair.legA, pair.legB]) {
    const prevHeld = !new D(accountPosFor(prev, leg.symbol)).isZero();
    const nextHeld = !new D(accountPosFor(next, leg.symbol)).isZero();
    const a = prevMeta.positionsBySymbol[leg.symbol] ?? null;
    const b = nextMeta.positionsBySymbol[leg.symbol] ?? null;
    if ((prevHeld && (!a?.[0] || !a?.[1])) || (nextHeld && (!b?.[0] || !b?.[1]))) return false;
    if ((a?.[0] ?? null) !== (b?.[0] ?? null) || (a?.[1] ?? null) !== (b?.[1] ?? null)) return false;
  }
  return true;
}

type HedgeSnapshot = ReturnType<typeof hedgeSnapshot>;

// 核仓版本在第一次读取后固定。补读只更新已验证的无关推送版本，并保留更紧的余额。
export function hedgeSnapshot(
  runtime: Runtime, api: CrossExClient, control: BatchControl, first: FirstPlan, monitor: MakerMonitor,
  hedgeGuardCtx: HedgeGuardContext, hedgeMarket: Market, hedgeAcc: Account,
) {
  const { book, now } = runtime;
  const { opening, pair } = control;
  const { firstLeg, secondLeg } = first;
  const { observing, state } = monitor;
  let hedgeMeta = makerBase(hedgeAcc);
  hedgeGuardCtx.account = hedgeAcc;
  const verifiedChanges = state.accountChanges;
  let verifiedForeign = state.foreignAccountChanges;
  const recheckAccount = async () => {
    // Re-read after the quote, retaining the stricter available margin while refreshing the verified snapshot clock.
    requireOwned(book.state, hedgeAcc, now());
    if ((api.readBackoff?.() ?? 0) > 0) throw conflict('接口限频，等待复核对冲前账户');
    const version = state.accountChanges;
    const seenForeign = state.foreignAccountChanges;
    const watching = observing();
    if (version !== verifiedChanges) throw conflict('对冲前账户或风险条件变化，请复核持仓');
    const next = await api.account(undefined, openReadCheck(runtime));
    verifyBatchPositions(book, next, now(), 'initial');
    const nextMeta = makerBase(next);
    const legCheckChanged = [firstLeg.symbol, secondLeg.symbol].some(key =>
      accountLevFor(next, key) !== accountLevFor(hedgeAcc, key)
      || accountMaxLevFor(next, key) !== accountMaxLevFor(hedgeAcc, key)
      || next.peerPositionsBySymbol?.[key] !== hedgeAcc.peerPositionsBySymbol?.[key]
      || !sameTiers(accountRisksFor(next, key), accountRisksFor(hedgeAcc, key)));
    const fxChanged = opening && [firstLeg, secondLeg].some(leg => {
      const coin = quoteCoinOf(leg.symbol);
      const prevFx = fxRateForCoin(coin, hedgeAcc.assetPrices);
      const nextFx = fxRateForCoin(coin, next.assetPrices);
      return !prevFx || !nextFx || !new D(prevFx).eq(nextFx);
    });
    const coinMissing = opening && [firstLeg, secondLeg].some(leg => {
      const coin = quoteCoinOf(leg.symbol);
      const rule = leg.symbol === pair.legA.symbol ? hedgeMarket.gate.rule : hedgeMarket.short.rule;
      return coin && coin !== 'USDT' && rule?.supportCross === false && next.assetCoins?.length && !next.assetCoins.includes(coin);
    });
    if (version !== state.accountChanges || (watching && !observing()) || !samePairPositionIdentity(nextMeta, hedgeMeta, next, hedgeAcc, pair) ||
        (opening && (hedgeAcc.openBlocked || next.openBlocked || legCheckChanged || fxChanged || coinMissing))) {
      throw conflict('对冲前账户或风险条件变化，请复核持仓');
    }
    requireOwned(book.state, next, now());
    hedgeMeta = nextMeta;
    const tightened: Account = {
      ...next,
      at: next.at,
      available: D.min(next.available, hedgeAcc.available).toFixed(),
    };
    projectPortfolioEvidence(next, tightened);
    hedgeAcc = tightened;
    verifiedForeign = seenForeign;
    hedgeGuardCtx.account = hedgeAcc;
  };
  const observed = observing();
  return {
    observed, verifiedChanges,
    get verifiedForeign() { return verifiedForeign; },
    get account() { return hedgeAcc; },
    get market() { return hedgeMarket; },
    replaceMarket(quotes: Market) { hedgeMarket = quotes; },
    recheckAccount,
  };
}

export function hedgeSubmission(
  runtime: Runtime, control: BatchControl, first: FirstPlan, monitor: MakerMonitor,
  account: Account, orderFirst: Order, snapshot: HedgeSnapshot, hedge: HedgePlan,
) {
  const { book, market, now } = runtime;
  const { pair, jobId, opening, conditional, korea, wantStopped, preempted, recoveryHint } = control;
  const { plan } = first;
  const { state, observing } = monitor;
  const { observed, verifiedChanges } = snapshot;
  const { qFirstAfter, qSecondAfter } = hedge;
  const beforeSecondOwned = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
  // 首腿成交后只用本轮对冲所需的新证据。无关合约推送在开仓时有界复核账户，平仓直接忽略。
  const computeHedgeExpiresAt = () => Math.min(
    snapshot.account.at + 6000, qFirstAfter.markAt + 12_000, qSecondAfter.markAt + 12_000,
    qSecondAfter.at + 6000, qSecondAfter.ruleAt + 30_000, opening ? qSecondAfter.capacityAt + 6000 : Infinity,
  );
  let hedgeExpiresAt = computeHedgeExpiresAt();
  const needsRecheck = () => state.accountChanges === verifiedChanges && state.foreignAccountChanges !== snapshot.verifiedForeign;
  const expired = () => now() >= hedgeExpiresAt || (observed && !observing());
  function repriceRisk() {
    hedgeExpiresAt = computeHedgeExpiresAt();
    return hedge.checkSecondLegRisk(snapshot.account);
  }
  // 首腿按原号结算后，其他组合已返回的反证必须在临发和关账前生效。
  const requireUndisputedFirst = () => {
    if (book.blocked || firstOrderDisputed(book, orderFirst)) throw conflict('首腿原号与已见证据冲突，请人工核对原单及持仓');
  };
  function guard() {
    if (conditional) requireRemainingIdentity(book.state, pair, account, snapshot.account);
    if (book.state.job?.id !== jobId || (opening && plan.dividendMandate && wantStopped()) || (korea && (preempted() || runtime.stopping()))) throw conflict('任务已变化，拒绝发对冲单');
    requireUndisputedFirst();
    const abortReason = state.accountChanges !== verifiedChanges ? '对冲前收到未预期账户或委托推送'
      : (opening && state.foreignAccountChanges !== snapshot.verifiedForeign) ? '对冲前收到无关合约推送且复核未完成'
      : (observed && !observing()) ? '私有 WS 流已中断'
      : now() >= hedgeExpiresAt ? '对冲前行情或账户快照已超时'
      : market.isBookCurrent?.(qSecondAfter) === false ? '对冲腿盘口或交易规格已撤销'
      : (orderFirst.average == null && pair.ratioMode === 'notional' && market.isMarkCurrent?.(qFirstAfter) === false) ? '首腿标记价规格已撤销'
      : null;
    if (abortReason) {
      throw conflict(`对冲前行情或账户已过期（${abortReason}），${recoveryHint}`);
    }
    verifyBatchPositions(book, snapshot.account, now(), 'initial');
  }
  return { beforeSecondOwned, needsRecheck, expired, repriceRisk, requireUndisputedFirst, guard };
}

// 韩国组合可能需要补读标记价。实仓和进度沿用补读前已核清的同一组值。
export function closePositions(book: Book, control: BatchControl) {
  const { closing, pair: { legA, legB } } = control;
  const doneAfter = new D(book.state.job!.done);
  const bothFlatAfterClose = closing
    && new D(ownedQtyFor(book.state, legA.symbol)).isZero()
    && new D(ownedQtyFor(book.state, legB.symbol)).isZero();
  const a = new D(ownedQtyFor(book.state, legA.symbol)).abs();
  const b = new D(ownedQtyFor(book.state, legB.symbol)).abs();
  const check = book.state.job!.hedgeCheck;
  return { doneAfter, bothFlatAfterClose, a, b, check };
}

export function finishHedge(
  runtime: Runtime, job: Job, control: BatchControl, first: FirstPlan, monitor: MakerMonitor,
  orderFirst: Order, filledFirst: Decimal, orderSecond: Order, hedge: HedgePlan, positions: ReturnType<typeof closePositions>,
  afterMarket: Market, fence: ReturnType<typeof hedgeCloseFence>, requireUndisputedFirst: () => void,
  afterProof: GenericRepair['positions'],
) {
  const { book, now } = runtime;
  const { opening, pair, korea, wantStopped } = control;
  const { makerLeg, firstLabel, secondLabel } = first;
  const { rawQtySecond, cappedByRemaining, intentSecond } = hedge;
  const { link, state } = monitor;
  const { doneAfter, bothFlatAfterClose, a, b, check } = positions;
  const target = a.mul(afterMarket.gate.mark ?? 0).mul(pair.ratio);
  const drift = korea && opening && (!currentMarks(afterMarket, now()) ||
    b.mul(afterMarket.short.mark ?? 0).minus(target).abs().mul(100).gt(target.mul(driftLimitPct)));
  const delayed = korea && job.plan.korea?.maxNakedSec && check?.firstAt && now() - check.firstAt > job.plan.korea.maxNakedSec * 1000;
  const fullyMatched = korea
    ? !drift && !delayed && !!check && a.minus(new D(check.beforeA).abs()).abs().lte(check.maxA)
      && b.minus(new D(check.beforeB).abs()).abs().eq(makerLeg === 'B' ? filledFirst : orderSecond.filled)
      && matchedPairPositions(ownedSymbolMap(book.state.owned, book.state.ownedBySymbol), pair)
    : isPairCleanlyMatched(book.state, pair, orderSecond);
  const hedgeOk = new D(orderSecond.filled).eq(intentSecond.qty) && fullyMatched && !cappedByRemaining;
  fence?.check();
  requireUndisputedFirst();
  book.update(s => {
    s.inBatch = false;
    s.job!.updatedAt = now();
    if (hedgeOk) delete s.job!.genericRepair;
    else if (afterProof) s.job!.genericRepair!.positions = afterProof;
    if (korea && hedgeOk) delete s.job!.hedgeCheck;
    if ((korea || link) && hedgeOk) s.job!.chaseCount = 0;
    if (!hedgeOk) {
      s.job!.status = 'review';
      s.job!.message = delayed ? '对冲超时，请核对委托和持仓' : drift && !cappedByRemaining ? '实际名义偏离超过 2%，请核对并对齐' : cappedByRemaining
        ? `${firstLabel} 成交 ${orderFirst.filled}，${secondLabel} 按剩余授权上限封顶对冲 ${orderSecond.filled}（原需 ${rawQtySecond.toFixed()}），请核对持仓或调仓对齐`
        : `${firstLabel} 成交 ${orderFirst.filled}，${secondLabel} 成交 ${orderSecond.filled}/${intentSecond.qty}，请核对持仓或用一键对齐`;
      s.job!.nextAt = null;
    } else if (doneAfter.gte(job.plan.qty) || bothFlatAfterClose) {
      delete s.job!.openRetry;
      s.job!.status = 'completed';
      s.job!.message = '双腿计划已完成并核对一致';
      s.job!.nextAt = null;
    } else if (wantStopped()) {
      s.job!.status = 'stopped';
      s.job!.message = '本批已核清，任务已停止';
      s.job!.nextAt = null;
    } else if (s.job!.status === 'paused' || control.stopSignal || state.streamLost) {
      s.job!.status = 'paused';
      s.job!.message = state.streamLost ? 'WS 中断，本批对冲已核实，后续批次已暂停' : `本批已完成（${firstLabel} ${orderFirst.filled} / ${secondLabel} ${orderSecond.filled}），任务已暂停`;
      s.job!.nextAt = null;
    } else {
      delete s.job!.openRetry;
      s.job!.status = 'running';
      s.job!.message = `本批已完成（${firstLabel} ${orderFirst.filled} / ${secondLabel} ${orderSecond.filled}），等待下一批`;
      s.job!.nextAt = now() + job.plan.intervalSec * 1000;
    }
  });
  return book.state.job?.status === 'running' ? { retryAfterMs: job.plan.intervalSec * 1000 } : {};
}
