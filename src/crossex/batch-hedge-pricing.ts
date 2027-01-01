import type Decimal from '../vendor/decimal.mjs';
import { requireRemainingIdentity } from './conditional-exit.ts';
import { pepeHedge } from './pepe.ts';
import { validAsterQuote } from './aster-rules.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from './limit-orders.ts';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import type { Market, Quote } from './market.ts';
import { logCheck } from './open-retry.ts';
import { riskHeld } from './pricing.ts';
import { currentMarks, driftLimitPct } from './korea.ts';
import type { Runtime } from './execution.ts';
import { D, requireCurrent, requireOwned } from './guards.ts';
import type { Book } from './ledger.ts';
import {
  accountLevFor, accountMaxLevFor, accountRisksFor, fxRateForCoin, hasLimitOnlyLeg, ownedQtyFor, quoteCoinOf,
} from './pair.ts';
import {
  computeLegATargetQty, computeLegBTargetQty, pickTierForNotional, requiredMarginForGenericLeg,
  requiredMarginForGenericMarketLeg, walkBook,
} from './pair-pricing.ts';
import type { Account, Intent, Job, Order } from './types.ts';
import type { BatchControl, FirstPlan } from './batch-entry.ts';
import type { HedgeGuardContext } from './batch-push.ts';
import { down, up, pepeSecondLimit } from './batch-limits.ts';

type HedgeQuotes = NonNullable<ReturnType<typeof verifyHedgeQuotes>>;
type HedgePrice = { market: true; last: Decimal; best: Decimal } | { market: false; limit: Decimal };
type FailHedge = (msg: string, targetQty?: Decimal) => undefined;

export function reviewHedge(runtime: Runtime, msg: string, targetQty?: Decimal) {
  const { book, now } = runtime;
  book.update(s => {
    s.inBatch = false;
    if (targetQty?.gt(0) && s.job?.genericRepair && !s.job.genericRepair.target) {
      s.job.genericRepair.target = targetQty.toFixed();
    }
    s.job!.status = 'review';
    s.job!.message = msg;
    logCheck(s.job!, now(), msg, '首腿已成交，等待核对对冲量');
    s.job!.nextAt = null;
    s.job!.updatedAt = now();
  });
  return {};
}

function verifyHedgeQuotes(
  runtime: Runtime, control: BatchControl, first: FirstPlan, orderFirst: Order,
  account: Account, hedgeAcc: Account, hedgeMarket: Market, failHedge: FailHedge,
) {
  const { book, now } = runtime;
  const { conditional, pair, recoveryHint, opening, wantStopped, korea, preempted } = control;
  const { firstLabel, plan, makerLeg, firstLeg, secondLeg } = first;
  const staleAt = (at: number, ref: number, ttl: number) =>
    !Number.isSafeInteger(at) || at <= 0 || at > ref + 1000 || ref >= at + ttl;
  const tCheck = now();
  try {
    requireCurrent(hedgeAcc, tCheck);
    requireOwned(book.state, hedgeAcc, tCheck);
    if (conditional) requireRemainingIdentity(book.state, pair, account, hedgeAcc);
  } catch (error) {
    const detail = error instanceof ContractError ? error.message : '对冲前账户快照已过期或持仓不符';
    return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`);
  }
  if (opening && plan.dividendMandate && wantStopped()) return failHedge('已急停，首腿已成交，请核对并处理残腿');
  if (korea && (!currentMarks(hedgeMarket, tCheck) || preempted() || runtime.stopping())) {
    return failHedge('首腿已成交，急停或标记价不同步，请核实并修复持仓');
  }
  const qFirstAfter = makerLeg === 'A' ? hedgeMarket.gate : hedgeMarket.short;
  const qSecondAfter = makerLeg === 'A' ? hedgeMarket.short : hedgeMarket.gate;
  const fxFirst = fxRateForCoin(quoteCoinOf(firstLeg.symbol), hedgeAcc.assetPrices);
  const fxSecond = fxRateForCoin(quoteCoinOf(secondLeg.symbol), hedgeAcc.assetPrices);
  const ruleSecond = qSecondAfter.rule;
  const markFirst = qFirstAfter.mark;
  const markSecond = qSecondAfter.mark;
  const sizes = pepeHedge(pair);
  if ((conditional || sizes || hasLimitOnlyLeg(pair)) && (qSecondAfter.symbol !== secondLeg.symbol || qSecondAfter.venue !== secondLeg.venue ||
      qFirstAfter.symbol !== firstLeg.symbol || qFirstAfter.venue !== firstLeg.venue || qSecondAfter.error || qSecondAfter.halted)) {
    return failHedge('首腿已成交，对冲盘口或合约不可用，请核对持仓');
  }
  if (!ruleSecond || !markFirst || !markSecond || !new D(markFirst).gt(0) || !new D(markSecond).gt(0) ||
      !qSecondAfter.bid || !qSecondAfter.ask ||
      staleAt(qFirstAfter.markAt, tCheck, 12_000) ||
      staleAt(qSecondAfter.at, tCheck, 6000) ||
      staleAt(qSecondAfter.ruleAt, tCheck, 30_000) ||
      staleAt(qSecondAfter.markAt, tCheck, 12_000) ||
      (opening && (!fxFirst || !fxSecond || hedgeAcc.openBlocked || qSecondAfter.capacityError || staleAt(qSecondAfter.capacityAt, tCheck, 6000)))) {
    return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿行情/规则/容量/风控未满足（${hedgeAcc.openBlocked ?? qSecondAfter.capacityError ?? '数据过期'}），${recoveryHint}`);
  }
  return { qFirstAfter, qSecondAfter, fxFirst, fxSecond, ruleSecond, markFirst, markSecond, sizes };
}

function hedgeQuantity(
  book: Book, job: Job, control: BatchControl, first: FirstPlan, orderFirst: Order,
  filledFirst: Decimal, quotes: HedgeQuotes, failHedge: FailHedge,
) {
  const { closing, korea, pair } = control, { legA } = pair;
  const { plan, pricing, firstLeg, secondLeg, makerLeg, preOwnedFirst, preOwnedSecond, plannedFirst, plannedSecond } = first;
  const { ruleSecond, markFirst, markSecond, fxFirst, fxSecond } = quotes;
  let qtySecond: Decimal;
  let rawQtySecond: Decimal;
  let cappedByRemaining = false;
  const remainingA = D.max(0, new D(job.plan.qty).minus(book.state.job!.done));
  if (closing) {
    if (new D(ownedQtyFor(book.state, firstLeg.symbol)).isZero()) {
      qtySecond = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
    } else if (pair.ratioMode === 'notional') {
      // P0-5: notional 平仓按挂单前实仓比例（或批次计划比例）折算，绝不因漂移放大超平
      if (preOwnedFirst.gt(0) && preOwnedSecond.gt(0)) {
        qtySecond = (makerLeg === 'B' || plan.dividendMandate) && filledFirst.eq(plannedFirst)
          ? plannedSecond : down(preOwnedSecond.times(filledFirst).div(preOwnedFirst), ruleSecond.step);
      } else if (plannedFirst.gt(0) && plannedSecond.gt(0)) {
        qtySecond = down(plannedSecond.times(filledFirst).div(plannedFirst), ruleSecond.step);
      } else {
        qtySecond = new D(0);
      }
    } else {
      qtySecond = makerLeg === 'A'
        ? computeLegBTargetQty(pair, filledFirst, new D(orderFirst.average ?? markFirst), new D(markSecond), new D(fxFirst ?? '1'), new D(fxSecond ?? '1'), ruleSecond.step)
        : computeLegATargetQty(pair, filledFirst, new D(markSecond), new D(orderFirst.average ?? markFirst), new D(fxSecond ?? '1'), new D(fxFirst ?? '1'), ruleSecond.step);
    }
    rawQtySecond = qtySecond;
    const ownedSecondAbs = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
    qtySecond = D.min(qtySecond, ownedSecondAbs);
    if (secondLeg.symbol === legA.symbol) {
      qtySecond = D.min(qtySecond, down(remainingA, ruleSecond.step));
    }
  } else {
    const anchor = orderFirst.average ?? markFirst;
    rawQtySecond = makerLeg === 'A'
      ? computeLegBTargetQty(pair, filledFirst, new D(anchor), new D(markSecond), new D(fxFirst!), new D(fxSecond!), ruleSecond.step)
      : computeLegATargetQty(pair, filledFirst, new D(markSecond), new D(anchor), new D(fxSecond!), new D(fxFirst!), ruleSecond.step);
    if (korea && rawQtySecond.gt(0)) {
      // 成交均价跨步长、按标记价衡量偏离超过 2% 时，按当前标记价纠偏。
      const intended = filledFirst.mul(markFirst).times(makerLeg === 'A' ? 3 : 1);
      const actual = rawQtySecond.mul(markSecond).times(makerLeg === 'A' ? 1 : 3);
      if (actual.minus(intended).abs().mul(100).gt(intended.mul(driftLimitPct))) {
        if (pair.indexQtyRatio) return failHedge('已确认指数配比与当前标记价偏离超过 2%，首腿已成交，请人工核对');
        rawQtySecond = down(intended.div(markSecond).div(makerLeg === 'A' ? 1 : 3), ruleSecond.step);
      }
    }
    // 除息 FOK 以发单前核定的整批配比为准。普通名义配比也不能因首腿成交价变化重算整批。
    qtySecond = plan.dividendMandate && filledFirst.eq(plannedFirst) && pair.ratioMode === 'notional' &&
      !pair.indexQtyRatio && !pair.navQtyRatio ? plannedSecond : rawQtySecond;
    // P0-5: makerLeg === 'B' 开仓对冲腿严格受 plan.qty - job.done 上界保护，不得越权超开
    if (secondLeg.symbol === legA.symbol) {
      const maxAllowedA = down(D.min(remainingA, pricing.next), ruleSecond.step);
      if (qtySecond.gt(maxAllowedA)) {
        qtySecond = maxAllowedA;
        cappedByRemaining = true;
      }
    }
  }
  return { qtySecond, rawQtySecond, cappedByRemaining };
}

// 初算和无关合约推送后的复核都取最新账户与账本。市价与限价只在冲击价格和保证金公式上分开。
function checkHedgeRisk(
  book: Book, job: Job, control: BatchControl, first: FirstPlan, orderFirst: Order,
  hedgeGuardCtx: HedgeGuardContext, quotes: HedgeQuotes, qtySecond: Decimal, price: HedgePrice, acc: Account,
): string | null {
  const { opening, recoveryHint } = control;
  const { firstLabel, secondLeg, makerLeg, secondSide } = first;
  const { qSecondAfter, ruleSecond, markSecond } = quotes;
  if (!opening) return null;
  const secondCoin = quoteCoinOf(secondLeg.symbol);
  if (ruleSecond.supportCross === false && secondCoin && secondCoin !== 'USDT' &&
      acc.assetCoins?.length && !acc.assetCoins.includes(secondCoin)) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿仅支持逐仓模式且账户未检测到保证金币种 ${secondCoin}，${recoveryHint}`;
  }
  const liveFxSecond = fxRateForCoin(secondCoin, acc.assetPrices);
  if (!liveFxSecond) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿计价币折 USD 汇率缺失，${recoveryHint}`;
  }
  const expectedLevSecond = makerLeg === 'A'
    ? (job.plan.legBLeverage ?? job.plan.shortLeverage)
    : (job.plan.legALeverage ?? job.plan.gateLeverage);
  const liveLevSecond = accountLevFor(acc, secondLeg.symbol);
  if (!liveLevSecond || !new D(liveLevSecond).gt(0) || !new D(liveLevSecond).eq(expectedLevSecond)) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿实时杠杆（${liveLevSecond ?? '缺失'}×）与计划（${expectedLevSecond}×）不符，${recoveryHint}`;
  }
  const tiersSecond = accountRisksFor(acc, secondLeg.symbol) ?? ruleSecond.tiers;
  if (!tiersSecond?.length) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿风险档位缺失，${recoveryHint}`;
  }
  const existingSecond = riskHeld(acc, secondLeg.symbol, new D(ownedQtyFor(book.state, secondLeg.symbol)).abs());
  const posMaxSecond = existingSecond.gt(0) ? accountMaxLevFor(acc, secondLeg.symbol) : undefined;
  if (posMaxSecond === null) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿持仓杠杆上限无效，${recoveryHint}`;
  }
  const markSecondDec = new D(markSecond);
  const fxSecondDec = new D(liveFxSecond);
  // 市价单不传限价：实发保证金与 BUY 侧档位/容量基于吃单末档额外保留不超过 50 bp 冲击缓冲，避免 200 bp 挂单前容限虚增保证金误拦。
  const postMarketSlipBps = price.market ? D.min(job.plan.slippageBps, '50') : undefined;
  const worstPxSecond = price.market
    ? D.max(markSecondDec, price.best,
        secondSide === 'BUY' ? price.last.times(new D(1).plus(postMarketSlipBps!.div(10_000))) : price.last)
    : D.max(markSecondDec, price.limit, secondSide === 'SELL' ? new D(qSecondAfter.bid!) : new D(0));
  const baseNotionalUsd = existingSecond.plus(qtySecond).times(markSecondDec).times(fxSecondDec);
  const worstNotionalUsd = existingSecond.times(markSecondDec).plus(qtySecond.times(worstPxSecond)).times(fxSecondDec);
  const tierBase = pickTierForNotional(tiersSecond, baseNotionalUsd);
  const tierWorst = pickTierForNotional(tiersSecond, worstNotionalUsd);
  if (!tierBase || !tierWorst) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿开仓后名义额超出风险档位上限，${recoveryHint}`;
  }
  const maxLevSecond = posMaxSecond
    ? D.min(tierBase.maxLeverage, tierWorst.maxLeverage, posMaxSecond)
    : D.min(tierBase.maxLeverage, tierWorst.maxLeverage);
  if (new D(liveLevSecond).gt(maxLevSecond)) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿杠杆 ${liveLevSecond}× 超过目标档位上限 ${maxLevSecond.toFixed()}×，${recoveryHint}`;
  }
  if (qSecondAfter.capacity !== null && qtySecond.times(worstPxSecond).times(fxSecondDec).gt(qSecondAfter.capacity)) {
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿剩余开仓容量不足（${qSecondAfter.capacity}），请人工核对`;
  }
  const needSecond = price.market
    ? requiredMarginForGenericMarketLeg({
        side: secondSide,
        markUsd: markSecondDec.times(fxSecondDec),
        bestUsd: price.best.times(fxSecondDec),
        refUsd: price.last.times(fxSecondDec),
        shares: qtySecond,
        held: existingSecond,
        leverage: new D(liveLevSecond),
        tiers: tiersSecond,
        feeBps: job.plan.feeBps,
        slippageBps: postMarketSlipBps!.toFixed(),
      })
    : requiredMarginForGenericLeg({
        side: secondSide,
        markUsd: markSecondDec.times(fxSecondDec),
        limitUsd: price.limit.times(fxSecondDec),
        shares: qtySecond,
        held: existingSecond,
        leverage: new D(liveLevSecond),
        tiers: tiersSecond,
        feeBps: job.plan.feeBps,
      });
  if (needSecond) hedgeGuardCtx.requiredMargin = needSecond.toFixed();
  if (!needSecond || new D(acc.available).lt(needSecond)) {
    if (price.market) {
      return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿市价开仓可用保证金不足（需约 ${needSecond ? needSecond.toFixed(2) : '—'}，当前 ${new D(acc.available).toFixed(2)}），${recoveryHint}`;
    }
    const slipNote = new D(job.plan.slippageBps).gt(0) ? `，含 ${job.plan.slippageBps} bp 限价缓冲` : '';
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿可用保证金不足（需约 ${needSecond ? needSecond.toFixed(2) : '—'}${slipNote}，当前 ${new D(acc.available).toFixed(2)}），${recoveryHint}`;
  }
  return null;
}

function checkLimitDepth(
  control: BatchControl, first: FirstPlan, orderFirst: Order, quotes: HedgeQuotes, qtySecond: Decimal,
  levelsSecond: Quote['asks'], limitSecond: Decimal, bestPxSecond: Decimal, minSecond: Decimal,
) {
  const { secondSide, firstLabel, makerMode, plan } = first;
  const { recoveryHint, pair, korea } = control;
  const { sizes, ruleSecond } = quotes;
  let remSecond = qtySecond, worstSecond: Decimal | null = null;
  let visibleWithinLimit = new D(0);
  const topBookPx = levelsSecond[0]?.[0] ? new D(levelsSecond[0][0]) : null;
  const topWithinLimit = !!topBookPx && (secondSide === 'BUY'
    ? bestPxSecond.lte(limitSecond) && topBookPx.lte(limitSecond)
    : bestPxSecond.gte(limitSecond) && topBookPx.gte(limitSecond));
  for (const [px, sz] of levelsSecond) {
    const pxDec = new D(px);
    if (secondSide === 'BUY' ? pxDec.lte(limitSecond) : pxDec.gte(limitSecond)) {
      visibleWithinLimit = visibleWithinLimit.plus(sz);
    }
    if (!remSecond.isZero()) {
      const take = D.min(remSecond, sz);
      remSecond = remSecond.minus(take);
      if (remSecond.isZero()) worstSecond = pxDec;
    }
  }
  const fullWithinLimit = Boolean(worstSecond && (secondSide === 'BUY' ? worstSecond.lte(limitSecond) : worstSecond.gte(limitSecond)));
  // 普通 Maker/RPI 数量配比的 LIMIT/IOC 受交易所限价保护且支持部分成交，对手一档未越界且按步长取整后的可见深度覆盖最小量时允许先吃可见深度降敞口。
  const allowPartialIoc = makerMode && pair.ratioMode === 'qty' && !sizes && !plan.dividendMandate && !korea;
  if (!fullWithinLimit && (!allowPartialIoc || !topWithinLimit || down(visibleWithinLimit, ruleSecond.step).lt(up(minSecond, ruleSecond.step)))) {
    const topBreachPx = !topBookPx ? '空盘'
      : (secondSide === 'BUY' ? topBookPx.gt(limitSecond) : topBookPx.lt(limitSecond))
        ? topBookPx.toFixed() : bestPxSecond.toFixed();
    const detail = !topWithinLimit
      ? `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（对手一档 ${topBreachPx} 已越界）`
      : !worstSecond
        ? `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（可见 ${visibleWithinLimit.toFixed()} / 需 ${qtySecond.toFixed()}）`
        : `对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足（末档 ${worstSecond.toFixed()} 越界）`;
    return `${firstLabel} 已成交 ${orderFirst.filled} 股，但${detail}，${recoveryHint}`;
  }
}

export type HedgePlan = NonNullable<ReturnType<typeof priceHedge>>;

export function priceHedge(
  runtime: Runtime, job: Job, control: BatchControl, first: FirstPlan, orderFirst: Order, filledFirst: Decimal,
  account: Account, hedgeAcc: Account, hedgeMarket: Market, hedgeGuardCtx: HedgeGuardContext,
) {
  const { book } = runtime;
  const { opening, closing, recoveryHint } = control;
  const { plan, pricing, firstLabel, firstLeg, secondLeg, secondSide, marketHedge, batchId, makerMode, makerLeg,
    plannedFirst, plannedSecond } = first;
  const failHedge: FailHedge = (message, target) => { reviewHedge(runtime, message, target); };
  const quotes = verifyHedgeQuotes(runtime, control, first, orderFirst, account, hedgeAcc, hedgeMarket, failHedge);
  if (!quotes) return;
  const amount = hedgeQuantity(book, job, control, first, orderFirst, filledFirst, quotes, failHedge);
  if (!amount) return;
  const { qFirstAfter, qSecondAfter, sizes, ruleSecond, markSecond } = quotes;
  const { qtySecond } = amount;
  const levelsSecond = secondSide === 'BUY' ? qSecondAfter.asks : qSecondAfter.bids;
  const bestPxSecond = new D(secondSide === 'BUY' ? qSecondAfter.ask! : qSecondAfter.bid!);
  let intentSecond: Intent;
  const riskFor = (price: HedgePrice) => (acc: Account) =>
    checkHedgeRisk(book, job, control, first, orderFirst, hedgeGuardCtx, quotes, qtySecond, price, acc);
  let checkSecondLegRisk: ReturnType<typeof riskFor>;
  if (marketHedge) {
    if (firstLeg.venue === 'HYPERLIQUID' && !plan.dividendMandate && !mainHyperliquidQuote(qFirstAfter)) {
      return failHedge('首腿已成交，Hyperliquid 主盘交易规格不可用，请核对持仓', qtySecond);
    }
    if (firstLeg.venue === 'ASTER' && !validAsterQuote(qFirstAfter)) {
      return failHedge('首腿已成交，Aster 交易规格不可用，请核对持仓', qtySecond);
    }
    if (!new D(ruleSecond.maxMarket).gt(0)) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿不支持市价单或缺少市价上限，请人工核对`, qtySecond);
    }
    const depthSecond = walkBook(levelsSecond, qtySecond);
    if (!depthSecond) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿可见盘口深度不足以覆盖市价对冲 ${qtySecond.toFixed()}，${recoveryHint}`, qtySecond);
    }
    const estLastSecond = depthSecond.last;
    const minPxSecond = D.min(new D(markSecond), bestPxSecond, estLastSecond);
    const minSecond = opening && ruleSecond.minNotional !== null
      ? D.max(ruleSecond.min, new D(ruleSecond.minNotional).div(minPxSecond))
      : new D(ruleSecond.min);
    if (!qtySecond.gt(0) || qtySecond.lt(minSecond) || qtySecond.gt(ruleSecond.maxMarket) || !qtySecond.mod(ruleSecond.step).isZero()) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿市价目标量 ${qtySecond.toFixed()} 不符合规则（最小 ${minSecond.toFixed()}，市价上限 ${ruleSecond.maxMarket}，步长 ${ruleSecond.step}），请人工核对`, qtySecond);
    }
    checkSecondLegRisk = riskFor({ market: true, best: bestPxSecond, last: estLastSecond });
    const riskIssue = checkSecondLegRisk(hedgeAcc);
    if (riskIssue) return failHedge(riskIssue, qtySecond);
    intentSecond = {
      venue: secondLeg.venue,
      symbol: secondLeg.symbol,
      side: secondSide,
      qty: qtySecond.toFixed(),
      price: '',
      reduceOnly: closing,
      orderType: 'MARKET',
      tif: 'IOC',
      text: `cx-i-${batchId}-${randomBytes(8).toString('hex')}`,
    };
  } else {
    const slip = new D(job.plan.slippageBps).div(10_000);
    let limitSecond = secondSide === 'BUY'
      ? down(new D(qSecondAfter.ask!).times(new D(1).plus(slip)), ruleSecond.tick)
      : up(new D(qSecondAfter.bid!).times(new D(1).minus(slip)), ruleSecond.tick);
    if (opening && plan.dividendMandate) {
      if (filledFirst.eq(plannedFirst) && !qtySecond.eq(plannedSecond)) {
        return failHedge('对冲数量与本批预览不符，首腿已成交，请人工核对', qtySecond);
      }
      const bound = plan.dividendMandate.confirmed;
      if (bound && qtySecond.gt(bound.qtyB)) return failHedge('对冲数量超过确认预览，首腿已成交，请人工核对', qtySecond);
      const price = pricing.shortLimit!;
      limitSecond = secondSide === 'BUY' ? D.min(limitSecond, price) : D.max(limitSecond, price);
      if (!limitSecond.mod(ruleSecond.tick).isZero()) return failHedge('对冲价格步长变化，首腿已成交，请人工核对', qtySecond);
    }
    if (sizes && !makerMode) {
      const bound = makerLeg === 'A' ? pricing.shortLimit : pricing.gateLimit;
      if (!bound || !new D(bound).mod(ruleSecond.tick).isZero()) return failHedge('对冲价格步长变化，首腿已成交，请人工核对', qtySecond);
      limitSecond = secondSide === 'BUY' ? D.min(limitSecond, bound) : D.max(limitSecond, bound);
      limitSecond = pepeSecondLimit(sizes, makerLeg === 'A', orderFirst, secondSide === 'BUY', plan.spreadBps, ruleSecond.tick, limitSecond);
    }
    if (firstLeg.venue === 'HYPERLIQUID' && !plan.dividendMandate && !mainHyperliquidQuote(qFirstAfter)) {
      return failHedge('首腿已成交，Hyperliquid 主盘交易规格不可用，请核对持仓', qtySecond);
    }
    if (firstLeg.venue === 'ASTER' && !validAsterQuote(qFirstAfter)) {
      return failHedge('首腿已成交，Aster 交易规格不可用，请核对持仓', qtySecond);
    }
    limitSecond = inwardPrice(qSecondAfter, limitSecond, secondSide === 'BUY');
    const minPxSecond = secondSide === 'BUY' ? D.min(limitSecond, new D(qSecondAfter.ask!)) : limitSecond;
    const limitIssue = limitOrderIssue(qSecondAfter, qtySecond.toFixed(), limitSecond.toFixed(), closing, secondSide);
    if (limitIssue) return failHedge(`${firstLabel} 已成交，${limitIssue}，请核对持仓`, qtySecond);
    const minSecond = opening && ruleSecond.minNotional !== null
      ? D.max(ruleSecond.min, new D(ruleSecond.minNotional).div(minPxSecond))
      : new D(ruleSecond.min);
    if (!qtySecond.gt(0) || qtySecond.lt(minSecond) || qtySecond.gt(ruleSecond.maxLimit) || !qtySecond.mod(ruleSecond.step).isZero()) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿目标量 ${qtySecond.toFixed()} 不符合规则（最小 ${minSecond.toFixed()}，上限 ${ruleSecond.maxLimit}，步长 ${ruleSecond.step}），请人工核对`, qtySecond);
    }
    checkSecondLegRisk = riskFor({ market: false, limit: limitSecond });
    const riskIssue = checkSecondLegRisk(hedgeAcc);
    if (riskIssue) return failHedge(riskIssue, qtySecond);
    const depthIssue = checkLimitDepth(control, first, orderFirst, quotes, qtySecond, levelsSecond, limitSecond, bestPxSecond, minSecond);
    if (depthIssue) return failHedge(depthIssue, qtySecond);
    intentSecond = {
      venue: secondLeg.venue,
      symbol: secondLeg.symbol,
      side: secondSide,
      qty: qtySecond.toFixed(),
      price: limitSecond.toFixed(),
      reduceOnly: closing,
      orderType: 'LIMIT',
      tif: makerMode ? 'IOC' : 'FOK',
      text: `${makerMode ? 'cx-i-' : 'cx-h-'}${batchId}-${randomBytes(8).toString('hex')}`,
    };
  }
  return { ...amount, qFirstAfter, qSecondAfter, intentSecond, checkSecondLegRisk };
}
